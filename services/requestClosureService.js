import { recordId, isRecordId } from "../models/identifiers.js";
import { getPool } from "../db.js";
import { releaseTechnicianAvailability } from "./technicianStateService.js";
import { closePendingOffers } from "./dispatchOfferService.js";

function createHttpError(message, statusCode) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

function toPositiveRequestId(value) {
  const parsed = recordId(value);
  if (!isRecordId(parsed)) {
    throw createHttpError("requestId must be a valid UUID.", 400);
  }
  return parsed;
}

function normalizeCloseStatus(value) {
  const normalized = String(value || "cancelled").trim().toLowerCase();
  if (normalized === "completed") return "completed";
  if (normalized === "cancelled") return "cancelled";
  throw createHttpError("status must be either 'completed' or 'cancelled'.", 400);
}

function normalizeCloseReason(value) {
  const trimmed = String(value || "Closed by admin").trim() || "Closed by admin";
  if (trimmed.length > 1000) {
    throw createHttpError("reason must be 1000 characters or fewer.", 400);
  }
  return trimmed;
}

function isDataTruncationError(error) {
  const message = String(error?.message || "").toLowerCase();
  return (
    error?.code === "WARN_DATA_TRUNCATED" ||
    error?.code === "ER_WARN_DATA_TRUNCATED" ||
    error?.errno === 1265 ||
    message.includes("data truncated")
  );
}

function mapStorageError(error) {
  if (isDataTruncationError(error)) {
    return createHttpError(
      "Invalid lifecycle value for status/payment_state/reason. Please verify allowed status values and reason length.",
      400
    );
  }
  return error;
}

const REALLY_PAID = new Set(["completed", "paid", "refunded", "partially_refunded", "duplicate"]);

/**
 * Closing a job never changes a payment that really came in, and never turns an unfinished one into money:
 * a paid payment stays paid (so it can still be refunded), an unfinished one is cancelled.
 * Call it with the request already locked: request first, then its payments, like every payment change.
 */
async function settleOpenPayments(conn, requestId) {
  const [payments] = await conn.query("SELECT id, status FROM payments WHERE service_request_id = ? FOR UPDATE", [requestId]);
  const status = (row) => String(row.status || "").trim().toLowerCase();
  const unfinished = payments.filter((row) => !REALLY_PAID.has(status(row)) && status(row) !== "cancelled").map((row) => row.id);
  if (unfinished.length) {
    await conn.query(`UPDATE payments SET status = 'cancelled', is_settled = FALSE WHERE id IN (${unfinished.map(() => "?").join(", ")})`, unfinished);
  }
  return { paid: payments.some((row) => REALLY_PAID.has(status(row))), updated: unfinished.length };
}

/**
 * What the job says about its payment once it is closed. "completed" on a finished job also means "nothing left
 * to pay": the app and the lists read it that way, so an admin who closes an unpaid job ends the bill.
 * The payments themselves show whether money came in.
 */
function closedPaymentStatus(current, closeStatus, paid) {
  const now = String(current || "").trim().toLowerCase();
  if (paid && REALLY_PAID.has(now)) return now;
  return closeStatus === "completed" || paid ? "completed" : "cancelled";
}

/**
 * Performs a status close/cancel flow atomically:
 * 1) update request status
 * 2) cancel payments that were started and never finished
 * 3) expire dispatch offers + release technician availability
 */
export async function closeRequestWithFinanceSync({ requestId, status, reason }) {
  const parsedRequestId = toPositiveRequestId(requestId);
  const closeStatus = normalizeCloseStatus(status);
  const closeReason = normalizeCloseReason(reason);

  const pool = await getPool();
  const conn = await pool.getConnection();

  try {
    await conn.beginTransaction();

    const [requestRows] = await conn.query(
      `SELECT id, user_id, technician_id, status, payment_status
       FROM service_requests
       WHERE id = ?
       LIMIT 1
       FOR UPDATE`,
      [parsedRequestId]
    );

    if (requestRows.length === 0) {
      throw createHttpError("Service request not found.", 404);
    }

    const existing = requestRows[0];
    const previousStatus = String(existing.status || "").toLowerCase();

    const alreadyInFinalState =
      (closeStatus === "cancelled" && previousStatus === "cancelled") ||
      (closeStatus === "completed" && ["completed", "paid", "closed"].includes(previousStatus));

    if (closeStatus === "completed" && previousStatus === "cancelled") {
      throw createHttpError("Cancelled request cannot be marked as completed.", 409);
    }

    const payments = await settleOpenPayments(conn, parsedRequestId);
    const paymentStatus = closedPaymentStatus(existing.payment_status, closeStatus, payments.paid);

    if (alreadyInFinalState) {
      await conn.execute(
        `UPDATE service_requests
         SET payment_status = ?,
             closing_reason = ?,
             updated_at = NOW()
         WHERE id = ?`,
        [paymentStatus, closeReason, parsedRequestId]
      );
      await conn.commit();
      return {
        requestId: parsedRequestId,
        status: closeStatus,
        previousStatus,
        userId: existing.user_id || null,
        technicianId: existing.technician_id || null,
        paymentRowsUpdated: payments.updated,
        alreadyTerminal: true,
      };
    }

    if (closeStatus === "completed") {
      await conn.execute(
        `UPDATE service_requests
         SET status = 'completed',
             completed_at = COALESCE(completed_at, NOW()),
             cancelled_at = NULL,
             cancellation_reason = NULL,
             closing_reason = ?,
             payment_status = ?,
             updated_at = NOW()
         WHERE id = ?`,
        [closeReason, paymentStatus, parsedRequestId]
      );
    } else {
      // A job that was paid keeps its technician: a refund has to take their share back.
      await conn.execute(
        `UPDATE service_requests
         SET status = 'cancelled',
             technician_id = ?,
             cancelled_at = NOW(),
             cancellation_reason = ?,
             closing_reason = ?,
             payment_status = ?,
             updated_at = NOW()
         WHERE id = ?`,
        [payments.paid ? existing.technician_id || null : null, closeReason, closeReason, paymentStatus, parsedRequestId]
      );
    }

    const closedOfferTechnicianIds = await closePendingOffers(conn, parsedRequestId);
    const [offerUpdateResult] = await conn.execute(
      `UPDATE dispatch_offers
       SET status = 'expired'
       WHERE service_request_id = ?
         AND LOWER(COALESCE(status, '')) = 'accepted'`,
      [parsedRequestId]
    );

    if (existing.technician_id) {
      await releaseTechnicianAvailability(conn, existing.technician_id, parsedRequestId);
    }

    await conn.commit();

    return {
      requestId: parsedRequestId,
      status: closeStatus,
      previousStatus,
      userId: existing.user_id || null,
      technicianId: existing.technician_id || null,
      paymentRowsUpdated: payments.updated,
      dispatchOffersUpdated: Number(offerUpdateResult?.affectedRows || 0) + closedOfferTechnicianIds.length,
      closedOfferTechnicianIds,
      alreadyTerminal: false,
    };
  } catch (error) {
    await conn.rollback();
    throw mapStorageError(error);
  } finally {
    conn.release();
  }
}

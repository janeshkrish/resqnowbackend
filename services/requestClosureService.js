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

/**
 * Performs a status close/cancel flow atomically:
 * 1) update request status
 * 2) update payments status for completed/cancelled requests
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
      `SELECT id, user_id, technician_id, status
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

    if (alreadyInFinalState) {
      const paymentStatus = closeStatus === "completed" ? "completed" : "cancelled";
      const paymentSettled = closeStatus === "completed";
      await conn.execute(
        `UPDATE service_requests
         SET payment_status = ?,
             closing_reason = ?,
             updated_at = NOW()
         WHERE id = ?`,
        [paymentStatus, closeReason, parsedRequestId]
      );
      const [paymentUpdateResult] = await conn.execute(
        `UPDATE payments
         SET status = ?,
             is_settled = ?
         WHERE service_request_id = ?
           AND LOWER(COALESCE(status, '')) NOT IN (?, 'refunded', 'partially_refunded', 'duplicate')`,
        [paymentStatus, paymentSettled, parsedRequestId, paymentStatus]
      );
      await conn.commit();
      return {
        requestId: parsedRequestId,
        status: closeStatus,
        previousStatus,
        userId: existing.user_id || null,
        technicianId: existing.technician_id || null,
        paymentRowsUpdated: Number(paymentUpdateResult?.affectedRows || 0),
        alreadyTerminal: true,
      };
    }

    if (closeStatus === "completed") {
      if (previousStatus === "cancelled") {
        throw createHttpError("Cancelled request cannot be marked as completed.", 409);
      }

      await conn.execute(
        `UPDATE service_requests
         SET status = 'completed',
             completed_at = COALESCE(completed_at, NOW()),
             cancelled_at = NULL,
             cancellation_reason = NULL,
             closing_reason = ?,
             payment_status = 'completed',
             updated_at = NOW()
         WHERE id = ?`,
        [closeReason, parsedRequestId]
      );
    } else {
      await conn.execute(
        `UPDATE service_requests
         SET status = 'cancelled',
             technician_id = NULL,
             cancelled_at = NOW(),
             cancellation_reason = ?,
             closing_reason = ?,
             payment_status = 'cancelled',
             updated_at = NOW()
         WHERE id = ?`,
        [closeReason, closeReason, parsedRequestId]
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

    const paymentStatus = closeStatus === "completed" ? "completed" : "cancelled";
    const paymentSettled = closeStatus === "completed";
    const [paymentUpdateResult] = await conn.execute(
      `UPDATE payments
       SET status = ?,
           is_settled = ?
       WHERE service_request_id = ?
         AND LOWER(COALESCE(status, '')) NOT IN (?, 'refunded', 'partially_refunded', 'duplicate')`,
      [paymentStatus, paymentSettled, parsedRequestId, paymentStatus]
    );
    const paymentRowsUpdated = Number(paymentUpdateResult?.affectedRows || 0);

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
      paymentRowsUpdated,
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

import crypto from "crypto";
import { recordId, shortId } from "../models/identifiers.js";
import { getPool } from "../db.js";
import {
  createWalletTransaction,
  ensureTechnicianWallet,
  getWalletCreditByPaymentIdForUpdate,
  updatePaymentLedgerSnapshot,
  updateTechnicianWalletSnapshot,
  withTransaction,
} from "../repositories/marketplaceRepository.js";
import {
  EXTRA_PAYMENT_STATUS,
  PAYMENT_TO_TECHNICIAN_STATUS,
  REFUND_STATUS,
  WALLET_ENTRY_DIRECTION,
  WALLET_ENTRY_TYPE,
} from "../models/marketplaceConstants.js";
import { roundMoney, subtractMoney } from "../utils/money.js";
import { raiseAdminAlert } from "./adminAlerts.js";
import {
  createRazorpayRefund,
  describeGatewayError,
  findRazorpayRefund,
  gatewayErrorDetails,
  isGatewayError,
  isRazorpayConfigured,
} from "./razorpayGateway.js";

// Refunds (BUG-031). A refund is written down before any money moves:
//
//   1. With the payment locked, check the amount, the payment and the technician's wallet, take the
//      technician's share back, and save the refund as "started".
//   2. Ask Razorpay to send it. The refund's own reference is the key by which Razorpay recognises a
//      repeat, so asking twice never pays twice.
//   3. Razorpay accepts: "processed" ("pending" while the bank works on it). Razorpay says no: step 1 is
//      put back and the refund is "failed". No clear answer (time-out, lost connection, our save failed):
//      it stays "started", which blocks another refund of that payment, and finishOpenRefunds() asks again.

const OPEN = [REFUND_STATUS.started, REFUND_STATUS.pending];
const REPEAT_WINDOW_SECONDS = 120;
const MAX_KEY = 128;
const MAX_TEXT = 255;

/** A refund that may not go ahead. The message is for the admin; nothing was sent and nothing changed. */
function refuse(message, statusCode = 409, code = "REFUND_NOT_ALLOWED") {
  return Object.assign(new Error(message), { statusCode, code });
}

const rupees = (amount) => `₹${roundMoney(amount).toLocaleString("en-IN")}`;

function parseMetadata(value) {
  if (value && typeof value === "object") return value;
  try { return JSON.parse(value) || {}; } catch { return {}; }
}

/** The refund's number in our records, and Razorpay's key for it: letters, digits and hyphens only. */
function nextRefundReference() {
  return `REFUND-${Date.now()}-${crypto.randomBytes(4).toString("hex").toUpperCase()}`;
}

function buildRefundStatus(totalAmount, refundedAmount) {
  const refunded = roundMoney(refundedAmount);
  if (refunded <= 0) return "none";
  return refunded >= roundMoney(totalAmount) ? "fully_refunded" : "partially_refunded";
}

function buildRefundIdempotencyKey({ paymentId, refundAmount, idempotencyKey }) {
  return String(idempotencyKey || "").trim() || `refund:${paymentId}:${refundAmount == null ? "full" : roundMoney(refundAmount)}`;
}

/** Runs the transaction again if MySQL picked it as a deadlock victim. Nothing has been sent at that point. */
async function inTransaction(handler) {
  const pool = await getPool();
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await withTransaction(pool, handler);
    } catch (error) {
      const deadlock = error?.code === "ER_LOCK_DEADLOCK" || Number(error?.errno) === 1213;
      if (!deadlock || attempt >= 3) throw error;
    }
  }
}

/** Locks the request, then its payment: the order every other payment change uses. */
async function lockPayment(conn, paymentId) {
  const [found] = await conn.query("SELECT service_request_id FROM payments WHERE id = ? LIMIT 1", [paymentId]);
  if (!found[0]) return null;
  const [requests] = await conn.query(
    "SELECT id, technician_id, payment_status FROM service_requests WHERE id = ? LIMIT 1 FOR UPDATE",
    [found[0].service_request_id]
  );
  const [payments] = await conn.query("SELECT * FROM payments WHERE id = ? LIMIT 1 FOR UPDATE", [paymentId]);
  return requests[0] && payments[0] ? { request: requests[0], payment: payments[0] } : null;
}

function describeRefund(row, extra = {}) {
  const started = row.status === REFUND_STATUS.started;
  return {
    success: true,
    alreadyProcessed: false,
    refundId: recordId(row.id),
    paymentId: recordId(row.payment_id),
    status: row.status,
    refundedAmount: roundMoney(row.amount || 0),
    technicianAdjustmentAmount: roundMoney(row.technician_adjustment_amount || 0),
    gatewayRefundId: row.external_reference || null,
    ...(started ? { message: "Razorpay has not confirmed this refund yet. ResQNow keeps checking and finishes it by itself. Do not send it again." } : {}),
    ...extra,
  };
}

/**
 * Takes the technician's share of the refund back out of their wallet: the same part of their credit for this
 * payment as the refund is of the bill. (Not of base_amount: that is the customer's price and can include tax.)
 * The refund that empties the payment takes whatever is left, so parts add up to the credit exactly.
 */
async function takeBackFromTechnician(conn, { payment, request, amount, isLast, takenBefore, reference, adminId }) {
  if (!request.technician_id) return { walletTransactionId: null, adjustment: 0 };
  if (String(payment.payment_to_technician_status || "").trim().toLowerCase() === PAYMENT_TO_TECHNICIAN_STATUS.completed) {
    throw refuse("Cannot auto-refund after technician payout is completed. Manual recovery is required.");
  }
  const credit = await getWalletCreditByPaymentIdForUpdate(conn, payment.id);
  if (!credit) throw refuse("The technician's wallet has no credit for this payment, so it cannot be refunded automatically.");

  const total = roundMoney(payment.amount || 0);
  const left = Math.max(0, roundMoney(subtractMoney(credit.amount || 0, takenBefore)));
  const adjustment = isLast ? left : Math.min(left, roundMoney(Number(credit.amount || 0) * (total > 0 ? amount / total : 0)));
  if (adjustment > roundMoney(subtractMoney(credit.amount || 0, credit.allocated_amount || 0))) {
    throw refuse("Refund would exceed the technician wallet credit available for reversal.");
  }
  if (adjustment <= 0) return { walletTransactionId: null, adjustment: 0 };

  const wallet = await ensureTechnicianWallet(conn, request.technician_id, payment.currency || "INR");
  if (!wallet) throw refuse("Technician wallet cannot be created because the technician no longer exists.");
  const balanceBefore = roundMoney(wallet.withdrawable_balance || 0);
  const balanceAfter = roundMoney(subtractMoney(balanceBefore, adjustment));
  if (balanceAfter < 0) throw refuse("Technician wallet balance is insufficient to reverse this refund automatically.");

  const walletTransactionId = await createWalletTransaction(conn, {
    walletId: wallet.id,
    technicianId: request.technician_id,
    serviceRequestId: request.id,
    paymentId: payment.id,
    entryType: WALLET_ENTRY_TYPE.adjustmentDebit,
    direction: WALLET_ENTRY_DIRECTION.debit,
    amount: adjustment,
    allocatedAmount: 0,
    balanceBefore,
    balanceAfter,
    description: `Refund reversal for payment #${payment.id}`,
    referenceType: "payment",
    referenceId: String(payment.id),
    idempotencyKey: `refund-adjustment:${reference}`,
    metadata: { paymentId: payment.id, refundAmount: amount, refundReference: reference, adminId: adminId || null },
  });
  await updateTechnicianWalletSnapshot(conn, wallet.id, {
    totalEarned: Math.max(0, roundMoney(subtractMoney(wallet.total_earned || 0, adjustment))),
    withdrawableBalance: balanceAfter,
    totalPaidOut: roundMoney(wallet.total_paid_out || 0),
    onHoldBalance: roundMoney(wallet.on_hold_balance || 0),
    lastTransactionAt: new Date(),
  });
  return { walletTransactionId, adjustment };
}

/** Step 1: every check and every change in our own records, all together or not at all. */
async function recordRefund({ paymentId, refundAmount, reason, adminId, idempotencyKey, externalReference, viaGateway }) {
  return inTransaction(async (conn) => {
    const locked = await lockPayment(conn, paymentId);
    if (!locked) throw refuse("Transaction not found.", 404, "TRANSACTION_NOT_FOUND");
    const { payment, request } = locked;

    // FOR UPDATE so a refund saved while we waited for the lock is seen.
    const [earlier] = await conn.query(
      `SELECT *, TIMESTAMPDIFF(SECOND, created_at, NOW()) AS age_seconds
       FROM payment_refunds
       WHERE payment_id = ?
       ORDER BY created_at DESC
       FOR UPDATE`,
      [paymentId]
    );
    const repeated = earlier.find((row) => row.idempotency_key === idempotencyKey);
    if (repeated) return { repeated: true, result: describeRefund(repeated, { alreadyProcessed: true, refundStatus: payment.refund_status || "none" }) };

    const inFlight = earlier.find((row) => row.status === REFUND_STATUS.started);
    if (inFlight) {
      throw refuse(`A refund of ${rupees(inFlight.amount)} for this payment is already being sent. Wait for it to finish.`, 409, "REFUND_IN_PROGRESS");
    }
    if (String(payment.payment_method || "").toLowerCase() !== "razorpay") {
      throw refuse("Refunds are supported only for platform-collected Razorpay payments.");
    }
    if (viaGateway && !payment.razorpay_payment_id) {
      throw refuse("This payment has no Razorpay payment number, so it cannot be refunded from here.");
    }
    const alreadyRefunded = roundMoney(payment.refunded_amount || 0);
    // A second payment for a job that is already paid: it goes back whole, and the job and the technician's share stay as they are.
    const extra = payment.status === EXTRA_PAYMENT_STATUS;
    const paid = extra || ["completed", "partially_refunded"].includes(String(payment.status || "").toLowerCase());
    if (!paid && alreadyRefunded <= 0) throw refuse("Only completed payments can be refunded.");

    const total = roundMoney(payment.amount || 0);
    const remaining = roundMoney(subtractMoney(total, alreadyRefunded));
    if (remaining <= 0) throw refuse("This payment is already fully refunded.");
    const amount = refundAmount == null ? remaining : roundMoney(refundAmount);
    if (amount <= 0) throw refuse("Refund amount must be greater than zero.");
    if (extra && amount !== remaining) throw refuse(`The customer paid twice for this job, so the whole second payment (${rupees(remaining)}) has to go back.`);
    if (amount > remaining) throw refuse(`Refund amount exceeds the remaining refundable amount (${rupees(remaining)}).`);
    if (externalReference && earlier.some((row) => row.status !== REFUND_STATUS.failed && row.external_reference === externalReference)) {
      throw refuse("This Razorpay refund is already recorded for this payment.");
    }
    if (viaGateway && earlier.some((row) => row.status !== REFUND_STATUS.failed && roundMoney(row.amount) === amount
      && Number(row.age_seconds) < REPEAT_WINDOW_SECONDS)) {
      throw refuse(`A refund of ${rupees(amount)} for this payment was just sent. If you really want to send the same amount again, wait two minutes.`, 409, "REFUND_REPEATED");
    }

    const reference = nextRefundReference();
    const { walletTransactionId, adjustment } = extra ? { walletTransactionId: null, adjustment: 0 } : await takeBackFromTechnician(conn, {
      payment,
      request,
      amount,
      isLast: amount === remaining,
      takenBefore: roundMoney(earlier.reduce((sum, row) => sum + (row.status === REFUND_STATUS.failed ? 0 : Number(row.technician_adjustment_amount || 0)), 0)),
      reference,
      adminId,
    });
    const refunded = roundMoney(alreadyRefunded + amount);
    const refundStatus = buildRefundStatus(total, refunded);
    const row = {
      payment_id: paymentId,
      refund_reference: reference,
      amount,
      technician_adjustment_amount: adjustment,
      status: viaGateway ? REFUND_STATUS.started : REFUND_STATUS.processed,
      reason: reason || null,
      external_reference: externalReference || null,
      razorpay_payment_id: payment.razorpay_payment_id,
      metadata: {
        paymentStatusBefore: payment.status,
        refundedAmountBefore: alreadyRefunded,
        requestPaymentStatusBefore: request.payment_status || null,
        paymentToTechnicianStatusBefore: payment.payment_to_technician_status || null,
        gateway: null,
      },
    };
    const [inserted] = await conn.execute(
      `INSERT INTO payment_refunds (
         refund_reference, idempotency_key, payment_id, service_request_id, technician_id, wallet_transaction_id,
         amount, technician_adjustment_amount, status, reason, external_reference, requested_by, processed_at, metadata
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        reference, idempotencyKey, paymentId, request.id, request.technician_id || null, walletTransactionId,
        amount, adjustment, row.status, row.reason, row.external_reference, adminId || null,
        viaGateway ? null : new Date(), JSON.stringify(row.metadata),
      ]
    );
    row.id = inserted.insertId;

    const state = refundStatus === "fully_refunded" ? "refunded" : "partially_refunded";
    await conn.execute("UPDATE payments SET refunded_amount = ?, refund_status = ?, status = ? WHERE id = ?", [refunded, refundStatus, state, paymentId]);
    await updatePaymentLedgerSnapshot(conn, paymentId, {
      paymentToTechnicianStatus: refundStatus === "fully_refunded" ? PAYMENT_TO_TECHNICIAN_STATUS.notApplicable : PAYMENT_TO_TECHNICIAN_STATUS.pending,
    });
    if (!extra) await conn.execute("UPDATE service_requests SET payment_status = ? WHERE id = ?", [state, request.id]);
    return { repeated: false, row, result: describeRefund(row, { totalRefundedAmount: refunded, refundStatus }) };
  }).catch((error) => {
    if (error?.code === "ER_DUP_ENTRY") throw refuse("This refund request was already used for another payment. Start the refund again.");
    throw error;
  });
}

/** A clear "no" from Razorpay. Time-outs, "busy", "still in progress" and server errors are not: the refund may exist. */
function isRefusal(error) {
  const status = Number(error?.statusCode);
  return isGatewayError(error) && status >= 400 && status < 500 && ![408, 409, 425, 429].includes(status);
}

/**
 * Step 2. Returns { sent } or { refused }; throws when Razorpay gave no clear answer.
 * `again`: an earlier try may have got through, so look for it before sending and before believing a "no".
 */
async function askRazorpay(row, { again = false } = {}) {
  const wanted = { razorpayPaymentId: row.razorpay_payment_id, reference: row.refund_reference };
  const earlier = again ? await findRazorpayRefund(wanted) : null;
  if (earlier) return { sent: earlier };
  try {
    return {
      sent: await createRazorpayRefund({
        ...wanted,
        amount: row.amount,
        // Built only from the saved row: Razorpay wants a retry to be the identical request.
        notes: { paymentId: String(row.payment_id), refund_reference: row.refund_reference, ...(row.reason ? { reason: String(row.reason).slice(0, 100) } : {}) },
      }),
    };
  } catch (error) {
    if (!isRefusal(error)) throw error;
    const sent = again ? await findRazorpayRefund(wanted) : null;
    return sent ? { sent } : { refused: gatewayErrorDetails(error) };
  }
}

/** Step 3, accepted. */
async function saveSent(row, gatewayRefund) {
  const status = String(gatewayRefund.status || "").toLowerCase() === REFUND_STATUS.pending ? REFUND_STATUS.pending : REFUND_STATUS.processed;
  const pool = await getPool();
  await pool.execute(
    `UPDATE payment_refunds
     SET status = ?, external_reference = ?, processed_at = ?, metadata = ?, updated_at = NOW()
     WHERE id = ? AND status IN ('started', 'pending')`,
    [status, gatewayRefund.id, new Date(), JSON.stringify({ ...parseMetadata(row.metadata), gateway: gatewayRefund }), row.id]
  );
  return status;
}

/** Step 3, refused: put back everything recordRefund() changed. Its key is freed, so the admin can try again. */
async function undoRefund(row, failure) {
  await inTransaction(async (conn) => {
    const locked = await lockPayment(conn, row.payment_id);
    const [rows] = await conn.query("SELECT * FROM payment_refunds WHERE id = ? LIMIT 1 FOR UPDATE", [row.id]);
    const refund = rows[0];
    if (!locked || !refund || !OPEN.includes(refund.status)) return;
    const { payment, request } = locked;
    const before = parseMetadata(refund.metadata);
    const adjustment = roundMoney(refund.technician_adjustment_amount || 0);

    const wallet = adjustment > 0 && refund.technician_id ? await ensureTechnicianWallet(conn, refund.technician_id, payment.currency || "INR") : null;
    if (wallet) {
      const balanceBefore = roundMoney(wallet.withdrawable_balance || 0);
      const balanceAfter = roundMoney(balanceBefore + adjustment);
      await createWalletTransaction(conn, {
        walletId: wallet.id,
        technicianId: refund.technician_id,
        serviceRequestId: request.id,
        paymentId: payment.id,
        entryType: WALLET_ENTRY_TYPE.adjustmentCredit,
        direction: WALLET_ENTRY_DIRECTION.credit,
        amount: adjustment,
        allocatedAmount: 0,
        balanceBefore,
        balanceAfter,
        description: `Refund did not go through for payment #${payment.id}`,
        referenceType: "payment",
        referenceId: String(payment.id),
        idempotencyKey: `refund-adjustment-undo:${refund.refund_reference}`,
        metadata: { paymentId: payment.id, refundReference: refund.refund_reference },
      });
      await updateTechnicianWalletSnapshot(conn, wallet.id, {
        totalEarned: roundMoney(Number(wallet.total_earned || 0) + adjustment),
        withdrawableBalance: balanceAfter,
        totalPaidOut: roundMoney(wallet.total_paid_out || 0),
        onHoldBalance: roundMoney(wallet.on_hold_balance || 0),
        lastTransactionAt: new Date(),
      });
    }

    // Another refund of this payment may have gone through since, so count from what is refunded now.
    const refunded = Math.max(0, roundMoney(subtractMoney(payment.refunded_amount || 0, refund.amount || 0)));
    const stillPartly = refunded > 0;
    const extra = before.paymentStatusBefore === EXTRA_PAYMENT_STATUS;
    const requestBefore = String(before.requestPaymentStatusBefore || "");
    await conn.execute("UPDATE payments SET refunded_amount = ?, refund_status = ?, status = ? WHERE id = ?",
      [refunded, buildRefundStatus(payment.amount, refunded), stillPartly ? "partially_refunded" : extra ? EXTRA_PAYMENT_STATUS : "completed", payment.id]);
    if (String(payment.payment_to_technician_status || "").toLowerCase() !== PAYMENT_TO_TECHNICIAN_STATUS.completed) {
      await updatePaymentLedgerSnapshot(conn, payment.id, {
        paymentToTechnicianStatus: (!stillPartly && before.paymentToTechnicianStatusBefore) || PAYMENT_TO_TECHNICIAN_STATUS.pending,
      });
    }
    if (!extra) await conn.execute("UPDATE service_requests SET payment_status = ? WHERE id = ?",
      [stillPartly ? "partially_refunded" : (requestBefore && !requestBefore.includes("refunded") ? requestBefore : "completed"), request.id]);
    await conn.execute(
      `UPDATE payment_refunds
       SET status = ?, idempotency_key = NULL, external_reference = COALESCE(?, external_reference), metadata = ?, updated_at = NOW()
       WHERE id = ?`,
      [REFUND_STATUS.failed, failure.gateway?.id || null,
        JSON.stringify({ ...before, idempotencyKey: refund.idempotency_key, failure: { reason: failure.reason, at: new Date().toISOString() }, gateway: failure.gateway || null }), refund.id]
    );
  });
}

const refusalText = ({ status, reason }) => (status === 401
  ? "Razorpay did not accept ResQNow's payment keys."
  : `Razorpay did not accept this refund${reason ? `: ${reason.replace(/[.\s]+$/, "")}` : ""}.`);

/** Acts on Razorpay's answer. Returns the refund's new status and, when it failed, why. */
async function settle(row, { sent, refused }) {
  if (sent && String(sent.status || "").toLowerCase() !== REFUND_STATUS.failed) return { status: await saveSent(row, sent) };
  const reason = refused ? refusalText(refused) : "Razorpay could not complete this refund.";
  await undoRefund(row, { reason, gateway: sent || null });
  return { status: REFUND_STATUS.failed, reason };
}

export async function refundMarketplacePayment({
  paymentId,
  refundAmount = null,
  reason = "",
  adminId,
  externalReference = "",
  idempotencyKey = "",
  useGateway = true,
  gatewayRefundId = "",
}) {
  const key = buildRefundIdempotencyKey({ paymentId, refundAmount, idempotencyKey });
  if (key.length > MAX_KEY) throw refuse("The refund key is too long.", 400, "INVALID_REFUND_KEY");
  // A refund made on Razorpay's own site is only written down.
  const madeElsewhere = String(gatewayRefundId || "").trim();
  const viaGateway = Boolean(useGateway) && !madeElsewhere;
  if (viaGateway && !isRazorpayConfigured()) {
    throw refuse("Refunds are unavailable: the Razorpay keys are not set on the server.", 503, "PAYMENT_GATEWAY_NOT_CONFIGURED");
  }

  const { repeated, row, result } = await recordRefund({
    paymentId,
    refundAmount,
    reason: String(reason || "").trim().slice(0, MAX_TEXT),
    adminId,
    idempotencyKey: key,
    externalReference: (madeElsewhere || String(externalReference || "").trim()).slice(0, MAX_TEXT),
    viaGateway,
  });
  if (repeated || !viaGateway) return result;

  let outcome;
  let answer;
  try {
    answer = await askRazorpay(row);
    outcome = await settle(row, answer);
  } catch (error) {
    // Still "started": finishOpenRefunds() takes it from here.
    console.error(`[Refunds] ${row.refund_reference} is not confirmed yet: ${describeGatewayError(error)}`);
    return result;
  }
  if (outcome.status === REFUND_STATUS.failed) {
    throw refuse(`${outcome.reason} No money was sent and nothing was changed.`, 502, "REFUND_REFUSED");
  }
  const { message, ...confirmed } = result;
  return { ...confirmed, status: outcome.status, gatewayRefundId: answer.sent.id };
}

/**
 * Finishes refunds that have no final answer yet: "started" ones after two minutes (longer than any request
 * to Razorpay is waited for), and ones the bank is working on ("pending") once an hour.
 */
export async function finishOpenRefunds({ onChange = () => {} } = {}) {
  if (!isRazorpayConfigured()) return { checked: 0, finished: 0 };
  const pool = await getPool();
  const [rows] = await pool.query(
    `SELECT r.*, p.razorpay_payment_id
     FROM payment_refunds r
     JOIN payments p ON p.id = r.payment_id
     WHERE (r.status = 'started' AND r.updated_at < NOW() - INTERVAL 2 MINUTE)
        OR (r.status = 'pending' AND r.updated_at < NOW() - INTERVAL 1 HOUR)
     ORDER BY r.updated_at
     LIMIT 20`
  );
  let finished = 0;
  for (const row of rows) {
    try {
      const pending = row.status === REFUND_STATUS.pending;
      const answer = pending
        ? { sent: await findRazorpayRefund({ razorpayPaymentId: row.razorpay_payment_id, reference: row.refund_reference }) }
        : await askRazorpay(row, { again: true });
      if (pending && !answer.sent) throw new Error("Razorpay does not list this refund.");
      const { status, reason } = await settle(row, answer);
      if (status === row.status) continue;
      finished += 1;
      if (status === REFUND_STATUS.failed) {
        console.error(`[Refunds] ${row.refund_reference} did not go through: ${reason}`);
        await raiseAdminAlert({ pool, title: "A refund did not go through", requestId: recordId(row.service_request_id),
          message: `Job #${shortId(row.service_request_id)}: the refund of ${rupees(row.amount)} for payment ${row.razorpay_payment_id} did not go through. ${reason} Please refund it in Razorpay.` });
      }
      onChange({ paymentId: recordId(row.payment_id), status });
    } catch (error) {
      console.error(`[Refunds] ${row.refund_reference} is still open: ${describeGatewayError(error)}`);
      await pool.execute("UPDATE payment_refunds SET updated_at = NOW() WHERE id = ?", [row.id]).catch(() => {});
    }
  }
  return { checked: rows.length, finished };
}

/** Looks for open refunds every minute, one run at a time. */
export function startRefundFollowUp({ intervalMs = 60_000, onChange, run = () => finishOpenRefunds({ onChange }) } = {}) {
  let busy = false;
  const timer = setInterval(async () => {
    if (busy) return;
    busy = true;
    try { await run(); } catch (error) { console.error("[Refunds] follow-up failed:", error?.message || error); } finally { busy = false; }
  }, intervalMs);
  timer.unref?.();
  return { stop: () => clearInterval(timer) };
}

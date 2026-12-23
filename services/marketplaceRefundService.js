import { recordId } from "../models/identifiers.js";
import crypto from "crypto";
import Razorpay from "razorpay";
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
  PAYMENT_TO_TECHNICIAN_STATUS,
  WALLET_ENTRY_DIRECTION,
  WALLET_ENTRY_TYPE,
} from "../models/marketplaceConstants.js";
import { roundMoney, subtractMoney } from "../utils/money.js";
import { gatewayErrorDetails, isGatewayError } from "./razorpayGateway.js";

const RAZORPAY_KEY_ID = String(process.env.RAZORPAY_KEY_ID || "").trim();
const RAZORPAY_KEY_SECRET = String(process.env.RAZORPAY_KEY_SECRET || "").trim();
const hasRazorpayConfig = Boolean(
  RAZORPAY_KEY_ID &&
  RAZORPAY_KEY_SECRET &&
  !RAZORPAY_KEY_ID.includes("placeholder") &&
  !RAZORPAY_KEY_SECRET.includes("placeholder")
);

const razorpay = hasRazorpayConfig
  ? new Razorpay({
      key_id: RAZORPAY_KEY_ID,
      key_secret: RAZORPAY_KEY_SECRET,
    })
  : null;

// How a refund is made (one row in payment_refunds for each refund):
//
//   1. startRefund: with the payment locked, everything is checked and a "started" row is saved. While
//      that row is open, any other refund of the same payment is refused, so two clicks, or two admins,
//      can never both reach Razorpay.
//   2. Razorpay is asked, with the row's own reference as its idempotency key.
//   3. finishRefund: the wallet, the payment and the booking are updated and the row becomes "processed".
//
// If Razorpay clearly refuses, the row becomes "failed" and a new refund can be made. If its answer never
// arrived, the row becomes "unconfirmed": the money may have moved. The next try then continues the same
// refund: it first asks Razorpay whether that refund exists, and only sends it again when it does not.

export const REFUND_STATUS = Object.freeze({
  started: "started",
  unconfirmed: "unconfirmed",
  failed: "failed",
  processed: "processed",
});
const OPEN_STATUSES = [REFUND_STATUS.started, REFUND_STATUS.unconfirmed];
// A "started" row this old belongs to a server that stopped halfway; it can be continued.
const STARTED_STALE_SECONDS = 120;
const GATEWAY_TIMEOUT_MS = 30_000;

export class RefundInProgressError extends Error {
  constructor(message) {
    super(message);
    this.code = "REFUND_IN_PROGRESS";
    this.statusCode = 409;
  }
}

function nextRefundReference() {
  const nonce = crypto.randomBytes(4).toString("hex").toUpperCase();
  return `REFUND-${Date.now()}-${nonce}`;
}

function buildRefundStatus(totalAmount, refundedAmount) {
  const total = roundMoney(totalAmount);
  const refunded = roundMoney(refundedAmount);
  if (refunded <= 0) return "none";
  if (refunded >= total) return "fully_refunded";
  return "partially_refunded";
}

function buildRefundIdempotencyKey({ paymentId, refundAmount = null, idempotencyKey = "" }) {
  if (String(idempotencyKey || "").trim()) {
    return String(idempotencyKey).trim();
  }
  return `refund:${paymentId}:${refundAmount == null ? "full" : roundMoney(refundAmount)}`;
}

function mapExistingRefundRow(row) {
  return {
    success: true,
    alreadyProcessed: true,
    refundId: recordId(row.id),
    paymentId: recordId(row.payment_id),
    refundedAmount: roundMoney(row.amount || 0),
    totalRefundedAmount: null,
    refundStatus: row.status || "processed",
    technicianAdjustmentAmount: roundMoney(row.technician_adjustment_amount || 0),
    gatewayRefundId: row.external_reference || null,
  };
}

function parseMetadata(value) {
  try { return (typeof value === "string" ? JSON.parse(value) : value) || {}; } catch { return {}; }
}

/** Nothing outside the database happens inside these transactions, so a deadlock is simply tried again. */
async function refundTransaction(pool, work) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await withTransaction(pool, work);
    } catch (error) {
      if (attempt >= 4 || error?.code !== "ER_LOCK_DEADLOCK") throw error;
      await new Promise((resolve) => setTimeout(resolve, 20 * attempt + Math.random() * 30));
    }
  }
}

async function lockPayment(conn, paymentId) {
  const [rows] = await conn.query(
    `SELECT
       p.*,
       sr.id AS request_id,
       sr.technician_id
     FROM payments p
     JOIN service_requests sr ON sr.id = p.service_request_id
     WHERE p.id = ?
     LIMIT 1
     FOR UPDATE`,
    [paymentId]
  );
  if (!rows[0]) throw new Error("Transaction not found.");
  return rows[0];
}

/** Every rule a refund must pass, and what it takes back from the technician. Read with the payment locked. */
async function checkRefund(conn, payment, refundAmount) {
  if (String(payment.payment_method || "").toLowerCase() !== "razorpay") {
    throw new Error("Refunds are supported only for platform-collected Razorpay payments.");
  }
  const status = String(payment.status || "").toLowerCase();
  const alreadyRefunded = roundMoney(payment.refunded_amount || 0);
  if (!["completed", "partially_refunded"].includes(status) && alreadyRefunded <= 0) {
    throw new Error("Only completed payments can be refunded.");
  }

  const totalAmount = roundMoney(payment.amount || 0);
  const remaining = roundMoney(subtractMoney(totalAmount, alreadyRefunded));
  const amount = refundAmount == null ? remaining : roundMoney(refundAmount);
  if (amount <= 0) throw new Error("Refund amount must be greater than zero.");
  if (amount > remaining) throw new Error("Refund amount exceeds the remaining refundable amount.");

  const plan = { amount, totalAmount, alreadyRefunded, technicianAdjustmentAmount: 0, wallet: null };
  if (!payment.technician_id) return plan;

  const payoutStatus = String(payment.payment_to_technician_status || "").trim().toLowerCase();
  if (payoutStatus === PAYMENT_TO_TECHNICIAN_STATUS.completed) {
    throw new Error("Cannot auto-refund after technician payout is completed. Manual recovery is required.");
  }
  const walletCredit = await getWalletCreditByPaymentIdForUpdate(conn, payment.id);
  if (!walletCredit) throw new Error("Wallet credit record not found for this payment.");

  const creditRemaining = roundMoney(subtractMoney(roundMoney(walletCredit.amount || 0), walletCredit.allocated_amount || 0));
  const refundRatio = totalAmount > 0 ? amount / totalAmount : 0;
  plan.technicianAdjustmentAmount = roundMoney((payment.base_amount || payment.technician_amount || 0) * refundRatio);
  if (plan.technicianAdjustmentAmount > creditRemaining) {
    throw new Error("Refund would exceed the technician wallet credit available for reversal.");
  }
  if (plan.technicianAdjustmentAmount > 0) {
    plan.wallet = await ensureTechnicianWallet(conn, payment.technician_id, payment.currency || "INR");
    if (!plan.wallet) throw new Error("Technician wallet cannot be created because the technician no longer exists.");
    if (roundMoney(subtractMoney(plan.wallet.withdrawable_balance || 0, plan.technicianAdjustmentAmount)) < 0) {
      throw new Error("Technician wallet balance is insufficient to reverse this refund automatically.");
    }
  }
  return plan;
}

/**
 * Saves the "started" row, or finds the open one to continue.
 * `done` is set when this very refund was already made.
 */
async function startRefund(pool, { paymentId, refundAmount, reason, adminId, idempotencyKey, gatewayRefundId, externalReference }) {
  return refundTransaction(pool, async (conn) => {
    // Everyone refunding this payment waits here, one at a time.
    const payment = await lockPayment(conn, paymentId);
    const [rows] = await conn.query(
      "SELECT *, TIMESTAMPDIFF(SECOND, updated_at, NOW()) AS age_seconds FROM payment_refunds WHERE payment_id = ? FOR UPDATE",
      [paymentId]
    );

    const same = rows.find((row) => row.idempotency_key === idempotencyKey);
    if (same && !OPEN_STATUSES.includes(same.status)) return { done: mapExistingRefundRow(same) };

    const open = rows.find((row) => OPEN_STATUSES.includes(row.status));
    if (open) {
      if (open.status === REFUND_STATUS.started && Number(open.age_seconds) < STARTED_STALE_SECONDS && !gatewayRefundId) {
        throw new RefundInProgressError("A refund for this payment is already being made. Check the refund history in a minute.");
      }
      const wanted = refundAmount == null ? roundMoney(open.amount) : roundMoney(refundAmount);
      if (wanted !== roundMoney(open.amount)) {
        throw new RefundInProgressError(`An earlier refund of Rs ${roundMoney(open.amount)} for this payment is not confirmed yet. Send that same amount again to finish it first.`);
      }
      const reference = gatewayRefundId || open.external_reference || null;
      await conn.execute(
        "UPDATE payment_refunds SET status = ?, external_reference = ?, updated_at = NOW() WHERE id = ?",
        [REFUND_STATUS.started, reference, open.id]
      );
      return { refund: { ...open, external_reference: reference }, payment, continued: true };
    }

    const plan = await checkRefund(conn, payment, refundAmount);
    const refund = {
      refund_reference: nextRefundReference(),
      amount: plan.amount,
      reason: reason || null,
      external_reference: gatewayRefundId || externalReference || null,
      requested_by: adminId || null,
    };
    const [result] = await conn.execute(
      `INSERT INTO payment_refunds (
         refund_reference, idempotency_key, payment_id, service_request_id, technician_id,
         amount, technician_adjustment_amount, status, reason, external_reference, requested_by, metadata
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        refund.refund_reference,
        idempotencyKey,
        paymentId,
        payment.request_id,
        payment.technician_id || null,
        plan.amount,
        plan.technicianAdjustmentAmount,
        REFUND_STATUS.started,
        refund.reason,
        refund.external_reference,
        refund.requested_by,
        JSON.stringify({ paymentStatusBefore: payment.status, refundedAmountBefore: plan.alreadyRefunded }),
      ]
    );
    return { refund: { ...refund, id: recordId(result.insertId) }, payment, continued: false };
  });
}

/** Moves the money in our own books: technician wallet, payment and booking. */
async function finishRefund(pool, { paymentId, refundId, gatewayRefundId, gatewayMetadata, adminId }) {
  return refundTransaction(pool, async (conn) => {
    const payment = await lockPayment(conn, paymentId);
    const [[refund]] = await conn.query("SELECT * FROM payment_refunds WHERE id = ? FOR UPDATE", [refundId]);
    if (refund.status === REFUND_STATUS.processed) return mapExistingRefundRow(refund);

    const plan = await checkRefund(conn, payment, refund.amount);
    let walletTransactionId = null;
    if (plan.wallet) {
      const balanceBefore = roundMoney(plan.wallet.withdrawable_balance || 0);
      const balanceAfter = roundMoney(subtractMoney(balanceBefore, plan.technicianAdjustmentAmount));
      walletTransactionId = await createWalletTransaction(conn, {
        walletId: plan.wallet.id,
        technicianId: payment.technician_id,
        serviceRequestId: payment.request_id,
        paymentId,
        entryType: WALLET_ENTRY_TYPE.adjustmentDebit,
        direction: WALLET_ENTRY_DIRECTION.debit,
        amount: plan.technicianAdjustmentAmount,
        allocatedAmount: 0,
        balanceBefore,
        balanceAfter,
        description: `Refund reversal for payment #${paymentId}`,
        referenceType: "payment",
        referenceId: String(paymentId),
        idempotencyKey: `refund-adjustment:${paymentId}:${roundMoney(plan.alreadyRefunded + plan.amount)}`,
        metadata: { paymentId, refundAmount: plan.amount, adminId: adminId || null, gatewayRefundId: gatewayRefundId || null },
      });
      await updateTechnicianWalletSnapshot(conn, plan.wallet.id, {
        totalEarned: Math.max(0, roundMoney(subtractMoney(plan.wallet.total_earned || 0, plan.technicianAdjustmentAmount))),
        withdrawableBalance: balanceAfter,
        totalPaidOut: roundMoney(plan.wallet.total_paid_out || 0),
        onHoldBalance: roundMoney(plan.wallet.on_hold_balance || 0),
        lastTransactionAt: new Date(),
      });
    }

    const nextRefundedAmount = roundMoney(plan.alreadyRefunded + plan.amount);
    const refundStatus = buildRefundStatus(plan.totalAmount, nextRefundedAmount);
    const paymentStatus = refundStatus === "fully_refunded" ? "refunded" : "partially_refunded";

    await conn.execute(
      `UPDATE payment_refunds
       SET status = ?, wallet_transaction_id = ?, technician_adjustment_amount = ?, external_reference = ?, processed_at = ?, metadata = ?
       WHERE id = ?`,
      [
        REFUND_STATUS.processed, walletTransactionId, plan.technicianAdjustmentAmount, gatewayRefundId || null, new Date(),
        JSON.stringify({ ...parseMetadata(refund.metadata), gateway: gatewayMetadata || null }), refundId,
      ]
    );
    await conn.execute(
      "UPDATE payments SET refunded_amount = ?, refund_status = ?, status = ? WHERE id = ?",
      [nextRefundedAmount, refundStatus, paymentStatus, paymentId]
    );
    await updatePaymentLedgerSnapshot(conn, paymentId, {
      paymentToTechnicianStatus:
        refundStatus === "fully_refunded" ? PAYMENT_TO_TECHNICIAN_STATUS.notApplicable : PAYMENT_TO_TECHNICIAN_STATUS.pending,
    });
    await conn.execute("UPDATE service_requests SET payment_status = ? WHERE id = ?", [paymentStatus, payment.request_id]);

    return {
      success: true,
      refundId: recordId(refundId),
      paymentId,
      refundedAmount: plan.amount,
      totalRefundedAmount: nextRefundedAmount,
      refundStatus,
      technicianAdjustmentAmount: plan.technicianAdjustmentAmount,
      gatewayRefundId: gatewayRefundId || null,
      alreadyProcessed: false,
    };
  });
}

/** Razorpay said no: nothing was refunded, so the key is given back and the refund can be made again. */
const failRefund = (pool, refundId, error) => pool.execute(
  "UPDATE payment_refunds SET status = ?, idempotency_key = NULL, metadata = JSON_SET(COALESCE(metadata, JSON_OBJECT()), '$.failure', ?) WHERE id = ?",
  [REFUND_STATUS.failed, String(gatewayErrorDetails(error).reason || error?.message || "refused").slice(0, 200), refundId]
);

const markUnconfirmed = (pool, refundId) => pool.execute(
  "UPDATE payment_refunds SET status = ? WHERE id = ? AND status = ?",
  [REFUND_STATUS.unconfirmed, refundId, REFUND_STATUS.started]
);

/** The two Razorpay calls a refund needs. The SDK cannot send the idempotency header, so refunds are posted here. */
export function createRefundGateway({ keyId = RAZORPAY_KEY_ID, keySecret = RAZORPAY_KEY_SECRET, client = razorpay, request = fetch } = {}) {
  if (!client) return null;
  return {
    async create(gatewayPaymentId, body, idempotencyKey) {
      const response = await request(`https://api.razorpay.com/v1/payments/${encodeURIComponent(gatewayPaymentId)}/refund`, {
        method: "POST",
        headers: {
          Authorization: `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString("base64")}`,
          "Content-Type": "application/json",
          "X-Refund-Idempotency": idempotencyKey,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(GATEWAY_TIMEOUT_MS),
      });
      const answer = await response.json().catch(() => null);
      if (!response.ok) throw { statusCode: response.status, error: answer?.error || { description: `HTTP ${response.status}` } };
      if (!answer?.id) throw new Error("Razorpay sent an answer without a refund id.");
      return answer;
    },
    async find(gatewayPaymentId, refundReference) {
      const { items = [] } = await client.payments.fetchMultipleRefund(gatewayPaymentId, { count: 100 });
      return items.find((item) => item?.notes?.refund_reference === refundReference) || null;
    },
  };
}

// A clear "no" from Razorpay. 409 means the same refund is still being worked on there; 429 and 5xx say nothing about it.
const isRefusal = (error) => isGatewayError(error) && error.statusCode >= 400 && error.statusCode < 500 && ![408, 409, 429].includes(error.statusCode);

export async function refundMarketplacePayment({
  paymentId,
  refundAmount = null,
  reason = "",
  adminId,
  externalReference = "",
  idempotencyKey = "",
  useGateway = true,
  gatewayRefundId = "",
}, { gateway = createRefundGateway(), pool: suppliedPool } = {}) {
  const pool = suppliedPool || await getPool();
  const knownGatewayRefundId = String(gatewayRefundId || "").trim();
  const askGateway = useGateway && !knownGatewayRefundId;
  if (askGateway && !gateway) throw new Error("Razorpay refund gateway is not configured.");

  const { done, refund, payment, continued } = await startRefund(pool, {
    paymentId,
    refundAmount,
    reason,
    adminId,
    idempotencyKey: buildRefundIdempotencyKey({ paymentId, refundAmount, idempotencyKey }),
    gatewayRefundId: knownGatewayRefundId,
    // A reference typed by the admin is only a note until Razorpay has given its own.
    externalReference: askGateway ? "" : String(externalReference || "").trim(),
  });
  if (done) return done;

  let gatewayResponse = null;
  let reference = refund.external_reference || null;
  if (askGateway && !reference) {
    let looking = false;
    try {
      if (!payment.razorpay_payment_id) {
        throw { statusCode: 400, error: { description: "Razorpay payment reference is missing for this transaction." } };
      }
      looking = continued;
      gatewayResponse = continued ? await gateway.find(payment.razorpay_payment_id, refund.refund_reference) : null;
      looking = false;
      gatewayResponse ??= await gateway.create(payment.razorpay_payment_id, {
        amount: Math.round(roundMoney(refund.amount) * 100),
        speed: "normal",
        // The same words on every try: Razorpay refuses a repeated key with different contents.
        notes: { paymentId: String(paymentId), refund_reference: refund.refund_reference, ...(refund.reason ? { reason: refund.reason.slice(0, 100) } : {}) },
      }, refund.refund_reference);
      reference = gatewayResponse.id;
    } catch (error) {
      // A failed look-up says nothing about the refund itself.
      if (!looking && isRefusal(error)) {
        await failRefund(pool, refund.id, error);
        const refused = new Error(gatewayErrorDetails(error).reason || "Razorpay did not accept this refund.");
        refused.code = "REFUND_REFUSED";
        throw refused;
      }
      await markUnconfirmed(pool, refund.id);
      const unknown = new Error("Razorpay did not answer, so it is not certain that this refund was made. Send the same refund again: it continues this one and is never paid twice.");
      unknown.code = "REFUND_UNCONFIRMED";
      unknown.cause = error;
      throw unknown;
    }
    // Kept before anything else: from here on the money has moved.
    await pool.execute("UPDATE payment_refunds SET external_reference = ? WHERE id = ?", [reference, refund.id]);
  }

  try {
    return await finishRefund(pool, { paymentId, refundId: refund.id, gatewayRefundId: reference, gatewayMetadata: gatewayResponse, adminId });
  } catch (error) {
    await markUnconfirmed(pool, refund.id);
    if (reference) error.gatewayRefundId = reference;
    throw error;
  }
}

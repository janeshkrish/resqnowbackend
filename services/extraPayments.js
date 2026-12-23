import { recordId, shortId } from "../models/identifiers.js";
import { EXTRA_PAYMENT_STATUS, PAYMENT_TO_TECHNICIAN_STATUS, REFUND_STATUS } from "../models/marketplaceConstants.js";
import { withTransaction } from "../repositories/marketplaceRepository.js";
import { roundMoney } from "../utils/money.js";
import { raiseAdminAlert } from "./adminAlerts.js";
import { refundMarketplacePayment } from "./marketplaceRefundService.js";
import { describeGatewayError } from "./razorpayGateway.js";
import { findCompletedServiceSettlement } from "./servicePaymentSettlement.js";

// One job, one payment (T-05). A customer could pay online, not see it confirmed, and pay again.
//
//   Before a new payment starts, Razorpay is asked whether an earlier one went through after all.
//   If a second payment still arrives, it is sent back by itself and the admin is told.

/** A payment the bank has approved but not handed over yet. Older than this, it will not be captured any more. */
const BEING_CHECKED_MS = 30 * 60 * 1000;
const ANSWER_WITHIN_MS = 8000;

const rupees = (paise) => `₹${roundMoney(Number(paise) / 100).toLocaleString("en-IN")}`;
const lower = (value) => String(value || "").trim().toLowerCase();

function inTime(promise) {
  let timer;
  const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Razorpay did not answer in time.")), ANSWER_WITHIN_MS); });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

/**
 * Has an earlier online payment for this job gone through? Asks Razorpay about its unfinished orders.
 *   clear     nothing was paid
 *   captured  { orderId, payment }: the money has arrived
 *   checking  a payment is on its way, or was made and Razorpay cannot be reached
 */
export async function findEarlierOnlinePayment({ pool, gateway, requestId, now = Date.now() }) {
  const [rows] = await pool.query(
    `SELECT id, razorpay_order_id, razorpay_payment_id FROM payments
     WHERE service_request_id = ? AND payment_method = 'razorpay' AND razorpay_order_id IS NOT NULL
       AND settlement_key IS NULL AND LOWER(TRIM(status)) IN ('pending', 'processing')
     ORDER BY created_at DESC, id DESC LIMIT 5`,
    [requestId]
  );
  const answers = await Promise.all(rows.map(async (row) => {
    const orderId = row.razorpay_order_id;
    try {
      const tries = (await inTime(gateway.orders.fetchPayments(orderId)))?.items || [];
      const captured = tries.find((payment) => lower(payment.status) === "captured");
      if (captured) return { state: "captured", orderId, payment: captured };
      const onItsWay = tries.some((payment) => lower(payment.status) === "authorized" && now - Number(payment.created_at) * 1000 < BEING_CHECKED_MS);
      return { state: onItsWay ? "checking" : "clear" };
    } catch (error) {
      console.error(`[Payments] Razorpay could not say whether ${orderId} was paid: ${describeGatewayError(error)}`);
      // The app already showed us a payment for this order, so assume it is real.
      return { state: row.razorpay_payment_id ? "checking" : "clear" };
    }
  }));
  return answers.find((answer) => answer.state === "captured") || answers.find((answer) => answer.state === "checking") || { state: "clear" };
}

const amountMatches = (row, payment) => Number(payment.amount) === Math.round(Number(row.amount) * 100) &&
  lower(payment.currency) === lower(row.currency || "INR");

/**
 * What a captured payment that did not pay for its job is.
 *   settled   it did pay for the job: nothing to do
 *   returned  a second payment that already went back
 *   extra     a second payment, now marked so it can go back
 *   twice     a second payment on an order that was already paid: we have no record of its own to refund
 *   unused    the job is not paid by anything else
 */
async function markExtraPayment(pool, { orderId, payment }) {
  return withTransaction(pool, async (conn) => {
    const [[found]] = await conn.query(
      "SELECT id, service_request_id FROM payments WHERE razorpay_order_id = ? ORDER BY created_at DESC, id DESC LIMIT 1", [orderId]);
    const requestId = recordId(found?.service_request_id);
    if (!requestId) return { state: "settled" };
    await conn.query("SELECT id FROM service_requests WHERE id = ? FOR UPDATE", [requestId]);
    const [[row]] = await conn.query("SELECT * FROM payments WHERE id = ? FOR UPDATE", [found.id]);
    const status = lower(row.status);
    const same = row.razorpay_payment_id === payment.id;
    if (row.settlement_key != null || ["completed", "paid", "partially_refunded"].includes(status)) return { state: same ? "settled" : "twice", requestId };
    if (status === "refunded") return { state: same ? "returned" : "twice", requestId };
    if (status === EXTRA_PAYMENT_STATUS) return { state: same ? "extra" : "twice", requestId, paymentRowId: row.id };

    let settled = null;
    try { settled = await findCompletedServiceSettlement(conn, requestId); } catch (error) { if (error.statusCode !== 409) throw error; }
    if (!settled) return { state: "unused", requestId };
    if (!amountMatches(row, payment)) return { state: "twice", requestId };
    await conn.execute(
      "UPDATE payments SET status = ?, razorpay_payment_id = ?, captured_at = NOW(), payment_to_technician_status = ? WHERE id = ?",
      [EXTRA_PAYMENT_STATUS, payment.id, PAYMENT_TO_TECHNICIAN_STATUS.notApplicable, row.id]
    );
    return { state: "extra", requestId, paymentRowId: row.id };
  });
}

const WHY = {
  REQUEST_NOT_PAYABLE: "the job was cancelled",
  request_not_accepted: "no technician has accepted the job",
  stale_payment_quote: "the price of the job had changed",
};

/**
 * Money that arrived at Razorpay but did not pay for its job. A second payment for a job that is already paid
 * goes back to the customer by itself; anything else is for the admin to look at.
 * Returns { returned: true } when the customer gets the money back.
 */
export async function handleUnusedPayment({ pool, sockets, orderId, payment, reason, refund = refundMarketplacePayment }) {
  const { state, requestId, paymentRowId } = await markExtraPayment(pool, { orderId, payment });
  if (state === "settled") return { returned: false };
  if (state === "returned") return { returned: true };

  const money = `${rupees(payment.amount)} (${payment.id})`;
  const tell = (title, text) => raiseAdminAlert({ pool, sockets, title, requestId, once: true, message: `Job #${shortId(requestId)}: ${text}` });
  if (state === "unused") {
    await tell("A payment needs you",
      `${money} arrived but was not used, because ${WHY[reason] || `our records do not match it (${reason})`}. Check the job and refund the customer in Razorpay if needed.`);
    return { returned: false };
  }
  if (state === "twice") {
    await tell("Customer paid twice", `a second payment of ${money} arrived. Please refund it in Razorpay.`);
    return { returned: false };
  }
  try {
    const result = await refund({ paymentId: paymentRowId, reason: "Paid twice for the same job", idempotencyKey: `duplicate:${payment.id}` });
    if (result.status === REFUND_STATUS.failed) throw new Error("An earlier try did not go through.");
    await tell("Customer paid twice", `the second payment of ${money} is being sent back to the customer. Nothing to do.`);
    return { returned: true };
  } catch (error) {
    console.error(`[Payments] Extra payment ${payment.id} was not sent back:`, error?.message || error);
    await tell("Customer paid twice", `the second payment of ${money} could not be sent back by itself. Please refund it in Razorpay.`);
    return { returned: false };
  }
}

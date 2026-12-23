import assert from "node:assert/strict";
import crypto from "node:crypto";
import { after, beforeEach, mock, test } from "node:test";
import mysql from "mysql2/promise";
import Razorpay from "razorpay";
import { createRefundDatabase, REFUND_TABLES } from "./helpers/refundDatabase.mjs";

// T-05: a customer who paid online but never saw it confirmed could pay again, online or in cash, and both
// payments were kept. T-36: an online payment was accepted before the work was done. T-48: a paid towing job
// stayed open. These run the real routes on the real tables; only Razorpay is a stand-in.

const SECRET = "one-payment-fixture-secret";
Object.assign(process.env, { NODE_ENV: "test", DB_MIGRATION_MODE: "off", DB_HOST: "simulated.invalid", DB_NAME: "fixture", DB_USER: "fixture",
  DB_PASSWORD: "fixture", RAZORPAY_KEY_ID: "rzp_test_one_payment", RAZORPAY_KEY_SECRET: SECRET, RAZORPAY_WEBHOOK_SECRET: SECRET, JWT_SECRET: SECRET });
const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const [USER, TECH, JOB, FIRST, SECOND, ADMIN] = Array.from({ length: 6 }, (_, n) => id(n + 1));

const MORE = ["users", "invoices", "notifications", "dispatch_offers", "platform_pricing_config", "withdrawal_requests", "request_timeline", "technician_dues"];
const database = await createRefundDatabase({ more: MORE });
const raw = database.driver;
await raw.query("ALTER TABLE technicians ADD COLUMN fleet_dispatch TINYINT(1) NOT NULL DEFAULT 0"); // as models/fleetTripsSchema.js does
const createPool = mock.method(mysql, "createPool", () => ({ query: (...a) => raw.query(...a), execute: (...a) => raw.execute(...a), getConnection: () => raw.getConnection(), end: async () => {} }));

const razorpay = {};
const gateway = mock.method(Razorpay.prototype, "addResources", function () {
  this.orders = {
    create: async (data) => { razorpay.orders.push(data); return { id: `order_new_${razorpay.orders.length}`, amount: data.amount, currency: data.currency }; },
    fetchPayments: async (orderId) => {
      razorpay.asked.push(orderId);
      if (razorpay.down) throw new Error("connect ETIMEDOUT");
      return { items: razorpay.payments.filter((item) => item.order_id === orderId) };
    },
  };
  this.payments = { fetch: async (paymentId) => {
    if (razorpay.down) throw new Error("connect ETIMEDOUT");
    return razorpay.payments.find((item) => item.id === paymentId);
  } };
});
const network = mock.method(globalThis, "fetch", async (address, { method = "GET", headers = {}, body } = {}) => {
  const [, paymentId, action] = new URL(address).pathname.match(/^\/v1\/payments\/([^/]+)\/(refunds?)$/) || [];
  if (method === "GET") { assert.equal(action, "refunds"); return { ok: true, status: 200, json: async () => ({ items: [] }) }; }
  const refund = { paymentId, key: headers["X-Refund-Idempotency"], amount: JSON.parse(body).amount };
  razorpay.refunds.push(refund);
  if (razorpay.refuseRefund) return { ok: false, status: 400, json: async () => ({ error: { code: "BAD_REQUEST_ERROR", description: "Your account does not have enough balance." } }) };
  return { ok: true, status: 200, json: async () => ({ id: `rfnd_${razorpay.refunds.length}`, payment_id: paymentId, amount: refund.amount, status: "processed" }) };
});
const quiet = ["warn", "log"].map((name) => mock.method(console, name, () => {}));

const { socketService } = await import("../services/socket.js");
const sent = [];
const sockets = ["notifyUser", "notifyTechnician", "notifyAdmins", "broadcast"].map((name) => mock.method(socketService, name, (...args) => { sent.push([name, ...args]); }));
const { default: router, razorpayWebhookHandler } = await import("../routes/payments.js");
const { refundTransaction } = await import("../controllers/financeController.js");
const { getPlatformPricingConfig } = await import("../services/platformPricing.js");
const { closePool } = await import("../db.js");
after(async () => { await closePool(); await database.close(); [createPool, gateway, network, ...quiet, ...sockets].forEach((item) => item.mock.restore()); });

const insert = (table, row) => raw.query(`INSERT INTO ${table} (${Object.keys(row).join(", ")}) VALUES (${Object.keys(row).map(() => "?").join(", ")})`, Object.values(row));
const rows = async (sql, args = []) => (await raw.query(sql, args))[0];
const pricing = JSON.stringify({ version: 1, request_id: JOB, technician_id: TECH, currency: "INR", technician_earning: 400, customer_base_amount: 400, customer_total_amount: 442,
  payment_mode: "upi", platform_fee: 40, payment_fee: 2, discount_amount: 0, pricing_breakdown: {}, earnings_source: "technician_pricing", calculated_at: "2026-10-31T00:00:00Z" });
const job = (extra) => raw.query(`UPDATE service_requests SET ${Object.keys(extra).map((key) => `${key} = ?`).join(", ")} WHERE id = ?`, [...Object.values(extra), JOB]);
const onlineOrder = (paymentId, orderId, extra = {}) => insert("payments", { id: paymentId, user_id: USER, service_request_id: JOB, payment_method: "razorpay", status: "pending", currency: "INR",
  amount: 442, base_amount: 400, platform_fee: 40, payment_fee: 2, technician_amount: 400, razorpay_order_id: orderId, ...extra });
const atRazorpay = (paymentId, orderId, extra = {}) => {
  const payment = { id: paymentId, order_id: orderId, amount: 44200, currency: "INR", status: "captured", captured: true, created_at: Math.floor(Date.now() / 1000) - 120,
    notes: { requestId: JOB, userId: USER }, ...extra };
  razorpay.payments.push(payment);
  return payment;
};

beforeEach(async () => {
  for (const table of [...REFUND_TABLES, ...MORE]) await raw.query(`DELETE FROM ${table}`);
  Object.assign(razorpay, { payments: [], orders: [], asked: [], refunds: [], down: false, refuseRefund: false });
  sent.length = 0;
  await insert("users", { id: USER, full_name: "Asha" });
  await insert("technicians", { id: TECH, name: "Tech", email: "tech@example.invalid", current_job_id: JOB });
  await insert("service_requests", { id: JOB, user_id: USER, technician_id: TECH, service_type: "battery", vehicle_type: "car", status: "awaiting_payment", payment_status: "pending",
    amount: 400, technician_estimated_earning: 400, accepted_time: new Date(), pricing_snapshot: pricing });
  await getPlatformPricingConfig({ forceRefresh: true });
});

const response = () => ({ statusCode: 200, status(code) { this.statusCode = code; return this; }, json(value) { this.body = value; return this; } });
const call = async (path, body, who = { user: { userId: USER } }) => {
  const res = response();
  await router.stack.find((layer) => layer.route?.path === path).route.stack.at(-1).handle({ body: { requestId: JOB, ...body }, query: {}, params: { requestId: JOB }, ...who }, res);
  return res;
};
const payOnline = () => call("/create-order");
const appConfirms = (orderId, paymentId) => call("/confirm", { razorpay_order_id: orderId, razorpay_payment_id: paymentId,
  razorpay_signature: crypto.createHmac("sha256", SECRET).update(`${orderId}|${paymentId}`).digest("hex") });
const webhook = async (payment) => {
  const body = Buffer.from(JSON.stringify({ event: "payment.captured", payload: { payment: { entity: payment } } }));
  const res = response();
  await razorpayWebhookHandler({ body, headers: { "x-razorpay-signature": crypto.createHmac("sha256", SECRET).update(body).digest("hex") } }, res);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  return res;
};
const chooseCash = () => call("/cash");
const takeCash = (intent) => call("/cash/confirm", { received: true, intentId: intent.intentId, amountPaise: intent.amountPaise, currency: intent.currency }, { technicianId: TECH });
const payInCash = async () => { const res = await takeCash((await chooseCash()).body.cash_intent); assert.equal(res.statusCode, 200, JSON.stringify(res.body)); };
const theJob = async () => (await rows("SELECT * FROM service_requests"))[0];
const paid = () => rows("SELECT * FROM payments WHERE status = 'completed'");
const bell = async () => (await rows("SELECT title, message FROM notifications")).map((row) => ({ ...row }));

test("paying again after an online payment that did go through: the job is marked paid and no second order is made", async () => {
  await onlineOrder(FIRST, "order_1");
  atRazorpay("pay_1", "order_1");
  const res = await payOnline();
  assert.equal(res.statusCode, 409, JSON.stringify(res.body));
  assert.equal(res.body.code, "REQUEST_ALREADY_PAID");
  assert.match(res.body.error, /do not need to pay again/);
  assert.equal(razorpay.orders.length, 0);
  assert.equal((await theJob()).payment_status, "paid");
  assert.deepEqual((await paid()).map((row) => row.razorpay_payment_id), ["pay_1"]);
  assert.ok(sent.some(([name, , event]) => name === "notifyUser" && event === "payment_completed"), "the customer's screen moves on by itself");
});

test("the technician is told not to take cash when the customer's online payment went through", async () => {
  const { cash_intent: intent } = (await chooseCash()).body;
  await onlineOrder(FIRST, "order_1");
  atRazorpay("pay_1", "order_1");
  const res = await takeCash(intent);
  assert.equal(res.statusCode, 409);
  assert.match(res.body.error, /do not take cash/);
  assert.deepEqual((await paid()).map((row) => row.payment_method), ["razorpay"]);
  assert.equal((await chooseCash()).statusCode, 409, "and the customer cannot choose cash any more");
});

test("a payment the bank is still working on holds back a second one, but not for ever", async () => {
  await onlineOrder(FIRST, "order_1");
  const payment = atRazorpay("pay_1", "order_1", { status: "authorized", captured: false });
  for (const again of [payOnline, chooseCash]) {
    const res = await again();
    assert.equal(res.statusCode, 409);
    assert.equal(res.body.code, "PAYMENT_BEING_CHECKED");
  }
  payment.created_at -= 45 * 60;
  assert.equal((await payOnline()).statusCode, 200);
});

test("a checkout that was left, or a payment that failed, does not stop the customer from paying", async () => {
  await onlineOrder(FIRST, "order_1");
  atRazorpay("pay_1", "order_1", { status: "failed", captured: false });
  atRazorpay("pay_2", "order_1", { status: "created", captured: false });
  assert.equal((await payOnline()).statusCode, 200);
  assert.equal((await chooseCash()).body.pendingReceipt, true);
});

test("when Razorpay cannot be reached, only a payment the app already showed us blocks another one", async () => {
  razorpay.down = true;
  await onlineOrder(FIRST, "order_1");
  assert.equal((await chooseCash()).body.pendingReceipt, true, "nothing says it was paid");
  await raw.query("UPDATE payments SET status = 'processing', razorpay_payment_id = 'pay_1'");
  const res = await chooseCash();
  assert.equal(res.statusCode, 409);
  assert.equal(res.body.code, "PAYMENT_BEING_CHECKED");
});

test("an online payment that arrives after cash is sent back once, in full, and the job keeps its cash payment", async () => {
  await onlineOrder(FIRST, "order_1");
  await payInCash();
  const late = atRazorpay("pay_1", "order_1");
  assert.equal((await webhook(late)).body.processed, false);
  assert.deepEqual(razorpay.refunds.map(({ paymentId, amount }) => ({ paymentId, amount })), [{ paymentId: "pay_1", amount: 44200 }]);
  const [extra] = await rows("SELECT * FROM payments WHERE id = ?", [FIRST]);
  assert.equal(extra.status, "refunded");
  assert.equal(extra.refunded_amount, "442.00");
  assert.equal(extra.payment_to_technician_status, "not_applicable");
  const saved = await theJob();
  assert.equal(saved.payment_status, "paid", "the job is still paid, by the cash");
  assert.equal(saved.payment_method, "cash");
  assert.deepEqual((await paid()).map((row) => row.payment_method), ["cash"]);
  assert.equal((await rows("SELECT id FROM wallet_transactions")).length, 0, "the technician is not credited for it");
  assert.deepEqual((await bell()).map((row) => row.title), ["Customer paid twice"]);
  assert.match((await bell())[0].message, /₹442 \(pay_1\) is being sent back/);

  await webhook(late);
  assert.equal(razorpay.refunds.length, 1, "Razorpay repeats its message: nothing is sent twice");
  assert.equal((await bell()).length, 1);
});

test("two online payments: the first pays for the job, the second goes back, also when only the app reports it", async () => {
  await onlineOrder(FIRST, "order_1");
  await onlineOrder(SECOND, "order_2");
  assert.equal((await webhook(atRazorpay("pay_1", "order_1"))).body.processed, true);
  atRazorpay("pay_2", "order_2");
  const res = await appConfirms("order_2", "pay_2");
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.alreadyPaid, true);
  assert.equal(res.body.extraPaymentReturned, true);
  assert.deepEqual(razorpay.refunds.map((item) => item.paymentId), ["pay_2"]);
  assert.equal((await rows("SELECT id FROM wallet_transactions")).length, 1);

  const again = await appConfirms("order_1", "pay_1");
  assert.deepEqual(again.body, { success: true, alreadyPaid: true }, "the payment that counted is not sent back");
  assert.equal(razorpay.refunds.length, 1);
});

test("if Razorpay refuses to send the second payment back, the admin is asked to, and can still press Refund", async () => {
  await onlineOrder(FIRST, "order_1");
  await payInCash();
  razorpay.refuseRefund = true;
  await webhook(atRazorpay("pay_1", "order_1"));
  const extra = async () => (await rows("SELECT status, refunded_amount, payment_to_technician_status FROM payments WHERE id = ?", [FIRST]))[0];
  assert.deepEqual({ ...await extra() }, { status: "duplicate", refunded_amount: "0.00", payment_to_technician_status: "not_applicable" });
  assert.match((await bell())[0].message, /could not be sent back by itself/);
  assert.equal((await theJob()).payment_status, "paid");

  razorpay.refuseRefund = false;
  const press = async (body) => { const res = response(); await refundTransaction({ params: { transactionId: FIRST }, admin: { userId: ADMIN }, headers: {}, body: { reason: "Paid twice", ...body } }, res); return res; };
  assert.match((await press({ refundAmount: 100 })).body.error, /whole second payment/);
  assert.equal((await press({})).statusCode, 200);
  assert.equal((await extra()).status, "refunded");
  assert.equal((await theJob()).payment_status, "paid");
});

test("the same order paid twice, and money for a cancelled job, are left for the admin and told once", async () => {
  await onlineOrder(FIRST, "order_1");
  await webhook(atRazorpay("pay_1", "order_1"));
  const twice = atRazorpay("pay_1b", "order_1");
  await webhook(twice); await webhook(twice);
  assert.deepEqual((await bell()).map((row) => row.title), ["Customer paid twice"]);
  assert.match((await bell())[0].message, /pay_1b\) arrived\. Please refund it in Razorpay/);
  assert.equal((await paid())[0].razorpay_payment_id, "pay_1");

  await raw.query("DELETE FROM notifications"); await raw.query("DELETE FROM payments");
  await job({ status: "cancelled", payment_status: "pending" });
  await onlineOrder(SECOND, "order_2");
  const late = atRazorpay("pay_2", "order_2");
  await webhook(late); await webhook(late);
  assert.deepEqual((await bell()).map((row) => row.title), ["A payment needs you"]);
  assert.match((await bell())[0].message, /pay_2\) arrived but was not used, because the job was cancelled/);
  assert.equal(razorpay.refunds.length, 0);
});

test("an earlier payment that cannot be matched stops a second one and sends the customer to support", async () => {
  await onlineOrder(FIRST, "order_1");
  atRazorpay("pay_1", "order_1", { amount: 10000 });
  const res = await payOnline();
  assert.equal(res.statusCode, 409);
  assert.equal(res.body.code, "PAYMENT_RECONCILIATION_REQUIRED");
  assert.match(res.body.error, /call support/);
  assert.equal((await theJob()).payment_status, "pending");
  assert.equal((await bell())[0].title, "A payment needs you");
});

test("online payment opens when the technician has finished, not before (T-36)", async () => {
  for (const [service_type, status, allowed] of [["battery", "accepted", false], ["battery", "in-progress", false], ["battery", "awaiting_payment", true],
    ["towing", "arrived_drop", false], ["towing", "service_completed", true], ["towing", "payment_pending", true]]) {
    await job({ service_type, status });
    const res = await payOnline();
    assert.equal(res.statusCode, allowed ? 200 : 409, `${service_type} ${status}: ${JSON.stringify(res.body)}`);
    if (!allowed) { assert.equal(res.body.code, "PAYMENT_STAGE_NOT_PAYABLE"); assert.match(res.body.error, /after the technician finishes/); }
  }
});

test("a towing job closes when it is paid online: the technician is free, the customer sees it completed (T-48)", async () => {
  await job({ service_type: "towing", status: "service_completed" });
  await onlineOrder(FIRST, "order_1");
  atRazorpay("pay_1", "order_1");
  const res = await appConfirms("order_1", "pay_1");
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(res.body.request.status, "completed");
  assert.equal((await theJob()).status, "closed");
  assert.equal((await rows("SELECT current_job_id FROM technicians"))[0].current_job_id, null);
  const told = (who) => sent.filter(([name, , event]) => name === who && event === "job:status_update").map(([, , , data]) => data.status);
  assert.deepEqual(told("notifyUser"), ["completed"]);
  assert.deepEqual(told("notifyTechnician"), ["closed"]);
});

test("a towing job paid too early by an old app stays on its stage", async () => {
  await job({ service_type: "towing", status: "enroute_drop" });
  await onlineOrder(FIRST, "order_1");
  assert.equal((await webhook(atRazorpay("pay_1", "order_1"))).body.processed, true);
  assert.equal((await theJob()).status, "enroute_drop");
  assert.equal((await rows("SELECT current_job_id FROM technicians"))[0].current_job_id, JOB);
});

test("admin payments say 'settled to technician' only once the technician's share was paid out", async () => {
  await onlineOrder(FIRST, "order_1");
  await webhook(atRazorpay("pay_1", "order_1"));
  const settled = async () => {
    const overview = await call("/diagnostics/overview", {}, { admin: { userId: ADMIN } });
    const one = await call("/diagnostics/request/:requestId", {}, { admin: { userId: ADMIN } });
    assert.equal(overview.statusCode, 200, JSON.stringify(overview.body)); assert.equal(one.statusCode, 200);
    return [overview.body.records[0], one.body.payments[0]].map((row) => [Boolean(row.is_settled), row.payment_to_technician_status]);
  };
  assert.deepEqual(await settled(), [[false, "pending"], [false, "pending"]]);
  await raw.query("UPDATE payments SET payment_to_technician_status = 'completed'");
  assert.deepEqual(await settled(), [[true, "completed"], [true, "completed"]]);
});

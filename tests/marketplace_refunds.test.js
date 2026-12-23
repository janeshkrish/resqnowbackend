import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import mysql from "mysql2/promise";
import { withUuidPersistence } from "../models/persistence.js";
import { TABLES } from "../models/schema/index.js";
import { createRefundGateway, refundMarketplacePayment } from "../services/marketplaceRefundService.js";

// Two refund clicks at the same moment both reached Razorpay. These run on a real MySQL, because the
// answer depends on its locks. Razorpay is a stand-in that counts what it is asked.

const enabled = Boolean(process.env.APP_ANALYTICS_TEST_DB || process.env.DISPATCH_TEST_REDIS_URL);
const config = { host: "127.0.0.1", port: Number(process.env.APP_ANALYTICS_TEST_PORT || 13307), user: "root", password: process.env.APP_ANALYTICS_TEST_PASSWORD || "analytics-test-only" };
const name = `resqnow_refund_test_${process.pid}_${randomUUID().slice(0, 8)}`;
let owner, raw, pool;

before(async () => {
  if (!enabled) return;
  owner = await mysql.createConnection(config);
  await owner.query(`CREATE DATABASE \`${name}\``);
  raw = mysql.createPool({ ...config, database: name, connectionLimit: 10 });
  for (const table of ["users", "technicians", "service_requests", "payments", "technician_wallets", "wallet_transactions", "payment_refunds"]) await raw.query(TABLES[table]);
  await raw.query("ALTER TABLE payment_refunds ADD UNIQUE KEY uniq_payment_refunds_idempotency_key (idempotency_key)");
  pool = withUuidPersistence(raw);
});
after(async () => {
  if (!enabled) return;
  await raw.end();
  await owner.query(`DROP DATABASE \`${name}\``);
  await owner.end();
});

const add = async (table, row) => { const id = randomUUID(); await raw.query(`INSERT INTO ${table} SET ?`, [{ id, ...row }]); return id; };
/** A paid booking of Rs 500, of which Rs 400 went to the technician's wallet. */
async function paidBooking() {
  const user_id = await add("users", { full_name: "Customer", email: `${randomUUID()}@example.invalid` });
  const technician_id = await add("technicians", { name: "Technician", email: `${randomUUID()}@example.invalid`, status: "approved" });
  const service_request_id = await add("service_requests", { user_id, technician_id, service_type: "car-towing", status: "paid", payment_status: "completed" });
  const id = await add("payments", { user_id, service_request_id, status: "completed", amount: 500, base_amount: 400, technician_amount: 400, razorpay_payment_id: `pay_${randomUUID().slice(0, 8)}` });
  const wallet_id = await add("technician_wallets", { technician_id, total_earned: 400, withdrawable_balance: 400 });
  await add("wallet_transactions", { wallet_id, technician_id, service_request_id, payment_id: id, entry_type: "payment_credit", direction: "credit", amount: 400 });
  return { id, technician_id };
}
function fakeRazorpay({ answer = () => {}, delayMs = 20 } = {}) {
  const made = [];
  return {
    made, asked: 0, looked: 0,
    async create(paymentId, body, key) {
      this.asked += 1;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      const problem = answer(this.asked);
      const known = made.find((refund) => refund.key === key);
      const refund = known || { id: `rfnd_${made.length + 1}`, key, paymentId, ...body };
      if (!known && !problem?.statusCode) made.push(refund);
      if (problem) throw problem;
      return refund;
    },
    async find(_paymentId, reference) { this.looked += 1; return made.find((refund) => refund.notes.refund_reference === reference) || null; },
  };
}
const refund = (paymentId, gateway, extra = {}) => refundMarketplacePayment({ paymentId, reason: "Not needed", adminId: null, ...extra }, { gateway, pool });
const rows = async (paymentId) => (await raw.query("SELECT status, amount, idempotency_key, external_reference FROM payment_refunds WHERE payment_id = ? ORDER BY created_at", [paymentId]))[0];
const payment = async (id) => (await raw.query("SELECT refunded_amount, refund_status, status FROM payments WHERE id = ?", [id]))[0][0];
const wallet = async (technicianId) => Number((await raw.query("SELECT withdrawable_balance FROM technician_wallets WHERE technician_id = ?", [technicianId]))[0][0].withdrawable_balance);
const quietly = async (promise) => { try { return { value: await promise }; } catch (error) { return { error }; } };
const run = (title, body) => test(title, { skip: !enabled && "needs the throwaway MySQL" }, body);

run("ten refund clicks together send one refund to Razorpay and record one", async () => {
  const { id, technician_id } = await paidBooking();
  const gateway = fakeRazorpay();
  const answers = await Promise.all(Array.from({ length: 10 }, () => quietly(refund(id, gateway))));
  assert.equal(gateway.asked, 1);
  // On a busy computer a click can arrive after the refund is done: it is then answered from the record.
  assert.equal(answers.filter((answer) => answer.value && !answer.value.alreadyProcessed).length, 1);
  for (const { error } of answers.filter((answer) => answer.error)) assert.equal(error.code, "REFUND_IN_PROGRESS", error.stack);
  assert.deepEqual((await rows(id)).map((row) => row.status), ["processed"]);
  assert.deepEqual([Number((await payment(id)).refunded_amount), (await payment(id)).refund_status], [500, "fully_refunded"]);
  assert.equal(await wallet(technician_id), 0);
});

run("two admins refunding equal parts at the same moment cannot both be paid", async () => {
  const { id } = await paidBooking();
  const gateway = fakeRazorpay();
  await Promise.all(["key-from-admin-a", "key-from-admin-b"].map((idempotencyKey) => quietly(refund(id, gateway, { refundAmount: 200, idempotencyKey }))));
  assert.equal(gateway.asked, 1);
  assert.equal(Number((await payment(id)).refunded_amount), 200);
  await refund(id, gateway, { refundAmount: 200, idempotencyKey: "a-second-part-later" });
  assert.equal(Number((await payment(id)).refunded_amount), 400, "a second part is fine once the first is done");
});

run("the same refund sent again later is answered from the record", async () => {
  const { id } = await paidBooking();
  const gateway = fakeRazorpay();
  await refund(id, gateway, { idempotencyKey: "one-click" });
  const again = await refund(id, gateway, { idempotencyKey: "one-click" });
  assert.equal(again.alreadyProcessed, true);
  assert.equal(gateway.asked, 1);
});

run("when Razorpay's answer is lost, the next try finds that refund instead of paying again", async () => {
  const { id } = await paidBooking();
  const gateway = fakeRazorpay({ answer: (call) => (call === 1 ? new Error("socket hang up") : null) });
  const first = await quietly(refund(id, gateway));
  assert.equal(first.error.code, "REFUND_UNCONFIRMED");
  assert.equal(Number((await payment(id)).refunded_amount), 0);
  const other = await quietly(refund(id, gateway, { refundAmount: 100 }));
  assert.equal(other.error.code, "REFUND_IN_PROGRESS", "another amount must wait until this one is settled");
  const second = await refund(id, gateway);
  assert.equal(second.gatewayRefundId, "rfnd_1");
  assert.deepEqual([gateway.asked, gateway.looked, gateway.made.length], [1, 1, 1]);
  assert.equal(Number((await payment(id)).refunded_amount), 500);
});

run("a clear no from Razorpay changes nothing and the refund can be made later", async () => {
  const { id, technician_id } = await paidBooking();
  const refusal = { statusCode: 400, error: { code: "BAD_REQUEST_ERROR", description: "Your account does not have enough balance" } };
  const gateway = fakeRazorpay({ answer: (call) => (call === 1 ? refusal : null) });
  const first = await quietly(refund(id, gateway));
  assert.equal(first.error.code, "REFUND_REFUSED");
  assert.match(first.error.message, /enough balance/);
  assert.equal(await wallet(technician_id), 400);
  await refund(id, gateway);
  assert.deepEqual((await rows(id)).map((row) => row.status).sort(), ["failed", "processed"]);
});

run("everything is checked before Razorpay is asked", async () => {
  const { id, technician_id } = await paidBooking();
  const gateway = fakeRazorpay();
  assert.match((await quietly(refund(id, gateway, { refundAmount: 501 }))).error.message, /exceeds/);
  await raw.query("UPDATE technician_wallets SET withdrawable_balance = 10 WHERE technician_id = ?", [technician_id]);
  assert.match((await quietly(refund(id, gateway))).error.message, /insufficient/);
  assert.equal(gateway.asked, 0);
  assert.equal((await rows(id)).length, 0);
});

test("Razorpay is sent the amount, the notes and the idempotency header", async () => {
  let sent;
  const gateway = createRefundGateway({ keyId: "rzp_test_x", keySecret: "s", client: {}, request: async (url, options) => { sent = { url, ...options }; return Response.json({ id: "rfnd_9" }); } });
  assert.equal((await gateway.create("pay_1", { amount: 5000 }, "REFUND-1234567890-ABCD")).id, "rfnd_9");
  assert.equal(sent.url, "https://api.razorpay.com/v1/payments/pay_1/refund");
  assert.equal(sent.headers["X-Refund-Idempotency"], "REFUND-1234567890-ABCD");
  assert.match(sent.headers["X-Refund-Idempotency"], /^[A-Za-z0-9_-]{10,}$/);
  const refused = createRefundGateway({ keyId: "k", keySecret: "s", client: {}, request: async () => Response.json({ error: { description: "No" } }, { status: 400 }) });
  await assert.rejects(refused.create("pay_1", {}, "key"), (error) => error.statusCode === 400 && error.error.description === "No");
});

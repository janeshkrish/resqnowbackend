import assert from "node:assert/strict";
import { after, beforeEach, mock, test } from "node:test";
import mysql from "mysql2/promise";
import { createRefundDatabase, REFUND_TABLES } from "./helpers/refundDatabase.mjs";

// BUG-031: a refund used to be sent to Razorpay first and checked afterwards, so a refused refund had
// already gone out with nothing written down, and two clicks sent two refunds. Now it is checked and
// saved first, sent once, and finished later if Razorpay's answer gets lost.

Object.assign(process.env, { NODE_ENV: "test", DB_MIGRATION_MODE: "off", DB_HOST: "simulated.invalid", DB_NAME: "fixture", DB_USER: "fixture",
  DB_PASSWORD: "fixture", RAZORPAY_KEY_ID: "rzp_test_refund_fixture", RAZORPAY_KEY_SECRET: "refund-fixture-secret", JWT_SECRET: "refund-fixture-secret" });
const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const [ADMIN, USER, TECH, JOB, PAYMENT, WALLET, CREDIT, OTHER_JOB, OTHER_PAYMENT, OTHER_CREDIT] = Array.from({ length: 10 }, (_, n) => id(n + 1));

const database = await createRefundDatabase();
const raw = database.driver;
let failNextSave = false;
const breaks = (call) => async (sql, args) => {
  if (failNextSave && /UPDATE payment_refunds/.test(sql)) { failNextSave = false; throw new Error("Simulated: database went away"); }
  return call(sql, args);
};
const pool = { query: breaks((...a) => raw.query(...a)), execute: breaks((...a) => raw.execute(...a)), getConnection: () => raw.getConnection(), end: async () => {} };
const createPool = mock.method(mysql, "createPool", () => pool);

// A stand-in for Razorpay that follows its published rules: one refund per X-Refund-Idempotency key.
const razorpay = {};
const answer = (status, body) => ({ ok: status < 300, status, json: async () => body });
const lost = () => { throw Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" }); };
const network = mock.method(globalThis, "fetch", async (address, { method = "GET", headers = {}, body } = {}) => {
  const url = new URL(address);
  assert.equal(url.origin, "https://api.razorpay.com");
  const [, paymentId, action] = url.pathname.match(/^\/v1\/payments\/([^/]+)\/(refunds?)$/) || [];
  if (method === "GET") {
    assert.equal(action, "refunds");
    if (razorpay.mode === "down") lost();
    return answer(200, { entity: "collection", items: razorpay.refunds.filter((item) => item.payment_id === paymentId) });
  }
  assert.equal(action, "refund");
  const key = headers["X-Refund-Idempotency"];
  const wanted = JSON.parse(body);
  const [saved] = await raw.query("SELECT status, amount FROM payment_refunds WHERE refund_reference = ?", [key]);
  razorpay.calls.push({ key, wanted, savedFirst: saved[0]?.status === "started" && Math.round(saved[0].amount * 100) === wanted.amount });
  if (razorpay.gate) await razorpay.gate;
  const mode = razorpay.mode;
  if (mode === "down") lost();
  if (mode === "refuse") return answer(400, { error: { code: "BAD_REQUEST_ERROR", description: "Your account does not have enough balance to carry out the refund operation." } });
  if (mode === "keys") return answer(401, { error: { code: "BAD_REQUEST_ERROR", description: "Authentication failed" } });
  if (mode === "error") return answer(500, { error: { code: "SERVER_ERROR", description: "We are facing some trouble" } });
  let refund = razorpay.refunds.find((item) => item.key === key);
  if (!refund) {
    refund = { id: `rfnd_${razorpay.refunds.length + 1}`, entity: "refund", key, payment_id: paymentId, amount: wanted.amount, notes: wanted.notes, receipt: wanted.receipt,
      status: mode === "pending" ? "pending" : "processed" };
    razorpay.refunds.push(refund);
  }
  if (mode === "lost-answer") lost();
  return answer(200, refund);
});
const quiet = ["error", "warn", "log"].map((name) => mock.method(console, name, () => {}));

const service = await import("../services/marketplaceRefundService.js");
const { refundTransaction } = await import("../controllers/financeController.js");
const { closePool } = await import("../db.js");
after(async () => { await closePool(); await database.close(); [createPool, network, ...quiet].forEach((item) => item.mock.restore()); });

const insert = (table, row) => raw.query(`INSERT INTO ${table} (${Object.keys(row).join(", ")}) VALUES (${Object.keys(row).map(() => "?").join(", ")})`, Object.values(row));
const payment = (extra = {}) => insert("payments", { id: PAYMENT, user_id: USER, service_request_id: JOB, payment_method: "razorpay", status: "completed", currency: "INR",
  amount: 500, base_amount: 400, technician_amount: 400, platform_fee: 80, payment_fee: 20, razorpay_order_id: "order_1", razorpay_payment_id: "pay_1", ...extra });
const credit = (extra = {}) => insert("wallet_transactions", { id: CREDIT, wallet_id: WALLET, technician_id: TECH, service_request_id: JOB, payment_id: PAYMENT,
  entry_type: "payment_credit", direction: "credit", amount: 400, balance_after: 400, ...extra });
beforeEach(async () => {
  for (const table of [...REFUND_TABLES].reverse()) await raw.query(`DELETE FROM ${table}`);
  Object.assign(razorpay, { mode: "ok", gate: null, refunds: [], calls: [] });
  failNextSave = false;
  await insert("technicians", { id: TECH, name: "Tech", email: "tech@example.invalid" });
  await insert("service_requests", { id: JOB, user_id: USER, technician_id: TECH, service_type: "battery", status: "completed", payment_status: "completed", amount: 500 });
  await payment();
  await insert("technician_wallets", { id: WALLET, technician_id: TECH, total_earned: 400, withdrawable_balance: 400 });
  await credit();
});

const rows = async (sql, args = []) => (await raw.query(sql, args))[0];
const refunds = () => rows("SELECT * FROM payment_refunds ORDER BY created_at, refund_reference");
/** The money side of the payment, without the history rows. */
async function money() {
  const [paid] = await rows("SELECT status, refund_status, refunded_amount, payment_to_technician_status FROM payments WHERE id = ?", [PAYMENT]);
  const [job] = await rows("SELECT payment_status FROM service_requests WHERE id = ?", [JOB]);
  const [wallet] = await rows("SELECT total_earned, withdrawable_balance, total_paid_out, on_hold_balance FROM technician_wallets");
  return { payment: { ...paid }, request: job.payment_status, wallet: { ...wallet } };
}
const age = (minutes) => raw.query("UPDATE payment_refunds SET created_at = ?, updated_at = ?", Array(2).fill(new Date(Date.now() - minutes * 60_000)));
async function refund(body = {}, paymentId = PAYMENT) {
  const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(value) { this.body = value; return this; } };
  await refundTransaction({ params: { transactionId: paymentId }, admin: { userId: ADMIN }, headers: {}, body: { reason: "Service did not fix it", ...body } }, res);
  return res;
}

test("a normal refund is saved before it is sent, and sent with its own key", async () => {
  const res = await refund({ refundAmount: 100, idempotencyKey: "click-1" });
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(razorpay.calls.length, 1);
  assert.ok(razorpay.calls[0].savedFirst, "the refund was already in our records when Razorpay was asked");
  const [row] = await refunds();
  assert.equal(razorpay.calls[0].key, row.refund_reference);
  assert.match(razorpay.calls[0].key, /^[A-Za-z0-9_-]{10,}$/, "the characters Razorpay allows in a key");
  assert.equal(razorpay.calls[0].wanted.amount, 10000, "in paise");
  assert.equal(row.status, "processed");
  assert.equal(row.external_reference, "rfnd_1");
  assert.equal(row.requested_by, ADMIN);
  assert.equal(res.body.gatewayRefundId, "rfnd_1");
  assert.equal(res.body.refundStatus, "partially_refunded");
  assert.deepEqual(await money(), { payment: { status: "partially_refunded", refund_status: "partially_refunded", refunded_amount: "100.00", payment_to_technician_status: "pending" },
    request: "partially_refunded", wallet: { total_earned: "320.00", withdrawable_balance: "320.00", total_paid_out: "0.00", on_hold_balance: "0.00" } });
});

test("a refund our own checks refuse never reaches Razorpay and changes nothing", async () => {
  const cases = [
    ["more than the bill", {}, { refundAmount: 501 }, /more than|exceeds/i],
    ["a payment that never completed", () => raw.query("UPDATE payments SET status = 'pending'"), {}, /completed/i],
    ["a cash payment", () => raw.query("UPDATE payments SET payment_method = 'cash'"), {}, /Razorpay/],
    ["the technician was already paid", () => raw.query("UPDATE payments SET payment_to_technician_status = 'completed'"), {}, /payout/i],
    ["the technician withdrew the money", () => raw.query("UPDATE technician_wallets SET withdrawable_balance = 0, total_paid_out = 400"), {}, /wallet/i],
    ["the technician's credit is missing", () => raw.query("DELETE FROM wallet_transactions"), {}, /wallet/i],
    ["no Razorpay payment number", () => raw.query("UPDATE payments SET razorpay_payment_id = NULL"), {}, /Razorpay/],
  ];
  for (const [name, change, body, message] of cases) {
    for (const table of ["payment_refunds", "wallet_transactions", "payments"]) await raw.query(`DELETE FROM ${table}`);
    await payment(); await credit();
    await raw.query("UPDATE technician_wallets SET withdrawable_balance = 400, total_paid_out = 0");
    if (typeof change === "function") await change();
    const before = await money();
    const res = await refund(body);
    assert.equal(razorpay.calls.length, 0, `${name}: nothing sent`);
    assert.equal(res.statusCode, 409, `${name}: ${JSON.stringify(res.body)}`);
    assert.match(res.body.error, message, name);
    assert.deepEqual(await money(), before, name);
    assert.equal((await refunds()).length, 0, name);
  }
  assert.equal((await refund({}, id(99))).statusCode, 404);
});

test("the technician gives back their share of what they were credited, not of the taxed customer price", async () => {
  // Towing with 18% tax: the customer's base price is 472, the technician was credited 400.
  await raw.query("UPDATE payments SET base_amount = 472, amount = 552");
  for (const refundAmount of [100, 151, null]) {
    const res = await refund({ refundAmount, idempotencyKey: `part-${refundAmount}` });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  }
  const taken = (await refunds()).map((row) => Number(row.technician_adjustment_amount)).sort((a, b) => a - b);
  assert.deepEqual(taken, [72.46, 109.42, 218.12]);
  const now = await money();
  assert.deepEqual([now.payment.status, now.wallet.withdrawable_balance, now.wallet.total_earned], ["refunded", "0.00", "0.00"], "exactly the credit, to the paisa");
});

test("a very long reason is shortened instead of failing after the money has gone", async () => {
  const res = await refund({ reason: "x".repeat(400) });
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal((await refunds())[0].reason.length, 255);
  assert.equal((await refund({ refundAmount: 1, idempotencyKey: "k".repeat(129) })).statusCode, 400);
});

for (const [name, body] of [["full", {}], ["equal part", { refundAmount: 200 }]]) {
  test(`two clicks together on a ${name} refund send the money once`, async () => {
    let open;
    razorpay.gate = new Promise((resolve) => { open = resolve; });
    const both = [refund({ ...body, idempotencyKey: "click-1" }), refund({ ...body, idempotencyKey: "click-2" })];
    const second = await Promise.race([...both, new Promise((resolve) => setTimeout(resolve, 3000, { body: "both clicks were sent" }))]);
    open();
    const answers = await Promise.all(both);
    assert.equal(second.statusCode, 409, JSON.stringify(second.body));
    assert.match(second.body.error, /already being sent/);
    assert.deepEqual(answers.map((res) => res.statusCode).sort(), [200, 409]);
    assert.equal(razorpay.calls.length, 1);
    assert.equal(razorpay.refunds.length, 1);
    assert.equal((await refunds()).length, 1);
  });
}

test("the same part refund straight after the first is stopped; later, or for another amount, it is allowed", async () => {
  assert.equal((await refund({ refundAmount: 200, idempotencyKey: "a" })).statusCode, 200);
  const again = await refund({ refundAmount: 200, idempotencyKey: "b" });
  assert.equal(again.statusCode, 409);
  assert.match(again.body.error, /just sent/);
  assert.equal((await refund({ refundAmount: 50, idempotencyKey: "c" })).statusCode, 200);
  await age(3);
  assert.equal((await refund({ refundAmount: 200, idempotencyKey: "d" })).statusCode, 200);
  assert.equal((await refund({ refundAmount: 51, idempotencyKey: "e" })).statusCode, 409, "only ₹50 is left");
  assert.equal((await refund({ idempotencyKey: "f" })).statusCode, 200);
  assert.equal(razorpay.refunds.reduce((sum, item) => sum + item.amount, 0), 50000);
  const now = await money();
  assert.deepEqual([now.payment.status, now.payment.refund_status, now.request, now.wallet.withdrawable_balance], ["refunded", "fully_refunded", "refunded", "0.00"]);
  const empty = await refund({ idempotencyKey: "g" });
  assert.equal(empty.statusCode, 409);
  assert.match(empty.body.error, /already fully refunded/);
});

test("the same request sent again returns the first refund; its key cannot be used for another payment", async () => {
  const first = await refund({ refundAmount: 200, idempotencyKey: "same" });
  const repeat = await refund({ refundAmount: 200, idempotencyKey: "same" });
  assert.equal(repeat.statusCode, 200);
  assert.equal(repeat.body.alreadyProcessed, true);
  assert.equal(repeat.body.refundId, first.body.refundId);
  assert.equal(razorpay.calls.length, 1);
  await insert("service_requests", { id: OTHER_JOB, user_id: USER, technician_id: TECH, service_type: "battery", status: "completed", payment_status: "completed" });
  await payment({ id: OTHER_PAYMENT, service_request_id: OTHER_JOB, razorpay_order_id: "order_2", razorpay_payment_id: "pay_2" });
  await credit({ id: OTHER_CREDIT, service_request_id: OTHER_JOB, payment_id: OTHER_PAYMENT });
  await raw.query("UPDATE technician_wallets SET withdrawable_balance = 700");
  assert.equal((await refund({ refundAmount: 200, idempotencyKey: "same" }, OTHER_PAYMENT)).statusCode, 409);
  assert.equal(razorpay.calls.length, 1);
});

test("when Razorpay says no, everything is put back and the refund can be tried again", async () => {
  const before = await money();
  razorpay.mode = "refuse";
  const res = await refund({ refundAmount: 200, idempotencyKey: "same" });
  assert.equal(res.statusCode, 502);
  assert.match(res.body.error, /not have enough balance/);
  assert.match(res.body.error, /No money was sent/);
  assert.deepEqual(await money(), before);
  const [failed] = await refunds();
  assert.equal(failed.status, "failed");
  razorpay.mode = "ok";
  assert.equal((await refund({ refundAmount: 200, idempotencyKey: "same" })).statusCode, 200);
  assert.deepEqual((await refunds()).map((row) => row.status).sort(), ["failed", "processed"]);
  assert.notEqual(razorpay.calls[0].key, razorpay.calls[1].key, "a new try is a new refund for Razorpay");
  const ledger = await rows("SELECT entry_type, amount FROM wallet_transactions WHERE entry_type <> 'payment_credit' ORDER BY entry_type");
  assert.deepEqual(ledger.map((row) => `${row.entry_type} ${row.amount}`), ["adjustment_credit 160.00", "adjustment_debit 160.00", "adjustment_debit 160.00"]);
});

test("wrong Razorpay keys, or none: nothing is sent and nothing changes", async () => {
  const before = await money();
  razorpay.mode = "keys";
  const refused = await refund();
  assert.equal(refused.statusCode, 502);
  assert.match(refused.body.error, /payment keys/);
  assert.deepEqual(await money(), before);
  const secret = process.env.RAZORPAY_KEY_SECRET;
  process.env.RAZORPAY_KEY_SECRET = "";
  try { assert.equal((await refund()).statusCode, 503); } finally { process.env.RAZORPAY_KEY_SECRET = secret; }
  assert.equal(razorpay.refunds.length, 0);
});

for (const [name, mode, sent] of [["got through", "lost-answer", 1], ["never arrived", "down", 0], ["met an error at Razorpay", "error", 0]]) {
  test(`no answer from Razorpay and the refund ${name}: it is finished later, once`, async () => {
    razorpay.mode = mode;
    const res = await refund({ refundAmount: 200, idempotencyKey: "a" });
    assert.equal(res.statusCode, 202, JSON.stringify(res.body));
    assert.equal(res.body.status, "started");
    assert.equal(razorpay.refunds.length, sent);
    assert.equal((await refund({ refundAmount: 200, idempotencyKey: "a" })).statusCode, 202, "the same request again only reports it");
    const other = await refund({ refundAmount: 100, idempotencyKey: "b" });
    assert.equal(other.statusCode, 409);
    assert.match(other.body.error, /already being sent/);
    assert.equal(razorpay.calls.length, 1);

    razorpay.mode = "ok";
    await service.finishOpenRefunds();
    assert.equal((await refunds())[0].status, "started", "not looked at in the first two minutes");
    await age(3);
    await service.finishOpenRefunds();
    await service.finishOpenRefunds();
    const [row] = await refunds();
    assert.equal(row.status, "processed");
    assert.equal(row.external_reference, "rfnd_1");
    assert.equal(razorpay.refunds.length, 1, "the customer got the money once");
    assert.equal(razorpay.calls.length, sent ? 1 : 2);
    assert.equal(new Set(razorpay.calls.map((call) => `${call.key}${JSON.stringify(call.wanted)}`)).size, 1, "a retry is the identical request");
    assert.equal((await money()).payment.refunded_amount, "200.00");
  });
}

test("Razorpay accepted but our save failed: the refund is still recorded and finished later", async () => {
  failNextSave = true;
  const res = await refund();
  assert.equal(res.statusCode, 202);
  assert.equal((await money()).payment.status, "refunded", "it already counts as refunded");
  await age(3);
  await service.finishOpenRefunds();
  assert.equal((await refunds())[0].status, "processed");
  assert.equal(razorpay.refunds.length, 1);
});

test("while Razorpay cannot be reached nothing is given up; a later clear no puts the money back", async () => {
  const before = await money();
  razorpay.mode = "down";
  assert.equal((await refund()).statusCode, 202);
  await age(3);
  await service.finishOpenRefunds();
  assert.equal((await refunds())[0].status, "started");
  razorpay.mode = "refuse";
  await age(3);
  const changed = [];
  await service.finishOpenRefunds({ onChange: (change) => changed.push(change) });
  assert.equal((await refunds())[0].status, "failed");
  assert.deepEqual(changed, [{ paymentId: PAYMENT, status: "failed" }]);
  assert.deepEqual(await money(), before);
});

test("a refund the bank is still working on is followed until it is done or fails", async () => {
  const before = await money();
  for (const end of ["processed", "failed"]) {
    razorpay.mode = "pending";
    const res = await refund({ idempotencyKey: `until-${end}` });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(res.body.status, "pending");
    await age(61);
    await service.finishOpenRefunds();
    assert.deepEqual((await refunds()).map((row) => row.status).filter((status) => status !== "failed"), ["pending"]);
    razorpay.refunds.at(-1).status = end;
    await age(61);
    await service.finishOpenRefunds();
    const [row] = await rows("SELECT status FROM payment_refunds WHERE external_reference = ?", [razorpay.refunds.at(-1).id]);
    assert.equal(row.status, end);
    if (end === "failed") assert.deepEqual(await money(), before);
    else {
      assert.equal((await money()).payment.status, "refunded");
      for (const table of ["payment_refunds", "wallet_transactions", "payments"]) await raw.query(`DELETE FROM ${table}`);
      await payment(); await credit();
      await raw.query("UPDATE service_requests SET payment_status = 'completed'");
      await raw.query("UPDATE technician_wallets SET total_earned = 400, withdrawable_balance = 400");
    }
  }
  assert.equal(razorpay.calls.length, 2, "following a refund never sends it again");
});

test("a refund made on Razorpay's own site can be written down once, and is not sent again", async () => {
  assert.equal((await refund({ refundAmount: 100, gatewayRefundId: "rfnd_site", idempotencyKey: "a" })).statusCode, 200);
  const twice = await refund({ refundAmount: 50, gatewayRefundId: "rfnd_site", idempotencyKey: "b" });
  assert.equal(twice.statusCode, 409);
  assert.match(twice.body.error, /already recorded/);
  assert.equal(razorpay.calls.length, 0);
  assert.equal((await refunds())[0].status, "processed");
});

test("the follow-up runs by itself, one at a time", async () => {
  mock.timers.enable({ apis: ["setInterval"] });
  let running = 0;
  let most = 0;
  let runs = 0;
  // Waits for the run itself, not for a time: a busy computer may need longer than any fixed time.
  const settled = async () => { for (let turn = 0; turn < 5; turn += 1) await new Promise((resolve) => setImmediate(resolve)); };
  const job = service.startRefundFollowUp({ intervalMs: 1000, run: async () => { runs += 1; running += 1; most = Math.max(most, running); await new Promise((resolve) => setImmediate(resolve)); running -= 1; if (runs === 2) throw new Error("Simulated"); } });
  try {
    mock.timers.tick(1000); mock.timers.tick(1000);
    await settled();
    mock.timers.tick(1000);
    await settled();
    mock.timers.tick(1000);
    await settled();
  } finally { job.stop(); mock.timers.reset(); }
  assert.equal(most, 1);
  assert.equal(runs, 3, "a failed run does not stop the next one");
});

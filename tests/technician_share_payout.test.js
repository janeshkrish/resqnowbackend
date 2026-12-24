import assert from "node:assert/strict";
import { after, beforeEach, mock, test } from "node:test";
import mysql from "mysql2/promise";

// T-52: Admin > Payouts > By payment told the admin to pay from the bank first, and then would not save it
// (a payment that never went through), or hid that the share was already paid. After a part refund it paid the
// full first share. The list itself is checked on a real database in accounts_and_money_live.test.js.

Object.assign(process.env, { DB_HOST: "simulated.invalid", DB_MIGRATION_MODE: "off", DB_USER: "simulated", DB_PASSWORD: "simulated", DB_NAME: "simulated", JWT_SECRET: "simulated-jwt-secret" });
const PAYMENT = "11111111-1111-4111-8111-111111111111";
const TECHNICIAN = "22222222-2222-4222-8222-222222222222";

let state;
beforeEach(() => {
  state = {
    payment: { id: PAYMENT, technician_id: TECHNICIAN, request_id: "r1", payment_method: "razorpay", status: "completed", currency: "INR", payment_to_technician_status: "pending", upi_id: "arun@upi" },
    credit: { id: "w1", payment_id: PAYMENT, technician_id: TECHNICIAN, amount: "470.00", allocated_amount: "0.00" },
    refunds: [], wallet: { id: "wallet1", technician_id: TECHNICIAN, withdrawable_balance: "470.00" }, payouts: [], allocations: [], undo: null,
  };
});
/** The row an INSERT writes; the database layer has added its id. */
const inserted = (text, params) => Object.fromEntries(/\(([^)]*)\) VALUES/.exec(text)[1].split(",").map((name, index) => [name.trim(), params[index]]));
const run = async (sql, params = []) => {
  const text = String(sql).replace(/\s+/g, " ").trim();
  if (/^SELECT \* FROM payouts WHERE idempotency_key/.test(text)) return [state.payouts.filter((row) => row.idempotency_key === params[0])];
  if (/FROM payments p JOIN service_requests sr/.test(text)) return [state.payment ? [{ ...state.payment }] : []];
  if (/FROM payout_allocations pa JOIN payouts po/.test(text)) return [state.allocations.filter((row) => row.payment_id === params[0]).map((row) => state.payouts.find((payout) => payout.id === row.payout_id)).reverse()];
  if (/FROM wallet_transactions WHERE payment_id = \?/.test(text)) return [state.credit ? [{ ...state.credit }] : []];
  if (/FROM payment_refunds WHERE payment_id = \? AND status <> 'failed'/.test(text)) return [state.refunds.filter((row) => row.status !== "failed")];
  if (/^SELECT \* FROM technician_wallets/.test(text)) return [[{ ...state.wallet }]];
  if (/^INSERT INTO (payouts|payout_allocations)/.test(text)) {
    const row = inserted(text, params);
    (/^INSERT INTO payouts/.test(text) ? state.payouts : state.allocations).push(row);
    return [{ insertId: row.id }];
  }
  if (/^UPDATE wallet_transactions SET allocated_amount/.test(text)) { state.credit.allocated_amount = params[0]; return [{ affectedRows: 1 }]; }
  if (/^UPDATE payments SET/.test(text)) { state.payment.payment_to_technician_status = params.find((value) => ["pending", "processing", "completed", "not_applicable"].includes(value)) || state.payment.payment_to_technician_status; return [{ affectedRows: 1 }]; }
  if (/^INSERT INTO wallet_transactions/.test(text)) { return [{ insertId: "debit1" }]; }
  if (/^SELECT COALESCE/.test(text)) return [[{}]];
  return [{ affectedRows: 1 }];
};
const connection = {
  query: run, execute: run, release() {},
  beginTransaction: async () => { state.undo = structuredClone({ ...state, undo: null }); }, commit: async () => { state.undo = null; },
  rollback: async () => { state = state.undo; },
};
const driver = mock.method(mysql, "createPool", () => ({ query: run, execute: run, getConnection: async () => connection, end: async () => {} }));
const db = await import("../db.js");
const { markTechnicianPaymentCompleted } = await import("../controllers/financeController.js");
const { socketService } = await import("../services/socket.js");
mock.method(socketService, "notifyAdmins", () => {});
mock.method(socketService, "tellTechnician", () => {});
after(async () => { await db.closePool(); driver.mock.restore(); });

async function settle(utr, extra = {}) {
  const res = { statusCode: 200, body: null, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
  await markTechnicianPaymentCompleted({ params: { transactionId: PAYMENT }, body: { externalReference: utr, idempotencyKey: `portal-settle-${PAYMENT}`, ...extra }, headers: {}, user: { id: "admin1" } }, res);
  return res;
}
const quiet = (t) => t.mock.method(console, "error", () => {});

test("a share is paid once: the same UTR again changes nothing, another UTR is refused", async (t) => {
  assert.deepEqual((({ statusCode, body }) => [statusCode, body.alreadyCompleted])(await settle("429115306712")), [200, false]);
  assert.deepEqual(state.payouts.map((row) => [Number(row.amount), row.external_reference]), [[470, "429115306712"]]);
  assert.equal(state.payment.payment_to_technician_status, "completed");

  const repeated = await settle("429115306712");
  assert.deepEqual([repeated.statusCode, repeated.body.alreadyCompleted], [200, true]);
  quiet(t);
  for (const key of [`portal-settle-${PAYMENT}`, "another-key"]) {
    const twice = await settle("900000000001", { idempotencyKey: key });
    assert.deepEqual([twice.statusCode, twice.body.code], [409, "ALREADY_PAID_OUT"], key);
    assert.match(twice.body.error, /UTR 429115306712/);
  }
  assert.equal(state.payouts.length, 1);
});

test("after a part refund only the rest of the share is paid", async () => {
  state.payment.status = "partially_refunded";
  state.refunds = [{ technician_adjustment_amount: "70.50", status: "processed" }, { technician_adjustment_amount: "400.00", status: "failed" }];
  state.wallet.withdrawable_balance = "399.50";
  assert.equal((await settle("429115306712")).statusCode, 200);
  assert.equal(Number(state.payouts[0].amount), 399.5);
  assert.equal(state.payment.payment_to_technician_status, "completed");
});

test("a share that already went out in a withdrawal, or was refunded, is not called paid again", async (t) => {
  quiet(t);
  state.credit.allocated_amount = "470.00";
  state.payouts = [{ id: "w-payout", external_reference: "UTR-WITHDRAWAL" }];
  state.allocations = [{ payout_id: "w-payout", payment_id: PAYMENT, amount: 470 }];
  const answer = await settle("429115306712");
  assert.deepEqual([answer.statusCode, answer.body.code], [409, "ALREADY_PAID_OUT"]);
  assert.match(answer.body.error, /UTR-WITHDRAWAL/);
  assert.equal((await settle("utr-withdrawal")).body.alreadyCompleted, true);

  state.payment.payment_to_technician_status = "pending";
  Object.assign(state, { credit: { ...state.credit, allocated_amount: "0.00" }, payouts: [], allocations: [], refunds: [{ technician_adjustment_amount: "470.00", status: "processed" }] });
  assert.deepEqual([(await settle("429115306712")).statusCode, (await settle("429115306712")).body.code], [409, "NOTHING_TO_PAY"]);
});

test("a payment that never went through has nothing to pay", async (t) => {
  quiet(t);
  state.payment.status = "pending";
  state.credit = null;
  const answer = await settle("429115306712");
  assert.deepEqual([answer.statusCode, answer.body.code], [409, "NOTHING_TO_PAY"]);
  assert.equal(state.payouts.length, 0);
});

test("money that waits in a withdrawal request is not paid a second time", async (t) => {
  quiet(t);
  state.wallet.withdrawable_balance = "170.00";
  const answer = await settle("429115306712");
  assert.deepEqual([answer.statusCode, answer.body.code], [409, "MONEY_ALREADY_REQUESTED"]);
  assert.match(answer.body.error, /₹170 .*Requests/);
  assert.deepEqual([state.payouts.length, state.payment.payment_to_technician_status], [0, "pending"]);
});

test("an unknown payment is still a 404", async (t) => {
  quiet(t);
  state.payment = null;
  assert.equal((await settle("429115306712")).statusCode, 404);
});

import assert from "node:assert/strict";
import { after, mock, test } from "node:test";
import mysql from "mysql2/promise";

// An admin closing a job marked every payment of it as completed, also online payments the customer had
// started and never finished: money in the reports that never came in. Closing as cancelled did the
// opposite: a payment that did come in became "cancelled" and could no longer be refunded.

Object.assign(process.env, { DB_HOST: "simulated.invalid", DB_MIGRATION_MODE: "off", DB_USER: "simulated", DB_PASSWORD: "simulated", DB_NAME: "simulated" });
const ID = "00000000-0000-4000-8000-000000000001";
const TECHNICIAN = "00000000-0000-4000-8000-000000000002";
let request, payments;
const query = async (sql, params = []) => {
  if (/FROM service_requests\s+WHERE id = \?\s+LIMIT 1\s+FOR UPDATE/.test(sql)) return [[{ ...request }]];
  if (/SELECT id, status FROM payments/.test(sql)) return [payments.map((row) => ({ ...row }))];
  if (/UPDATE payments SET status = 'cancelled', is_settled = FALSE/.test(sql)) { for (const row of payments) if (params.includes(row.id)) Object.assign(row, { status: "cancelled", is_settled: 0 }); return [{ affectedRows: params.length }]; }
  if (/UPDATE payments/.test(sql)) assert.fail(`another change to payments: ${sql}`);
  if (/UPDATE service_requests\s+SET status = 'completed'/.test(sql)) Object.assign(request, { status: "completed", payment_status: params[1] });
  else if (/UPDATE service_requests\s+SET status = 'cancelled'/.test(sql)) Object.assign(request, { status: "cancelled", technician_id: params[0], payment_status: params[3] });
  else if (/UPDATE service_requests\s+SET payment_status = \?/.test(sql)) request.payment_status = params[0];
  return [/^\s*SELECT/.test(sql) ? [] : { affectedRows: 0 }];
};
const connection = { query, execute: query, beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {}, release() {} };
const driver = mock.method(mysql, "createPool", () => ({ query, execute: query, end: async () => {}, getConnection: async () => connection }));
const quiet = mock.method(console, "log", () => {});
const db = await import("../db.js");
const { closeRequestWithFinanceSync } = await import("../services/requestClosureService.js");
after(async () => { await db.closePool(); driver.mock.restore(); quiet.mock.restore(); });

async function close(status, before, ...paymentStatuses) {
  request = { id: ID, user_id: "u", technician_id: TECHNICIAN, status: "arrived", payment_status: "pending", ...before };
  payments = paymentStatuses.map((value, i) => ({ id: `p${i}`, status: value, is_settled: 1 }));
  const result = await closeRequestWithFinanceSync({ requestId: ID, status });
  return { result, payments: payments.map((row) => row.status), job: [request.status, request.payment_status, request.technician_id] };
}

test("closing as completed: an online payment that was never finished is cancelled, not money received", async () => {
  const closed = await close("completed", {}, "PENDING", "processing", "failed");
  assert.deepEqual(closed.payments, ["cancelled", "cancelled", "cancelled"]);
  assert.deepEqual(closed.job, ["completed", "completed", TECHNICIAN], "nothing is left to pay on the job itself");
  assert.equal(closed.result.paymentRowsUpdated, 3);
});

test("closing as completed keeps what really came in", async () => {
  const closed = await close("completed", { payment_status: "completed" }, "completed", "PENDING", "duplicate", "refunded");
  assert.deepEqual(closed.payments, ["completed", "cancelled", "duplicate", "refunded"]);
  assert.deepEqual((await close("completed", { status: "completed", payment_status: "partially_refunded" }, "partially_refunded")).job[1], "partially_refunded");
});

test("closing as cancelled: a paid payment stays paid, and its technician stays known, so it can be refunded", async () => {
  const paid = await close("cancelled", { payment_status: "completed" }, "completed", "PENDING");
  assert.deepEqual(paid.payments, ["completed", "cancelled"]);
  assert.deepEqual(paid.job, ["cancelled", "completed", TECHNICIAN]);
  const unpaid = await close("cancelled", {}, "PENDING");
  assert.deepEqual([unpaid.payments, unpaid.job], [["cancelled"], ["cancelled", "cancelled", null]]);
});

test("closing twice changes nothing more; a cancelled job cannot become completed", async () => {
  const again = await close("cancelled", { status: "cancelled", payment_status: "completed" }, "completed");
  assert.deepEqual([again.result.alreadyTerminal, again.payments, again.job[1]], [true, ["completed"], "completed"]);
  await assert.rejects(close("completed", { status: "cancelled" }, "PENDING"), /cannot be marked as completed/);
  assert.deepEqual(payments.map((row) => row.status), ["PENDING"]);
});

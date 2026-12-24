import assert from "node:assert/strict";
import test from "node:test";
import { bookingPage } from "../services/bookingList.js";
import { customerBookingFields, customerStatus } from "../services/customerBookingFields.js";
import { statusAfterPayment } from "../services/requestStatusWorkflow.js";
import { paidStatusMatches } from "../services/servicePaymentSettlement.js";

// T-48: a paid towing job ends as "closed". Lists and totals that only knew "completed" missed it.

test("what a job becomes when it is paid", () => {
  const after = (serviceType, status) => statusAfterPayment({ serviceType, status });
  assert.equal(after("battery", "awaiting_payment"), "completed");
  for (const status of ["service_completed", "awaiting_payment", "payment_pending", "completed", "closed"]) assert.equal(after("towing", status), "closed", status);
  for (const status of ["accepted", "enroute_drop", "arrived_drop"]) assert.equal(after("towing", status), status);
});

test("a customer reads a closed job as completed; every other status is sent as it is", () => {
  assert.equal(customerStatus("closed"), "completed");
  for (const status of ["payment_pending", "cancelled", "", null, undefined]) assert.equal(customerStatus(status), status);
  assert.deepEqual(customerBookingFields({ id: "1", status: "closed", booking_idempotency_key: "secret" }), { id: "1", status: "completed" });
  assert.deepEqual(customerBookingFields({ id: "1" }), { id: "1" });
});

test("the payment check in the admin app covers closed jobs", () => {
  assert.equal(paidStatusMatches("closed", "paid"), true);
  assert.equal(paidStatusMatches("closed", "pending"), false);
});

test("booking lists show a closed towing job under past and done, not as a running job", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE service_requests (id TEXT, user_id TEXT, technician_id TEXT, status TEXT, payment_status TEXT, created_at TEXT)");
  const add = db.prepare("INSERT INTO service_requests VALUES (?, 'u', 't', ?, ?, ?)");
  const ids = Object.fromEntries([["closed", "closed", "paid"], ["done", "completed", "paid"], ["open", "payment_pending", "pending"], ["gone", "cancelled", null]]
    .map(([name, status, payment], index) => { const id = `00000000-0000-4000-8000-00000000000${index}`; add.run(id, status, payment, `2026-12-0${index + 1}`); return [name, id]; }));
  const pool = { query: async (sql, args) => [db.prepare(sql).all(...args)] };
  const list = async (show) => (await bookingPage(pool, { column: "user_id", owner: "u", query: { limit: 10, show } })).ids.sort();
  assert.deepEqual(await list("done"), [ids.closed, ids.done]);
  assert.deepEqual(await list("past"), [ids.closed, ids.done, ids.gone]);
  assert.deepEqual(await list("past-done"), [ids.closed, ids.done]);
  const { counts } = await bookingPage(pool, { column: "user_id", owner: "u", query: { limit: 10 } });
  assert.deepEqual(counts, { all: 4, past: 3, done: 2, cancelled: 1 });
});

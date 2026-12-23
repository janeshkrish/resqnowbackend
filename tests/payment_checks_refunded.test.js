import assert from "node:assert/strict";
import { after, mock, test } from "node:test";
import mysql from "mysql2/promise";

// The admin's payment checks. A refunded job was paid, so it must not be reported as "paid but not marked paid".
// Every DB call is answered here; no real database is contacted.
Object.assign(process.env, { DB_HOST: "simulated.invalid", DB_USER: "simulated", DB_PASSWORD: "simulated", DB_NAME: "simulated", DB_MIGRATION_MODE: "off" });

const REQUEST = "0b7e2c4d-91aa-4f3e-8c2d-6a1b9e7f3c51";
let paymentStatus;
const pool = {
  query: async (sql) => {
    if (sql === "SELECT 1") return [[{ result: 1 }]];
    if (/COUNT\(\*\) AS total_payments/.test(sql)) return [[{ total_payments: 1 }]];
    if (/p\.id AS payment_id/.test(sql)) {
      return [[{ payment_id: "7d1f0a52-3b6c-4d8e-9f20-1a2b3c4d5e6f", service_request_id: REQUEST, payment_method: "razorpay", request_payment_method: "razorpay", service_type: "car-battery",
        request_status: "completed", request_payment_status: paymentStatus }]];
    }
    if (/FROM service_requests WHERE id = \?/.test(sql)) return [[{ id: REQUEST, status: "completed", payment_status: paymentStatus, payment_method: "razorpay", service_type: "car-battery" }]];
    if (/FROM (payments|invoices|technician_dues)/.test(sql)) return [[]];
    throw new Error(`Unexpected simulated query: ${sql}`);
  },
  execute: async () => [{ affectedRows: 0 }],
  on: () => {},
  end: async () => {},
};
const createPool = mock.method(mysql, "createPool", () => pool);
const { default: router } = await import("../routes/payments.js");
const { closePool } = await import("../db.js");
after(async () => { await closePool(); createPool.mock.restore(); });

/** Runs the route itself; the log-in check in front of it has its own tests. */
async function get(path, params = {}) {
  const { stack } = router.stack.find((layer) => layer.route?.path === path).route;
  let status = 200;
  let body;
  const res = { status(code) { status = code; return res; }, json(data) { body = data; return res; } };
  await stack.at(-1).handle({ params, query: {}, body: {} }, res);
  assert.equal(status, 200, JSON.stringify(body));
  return body;
}
const both = async () => ({
  one: (await get("/diagnostics/request/:requestId", { requestId: REQUEST })).checks.paid_status_consistent,
  list: (await get("/diagnostics/overview")).records[0].checks.request_paid_consistent,
});

for (const status of ["paid", "completed", "refunded", "partially_refunded"]) {
  test(`a finished job whose payment is "${status}" passes the paid check`, async () => {
    paymentStatus = status;
    assert.deepEqual(await both(), { one: true, list: true });
  });
}

for (const status of ["pending", "failed", null]) {
  test(`a finished job whose payment is "${status}" still fails the paid check`, async () => {
    paymentStatus = status;
    assert.deepEqual(await both(), { one: false, list: false });
  });
}

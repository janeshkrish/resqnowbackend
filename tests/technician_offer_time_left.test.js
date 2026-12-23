import assert from "node:assert/strict";
import { after, mock, test } from "node:test";
import mysql from "mysql2/promise";

// The offer card counted 30 seconds while the server closed the offer after 25. An offer opened
// from a push must say how long it still has, by the database's clock and not the phone's.

process.env.DB_HOST = "simulated.invalid";
process.env.DB_MIGRATION_MODE = "off";
process.env.DB_USER = "simulated";
process.env.DB_PASSWORD = "simulated";
process.env.DB_NAME = "simulated";
process.env.JWT_SECRET = "simulated-jwt-secret";

const snapshot = { version: 1, request_id: 101, technician_id: 7, currency: "INR", technician_earning: 1000, customer_base_amount: 1180,
  customer_total_amount: 1300, payment_mode: "upi", platform_fee: 118, payment_fee: 2, discount_amount: 0,
  pricing_breakdown: { tax_percent: 0.18, tax_amount: 180 }, earnings_source: "technician_pricing", calculated_at: "2026-10-14T06:00:00.000Z", offer_id: 44 };
let secondsLeft;
const query = async (sql) => {
  if (!/LEFT JOIN dispatch_offers d/.test(sql)) return [[]];
  const row = { id: 101, service_type: "car-battery", vehicle_type: "car", status: "pending", technician_id: null, offer_id: 44, offer_status: "pending", offer_expired: 0, offer_pricing_snapshot: snapshot };
  if (/TIMESTAMPDIFF\(SECOND, NOW\(\), d\.expires_at\) AS offer_seconds_left/.test(sql)) row.offer_seconds_left = secondsLeft;
  return [[row]];
};
const driver = mock.method(mysql, "createPool", () => ({ query, execute: query, end: async () => {} }));
const db = await import("../db.js");
const { default: router } = await import("../routes/service_requests.js");
after(async () => { await db.closePool(); driver.mock.restore(); });

async function offer() {
  const res = { statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
  await router.stack.find((layer) => layer.route?.path === "/:id/technician-offer").route.stack.at(-1).handle({ params: { id: "101" }, technicianId: 7 }, res);
  return res;
}

test("an open offer says how many seconds it still has", async () => {
  secondsLeft = 11;
  const answer = await offer();
  assert.equal(answer.statusCode, 200, JSON.stringify(answer.body));
  assert.equal(answer.body.request.expiresIn, 11);
});

test("an offer without an end says so", async () => {
  secondsLeft = null;
  assert.equal((await offer()).body.request.expiresIn, null);
});

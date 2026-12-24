import assert from "node:assert/strict";
import { after, mock, test } from "node:test";
import mysql from "mysql2/promise";

// T-07: a technician who refreshed the app, or lost the internet for a moment, lost the job card although
// the offer was still open. The app can now ask which offers are open. Which rows the query finds is
// checked on a real database in accounts_and_money_live.test.js.

Object.assign(process.env, { DB_HOST: "simulated.invalid", DB_MIGRATION_MODE: "off", DB_USER: "simulated", DB_PASSWORD: "simulated", DB_NAME: "simulated", JWT_SECRET: "simulated-jwt-secret" });

const sentAt = new Date("2026-12-25T06:00:00.000Z");
const [R1, R2, O1, O2] = [1, 2, 3, 4].map((n) => `${n}`.repeat(8) + "-1111-4111-8111-111111111111");
let offers = [];
let fail = false;
let asked = [];
const query = async (sql, params = []) => {
  if (/FROM dispatch_offers d/.test(sql)) {
    asked.push({ sql, params });
    if (fail) throw new Error("the database is away");
    return [offers];
  }
  if (/FROM technician_messages/.test(sql)) return [[{ id: "m1", kind: "message", title: "Hi", message: "Rain today", created_at: sentAt, is_read: 0 }]];
  return [[]];
};
const driver = mock.method(mysql, "createPool", () => ({ query, execute: query, end: async () => {} }));
const db = await import("../db.js");
const { default: router } = await import("../routes/technicians.js");
after(async () => { await db.closePool(); driver.mock.restore(); });

async function get(path) {
  const res = { statusCode: 200, body: null, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
  await router.stack.find((layer) => layer.route?.path === path && layer.route.methods.get).route.stack.at(-1).handle({ params: {}, query: {}, technicianId: "t1" }, res);
  return res;
}

test("the app gets its open offers with the request, the offer and the time left", async () => {
  offers = [
    { offer_id: O2, request_id: R2, service_type: "car-battery", address: "12 Blue Gate Street", offered_at: sentAt, seconds_left: 14 },
    { offer_id: O1, request_id: R1, service_type: null, address: null, offered_at: sentAt, seconds_left: null },
  ];
  asked = [];
  const { statusCode, body } = await get("/me/offers");
  assert.equal(statusCode, 200);
  assert.deepEqual(body.offers, [
    { requestId: R2, offerId: O2, serviceType: "car-battery", address: "12 Blue Gate Street", sentAt, expiresIn: 14 },
    { requestId: R1, offerId: O1, serviceType: null, address: null, sentAt, expiresIn: null },
  ]);
  assert.deepEqual(asked[0].params, ["t1"], "only their own offers");
});

test("a request that was offered twice shows once, with the newest offer", async () => {
  offers = [{ offer_id: O2, request_id: R1, offered_at: sentAt, seconds_left: 20 }, { offer_id: O1, request_id: R1, offered_at: sentAt, seconds_left: 4 }];
  assert.deepEqual((await get("/me/offers")).body.offers.map((offer) => [offer.requestId, offer.offerId]), [[R1, O2]]);
});

test("no open offer is an empty list, and a failure says so", async (t) => {
  offers = [];
  assert.deepEqual((await get("/me/offers")).body, { offers: [] });
  t.mock.method(console, "error", () => {});
  fail = true;
  const answer = await get("/me/offers");
  fail = false;
  assert.deepEqual([answer.statusCode, answer.body], [500, { error: "Failed to fetch your job offers." }]);
});

test("the notifications name the request of an open offer, and still show the admin's messages", async () => {
  offers = [{ offer_id: O2, request_id: R2, service_type: "car-battery", address: "12 Blue Gate Street", offered_at: sentAt, seconds_left: 14 },
    { offer_id: O1, request_id: R1, service_type: null, address: "", offered_at: sentAt, seconds_left: 3 }];
  const { body } = await get("/me/notifications");
  assert.deepEqual(body[0], { id: `offer-${O2}`, type: "job_offer", title: "New job request", message: "Service: car-battery at 12 Blue Gate Street", is_read: false, created_at: sentAt, request_id: R2 });
  assert.equal(body[1].message, "Service: Roadside assistance");
  assert.deepEqual([body.length, body[2].message], [3, "Rain today"]);
});

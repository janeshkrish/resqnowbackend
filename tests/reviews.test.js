import assert from "node:assert/strict";
import { after, beforeEach, mock, test } from "node:test";
import mysql from "mysql2/promise";

// A review was saved, then the average crashed the reply: MySQL sends AVG() as text. And anyone
// signed in could review a technician they had never booked, as often as they liked.

process.env.DB_HOST = "simulated.invalid";
process.env.DB_MIGRATION_MODE = "off";
process.env.DB_USER = "simulated";
process.env.DB_PASSWORD = "simulated";
process.env.DB_NAME = "simulated";
process.env.JWT_SECRET = "simulated-jwt-secret";

const CUSTOMER = "aaaaaaaa-0000-4000-8000-000000000001";
const TECHNICIAN = "bbbbbbbb-0000-4000-8000-000000000001";
const BOOKING = "cccccccc-0000-4000-8000-000000000001";
let reviews, rating, raced;
const query = async (sql, params = []) => {
  if (/FROM service_requests WHERE id = \?/.test(sql)) return [params[0] === BOOKING ? [{ id: BOOKING, user_id: CUSTOMER, technician_id: TECHNICIAN, status: "paid" }] : []];
  if (/SELECT id FROM reviews/.test(sql)) return [raced ? [] : reviews.filter((r) => r.booking && r.booking === params[2])];
  if (/INSERT INTO reviews/.test(sql)) {
    const columns = sql.match(/\(([^)]+)\)/)[1].split(",").map((name) => name.trim());
    const { rating: stars, service_request_id: booking } = Object.fromEntries(columns.map((name, i) => [name, params[i]]));
    if (booking && reviews.some((r) => r.booking === booking)) throw Object.assign(new Error("Duplicate entry"), { code: "ER_DUP_ENTRY", errno: 1062 });
    reviews.push({ rating: stars, booking });
    return [{ insertId: "r-new", affectedRows: 1 }];
  }
  if (/AVG\(rating\)/.test(sql)) {
    const counted = /service_request_id IS NOT NULL/.test(sql) ? reviews.filter((r) => r.booking) : reviews;
    return [[{ avg_rating: counted.length ? (counted.reduce((sum, r) => sum + r.rating, 0) / counted.length).toFixed(5) : null }]];
  }
  if (/UPDATE technicians SET rating/.test(sql)) { rating = Number(params[0]); return [{ affectedRows: 1 }]; }
  return [[]];
};
const driver = mock.method(mysql, "createPool", () => ({ query, execute: query, end: async () => {}, getConnection: async () => ({ query, execute: query, release() {} }) }));
const quiet = ["log", "warn", "error"].map((level) => mock.method(console, level, () => {}));

const db = await import("../db.js");
const { default: users } = await import("../routes/users.js");
const { TABLES } = await import("../models/schema/index.js");

after(async () => { await db.closePool(); [driver, ...quiet].forEach((m) => m.mock.restore()); });
beforeEach(() => { reviews = []; rating = null; raced = false; });

async function review(body) {
  const layer = users.stack.find((entry) => entry.route?.path === "/reviews" && entry.route.methods.post);
  const res = { statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
  await layer.route.stack.at(-1).handle({ body: { technician_id: TECHNICIAN, rating: 5, ...body }, user: { userId: CUSTOMER } }, res);
  return { status: res.statusCode, body: res.body };
}

test("a rating is thanked and moves the technician's average", async () => {
  reviews = [{ rating: 4, booking: "earlier" }];
  const answer = await review({ request_id: BOOKING });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.equal(rating, 4.5);
});

test("a review without a booking is refused and not saved", async () => {
  for (const request_id of [undefined, null, "", "  "]) {
    const answer = await review({ request_id });
    assert.equal(answer.status, 400);
    assert.match(answer.body.error, /booking/i);
  }
  assert.equal(reviews.length, 0);
});

test("old reviews that name no booking do not count towards the average", async () => {
  reviews = [{ rating: 1, booking: null }, { rating: 1, booking: null }];
  await review({ request_id: BOOKING });
  assert.equal(rating, 5);
});

test("two reviews of one booking sent together: the second is told it is already there", async () => {
  await review({ request_id: BOOKING });
  raced = true;
  const answer = await review({ request_id: BOOKING, rating: 1 });
  assert.equal(answer.status, 409);
  assert.equal(reviews.length, 1);
});

test("the database allows one review for each booking", () => {
  assert.match(TABLES.reviews, /UNIQUE KEY \w+ \(service_request_id\)/);
});

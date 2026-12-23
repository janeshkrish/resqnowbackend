import assert from "node:assert/strict";
import { after, beforeEach, mock, test } from "node:test";
import mysql from "mysql2/promise";

// Email sign-up was broken for everyone: /send-otp used a cooldown constant that the route
// never imported, so it answered 500 before any email was sent. No test called the route.

process.env.DB_HOST = "simulated.invalid";
process.env.DB_MIGRATION_MODE = "off";
process.env.DB_USER = "simulated";
process.env.DB_PASSWORD = "simulated";
process.env.DB_NAME = "simulated";
process.env.JWT_SECRET = "simulated-jwt-secret";
process.env.RESEND_API_KEY = "re_simulated";
process.env.EMAIL_FROM = "ResQNow <mail@example.test>";

const accounts = new Set();
let otpRow = null;
const query = async (sql, params = []) => {
  if (/SELECT id FROM users WHERE email/.test(sql)) return [accounts.has(params[0]) ? [{ id: "u1" }] : []];
  if (/FROM otp_requests\s+WHERE email/.test(sql)) return [otpRow ? [{ ...otpRow }] : [{ id: "o1" }]];
  if (/UPDATE otp_requests SET otp_hash = \?/.test(sql)) otpRow = { id: "o1", otp_hash: params[0], expires_at: params[1] };
  if (/INSERT INTO users/.test(sql)) { accounts.add(params[1]); return [{ insertId: "u-new", affectedRows: 1 }]; }
  return [[]];
};
const connection = { query, execute: query, beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {}, release() {} };
const driver = mock.method(mysql, "createPool", () => ({ query, execute: query, end: async () => {}, getConnection: async () => connection }));
const logged = [];
const quiet = ["log", "warn", "error"].map((level) => mock.method(console, level, (...args) => logged.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "))));

const { transporter } = await import("../utils/mailer.js");
const sent = [];
const mailer = mock.method(transporter, "sendMail", async (mail) => { sent.push(mail); return { messageId: "m1" }; });
const db = await import("../db.js");
const { default: users } = await import("../routes/users.js");

after(async () => { await db.closePool(); [driver, mailer, ...quiet].forEach((m) => m.mock.restore()); });
beforeEach(() => { accounts.clear(); otpRow = null; sent.length = 0; logged.length = 0; });

async function post(path, body) {
  const layer = users.stack.find((entry) => entry.route?.path === path && entry.route.methods.post);
  const res = { statusCode: 200, headers: {}, body: null, set() { return this; }, setHeader(k, v) { this.headers[k] = v; }, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
  await layer.route.stack.at(-1).handle({ body, ip: "127.0.0.1", connection: {}, get: () => undefined, headers: {} }, res);
  return { status: res.statusCode, body: res.body, headers: res.headers };
}
const codeIn = (mail) => String(mail?.text || "").match(/\b(\d{6})\b/)?.[1];

test("a new customer is sent a sign-up code by email", async () => {
  const answer = await post("/send-otp", { name: "Asha", email: "asha@example.test", password: "Passw0rd!" });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.equal(sent.length, 1);
  assert.match(codeIn(sent[0]) || "", /^\d{6}$/);
});

test("asking again within a minute is refused with the time left", async () => {
  await post("/send-otp", { name: "Ravi", email: "ravi@example.test", password: "Passw0rd!" });
  const again = await post("/send-otp", { name: "Ravi", email: "ravi@example.test", password: "Passw0rd!" });
  assert.equal(again.status, 429);
  assert.match(again.body.error, /Please wait \d+ seconds/);
  assert.ok(Number(again.headers["Retry-After"]) > 0 && Number(again.headers["Retry-After"]) <= 60);
  assert.equal(sent.length, 1);
});

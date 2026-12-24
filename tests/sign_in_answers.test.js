import assert from "node:assert/strict";
import { after, mock, test } from "node:test";
import bcrypt from "bcryptjs";
import mysql from "mysql2/promise";

// Fix #39: customer sign-in said "Account not verified" or "Please login with Google" before
// checking the password, so anyone could learn which emails have an account. Unknown accounts
// also skipped the slow password check, so the answer came back faster.

process.env.DB_HOST = "simulated.invalid";
process.env.DB_MIGRATION_MODE = "off";
process.env.DB_USER = "simulated";
process.env.DB_PASSWORD = "simulated";
process.env.DB_NAME = "simulated";
process.env.JWT_SECRET = "simulated-jwt-secret";
delete process.env.ADMIN_EMAIL;

const PASSWORD = "correct-horse-battery";
const hash = await bcrypt.hash(PASSWORD, 4);
const users = {
  "verified@example.invalid": { id: "u1", email: "verified@example.invalid", full_name: "V", is_verified: 1, password_hash: hash },
  "unverified@example.invalid": { id: "u2", email: "unverified@example.invalid", full_name: "U", is_verified: 0, password_hash: hash },
  "google@example.invalid": { id: "u3", email: "google@example.invalid", full_name: "G", is_verified: 1, password_hash: null },
};
const query = async (sql, params = []) => {
  if (/FROM users WHERE email/.test(sql)) return [users[params[0]] ? [users[params[0]]] : []];
  return [[]];
};
const pool = { query, execute: query, end: async () => {}, getConnection: async () => ({ query, execute: query, beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {}, release() {} }) };
const driver = mock.method(mysql, "createPool", () => pool);
const quiet = [mock.method(console, "warn", () => {}), mock.method(console, "log", () => {})];
const { default: passwords } = await import("../services/passwordHash.js");
const compare = mock.method(passwords, "compare");
const db = await import("../db.js");
const { default: usersRouter } = await import("../routes/users.js");
const { default: techniciansRouter } = await import("../routes/technicians.js");
after(async () => { await db.closePool(); driver.mock.restore(); compare.mock.restore(); quiet.forEach((m) => m.mock.restore()); });

function handler(router, path) {
  const layer = router.stack.find((entry) => entry.route?.path === path && entry.route.methods.post);
  return layer.route.stack.at(-1).handle;
}
async function signIn(router, body) {
  const res = { statusCode: 200, body: null, set() { return this; }, status(code) { this.statusCode = code; return this; }, json(data) { this.body = data; return this; } };
  compare.mock.resetCalls();
  await handler(router, "/login")({ body, ip: "127.0.0.1", connection: {}, get: () => undefined, headers: {} }, res);
  return { status: res.statusCode, body: res.body, passwordChecks: compare.mock.callCount() };
}
const customer = (email, password) => signIn(usersRouter, { email, password });

test("every failed customer sign-in gets the same answer, after the same password check", async () => {
  const answers = [];
  for (const email of ["nobody", "verified", "unverified", "google"]) answers.push(await customer(`${email}@example.invalid`, "guess"));
  for (const answer of answers) {
    assert.deepEqual([answer.status, answer.body], [401, { error: "Invalid email or password. If you signed up with Google, use Continue with Google." }]);
    assert.equal(answer.passwordChecks, 1, "a password is always checked, even without an account");
  }
});

test("only someone with the right password learns the account isn't verified", async () => {
  const answer = await customer("unverified@example.invalid", PASSWORD);
  assert.deepEqual([answer.status, answer.body.code], [403, "EMAIL_NOT_CONFIRMED"]);
  assert.match(answer.body.error, /confirm your email/i);
});

test("the right password still signs in", async () => {
  const answer = await customer("verified@example.invalid", PASSWORD);
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.ok(answer.body.token);
});

test("an unknown technician number takes the same password check as a wrong password", async () => {
  const answer = await signIn(techniciansRouter, { phone: "9876543210", password: "guess" });
  assert.equal(answer.status, 401);
  assert.equal(answer.passwordChecks, 1);
});

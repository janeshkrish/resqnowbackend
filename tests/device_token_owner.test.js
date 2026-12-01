import test, { mock } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import jwt from "jsonwebtoken";
import mysql from "mysql2/promise";

// Fix #15 (QA-012): a phone's push registration can only be removed by the account it
// belongs to, so logging out stops that account's notifications and nobody can switch
// off someone else's.

const CUSTOMER = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const TECH = "33333333-3333-4333-8333-333333333333";

Object.assign(process.env, {
  DB_HOST: "simulated.invalid", DB_USER: "simulated", DB_PASSWORD: "simulated", DB_NAME: "simulated",
  DB_MIGRATION_MODE: "off", JWT_SECRET: "synthetic-device-token-secret",
});

// A tiny device_tokens table.
const rows = new Map(); // token -> { user_id, user_type }
const pool = {
  query: async (sql, args = []) => {
    if (sql === "SELECT 1") return [[{ ok: 1 }]];
    if (/^INSERT INTO device_tokens/.test(sql.trim())) {
      const [, userId, userType, token] = args.length === 4 ? args : [null, ...args];
      rows.set(token, { user_id: userId, user_type: userType });
      return [{ affectedRows: 1 }];
    }
    if (/^DELETE FROM device_tokens/.test(sql.trim())) {
      const [token, userId, userType] = args;
      const row = rows.get(token);
      const owned = /user_id = \?/.test(sql) ? row && row.user_id === userId && row.user_type === userType : Boolean(row);
      if (owned) rows.delete(token);
      return [{ affectedRows: owned ? 1 : 0 }];
    }
    throw new Error(`unexpected SQL: ${sql}`);
  },
  execute: async (...a) => pool.query(...a),
  getConnection: async () => ({ query: (...a) => pool.query(...a), execute: (...a) => pool.query(...a), release() {} }),
  end: async () => {},
};
mock.method(mysql, "createPool", () => pool);

const db = await import("../db.js");
const { default: notificationsRouter } = await import("../routes/notifications.js");
const app = express();
app.use(express.json());
app.use("/api/notifications", notificationsRouter);
const server = app.listen(0, "127.0.0.1");
await new Promise((resolve) => server.once("listening", resolve));
test.after(async () => { await new Promise((resolve) => server.close(resolve)); await db.closePool(); });

const bearer = (payload) => `Bearer ${jwt.sign(payload, process.env.JWT_SECRET)}`;
const customer = (id = CUSTOMER) => bearer({ userId: id, role: "user", sv: 0 });
const technician = bearer({ id: TECH, role: "technician", sv: 0 });
const post = (path, body, auth) => fetch(`http://127.0.0.1:${server.address().port}/api/notifications${path}`, {
  method: "POST", headers: { "content-type": "application/json", ...(auth ? { authorization: auth } : {}) }, body: JSON.stringify(body),
});

test("a customer's logout removes their own phone registration", async () => {
  rows.clear();
  assert.equal((await post("/register-token", { token: "phone-1" }, customer())).status, 200);
  assert.deepEqual(rows.get("phone-1"), { user_id: CUSTOMER, user_type: "user" });
  assert.equal((await post("/unregister-token", { token: "phone-1" }, customer())).status, 200);
  assert.equal(rows.has("phone-1"), false);
});

test("another account cannot remove a phone registration that is not theirs", async () => {
  rows.clear();
  await post("/register-token", { token: "phone-1" }, customer());
  assert.equal((await post("/unregister-token", { token: "phone-1" }, customer(OTHER))).status, 200, "same answer either way");
  assert.equal((await post("/unregister-token", { token: "phone-1" }, technician)).status, 200);
  assert.deepEqual(rows.get("phone-1"), { user_id: CUSTOMER, user_type: "user" }, "still registered to its owner");
});

test("a technician's logout removes the technician's registration", async () => {
  rows.clear();
  await post("/register-token", { token: "tech-phone" }, technician);
  assert.equal((await post("/unregister-token", { token: "tech-phone" }, technician)).status, 200);
  assert.equal(rows.has("tech-phone"), false);
});

test("signing in as someone else on the same phone moves the registration to them", async () => {
  rows.clear();
  await post("/register-token", { token: "shared-phone" }, customer());
  await post("/register-token", { token: "shared-phone" }, customer(OTHER));
  assert.deepEqual(rows.get("shared-phone"), { user_id: OTHER, user_type: "user" });
});

test("unregistering needs a sign-in and a token", async () => {
  assert.equal((await post("/unregister-token", { token: "phone-1" })).status, 401);
  assert.equal((await post("/unregister-token", {}, customer())).status, 400);
});

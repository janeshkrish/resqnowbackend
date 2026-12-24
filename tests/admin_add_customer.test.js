import assert from "node:assert/strict";
import { after, beforeEach, mock, test } from "node:test";
import mysql from "mysql2/promise";

// T-56: a customer the admin added for a caller had no phone number, so nobody could ring them back.

Object.assign(process.env, { DB_HOST: "simulated.invalid", DB_MIGRATION_MODE: "off", DB_USER: "simulated", DB_PASSWORD: "simulated", DB_NAME: "simulated", JWT_SECRET: "simulated-jwt-secret" });

let users;
beforeEach(() => { users = []; });
const run = async (sql, params = []) => {
  const text = String(sql).replace(/\s+/g, " ").trim();
  if (/^SELECT id FROM users WHERE email = \?/.test(text)) return [users.filter((row) => row.email === params[0])];
  if (/^SELECT id FROM users WHERE \(phone_e164 = \? OR phone IN/.test(text)) {
    return [users.filter((row) => (row.phone_e164 === params[0] || params.slice(1).includes(row.phone)) && row.status !== "deleted" && row.role !== "admin")];
  }
  if (/^INSERT INTO users/.test(text)) {
    const row = Object.fromEntries(/\(([^)]*)\) VALUES/.exec(text)[1].split(",").map((name, index) => [name.trim(), params[index]]));
    users.push(row);
    return [{ insertId: row.id }];
  }
  return [[]];
};
const driver = mock.method(mysql, "createPool", () => ({ query: run, execute: run, end: async () => {} }));
const db = await import("../db.js");
const { default: router } = await import("../routes/admin.js");
after(async () => { await db.closePool(); driver.mock.restore(); });

async function add(body) {
  const res = { statusCode: 200, body: null, status(code) { this.statusCode = code; return this; }, json(answer) { this.body = answer; return this; } };
  await router.stack.find((layer) => layer.route?.path === "/users" && layer.route.methods.post).route.stack.at(-1)
    .handle({ params: {}, query: {}, headers: {}, body: { name: "Asha", email: "asha@example.invalid", password: "Test-password-1", ...body } }, res);
  return res;
}

test("the phone number is saved as ten digits, and is not marked as checked by SMS", async (t) => {
  t.mock.method(console, "error", () => {});
  const answer = await add({ phone: "+91 98431 22760" });
  assert.deepEqual([answer.statusCode, answer.body.phone], [201, "9843122760"]);
  assert.deepEqual([users[0].phone, "phone_e164" in users[0]], ["9843122760", false]);
});

test("the admin page of today, which sends no number, keeps working", async (t) => {
  t.mock.method(console, "error", () => {});
  for (const [index, phone] of [undefined, null, "", "  "].entries()) {
    const answer = await add({ phone, email: `asha${index}@example.invalid` });
    assert.deepEqual([answer.statusCode, answer.body.phone], [201, null], String(phone));
  }
});

test("a wrong number and a number another customer has are refused, naming the field", async () => {
  for (const phone of ["12345", "abc", "0422 2345678", 5]) {
    const answer = await add({ phone });
    assert.deepEqual([answer.statusCode, answer.body.code, answer.body.field], [400, "invalid_phone", "phone"], String(phone));
  }
  for (const other of [{ phone: "9843122760" }, { phone: "+919843122760" }, { phone_e164: "+919843122760" }]) {
    users = [{ id: "u1", email: "other@example.invalid", role: "user", status: "approved", ...other }];
    const answer = await add({ phone: "9843122760" });
    assert.deepEqual([answer.statusCode, answer.body.code, answer.body.customerId], [409, "phone_taken", "u1"], JSON.stringify(other));
    assert.equal(users.length, 1);
  }
});

test("the number of a deleted customer can be used again", async (t) => {
  t.mock.method(console, "error", () => {});
  users = [{ id: "u1", email: "other@example.invalid", role: "user", status: "deleted", phone: "9843122760" }];
  assert.equal((await add({ phone: "9843122760" })).statusCode, 201);
});

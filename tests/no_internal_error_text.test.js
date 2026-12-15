import assert from "node:assert/strict";
import { after, mock, test } from "node:test";
import mysql from "mysql2/promise";

// Fix #33: when the database fails, clients get a plain message. The real error (table names,
// SQL, mail server settings) stays in the server log.

process.env.DB_HOST = "simulated.invalid";
process.env.DB_MIGRATION_MODE = "off";
process.env.DB_USER = "simulated";
process.env.DB_PASSWORD = "simulated";
process.env.DB_NAME = "simulated";
process.env.JWT_SECRET = "simulated-jwt-secret";

const SECRET = "ER_NO_SUCH_TABLE: Table 'resqnow_prod.secret_internal_table' doesn't exist";
const fail = async () => { throw Object.assign(new Error(SECRET), { sqlMessage: SECRET, code: "ER_NO_SUCH_TABLE" }); };
const pool = { query: fail, execute: fail, end: async () => {},
  getConnection: async () => ({ query: fail, execute: fail, beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {}, release() {} }) };
const driver = mock.method(mysql, "createPool", () => pool);
const errors = mock.method(console, "error", () => {});
const db = await import("../db.js");
const { default: techniciansRouter } = await import("../routes/technicians.js");
const { default: usersRouter } = await import("../routes/users.js");
after(async () => { await db.closePool(); driver.mock.restore(); errors.mock.restore(); });

function handler(router, path, method) {
  const layer = router.stack.find((entry) => entry.route?.path === path && entry.route.methods[method]);
  assert.ok(layer, `Missing route ${method} ${path}`);
  return layer.route.stack.at(-1).handle;
}
async function call(router, path, method, req) {
  const res = { statusCode: 200, body: null, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
  await handler(router, path, method)({ headers: {}, get: () => undefined, ip: "127.0.0.1", params: {}, query: {}, body: {}, ...req }, res);
  return res;
}
const leaked = (res) => /secret_internal_table|ER_NO_SUCH_TABLE|resqnow_prod/.test(JSON.stringify(res.body));

test("a technician's profile request that hits a database error shows no internal error text", async () => {
  const res = await call(techniciansRouter, "/me", "get", { technicianId: "7", technician: { id: "7" } });
  assert.equal(res.statusCode, 500);
  assert.equal(leaked(res), false, JSON.stringify(res.body));
  assert.equal(res.body.error, "Failed to fetch profile.");
  assert.ok(errors.mock.calls.some((entry) => String(entry.arguments.at(-1)?.message).includes("secret_internal_table")), "the real error is logged");
});

test("checking a sign-up code that hits a database error shows no internal error text", async () => {
  const res = await call(usersRouter, "/verify-otp", "post", { body: { email: "a@example.invalid", otp: "123456", name: "A", password: "simulated-password" } });
  assert.equal(res.statusCode, 500);
  assert.equal(leaked(res), false, JSON.stringify(res.body));
});

test("no route sends a raw error message or SQL error with a 500", async () => {
  const { readFileSync, readdirSync } = await import("node:fs");
  for (const dir of ["routes", "controllers"]) {
    for (const file of readdirSync(new URL(`../${dir}/`, import.meta.url)).filter((name) => name.endsWith(".js"))) {
      const source = readFileSync(new URL(`../${dir}/${file}`, import.meta.url), "utf8");
      assert.doesNotMatch(source, /status\(500\)\.json\(\{[^}]*\berr(or)?\??\.message/, `${dir}/${file}`);
      assert.doesNotMatch(source, /sqlMessage[^\n]*json|json[^\n]*sqlMessage/, `${dir}/${file}`);
      assert.doesNotMatch(source, /details: (err|error|emailError)\??\.message/, `${dir}/${file}`);
      assert.doesNotMatch(source, /\|\| 500;\s*\n\s*return res\.status\(statusCode\)\.json\(\{ error: (err|error)\??\.message \|\|/,
        `${dir}/${file}: a 500 passes the raw error through`);
    }
  }
});

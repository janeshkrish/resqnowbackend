import assert from "node:assert/strict";
import { after, mock, test } from "node:test";
import mysql from "mysql2/promise";

process.env.DB_HOST = "simulated.invalid";
process.env.DB_MIGRATION_MODE = "off";
process.env.DB_USER = "simulated";
process.env.DB_PASSWORD = "simulated";
process.env.DB_NAME = "simulated";
process.env.JWT_SECRET = "simulated-jwt-secret";
const ID = "bbbbbbbb-0000-4000-8000-000000000001";
const technician = { id: ID, name: "Ravi", email: null, status: "approved", is_active: 1, auth_version: 3 };
const query = async (sql) => {
  if (/SELECT id, name, email, status FROM technicians/.test(sql)) return [[{ ...technician }]];
  if (/^UPDATE technicians SET status = 'rejected'/.test(sql)) {
    Object.assign(technician, { status: "rejected", is_active: 0 });
    if (/auth_version = auth_version \+ 1/.test(sql)) technician.auth_version += 1;
    return [{ affectedRows: 1 }];
  }
  return [[]];
};
const driver = mock.method(mysql, "createPool", () => ({ query, execute: query, end: async () => {} }));
const db = await import("../db.js");
const { socketService } = await import("../services/socket.js");
const ended = [];
const sockets = mock.method(socketService, "revokeSessions", (role, id) => ended.push([role, id]));
const { default: router } = await import("../routes/technicians.js");
after(async () => { await db.closePool(); [driver, sockets].forEach((item) => item.mock.restore()); });

test("rejecting a technician ends the logins and live connections they already have", async () => {
  const res = { statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
  await router.stack.find((layer) => layer.route?.path === "/:id/reject").route.stack.at(-1).handle({ params: { id: ID }, body: { reason: "Fake papers" }, adminEmail: "admin@example.test" }, res);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(technician.auth_version, 4);
  assert.deepEqual(ended, [["technician", ID]]);
});

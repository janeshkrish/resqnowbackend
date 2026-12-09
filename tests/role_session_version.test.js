import test, { mock } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import jwt from "jsonwebtoken";
import mysql from "mysql2/promise";

// Fix #14 (AUTH-05): signing out everywhere (a higher auth_version) must hold on a route
// that is mounted without the global session guard. verifyUser and verifyTechnician check
// the session version themselves, unless the guard already checked this same token.

const USER = "11111111-1111-4111-8111-111111111111";
const TECH = "33333333-3333-4333-8333-333333333333";
const ADMIN = "22222222-2222-4222-8222-222222222222";

Object.assign(process.env, {
  DB_HOST: "simulated.invalid", DB_USER: "simulated", DB_PASSWORD: "simulated", DB_NAME: "simulated",
  DB_MIGRATION_MODE: "off", JWT_SECRET: "synthetic-role-session-secret", ADMIN_SESSION_VERSION: "2",
});

// Fake database: the current auth_version of each account, and a switch to take it offline.
const versions = { users: { [USER]: 2 }, technicians: { [TECH]: 4 } };
let offline = false;
const lookups = [];
const pool = {
  query: async (sql, args = []) => {
    if (sql === "SELECT 1") return [[{ ok: 1 }]];
    const table = /SELECT auth_version FROM (users|technicians) WHERE id = \?/.exec(sql)?.[1];
    if (!table) throw Error(`Unexpected query: ${sql}`);
    lookups.push(table);
    if (offline) throw Error("database offline");
    const version = versions[table][args[0]];
    return [version === undefined ? [] : [{ auth_version: version }]];
  },
  end: async () => {},
};
mock.method(mysql, "createPool", () => pool);

const db = await import("../db.js");
const { verifyUser, verifyTechnician, verifyAdmin } = await import("../middleware/auth.js");
const { mountCredentialSessions } = await import("../middleware/credentialSessions.js");

const ok = (_req, res) => res.json({ ok: true });
// No global guard here: this is the route someone mounts outside /api and /auth.
const bare = express();
bare.get("/user", verifyUser, ok);
bare.get("/technician", verifyTechnician, ok);
bare.get("/admin", verifyAdmin, ok);
// The normal app: guard first, then the same role checks.
const guarded = express();
mountCredentialSessions(guarded);
guarded.get("/api/user", verifyUser, ok);
guarded.get("/api/technician", verifyTechnician, ok);

const servers = [];
async function listen(app) {
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  servers.push(server);
  return (path, token) => fetch(`http://127.0.0.1:${server.address().port}${path}`, { headers: { authorization: `Bearer ${token}` } });
}
const bareGet = await listen(bare);
const guardedGet = await listen(guarded);
test.after(async () => {
  await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
  await db.closePool();
});

const sign = (claims) => jwt.sign(claims, process.env.JWT_SECRET);
const user = (sv) => sign({ userId: USER, id: USER, role: "user", ...(sv === undefined ? {} : { sv }) });
const tech = (sv) => sign({ id: TECH, email: "tech@example.test", type: "technician", role: "technician", sv });
const admin = (sv) => sign({ id: ADMIN, userId: ADMIN, role: "admin", type: "admin", sv });

test("without the global guard, a signed-out customer session is refused and a current one works", async () => {
  versions.users[USER] = 2;
  const old = await bareGet("/user", user(1));
  assert.equal(old.status, 401);
  assert.equal(old.headers.get("cache-control"), "no-store");
  assert.deepEqual(await old.json(), { error: "Please sign in again." });
  assert.equal((await bareGet("/user", user(2))).status, 200);
  // A token from before versions existed counts as version 0.
  assert.equal((await bareGet("/user", user())).status, 401);
  versions.users[USER] = 0;
  assert.equal((await bareGet("/user", user())).status, 200);
  versions.users[USER] = 2;
});

test("without the global guard, a signed-out technician session is refused and a current one works", async () => {
  assert.equal((await bareGet("/technician", tech(3))).status, 401);
  assert.equal((await bareGet("/technician", tech(4))).status, 200);
});

test("a deleted account is refused, and a database outage fails closed with 503", async () => {
  const gone = sign({ userId: "44444444-4444-4444-8444-444444444444", role: "user", sv: 0 });
  assert.equal((await bareGet("/user", gone)).status, 401);
  offline = true;
  try {
    assert.equal((await bareGet("/user", user(2))).status, 503);
    assert.equal((await bareGet("/technician", tech(4))).status, 503);
  } finally { offline = false; }
});

test("admin tokens on customer routes follow ADMIN_SESSION_VERSION, with no database lookup", async () => {
  lookups.length = 0;
  assert.equal((await bareGet("/user", admin(1))).status, 401);
  assert.equal((await bareGet("/user", sign({ id: ADMIN, userId: ADMIN, role: "admin" }))).status, 401);
  assert.equal((await bareGet("/user", admin(2))).status, 200);
  assert.equal((await bareGet("/admin", admin(1))).status, 401);
  assert.equal((await bareGet("/admin", admin(2))).status, 200);
  assert.deepEqual(lookups, []);
});

test("behind the global guard the version is looked up once per request, not twice", async () => {
  lookups.length = 0;
  assert.equal((await guardedGet("/api/user", user(2))).status, 200);
  assert.equal((await guardedGet("/api/technician", tech(4))).status, 200);
  assert.deepEqual(lookups, ["users", "technicians"]);
  assert.equal((await guardedGet("/api/user", user(1))).status, 401);
});

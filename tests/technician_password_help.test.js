import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";

import {
  createTechnicianPasswordHelp,
  newPasswordProblem,
  technicianPasswordState,
  temporaryPassword,
} from "../services/technicianPasswordHelp.js";
import { createMemoryThrottleStore } from "../services/loginThrottle.js";
import { signTechnicianToken, verifyTechnician, verifyTechnicianChoosingPassword } from "../middleware/auth.js";
import { credentialSessions } from "../middleware/credentialSessions.js";
import { authenticateSocketToken } from "../services/socket.js";
import { createAdminPortalRouter } from "../routes/adminPortal.js";
import { TABLES } from "../models/schema/index.js";

// Forgot password without SMS: the technician asks, the office calls the number on their record,
// checks it is them and reads out a temporary password. That password only lets them choose their own.

process.env.JWT_SECRET = "simulated-jwt-secret";

const RAVI = "11111111-1111-4111-8111-111111111111";
const PENDING = "22222222-2222-4222-8222-222222222222";
const NOW = Date.parse("2026-12-03T10:00:00.000Z");
const hashOf = (value) => bcrypt.hashSync(value, 4);

let db;
let events;
let revoked;

function technician(extra = {}) {
  return {
    id: RAVI, name: "Ravi Towing", proprietor_name: "Ravi Kumar", email: "ravi@example.test", phone: "+91 98431 22760",
    alternate_phone: null, locality: "Gandhipuram", district: "Coimbatore", region: null, specialties: '["towing","flat-tire"]',
    experience: 6, status: "approved", created_at: "2025-03-01T00:00:00.000Z", last_login_at: null,
    password_hash: hashOf("old-password-9"), auth_version: 3, password_must_change: 0, password_temp_expires_at: null, ...extra,
  };
}

// A small stand-in for the database: each statement the service sends, answered the way MySQL would.
function fakeDb() {
  const state = { technicians: [], requests: [], deviceTokens: [], log: [], next: 1 };
  const nowSql = () => new Date(NOW).toISOString();
  async function run(sql, params = []) {
    const s = sql.replace(/\s+/g, " ").trim();
    let m;
    if (/FROM technicians WHERE RIGHT\(/.test(s)) {
      return [state.technicians.filter((row) => String(row.phone).replace(/\D/g, "").slice(-10) === params[0])];
    }
    if (/^SELECT id, name, status FROM technicians WHERE id = \?/.test(s)) return [state.technicians.filter((row) => row.id === params[0])];
    if (/^SELECT id, email, password_hash, auth_version, password_must_change, password_temp_expires_at FROM technicians/.test(s)) {
      return [state.technicians.filter((row) => row.id === params[0])];
    }
    if (/^SELECT id FROM technician_password_requests WHERE phone = \? AND status = 'open'/.test(s)) {
      return [state.requests.filter((row) => row.phone === params[0] && row.status === "open")];
    }
    if (/^SELECT id, technician_id, status FROM technician_password_requests WHERE id = \?/.test(s)) {
      return [state.requests.filter((row) => row.id === params[0])];
    }
    if (/^INSERT INTO technician_password_requests \(technician_id, phone\)/.test(s)) {
      const id = `req-${state.next++}`;
      state.requests.push({ id, technician_id: params[0], phone: params[1], status: "open", outcome: null, asked_count: 1, call_attempts: 0,
        created_at: nowSql(), last_asked_at: nowSql(), last_call_at: null, handled_at: null, handled_by: null });
      return [{ affectedRows: 1, insertId: id }];
    }
    if (/^UPDATE technician_password_requests SET asked_count = asked_count \+ 1/.test(s)) {
      const row = state.requests.find((item) => item.id === params[0]);
      row.asked_count += 1;
      return [{ affectedRows: 1 }];
    }
    if (/^UPDATE technician_password_requests SET call_attempts/.test(s)) {
      const row = state.requests.find((item) => item.id === params[0] && item.status === "open");
      if (row) { row.call_attempts += 1; row.last_call_at = nowSql(); }
      return [{ affectedRows: row ? 1 : 0 }];
    }
    if ((m = /^UPDATE technician_password_requests SET status = '(done|closed)', outcome = (\?|'[a-z_]+')/.exec(s))) {
      const byTechnician = /WHERE technician_id = \?/.test(s);
      const outcome = m[2] === "?" ? params[0] : m[2].slice(1, -1);
      const by = m[2] === "?" ? params[1] : (/handled_by = \?/.test(s) ? params[0] : null);
      const key = params.at(-1);
      const hits = state.requests.filter((row) => row.status === "open" && (byTechnician ? row.technician_id === key : row.id === key));
      hits.forEach((row) => Object.assign(row, { status: m[1], outcome, handled_by: by, handled_at: nowSql() }));
      return [{ affectedRows: hits.length }];
    }
    if (/^UPDATE technicians SET password_hash = \?, password_must_change = 1/.test(s)) {
      const row = state.technicians.find((item) => item.id === params[1]);
      Object.assign(row, { password_hash: params[0], password_must_change: 1, auth_version: row.auth_version + 1,
        password_temp_expires_at: new Date(NOW + 24 * 3600e3).toISOString() });
      return [{ affectedRows: 1 }];
    }
    if (/^UPDATE technicians SET password_hash = \?, password_must_change = 0/.test(s)) {
      const row = state.technicians.find((item) => item.id === params[1] && item.auth_version === params[2]);
      if (row) Object.assign(row, { password_hash: params[0], password_must_change: 0, password_temp_expires_at: null, auth_version: row.auth_version + 1 });
      return [{ affectedRows: row ? 1 : 0 }];
    }
    if (/^DELETE FROM device_tokens WHERE user_id = \? AND user_type = 'technician'/.test(s)) {
      const keep = / AND token <> \?/.test(s) ? params[1] : null;
      state.deviceTokens = state.deviceTokens.filter((row) => !(row.user_id === params[0] && row.user_type === "technician" && row.token !== keep));
      return [{ affectedRows: 1 }];
    }
    if (/^INSERT INTO admin_actions_log/.test(s)) { state.log.push({ s, params }); return [{ affectedRows: 1 }]; }
    if (/FROM technician_password_requests r LEFT JOIN technicians t/.test(s)) {
      const open = /WHERE r\.status = 'open'/.test(s);
      return [state.requests.filter((row) => (open ? row.status === "open" : row.status !== "open")).map((row) => {
        const t = state.technicians.find((item) => item.id === row.technician_id);
        return { ...row, ...(t ? Object.fromEntries(Object.entries(t).map(([key, value]) => [`t_${key}`, value])) : {}) };
      })];
    }
    if (/^SELECT SUM\(status = 'open'\) AS open/.test(s)) {
      return [[{ open: state.requests.filter((row) => row.status === "open").length, done: state.requests.filter((row) => row.status !== "open").length }]];
    }
    throw new Error(`Unexpected SQL: ${s}`);
  }
  const conn = { query: run, execute: run, beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {}, release: () => {} };
  return { state, pool: { ...conn, getConnection: async () => conn } };
}

function service(extra = {}) {
  return createTechnicianPasswordHelp({
    getPool: async () => db.pool,
    limiter: createMemoryThrottleStore({ now: () => NOW }),
    revokeSessions: async (role, id) => { revoked.push([role, id]); },
    notifyAdmins: (event, data) => events.push([event, data]),
    hash: (value) => bcrypt.hash(value, 4),
    now: () => NOW,
    ...extra,
  });
}

beforeEach(() => {
  db = fakeDb();
  db.state.technicians.push(technician(), technician({ id: PENDING, name: "New Shop", phone: "9000011111", status: "pending" }));
  db.state.deviceTokens.push({ user_id: RAVI, user_type: "technician" }, { user_id: RAVI, user_type: "user" });
  events = [];
  revoked = [];
});

test("the request table is modelled with a UUID key and no auto numbers", () => {
  assert.match(TABLES.technician_password_requests, /\bid CHAR\(36\) CHARACTER SET ascii COLLATE ascii_bin NOT NULL PRIMARY KEY/);
  assert.match(TABLES.technicians, /password_must_change TINYINT\(1\) NOT NULL DEFAULT 0/);
  assert.match(TABLES.technicians, /password_temp_expires_at DATETIME\(3\) NULL/);
});

test("a new password needs 8 letters or numbers, is not the current one and is not an easy guess", () => {
  assert.equal(newPasswordProblem("short1"), "short");
  assert.equal(newPasswordProblem("        "), "short");
  assert.equal(newPasswordProblem(undefined), "short");
  assert.equal(newPasswordProblem("x".repeat(73)), "long");
  assert.equal(newPasswordProblem("Kovai-2026", { current: "Kovai-2026" }), "same");
  for (const easy of ["12345678", "password", "aaaaaaaa", "87654321", "abcdefgh", "ResQNow123"]) assert.equal(newPasswordProblem(easy), "easy", easy);
  assert.equal(newPasswordProblem("Kovai-2026"), null);
  assert.equal(newPasswordProblem("murugan tow 7"), null);
});

test("a temporary password is eight digits, easy to read out", () => {
  let n = 0;
  assert.equal(temporaryPassword(() => (n++ % 10)), "01234567");
  for (let i = 0; i < 50; i += 1) assert.match(temporaryPassword(), /^\d{8}$/);
});

test("what a stored password allows: ordinary, temporary, or temporary and expired", () => {
  assert.equal(technicianPasswordState(technician(), NOW), null);
  assert.equal(technicianPasswordState(technician({ password_must_change: 1, password_temp_expires_at: new Date(NOW + 60e3) }), NOW), "must_change");
  assert.equal(technicianPasswordState(technician({ password_must_change: 1, password_temp_expires_at: new Date(NOW - 1) }), NOW), "temporary_expired");
  assert.equal(technicianPasswordState(technician({ password_must_change: 1, password_temp_expires_at: null }), NOW), "temporary_expired");
  // Before the columns exist, every password is ordinary.
  assert.equal(technicianPasswordState({ id: RAVI }, NOW), null);
});

test("asking: one waiting request per number, linked to the technician, and the office is told", async () => {
  const help = service();
  assert.deepEqual(await help.ask({ phone: "98431 22760", ip: "1.1.1.1" }), { ok: true });
  assert.deepEqual(await help.ask({ phone: "+91 98431-22760", ip: "1.1.1.1" }), { ok: true });
  assert.equal(db.state.requests.length, 1);
  assert.equal(db.state.requests[0].technician_id, RAVI);
  assert.equal(db.state.requests[0].phone, "9843122760");
  assert.equal(db.state.requests[0].asked_count, 2);
  assert.deepEqual(events.map(([event, data]) => [event, data.again]), [["admin:password_request", false], ["admin:password_request", true]]);
});

test("asking for a number no technician has gives the same answer; the office sees it as unknown", async () => {
  const help = service();
  assert.deepEqual(await help.ask({ phone: "9000099999", ip: "1.1.1.1" }), { ok: true });
  const { rows, counts } = await help.list({ status: "open" });
  assert.equal(counts.open, 1);
  assert.equal(rows[0].technician, null);
  assert.equal(rows[0].phone, "9000099999");
});

test("asking needs a real number, and is limited per phone and per address", async () => {
  const help = service();
  await assert.rejects(help.ask({ phone: "12345", ip: "1.1.1.1" }), (error) => error.statusCode === 400);
  for (let i = 0; i < 5; i += 1) await help.ask({ phone: "9843122760", ip: `2.2.2.${i}` });
  // The sixth ask for one number in a day is answered the same, and adds nothing.
  assert.deepEqual(await help.ask({ phone: "9843122760", ip: "2.2.2.9" }), { ok: true });
  assert.equal(db.state.requests[0].asked_count, 5);
  for (let i = 0; i < 10; i += 1) await help.ask({ phone: `90000${String(i).padStart(5, "0")}`, ip: "3.3.3.3" });
  await assert.rejects(help.ask({ phone: "9000012345", ip: "3.3.3.3" }), (error) => error.statusCode === 429);
});

test("the office list shows who asked, with what to check on the call", async () => {
  const help = service();
  await help.ask({ phone: "9843122760", ip: "1.1.1.1" });
  const { rows } = await help.list({ status: "open" });
  assert.deepEqual(rows[0].technician, {
    id: RAVI, shopName: "Ravi Towing", ownerName: "Ravi Kumar", phone: "+91 98431 22760", alternatePhone: null,
    area: "Gandhipuram, Coimbatore", services: ["towing", "flat-tire"], experience: 6, status: "approved",
    joinedAt: "2025-03-01T00:00:00.000Z", lastLoginAt: null,
  });
});

test("no answer on the call is counted, and a closed request cannot be called again", async () => {
  const help = service();
  await help.ask({ phone: "9843122760", ip: "1.1.1.1" });
  const id = db.state.requests[0].id;
  await help.noAnswer({ id });
  await help.noAnswer({ id });
  assert.equal(db.state.requests[0].call_attempts, 2);
  await help.close({ id, reason: "not_them", by: "ops@resqnow.test", adminId: null });
  await assert.rejects(help.noAnswer({ id }), (error) => error.statusCode === 409);
  await assert.rejects(help.close({ id, reason: "nonsense" }), (error) => error.statusCode === 400);
});

test("a temporary password is given only after the call, and only for an approved technician", async () => {
  const help = service();
  await help.ask({ phone: "9843122760", ip: "1.1.1.1" });
  const id = db.state.requests[0].id;
  await assert.rejects(help.giveTemporaryPassword({ requestId: id, checked: false }), (error) => error.statusCode === 400);
  await assert.rejects(help.giveTemporaryPassword({ requestId: id, checked: "true" }), (error) => error.statusCode === 400);
  await help.ask({ phone: "9000099999", ip: "1.1.1.1" });
  await assert.rejects(help.giveTemporaryPassword({ requestId: db.state.requests[1].id, checked: true }), (error) => error.statusCode === 409);
  await assert.rejects(help.giveTemporaryPassword({ technicianId: PENDING, checked: true }), (error) => error.statusCode === 409);
  assert.equal(db.state.technicians[0].auth_version, 3);
});

test("giving a temporary password: the old one stops, other phones are logged out, the request is done", async () => {
  const help = service();
  await help.ask({ phone: "9843122760", ip: "1.1.1.1" });
  const id = db.state.requests[0].id;
  const given = await help.giveTemporaryPassword({ requestId: id, checked: true, by: "ops@resqnow.test", adminId: "admin-1" });
  assert.match(given.password, /^\d{8}$/);
  assert.equal(given.expiresAt, new Date(NOW + 24 * 3600e3).toISOString());
  const ravi = db.state.technicians[0];
  assert.ok(await bcrypt.compare(given.password, ravi.password_hash));
  assert.equal(await bcrypt.compare("old-password-9", ravi.password_hash), false);
  assert.equal(ravi.password_must_change, 1);
  assert.equal(ravi.auth_version, 4);
  assert.deepEqual(db.state.deviceTokens, [{ user_id: RAVI, user_type: "user" }]);
  assert.deepEqual(revoked, [["technician", RAVI]]);
  assert.equal(db.state.requests[0].status, "done");
  assert.equal(db.state.requests[0].outcome, "temporary_password");
  assert.equal(db.state.requests[0].handled_by, "ops@resqnow.test");
  // The record says who gave it, never the password itself.
  assert.equal(db.state.log.length, 1);
  assert.doesNotMatch(JSON.stringify(db.state.log), new RegExp(given.password));
  await assert.rejects(help.giveTemporaryPassword({ requestId: id, checked: true }), (error) => error.statusCode === 409);
});

test("from a technician's record, without a request, works the same", async () => {
  const given = await service().giveTemporaryPassword({ technicianId: RAVI, checked: true, by: "ops@resqnow.test" });
  assert.ok(await bcrypt.compare(given.password, db.state.technicians[0].password_hash));
});

test("logging in with their own password answers a waiting request", async () => {
  const help = service();
  await help.ask({ phone: "9843122760", ip: "1.1.1.1" });
  await help.closeOnLogin(RAVI);
  assert.equal(db.state.requests[0].status, "done");
  assert.equal(db.state.requests[0].outcome, "self");
});

test("choosing a new password after a temporary one", async () => {
  const help = service();
  const { password } = await help.giveTemporaryPassword({ technicianId: RAVI, checked: true });
  await assert.rejects(help.changePassword({ technicianId: RAVI, currentPassword: "00000000", newPassword: "Kovai-2026" }),
    (error) => error.statusCode === 400 && error.code === "wrong_current");
  await assert.rejects(help.changePassword({ technicianId: RAVI, currentPassword: password, newPassword: password }),
    (error) => error.code === "same");
  await assert.rejects(help.changePassword({ technicianId: RAVI, currentPassword: password, newPassword: "12345678" }),
    (error) => error.code === "easy");
  revoked = [];
  db.state.deviceTokens.push({ user_id: RAVI, user_type: "technician", token: "shared-phone" });
  // After a temporary password nothing is kept: the app registers again once the password is chosen.
  const changed = await help.changePassword({ technicianId: RAVI, currentPassword: password, newPassword: "Kovai-2026", keepPushToken: "shared-phone" });
  assert.deepEqual(changed, { id: RAVI, email: "ravi@example.test", authVersion: 5, wasTemporary: true });
  const ravi = db.state.technicians[0];
  assert.ok(await bcrypt.compare("Kovai-2026", ravi.password_hash));
  assert.equal(ravi.password_must_change, 0);
  assert.equal(ravi.password_temp_expires_at, null);
  assert.deepEqual(revoked, [["technician", RAVI]]);
  assert.equal(db.state.deviceTokens.some((row) => row.user_type === "technician"), false);
});

test("an expired temporary password cannot be used to choose a new one", async () => {
  const ravi = db.state.technicians[0];
  Object.assign(ravi, { password_hash: hashOf("12345678"), password_must_change: 1, password_temp_expires_at: new Date(NOW - 1000).toISOString() });
  await assert.rejects(service().changePassword({ technicianId: RAVI, currentPassword: "12345678", newPassword: "Kovai-2026" }),
    (error) => error.statusCode === 401 && error.code === "temporary_expired");
});

test("changing a password they know: current one first; this phone keeps its job alerts, others stop", async () => {
  db.state.deviceTokens = [{ user_id: RAVI, user_type: "technician", token: "this-phone" }, { user_id: RAVI, user_type: "technician", token: "old-phone" }];
  const changed = await service().changePassword({ technicianId: RAVI, currentPassword: "old-password-9", newPassword: "Kovai-2026", keepPushToken: "this-phone" });
  assert.equal(changed.wasTemporary, false);
  assert.equal(changed.authVersion, 4);
  assert.deepEqual(db.state.deviceTokens.map((row) => row.token), ["this-phone"]);
  await assert.rejects(service().changePassword({ technicianId: RAVI, currentPassword: "", newPassword: "Kovai-2026" }), (error) => error.code === "wrong_current");
});

// The login made with a temporary password.
function response() {
  return {
    statusCode: 200, body: null, headers: {},
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
    set(name, value) { if (typeof name === "string") this.headers[name] = value; return this; },
  };
}
const bearer = (token) => ({ authorization: `Bearer ${token}` });

test("a temporary login is short and marked, and can only choose the password", async () => {
  const token = signTechnicianToken(RAVI, "ravi@example.test", 4, { mustChangePassword: true });
  const claims = jwt.decode(token);
  assert.equal(claims.pwc, 1);
  assert.equal(claims.exp - claims.iat, 30 * 60);
  assert.equal(jwt.decode(signTechnicianToken(RAVI, "ravi@example.test", 4)).pwc, undefined);

  let passed = false;
  const blocked = response();
  await verifyTechnician({ headers: bearer(token) }, blocked, () => { passed = true; });
  assert.equal(passed, false);
  assert.equal(blocked.statusCode, 403);
  assert.equal(blocked.body.status, "password_change_required");

  // In the app the global guard checks the session version first; the role check then trusts it.
  const req = { method: "POST", path: "/technicians/me/password", headers: bearer(token) };
  await credentialSessions({ validateSession: async () => {} })(req, response(), () => {});
  await verifyTechnicianChoosingPassword(req, response(), () => { passed = true; });
  assert.equal(passed, true);
  assert.equal(req.technicianId, RAVI);
  assert.equal(req.technicianMustChangePassword, true);
});

test("every other route refuses a temporary login, sockets included", async () => {
  const token = signTechnicianToken(RAVI, "ravi@example.test", 4, { mustChangePassword: true });
  const guard = credentialSessions({ validateSession: async () => {} });
  const tryPath = async (method, path) => {
    const res = response();
    let passed = false;
    await guard({ method, path, headers: bearer(token) }, res, () => { passed = true; });
    return passed ? "passed" : res.statusCode;
  };
  assert.equal(await tryPath("GET", "/technicians/me"), 403);
  assert.equal(await tryPath("POST", "/notifications/register-device"), 403);
  assert.equal(await tryPath("POST", "/technicians/me/password"), "passed");
  assert.equal(await tryPath("POST", "/technicians/logout"), "passed");
  assert.throws(() => authenticateSocketToken(token));
  assert.equal(authenticateSocketToken(signTechnicianToken(RAVI, "ravi@example.test", 4)).role, "technician");
});

test("the office routes: errors say why, and the tick must really be ticked", async () => {
  const calls = [];
  const fake = {
    list: async (args) => { calls.push(["list", args]); return { rows: [], counts: { open: 0, done: 0 } }; },
    noAnswer: async () => { throw Object.assign(new Error("This request is already closed."), { statusCode: 409 }); },
    giveTemporaryPassword: async (args) => { calls.push(["give", args]); return { password: "12345678", expiresAt: "x", hours: 24 }; },
    close: async (args) => { calls.push(["close", args]); return { ok: true }; },
  };
  const router = createAdminPortalRouter({ guard: (req, _res, next) => next(), getPool: async () => ({}), passwordHelp: fake });
  const run = async (method, path, req = {}) => {
    const layer = router.stack.find((item) => item.route?.path === path && item.route.methods[method]);
    assert.ok(layer, `${method} ${path}`);
    const res = response();
    await layer.route.stack.at(-1).handle({ query: {}, body: {}, params: {}, get: () => "", adminEmail: "ops@resqnow.test", ...req }, res);
    return res;
  };
  const id = "33333333-3333-4333-8333-333333333333";
  assert.equal((await run("get", "/password-requests", { query: { status: "done" } })).statusCode, 200);
  assert.deepEqual(calls.at(-1), ["list", { status: "done" }]);
  const closed = await run("post", "/password-requests/:id/no-answer", { params: { id } });
  assert.deepEqual([closed.statusCode, closed.body], [409, { error: "This request is already closed." }]);
  const given = await run("post", "/password-requests/:id/temporary-password", { params: { id }, body: { checked: "yes" } });
  assert.equal(given.headers["Cache-Control"], "no-store");
  assert.equal(calls.at(-1)[1].checked, false);
  assert.equal(calls.at(-1)[1].requestId, id);
  assert.equal(calls.at(-1)[1].by, "ops@resqnow.test");
  await run("post", "/technicians/:id/temporary-password", { params: { id }, body: { checked: true } });
  assert.deepEqual([calls.at(-1)[1].technicianId, calls.at(-1)[1].checked], [id, true]);
  assert.equal((await run("post", "/password-requests/:id/close", { params: { id: "not-an-id" }, body: { reason: "other" } })).statusCode, 404);
});

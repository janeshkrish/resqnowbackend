import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import express from "express";

import { TABLES } from "../models/schema/index.js";
import { createAdminPortalRouter } from "../routes/adminPortal.js";
import { createTechnicianJoinRouter } from "../routes/technicianJoin.js";
import { createJoinNotifier } from "../services/joinRequestsDefault.js";
import { createMemoryThrottleStore } from "../services/loginThrottle.js";
import { createTechnicianJoinRequests, waitingJoinRequests } from "../services/technicianJoinRequests.js";

// The short sign-up page: four details, no login. The office sees them in Applications, calls, then selects or rejects.
const NOW = Date.parse("2026-12-21T07:00:00.000Z");
const SENTHIL = { name: "Senthil  Kumar", phone: "+91 98765 43210", services: ["towing", "battery", "cooking"], area: "Gandhipuram, Coimbatore 641012", lat: 11.018, lng: 76.972, language: "ta" };

let state, alerts, clock;
function fakePool() {
  const run = async (sql, params = []) => {
    const s = sql.replace(/\s+/g, " ").trim();
    if (/^SELECT id, status FROM technician_join_requests WHERE phone = \?/.test(s)) return [state.requests.filter((row) => row.phone === params[0]).map((row) => ({ ...row }))];
    if (/^SELECT \* FROM technician_join_requests WHERE id = \?/.test(s)) return [state.requests.filter((row) => row.id === params[0]).map((row) => ({ ...row }))];
    if (/^SELECT \* FROM technician_join_requests WHERE status <> 'applied'/.test(s)) return [state.requests.filter((row) => row.status !== "applied")];
    if (/^SELECT id, name, asked_at FROM technician_join_requests WHERE status = 'waiting'/.test(s)) return [state.requests.filter((row) => row.status === "waiting").sort((a, b) => a.asked_at - b.asked_at)];
    if (/^SELECT id FROM technician_prospects WHERE phone_key = \? AND stage = 'dnc'/.test(s)) return [state.stopped.includes(params[0]) ? [{ id: "p" }] : []];
    if (/^SELECT id, name, phone, status FROM technicians/.test(s)) return [state.technicians.filter((row) => !params.length || row.phone.replace(/\D/g, "").endsWith(params[0]))];
    if (/^INSERT INTO technician_join_requests/.test(s)) {
      if (state.raceOnce) { state.raceOnce = false; state.requests.push({ id: "other-tap", phone: params[7], status: "waiting", asked_count: 1, asked_at: params[6], name: params[0], services: params[1] }); throw Object.assign(new Error("dup"), { code: "ER_DUP_ENTRY" }); }
      const [name, services, area, latitude, longitude, language, asked_at, phone] = params;
      state.requests.push({ id: `00000000-0000-4000-8000-00000000000${state.requests.length + 1}`, name, services, area, latitude, longitude, language, asked_at, phone, status: "waiting", asked_count: 1, note: null, decided_at: null, decided_by: null });
      return [{ affectedRows: 1 }];
    }
    if (/^UPDATE technician_join_requests SET name = \?/.test(s)) {
      const row = state.requests.find((item) => item.id === params[7]);
      Object.assign(row, { name: params[0], services: params[1], area: params[2], latitude: params[3], longitude: params[4], language: params[5], asked_at: params[6], asked_count: row.asked_count + 1, status: "waiting", decided_at: null, decided_by: null });
      return [{ affectedRows: 1 }];
    }
    if (/^UPDATE technician_join_requests SET status = \?, note = \?/.test(s)) {
      Object.assign(state.requests.find((item) => item.id === params[4]), { status: params[0], note: params[1], decided_at: params[2], decided_by: params[3] });
      return [{ affectedRows: 1 }];
    }
    if (/^UPDATE technician_join_requests SET status = 'applied'/.test(s)) {
      state.requests.filter((row) => row.phone === params[1]).forEach((row) => Object.assign(row, { status: "applied", decided_at: params[0] }));
      return [{ affectedRows: 1 }];
    }
    if (/^DELETE FROM technician_join_requests WHERE status IN \('rejected', 'applied'\) AND decided_at < \?/.test(s)) {
      state.requests = state.requests.filter((row) => !(["rejected", "applied"].includes(row.status) && row.decided_at < params[0]));
      return [{ affectedRows: 0 }];
    }
    throw new Error(`Unexpected SQL: ${s.slice(0, 120)}`);
  };
  return { query: run, execute: run };
}
const make = (extra = {}) => createTechnicianJoinRequests({ getPool: async () => fakePool(), limiter: createMemoryThrottleStore(), notify: async (asked) => { alerts.push(asked); }, now: () => clock, ...extra });

beforeEach(() => { state = { requests: [], technicians: [], stopped: [] }; alerts = []; clock = NOW; });

const serve = async (mount, body) => {
  const app = express(); app.use(express.json()); mount(app);
  const server = app.listen(0);
  try { await body(async (method, path, data) => { const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { method, headers: { "content-type": "application/json" }, body: data ? JSON.stringify(data) : undefined }); return { status: res.status, body: await res.json() }; }); } finally { server.close(); }
};

test("the table has a UUID key and one row for a number", () => {
  assert.match(TABLES.technician_join_requests, /id CHAR\(36\) CHARACTER SET ascii COLLATE ascii_bin NOT NULL PRIMARY KEY/);
  assert.match(TABLES.technician_join_requests, /UNIQUE KEY \w+ \(phone\)/);
  assert.doesNotMatch(TABLES.technician_join_requests, /AUTO_INCREMENT/i);
});

test("four details are saved, cleaned, and the office is told once", async () => {
  await make().ask(SENTHIL, { ip: "1.1.1.1" });
  const [row] = (await make().list()).rows;
  assert.deepEqual({ ...row, id: null }, { id: null, name: "Senthil Kumar", phone: "9876543210", services: ["towing", "battery"], area: "Gandhipuram, Coimbatore 641012", lat: 11.018, lng: 76.972, language: "ta", status: "waiting", note: null, askedCount: 1, askedAt: "2026-12-21T07:00:00.000Z", decidedAt: null, decidedBy: null, technician: null });
  assert.equal(alerts.length, 1);
  assert.deepEqual(await waitingJoinRequests(fakePool()), { count: 1, oldest: { id: row.id, name: "Senthil Kumar", since: "2026-12-21T07:00:00.000Z" } });
});

test("each missing detail is refused with what to do", async () => {
  const cases = [[{ name: " " }, /name/], [{ phone: "12345" }, /10-digit/], [{ phone: "1234567890" }, /10-digit/], [{ services: [] }, /service/], [{ services: ["cooking"] }, /service/], [{ area: "", lat: null, lng: null }, /where you work/], [{ area: "", lat: 500, lng: 1 }, /where you work/]];
  for (const [change, message] of cases) await assert.rejects(make().ask({ ...SENTHIL, ...change }), (error) => error.statusCode === 400 && message.test(error.message));
  for (const nothing of [undefined, null, "x"]) await assert.rejects(make().ask(nothing), { statusCode: 400 });
  assert.equal(state.requests.length, 0);
});

test("asking again updates the same request; it alerts again only once the office had decided", async () => {
  const requests = make();
  await requests.ask(SENTHIL);
  await requests.ask({ ...SENTHIL, area: "Annur" });
  assert.equal(state.requests.length, 1);
  assert.equal(state.requests[0].area, "Annur");
  assert.equal(state.requests[0].asked_count, 2);
  assert.equal(alerts.length, 1);
  await requests.decide({ id: state.requests[0].id, decision: "reject", note: "Too far", by: "ops@example.test" });
  await requests.ask(SENTHIL);
  assert.equal(state.requests[0].status, "waiting");
  assert.equal(alerts.length, 2);
});

test("two taps at once make one request", async () => {
  state.raceOnce = true;
  await make().ask(SENTHIL);
  assert.equal(state.requests.length, 1);
});

test("a number that asked us never to call stays that way, and the page cannot tell", async () => {
  state.stopped = ["9876543210"];
  assert.deepEqual(await make().ask(SENTHIL), { ok: true });
  assert.equal(state.requests.length + alerts.length, 0);
});

test("asking is limited for one address and for one number", async () => {
  const requests = make();
  for (let n = 0; n < 20; n += 1) await requests.ask({ ...SENTHIL, phone: `98765432${String(n + 10)}` }, { ip: "9.9.9.9" });
  await assert.rejects(requests.ask({ ...SENTHIL, phone: "9000000000" }, { ip: "9.9.9.9" }), { statusCode: 429 });
  const again = make();
  state.requests = [];
  for (let n = 0; n < 8; n += 1) assert.deepEqual(await again.ask(SENTHIL, { ip: `2.2.2.${n}` }), { ok: true });
  assert.equal(state.requests[0].asked_count, 5);
});

test("a failed alert does not lose the request", async () => {
  const errors = [];
  assert.deepEqual(await make({ notify: async () => { throw new Error("mail down"); }, onError: (error) => errors.push(error.message) }).ask(SENTHIL), { ok: true });
  assert.equal(state.requests.length, 1);
  assert.deepEqual(errors, ["mail down"]);
});

test("select and reject are kept with who and why; neither makes a technician", async () => {
  const requests = make();
  await requests.ask(SENTHIL);
  const id = state.requests[0].id;
  const selected = await requests.decide({ id, decision: "select", note: " Spoke to him ", by: "ops@example.test" });
  assert.equal(selected.status, "selected");
  assert.equal(selected.note, "Spoke to him");
  assert.equal(selected.decidedBy, "ops@example.test");
  assert.equal((await requests.decide({ id, decision: "reject" })).status, "rejected");
  assert.equal(state.technicians.length, 0);
  await assert.rejects(requests.decide({ id, decision: "approve" }), { statusCode: 400 });
  await assert.rejects(requests.decide({ id: "nobody", decision: "select" }), { statusCode: 404 });
});

test("the full form takes over: the short request leaves the list and can no longer be decided", async () => {
  const requests = make();
  await requests.ask(SENTHIL);
  await requests.applied("098765 43210");
  assert.deepEqual((await requests.list()).rows, []);
  assert.equal((await waitingJoinRequests(fakePool())).count, 0);
  await assert.rejects(requests.decide({ id: state.requests[0].id, decision: "select" }), { statusCode: 404 });
  await make({ getPool: async () => { throw new Error("db down"); } }).applied("9876543210"); // never stops the sign-up
});

test("a number already on the technicians list says so; a rejected record never hides a live one", async () => {
  state.technicians = [{ id: "t1", name: "Old", phone: "+91 98765 43210", status: "rejected" }, { id: "t2", name: "Senthil Works", phone: "9876543210", status: "approved" }];
  await make().ask(SENTHIL);
  assert.deepEqual((await make().list()).rows[0].technician, { id: "t2", name: "Senthil Works", status: "approved" });
});

test("rejected requests are deleted after 180 days; waiting ones stay", async () => {
  const requests = make();
  await requests.ask(SENTHIL);
  await requests.ask({ ...SENTHIL, phone: "9000000001" });
  await requests.decide({ id: state.requests[0].id, decision: "reject" });
  clock += 181 * 86_400_000;
  await requests.ask({ ...SENTHIL, phone: "9000000002" });
  assert.deepEqual(state.requests.map((row) => row.phone), ["9000000001", "9000000002"]);
});

test("the alert is the one a full application raises: bell, live update and email, with no markup in the email", async () => {
  const saved = [], sent = [], mails = [];
  const notify = createJoinNotifier({ getPool: async () => ({ execute: async (sql, params) => { saved.push(params); } }), emit: (event, data) => sent.push([event, data.message]), sendEmail: async (type, data) => { mails.push([type, data]); }, adminEmail: () => "office@example.test" });
  await notify({ name: "<b>Senthil</b>", phone: "9876543210", area: "Annur" });
  assert.deepEqual(saved, [["NEW_TECHNICIAN_APPLICATION", "New Technician Application", "<b>Senthil</b> from Annur wants to join and asked for a call."]]);
  assert.equal(sent[0][0], "admin:notification");
  assert.equal(mails[0][0], "ADMIN_NEW_TECHNICIAN_APPLICATION");
  assert.doesNotMatch(mails[0][1].name, /[<>]/);
  assert.match(mails[0][1].applicantEmail, /9876543210/);
});

test("the page's address: 202 for every number, and errors that say why", async () => {
  await serve((app) => app.use("/join", createTechnicianJoinRouter({ requests: make(), minMs: 0 })), async (call) => {
    assert.deepEqual(await call("POST", "/join", SENTHIL), { status: 202, body: { ok: true } });
    state.stopped = ["9000000009"];
    assert.deepEqual(await call("POST", "/join", { ...SENTHIL, phone: "9000000009" }), { status: 202, body: { ok: true } });
    assert.equal((await call("POST", "/join", {})).status, 400);
  });
  await serve((app) => app.use("/join", createTechnicianJoinRouter({ requests: { ask: async () => { throw new Error("secret detail"); } }, minMs: 0 })), async (call) => {
    const failed = await call("POST", "/join", SENTHIL);
    assert.equal(failed.status, 503);
    assert.doesNotMatch(JSON.stringify(failed.body), /secret/);
  });
});

test("the office's addresses need an admin", async () => {
  const requests = make();
  await requests.ask(SENTHIL);
  const id = state.requests[0].id;
  const portal = (guard) => (app) => app.use("/portal", createAdminPortalRouter({ getPool: async () => fakePool(), guard, joinRequests: requests, ensureSchema: async () => {} }));
  await serve(portal((_req, res) => res.status(401).json({ error: "no" })), async (call) => {
    assert.equal((await call("GET", "/portal/join-requests")).status, 401);
    assert.equal((await call("POST", `/portal/join-requests/${id}/decision`, { decision: "select" })).status, 401);
  });
  await serve(portal((req, _res, next) => { req.adminEmail = "ops@example.test"; next(); }), async (call) => {
    assert.equal((await call("GET", "/portal/join-requests")).body.rows.length, 1);
    const done = await call("POST", `/portal/join-requests/${id}/decision`, { decision: "select", note: "ok" });
    assert.equal(done.body.status, "selected");
    assert.equal(done.body.decidedBy, "ops@example.test");
    assert.equal((await call("POST", `/portal/join-requests/${id}/decision`, {})).status, 400);
    assert.equal((await call("POST", "/portal/join-requests/not-an-id/decision", { decision: "select" })).status, 404);
  });
});

test("on a real MySQL: ask, ask again, decide, apply", { skip: process.env.APP_ANALYTICS_TEST_DB !== "1" }, async () => {
  const { createDisposableDatabase } = await import("./helpers/appAnalyticsDatabase.mjs");
  const { withUuidPersistence } = await import("../models/persistence.js");
  const database = await createDisposableDatabase();
  try {
    // The disposable database starts with a bare technicians table.
    await database.pool.query("ALTER TABLE technicians ADD COLUMN name VARCHAR(255), ADD COLUMN phone VARCHAR(20), ADD COLUMN status VARCHAR(20)");
    await database.pool.query("INSERT INTO technicians (id, name, phone, status) VALUES (UUID(), 'Senthil Works', '+91 98765 43210', 'approved')");
    const pool = withUuidPersistence(database.pool);
    await pool.execute(TABLES.technician_join_requests);
    await pool.execute(TABLES.technician_join_requests);
    const requests = createTechnicianJoinRequests({ getPool: async () => pool });
    await requests.ask(SENTHIL);
    await requests.ask({ ...SENTHIL, area: "Annur" });
    const [row] = (await requests.list()).rows;
    assert.deepEqual([row.area, row.askedCount, row.status, row.services], ["Annur", 2, "waiting", ["towing", "battery"]]);
    assert.equal(row.technician.name, "Senthil Works");
    assert.equal(row.askedAt.slice(0, 13), new Date().toISOString().slice(0, 13));
    assert.equal((await waitingJoinRequests(pool)).count, 1);
    assert.equal((await requests.decide({ id: row.id, decision: "select", by: "ops@example.test" })).status, "selected");
    await requests.applied("9876543210");
    assert.equal((await requests.list()).rows.length, 0);
  } finally { await database.close(); }
});

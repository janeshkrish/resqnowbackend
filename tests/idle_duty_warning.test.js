import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { expireIdleSessions, warnIdleTechnicians } from "../services/technicianActivityService.js";
import { notificationService } from "../services/notificationService.js";
import { socketService } from "../services/socket.js";

// T-50: after 45 quiet minutes the server switched technicians off duty without a word. They kept waiting for jobs.

const KUMAR = "22222222-2222-4222-8222-222222222222";
const PRIYA = "33333333-3333-4333-8333-333333333333";

function fakePool({ quiet = [], warned = [], sessions = [], onDuty = [], off = [] } = {}) {
  const alerts = [];
  const asked = [];
  const run = async (sql, params = []) => {
    if (/AS silent_minutes/.test(sql)) { asked.push(params); return [quiet]; }
    if (/FROM technician_activity_alerts/.test(sql)) return [warned.includes(params[0]) ? [{ id: "x" }] : []];
    if (/INSERT INTO technician_activity_alerts/.test(sql)) { alerts.push([params[0], params[1], params[2]]); return [{ affectedRows: 1 }]; }
    if (/SELECT id, technician_id\s+FROM technician_login_sessions/.test(sql)) return [sessions];
    if (/is_active = TRUE/.test(sql)) return [onDuty.map((id) => ({ id }))];
    if (/is_active = FALSE$/.test(sql.trim())) return [off.filter((id) => params.includes(id)).map((id) => ({ id }))];
    if (/^\s*UPDATE/.test(sql)) return [{ affectedRows: 1 }];
    throw new Error(`Unexpected SQL: ${sql.slice(0, 100)}`);
  };
  return { alerts, asked, query: run, execute: run };
}

async function listen(work) {
  const sent = [];
  const spy = mock.method(socketService, "notifyTechnician", (id, event, data) => sent.push([id, event, data]));
  try { await work(); } finally { spy.mock.restore(); }
  return sent;
}

test("a quiet technician hears about it 15 minutes before being switched off", async () => {
  const pool = fakePool({ quiet: [{ technician_id: KUMAR, silent_minutes: 32 }] });
  const sent = await listen(async () => assert.equal(await warnIdleTechnicians(pool), 1));
  assert.deepEqual(pool.asked, [[30, 45]]);
  assert.deepEqual(sent.map(([id, event]) => [id, event]), [[KUMAR, "technician:duty_warning"]]);
  assert.match(sent[0][2].message, /quiet for 32 minutes\. Open ResQNow in the next 13 minutes/);
  assert.deepEqual(pool.alerts.map(([id, type]) => [id, type]), [[KUMAR, "duty_warning"]]);
});

test("one alert for each quiet stretch", async () => {
  const pool = fakePool({ quiet: [{ technician_id: KUMAR, silent_minutes: 37 }, { technician_id: PRIYA, silent_minutes: 31 }], warned: [KUMAR] });
  const sent = await listen(async () => assert.equal(await warnIdleTechnicians(pool), 1));
  assert.deepEqual(sent.map(([id]) => id), [PRIYA]);
});

test("a technician who is switched off is told so; one who was off duty already is not", async () => {
  const pool = fakePool({ sessions: [{ id: "44444444-4444-4444-8444-444444444444", technician_id: KUMAR }, { id: "55555555-5555-4555-8555-555555555555", technician_id: PRIYA }],
    onDuty: [KUMAR], off: [KUMAR, PRIYA] });
  const sent = await listen(async () => assert.equal((await expireIdleSessions(pool)).expiredSessions, 2));
  assert.deepEqual(sent.map(([id, event]) => [id, event]), [[KUMAR, "technician:duty_ended"]]);
  assert.match(sent[0][2].message, /go on duty to get jobs again/);
});

test("someone still logged in on another phone stays on duty and is not told anything", async () => {
  const pool = fakePool({ sessions: [{ id: "44444444-4444-4444-8444-444444444444", technician_id: KUMAR }], onDuty: [KUMAR], off: [] });
  assert.deepEqual(await listen(() => expireIdleSessions(pool)), []);
});

test("both messages reach a phone in the pocket and open the technician's home", async () => {
  for (const event of ["technician:duty_warning", "technician:duty_ended"]) {
    const push = await notificationService.buildPayload(KUMAR, "technician", event, { title: "Still on duty?", message: "Open ResQNow." }, fakePool());
    assert.deepEqual([push.notification.title, push.notification.body, push.data.deepLinkPath, push.android.priority], ["Still on duty?", "Open ResQNow.", "/technician/dashboard", "high"]);
  }
});

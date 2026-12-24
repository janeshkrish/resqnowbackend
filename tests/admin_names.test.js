import assert from "node:assert/strict";
import { test } from "node:test";
import { adminDisplayName, adminNamer } from "../models/userIdentity.js";
import { buildTimeline } from "../services/adminMonitorService.js";
import { getCustomer, getHandledAlerts, listAudit } from "../services/adminPortalService.js";

// T-53: notes, the activity log and messages showed "bcfe1e2a-..." where the admin's name belongs.
const KAVYA = "bcfe1e2a-1111-4222-8333-444455556666";
const OFFICE = "0a1b2c3d-1111-4222-8333-444455556666";
const GONE = "ffffffff-1111-4222-8333-444455556666";
const NOW = Date.parse("2026-12-24T06:00:00.000Z");
const USERS = [
  { id: KAVYA, full_name: "Kavya R", email: "kavya@resqnow.test" },
  { id: OFFICE, full_name: "Admin", email: "office@resqnow.test" },
];

function fakePool(routes = []) {
  const reads = [];
  const query = async (sql, params = []) => {
    if (/FROM users WHERE id IN/.test(sql)) { reads.push(params); return [USERS.filter((user) => params.includes(user.id))]; }
    const hit = routes.find(([pattern]) => pattern.test(sql));
    if (!hit) throw new Error(`Unexpected SQL: ${sql.slice(0, 120)}`);
    return [hit[1]];
  };
  return { query, execute: query, reads };
}

test("an admin is called by name, or by the first part of the email while the name is still 'Admin'", () => {
  assert.equal(adminDisplayName(USERS[0]), "Kavya R");
  assert.equal(adminDisplayName(USERS[1]), "office");
  assert.equal(adminDisplayName({ full_name: "  ", email: null }), "Admin");
  assert.equal(adminDisplayName(), "Admin");
});

test("a whole list of ids costs one read, and nobody is shown as a code", async () => {
  const pool = fakePool();
  const nameOf = await adminNamer(pool, [KAVYA, OFFICE, KAVYA.toUpperCase(), GONE, "old@resqnow.test", null, undefined]);
  assert.equal(pool.reads.length, 1);
  assert.deepEqual([...pool.reads[0]].sort(), [KAVYA, OFFICE, GONE].sort(), "each id once");
  assert.deepEqual([KAVYA, KAVYA.toUpperCase(), OFFICE, GONE, "old@resqnow.test", null, ""].map(nameOf), ["Kavya R", "Kavya R", "office", "Admin", "old", null, null]);

  const nothing = fakePool();
  assert.equal((await adminNamer(nothing, []))(null), null);
  assert.equal(nothing.reads.length, 0, "no admins in the list: no read");
});

test("the activity log shows names, and can be searched by them", async () => {
  const log = [
    { id: 2, admin_id: KAVYA, action_type: "markHighPriority", target_type: "service_request", target_id: "7", metadata: "{}", created_at: new Date(NOW) },
    { id: 1, admin_id: OFFICE, action_type: "systemAnnouncement", target_type: "notification", target_id: "all", metadata: '{"title":"Rain"}', created_at: new Date(NOW) },
  ];
  const pool = fakePool([[/FROM admin_actions_log/, log]]);
  assert.deepEqual((await listAudit({ pool, now: NOW })).rows.map((row) => row.by), ["Kavya R", "office"]);
  assert.deepEqual((await listAudit({ pool, query: { search: "kavya" }, now: NOW })).rows.map((row) => row.id), [2]);
});

test("notes on a customer show who wrote them", async () => {
  const pool = fakePool([
    [/FROM users WHERE id = \?/, [{ id: "c1", full_name: "Asha", created_at: new Date(NOW) }]],
    [/FROM account_notes/, [{ id: 1, admin_id: KAVYA, note: "Prefers a call", created_at: new Date(NOW) }]],
    [/./, []],
  ]);
  assert.equal((await getCustomer({ pool, customerId: "c1" })).notes[0].by, "Kavya R");
});

test("handled alerts show who acted", async () => {
  const pool = fakePool([
    [/FROM job_monitoring_alerts/, [{ id: 1, service_request_id: "r1", reason_code: "start_delay", reason_text: "Not moving", first_detected_at: new Date(NOW - 60_000), resolved_at: new Date(NOW) }]],
    [/FROM admin_actions_log/, [{ admin_id: OFFICE, action_type: "remind_technician", target_id: "r1", created_at: new Date(NOW - 30_000) }]],
  ]);
  assert.deepEqual((await getHandledAlerts({ pool, now: NOW }))[0].actions.map((action) => action.by), ["office"]);
});

test("the story of a request names the admin, and nobody else", async () => {
  const nameOf = await adminNamer(fakePool(), [KAVYA, OFFICE]);
  const items = buildTimeline({
    request: {}, nameOf,
    timeline: [
      { event_type: "admin_note", title: "Note", description: "Called them", actor_type: "admin", actor_id: KAVYA, created_at: new Date(NOW) },
      { event_type: "set_off", title: "Set off", actor_type: "technician", actor_id: GONE, created_at: new Date(NOW - 1000) },
    ],
    actions: [{ admin_id: OFFICE, action_type: "remind_technician", metadata: "{}", created_at: new Date(NOW - 2000) }],
  });
  assert.deepEqual(items.map((item) => [item.kind, item.by]), [["admin_note", "Kavya R"], ["set_off", null], ["admin_action", "office"]]);
  assert.equal(items[0].actorId, KAVYA, "the id itself stays an id");
});

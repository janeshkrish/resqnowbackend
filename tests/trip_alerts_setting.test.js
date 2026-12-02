import assert from "node:assert/strict";
import { after, test } from "node:test";
import mysql from "mysql2/promise";

// Launch checklist #18: the customer's "Alerts on this phone" switch really stops trip
// pushes, is on unless they turned it off, and never touches technician job alerts.

process.env.DB_HOST = "simulated.invalid";
process.env.DB_MIGRATION_MODE = "off";
process.env.DB_USER = "simulated";
process.env.DB_PASSWORD = "simulated";
process.env.DB_NAME = "simulated";

const simulatedPool = { query: async () => [[{ ok: 1 }]], end: async () => {} };
simulatedPool.execute = simulatedPool.query;
const restore = (() => { const original = mysql.createPool; mysql.createPool = () => simulatedPool; return () => { mysql.createPool = original; }; })();

const { notificationService } = await import("../services/notificationService.js");
const { tripAlertsOn } = await import("../utils/notificationSettings.js");
const { normalizeUserSettings } = await import("../routes/users.js");
const db = await import("../db.js");
after(async () => { await db.closePool(); restore(); });

const TRIP = { service_type: "battery", technician_name: "Arun", technician_phone: "" };

// A database where the customer's settings column holds `settings`.
const customerDb = (settings) => ({
  queries: [],
  async query(sql, params) {
    this.queries.push({ sql, params });
    if (/FROM users/.test(sql)) return [[{ settings }]];
    return [[TRIP]];
  },
});

const tripPush = (db) => notificationService.buildPayload(7, "user", "job:status_update", { requestId: "5318", status: "arrived" }, db);

test("switched off: no trip push and no payment push", async () => {
  const off = JSON.stringify({ notifications: { trip_alerts: false } });
  assert.equal(await tripPush(customerDb(off)), null);
  assert.equal(await notificationService.buildPayload(7, "user", "payment_completed", { requestId: "5318" }, customerDb(off)), null);
  assert.equal(await notificationService.buildPayload(7, "user", "job:status_update",
    { requestId: "5318", status: "pending", dispatchOutcome: "no_technician" }, customerDb(off)), null);
});

test("on, never set, or saved as the old push_alerts:false default: the push is sent", async () => {
  for (const settings of [
    JSON.stringify({ notifications: { trip_alerts: true } }),
    null,
    "",
    "not json",
    JSON.stringify({ notifications: { service_updates_email: true, marketing_email: true, push_alerts: false } }),
    { notifications: { push_alerts: false } }, // the driver can return the JSON column parsed
  ]) {
    const payload = await tripPush(customerDb(settings));
    assert.equal(payload?.data?.type, "TRIP_UPDATE", JSON.stringify(settings));
  }
});

test("the setting is looked up for the customer the push is for", async () => {
  const db = customerDb(null);
  await tripPush(db);
  const lookup = db.queries.find((q) => /FROM users/.test(q.sql));
  assert.deepEqual(lookup.params, [7]);
});

test("a failed settings lookup still sends the push", async () => {
  const flaky = {
    async query(sql) {
      if (/FROM users/.test(sql)) throw new Error("connection reset");
      return [[TRIP]];
    },
  };
  assert.equal((await tripPush(flaky))?.data?.type, "TRIP_UPDATE");
});

test("technician job alerts never read the customer switch", async () => {
  const db = customerDb(JSON.stringify({ notifications: { trip_alerts: false } }));
  const payload = await notificationService.buildPayload(7, "technician", "job_offer", { jobId: "5318", serviceType: "battery" }, db);
  assert.ok(payload, "the job alert is built");
  assert.equal(db.queries.some((q) => /FROM users/.test(q.sql)), false);
});

test("saving settings: on by default, the new switch is stored, and an old app's flip still works", () => {
  assert.equal(normalizeUserSettings(null).notifications.trip_alerts, true);
  // Rows saved before this change carry push_alerts:false nobody chose.
  assert.equal(normalizeUserSettings({ notifications: { push_alerts: false } }).notifications.trip_alerts, true);

  const off = normalizeUserSettings(null, { notifications: { trip_alerts: false } });
  assert.equal(off.notifications.trip_alerts, false);
  assert.equal(tripAlertsOn(JSON.stringify(off)), false);
  assert.equal(normalizeUserSettings(off, { appearance: { theme: "dark" } }).notifications.trip_alerts, false, "other changes keep it off");
  assert.equal(normalizeUserSettings(off, { notifications: { trip_alerts: true } }).notifications.trip_alerts, true);

  // An older app version only knows push_alerts: its flip moves the real switch.
  assert.equal(normalizeUserSettings(null, { notifications: { push_alerts: false } }).notifications.trip_alerts, false);
  assert.equal(normalizeUserSettings(off, { notifications: { push_alerts: true } }).notifications.trip_alerts, true);
  // ...and it reads the real switch back through push_alerts.
  assert.equal(off.notifications.push_alerts, false);
  assert.equal(normalizeUserSettings(null).notifications.push_alerts, true);
});

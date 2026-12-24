import assert from "node:assert/strict";
import { after, beforeEach, mock, test } from "node:test";
import mysql from "mysql2/promise";

// T-01: an SOS nobody took left no trace for the admin. The watcher only looked at jobs that
// already had a technician. No real database is used.
Object.assign(process.env, { DB_HOST: "simulated.invalid", DB_MIGRATION_MODE: "off", DB_USER: "simulated", DB_PASSWORD: "simulated", DB_NAME: "simulated" });

const SOS = "11111111-1111-4111-8111-111111111111";
const TYRE = "22222222-2222-4222-8222-222222222222";
const ALERT = "33333333-3333-4333-8333-333333333333";
let state;
const run = async (sql, params = []) => {
  if (sql === "SELECT 1") return [[{ result: 1 }]];
  if (/^UPDATE job_monitoring_alerts a/.test(sql)) return [{ affectedRows: 0 }]; // finished jobs
  if (/sr\.technician_id IS NOT NULL/.test(sql)) return [state.active];
  if (/sr\.technician_id IS NULL/.test(sql)) return [state.waiting];
  if (/FROM technician_location_history/.test(sql)) return [[]];
  if (/reason_code,\s+risk_level\s+FROM job_monitoring_alerts/.test(sql)) return [state.alerts.filter((row) => params.includes(row.service_request_id))];
  if (/INSERT INTO job_monitoring_alerts/.test(sql)) { state.saved.push(params); return [{ insertId: ALERT, affectedRows: 1 }]; }
  if (/UPDATE job_monitoring_alerts\s+SET is_active = 0/.test(sql)) { state.resolved.push(...params); return [{ affectedRows: params.length }]; }
  if (/UPDATE job_monitoring_alerts\s+SET risk_level/.test(sql)) { state.refreshed.push(params.at(-1)); return [{ affectedRows: 1 }]; }
  if (/FROM job_monitoring_alerts a\s+JOIN service_requests/.test(sql)) return [state.list];
  throw new Error(`Unexpected SQL: ${sql}`);
};
const driver = mock.method(mysql, "createPool", () => ({ query: run, execute: run, end: async () => {}, getConnection: async () => ({ query: run, execute: run, release() {} }) }));
const db = await import("../db.js");
const { evaluateWaitingRequest, getActiveMonitoringAlerts, getMonitoringRules, runOperationsCommandCenterCycle } = await import("../services/operationsCommandCenterService.js");
const { ALERT_REASONS } = await import("../services/adminMonitorService.js");
const { socketService } = await import("../services/socket.js");
const live = mock.method(socketService, "notifyAdmins", () => {});

const waiting = (extra = {}) => ({ request_id: SOS, user_id: 3, technician_id: null, service_type: "car-emergency", status: "pending", is_recent: 1,
  waiting_minutes: 1, dispatch_exhausted_at: null, customer_lat: "11.01", customer_lng: "76.95", ...extra });
beforeEach(() => { state = { active: [], waiting: [], alerts: [], saved: [], resolved: [], refreshed: [], list: [] }; live.mock.resetCalls(); });
after(async () => { await db.closePool(); driver.mock.restore(); live.mock.restore(); });

test("an SOS without a technician is a red alert, even when no other job is running", async () => {
  state.waiting = [waiting()];
  const result = await runOperationsCommandCenterCycle();
  assert.equal(result.alertsDetected, 1);
  const [, requestId, technicianId, code, text, risk] = state.saved[0]; // the first is the new row's ID
  assert.deepEqual([requestId, technicianId, code, risk], [SOS, null, "sos_waiting", "red"]);
  assert.match(text, /Call the customer now/);
  const sent = live.mock.calls.find((entry) => entry.arguments[0] === "admin:command_center_alert").arguments[1];
  assert.match(sent.message, /^SOS without a technician/);
});

test("a search that gave up is an alert; one still running is not; one from yesterday is not", async () => {
  assert.equal(evaluateWaitingRequest(waiting({ service_type: "car-flat-tire", dispatch_exhausted_at: new Date() }))[0].reasonCode, "no_technician");
  assert.deepEqual(evaluateWaitingRequest(waiting({ service_type: "car-flat-tire" })), []);
  assert.deepEqual(evaluateWaitingRequest(waiting({ is_recent: 0 })), []);
});

test("a second look refreshes the alert; it ends when the search starts again or a technician is found", async () => {
  state.alerts = [{ id: ALERT, service_request_id: SOS, reason_code: "sos_waiting", risk_level: "red" }];
  state.waiting = [waiting()];
  await runOperationsCommandCenterCycle();
  assert.deepEqual([state.saved.length, state.refreshed, state.resolved], [0, [ALERT], []]);

  state.alerts = [{ id: ALERT, service_request_id: TYRE, reason_code: "no_technician", risk_level: "red" }];
  state.waiting = [waiting({ request_id: TYRE, service_type: "car-flat-tire" })];
  await runOperationsCommandCenterCycle();
  assert.deepEqual(state.resolved, [ALERT]);

  state.resolved = [];
  state.waiting = [];
  state.alerts = [{ id: ALERT, service_request_id: SOS, reason_code: "sos_waiting", risk_level: "red" }];
  state.active = [{ request_id: SOS, technician_id: "44444444-4444-4444-8444-444444444444", status: "accepted", accepted_time: new Date(), service_type: "car-emergency" }];
  await runOperationsCommandCenterCycle();
  assert.deepEqual(state.resolved, [ALERT]);
});

test("the Alerts page says there is no technician yet, and explains both new alerts", async () => {
  state.list = [{ id: ALERT, service_request_id: SOS, technician_id: null, reason_code: "sos_waiting", reason_text: "SOS", risk_level: "red", service_type: "car-emergency" }];
  const [item] = await getActiveMonitoringAlerts();
  assert.deepEqual([item.technician.id, item.technician.name, item.riskLevel], [null, "No technician yet", "red"]);
  const rules = getMonitoringRules().rules.map((rule) => rule.code);
  for (const code of ["sos_waiting", "no_technician"]) { assert.ok(rules.includes(code)); assert.ok(ALERT_REASONS[code]); }
});

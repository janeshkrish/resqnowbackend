import assert from "node:assert/strict";
import test from "node:test";

import {
  getCustomer,
  getNavCounts,
  getPriceMedians,
  getReports,
  getToday,
  istDayStart,
  listAudit,
  listCustomers,
  listRequests,
  listTechnicians,
  search,
} from "../services/adminPortalService.js";
import { createAdminPortalRouter } from "../routes/adminPortal.js";
import { jobDispatchService } from "../services/jobDispatchService.js";

// 14 Oct 2026, 4:46 PM in India.
const NOW = Date.parse("2026-10-14T11:16:00.000Z");
const DAY_START = istDayStart(NOW);
const at = (ms) => new Date(ms);
const today = (hour, minute = 0) => at(DAY_START + (hour * 60 + minute) * 60_000);

function fakePool(routes) {
  const seen = [];
  const answer = async (sql, params = []) => {
    seen.push({ sql, params });
    for (const [pattern, reply] of routes) {
      if (pattern.test(sql)) return [typeof reply === "function" ? reply(params, sql) : reply, []];
    }
    throw new Error(`Unexpected SQL: ${sql.slice(0, 140)}`);
  };
  return { query: answer, execute: answer, seen };
}

test("the day starts at midnight in India", () => {
  assert.equal(new Date(DAY_START).toISOString(), "2026-10-13T18:30:00.000Z");
});

test("side bar counts come from live jobs, open alerts, applications, payout requests, complaints and password requests", async () => {
  const pool = fakePool([
    [/FROM service_requests/, [{ n: 8 }]],
    [/FROM job_monitoring_alerts/, [{ n: 2 }]],
    [/FROM technicians/, [{ n: 4 }]],
    [/FROM withdrawal_requests/, [{ n: 3 }]],
    [/FROM admin_complaints/, [{ n: 5 }]],
    [/FROM technician_prospects/, [{ n: 6 }]],
    [/FROM technician_password_requests WHERE status = 'open'/, [{ n: 7 }]],
    [/FROM technician_join_requests WHERE status = 'waiting'/, [{ id: "join-1", name: "Senthil", asked_at: "2026-10-14T09:00:00.000Z" }]],
  ]);
  assert.deepEqual(await getNavCounts({ pool }), { live: 8, alerts: 2, applications: 5, payouts: 3, complaints: 5, prospects: 6, passwordRequests: 7 });
});

test("a table the database does not have yet counts as nothing, other errors still fail", async () => {
  const missing = fakePool([[/./, () => { throw new Error("Table 'resq.admin_complaints' doesn't exist"); }]]);
  assert.deepEqual(await getNavCounts({ pool: missing }), { live: 0, alerts: 0, applications: 0, payouts: 0, complaints: 0, prospects: 0, passwordRequests: 0 });
  const broken = fakePool([[/./, () => { throw new Error("Unknown column 'x'"); }]]);
  await assert.rejects(() => getNavCounts({ pool: broken }), /Unknown column/);
});

test("Today buckets requests by Indian hour, compares with last week and splits the money", async () => {
  const weekAgo = DAY_START - 7 * 86_400_000;
  const pool = fakePool([
    [/FROM technician_join_requests WHERE status = 'waiting'/, [{ id: "join-1", name: "Senthil", asked_at: at(NOW - 60_000) }]],
    [/FROM service_requests WHERE created_at/, [
      { id: 1, status: "completed", service_type: "car-towing", created_at: today(9, 10), completed_at: today(10) },
      { id: 2, status: "on-the-way", service_type: "flat-tire", created_at: today(16, 30) },
      { id: 3, status: "cancelled", service_type: "battery", created_at: today(16, 40) },
      { id: 4, status: "completed", service_type: "fuel", created_at: at(weekAgo + 9 * 3_600_000), completed_at: at(weekAgo + 10 * 3_600_000) },
      { id: 5, status: "completed", service_type: "fuel", created_at: at(weekAgo + 20 * 3_600_000), completed_at: at(weekAgo + 21 * 3_600_000) },
    ]],
    [/FROM payments WHERE created_at/, [
      { payment_method: "razorpay", status: "completed", amount: 760, technician_amount: 646 },
      { payment_method: "cash", status: "completed", amount: 350, technician_amount: 298 },
      { payment_method: "razorpay", status: "pending", amount: 450, technician_amount: 383 },
    ]],
    [/FROM withdrawal_requests/, [{ amount: 6420, name: "Selvam R" }, { amount: 4180, name: "Vijay P" }]],
    [/FROM payments p\s+JOIN service_requests sr/, [{ technician_id: 6, amount: 1292, jobs: 2 }, { technician_id: 5, amount: 480, jobs: 1 }]],
    [/FROM technician_dues/, [{ technician_id: 6, amount: 70 }]],
    [/FROM technicians WHERE LOWER\(COALESCE\(status, ''\)\) = 'approved'/, [
      { id: 1, name: "Arun", is_active: 1, current_job_id: 5502, current_lat: 11, current_lng: 76.9 },
      { id: 2, name: "Murugan", is_active: 1, current_job_id: null, current_lat: 11.01, current_lng: 76.95 },
      { id: 3, name: "Bala", is_active: 0, current_job_id: null },
    ]],
    [/FROM job_monitoring_alerts/, [{ service_request_id: 5499, reason_code: "movement_stationary", reason_text: "Stationary", risk_level: "red", first_detected_at: today(16, 41), service_type: "flat-tire", customer_name: "Priya M", technician_name: "Ravi N" }]],
    [/status, 'pending'\)\) = 'pending' ORDER BY created_at/, [{ id: 9, name: "MK Tyre Works", created_at: at(NOW - 2 * 86_400_000) }]],
    [/FROM admin_complaints/, [{ id: 1, title: "Asked for extra cash", created_at: at(NOW - 3_600_000) }, { id: 2, title: "Rude", created_at: at(NOW - 26 * 3_600_000) }]],
  ]);
  const result = await getToday({ pool, now: NOW });
  assert.equal(result.requestsToday, 3);
  assert.equal(result.requestsByHour.today[16], 2);
  assert.equal(result.requestsByHour.today[9], 1);
  assert.equal(result.requestsByHour.lastWeek[9], 1);
  assert.equal(result.requestsByHour.currentHour, 16);
  assert.deepEqual(result.completed, { today: 1, sameTimeLastWeek: 1 });
  assert.equal(result.cancelledToday, 1);
  assert.equal(result.money.collected, 1110);
  assert.deepEqual(result.money.online, { amount: 760, count: 1 });
  assert.deepEqual(result.money.cash, { amount: 350, count: 1 });
  assert.equal(result.money.toResqnow, 166);
  assert.deepEqual(result.money.payoutsWaiting, { amount: 10600, count: 2 });
  assert.deepEqual(result.money.cashDues, { amount: 1772, technicians: 2 });
  assert.equal(result.technicians.onDuty, 2);
  assert.equal(result.technicians.onJob, 1);
  assert.deepEqual(result.technicians.freePositions, [{ id: 2, name: "Murugan", position: { lat: 11.01, lng: 76.95 } }]);
  assert.equal(result.needs.alerts[0].requestId, 5499);
  assert.equal(result.needs.applications.oldest.name, "MK Tyre Works");
  assert.equal(result.needs.applications.count, 2, "a full form and a short sign-up request both wait in Applications");
  assert.deepEqual(result.needs.payouts.names, ["Selvam R", "Vijay P"]);
  assert.equal(result.needs.complaints.olderThanDay, 1);
  assert.deepEqual(result.serviceMix.map((row) => row.service).sort(), ["battery", "flat-tire", "towing"]);
});

test("search looks for a request number, a phone number and a name, and keeps phones masked", async () => {
  const pool = fakePool([
    [/FROM users u WHERE/, [{ id: 41, full_name: "Asha Raman", phone: "+919876543210", requests: 3, subscription: "smart_care" }]],
    [/FROM service_requests sr/, (params) => (params[0] === 5502 ? [{ id: 5502, status: "on-the-way", service_type: "lockout", created_at: today(16, 35), customer_name: "Asha Raman", fare: 110 }] : [])],
    [/FROM technicians/, []],
    [/FROM payments p/, []],
    [/FROM payouts p/, [{ id: 3, technician_name: "Senthil P", amount: 5200, status: "paid", external_reference: "428713390021" }]],
  ]);
  const result = await search({ pool, q: "5502" });
  assert.equal(result.requests[0].id, 5502);
  assert.equal(result.requests[0].phase, "on_the_way");
  assert.equal(result.customers[0].phoneMasked, "+91 98••• ••210");
  assert.equal(result.payments[0].kind, "payout");
  assert.equal((await search({ pool, q: "a" })).requests.length, 0);
});

// Which bookings each filter and tab finds is checked on a real database in large_use_live.test.js.
test("All requests: tab counts, arrival against the promise, work time, margin and priority", async () => {
  const promised = new Date(today(10, 15)).toISOString();
  const pool = fakePool([
    [/SUM\(1 = 1\) AS n_all/, [{ n_all: "4", n_live: "1", n_completed: "2", n_cancelled: "1", n_payment_due: "0", n_refunded: "1" }]],
    [/FROM service_requests sr/, [
      { id: 5466, status: "completed", service_type: "winching", created_at: today(10, 5), user_id: 7, customer_name: "Ganesh P", technician_id: 1, technician_name: "Selvam R", technician_rating: 4.9,
        fare: 1100, payment_method: "cash", payment_state: "completed", paid_amount: 1100, technician_amount: 935, refunded_amount: 0 },
      { id: 5493, status: "cancelled", service_type: "flat-tire", created_at: today(15, 52), user_id: 8, customer_name: "Sanjay M", fare: null },
      { id: 5502, status: "on-the-way", service_type: "lockout", created_at: today(16, 35), user_id: 41, customer_name: "Asha", payment_method: null, payment_state: null },
      { id: 5442, status: "completed", service_type: "battery", created_at: today(9), user_id: 9, fare: 450, payment_method: "razorpay", payment_state: "completed", paid_amount: 450, technician_amount: 383, refunded_amount: 450 },
    ]],
    [/FROM admin_actions_log/, [{ id: 5466 }]],
    [/FROM request_timeline/, [
      { request_id: 5466, event_type: "accepted", metadata: JSON.stringify({ promisedAt: promised }), created_at: today(10, 5) },
      { request_id: 5466, event_type: "arrived", created_at: today(10, 22) },
      { request_id: 5466, event_type: "work_started", created_at: today(10, 24) },
      { request_id: 5466, event_type: "work_done", created_at: today(11, 8) },
    ]],
  ]);
  const result = await listRequests({ pool, query: { days: 7 }, now: NOW });
  assert.deepEqual(result.counts, { all: 4, live: 1, completed: 2, cancelled: 1, payment_due: 0, refunded: 1 });
  const winching = result.rows.find((row) => row.id === 5466);
  assert.equal(winching.lateMinutes, 7);
  assert.equal(winching.workMinutes, 44);
  assert.equal(winching.margin, 165);
  assert.equal(winching.priority, "high");
  assert.equal(winching.payment.method, "cash");
  assert.equal(winching.searchEndedAt, null);
  const given = fakePool([
    [/SUM\(1 = 1\) AS n_all/, [{ n_all: "1", n_live: "1" }]],
    [/FROM service_requests sr/, [{ id: 5510, status: "pending", technician_id: null, service_type: "battery", created_at: today(16), dispatch_exhausted_at: today(16, 4) }]],
    [/FROM (admin_actions_log|request_timeline)/, []],
  ]);
  const [unanswered] = (await listRequests({ pool: given, query: { days: 7 }, now: NOW })).rows;
  assert.deepEqual([unanswered.phase, unanswered.searchEndedAt], ["finding", new Date(today(16, 4)).toISOString()], "nobody took it: the page can say so (T-54)");
  await listRequests({ pool, query: { payment: "cash", tab: "constructor" }, now: NOW });
  assert.match(pool.seen.at(-2).sql, /'cash'/);
  const high = await listRequests({ pool, query: { priority: "high", tab: "completed", page: 3, limit: 10 }, now: NOW });
  assert.equal(high.total, 2);
  const page = pool.seen.findLast(({ sql }) => /LIMIT/.test(sql));
  assert.match(page.sql, /sr\.id IN \(\?\)[\s\S]*LIMIT 10 OFFSET 20/);
});

const DAY = 86_400_000;
function customersPool() {
  const square = JSON.stringify([[[76.5, 10.5], [77.5, 10.5], [77.5, 11.5], [76.5, 11.5], [76.5, 10.5]]]);
  const near = (lat, lng) => ({ location_lat: lat + 0.001, location_lng: lng + 0.001 });
  const SULUR = near(11.025, 77.125), ANNUR = near(11.233, 77.106), GANDHIPURAM = near(11.018, 76.972);
  const pool = fakePool([
    [/FROM users WHERE LOWER/, [
      { id: 41, full_name: "Asha Raman", created_at: at(NOW - 100 * DAY) },
      { id: 42, full_name: "Ramya S", phone: "+919700000231", created_at: today(9) },
      { id: 43, full_name: "Murugan P", created_at: at(NOW - 3 * DAY) },
      { id: 44, full_name: "Selvi R", created_at: at(NOW - 20 * DAY) },
      { id: 45, full_name: "Gokul T", created_at: at(NOW - 45 * DAY) },
      { id: 46, full_name: "Dinesh V", created_at: at(NOW - DAY - 3_600_000) },
      { id: 47, full_name: "Kavya N", created_at: at(NOW - 10 * DAY) },
    ]],
    [/FROM service_requests sr LEFT JOIN technicians/, [
      { id: 5502, user_id: 41, status: "on-the-way", technician_id: 8, created_at: at(NOW - 3_600_000), ...GANDHIPURAM },
      { id: 5506, user_id: 42, status: "pending", created_at: today(10), dispatch_exhausted_at: today(10, 5), no_technician_at: today(10, 5), ...SULUR },
      { id: 5491, user_id: 43, status: "cancelled", created_at: at(NOW - 2 * DAY), no_technician_at: at(NOW - 2 * DAY), ...SULUR },
      { id: 5471, user_id: 44, status: "completed", technician_id: 9, technician_name: "Arun K", created_at: at(NOW - 5 * DAY), no_technician_at: at(NOW - 5 * DAY), ...ANNUR },
      { id: 5470, user_id: 47, status: "accepted", technician_id: 9, technician_name: "Arun K", created_at: at(NOW - 6 * DAY), no_technician_at: at(NOW - 6 * DAY), ...ANNUR },
      { id: 5300, user_id: 45, status: "cancelled", created_at: at(NOW - 100 * DAY), no_technician_at: at(NOW - 100 * DAY), ...SULUR },
    ]],
    [/FROM payments p JOIN service_requests/, []],
    [/FROM user_vehicles/, []],
    [/FROM technicians WHERE/, [
      { id: 8, latitude: 11.0185, longitude: 76.9725 },
      { id: 9, district: "Coimbatore", locality: "Annur" },
    ]],
    [/FROM technician_bases/, []],
    [/FROM coverage_districts/, [{ osm_ref: 1, name: "Coimbatore", state: "Tamil Nadu", status: "ready", outline: square }]],
    [/FROM coverage_places/, [
      { osm_ref: 11, district_ref: 1, name: "Gandhipuram", kind: "suburb", latitude: 11.018, longitude: 76.972 },
      { osm_ref: 12, district_ref: 1, name: "Annur", kind: "town", latitude: 11.233, longitude: 77.106 },
      { osm_ref: 13, district_ref: 1, name: "Sulur", kind: "town", latitude: 11.025, longitude: 77.125 },
    ]],
    [/FROM request_timeline/, (params) => [{ request_id: 5471 }].filter((row) => params.includes(row.request_id))],
  ]);
  return pool;
}

test("Customers: the numbers at the top, each customer's area, the areas missing technicians and the requests nobody took", async () => {
  const pool = customersPool();
  const list = await listCustomers({ pool, query: {}, now: NOW });
  assert.deepEqual(list.numbers, { all: 7, today: 1, todayBefore: 1, week: 3, weekBefore: 1, month: 5, monthBefore: 1, asked: 6 });
  assert.equal(list.counts.missed, 4);
  assert.deepEqual(list.areas.map(({ name, customers, requests, missed, technicians, cover }) => [name, customers, requests, missed, technicians, cover]), [
    ["Sulur", 3, 2, 2, 0, "none"],
    ["Annur", 2, 2, 2, 1, "few"],
    ["Gandhipuram", 1, 1, 0, 1, "ok"],
  ]);
  assert.equal(list.unknownArea, 1);
  assert.equal(list.unknownAsked, 0, "Dinesh has not asked for help at all");
  const by = (id) => list.rows.find((row) => row.id === id);
  // Where they last asked for help, even when that was longer ago than 90 days.
  assert.deepEqual(by(45).area, { ref: "13", name: "Sulur", district: "Coimbatore", state: "Tamil Nadu" });
  assert.equal(by(46).area, null);
  assert.equal(by(42).lastRequestMissed, true);
  assert.equal(by(44).lastRequestMissed, false, "a technician took it in the end");

  const sulur = await listCustomers({ pool, query: { area: "13" }, now: NOW });
  assert.deepEqual(sulur.rows.map((row) => row.id).sort(), [42, 43, 45]);
  assert.equal(sulur.counts.all, 3);
  assert.equal(sulur.counts.missed, 2);
  assert.equal(sulur.numbers.all, 7, "the numbers at the top do not follow the filters");
  assert.deepEqual((await listCustomers({ pool, query: { area: "unknown" }, now: NOW })).rows.map((row) => row.id), [46]);

  const missed = await listCustomers({ pool, query: { tab: "missed" }, now: NOW });
  assert.equal(missed.tab, "missed");
  assert.deepEqual(missed.rows, []);
  assert.deepEqual(missed.missed.map((row) => [row.id, row.outcome, row.technician, row.area?.name]), [
    [5506, "waiting", null, "Sulur"], [5491, "cancelled", null, "Sulur"], [5471, "given", "Arun K", "Annur"], [5470, "found", "Arun K", "Annur"],
  ]);
  assert.deepEqual(missed.missed[0].customer, { id: 42, name: "Ramya S", phoneMasked: by(42).phoneMasked });

  const joinedToday = await listCustomers({ pool, query: { joined: "today" }, now: NOW });
  assert.deepEqual(joinedToday.rows.map((row) => row.id), [42]);
  assert.equal(joinedToday.counts.missed, 1);
  assert.deepEqual((await listCustomers({ pool, query: { joined: "asked", tab: "all" }, now: NOW })).total, 6);
  assert.equal((await listCustomers({ pool, query: { tab: "missed", search: "ramya" }, now: NOW })).total, 1);
  assert.equal((await listCustomers({ pool, query: { tab: "missed", search: "5471" }, now: NOW })).missed[0].id, 5471);
});

test("Customers by area: covered the way the coverage map says, by who can reach it, not only who is based there", async () => {
  const pool = customersPool();
  const tech = (id, lat, lng, radiusKm, over = {}) => ({ id, base: { lat, lng }, radiusKm, can: ["battery|car"], hidden: false, ...over });
  const technicians = [
    tech(8, 11.018, 76.972, 20), // Gandhipuram, reaches Sulur (about 17 km) but not Annur (about 25 km)
    tech(9, 11.233, 77.106, 5), // Annur, only Annur
    tech(10, 11.025, 77.125, 50, { hidden: true }), // hidden from customers: dispatch skips them
    tech(11, 11.025, 77.125, 50, { can: [] }), // gets no jobs
    tech(12, 11.025, 77.125, 50, { base: null }), // no shop known
  ];
  const map = (enough) => async () => ({ technicians, settings: { enough } });
  const rowsOf = (list) => list.areas.map(({ name, missed, technicians: based, reach, cover }) => [name, missed, based, reach, cover]);

  const one = await listCustomers({ pool, query: {}, now: NOW, coverageMap: map(1) });
  assert.deepEqual(rowsOf(one), [
    // Nobody is based in Sulur, yet Gandhipuram's technician reaches it: not "No technician", but two requests still found nobody.
    ["Sulur", 2, 0, 1, "few"],
    ["Annur", 2, 1, 1, "few"],
    ["Gandhipuram", 0, 1, 1, "ok"],
  ]);
  assert.equal(one.enough, 1);
  // With "enough" at 2 on the coverage map, one technician is too few here as well.
  const two = await listCustomers({ pool, query: {}, now: NOW, coverageMap: map(2) });
  assert.equal(two.areas.find((row) => row.name === "Gandhipuram").cover, "few");
  // Nobody reaches it at all: No technician.
  const far = await listCustomers({ pool, query: {}, now: NOW, coverageMap: async () => ({ technicians: [tech(8, 11.018, 76.972, 1)], settings: { enough: 1 } }) });
  assert.deepEqual(rowsOf(far).map(([name, , , reach, cover]) => [name, reach, cover]), [["Sulur", 0, "none"], ["Annur", 0, "none"], ["Gandhipuram", 1, "ok"]]);
  // The map failing does not break the page: areas fall back to who is based there.
  const failed = await listCustomers({ pool, query: {}, now: NOW, coverageMap: async () => { throw new Error("map down"); } });
  assert.deepEqual(rowsOf(failed).map(([name, , , reach, cover]) => [name, reach, cover]), [["Sulur", null, "none"], ["Annur", null, "few"], ["Gandhipuram", null, "ok"]]);
});

test("Technicians: right now, on-time, accepts, hours today, dues, hidden and who needs a look", async () => {
  const promised = new Date(today(9, 30)).toISOString();
  const pool = fakePool([
    [/FROM technicians t LEFT JOIN service_requests/, [
      { id: 1, name: "Selvam R", phone: "+919400000507", status: "approved", is_active: 1, current_job_id: 5501, job_status: "enroute_drop", specialties: '["towing","winching"]', vehicle_types: '{"car":true,"bike":true}', rating: 4.9, admin_hidden: 0 },
      { id: 2, name: "Ravi N", status: "approved", is_active: 1, current_job_id: 5499, job_status: "on-the-way", specialties: '["flat-tire"]', admin_hidden: 0 },
      { id: 3, name: "Bala S", status: "approved", is_active: 0, current_job_id: null, last_seen_at: at(NOW - 20 * 60_000), specialties: '["fuel"]', admin_hidden: 1 },
    ]],
    [/FROM service_requests WHERE technician_id IS NOT NULL/, [{ technician_id: 1, id: 10, status: "completed" }, { technician_id: 1, id: 11, status: "completed" }]],
    [/FROM dispatch_offers/, [
      ...Array.from({ length: 6 }, () => ({ technician_id: 2, status: "expired" })), { technician_id: 2, status: "accepted" },
      { technician_id: 1, status: "accepted" }, { technician_id: 1, status: "declined" },
    ]],
    [/FROM reviews/, [{ technician_id: 1, rating: 4.86, n: 164 }]],
    [/FROM technician_login_sessions/, [{ technician_id: 1, login_at: today(10, 2), logout_at: null }]],
    [/FROM payments p\s+JOIN service_requests sr/, [{ technician_id: 2, amount: 1240, jobs: 3 }]],
    [/FROM technician_dues/, []],
    [/FROM job_monitoring_alerts/, [{ technician_id: 2, reason_code: "movement_stationary", reason_text: "Stationary" }]],
    [/FROM technician_bases|FROM coverage_/, []],
    [/FROM account_notes/, []],
    [/FROM request_timeline/, [
      { request_id: 10, event_type: "accepted", metadata: JSON.stringify({ promisedAt: promised }) }, { request_id: 10, event_type: "arrived", created_at: today(9, 28) },
      { request_id: 11, event_type: "accepted", metadata: JSON.stringify({ promisedAt: promised }) }, { request_id: 11, event_type: "arrived", created_at: today(9, 40) },
    ]],
  ]);
  const result = await listTechnicians({ pool, query: {}, now: NOW });
  assert.deepEqual(result.counts, { all: 3, on_duty: 2, on_job: 2, offline: 1, hidden: 1, needs_look: 2 });
  assert.equal(result.rows.find((row) => row.id === 1).needsLook, true);
  const selvam = result.rows.find((row) => row.id === 1);
  assert.equal(selvam.now.state, "on_job");
  assert.equal(selvam.jobs30, 2);
  assert.equal(selvam.onTimeRate, 0.5);
  assert.equal(selvam.acceptRate, 0.5);
  assert.equal(selvam.rating, 4.86);
  assert.equal(selvam.onDutyTodayMinutes, 404);
  assert.deepEqual(selvam.vehicles.sort(), ["bike", "car"]);
  const ravi = result.rows.find((row) => row.id === 2);
  assert.equal(ravi.now.alert.code, "movement_stationary");
  assert.equal(ravi.needsLook, true);
  assert.equal(ravi.dues, 1240);
  const bala = result.rows.find((row) => row.id === 3);
  assert.equal(bala.hidden, true);
  assert.equal(bala.now.state, "offline");
  assert.deepEqual((await listTechnicians({ pool, query: { tab: "hidden" }, now: NOW })).rows.map((row) => row.id), [3]);
});

test("Customers: plan, live request, spend and tabs; one customer's totals and how they sign in", async () => {
  const pool = fakePool([
    [/FROM users WHERE LOWER/, [
      { id: 41, full_name: "Asha Raman", phone: "+919876543210", created_at: at(NOW - 100 * 86_400_000), subscription: "smart_care" },
      { id: 42, full_name: "Priya M", created_at: at(NOW - 3_600_000), subscription: "free" },
    ]],
    [/FROM service_requests sr LEFT JOIN technicians/, [
      { id: 5318, user_id: 41, status: "completed", created_at: at(NOW - 20 * 86_400_000), technician_id: 7 },
      { id: 5400, user_id: 41, status: "cancelled", created_at: at(NOW - 5 * 86_400_000) },
      { id: 5502, user_id: 41, status: "on-the-way", created_at: at(NOW - 3_600_000), technician_id: 7 },
    ]],
    [/FROM payments p JOIN service_requests/, [{ user_id: 41, spent: 1010 }]],
    [/FROM user_vehicles/, [{ user_id: 41, type: "truck" }, { user_id: 41, type: "car" }]],
    [/FROM technicians WHERE/, []],
    [/FROM technician_bases|FROM coverage_/, []],
  ]);
  const list = await listCustomers({ pool, query: {}, now: NOW });
  assert.deepEqual(list.counts, { all: 2, active: 1, members: 1, live: 1, missed: 0 });
  assert.equal(list.joinedThisMonth, 1);
  const asha = list.rows.find((row) => row.id === 41);
  assert.equal(asha.plan, "smart_care");
  assert.equal(asha.liveRequestId, 5502);
  assert.equal(asha.spent, 1010);
  assert.equal(asha.requests, 3);
  assert.equal(asha.cancelled, 1);
  assert.equal(asha.lastRequestAt, at(NOW - 3_600_000).toISOString());
  assert.equal(asha.area, null, "no places imported yet, so nobody has an area");
  assert.equal(list.unknownArea, 2);
  assert.equal(list.unknownAsked, 1, "Asha asked three times, never with a location");
  assert.equal(list.rows.find((row) => row.id === 42).plan, null);
  // A payment split in two used to count the request twice: spend is summed per payment, requests per request.
  assert.match(pool.seen.find(({ sql }) => /FROM payments p/.test(sql)).sql, /JOIN service_requests sr ON sr.id = p.service_request_id/);
  assert.ok(!pool.seen.some(({ sql }) => /LEFT JOIN payments/.test(sql)));

  const one = fakePool([
    [/FROM users WHERE id/, [{ id: 41, full_name: "Asha Raman", firebase_uid: "abc", created_at: at(NOW) }]],
    [/FROM service_requests sr/, [{ id: 5502, status: "on-the-way", service_type: "lockout", technician_name: "Arun" }, { id: 5318, status: "completed", fare: 450 }]],
    [/FROM payments/, [{ id: 1, service_request_id: 5318, status: "completed", amount: 450 }]],
    [/FROM user_vehicles/, []],
    [/FROM account_notes/, [{ id: 1, admin_id: "ops@resqnow.org", note: "Prefers a call", created_at: at(NOW) }]],
    [/FROM reviews/, [{ service_request_id: 5318, rating: 5 }]],
  ]);
  const customer = await getCustomer({ pool: one, customerId: 41 });
  assert.equal(customer.signsInWith, "phone");
  assert.equal(customer.live.id, 5502);
  assert.deepEqual(customer.totals, { requests: 2, cancelled: 0, spent: 450, paidJobs: 1, ratingGiven: 5, ratings: 1 });
  assert.equal(customer.requests.find((row) => row.id === 5318).rating, 5);
  assert.equal(customer.notes[0].by, "ops", "a note from before the ids holds an email address");
  assert.equal(await getCustomer({ pool: fakePool([[/./, []]]), customerId: 9 }), null);
});

test("Reports: per day, the funnel, busy hours, cancellations and the period before", async () => {
  const startOfPeriod = DAY_START - 6 * 86_400_000;
  const pool = fakePool([
    [/FROM service_requests WHERE created_at/, [
      { id: 1, status: "completed", service_type: "towing", created_at: today(10) },
      { id: 2, status: "cancelled", service_type: "flat-tire", cancellation_reason: "Found help nearby", created_at: today(11) },
      { id: 3, status: "on-the-way", service_type: "towing", created_at: today(16) },
      { id: 4, status: "cancelled", service_type: "fuel", created_at: at(startOfPeriod - 86_400_000) },
    ]],
    [/FROM payments WHERE created_at/, [{ service_request_id: 1, status: "completed", amount: 900, technician_amount: 765, created_at: today(11) }]],
    [/FROM dispatch_offers/, [{ service_request_id: 1 }, { service_request_id: 2 }, { service_request_id: 3 }]],
    [/FROM request_timeline/, [
      { request_id: 1, event_type: "accepted", created_at: today(10, 2) }, { request_id: 1, event_type: "arrived", created_at: today(10, 14) },
      { request_id: 3, event_type: "accepted", created_at: today(16, 1) },
    ]],
  ]);
  const result = await getReports({ pool, days: 7, now: NOW });
  assert.equal(result.kpis.requests, 3);
  assert.equal(result.kpis.previousRequests, 1);
  assert.equal(result.kpis.averageArrivalMinutes, 12);
  assert.equal(result.kpis.margin, 135);
  assert.deepEqual(result.funnel.map((step) => step.count), [3, 3, 2, 1, 1, 1]);
  assert.deepEqual(result.perDay.at(-1), { date: "2026-10-14", completed: 1, cancelled: 1, other: 1 });
  assert.equal(result.busyHours[3][16], 1);
  assert.deepEqual(result.cancellations.reasons, [{ reason: "Found help nearby", count: 1 }]);
});

test("price medians are per service, vehicle type, type and field", async () => {
  const row = (base) => ({ service_id: 3, pricing_json: JSON.stringify({ service_domain: "towing", vehicle_type: "car", vehicle_subtype: "sedan", base_charge: base, free_distance: 5 }) });
  const result = await getPriceMedians({ pool: fakePool([[/technician_service_pricing/, [row(600), row(700), row(650), row(800)]]]) });
  const base = result.find((item) => item.field === "base_charge");
  assert.deepEqual(base, { serviceId: 3, vehicleType: "car", subtype: "sedan", field: "base_charge", median: 675, technicians: 4 });
});

test("the audit log groups actions and drops the old route prefix", async () => {
  const pool = fakePool([[/FROM admin_actions_log/, [
    { id: 3, admin_id: "ops@resqnow.org", action_type: "adminExtended.technicians.toggleTechnicianVisibility", target_type: "technician", target_id: "31", metadata: '{"isVisible":false}', created_at: today(11, 20) },
    { id: 2, admin_id: "ops@resqnow.org", action_type: "overrideRequestPricing", target_id: "5474", metadata: '{"newFare":780}', created_at: today(14, 30) },
    { id: 1, admin_id: "ops@resqnow.org", action_type: "technicianBroadcast", target_id: "broadcast", created_at: today(9) },
  ]]]);
  const result = await listAudit({ pool, query: {}, now: NOW });
  assert.deepEqual(result.counts, { all: 3, requests: 1, technicians: 1, complaints: 0, messages: 1, other: 0 });
  assert.equal(result.rows[0].type, "toggleTechnicianVisibility");
  assert.equal((await listAudit({ pool, query: { group: "requests" }, now: NOW })).rows[0].targetId, "5474");
  assert.equal((await listAudit({ pool, query: { search: "780" }, now: NOW })).total, 1);
});

test("a technician hidden by an admin is not offered new jobs", () => {
  const criteria = jobDispatchService.buildRequestCriteria({ location_lat: 11, location_lng: 76.9, service_type: "fuel", vehicle_type: "bike" });
  const tech = { status: "approved", is_active: 1, is_available: 1, current_job_id: null, latitude: 11.01, longitude: 76.91, service_type: "fuel", specialties: '["fuel"]', vehicle_types: '{"bike":true}', service_area_range: 10 };
  assert.equal(jobDispatchService.evaluateTechnicianForRequest(tech, criteria).eligible, true);
  const hidden = jobDispatchService.evaluateTechnicianForRequest({ ...tech, admin_hidden: 1 }, criteria);
  assert.equal(hidden.eligible, false);
  assert.deepEqual(hidden.reasons, ["hidden_by_admin"]);
});

function response() {
  return { statusCode: 200, body: null, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
}
function handler(router, path, method = "get") {
  const layer = router.stack.find((item) => item.route?.path === path && item.route.methods[method]);
  assert.ok(layer, `missing ${method} ${path}`);
  return layer.route.stack.at(-1).handle;
}

test("the portal router is admin-only, answers 404 for a missing customer and reports settings truthfully", async () => {
  const guarded = createAdminPortalRouter({ guard: (_req, res) => res.status(401).json({ error: "Unauthorized" }), getPool: async () => fakePool([]) });
  assert.equal(guarded.stack[0].name, "guard");
  const router = createAdminPortalRouter({
    guard: (_req, _res, next) => next(), ensureSchema: async () => {}, now: () => NOW,
    getPool: async () => fakePool([[/FROM users WHERE id/, []], [/./, []]]),
  });
  const missing = response();
  await handler(router, "/customers/:id")({ params: { id: "99" }, query: {} }, missing);
  assert.equal(missing.statusCode, 404);
  const empty = response();
  await handler(router, "/customers/:id/notes", "post")({ params: { id: "41" }, body: { note: "Prefers a call" } }, empty);
  assert.equal(empty.statusCode, 404);
  const settings = response();
  await handler(router, "/settings")({ adminEmail: "ops@resqnow.org", query: {} }, settings);
  assert.equal(settings.body.admin.email, "ops@resqnow.org");
  assert.ok(settings.body.dispatch.offerTimeoutSeconds >= 1);
  assert.ok(settings.body.monitoring.rules.some((rule) => rule.code === "gps_inactive" && /8 min/.test(rule.threshold)));
  const failing = createAdminPortalRouter({ guard: (_req, _res, next) => next(), getPool: async () => fakePool([[/./, () => { throw new Error("boom"); }]]) });
  const error = response();
  await handler(failing, "/today")({ query: {} }, error);
  assert.equal(error.statusCode, 500);
});

test("portal SQL avoids subqueries inside a join condition, which TiDB in production rejects", async () => {
  const { readFile } = await import("node:fs/promises");
  const source = await readFile(new URL("../services/adminPortalService.js", import.meta.url), "utf8");
  const joins = source.match(/JOIN\s+\w+\s+\w+\s+ON\s+[^\n]*\(\s*SELECT/gi) || [];
  assert.deepEqual(joins, []);
});

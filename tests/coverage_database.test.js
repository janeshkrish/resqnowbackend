import assert from "node:assert/strict";
import { test } from "node:test";
import express from "express";
import mysql from "mysql2/promise";
import { TABLES } from "../models/schema/index.js";
import { COVERAGE_TABLES } from "../models/coverageSchema.js";
import { assertUuidSchema, withUuidPersistence } from "../models/persistence.js";
import { createAdminCoverageRouter } from "../routes/adminCoverage.js";
import { rememberSignupPoints } from "../services/coverage/bases.js";
import { createCoverage } from "../services/coverage/index.js";
import { forgetPlaceBook, loadPlaceBook } from "../services/coverage/places.js";
import { forgetOldProspects, markJoined } from "../services/coverage/prospects.js";
import { createTraffic } from "../services/coverage/traffic.js";
import { listTechnicians } from "../services/adminPortalService.js";

// Every statement behind the coverage pages, on a real MySQL (CI starts one).
const real = process.env.APP_ANALYTICS_TEST_DB === "1";
const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const square = (lat, lng, size = 1) => JSON.stringify([[[lng, lat], [lng + size, lat], [lng + size, lat + size], [lng, lat + size], [lng, lat]]]);

async function withDatabase(body) {
  const { createDisposableDatabase } = await import("./helpers/appAnalyticsDatabase.mjs");
  const database = await createDisposableDatabase();
  let close = async () => {};
  try {
    await database.pool.query("SET FOREIGN_KEY_CHECKS = 0");
    await database.pool.query("DROP TABLE technicians, users");
    for (const table of ["technicians", "users", "service_requests", "payments", "dispatch_offers", "request_timeline", "technician_login_sessions", "technician_fleet_vehicles", "service_master", "reviews", "technician_dues", "job_monitoring_alerts", "account_notes"]) {
      await database.pool.query((TABLES[table] || "").replace(/,\s*FOREIGN KEY[^,)]*\([^)]*\)\s*REFERENCES[^,)]*\([^)]*\)(\s*ON DELETE [A-Z ]+)?/gi, "")).catch((error) => { throw new Error(`${table}: ${error.message}`); });
    }
    const columns = async (table, list) => { for (const column of list) await database.pool.query(`ALTER TABLE ${table} ADD COLUMN ${column}`).catch((error) => { if (error.code !== "ER_DUP_FIELDNAME") throw error; }); };
    await columns("technicians", ["is_active BOOLEAN DEFAULT FALSE", "is_available BOOLEAN DEFAULT FALSE", "latitude DECIMAL(10,8)", "longitude DECIMAL(11,8)", "current_lat DECIMAL(10,8)", "current_lng DECIMAL(11,8)", "last_location_update DATETIME NULL", "last_seen_at DATETIME NULL",
      "current_job_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin", "admin_hidden BOOLEAN DEFAULT FALSE", "proprietor_name VARCHAR(255)", "service_costs JSON", "vehicle_types JSON", "rating DECIMAL(3,2)"]);
    await columns("service_requests", ["accepted_time DATETIME NULL", "started_at TIMESTAMP NULL", "cancelled_at TIMESTAMP NULL", "completed_at TIMESTAMP NULL", "dispatch_exhausted_at DATETIME(3) NULL"]);
    // Like production: dates come back as dates.
    const driver = mysql.createPool({ ...database.config, dateStrings: false, connectionLimit: 4 });
    close = () => driver.end();
    const pool = withUuidPersistence(driver);
    for (const table of COVERAGE_TABLES) await pool.execute(TABLES[table]);
    for (const table of COVERAGE_TABLES) await pool.execute(TABLES[table]); // a second start changes nothing
    await body(pool, database.pool);
  } finally {
    await close();
    await database.close();
  }
}

const technician = (raw, n, extra = {}) => {
  const row = { id: uuid(n), name: `Tech ${n}`, email: `t${n}@example.test`, phone: `90000000${String(n).padStart(2, "0")}`, status: "approved", specialties: JSON.stringify(["flat-tire", "towing"]), vehicle_types: JSON.stringify({ car: true }), service_area_range: 10, is_active: 1, is_available: 1, latitude: 11.02, longitude: 76.97, ...extra };
  return raw.query(`INSERT INTO technicians (${Object.keys(row).join(", ")}) VALUES (${Object.keys(row).map(() => "?").join(", ")})`, Object.values(row));
};
async function places(pool) {
  await pool.query("INSERT INTO coverage_districts (osm_ref, name, state, status, outline) VALUES ?", [[[1, "Coimbatore", "Tamil Nadu", "ready", square(10.5, 76.5)], [2, "Tiruppur", "Tamil Nadu", "ready", square(10.5, 77.5)]]]);
  await pool.query("INSERT INTO coverage_places (osm_ref, district_ref, name, kind, latitude, longitude) VALUES ?", [[[11, 1, "Gandhipuram", "suburb", 11.018, 76.972], [12, 1, "Annur", "town", 11.233, 77.106], [21, 2, "Avinashi", "town", 11.193, 77.6]]]);
  forgetPlaceBook(pool);
}
const still = { running: false, sync: async () => ({ failed: 0 }) };
const app = (pool, extra = {}) => {
  const coverage = createCoverage({ getPool: async () => pool, importer: still, travel: { running: false, refresh: async () => ({}) }, traffic: createTraffic({ providers: [], env: {} }), warn: () => {}, ...extra });
  coverage.ensure = async () => {};
  const server = express();
  server.use(express.json());
  server.use("/c", createAdminCoverageRouter({ getPool: async () => pool, coverage, guard: (req, res, next) => (req.headers["x-admin"] ? ((req.adminEmail = "ops@example.test"), next()) : res.status(401).json({ error: "no" })) }));
  return server.listen(0);
};
const caller = (server) => async (method, path, body, admin = true) => {
  const response = await fetch(`http://127.0.0.1:${server.address().port}/c${path}`, { method, headers: { "content-type": "application/json", ...(admin ? { "x-admin": "1" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: response.status, body: await response.json() };
};

test("real DB: the new tables pass the start-up check and refuse duplicates", { skip: !real }, () => withDatabase(async (pool) => {
  await assertUuidSchema(pool);
  await places(pool);
  await assert.rejects(pool.query("INSERT INTO coverage_districts (osm_ref, name, state) VALUES (1, 'Again', 'X')"), /Duplicate/);
  await pool.query("INSERT INTO coverage_places (osm_ref, district_ref, name, kind, latitude, longitude) VALUES ? ON DUPLICATE KEY UPDATE name = VALUES(name)", [[[11, 1, "Gandhipuram North", "suburb", 11.018, 76.972]]]);
  const book = await loadPlaceBook(pool, { fresh: true });
  assert.equal(book.places.length, 3);
  assert.equal(book.place(11).name, "Gandhipuram North");
}));

test("real DB: the sign-up point is kept before tracking writes over it, and an admin's point wins", { skip: !real }, () => withDatabase(async (pool, raw) => {
  await technician(raw, 1);
  await technician(raw, 2, { last_location_update: new Date(), latitude: 12, longitude: 78 });
  await technician(raw, 3, { latitude: 0, longitude: 0 });
  assert.equal(await rememberSignupPoints(pool), 1);
  assert.equal(await rememberSignupPoints(pool), 0);
  await raw.query("UPDATE technicians SET latitude = 13, longitude = 79, last_location_update = NOW() WHERE id = ?", [uuid(1)]);
  await places(pool);
  const server = app(pool);
  try {
    const call = caller(server);
    let map = (await call("GET", "/map")).body;
    const byId = (id) => map.technicians.find((item) => item.id === uuid(id));
    assert.deepEqual([byId(1).base, byId(1).baseSource, byId(1).area], [{ lat: 11.02, lng: 76.97 }, "signup", "Gandhipuram"]);
    assert.equal(byId(1).live.lat, 13);
    assert.deepEqual([byId(2).baseSource, byId(2).state], ["last_seen", "Not set"]);
    assert.deepEqual([byId(3).base, byId(3).baseSource], [null, "none"]);
    assert.equal((await call("PUT", `/technicians/${uuid(3)}/base`, { lat: 11.23, lng: 77.1 })).body.ok, true);
    assert.equal((await call("PUT", `/technicians/${uuid(3)}/base`, { lat: 0, lng: 0 })).status, 400);
    assert.equal((await call("PUT", `/technicians/${uuid(88)}/base`, { lat: 11, lng: 77 })).status, 404);
    assert.equal((await call("PUT", "/technicians/nonsense/base", { lat: 11, lng: 77 })).status, 404);
    map = (await call("GET", "/map")).body;
    assert.deepEqual([byId(3).area, byId(3).baseSource], ["Annur", "admin"]);
  } finally { server.close(); }
}));

test("real DB: the map answers from what is in the database, for admins only", { skip: !real }, () => withDatabase(async (pool, raw) => {
  await places(pool);
  await technician(raw, 1, { service_area_range: 0, created_at: new Date(Date.now() - 60 * 86_400_000) });
  await technician(raw, 2, { current_job_id: uuid(501), admin_hidden: 1 });
  await technician(raw, 3, { status: "pending" });
  await raw.query("INSERT INTO technician_fleet_vehicles (id, technician_id, vehicle_type, vehicle_number, status) VALUES (?, ?, 'flatbed', 'TN01', 'available')", [uuid(900), uuid(1)]);
  await raw.query("INSERT INTO technician_login_sessions (id, technician_id, login_at, last_seen_at) VALUES (?, ?, ?, ?)", [uuid(901), uuid(1), new Date(Date.now() - 2 * 86_400_000), new Date()]);
  await raw.query("INSERT INTO service_master (id, service_name, service_slug, active) VALUES (?, 'Battery jumpstart', 'battery', 1), (?, 'Old thing', 'lockout', 0)", [uuid(902), uuid(903)]);
  const columns = "id, service_type, vehicle_type, status, technician_id, location_lat, location_lng, created_at, dispatch_exhausted_at";
  const start = new Date(Date.now() - 86_400_000), later = (minutes) => new Date(start.getTime() + minutes * 60_000);
  const [info] = await raw.query("SELECT column_name AS c, is_nullable AS n, column_default AS d, data_type AS t FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'service_requests'");
  const needed = info.filter((column) => column.n === "NO" && column.d == null && !columns.includes(column.c));
  const insert = (row) => raw.query(`INSERT INTO service_requests (${columns}${needed.map((column) => `, ${column.c}`).join("")}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?${needed.map(() => ", ?").join("")})`, [...row, ...needed.map((column) => (/int|decimal|double/.test(column.t) ? 0 : /date|time/.test(column.t) ? start : "x"))]);
  await insert([uuid(501), "car-towing", "car", "completed", uuid(1), 11.019, 76.973, start, null]);
  await insert([uuid(502), "battery", "bike", "pending", null, 11.234, 77.107, start, later(5)]);
  await raw.query("INSERT INTO dispatch_offers (id, service_request_id, technician_id, status, sent_at) VALUES (?, ?, ?, 'accepted', ?)", [uuid(904), uuid(501), uuid(1), later(1)]);
  for (const [n, type, at] of [[905, "accepted", 2], [906, "set_off", 4], [907, "arrived", 22]]) await raw.query("INSERT INTO request_timeline (id, request_id, event_type, title, created_at) VALUES (?, ?, ?, 't', ?)", [uuid(n), uuid(501), type, later(at)]);
  await pool.query("INSERT INTO coverage_travel (technician_id, place_ref, origin_key, seconds, metres, measured_at) VALUES ?", [[[uuid(1), 11, "11.0200,76.9700", 120, 900, new Date()], [uuid(1), 12, "1.0000,1.0000", 5, 5, new Date()]]]);
  await pool.execute("INSERT INTO coverage_traffic (district_ref, place_ref, ist_day, ist_hour, live_seconds, free_seconds, provider, measured_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", [1, 11, "2026-11-29", 18, 900, 600, "tomtom", new Date()]);
  const server = app(pool);
  try {
    const call = caller(server);
    assert.equal((await call("GET", "/map", null, false)).status, 401);
    const { status, body } = await call("GET", "/map");
    assert.equal(status, 200, JSON.stringify(body));
    assert.deepEqual(body.technicians.map((item) => item.name), ["Tech 1", "Tech 2"], "only approved technicians");
    const [one, two] = body.technicians;
    assert.deepEqual([one.radiusKm, one.radiusSet, one.now, one.trucks], [10, false, "free", ["flatbed"]]);
    assert.deepEqual([two.now, two.hidden, two.trucks], ["job", true, []]);
    assert.ok(one.free.every((share) => share >= 0 && share <= 1) && one.free.some((share) => share > 0));
    assert.ok(!JSON.stringify(body).includes("9000000001"), "no full phone numbers");
    assert.ok(body.services.includes("battery") && body.services.includes("towing") && !body.services.includes("lockout"));
    assert.deepEqual(body.demand.byPlace["11"], [{ service: "towing", vehicle: "car", none: false, minutes: 21 }]);
    assert.equal(body.demand.byPlace["12"][0].none, true);
    assert.deepEqual(body.travel.times, { [uuid(1)]: { 11: 120 } }, "times measured from another shop are left out");
    assert.equal(body.traffic.now["1"], 1.5);
    assert.equal(body.traffic.configured, false);
    assert.deepEqual([body.settings.targetMinutes, body.settings.readyMinutes, body.settings.readySetByAdmin, body.settings.usualRadiusKm], [25, null, false, 40]);
    assert.deepEqual(body.settings.readyMeasured, { minutes: null, jobs: 1, needed: 10 }, "one job says nothing yet");
    assert.deepEqual(one.blocked, []);
    assert.equal(two.blocked.length > 0, two.can.length === 0, JSON.stringify([two.can, two.blocked]));
    await call("PUT", "/settings", { readyMinJobs: 1 });
    const known = (await call("GET", "/map")).body.settings;
    assert.deepEqual([known.readyMinutes, known.readyMeasured], [3, { minutes: 3, jobs: 1, needed: 1 }]);
    assert.equal((await call("PUT", "/settings", { usualRadiusKm: 60 })).body.usualRadiusKm, 60);
    assert.equal((await call("PUT", "/settings", { targetMinutes: 30, readyMinutes: 6 })).body.targetMinutes, 30);
    assert.equal((await call("PUT", "/settings", { targetMinutes: 999 })).status, 400);
    const again = (await call("GET", "/map")).body;
    assert.deepEqual([again.settings.targetMinutes, again.settings.readyMinutes, again.settings.readySetByAdmin], [30, 6, true]);
  } finally { server.close(); }
}));

test("real DB: exact arrival times for one place, nearest technicians first", { skip: !real }, () => withDatabase(async (pool, raw) => {
  await places(pool);
  await technician(raw, 1, { latitude: 11.03, longitude: 76.98 });
  await technician(raw, 2, { latitude: 11.2, longitude: 77.1 });
  const asked = [];
  const server = app(pool, { traffic: createTraffic({ env: {}, providers: [{ name: "tomtom", route: async ({ origin }) => { asked.push(origin.lat); return { liveSeconds: 600, freeSeconds: 500 }; } }] }) });
  try {
    const call = caller(server);
    const { body } = await call("GET", `/arrivals?lat=11.018&lng=76.972&ids=${uuid(2)},${uuid(1)},${uuid(77)}`);
    assert.deepEqual(body.rows.map((row) => [row.technicianId, row.driveMinutes, row.trafficAware]), [[uuid(1), 10, true], [uuid(2), 10, true]]);
    assert.deepEqual(asked, [11.03, 11.2]);
    const usage = async () => (await pool.query("SELECT rounds, opened FROM coverage_traffic_usage"))[0].map((row) => [Number(row.rounds), Number(row.opened)]);
    assert.deepEqual(await usage(), [[0, 2]], "what was asked is counted");
    // The day's count outlives the server, and a round of measuring adds to the same row.
    let n = 0;
    const later = createTraffic({ env: {}, providers: [{ name: "tomtom", route: async () => { n += 1; return { liveSeconds: 600, freeSeconds: 500 }; } }] });
    const book = { districts: [{ ref: "1", status: "ready" }], places: [{ ref: "11", districtRef: "1", kind: "suburb", lat: 11.018, lng: 76.972 }, { ref: "12", districtRef: "1", kind: "town", lat: 11.233, lng: 77.106 }] };
    const data = { technicians: [{ base: { lat: 11.1, lng: 77 } }], book, demand: { byPlace: {} } };
    await pool.execute("UPDATE coverage_traffic_usage SET rounds = 449");
    assert.equal(await later.sample(pool, data), 1, "one was left");
    assert.deepEqual([n, await usage()], [1, [[450, 2]]]);
    assert.equal(await createTraffic({ env: {}, providers: [{ name: "tomtom", route: async () => { n += 1; return { liveSeconds: 600, freeSeconds: 500 }; } }] }).sample(pool, data), 0);
    assert.equal(n, 1);
    assert.deepEqual(await usage(), [[450, 2]]);
    assert.equal((await call("GET", "/arrivals?lat=0&lng=0")).status, 400);
  } finally { server.close(); }
}));

test("real DB: the technician list filters by place, and every choice carries its count", { skip: !real }, () => withDatabase(async (pool, raw) => {
  await places(pool);
  await technician(raw, 1);
  await technician(raw, 2, { latitude: 11.23, longitude: 77.1, specialties: JSON.stringify(["battery"]) });
  await technician(raw, 3, { latitude: 11.19, longitude: 77.6 });
  await technician(raw, 4, { latitude: null, longitude: null });
  await technician(raw, 5, { latitude: null, longitude: null, state: "tamil nadu", district: "coimbatore district", locality: "GANDHIPURAM" });
  const all = await listTechnicians({ pool, query: {} });
  assert.deepEqual(all.facets.states, [{ value: "Tamil Nadu", count: 4 }, { value: "Not set", count: 1 }]);
  assert.deepEqual(all.facets.districts, [{ value: "Coimbatore", count: 3 }, { value: "Tiruppur", count: 1 }, { value: "Not set", count: 1 }]);
  assert.deepEqual(all.facets.areas.find((item) => item.value === "Gandhipuram").count, 2, "typed and mapped are one place");
  const one = await listTechnicians({ pool, query: { state: "Tamil Nadu", district: "Coimbatore", service: "battery" } });
  assert.deepEqual(one.rows.map((row) => row.name), ["Tech 2"]);
  assert.equal(one.counts.all, 1);
  assert.deepEqual(one.facets.areas, [{ value: "Annur", count: 1 }]);
  assert.deepEqual(one.facets.services.find((item) => item.value === "flat-tire"), { value: "flat-tire", count: 2 });
  assert.deepEqual([one.facets.totals.states, one.facets.totals.services], [1, 3]);
  assert.deepEqual(one.rows[0].place, { state: "Tamil Nadu", district: "Coimbatore", area: "Annur" });
  assert.equal((await listTechnicians({ pool, query: { area: "Not set" } })).total, 1);
}));

test("real DB: a prospect from the first call to joining", { skip: !real }, () => withDatabase(async (pool, raw) => {
  await places(pool);
  const server = app(pool);
  try {
    const call = caller(server);
    assert.equal((await call("GET", "/prospects", null, false)).status, 401);
    for (const bad of [{}, { name: "Raj" }, { name: "Raj", phone: "123" }, { name: " ", phone: "9843122760" }, { name: "Raj", phone: "9843122760", radiusKm: 9999 }, { name: "Raj", phone: "9843122760", nextCallAt: "soon" }]) assert.equal((await call("POST", "/prospects", bad)).status, 400, JSON.stringify(bad));
    const added = await call("POST", "/prospects", { name: " Rajkumar  S ", shop: "RK Crane", phone: "+91 98431 22760", placeRef: "12", services: ["towing", "nonsense"], towTrucks: ["flatbed", "x"], vehicles: ["car", "boat"], radiusKm: 25, goesToCustomer: true, outcome: "interested", note: "One flatbed", googlePlaceId: "ChIJ-test", nextCallAt: "2026-12-01T10:30:00.000Z" });
    assert.equal(added.status, 200, JSON.stringify(added.body));
    const raj = added.body;
    assert.deepEqual([raj.name, raj.area, raj.district, raj.stage, raj.source, raj.owner, raj.nextCallAt], ["Rajkumar S", "Annur", "Coimbatore", "interested", "google", "ops@example.test", "2026-12-01T10:30:00.000Z"]);
    assert.deepEqual([raj.services, raj.towTrucks, raj.vehicles, raj.radiusKm, raj.goesToCustomer], [["towing"], ["flatbed"], ["car"], 25, true]);
    assert.match((await call("POST", "/prospects", { name: "Other", phone: "09843122760" })).body.error, /already in Prospects/);
    assert.deepEqual((await call("GET", "/map")).body.prospects, { 12: 1 });
    assert.deepEqual((await call("POST", "/prospects/known", { ids: ["ChIJ-test", "ChIJ-none"] })).body.rows.map((row) => row.name), ["Rajkumar S"]);
    assert.equal((await call("PATCH", `/prospects/${raj.id}`, { radiusKm: 30, placeRef: "11" })).body.area, "Gandhipuram");
    assert.equal((await call("POST", `/prospects/${raj.id}/calls`, { outcome: "maybe" })).status, 400);
    const sent = await call("POST", `/prospects/${raj.id}/calls`, { outcome: "link_sent", note: "One to one" });
    assert.deepEqual([sent.body.stage, sent.body.events.map((event) => event.outcome)], ["sent", ["link_sent", "interested"]]);
    assert.equal(sent.body.nextCallAt, "2026-12-01T10:30:00.000Z", "a note does not move the next call");
    assert.equal(await markJoined(pool), 0);
    await technician(raw, 1, { phone: "098431-22760", status: "pending" });
    assert.equal(await markJoined(pool), 1);
    const joined = (await call("GET", `/prospects/${raj.id}`)).body;
    assert.deepEqual([joined.stage, joined.joinedTechnicianId, joined.events[0].outcome], ["joined", uuid(1), "joined"]);
    assert.equal((await call("POST", `/prospects/${raj.id}/calls`, { outcome: "interested" })).status, 400);
    assert.match((await call("POST", "/prospects", { name: "Again", phone: "9000000001" })).body.error || "", /^$|joined/);
    await technician(raw, 2);
    assert.match((await call("POST", "/prospects", { name: "Again", phone: "9000000002" })).body.error, /already joined/);
    assert.equal((await call("GET", "/prospects/nope")).status, 404);
  } finally { server.close(); }
}));

test("real DB: asked not to be called: their details go, and they can not be added again", { skip: !real }, () => withDatabase(async (pool) => {
  await places(pool);
  const server = app(pool);
  try {
    const call = caller(server);
    const { body: asif } = await call("POST", "/prospects", { name: "Asif M", shop: "AM Crane", phone: "9843100000", services: ["towing"], note: "private", googlePlaceId: "g1" });
    const stopped = (await call("POST", `/prospects/${asif.id}/calls`, { outcome: "do_not_call", note: "angry" })).body;
    assert.deepEqual([stopped.stage, stopped.phone, stopped.name, stopped.shop], ["dnc", null, "Do not call", null]);
    const everything = JSON.stringify((await call("GET", "/prospects")).body) + JSON.stringify((await call("GET", `/prospects/${asif.id}`)).body);
    for (const gone of ["Asif", "AM Crane", "9843100000", "private", "angry"]) assert.ok(!everything.includes(gone), gone);
    assert.match((await call("POST", "/prospects", { name: "Asif", phone: "+91 9843100000" })).body.error, /asked us not to call/);
    assert.equal((await call("POST", `/prospects/${asif.id}/calls`, { outcome: "interested" })).status, 400);
    assert.equal((await call("PATCH", `/prospects/${asif.id}`, { name: "Asif" })).status, 400);
    assert.equal((await call("POST", "/prospects/known", { ids: ["g1"] })).body.rows[0].stage, "dnc");
    const { body: no } = await call("POST", "/prospects", { name: "Kumar", phone: "9843100001", outcome: "not_interested" });
    await pool.execute("UPDATE technician_prospects SET closed_at = ? WHERE id IN (?, ?)", [new Date(Date.now() - 200 * 86_400_000), no.id, asif.id]);
    assert.equal(await forgetOldProspects(pool, { keepDays: 180 }), 1);
    const left = (await call("GET", "/prospects")).body.rows;
    assert.deepEqual(left.map((row) => row.stage), ["dnc"], "not interested is deleted, do not call is kept");
  } finally { server.close(); }
}));

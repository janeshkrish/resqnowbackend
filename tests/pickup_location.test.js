import assert from "node:assert/strict";
import { after, test } from "node:test";
import mysql from "mysql2/promise";

// Launch checklist #17: a missing, empty or impossible location is refused everywhere,
// never turned into 0,0 (a point in the ocean where no technician is ever found).

process.env.DB_HOST = "simulated.invalid";
process.env.DB_MIGRATION_MODE = "off";
process.env.DB_USER = "simulated";
process.env.DB_PASSWORD = "simulated";
process.env.DB_NAME = "simulated";

const writes = [];
const pool = {
  query: async (sql, params) => {
    if (sql === "SELECT 1") return [[{ ok: 1 }]];
    writes.push({ sql, params });
    return [[]];
  },
  getConnection: async () => ({
    beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {}, release: () => {},
    execute: async (sql, params) => { writes.push({ sql, params }); return [{ affectedRows: 1 }]; },
    query: async () => [[]],
  }),
  end: async () => {},
};
pool.execute = pool.query;
const restore = (() => { const original = mysql.createPool; mysql.createPool = () => pool; return () => { mysql.createPool = original; }; })();

const { parseServicePoint, SERVICE_AREA, PICKUP_LOCATION_ERROR } = await import("../utils/coordinates.js");
const { jobDispatchService } = await import("../services/jobDispatchService.js");
const { default: technicianRoutes } = await import("../routes/technicians.js");
const db = await import("../db.js");
after(async () => { await db.closePool(); restore(); });

const CHENNAI = { lat: 13.0827, lng: 80.2707 };

test("bad points are refused: empty, text, 0,0, impossible or outside the service area", () => {
  const bad = [
    [undefined, undefined], [null, null], ["", ""], ["  ", " "], ["abc", "def"], ["13.08abc", "80.27"],
    [NaN, 80], [Infinity, 80], [true, false], [[13], [80]], [{}, {}], [0, 0], ["0", "0"],
    [91, 80], [13, 181], [-91, -181], [40.7128, -74.006], [51.5074, -0.1278], [13.0827, null],
  ];
  for (const [lat, lng] of bad) {
    assert.equal(parseServicePoint(lat, lng), null, `${JSON.stringify(lat)}, ${JSON.stringify(lng)}`);
  }
});

test("good points inside India are accepted, as numbers or numeric text", () => {
  assert.deepEqual(parseServicePoint(CHENNAI.lat, CHENNAI.lng), CHENNAI);
  assert.deepEqual(parseServicePoint(" 13.0827 ", "80.2707"), CHENNAI);
  assert.deepEqual(parseServicePoint(SERVICE_AREA.maxLat, SERVICE_AREA.maxLng), { lat: 37.5, lng: 97.5 });
  assert.equal(parseServicePoint(SERVICE_AREA.minLat, SERVICE_AREA.minLng), null, "that corner is in the sea");
  assert.equal(parseServicePoint(5.99, 80), null);
  assert.equal(parseServicePoint(13, 97.51), null);
});

test("dispatch treats a missing job location as invalid, not as 0,0", () => {
  const technician = { status: "approved", is_active: 1, is_available: 1, latitude: 0.01, longitude: 0.01,
    service_area_range: 50, service_type: "battery", specialties: '["battery"]', vehicle_types: '{"car":true}' };
  for (const [lat, lng] of [[null, null], ["", ""], [0, 0]]) {
    const criteria = jobDispatchService.buildRequestCriteria({ location_lat: lat, location_lng: lng, service_type: "car-battery", vehicle_type: "car" });
    const result = jobDispatchService.evaluateTechnicianForRequest(technician, criteria);
    assert.equal(result.eligible, false);
    assert.deepEqual(result.reasons, ["invalid_job_location"], `${lat},${lng}`);
  }
  const good = jobDispatchService.buildRequestCriteria({ location_lat: "13.0827", location_lng: "80.2707", service_type: "car-battery", vehicle_type: "car" });
  assert.equal(good.userLat, CHENNAI.lat);
  assert.equal(good.userLng, CHENNAI.lng);
});

test("a technician without a location is 'no location', not 8,500 km away (T-55)", () => {
  const technician = { status: "approved", is_active: 1, is_available: 1, service_area_range: 50, service_type: "battery", specialties: '["battery"]', vehicle_types: '{"car":true}' };
  const criteria = jobDispatchService.buildRequestCriteria({ location_lat: CHENNAI.lat, location_lng: CHENNAI.lng, service_type: "car-battery", vehicle_type: "car" });
  for (const [latitude, longitude] of [[null, null], [undefined, undefined], ["", ""], [0, 0], ["0.00000000", "0.00000000"], [CHENNAI.lat, null]]) {
    const result = jobDispatchService.evaluateTechnicianForRequest({ ...technician, latitude, longitude }, criteria);
    assert.deepEqual([result.eligible, result.reasons, result.distanceKm], [false, ["missing_location"], null], `${latitude}, ${longitude}`);
  }
  const near = jobDispatchService.evaluateTechnicianForRequest({ ...technician, latitude: "13.08270000", longitude: "80.27070000" }, criteria);
  assert.deepEqual([near.eligible, near.reasons, near.distanceKm], [true, [], 0]);
});

async function sendTechnicianLocation(body) {
  const handler = technicianRoutes.stack.find((layer) => layer.route?.path === "/location" && layer.route.methods.patch).route.stack.at(-1).handle;
  const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(payload) { this.body = payload; return this; } };
  await handler({ technicianId: "00000000-0000-4000-8000-000000000007", body, io: null }, res);
  return res;
}

test("a technician's empty or impossible location is refused before it is saved", async () => {
  for (const body of [{}, { latitude: null, longitude: null }, { latitude: "", longitude: "" }, { latitude: 0, longitude: 0 }, { latitude: 95, longitude: 80 }]) {
    writes.length = 0;
    const res = await sendTechnicianLocation(body);
    assert.equal(res.statusCode, 400, JSON.stringify(body));
    assert.equal(writes.length, 0, "nothing is written");
  }
});

test("the customer is told to pick their location on the map", () => {
  assert.equal(PICKUP_LOCATION_ERROR, "Please pick your location on the map.");
});

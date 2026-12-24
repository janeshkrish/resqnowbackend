import assert from "node:assert/strict";
import test from "node:test";
import { checkArrival, distanceText, isArrival, livePositionForJob } from "../services/arrivalCheck.js";
import { handleTechnicianStatusUpdate } from "../routes/service_requests.js";

// T-12: "I've arrived" could be pressed at home, 1.3 km away, and nobody noticed.

const PICKUP = { location_lat: 11.0168, location_lng: 76.9558 };
const DROP = { drop_latitude: 11.1, drop_longitude: 77 };
const north = (meters, from = { lat: PICKUP.location_lat, lng: PICKUP.location_lng }) => ({ lat: from.lat + meters / 111_195, lng: from.lng });
const car = { service_type: "car-flat-tire", ...PICKUP };
const tow = { service_type: "car-towing", ...PICKUP, ...DROP };

test("near the customer it is an arrival; far away it is noticed", () => {
  assert.equal(checkArrival({ request: car, status: "arrived", position: north(150) }).tooFar, false);
  const far = checkArrival({ request: car, status: "arrived", position: north(1300) });
  assert.deepEqual([far.known, far.where, far.tooFar], [true, "pickup", true]);
  assert.ok(Math.abs(far.meters - 1300) <= 5, String(far.meters));
});

test("a weak GPS signal is allowed for, up to 100 m", () => {
  assert.equal(checkArrival({ request: car, status: "arrived", position: { ...north(280), accuracy: 90 } }).tooFar, false);
  assert.equal(checkArrival({ request: car, status: "arrived", position: { ...north(1300), accuracy: 5000 } }).tooFar, true);
});

test("a towing job is compared with the pickup first and with the drop later", () => {
  const atDrop = { lat: DROP.drop_latitude, lng: DROP.drop_longitude };
  assert.equal(checkArrival({ request: tow, status: "arrived_pickup", position: north(20) }).tooFar, false);
  assert.equal(checkArrival({ request: tow, status: "arrived_pickup", position: atDrop }).tooFar, true);
  assert.deepEqual([checkArrival({ request: tow, status: "arrived_drop", position: atDrop }).tooFar, checkArrival({ request: tow, status: "arrived_drop", position: atDrop }).where], [false, "drop"]);
  assert.equal(checkArrival({ request: tow, status: "arrived_drop", position: north(20) }).tooFar, true);
});

test("a phone without a position, or a job without a saved place, is never stopped", async () => {
  assert.equal(checkArrival({ request: car, status: "arrived", position: null }).known, false);
  assert.equal(checkArrival({ request: { service_type: "car-flat-tire" }, status: "arrived", position: north(9000) }).known, false);
  assert.equal(await livePositionForJob({ technicianId: 7, requestId: 1, store: null }), null);
  assert.equal(await livePositionForJob({ technicianId: 7, requestId: 1, store: { getForRequest: async () => { throw new Error("Redis is away"); } } }), null);
});

test("distances read well", () => {
  assert.deepEqual([distanceText(343), distanceText(1300)], ["340 m", "1.3 km"]);
  assert.deepEqual(["arrived", "arrived_pickup", "arrived_drop", "in-progress", null].map(isArrival), [true, true, true, false, false]);
});

// The whole step, as the technician's app or a driver's link sends it.
async function arrive(body, position, job = {}) {
  const row = { id: 101, user_id: 3, technician_id: 7, status: "on-the-way", accepted_time: new Date(), ...car, ...job };
  const writes = [];
  const run = async (sql, params = []) => {
    if (/FROM service_requests/.test(sql) && /id (!=|<>) \?/.test(sql)) return [[]]; // no other active job
    if (/FROM service_requests/.test(sql) && /SELECT/.test(sql)) return [[{ ...row }]];
    if (/FROM technicians/.test(sql)) return [[{ id: 7, name: "Kumar S" }]];
    if (/^\s*(UPDATE|INSERT)/.test(sql)) { writes.push({ sql, params }); return [{ affectedRows: 1 }]; }
    return [[]];
  };
  const conn = { query: run, execute: run, beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {}, release() {} };
  const res = { statusCode: 200, body: null, status(code) { this.statusCode = code; return this; }, json(value) { this.body = value; return this; } };
  await handleTechnicianStatusUpdate({ technicianId: 7, params: { id: 101 }, body: { status: "arrived", ...body } }, res,
    { getPool: async () => ({ getConnection: async () => conn, query: run, execute: run }), livePosition: async () => position });
  await new Promise((resolve) => setImmediate(resolve));
  return { res, alert: writes.flatMap(({ params }) => params).find((value) => /marked job/.test(String(value))),
    saved: writes.some(({ sql, params }) => /UPDATE service_requests SET/.test(sql) && params.some((value) => /^arrived/.test(String(value)))) };
}

test("close by: the arrival is saved and nobody is alerted", async () => {
  const { res, alert, saved } = await arrive({ asksReason: true }, north(60));
  assert.deepEqual([res.statusCode, saved, alert], [200, true, undefined], JSON.stringify(res.body));
});

test("far away: an app that can ask gets the distance and asks why; nothing is saved yet", async () => {
  const { res, alert, saved } = await arrive({ asksReason: true }, north(1300));
  assert.deepEqual([res.statusCode, res.body.code, res.body.needsReason, saved, alert], [409, "too_far", true, false, undefined]);
  assert.match(res.body.error, /You are 1\.3 km from the pickup point/);
});

test("far away with a reason: saved, and the admin reads the reason", async () => {
  const { res, alert, saved } = await arrive({ asksReason: true, reason: "The road is closed, the customer walks to me" }, north(1300));
  assert.deepEqual([res.statusCode, saved], [200, true], JSON.stringify(res.body));
  assert.match(alert, /Kumar S marked job .* as arrived from 1\.3 km away\. Reason: "The road is closed/);
});

test("far away in today's app, which cannot ask: it goes on as before, and the admin is told", async () => {
  const { res, alert, saved } = await arrive({}, north(1300));
  assert.deepEqual([res.statusCode, saved], [200, true], JSON.stringify(res.body));
  assert.match(alert, /from 1\.3 km away\. No reason was given\./);
});

test("towing: reaching the drop is checked against the drop", async () => {
  const job = { ...tow, status: "enroute_drop" };
  const { res } = await arrive({ status: "arrived_drop", asksReason: true }, north(20), job);
  assert.deepEqual([res.statusCode, res.body.code], [409, "too_far"], JSON.stringify(res.body));
  assert.match(res.body.error, /from the drop point/);
});

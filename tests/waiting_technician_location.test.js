import assert from "node:assert/strict";
import test from "node:test";

import { handleLiveTrackingRecovery } from "../routes/technicians.js";
import { jobDispatchService } from "../services/jobDispatchService.js";
import { saveWaitingTechnicianLocation } from "../services/technicianStateService.js";

// Checklist #40. Dispatch measures distance from the technician's stored position. The app's
// location updates were refused unless a job was active, so a technician waiting for work stayed
// at their sign-up address: two phones next to the customer got no alert.

const TECH = "11111111-1111-4111-8111-111111111111";
const CUSTOMER = { lat: 11.0168, lng: 76.9558 };
const SIGNED_UP_FAR_AWAY = { lat: 13.0827, lng: 80.2707 };

const report = async (body, { jobId = null, saved = true } = {}) => {
  const calls = { saved: [], heartbeats: [], ingested: [] };
  const response = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(value) { this.body = value; return this; } };
  await handleLiveTrackingRecovery({ technicianId: TECH, body, get: () => "android" }, response, {
    findJobId: async () => jobId,
    saveWaitingLocation: async (id, point) => { calls.saved.push({ id, point }); return saved; },
    markHeartbeat: async (input) => { calls.heartbeats.push(input); },
    getRuntime: () => ({ ingestion: { ingest: async (input) => { calls.ingested.push(input); return { ok: false, code: "NO_ACTIVE_JOB" }; } } }),
    publishAcceptedTracking: async () => {},
  });
  return { response, ...calls };
};

test("a technician waiting for work can report where they are", async () => {
  // Exactly what the dashboard sends.
  const result = await report({ latitude: CUSTOMER.lat, longitude: CUSTOMER.lng });
  assert.equal(result.response.statusCode, 200);
  assert.deepEqual(result.saved, [{ id: TECH, point: CUSTOMER }]);
  assert.equal(result.heartbeats.length, 1);
  assert.equal(result.ingested.length, 0, "nothing goes to a customer's live map");
});

test("an unchanged position costs no second write, and a bad one is refused", async () => {
  assert.equal((await report({ latitude: CUSTOMER.lat, longitude: CUSTOMER.lng }, { saved: false })).heartbeats.length, 0);
  for (const body of [{}, { latitude: 0, longitude: 0 }, { latitude: "", longitude: "" }]) {
    const result = await report(body);
    assert.equal(result.response.statusCode, 400);
    assert.equal(result.saved.length, 0);
  }
});

test("a phone still tracking a finished job is told to stop, as before", async () => {
  const result = await report({ jobId: "job-1", latitude: CUSTOMER.lat, longitude: CUSTOMER.lng });
  assert.equal(result.response.statusCode, 409);
  assert.equal(result.response.body.code, "NO_ACTIVE_JOB");
  assert.equal(result.saved.length, 0);
});

test("real DB: reporting a position near the customer is what brings the technician the job",
  { skip: process.env.APP_ANALYTICS_TEST_DB !== "1" }, async () => {
    const { createDisposableDatabase } = await import("./helpers/appAnalyticsDatabase.mjs");
    const db = await createDisposableDatabase();
    try {
      for (const column of ["name VARCHAR(255)", "status VARCHAR(20)", "is_active BOOLEAN", "is_available BOOLEAN", "current_job_id CHAR(36)",
        "service_type VARCHAR(100)", "vehicle_types JSON", "service_area_range INT DEFAULT 10", "latitude DECIMAL(10, 8)", "longitude DECIMAL(11, 8)",
        "current_lat DECIMAL(10, 8)", "current_lng DECIMAL(11, 8)", "last_location_update DATETIME NULL"]) {
        await db.pool.query(`ALTER TABLE technicians ADD COLUMN ${column}`);
      }
      await db.pool.query(
        `INSERT INTO technicians (id, name, status, is_active, is_available, service_type, vehicle_types, latitude, longitude)
         VALUES (?, 'Demo', 'approved', 1, 1, 'flat-tire', '["car"]', ?, ?)`, [TECH, SIGNED_UP_FAR_AWAY.lat, SIGNED_UP_FAR_AWAY.lng]);
      const whoGetsIt = async () => (await jobDispatchService.findTopTechnicians(
        { id: "22222222-2222-4222-8222-222222222222", service_type: "car-flat-tire", vehicle_type: "car", location_lat: CUSTOMER.lat, location_lng: CUSTOMER.lng },
        null, { pool: db.pool, throwOnError: true, routeProvider: async () => ({ durationMinutes: 3, distanceKm: 1 }) })).map((tech) => tech.id);
      assert.deepEqual(await whoGetsIt(), [], "measured from the sign-up address, the job is out of range");

      const start = new Date("2026-12-14T06:00:00.000Z");
      const after = (seconds) => new Date(start.getTime() + seconds * 1000);
      assert.equal(await saveWaitingTechnicianLocation(db.pool, TECH, CUSTOMER, start), true);
      assert.deepEqual(await whoGetsIt(), [TECH]);

      assert.equal(await saveWaitingTechnicianLocation(db.pool, TECH, CUSTOMER, after(5)), false, "standing still: no write every 5 seconds");
      assert.equal(await saveWaitingTechnicianLocation(db.pool, TECH, CUSTOMER, after(61)), true, "but fresh every minute");
      assert.equal(await saveWaitingTechnicianLocation(db.pool, TECH, { lat: CUSTOMER.lat + 0.01, lng: CUSTOMER.lng }, after(66)), true, "and at once after a move");
    } finally { await db.close(); }
  });

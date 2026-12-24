import assert from 'node:assert/strict';
import test from 'node:test';
import express from 'express';

import { isUuid } from '../models/identifiers.js';
import { withUuidPersistence } from '../models/persistence.js';
import { resetFleetTripsSchema } from '../models/fleetTripsSchema.js';
import { createFleetDriverRouter } from '../routes/fleetTrips.js';
import {
  assignFleetTrip,
  hashTripToken,
  newTripToken,
  nextDriverStep,
  readTripToken,
  releaseFromFleetJobs,
  resolveFleetTrip,
  setFleetDispatch,
  sweepFleetTrips,
} from '../services/fleetTrips.js';
import { jobDispatchService } from '../services/jobDispatchService.js';
import { createLiveTrackingIngestion } from '../services/liveTrackingIngestion.js';
import { createLiveTrackingStore } from '../services/liveTrackingStore.js';
import { markTechnicianReserved, JobOwnershipError } from '../services/technicianStateService.js';

const OWNER = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const JOB = '33333333-3333-4333-8333-333333333333';
const DRIVER = '44444444-4444-4444-8444-444444444444';
const TRUCK = '55555555-5555-4555-8555-555555555555';
const TRIP = '66666666-6666-4666-8666-666666666666';

/** A database that answers only the queries a test expects, and records every one. */
function fakeDb(rules) {
  const calls = [];
  const run = async (sql, params = []) => {
    const flat = String(sql).replace(/\s+/g, ' ').trim();
    calls.push({ sql: flat, params });
    for (const [pattern, reply] of rules) {
      if (pattern.test(flat)) return typeof reply === 'function' ? reply(params, flat) : reply;
    }
    throw new Error(`Unexpected SQL: ${flat}`);
  };
  const conn = { query: run, execute: run, beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {}, release: () => {} };
  return { calls, pool: { ...conn, getConnection: async () => conn } };
}

const schemaRules = [
  [/^CREATE TABLE IF NOT EXISTS fleet_trips/, [{}]],
  [/information_schema\.columns/, [[{ COLUMN_NAME: 'fleet_dispatch' }]]],
];

const owner = (extra = {}) => ({ id: OWNER, name: 'Sri Murugan Towing', fleet_dispatch: 1, status: 'approved', is_active: 1, is_available: 1, current_job_id: null, ...extra });

test('a fleet owner takes one job per ready driver, and never gets the one-job pointer', async () => {
  for (const [running, units, allowed] of [[0, 2, true], [1, 2, true], [2, 2, false], [0, 0, false]]) {
    const { pool, calls } = fakeDb([
      [/^SELECT \* FROM technicians WHERE id = \? FOR UPDATE/, [[owner()]]],
      [/^SELECT \* FROM service_requests WHERE id = \? LIMIT 1/, [[{ id: JOB, status: 'pending', service_type: 'flat-tire', vehicle_type: 'car' }]]],
      [/^SELECT id FROM service_requests WHERE technician_id = \? AND id <> \?/, [Array.from({ length: running }, (_, i) => ({ id: `job-${i}` }))]],
      [/COUNT\(\*\) AS units/, [[{ units }]]],
    ]);
    if (allowed) {
      assert.equal(await markTechnicianReserved(pool, OWNER, JOB), true);
      assert.ok(!calls.some((call) => /^UPDATE technicians/.test(call.sql)), 'the owner stays on duty with no job pointer');
    } else {
      await assert.rejects(markTechnicianReserved(pool, OWNER, JOB), (error) => {
        assert.ok(error instanceof JobOwnershipError);
        assert.equal(error.code, 'technician_busy');
        assert.match(error.message, units ? /All your drivers are on jobs/ : /Add a driver with a truck/);
        return true;
      });
    }
  }
});

test('a running fleet job keeps moving even when its driver count drops', async () => {
  const { pool } = fakeDb([
    [/^SELECT \* FROM technicians WHERE id = \? FOR UPDATE/, [[owner()]]],
    [/^SELECT \* FROM service_requests WHERE id = \? LIMIT 1/, [[{ id: JOB, technician_id: OWNER, status: 'en_route_pickup', service_type: 'flat-tire', vehicle_type: 'car' }]]],
  ]);
  assert.equal(await markTechnicianReserved(pool, OWNER, JOB, { alreadyOwned: true }), true);
});

test('dispatch counts a fleet owner busy only when no driver is free', () => {
  const criteria = jobDispatchService.buildRequestCriteria({ location_lat: 11.0168, location_lng: 76.9558, service_type: 'flat-tire', vehicle_type: 'car' });
  const tech = { status: 'approved', is_active: 1, is_available: 1, current_job_id: null, latitude: 11.02, longitude: 76.96, service_type: 'flat-tire', vehicle_types: '["car"]' };
  assert.ok(jobDispatchService.evaluateTechnicianForRequest({ ...tech, fleet_spare_units: 0 }, criteria).reasons.includes('busy'));
  assert.ok(!jobDispatchService.evaluateTechnicianForRequest({ ...tech, fleet_spare_units: 1 }, criteria).reasons.includes('busy'));
  assert.ok(!jobDispatchService.evaluateTechnicianForRequest(tech, criteria).reasons.includes('busy'), 'a solo technician is judged as before');
});

test('the driver sees one step at a time, in the towing order, and closes only once paid', () => {
  const tow = 'towing';
  const order = [];
  let status = 'accepted';
  for (let i = 0; i < 7; i += 1) {
    const next = nextDriverStep(status, tow, 'pending');
    order.push(next.step);
    status = next.status;
  }
  assert.deepEqual(order, ['start', 'reached', 'loaded', 'tow', 'reachedDrop', 'done', 'payment']);
  assert.equal(status, 'payment_pending');
  assert.equal(nextDriverStep('payment_pending', tow, 'pending'), null);
  assert.deepEqual(nextDriverStep('payment_pending', tow, 'paid'), { step: 'close', status: 'closed' });
  assert.deepEqual(nextDriverStep('accepted', 'battery', null), { step: 'start', status: 'en-route' });
  assert.deepEqual(nextDriverStep('arrived', 'battery', null), { step: 'done', status: 'completed' });
  assert.equal(nextDriverStep('assigned', tow, null), null);
});

test('a link is a long random secret read from the Authorization header only', () => {
  const { token, hash } = newTripToken();
  assert.match(token, /^[A-Za-z0-9_-]{32}$/);
  assert.equal(hash, hashTripToken(token));
  assert.notEqual(hash, token);
  assert.equal(readTripToken({ headers: { authorization: `Bearer ${token}` } }), token);
  assert.equal(readTripToken({ headers: { authorization: 'Bearer short' } }), null);
  assert.equal(readTripToken({ headers: {} }), null);
});

function assignDb({ trips = [], member = {}, vehicle = {}, job = {}, fleet = 1 } = {}) {
  return fakeDb([
    [/^SELECT \* FROM technicians WHERE id = \? FOR UPDATE/, [[owner({ fleet_dispatch: fleet })]]],
    [/^SELECT \* FROM service_requests WHERE id = \? AND technician_id = \? FOR UPDATE/, [[{ id: JOB, technician_id: OWNER, user_id: 'u1', status: 'accepted', service_type: 'towing', tow_truck_type: 'flatbed', ...job }]]],
    [/^SELECT \* FROM technician_team_members WHERE id = \?/, [[{ id: DRIVER, name: 'Ravi', phone: '+919800000001', role: 'driver', status: 'active', ...member }]]],
    [/^SELECT \* FROM technician_fleet_vehicles WHERE id = \?/, [[{ id: TRUCK, vehicle_number: 'TN 37 AB 1234', vehicle_type: 'flatbed', status: 'available', ...vehicle }]]],
    [/FROM fleet_trips ft JOIN service_requests sr/, [trips]],
    [/^UPDATE fleet_trips SET status = 'replaced'/, [{ affectedRows: 0 }]],
    [/^INSERT INTO fleet_trips/, [{ affectedRows: 1, insertId: 0 }]],
    [/^UPDATE service_requests SET assigned_employee_id/, [{ affectedRows: 1 }]],
  ]);
}

test('sending a job stores only the hash of the link, and marks the driver and truck on the job', async () => {
  const { pool, calls } = assignDb();
  const result = await assignFleetTrip(pool, { technicianId: OWNER, requestId: JOB, memberId: DRIVER, vehicleId: TRUCK, now: () => new Date('2026-12-09T10:00:00Z') });
  const insert = calls.find((call) => call.sql.startsWith('INSERT INTO fleet_trips'));
  assert.equal(insert.params[4], hashTripToken(result.token));
  assert.ok(!insert.params.includes(result.token), 'the link itself is never stored');
  assert.equal(result.trip.expiresAt, '2026-12-09T22:00:00.000Z');
  assert.deepEqual(result.driver, { id: DRIVER, name: 'Ravi', phone: '+919800000001' });
  assert.equal(result.vehicle.number, 'TN 37 AB 1234');
  assert.deepEqual(calls.find((call) => call.sql.startsWith('UPDATE service_requests SET assigned_employee_id')).params, [DRIVER, TRUCK, JOB]);
});

test('sending a job works through the layer that gives every new row its ID', async () => {
  // As on the real server (T-14): that layer refused the link because it named its own ID.
  const { pool, calls } = assignDb();
  const result = await assignFleetTrip(withUuidPersistence(pool), { technicianId: OWNER, requestId: JOB, memberId: DRIVER, vehicleId: TRUCK });
  const insert = calls.find((call) => call.sql.startsWith('INSERT INTO fleet_trips'));
  assert.ok(isUuid(insert.params[0]));
  assert.equal(result.trip.id, insert.params[0], 'the answer carries the ID that was saved');
  assert.equal(insert.sql.match(/\?/g).length, insert.params.length);
});

test('driver links keep no hold on the driver, truck or job, which can be removed later', async () => {
  const { ensureModelRelationships } = await import('../models/constraints.js');
  const columns = (table, names) => names.map((column_name) => ({ table_name: table, column_name }));
  const { pool, calls } = fakeDb([
    [/information_schema\.columns/, [[...columns('fleet_trips', ['id', 'request_id', 'technician_id', 'member_id', 'vehicle_id']),
      ...columns('service_requests', ['id', 'technician_id']), ...columns('technicians', ['id']),
      ...columns('technician_team_members', ['id']), ...columns('technician_fleet_vehicles', ['id'])]]],
    [/information_schema\.key_column_usage/, [[]]],
    [/^ALTER TABLE/, [{}]],
  ]);
  await ensureModelRelationships(pool);
  const altered = calls.filter((call) => call.sql.startsWith('ALTER TABLE')).map((call) => call.sql);
  assert.equal(altered.length, 1);
  assert.match(altered[0], /`service_requests`/);
});

test('a driver or truck out on a job cannot be removed; one who is back can', async () => {
  const running = [{ id: 't1', request_id: JOB, member_id: DRIVER, vehicle_id: TRUCK }];
  const db = (trips) => fakeDb([[/FROM fleet_trips ft JOIN service_requests sr/, [trips]], [/^UPDATE service_requests SET assigned_/, [{ affectedRows: 1 }]]]);
  for (const [who, word] of [[{ memberId: DRIVER }, 'driver'], [{ vehicleId: TRUCK }, 'truck']]) {
    await assert.rejects(releaseFromFleetJobs(db(running).pool, { technicianId: OWNER, ...who }), (error) => error.statusCode === 409 && error.message.includes(word));
  }
  const { pool, calls } = db([]);
  await releaseFromFleetJobs(pool, { technicianId: OWNER, memberId: DRIVER });
  assert.deepEqual(calls.at(-1), { sql: 'UPDATE service_requests SET assigned_employee_id = NULL WHERE assigned_employee_id = ?', params: [DRIVER] });
});

test('a driver or truck already on a job, a wrong truck, or fleet mode off is refused', async () => {
  const cases = [
    [{ trips: [{ id: 't1', request_id: 'other', member_id: DRIVER, vehicle_id: 'x' }] }, 'driver_busy'],
    [{ trips: [{ id: 't1', request_id: 'other', member_id: 'y', vehicle_id: TRUCK }] }, 'vehicle_busy'],
    [{ vehicle: { vehicle_type: 'wheel-lift' } }, 'vehicle_mismatch'],
    [{ member: { status: 'offline' } }, 'driver_off'],
    [{ vehicle: { status: 'offline' } }, 'vehicle_off'],
    [{ job: { status: 'service_completed' } }, 'job_not_running'],
    [{ fleet: 0 }, 'fleet_off'],
  ];
  for (const [setup, code] of cases) {
    const { pool, calls } = assignDb(setup);
    await assert.rejects(assignFleetTrip(pool, { technicianId: OWNER, requestId: JOB, memberId: DRIVER, vehicleId: TRUCK }), (error) => {
      assert.equal(error.code, code);
      return true;
    });
    assert.ok(!calls.some((call) => call.sql.startsWith('INSERT INTO fleet_trips')), `${code}: no link made`);
  }
});

test('a link stops working once the job is finished, moved to someone else, or past its time', async () => {
  const live = { id: TRIP, request_id: JOB, technician_id: OWNER, status: 'active', expires_at: new Date('2026-12-09T22:00:00Z'), job_technician_id: OWNER, job_status: 'en_route_pickup' };
  const at = () => new Date('2026-12-09T12:00:00Z');
  const resolveWith = async (row) => {
    const { pool, calls } = fakeDb([
      [/FROM fleet_trips ft LEFT JOIN service_requests sr/, [row ? [row] : []]],
      [/^UPDATE fleet_trips SET status = 'ended'/, [{ affectedRows: 1 }]],
    ]);
    return { result: await resolveFleetTrip(pool, 'A'.repeat(32), { now: at }), calls };
  };
  assert.equal((await resolveWith(null)).result, null);
  assert.equal((await resolveWith(live)).result.trip.id, TRIP);
  assert.deepEqual((await resolveWith({ ...live, job_status: 'closed' })).result, { ended: true, reason: 'job_closed' });
  assert.deepEqual((await resolveWith({ ...live, job_technician_id: OTHER })).result, { ended: true, reason: 'reassigned' });
  assert.deepEqual((await resolveWith({ ...live, expires_at: new Date('2026-12-09T11:00:00Z') })).result, { ended: true, reason: 'expired' });
  assert.deepEqual((await resolveWith({ ...live, status: 'revoked', end_reason: 'owner' })).result, { ended: true, reason: 'owner' });
});

function memoryRedis() {
  const data = new Map();
  return {
    data,
    async get(key) { return data.get(key) ?? null; },
    async eval(_script, _keys, key, value) { data.set(key, value); return ['accepted', value]; },
    async set() { return 'OK'; },
  };
}

test('a driver\'s points are kept per job, and a customer sees them for that job only', async () => {
  const redis = memoryRedis();
  const store = createLiveTrackingStore(redis);
  await store.putIfNewer({ technicianId: OWNER, requestId: JOB, jobId: JOB, fleetTripId: TRIP, lat: 11.02, lng: 76.96, sequenceId: 1, recordedAtMs: 1 });
  assert.ok(redis.data.has(`live-tracking:fleet-trip:${JOB}`));
  assert.ok(!redis.data.has(`live-tracking:technician:${OWNER}`), 'the owner\'s own slot is untouched');
  assert.equal((await store.getForRequest(OWNER, JOB)).fleetTripId, TRIP);
  assert.equal(await store.getForRequest(OTHER, JOB), null);
});

test('a driver\'s point moves the truck, not the owner, and the owner\'s own phone is turned away', async () => {
  const now = Date.parse('2026-12-09T10:00:00Z');
  const published = [];
  const { pool, calls } = fakeDb([
    [/FROM service_requests WHERE id = \? AND technician_id = \?/, (_params, sql) => [[{ id: JOB, technician_id: OWNER, status: 'en_route_pickup', service_type: 'towing', fleet_trips_active: sql.includes('fleet_trips_active') ? 1 : undefined }]]],
    [/^INSERT INTO technician_location_history/, [{ affectedRows: 1 }]],
    [/^UPDATE fleet_trips SET last_location_at/, [{ affectedRows: 1 }]],
  ]);
  const store = createLiveTrackingStore(memoryRedis());
  store.claimHistorySample = async () => true;
  const ingestion = createLiveTrackingIngestion({ getPool: async () => pool, store, now: () => now, publish: (location) => published.push(location) });

  const trip = { id: TRIP, technician_id: OWNER, request_id: JOB };
  const point = { lat: 11.02, lng: 76.96, accuracy: 8, recordedAt: new Date(now - 1000).toISOString(), sequenceId: 5 };
  const result = await ingestion.ingestFleetTrip({ trip, payload: { version: 1, ...point }, source: 'fleet_driver_web' });
  assert.equal(result.ok, true);
  assert.equal(published[0].fleetTripId, TRIP);
  assert.equal(published[0].requestId, JOB);
  assert.ok(!calls.some((call) => /^UPDATE technicians/.test(call.sql)), 'the owner\'s yard location stays put');

  const own = await ingestion.ingest({ identity: { id: OWNER, role: 'technician' }, payload: { version: 1, technicianId: OWNER, jobId: JOB, ...point, sequenceId: 6 }, source: 'socket' });
  assert.deepEqual(own, { ok: false, code: 'DRIVER_TRACKING' });
});

test("in fleet mode the owner's own phone never moves a job, even before a driver is sent", async () => {
  const now = Date.parse('2026-12-09T10:00:00Z');
  const { pool } = fakeDb([
    [/FROM service_requests WHERE id = \? AND technician_id = \?/, [[{ id: JOB, technician_id: OWNER, status: 'accepted', service_type: 'towing', fleet_trips_active: 0, owner_fleet_dispatch: 1 }]]],
  ]);
  const ingestion = createLiveTrackingIngestion({ getPool: async () => pool, store: createLiveTrackingStore(memoryRedis()), now: () => now, publish: () => assert.fail('nothing is published') });
  const result = await ingestion.ingest({
    identity: { id: OWNER, role: 'technician' },
    payload: { version: 1, technicianId: OWNER, jobId: JOB, lat: 11.02, lng: 76.96, recordedAt: new Date(now - 1000).toISOString(), sequenceId: 3 },
    source: 'socket',
  });
  assert.deepEqual(result, { ok: false, code: 'DRIVER_TRACKING' });
});

test('the minute sweep tells an owner once when a driver goes quiet', async () => {
  const notified = [];
  let claims = 0;
  const { pool } = fakeDb([
    [/^UPDATE fleet_trips SET status = 'ended'/, [{ affectedRows: 0 }]],
    [/^UPDATE fleet_trips ft LEFT JOIN service_requests sr/, [{ affectedRows: 0 }]],
    [/quiet_alerted_at IS NULL AND LOWER/, [[{ id: TRIP, request_id: JOB, technician_id: OWNER, driver_name: 'Ravi', vehicle_number: 'TN 37 AB 1234' }, { id: 'second', request_id: 'j2', technician_id: OWNER, driver_name: 'Kumar' }]]],
    [/^UPDATE fleet_trips SET quiet_alerted_at = NOW\(3\)/, () => [{ affectedRows: claims++ === 0 ? 1 : 0 }]],
  ]);
  await sweepFleetTrips(pool, { notifyOwner: (id, data) => notified.push([id, data]) });
  assert.deepEqual(notified, [[OWNER, { requestId: JOB, tripId: TRIP, driverName: 'Ravi', vehicleNumber: 'TN 37 AB 1234' }]]);
});

test('fleet mode changes only between jobs, and needs a driver with a truck to turn on', async () => {
  const modeDb = ({ fleet = 0, running = 0, units = 1 } = {}) => fakeDb([
    [/^SELECT \* FROM technicians WHERE id = \? FOR UPDATE/, [[owner({ fleet_dispatch: fleet })]]],
    [/^SELECT id FROM service_requests WHERE technician_id = \?/, [Array.from({ length: running }, () => ({ id: 'j' }))]],
    [/COUNT\(\*\) AS units/, [[{ units }]]],
    [/^UPDATE technicians SET fleet_dispatch/, [{ affectedRows: 1 }]],
  ]);
  await assert.rejects(setFleetDispatch(modeDb({ running: 1 }).pool, { technicianId: OWNER, enabled: true }), { code: 'jobs_running' });
  await assert.rejects(setFleetDispatch(modeDb({ units: 0 }).pool, { technicianId: OWNER, enabled: true }), { code: 'no_ready_driver' });
  const on = modeDb();
  assert.deepEqual(await setFleetDispatch(on.pool, { technicianId: OWNER, enabled: true }), { fleetDispatch: true, changed: true });
  assert.ok(on.calls.some((call) => call.sql.startsWith('UPDATE technicians SET fleet_dispatch = 1, current_job_id = NULL')));
});

async function driverServer({ trip, job = {}, ingestFleetTrip, updateStatus }) {
  resetFleetTripsSchema();
  const card = { id: JOB, technician_id: OWNER, status: 'accepted', service_type: 'towing', payment_status: 'pending', contact_name: 'Anita', contact_phone: '+919811111111',
    location_lat: 11.0168, location_lng: 76.9558, address: 'Gandhipuram', drop_latitude: 11.03, drop_longitude: 76.97, drop_address: 'Peelamedu',
    owner_name: 'Sri Murugan Towing', member_name: 'Ravi', vehicle_number: 'TN 37 AB 1234', truck_type: 'flatbed',
    technician_estimated_earning: 900, ...job };
  const { pool, calls } = fakeDb([
    ...schemaRules,
    [/FROM fleet_trips ft LEFT JOIN service_requests sr/, () => [trip ? [trip] : []]],
    [/^UPDATE fleet_trips SET opened_at/, [{ affectedRows: 1 }]],
    [/^SELECT status, service_type, payment_status FROM service_requests/, () => [[card]]],
    [/^SELECT sr\.\*, u\.full_name AS user_name/, () => [[card]]],
  ]);
  const published = [];
  const app = express();
  app.use(express.json());
  app.use('/api/public/fleet-trips', createFleetDriverRouter({
    getPool: async () => pool,
    getRuntime: () => ({ ingestion: { ingestFleetTrip } }),
    publishAcceptedTracking: async (result) => { published.push(result); },
    updateStatus,
    limits: false,
  }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}/api/public/fleet-trips`;
  return { base, calls, published, card, close: () => new Promise((resolve) => server.close(resolve)) };
}

const TOKEN = 'T'.repeat(32);
const liveTrip = { id: TRIP, request_id: JOB, technician_id: OWNER, member_id: DRIVER, vehicle_id: TRUCK, status: 'active', expires_at: new Date(Date.now() + 3600_000), job_technician_id: OWNER, job_status: 'accepted' };
const auth = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' };

test('the driver\'s page needs the link, shows where to go and whom to call, and never the owner\'s pay', async () => {
  const server = await driverServer({ trip: liveTrip });
  try {
    assert.equal((await fetch(`${server.base}/current`)).status, 401);
    const response = await fetch(`${server.base}/current`, { headers: auth });
    assert.equal(response.status, 200);
    const view = await response.json();
    assert.equal(view.customer.phone, '+919811111111');
    assert.equal(view.pickup.address, 'Gandhipuram');
    assert.equal(view.drop.address, 'Peelamedu');
    assert.equal(view.vehicle.number, 'TN 37 AB 1234');
    assert.deepEqual(view.job.nextStep, { step: 'start', status: 'en_route_pickup' });
    assert.ok(!JSON.stringify(view).includes('900'), 'no earnings on the driver\'s page');
    assert.ok(server.calls.some((call) => call.sql.startsWith('UPDATE fleet_trips SET opened_at')));
  } finally { await server.close(); }

  const over = await driverServer({ trip: { ...liveTrip, status: 'ended', end_reason: 'job_closed' } });
  try {
    const response = await fetch(`${over.base}/current`, { headers: auth });
    assert.equal(response.status, 409);
    assert.equal((await response.json()).code, 'trip_over');
  } finally { await over.close(); }
});

test('a step is the next one only, and runs as the owner\'s own status change', async () => {
  const updates = [];
  const server = await driverServer({
    trip: liveTrip,
    updateStatus: async (req, res) => { updates.push([req.technicianId, req.params.id, req.body.status]); res.json({ success: true }); },
  });
  try {
    const skip = await fetch(`${server.base}/step`, { method: 'POST', headers: auth, body: JSON.stringify({ status: 'vehicle_loaded' }) });
    assert.equal(skip.status, 409);
    assert.deepEqual(updates, []);
    const ok = await fetch(`${server.base}/step`, { method: 'POST', headers: auth, body: JSON.stringify({ status: 'en_route_pickup' }) });
    assert.equal(ok.status, 200);
    assert.deepEqual(updates, [[OWNER, JOB, 'en_route_pickup']]);
  } finally { await server.close(); }
});

test('the app\'s background service and the web page both send points on the link', async () => {
  const received = [];
  const server = await driverServer({
    trip: { ...liveTrip, job_status: 'en_route_pickup' },
    ingestFleetTrip: async ({ trip, payload, source }) => { received.push({ trip, payload, source }); return { ok: true, location: { requestId: JOB }, request: { id: JOB } }; },
  });
  try {
    const point = { version: 1, lat: 11.02, lng: 76.96, recordedAt: new Date().toISOString(), sequenceId: 9 };
    const native = await fetch(`${server.base}/location`, { method: 'PATCH', headers: { ...auth, 'x-client-platform': 'android-background' }, body: JSON.stringify(point) });
    assert.equal(native.status, 200);
    const web = await fetch(`${server.base}/location`, { method: 'POST', headers: auth, body: JSON.stringify({ ...point, sequenceId: 10 }) });
    assert.equal(web.status, 200);
    assert.deepEqual(received.map((item) => [item.trip.id, item.source, item.payload.sequenceId]), [[TRIP, 'fleet_driver_app', 9], [TRIP, 'fleet_driver_web', 10]]);
    assert.equal(server.published.length, 2);
    assert.equal((await fetch(`${server.base}/location`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(point) })).status, 401);
  } finally { await server.close(); }
});

test('the admin monitor judges a fleet job by its driver\'s phone, never the owner\'s yard', async () => {
  const { applyFleetDriverPosition, fetchFleetTripsByRequest } = await import('../services/operationsCommandCenterService.js');
  const ownerJob = { request_id: JOB, technician_fleet_dispatch: 1, technician_lat: 10.9, technician_lng: 76.8, last_location_update: '2026-12-09T08:00:00Z' };
  const history = [
    { captured_at: new Date('2026-12-09T10:04:00Z'), latitude: 11.03, longitude: 76.97 },
    { captured_at: new Date('2026-12-09T09:00:00Z'), latitude: 10.9, longitude: 76.8 },
  ];

  // No driver sent: no truck position at all, so nothing is measured from the yard.
  assert.deepEqual(
    [applyFleetDriverPosition(ownerJob, undefined, history)].map((job) => [job.technician_lat, job.technician_lng, job.last_location_update]),
    [[null, null, null]]
  );
  // A driver on the way: their latest point after the link was sent, and their last time.
  const trip = { createdAt: new Date('2026-12-09T10:00:00Z'), lastLocationAt: new Date('2026-12-09T10:04:00Z') };
  const judged = applyFleetDriverPosition(ownerJob, trip, history);
  assert.deepEqual([judged.technician_lat, judged.technician_lng], [11.03, 76.97]);
  assert.equal(judged.last_location_update, trip.lastLocationAt);
  // Sent but never opened: the quiet time counts from when the link went out.
  assert.equal(applyFleetDriverPosition(ownerJob, { createdAt: trip.createdAt, lastLocationAt: null }, []).last_location_update, trip.createdAt);
  // A solo technician is judged exactly as before.
  const solo = { ...ownerJob, technician_fleet_dispatch: 0 };
  assert.equal(applyFleetDriverPosition(solo, trip, history), solo);

  const { pool } = fakeDb([
    [/FROM fleet_trips ft JOIN service_requests sr ON sr\.id = ft\.request_id AND sr\.technician_id = ft\.technician_id LEFT JOIN technician_team_members/, [[{ request_id: JOB, created_at: trip.createdAt, last_location_at: null, driver_name: 'Kumar S', driver_phone: '+919876500013', vehicle_number: 'TN37TR1002', company: 'Sri Murugan Towing', owner_phone: '+919876500000' }]]],
  ]);
  const trips = await fetchFleetTripsByRequest(pool, [JOB]);
  assert.deepEqual(trips.get(JOB), { driverName: 'Kumar S', driverPhone: '+919876500013', vehicleNumber: 'TN37TR1002', company: 'Sri Murugan Towing', ownerPhone: '+919876500000', createdAt: trip.createdAt, lastLocationAt: null });
  assert.equal((await fetchFleetTripsByRequest(pool, [])).size, 0);
});

// Fleet trips: a fleet owner sends one driver and one truck on a job, and the driver gets a link
// that needs no login. The link's secret is shown once; only its SHA-256 hash is stored.
import { createHash, randomBytes } from "node:crypto";

import { recordId } from "../models/identifiers.js";
import {
  countActiveJobs,
  countReadyFleetUnits,
  isActiveJobStatus,
  isFleetDispatchTechnician,
  isTerminalJobStatus,
} from "./technicianStateService.js";
import { evaluateTowTruckCapability, requiredTowTruckType } from "./towTruckCapability.js";
import { isTowingServiceType } from "./towingServiceType.js";
import { NO_TRUCK_NUMBER, truckNumber } from "./truckNumber.js";

export const TRIP_HOURS = 12;
export const QUIET_AFTER_MS = 2 * 60 * 1000;
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{32}$/;

// While the truck is on the road the customer is watching it, so a silent phone matters.
export const MOVING_STATUSES = Object.freeze(["en_route_pickup", "arrived_pickup", "vehicle_loaded", "enroute_drop", "arrived_drop", "en-route", "on-the-way", "arrived"]);
// The owner may hand a job to another driver until the work is done; after that only payment is left.
const REASSIGNABLE_STATUSES = new Set(["assigned", "accepted", "en_route_pickup", "arrived_pickup", "vehicle_loaded", "enroute_drop", "arrived_drop", "en-route", "on-the-way", "arrived", "service_started", "in_progress", "in-progress"]);

export class FleetTripError extends Error {
  constructor(code, message, statusCode = 409) {
    super(message);
    this.code = code;
    this.statusCode = statusCode;
  }
}

export function hashTripToken(token) {
  return createHash("sha256").update(String(token)).digest("hex");
}

export function newTripToken() {
  const token = randomBytes(24).toString("base64url");
  return { token, hash: hashTripToken(token) };
}

/** The trip pass from "Authorization: Bearer <token>", or null when it is missing or malformed. */
export function readTripToken(req) {
  const header = String(req.get?.("authorization") || req.headers?.authorization || "").trim();
  const match = /^Bearer\s+(.+)$/i.exec(header);
  const token = match ? match[1].trim() : "";
  return TOKEN_PATTERN.test(token) ? token : null;
}

const lower = (value) => String(value ?? "").trim().toLowerCase();
const text = (value) => {
  const trimmed = String(value ?? "").trim();
  return trimmed || null;
};
const point = (lat, lng) => {
  const la = Number(lat);
  const ln = Number(lng);
  return Number.isFinite(la) && Number.isFinite(ln) && !(la === 0 && ln === 0) ? { lat: la, lng: ln } : null;
};
const iso = (value) => {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
};

/**
 * The one thing the driver does next, as the status the technician app would send.
 * Towing follows its eight steps; other services go there, arrive, and finish.
 */
export function nextDriverStep(status, serviceType, paymentStatus) {
  const current = lower(status);
  const paid = ["paid", "completed"].includes(lower(paymentStatus));
  if (isTowingServiceType(serviceType)) {
    const flow = {
      accepted: { step: "start", status: "en_route_pickup" },
      en_route_pickup: { step: "reached", status: "arrived_pickup" },
      arrived_pickup: { step: "loaded", status: "vehicle_loaded" },
      vehicle_loaded: { step: "tow", status: "enroute_drop" },
      enroute_drop: { step: "reachedDrop", status: "arrived_drop" },
      arrived_drop: { step: "done", status: "service_completed" },
      service_completed: { step: "payment", status: "payment_pending" },
    };
    if (current === "payment_pending") return paid ? { step: "close", status: "closed" } : null;
    return flow[current] || null;
  }
  const flow = {
    accepted: { step: "start", status: "en-route" },
    "en-route": { step: "reached", status: "arrived" },
    "on-the-way": { step: "reached", status: "arrived" },
    arrived: { step: "done", status: "completed" },
  };
  return flow[current] || null;
}

/** Whether the driver's phone should be sending its location for this status. */
export function tracksLocation(status) {
  return MOVING_STATUSES.includes(lower(status));
}

function memberView(row) {
  return row ? { id: String(row.id), name: text(row.name) || "Driver", phone: text(row.phone) } : null;
}

function vehicleView(row) {
  return row ? { id: String(row.id), number: truckNumber(row.vehicle_number) || NO_TRUCK_NUMBER, type: text(row.vehicle_type) } : null;
}

async function inTransaction(pool, work) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const result = await work(conn);
    await conn.commit();
    return result;
  } catch (error) {
    try { await conn.rollback(); } catch { /* the connection already failed */ }
    throw error;
  } finally {
    conn.release();
  }
}

// Trips whose job is still running; a trip left "active" on a finished job counts as free.
const RUNNING_TRIP_SQL = `
  SELECT ft.id, ft.request_id, ft.member_id, ft.vehicle_id
  FROM fleet_trips ft
  JOIN service_requests sr ON sr.id = ft.request_id
  WHERE ft.technician_id = ? AND ft.status = 'active'
    AND LOWER(TRIM(COALESCE(sr.status, ''))) NOT IN ('completed', 'cancelled', 'rejected', 'paid', 'closed', 'expired')`;

/**
 * Before a driver or a truck is removed: refused while they are out on a job, and taken off the owner's
 * finished jobs, which would otherwise keep the database from removing them.
 */
export async function releaseFromFleetJobs(conn, { technicianId, memberId = null, vehicleId = null }) {
  const [running] = await conn.query(RUNNING_TRIP_SQL, [technicianId]);
  if (running.some((trip) => memberId ? String(trip.member_id) === String(memberId) : String(trip.vehicle_id) === String(vehicleId))) {
    throw new FleetTripError("on_a_job", `This ${memberId ? "driver" : "truck"} is on a job. Take the job back first.`, 409);
  }
  const column = memberId ? "assigned_employee_id" : "assigned_vehicle_id";
  await conn.execute(`UPDATE service_requests SET ${column} = NULL WHERE ${column} = ?`, [memberId || vehicleId]);
}

/** Removes one of the owner's trucks. Returns false when it is not theirs. */
export async function removeFleetTruck(conn, { technicianId, vehicleId }) {
  const [owned] = await conn.query("SELECT id FROM technician_fleet_vehicles WHERE id = ? AND technician_id = ?", [vehicleId, technicianId]);
  if (!owned.length) return false;
  await releaseFromFleetJobs(conn, { technicianId, vehicleId });
  await conn.execute("UPDATE technician_team_members SET assigned_vehicle_id = NULL WHERE technician_id = ? AND assigned_vehicle_id = ?", [technicianId, vehicleId]);
  await conn.execute("DELETE FROM technician_fleet_vehicles WHERE id = ? AND technician_id = ?", [vehicleId, technicianId]);
  return true;
}

/** Sends a driver and a truck on one of the owner's jobs. Any earlier link for the job stops working. */
export async function assignFleetTrip(pool, { technicianId, requestId, memberId, vehicleId, now = () => new Date() }) {
  const ownerId = recordId(technicianId);
  const jobId = recordId(requestId);
  const driverId = recordId(memberId);
  const truckId = recordId(vehicleId);
  if (!ownerId || !jobId || !driverId || !truckId) throw new FleetTripError("invalid_request", "Choose a driver and a truck.", 400);

  return inTransaction(pool, async (conn) => {
    const [owners] = await conn.query("SELECT * FROM technicians WHERE id = ? FOR UPDATE", [ownerId]);
    if (!isFleetDispatchTechnician(owners[0])) throw new FleetTripError("fleet_off", "Turn on \"My drivers do the jobs\" first.", 409);

    const [jobs] = await conn.query("SELECT * FROM service_requests WHERE id = ? AND technician_id = ? FOR UPDATE", [jobId, ownerId]);
    const job = jobs[0];
    if (!job) throw new FleetTripError("job_not_found", "This job is not yours.", 404);
    if (!REASSIGNABLE_STATUSES.has(lower(job.status))) {
      throw new FleetTripError("job_not_running", "This job can no longer go to a driver.", 409);
    }
    if (lower(job.status) === "assigned") throw new FleetTripError("acceptance_required", "Accept the job first.", 409);

    const [members] = await conn.query("SELECT * FROM technician_team_members WHERE id = ? AND technician_id = ? LIMIT 1", [driverId, ownerId]);
    const member = members[0];
    if (!member || lower(member.role) !== "driver") throw new FleetTripError("driver_not_found", "Choose one of your drivers.", 404);
    if (lower(member.status) !== "active") throw new FleetTripError("driver_off", `${text(member.name) || "This driver"} is off duty.`, 409);
    if (!text(member.phone)) throw new FleetTripError("driver_no_phone", `Add ${text(member.name) || "the driver"}'s phone number first.`, 409);

    const [vehicles] = await conn.query("SELECT * FROM technician_fleet_vehicles WHERE id = ? AND technician_id = ? LIMIT 1", [truckId, ownerId]);
    const vehicle = vehicles[0];
    if (!vehicle) throw new FleetTripError("vehicle_not_found", "Choose one of your trucks.", 404);
    if (lower(vehicle.status) === "offline") throw new FleetTripError("vehicle_off", `${truckNumber(vehicle.vehicle_number) || "This truck"} is off the road.`, 409);
    const capability = evaluateTowTruckCapability(requiredTowTruckType(job), [vehicle]);
    if (capability.code) throw new FleetTripError("vehicle_mismatch", capability.reason || "This truck cannot take this job.", 409);

    const [running] = await conn.query(`${RUNNING_TRIP_SQL} AND ft.request_id <> ? FOR UPDATE`, [ownerId, jobId]);
    if (running.some((trip) => String(trip.member_id) === String(member.id))) {
      throw new FleetTripError("driver_busy", `${text(member.name) || "This driver"} is on another job.`, 409);
    }
    if (running.some((trip) => String(trip.vehicle_id) === String(vehicle.id))) {
      throw new FleetTripError("vehicle_busy", `${truckNumber(vehicle.vehicle_number) || "This truck"} is on another job.`, 409);
    }

    await conn.query(
      "UPDATE fleet_trips SET status = 'replaced', ended_at = NOW(3), end_reason = 'replaced' WHERE request_id = ? AND status = 'active'",
      [jobId]
    );
    const { token, hash } = newTripToken();
    const createdAt = now();
    const expiresAt = new Date(createdAt.getTime() + TRIP_HOURS * 60 * 60 * 1000);
    // The database layer gives every new row its ID.
    const [saved] = await conn.query(
      `INSERT INTO fleet_trips (request_id, technician_id, member_id, vehicle_id, token_hash, status, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, 'active', ?, ?)`,
      [jobId, ownerId, String(member.id), String(vehicle.id), hash, createdAt, expiresAt]
    );
    await conn.query(
      "UPDATE service_requests SET assigned_employee_id = ?, assigned_vehicle_id = ?, updated_at = NOW() WHERE id = ?",
      [String(member.id), String(vehicle.id), jobId]
    );
    return {
      token,
      trip: { id: saved.insertId, requestId: String(jobId), createdAt: iso(createdAt), expiresAt: iso(expiresAt) },
      driver: memberView(member),
      vehicle: vehicleView(vehicle),
      job: { id: String(jobId), status: lower(job.status), userId: job.user_id ? String(job.user_id) : null },
    };
  });
}

/** The job leaves this owner: the driver's link stops working and the job forgets the driver and the truck. */
export async function endFleetTripsForJob(conn, requestId, reason = "reassigned") {
  await conn.query("UPDATE fleet_trips SET status = 'ended', ended_at = NOW(3), end_reason = ? WHERE request_id = ? AND status = 'active'", [reason, requestId]);
  await conn.query("UPDATE service_requests SET assigned_employee_id = NULL, assigned_vehicle_id = NULL WHERE id = ?", [requestId]);
}

/** Takes the job back from its driver: the link stops working. */
export async function cancelFleetTrip(pool, { technicianId, requestId }) {
  const ownerId = recordId(technicianId);
  const jobId = recordId(requestId);
  if (!ownerId || !jobId) throw new FleetTripError("invalid_request", "Unknown job.", 400);
  return inTransaction(pool, async (conn) => {
    const [jobs] = await conn.query("SELECT id, user_id FROM service_requests WHERE id = ? AND technician_id = ? FOR UPDATE", [jobId, ownerId]);
    if (!jobs[0]) throw new FleetTripError("job_not_found", "This job is not yours.", 404);
    const [result] = await conn.query(
      "UPDATE fleet_trips SET status = 'revoked', ended_at = NOW(3), end_reason = 'owner' WHERE request_id = ? AND technician_id = ? AND status = 'active'",
      [jobId, ownerId]
    );
    await conn.query("UPDATE service_requests SET assigned_employee_id = NULL, assigned_vehicle_id = NULL, updated_at = NOW() WHERE id = ?", [jobId]);
    return { cancelled: Number(result?.affectedRows) > 0, userId: jobs[0].user_id ? String(jobs[0].user_id) : null };
  });
}

/**
 * The trip behind a link, with its job. Returns { trip, job } while the link works,
 * { ended: true } once the job or the link is over, and null for a link that never existed.
 */
export async function resolveFleetTrip(pool, token, { now = () => new Date() } = {}) {
  if (!token) return null;
  const [rows] = await pool.query(
    `SELECT ft.*, sr.status AS job_status, sr.technician_id AS job_technician_id
     FROM fleet_trips ft
     LEFT JOIN service_requests sr ON sr.id = ft.request_id
     WHERE ft.token_hash = ?
     LIMIT 1`,
    [hashTripToken(token)]
  );
  const trip = rows[0];
  if (!trip) return null;
  if (trip.status !== "active") return { ended: true, reason: trip.end_reason || trip.status };
  const expired = new Date(trip.expires_at).getTime() <= now().getTime();
  const movedAway = String(trip.job_technician_id || "") !== String(trip.technician_id);
  const finished = isTerminalJobStatus(trip.job_status) || !isActiveJobStatus(trip.job_status);
  if (expired || movedAway || finished) {
    const reason = expired ? "expired" : movedAway ? "reassigned" : "job_closed";
    await pool.query(
      "UPDATE fleet_trips SET status = 'ended', ended_at = NOW(3), end_reason = ? WHERE id = ? AND status = 'active'",
      [reason, trip.id]
    );
    return { ended: true, reason };
  }
  return { trip, job: null };
}

/** Marks the first time the driver opened the link: the owner sees "Opened". */
export async function markTripOpened(pool, tripId) {
  await pool.query("UPDATE fleet_trips SET opened_at = COALESCE(opened_at, NOW(3)) WHERE id = ?", [tripId]);
}

function cashToCollect(job) {
  if (lower(job.payment_method) !== "cash" || ["paid", "completed"].includes(lower(job.payment_status))) return null;
  try {
    const intent = typeof job.cash_payment_intent === "string" ? JSON.parse(job.cash_payment_intent) : job.cash_payment_intent;
    const paise = Number(intent?.amountPaise);
    return Number.isSafeInteger(paise) && paise > 0 ? paise / 100 : null;
  } catch {
    return null;
  }
}

/** What the driver's page shows: where to go, whom to call, and the next step. Nothing about pay or the owner's money. */
export async function driverTripView(pool, trip) {
  const [rows] = await pool.query(
    `SELECT sr.*, u.full_name AS user_name, u.phone AS user_phone,
            t.name AS owner_name, t.phone AS owner_phone,
            m.name AS member_name, m.phone AS member_phone,
            v.vehicle_number, v.vehicle_type AS truck_type
     FROM service_requests sr
     LEFT JOIN users u ON u.id = sr.user_id
     LEFT JOIN technicians t ON t.id = sr.technician_id
     LEFT JOIN technician_team_members m ON m.id = ?
     LEFT JOIN technician_fleet_vehicles v ON v.id = ?
     WHERE sr.id = ?
     LIMIT 1`,
    [trip.member_id, trip.vehicle_id, trip.request_id]
  );
  const job = rows[0];
  if (!job) return null;
  const status = lower(job.status);
  const towing = isTowingServiceType(job.service_type);
  const next = nextDriverStep(status, job.service_type, job.payment_status);
  return {
    trip: { id: String(trip.id), expiresAt: iso(trip.expires_at) },
    job: {
      id: String(job.id),
      status,
      serviceType: text(job.service_type),
      vehicleType: text(job.vehicle_type),
      vehicleModel: text(job.vehicle_model) || text(job.vehicle_brand),
      towing,
      tracking: tracksLocation(status) || status === "accepted",
      nextStep: next,
      paid: ["paid", "completed"].includes(lower(job.payment_status)),
      cashToCollect: cashToCollect(job),
    },
    customer: {
      name: text(job.contact_name) || text(job.user_name) || "Customer",
      phone: text(job.contact_phone) || text(job.user_phone),
    },
    pickup: { ...point(job.location_lat, job.location_lng), address: text(job.address) },
    drop: towing ? { ...point(job.drop_latitude, job.drop_longitude), address: text(job.drop_address) } : null,
    driver: { name: text(job.member_name) || "Driver" },
    vehicle: { number: truckNumber(job.vehicle_number), type: text(job.truck_type) },
    owner: { name: text(job.owner_name), phone: text(job.owner_phone) },
  };
}

/**
 * The owner's board: whether fleet mode is on, each driver and truck, and every running job
 * with who carries it and where they were last seen.
 */
export async function fleetBoard(pool, { technicianId, store = null, now = () => Date.now() }) {
  const ownerId = recordId(technicianId);
  const [owners] = await pool.query("SELECT * FROM technicians WHERE id = ? LIMIT 1", [ownerId]);
  const owner = owners[0];
  if (!owner) throw new FleetTripError("technician_not_found", "Technician not found.", 404);
  const [members] = await pool.query(
    "SELECT * FROM technician_team_members WHERE technician_id = ? ORDER BY name ASC",
    [ownerId]
  );
  const [vehicles] = await pool.query(
    "SELECT * FROM technician_fleet_vehicles WHERE technician_id = ? ORDER BY vehicle_number ASC",
    [ownerId]
  );
  const [jobs] = await pool.query(
    `SELECT sr.*, ft.id AS trip_id, ft.member_id AS trip_member_id, ft.vehicle_id AS trip_vehicle_id,
            ft.created_at AS trip_created_at, ft.opened_at AS trip_opened_at, ft.last_location_at AS trip_last_location_at
     FROM service_requests sr
     LEFT JOIN fleet_trips ft ON ft.request_id = sr.id AND ft.technician_id = sr.technician_id AND ft.status = 'active'
     WHERE sr.technician_id = ?
       AND LOWER(TRIM(COALESCE(sr.status, ''))) IN ('assigned', 'accepted', 'en_route_pickup', 'arrived_pickup', 'vehicle_loaded', 'enroute_drop', 'arrived_drop', 'service_completed', 'payment_pending', 'awaiting_payment', 'en-route', 'on-the-way', 'arrived', 'service_started', 'in_progress', 'in-progress', 'processing')
     ORDER BY sr.created_at ASC`,
    [ownerId]
  );

  const memberById = new Map(members.map((row) => [String(row.id), row]));
  const vehicleById = new Map(vehicles.map((row) => [String(row.id), row]));
  const busyMembers = new Map();
  const busyVehicles = new Map();
  const nowMs = now();

  const jobViews = [];
  for (const job of jobs) {
    const status = lower(job.status);
    let trip = null;
    if (job.trip_id) {
      const member = memberById.get(String(job.trip_member_id));
      const vehicle = vehicleById.get(String(job.trip_vehicle_id));
      busyMembers.set(String(job.trip_member_id), String(job.id));
      busyVehicles.set(String(job.trip_vehicle_id), String(job.id));
      let location = null;
      if (store?.getForFleetTrip) {
        try {
          const live = await store.getForFleetTrip(String(job.id));
          if (live) location = { lat: live.lat, lng: live.lng, heading: live.heading ?? null, recordedAt: live.recordedAt };
        } catch { /* the board still shows the job without a live point */ }
      }
      const seenAt = location?.recordedAt || iso(job.trip_last_location_at);
      const seenMs = seenAt ? Date.parse(seenAt) : null;
      trip = {
        id: String(job.trip_id),
        driver: memberView(member),
        vehicle: vehicleView(vehicle),
        sentAt: iso(job.trip_created_at),
        openedAt: iso(job.trip_opened_at),
        lastSeenAt: seenAt,
        quiet: tracksLocation(status) && (seenMs == null ? nowMs - Date.parse(iso(job.trip_created_at) || 0) > QUIET_AFTER_MS : nowMs - seenMs > QUIET_AFTER_MS),
        location,
      };
    }
    jobViews.push({
      id: String(job.id),
      status,
      serviceType: text(job.service_type),
      vehicleType: text(job.vehicle_type),
      towing: isTowingServiceType(job.service_type),
      customerName: text(job.contact_name) || "Customer",
      address: text(job.address),
      pickup: point(job.location_lat, job.location_lng),
      dropAddress: text(job.drop_address),
      acceptedAt: iso(job.accepted_time),
      paymentStatus: lower(job.payment_status) || null,
      paymentMethod: lower(job.payment_method) || null,
      cashPaymentIntent: job.cash_payment_intent ?? null,
      canAssign: REASSIGNABLE_STATUSES.has(status) && status !== "assigned",
      trip,
    });
  }

  const vehicleViews = vehicles.map((row) => ({
    ...vehicleView(row),
    status: lower(row.status) || "available",
    busyWith: busyVehicles.get(String(row.id)) || null,
  }));
  const driverViews = members
    .filter((row) => lower(row.role) === "driver")
    .map((row) => {
      const truck = row.assigned_vehicle_id ? vehicleById.get(String(row.assigned_vehicle_id)) : null;
      return {
        ...memberView(row),
        status: lower(row.status) || "active",
        vehicle: truck ? vehicleView(truck) : null,
        busyWith: busyMembers.get(String(row.id)) || null,
      };
    });

  const readyUnits = await countReadyFleetUnits(pool, ownerId);
  const running = await countActiveJobs(pool, ownerId);
  return {
    fleetDispatch: isFleetDispatchTechnician(owner),
    readyUnits,
    runningJobs: running,
    freeUnits: Math.max(0, readyUnits - running),
    drivers: driverViews,
    vehicles: vehicleViews,
    jobs: jobViews,
  };
}

/** Turns "My drivers do the jobs" on or off. Only between jobs, so no job is left without its owner. */
export async function setFleetDispatch(pool, { technicianId, enabled }) {
  const ownerId = recordId(technicianId);
  return inTransaction(pool, async (conn) => {
    const [owners] = await conn.query("SELECT * FROM technicians WHERE id = ? FOR UPDATE", [ownerId]);
    const owner = owners[0];
    if (!owner) throw new FleetTripError("technician_not_found", "Technician not found.", 404);
    if (isFleetDispatchTechnician(owner) === Boolean(enabled)) return { fleetDispatch: Boolean(enabled), changed: false };
    if (await countActiveJobs(conn, ownerId, { lock: true })) {
      throw new FleetTripError("jobs_running", "Finish your running jobs first.", 409);
    }
    if (enabled && (await countReadyFleetUnits(conn, ownerId)) < 1) {
      throw new FleetTripError("no_ready_driver", "Add a driver and give them a truck first.", 409);
    }
    await conn.query(
      enabled
        ? "UPDATE technicians SET fleet_dispatch = 1, current_job_id = NULL WHERE id = ?"
        : "UPDATE technicians SET fleet_dispatch = 0 WHERE id = ?",
      [ownerId]
    );
    return { fleetDispatch: Boolean(enabled), changed: true };
  });
}

/**
 * Once a minute: links past their time stop working, and an owner hears once when a driver's
 * phone has been quiet for two minutes while the customer is watching the truck.
 */
export async function sweepFleetTrips(pool, { notifyOwner = () => {} } = {}) {
  await pool.query("UPDATE fleet_trips SET status = 'ended', ended_at = NOW(3), end_reason = 'expired' WHERE status = 'active' AND expires_at <= NOW(3)");
  // A link whose job finished, was cancelled, or went to someone else stops working.
  await pool.query(
    `UPDATE fleet_trips ft
     LEFT JOIN service_requests sr ON sr.id = ft.request_id
     SET ft.status = 'ended', ft.ended_at = NOW(3), ft.end_reason = 'job_closed'
     WHERE ft.status = 'active'
       AND (sr.id IS NULL OR sr.technician_id IS NULL OR sr.technician_id <> ft.technician_id
         OR LOWER(TRIM(COALESCE(sr.status, ''))) IN ('pending', 'completed', 'cancelled', 'rejected', 'paid', 'closed', 'expired'))`
  );
  const placeholders = MOVING_STATUSES.map(() => "?").join(", ");
  const [quiet] = await pool.query(
    `SELECT ft.id, ft.request_id, ft.technician_id, m.name AS driver_name, v.vehicle_number
     FROM fleet_trips ft
     JOIN service_requests sr ON sr.id = ft.request_id AND sr.technician_id = ft.technician_id
     LEFT JOIN technician_team_members m ON m.id = ft.member_id
     LEFT JOIN technician_fleet_vehicles v ON v.id = ft.vehicle_id
     WHERE ft.status = 'active' AND ft.quiet_alerted_at IS NULL
       AND LOWER(TRIM(COALESCE(sr.status, ''))) IN (${placeholders})
       AND COALESCE(ft.last_location_at, ft.created_at) < NOW(3) - INTERVAL 2 MINUTE`,
    [...MOVING_STATUSES]
  );
  for (const row of quiet) {
    const [claimed] = await pool.query(
      "UPDATE fleet_trips SET quiet_alerted_at = NOW(3) WHERE id = ? AND quiet_alerted_at IS NULL",
      [row.id]
    );
    if (Number(claimed?.affectedRows) !== 1) continue;
    notifyOwner(String(row.technician_id), {
      requestId: String(row.request_id),
      tripId: String(row.id),
      driverName: text(row.driver_name) || "Your driver",
      vehicleNumber: truckNumber(row.vehicle_number),
    });
  }
  return quiet.length;
}

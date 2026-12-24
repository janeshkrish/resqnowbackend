import { recordId } from "../models/identifiers.js";
import { retryOnDeadlock } from "./deadlockRetry.js";
import { requiredTowTruckType, evaluateTowTruckCapability } from "./towTruckCapability.js";
import { getVehicleServicePolicy, evaluateVehicleServiceSupport, loadChargingServiceProfiles } from './vehicleServiceCompatibility.js';

const ACTIVE_JOB_STATUSES = new Set([
  "assigned",
  "accepted",
  "processing",
  "service_started",
  "on-the-way",
  "en-route",
  "arrived",
  "in_progress",
  "in-progress",
  "awaiting_payment",
  "payment_pending",
  "en_route_pickup",
  "arrived_pickup",
  "vehicle_loaded",
  "enroute_drop",
  "arrived_drop",
  "service_completed",
]);

const TERMINAL_JOB_STATUSES = new Set([
  "completed",
  "cancelled",
  "rejected",
  "paid",
  "closed",
  "expired",
]);

function normalizeStatus(status) {
  return String(status || "").trim().toLowerCase();
}

function toPositiveInt(value) {
  return recordId(value);
}

export function isActiveJobStatus(status) {
  return ACTIVE_JOB_STATUSES.has(normalizeStatus(status));
}

export function isTerminalJobStatus(status) {
  return TERMINAL_JOB_STATUSES.has(normalizeStatus(status));
}

/** A fleet owner's drivers do the jobs: the account takes one job per ready driver. */
export function isFleetDispatchTechnician(technician) {
  return Number(technician?.fleet_dispatch) === 1;
}

// A ready driver is on duty and has a truck of the same owner that is not off the road.
export async function countReadyFleetUnits(connOrPool, technicianId) {
  const [rows] = await connOrPool.query(
    `SELECT COUNT(*) AS units
     FROM technician_team_members m
     JOIN technician_fleet_vehicles v ON v.id = m.assigned_vehicle_id AND v.technician_id = m.technician_id
     WHERE m.technician_id = ? AND LOWER(COALESCE(m.role, '')) = 'driver' AND LOWER(COALESCE(m.status, '')) = 'active'
       AND LOWER(COALESCE(v.status, 'available')) <> 'offline'`,
    [technicianId]
  );
  return Number(rows?.[0]?.units) || 0;
}

export async function countActiveJobs(connOrPool, technicianId, { exceptRequestId = null, lock = false } = {}) {
  const [rows] = await connOrPool.query(
    `SELECT id FROM service_requests
     WHERE technician_id = ?${exceptRequestId ? " AND id <> ?" : ""}
       AND LOWER(TRIM(COALESCE(status, ''))) IN (${[...ACTIVE_JOB_STATUSES].map(() => "?").join(",")})${lock ? " FOR UPDATE" : ""}`,
    [technicianId, ...(exceptRequestId ? [exceptRequestId] : []), ...ACTIVE_JOB_STATUSES]
  );
  return rows.length;
}

/** Adds fleet_spare_units to each fleet owner's row: ready drivers not on a job. Others are left as they are. */
export async function attachFleetSpareUnits(connOrPool, technicians = []) {
  const fleetOwners = technicians.filter(isFleetDispatchTechnician);
  if (!fleetOwners.length) return technicians;
  const spare = new Map();
  for (const owner of fleetOwners) {
    const units = await countReadyFleetUnits(connOrPool, owner.id);
    const running = await countActiveJobs(connOrPool, owner.id);
    spare.set(String(owner.id), Math.max(0, units - running));
  }
  return technicians.map((tech) => (spare.has(String(tech.id)) ? { ...tech, fleet_spare_units: spare.get(String(tech.id)) } : tech));
}

export class JobOwnershipError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
    this.statusCode = 409;
  }
}

/** Runs again when the database stops it because of another booking saved at the same moment (T-26). */
export const createRequestWithReservation = (...args) => retryOnDeadlock(() => saveRequestWithReservation(...args));

async function saveRequestWithReservation(pool, sql, values, technicianId, { beforeInsert, afterReserve } = {}) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    if (beforeInsert) await beforeInsert(conn);
    // Lock capacity before inserting an assigned row. Competing direct bookings
    // must not hold each other's new request rows while waiting for this lock.
    if (technicianId) {
      await conn.query("SELECT id FROM technicians WHERE id = ? FOR UPDATE", [technicianId]);
    }
    const [result] = await conn.execute(sql, values);
    if (technicianId) await markTechnicianReserved(conn, technicianId, result.insertId);
    if (afterReserve) await afterReserve(conn, result);
    await conn.commit();
    return result;
  } catch (error) {
    await conn.rollback();
    throw error;
  } finally { conn.release(); }
}

// Call only on the connection used for the assignment transaction. The technician
// row is the serialization point for all requests competing for this capacity.
export async function markTechnicianReserved(connOrPool, technicianId, requestId, { alreadyOwned = false, request = null } = {}) {
  const techId = recordId(technicianId);
  const jobId = recordId(requestId);
  if (!techId || !jobId) return false;

  const [rows] = await connOrPool.query("SELECT * FROM technicians WHERE id = ? FOR UPDATE", [techId]);
  const technician = rows[0];
  if (!technician) throw new JobOwnershipError("technician_not_found", "Technician not found.");
  const fleet = isFleetDispatchTechnician(technician);
  const pointer = fleet ? null : recordId(technician.current_job_id);
  if (pointer && pointer !== jobId) {
    throw new JobOwnershipError("technician_busy", "You already have another active job.");
  }
  if (fleet) {
    // The owner row is locked above, so two offers cannot both take the last free driver.
    const job = request || (await connOrPool.query("SELECT * FROM service_requests WHERE id = ? LIMIT 1", [jobId]))[0][0];
    request = job;
    const ownedAndRunning = alreadyOwned && recordId(job?.technician_id) === techId && isActiveJobStatus(job?.status);
    if (!ownedAndRunning) {
      const running = await countActiveJobs(connOrPool, techId, { exceptRequestId: jobId, lock: true });
      const units = await countReadyFleetUnits(connOrPool, techId);
      if (running >= units) {
        throw new JobOwnershipError("technician_busy", units ? "All your drivers are on jobs." : "Add a driver with a truck to take fleet jobs.");
      }
    }
  } else {
    // Use a current locking read: an earlier pricing query may have established a
    // repeatable-read snapshot before a competing reservation committed.
    const [activeJobs] = await connOrPool.query(
      `SELECT id FROM service_requests
       WHERE technician_id = ? AND id <> ?
         AND LOWER(TRIM(COALESCE(status, ''))) IN (${[...ACTIVE_JOB_STATUSES].map(() => "?").join(",")})
       LIMIT 1 FOR UPDATE`,
      [techId, jobId, ...ACTIVE_JOB_STATUSES]
    );
    if (activeJobs.length) throw new JobOwnershipError("technician_busy", "You already have another active job.");
  }
  if (!alreadyOwned && pointer !== jobId && (
    normalizeStatus(technician.status) !== "approved" || !Number(technician.is_active) || !Number(technician.is_available)
  )) {
    throw new JobOwnershipError("technician_unavailable", "Technician is not currently available.");
  }

  // Every assignment path shares this gate, including direct bookings and admin assignment.
  const job = request || (await connOrPool.query("SELECT * FROM service_requests WHERE id = ? LIMIT 1", [jobId]))[0][0];
  const requiredType = requiredTowTruckType(job);
  const continuingOwnedJob = alreadyOwned && recordId(job?.technician_id) === techId &&
    isActiveJobStatus(job?.status) && normalizeStatus(job?.status) !== "assigned";
  const vehiclePolicy = getVehicleServicePolicy(job);
  if (!continuingOwnedJob && (vehiclePolicy.family === 'ev' || vehiclePolicy.invalidCode)) {
    const [profile] = await loadChargingServiceProfiles(connOrPool, job, [technician]);
    const support = evaluateVehicleServiceSupport(job, profile);
    if (!support.eligible) throw new JobOwnershipError(support.code, 'This technician does not support this vehicle and service combination.');
  }
  if (requiredType !== null && !continuingOwnedJob) {
    const [fleet] = await connOrPool.query(
      "SELECT vehicle_type, status FROM technician_fleet_vehicles WHERE technician_id = ? ORDER BY id FOR UPDATE",
      [techId]
    );
    const capability = evaluateTowTruckCapability(requiredType, fleet);
    if (capability.code) throw new JobOwnershipError(capability.code, capability.reason);
  }

  // A fleet owner stays on duty while drivers are free: no one-job pointer, no busy flag.
  if (fleet) return true;

  const [result] = await connOrPool.query(
    `UPDATE technicians
     SET is_available = FALSE,
         current_job_id = ?
     WHERE id = ? AND (current_job_id IS NULL OR current_job_id = ?)`,
    [jobId, techId, jobId]
  );
  if (Number(result.affectedRows) !== 1) throw new JobOwnershipError("technician_busy", "You already have another active job.");
  return true;
}

export async function releaseTechnicianAvailability(connOrPool, technicianId, requestId = null) {
  const techId = recordId(technicianId);
  if (!techId) return false;

  const jobId = recordId(requestId);
  if (jobId) {
    await connOrPool.query(
      "UPDATE technicians SET current_job_id = NULL WHERE id = ? AND current_job_id = ?",
      [techId, jobId]
    );
    await connOrPool.query(
      `UPDATE technicians
       SET is_available = CASE
         WHEN is_active = TRUE AND LOWER(COALESCE(status, '')) = 'approved' AND current_job_id IS NULL
           AND NOT EXISTS (
             SELECT 1 FROM service_requests sr WHERE sr.technician_id = technicians.id
               AND sr.id <> ? AND LOWER(TRIM(COALESCE(sr.status, ''))) IN (${[...ACTIVE_JOB_STATUSES].map(() => "?").join(",")})
           ) THEN TRUE
         ELSE FALSE
       END
       WHERE id = ? AND COALESCE(fleet_dispatch, 0) = 0`,
      [jobId, ...ACTIVE_JOB_STATUSES, techId]
    );
    return true;
  }

  // An event without a request ID cannot safely release an owner's reservation.
  return false;
}

// The app reports a position every 5 seconds. While the technician waits for work, save it only
// after a real move (about 30 m) or once a minute, so many waiting phones do not flood the database.
const WAITING_LOCATION_MIN_MOVE_DEGREES = 0.0003;
const WAITING_LOCATION_MAX_AGE_MS = 60_000;

/** The position dispatch measures from for a technician with no job. True when it was saved. */
export async function saveWaitingTechnicianLocation(connOrPool, technicianId, { lat, lng }, now = new Date()) {
  const techId = recordId(technicianId);
  if (!techId) return false;
  const [result] = await connOrPool.query(
    `UPDATE technicians
     SET latitude = ?, longitude = ?, current_lat = ?, current_lng = ?, last_location_update = ?
     WHERE id = ? AND (
       latitude IS NULL OR longitude IS NULL OR ABS(latitude - ?) > ? OR ABS(longitude - ?) > ?
       OR last_location_update IS NULL OR last_location_update < ?
     )`,
    [lat, lng, lat, lng, now, techId, lat, WAITING_LOCATION_MIN_MOVE_DEGREES, lng, WAITING_LOCATION_MIN_MOVE_DEGREES,
      new Date(now.getTime() - WAITING_LOCATION_MAX_AGE_MS)]
  );
  return Number(result?.affectedRows) === 1;
}

export async function reconcileTechnicianAvailability(connOrPool) {
  await connOrPool.query(
    `UPDATE technicians t
     LEFT JOIN (
       SELECT technician_id, id AS active_request_id FROM (
       SELECT sr.technician_id, sr.id, ROW_NUMBER() OVER (PARTITION BY sr.technician_id ORDER BY sr.created_at DESC, sr.id DESC) AS uuid_rank
       FROM service_requests sr
       WHERE sr.technician_id IS NOT NULL
         AND LOWER(COALESCE(sr.status, '')) IN (
           'assigned',
           'accepted',
           'processing',
           'service_started',
           'on-the-way',
           'en-route',
           'arrived',
           'in_progress',
           'in-progress',
           'awaiting_payment',
           'payment_pending',
           'en_route_pickup',
           'arrived_pickup',
           'vehicle_loaded',
           'enroute_drop',
           'arrived_drop',
           'service_completed'
         )
       ) ranked_requests WHERE uuid_rank = 1
     ) active ON active.technician_id = t.id
     SET t.current_job_id = CASE WHEN COALESCE(t.fleet_dispatch, 0) = 1 THEN NULL ELSE active.active_request_id END,
         t.is_available = CASE
           WHEN COALESCE(t.fleet_dispatch, 0) = 1 THEN t.is_available
           WHEN LOWER(COALESCE(t.status, '')) = 'approved'
                AND t.is_active = TRUE
                AND active.active_request_id IS NULL THEN TRUE
           ELSE FALSE
         END`
  );
}

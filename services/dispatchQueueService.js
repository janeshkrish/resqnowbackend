import { recordId, shortId } from "../models/identifiers.js";
import IORedis from "ioredis";
import { Queue, QueueEvents, Worker } from "bullmq";
import { getPool } from "../db.js";
import { jobDispatchService } from "./jobDispatchService.js";
import { socketService } from "./socket.js";
import { isTowingServiceType } from "./towingServiceType.js";
import { createPricedDispatchOffer, dispatchOfferPricingFields } from "./dispatchOfferService.js";
import { buildTechnicianJobDetails } from "./technicianJobDetails.js";
import { raiseAdminAlert } from "./adminAlerts.js";

export const DISPATCH_QUEUE_NAME = "job-dispatch-queue";
const NEW_JOB_EVENT = "new-job";
const DISPATCH_TIMEOUT_EVENT = "dispatch-timeout";
const LATE_JOIN_EVENT = "late-join";

// Mostly waiting for the database and the route service, so many bookings can be handled together.
const DISPATCH_WORKER_CONCURRENCY = Math.max(1, Number(process.env.DISPATCH_WORKER_CONCURRENCY || 16));
// 25 s: long enough to stop or take out the phone. A technician who taps Reject doesn't use it up.
const DISPATCH_OFFER_TIMEOUT_MS = Math.max(1000, Number(process.env.DISPATCH_OFFER_TIMEOUT_MS || 25000));
const DISPATCH_RETRY_DELAY_MS = Math.max(500, Number(process.env.DISPATCH_RETRY_DELAY_MS || 1500));
// expires_at keeps whole seconds and is compared with the database's clock, so the timeout job
// waits a little longer than the offer. Otherwise it can run just before the offer expires.
const DISPATCH_EXPIRY_GRACE_MS = 1000;
const DISPATCH_MAX_RETRIES = Math.max(1, Number(process.env.DISPATCH_MAX_RETRIES || 40));
// A technician who lets the offer run out is asked again while the customer waits, up to this many times (T-40).
const DISPATCH_ASK_TIMES = Math.max(1, Number(process.env.DISPATCH_ASK_TIMES || 3));
// Asking again takes as long as this many tries. It uses them up, so the customer's whole wait stays about the same.
const ASK_AGAIN_TRIES = Math.max(1, Math.round(DISPATCH_OFFER_TIMEOUT_MS / DISPATCH_RETRY_DELAY_MS));
// How many technicians one round of offers reaches at once, nearest first (#42).
const DISPATCH_BROADCAST_LIMIT = Math.max(1, Number(process.env.DISPATCH_BROADCAST_LIMIT || 25));
const DISPATCH_REDIS_CONNECT_TIMEOUT_MS = Math.max(
  500,
  Number(process.env.DISPATCH_REDIS_CONNECT_TIMEOUT_MS || 5000)
);
const DISPATCH_RECOVERY_WINDOW_MINUTES = Math.max(
  1,
  Number(process.env.DISPATCH_RECOVERY_WINDOW_MINUTES || 30)
);
const DISPATCH_RECOVERY_LIMIT = Math.max(
  1,
  Number(process.env.DISPATCH_RECOVERY_LIMIT || 100)
);
const DEFAULT_CUSTOMER_NAME = "Customer";

// Shown read-only on the admin Settings page; set through the server environment.
export function getDispatchSettings() {
  return {
    offerTimeoutSeconds: Math.round(DISPATCH_OFFER_TIMEOUT_MS / 1000),
    retryDelaySeconds: Math.round(DISPATCH_RETRY_DELAY_MS / 100) / 10,
    maxRetries: DISPATCH_MAX_RETRIES,
    recoveryWindowMinutes: DISPATCH_RECOVERY_WINDOW_MINUTES,
  };
}

let queue = null;
let worker = null;
let queueEvents = null;

let producerConnection = null;
let workerConnection = null;
let eventsConnection = null;
let lateJoinTimer = null;

// Set in the API when matching runs in a process of its own (services/dispatchWorkerProcess.js): how that process is doing.
let workerProcess = () => null;
export function useDispatchWorkerProcess(status) {
  workerProcess = status;
}

// Booking recovery sweep (every 15 s): when it started and last finished a run. /ready uses
// it as the dispatch heartbeat (#29), since the queue worker itself is idle between jobs.
const bookingSweep = { startedAt: 0, lastRunAt: 0 };
// Queue jobs that failed for good since this process started; /ready shows them (#38).
const queueFailures = { count: 0, lastAt: 0 };

// Fix #38: BullMQ refuses a custom job ID that contains ":" ("Custom Id cannot contain :"), and
// silently ignores one it has already seen, finished jobs included. Every ID is built here.
export function queueJobId(...parts) {
  return parts.join("-");
}

function redisUrl() {
  return String(process.env.REDIS_URL || "").trim();
}

export function isDispatchQueueEnabled() {
  return Boolean(redisUrl());
}

function createRedisConnection(label, options = {}) {
  const url = redisUrl();
  const failFast = options.failFast === true;
  const connection = new IORedis(url, {
    maxRetriesPerRequest: failFast ? 1 : null,
    enableReadyCheck: false,
    lazyConnect: true,
    connectTimeout: DISPATCH_REDIS_CONNECT_TIMEOUT_MS,
    connectionName: `resqnow_${label}`,
    ...(failFast && {
      retryStrategy: (attempt) => (attempt <= 1 ? 250 : null),
    }),
  });

  connection.on("connect", () => {
    console.log(`[Dispatch Queue] Redis connected (${label}).`);
  });
  connection.on("ready", () => {
    console.log(`[Dispatch Queue] Redis ready (${label}).`);
  });
  connection.on("error", (error) => {
    console.error(`[Dispatch Queue] Redis error (${label}):`, error?.message || error);
  });
  connection.on("close", () => {
    console.warn(`[Dispatch Queue] Redis connection closed (${label}).`);
  });
  return connection;
}

// The producer connection is fail-fast (one retry), so a Redis outage of even half a second
// leaves it closed for good ("end"). Before #29 every later enqueue failed until a redeploy.
// Drop it, and the queue built on it, so the next use connects again.
function dropEndedProducer() {
  if (!producerConnection || producerConnection.status !== "end") return;
  const staleQueue = queue;
  queue = null;
  producerConnection = null;
  console.warn("[Dispatch Queue] Redis producer connection had closed; reconnecting.");
  if (staleQueue) void Promise.resolve().then(() => staleQueue.close()).catch(() => {});
}

async function getProducerConnection() {
  dropEndedProducer();
  if (producerConnection) return producerConnection;
  const connection = createRedisConnection("dispatch_producer", { failFast: true });
  producerConnection = connection;
  try {
    await connection.connect();
    return connection;
  } catch (error) {
    if (producerConnection === connection) {
      producerConnection = null;
    }
    connection.disconnect();
    throw error;
  }
}

async function getWorkerConnection() {
  if (workerConnection) return workerConnection;
  workerConnection = createRedisConnection("dispatch_worker");
  await workerConnection.connect();
  return workerConnection;
}

async function getEventsConnection() {
  if (eventsConnection) return eventsConnection;
  eventsConnection = createRedisConnection("dispatch_events");
  await eventsConnection.connect();
  return eventsConnection;
}

async function getDispatchQueue() {
  if (!isDispatchQueueEnabled()) return null;
  dropEndedProducer();
  if (queue) return queue;

  console.log(`[Dispatch Queue] Creating queue instance (${DISPATCH_QUEUE_NAME}).`);
  queue = new Queue(DISPATCH_QUEUE_NAME, {
    connection: await getProducerConnection(),
    defaultJobOptions: {
      // Every job can safely run again: it first looks at the request and its open offers.
      attempts: 3,
      backoff: { type: "fixed", delay: 2000 },
      removeOnComplete: 5000,
      removeOnFail: 5000,
    },
  });
  return queue;
}

export async function hasRegisteredDispatchWorker(queueLike) {
  if (!queueLike || typeof queueLike.getWorkersCount !== "function") {
    return false;
  }

  const workerCount = Number(await queueLike.getWorkersCount());
  return Number.isFinite(workerCount) && workerCount > 0;
}

function asPositiveInt(value) {
  return recordId(value);
}

function normalizeStatus(value) {
  return String(value || "").trim().toLowerCase();
}

const safeParseObject = (value) => {
  try {
    const parsed = typeof value === "string" ? JSON.parse(value) : value;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
};

function normalizeAttemptedTechnicianIds(value) {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.map((entry) => String(entry || "").trim()).filter(Boolean))];
}

function buildQueuePayload(input = {}) {
  return {
    jobId: asPositiveInt(input.jobId),
    userId: asPositiveInt(input.userId),
    retryCount: Number.isFinite(Number(input.retryCount)) ? Number(input.retryCount) : 0,
    attemptedTechnicianIds: normalizeAttemptedTechnicianIds(input.attemptedTechnicianIds),
    source: String(input.source || "").trim() || "api",
  };
}

async function fetchRequestRow(pool, jobId) {
  const [rows] = await pool.query(
    `SELECT
        sr.id,
        sr.user_id,
        sr.service_type,
        sr.vehicle_type,
        sr.vehicle_model,
        sr.vehicle_brand,
        sr.vehicle_subtype,
        sr.tow_truck_type,
        sr.request_details_json,
        sr.description,
        sr.address,
        sr.drop_address,
        sr.drop_latitude,
        sr.drop_longitude,
        sr.route_distance_km,
        sr.estimated_duration,
        sr.route_metadata_json,
        sr.pricing_breakdown_json,
        sr.estimated_price,
        sr.final_price,
        sr.contact_name,
        sr.created_at, sr.scheduled_time, sr.payment_method, sr.applied_discount_percent, sr.applied_discount_amount,
        sr.location_lat,
        sr.location_lng,
        COALESCE(sr.amount, sr.service_charge, 0) AS amount,
        sr.status,
        sr.technician_id
     FROM service_requests sr
     WHERE sr.id = ?
     LIMIT 1`,
    [jobId]
  );
  return rows?.[0] || null;
}

function isPendingUnassignedRequest(requestRow) {
  if (!requestRow) return false;
  const status = normalizeStatus(requestRow.status);
  const technicianAssigned = requestRow.technician_id != null;
  return status === "pending" && !technicianAssigned;
}

async function expireStaleOffers(pool, jobId) {
  const expiryCutoff = new Date(Date.now() - DISPATCH_OFFER_TIMEOUT_MS);
  await pool.query(
    `UPDATE dispatch_offers
     SET status = 'expired',
         expires_at = COALESCE(expires_at, NOW())
     WHERE service_request_id = ?
       AND status = 'pending'
       AND (sent_at <= ? OR pricing_snapshot IS NULL)`,
    [jobId, expiryCutoff]
  );
}

async function getActivePendingOffers(pool, jobId) {
  const [rows] = await pool.query(
    `SELECT technician_id
     FROM dispatch_offers
     WHERE service_request_id = ?
       AND status = 'pending'
       AND pricing_snapshot IS NOT NULL
       AND (expires_at IS NULL OR expires_at > NOW())`,
    [jobId]
  );
  return rows || [];
}

/**
 * Technicians this search must not offer the job to again. One who declined stays out. One who
 * only let the offer run out is asked again when the search was restarted (dispatch_restarted_at).
 */
async function getAttemptedTechnicianSet(pool, jobId, explicitAttempted) {
  const attempted = new Set(normalizeAttemptedTechnicianIds(explicitAttempted));
  const [rows] = await pool.query(
    `SELECT offer.technician_id
     FROM dispatch_offers offer
     JOIN service_requests sr ON sr.id = offer.service_request_id
     WHERE offer.service_request_id = ?
       AND offer.status IN ('accepted', 'rejected', 'expired')
       AND offer.pricing_snapshot IS NOT NULL
       AND (offer.status <> 'expired' OR sr.dispatch_restarted_at IS NULL OR offer.sent_at >= sr.dispatch_restarted_at)`,
    [jobId]
  );
  for (const row of rows || []) {
    const id = String(row?.technician_id || "").trim();
    if (id) attempted.add(id);
  }
  return attempted;
}

/** Technicians who only let this search's offer run out and may be asked again: they never answered. */
async function getUnansweredTechnicianSet(pool, jobId) {
  const [rows] = await pool.query(
    `SELECT offer.technician_id, COUNT(*) AS asked, SUM(offer.status <> 'expired') AS answered
     FROM dispatch_offers offer
     JOIN service_requests sr ON sr.id = offer.service_request_id
     WHERE offer.service_request_id = ?
       AND offer.pricing_snapshot IS NOT NULL
       AND (offer.status <> 'expired' OR sr.dispatch_restarted_at IS NULL OR offer.sent_at >= sr.dispatch_restarted_at)
     GROUP BY offer.technician_id`,
    [jobId]
  );
  return new Set((rows || [])
    .filter((row) => Number(row.answered) === 0 && Number(row.asked) > 0 && Number(row.asked) < DISPATCH_ASK_TIMES)
    .map((row) => String(row.technician_id)));
}

export function buildOfferPayload(requestRow, candidateTech, offer) {
  const distanceText = String(candidateTech?.distanceText || "Nearby").trim() || "Nearby";
  const etaText = String(candidateTech?.etaText || "").trim();
  const dropLat = Number(requestRow.drop_latitude);
  const dropLng = Number(requestRow.drop_longitude);
  const pricingBreakdown = safeParseObject(requestRow.pricing_breakdown_json);
  const isTowing = isTowingServiceType(requestRow.service_type);
  const towingFields = isTowing
    ? {
        dropLocation: requestRow.drop_address
          ? {
              lat: Number.isFinite(dropLat) ? dropLat : null,
              lng: Number.isFinite(dropLng) ? dropLng : null,
              address: String(requestRow.drop_address || ""),
            }
          : null,
        dropAddress: requestRow.drop_address || null,
        routeDistanceKm: requestRow.route_distance_km == null ? null : Number(requestRow.route_distance_km),
        estimatedDuration: requestRow.estimated_duration == null ? null : Number(requestRow.estimated_duration),
        routeMetadata: safeParseObject(requestRow.route_metadata_json),
        pricingBreakdown,
        finalEstimatedPrice:
          requestRow.final_price ??
          requestRow.estimated_price ??
          pricingBreakdown?.final_estimated_price ??
          null,
      }
    : {};

  return {
    id: String(requestRow.id),
    requestId: String(requestRow.id),
    jobId: String(requestRow.id),
    isTowing,
    userId: requestRow.user_id != null ? String(requestRow.user_id) : undefined,
    customerName: String(requestRow.contact_name || DEFAULT_CUSTOMER_NAME),
    serviceType: String(requestRow.service_type || "Roadside Assistance"),
    vehicleType: String(requestRow.vehicle_type || "car"),
    location: {
      lat: Number(requestRow.location_lat),
      lng: Number(requestRow.location_lng),
      address: String(requestRow.address || ""),
    },
    address: String(requestRow.address || ""),
    ...towingFields,
    ...buildTechnicianJobDetails(requestRow),
    description: requestRow.description || null,
    ...dispatchOfferPricingFields(offer),
    distance: distanceText,
    locationDistance: distanceText,
    eta: etaText || null,
    expiresIn: Math.ceil(DISPATCH_OFFER_TIMEOUT_MS / 1000),
    dispatchSource: "redis_queue",
  };
}

async function scheduleDispatchTimeout(payload) {
  const q = await getDispatchQueue();
  if (!q) return null;

  return q.add(DISPATCH_TIMEOUT_EVENT, payload, {
    delay: DISPATCH_OFFER_TIMEOUT_MS + DISPATCH_EXPIRY_GRACE_MS,
    jobId: queueJobId(DISPATCH_TIMEOUT_EVENT, payload.jobId, roundTechnicianIds(payload)[0], Date.now()),
  });
}

/** Technicians a waiting timeout job covers: one round of offers (#42), or one technician in older jobs. */
function roundTechnicianIds(data = {}) {
  const ids = [...(Array.isArray(data.technicianIds) ? data.technicianIds : []), data.technicianId];
  return [...new Set(ids.map(asPositiveInt).filter(Boolean).map(String))];
}

/**
 * A technician turned the offer down. When nobody else in the round is still deciding, run the
 * round's waiting timeout job now, so the search goes on straight away. The job carries the
 * search's progress, and running it early (instead of queueing another) keeps one search per
 * request. If this fails, the job runs at its normal time.
 */
export async function askNextTechnicianNow(requestId, technicianId, { pool } = {}) {
  try {
    const stillDeciding = await getActivePendingOffers(pool || await getPool(), requestId);
    if (stillDeciding.length > 0) return false;
    const q = await getDispatchQueue();
    if (!q) return false;
    const timeout = (await q.getDelayed()).find((job) => job?.name === DISPATCH_TIMEOUT_EVENT
      && String(job.data?.jobId) === String(requestId) && roundTechnicianIds(job.data).includes(String(technicianId)));
    if (!timeout) return false;
    await timeout.promote();
    return true;
  } catch (error) {
    console.error(`[Dispatch Queue] Could not move on early requestId=${requestId}:`, error?.message || error);
    return false;
  }
}

/** The waiting timeout of the request's running round, or null. When it fires: data.firesAt, if set. */
async function findRoundTimeout(q, requestId) {
  const delayed = await q.getDelayed();
  return delayed.find((job) => job?.name === DISPATCH_TIMEOUT_EVENT && String(job.data?.jobId) === String(requestId)) || null;
}

function roundFiresAt(job) {
  const firesAt = Number(job?.data?.firesAt);
  return Number.isFinite(firesAt) && firesAt > 0 ? firesAt : Number(job?.timestamp) + Number(job?.delay);
}

/**
 * #45: offers an admin sends by hand (re-dispatch, search radius) had no timeout. They ended after
 * 20 seconds with nothing after them, and while they were open the running search stopped (a
 * search step that finds open offers waits for their timeout). Now the open offers join the
 * running round's timeout, or get one of their own, so the search goes on as after any round.
 * A request that had run out of technicians shows "searching" again.
 */
export async function followUpManualOffers(pool, requestId, { queue, sockets = socketService, now = () => Date.now() } = {}) {
  const requestRow = await fetchRequestRow(pool, requestId);
  if (!isPendingUnassignedRequest(requestRow)) return { followedUp: false, reason: "not_waiting" };
  const [open] = await pool.query(
    `SELECT technician_id, expires_at FROM dispatch_offers WHERE service_request_id = ? AND status = 'pending'
       AND pricing_snapshot IS NOT NULL AND (expires_at IS NULL OR expires_at > NOW())`,
    [requestId]
  );
  const technicianIds = [...new Set((open || []).map(({ technician_id }) => asPositiveInt(technician_id)).filter(Boolean).map(String))];
  if (!technicianIds.length) return { followedUp: false, reason: "no_open_offers" };
  const q = queue || await getDispatchQueue();
  if (!q) return { followedUp: false, reason: "queue_unavailable" };

  // The round must not end before these offers do.
  const offersEnd = Math.max(now() + DISPATCH_OFFER_TIMEOUT_MS,
    ...(open || []).map(({ expires_at }) => (expires_at ? new Date(expires_at).getTime() : 0)).filter(Number.isFinite));
  const firesAt = offersEnd + DISPATCH_EXPIRY_GRACE_MS;
  const round = await findRoundTimeout(q, requestId);
  if (round) {
    const ids = [...new Set([...roundTechnicianIds(round.data), ...technicianIds])];
    const current = roundFiresAt(round);
    const later = Math.max(current, firesAt);
    await round.updateData({ ...round.data, technicianIds: ids, technicianId: undefined, firesAt: later });
    if (later > current) await round.changeDelay(Math.max(0, later - now()));
  } else {
    await q.add(DISPATCH_TIMEOUT_EVENT, { jobId: requestRow.id, technicianIds, retryCount: 1, attemptedTechnicianIds: technicianIds,
      source: "offer_timeout", firesAt }, { delay: Math.max(0, firesAt - now()),
      jobId: queueJobId(DISPATCH_TIMEOUT_EVENT, requestRow.id, technicianIds[0], now()) });
  }
  const [cleared] = await pool.execute(
    `UPDATE service_requests SET dispatch_exhausted_at = NULL WHERE id = ? AND ${WAITING_FOR_TECHNICIAN} AND dispatch_exhausted_at IS NOT NULL`,
    [requestRow.id]
  );
  if (Number(cleared?.affectedRows) === 1) {
    sockets.notifyUser(requestRow.user_id, "job:status_update", {
      requestId: String(requestRow.id), id: String(requestRow.id), status: "pending", dispatchOutcome: "searching",
    });
  }
  return { followedUp: true, technicianIds, joinedRound: Boolean(round) };
}

const LATE_JOIN_MIN_MS = Math.max(0, Number(process.env.DISPATCH_LATE_JOIN_MIN_MS || 8000));
let lateJoinChain = Promise.resolve();

/**
 * #45: a technician who comes on duty, finishes a job or moves into range while a booking is being
 * offered used to wait for the round to end (up to 25 seconds). They now join the running round:
 * same rules, an offer that ends with the round, and the round's timeout covers it, so each
 * request still has one search. Rounds ending in under 8 seconds are left alone: the next round
 * starts moments later. One run at a time, and only in the worker: two runs at once would lose each other's names.
 */
export function joinRunningRounds(options = {}) {
  const run = lateJoinChain.then(() => joinRunningRoundsNow(options));
  lateJoinChain = run.catch(() => {});
  return run;
}

/** Going on duty joins at once. The API only asks for it; the worker does the matching. */
export async function joinRunningRoundsSoon(technicianId) {
  const q = await getDispatchQueue();
  if (!q || !(await q.getDelayedCount())) return false; // No round is running.
  await q.add(LATE_JOIN_EVENT, { technicianId: String(technicianId) }, { attempts: 1, removeOnComplete: true, removeOnFail: true });
  return true;
}

async function joinRunningRoundsNow({ technicianId = null, pool: suppliedPool, queue, sockets = socketService,
  findTechnicians, estimateEarning, now = () => Date.now() } = {}) {
  const q = queue || await getDispatchQueue();
  if (!q) return [];
  const rounds = (await q.getDelayed()).filter((job) => job?.name === DISPATCH_TIMEOUT_EVENT && job.data?.jobId != null);
  if (!rounds.length) return [];
  const pool = suppliedPool || await getPool();
  const find = findTechnicians || ((request, options) => jobDispatchService.findTopTechnicians(request, null, { pool, ...options }));
  const joined = [];
  for (const round of rounds.slice(0, 50)) {
    const offersEnd = roundFiresAt(round) - DISPATCH_EXPIRY_GRACE_MS;
    if (offersEnd - now() < LATE_JOIN_MIN_MS) continue;
    const requestRow = await fetchRequestRow(pool, round.data.jobId);
    if (!isPendingUnassignedRequest(requestRow)) continue;
    const roundIds = roundTechnicianIds(round.data);
    const room = DISPATCH_BROADCAST_LIMIT - roundIds.length;
    if (room <= 0) continue;
    // Anyone this search already asked, or who is deciding now, is not asked again.
    const asked = await getAttemptedTechnicianSet(pool, requestRow.id, round.data.attemptedTechnicianIds);
    for (const { technician_id } of await getActivePendingOffers(pool, requestRow.id)) asked.add(String(technician_id));
    roundIds.forEach((id) => asked.add(id));
    if (technicianId != null && asked.has(String(technicianId))) continue;
    const candidates = ((await find(requestRow, { exclude: asked, onlyTechnicianId: technicianId })) || [])
      .filter((candidate) => asPositiveInt(candidate?.id) && !asked.has(String(asPositiveInt(candidate.id))))
      .slice(0, room);
    if (!candidates.length) continue;

    // Join the round before the offers exist, so its timeout closes them too.
    const ids = candidates.map((candidate) => String(asPositiveInt(candidate.id)));
    await round.updateData({ ...round.data, technicianIds: [...roundIds, ...ids], technicianId: undefined, firesAt: roundFiresAt(round) });
    const created = [];
    for (const candidate of candidates) {
      try {
        const offer = await createPricedDispatchOffer(pool, requestRow, candidate, { expiresAt: new Date(offersEnd),
          ...(estimateEarning ? { estimateEarning } : {}) });
        created.push({ candidate, offer });
      } catch (error) {
        if (error.code === "offer_unavailable") break;
        if (error.code !== "pricing_unavailable" && Number(error.statusCode) !== 409) throw error;
      }
    }
    if (!created.length) continue;
    // The round may have ended meanwhile, and then its timeout did not see these offers: close them unseen.
    if (await round.getState() !== "delayed") {
      await pool.query(
        `UPDATE dispatch_offers SET status = 'expired', expires_at = NOW() WHERE status = 'pending' AND id IN (${created.map(() => "?").join(",")})`,
        created.map(({ offer }) => offer.id)
      );
      continue;
    }
    const expiresIn = Math.max(1, Math.ceil((offersEnd - now()) / 1000));
    for (const { candidate, offer } of created) {
      const id = asPositiveInt(candidate.id);
      const offerPayload = { ...buildOfferPayload(requestRow, candidate, offer), expiresIn };
      sockets.io?.to(`technician_${id}`).emit("JOB_ALERT", offerPayload);
      sockets.io?.to(`technician_${id}`).emit("job:list_update", { requestId: String(requestRow.id), action: "created" });
      sockets.notifyTechnician(id, "job_offer", offerPayload);
      joined.push({ requestId: String(requestRow.id), technicianId: String(id) });
    }
    console.log(`[Dispatch Queue] ${created.length} technician(s) joined the running round requestId=${requestRow.id}; ${expiresIn}s left`);
  }
  return joined;
}

async function requeueJob(payload, delayMs = DISPATCH_RETRY_DELAY_MS) {
  const result = await enqueueDispatchJob(payload, { delayMs, fromWorker: true });
  // Without this job the search stops, so fail the current one: BullMQ runs it again and logs it.
  if (!result.queued) throw new Error(`The next dispatch step was not queued (${result.reason}).`);
  return result;
}

const WAITING_FOR_TECHNICIAN = "LOWER(COALESCE(status, '')) = 'pending' AND technician_id IS NULL";

/**
 * Dispatch ran out of retries (launch checklist #10, QA-008). The request stays
 * "pending" (older apps keep working) but is stamped dispatch_exhausted_at, the
 * customer is told (socket + push) and admins get a bell alert to assign by hand.
 * Only the first call for a waiting request does anything.
 */
export async function markDispatchExhausted(pool, requestId, { sockets = socketService } = {}) {
  const [result] = await pool.execute(
    // no_technician_at is never cleared: the admin's record of where nobody came, after the customer tries again.
    `UPDATE service_requests SET dispatch_exhausted_at = UTC_TIMESTAMP(3), no_technician_at = COALESCE(no_technician_at, UTC_TIMESTAMP(3))
      WHERE id = ? AND ${WAITING_FOR_TECHNICIAN} AND dispatch_exhausted_at IS NULL`,
    [requestId]
  );
  if (Number(result?.affectedRows) !== 1) return { marked: false };

  const [rows] = await pool.query(
    "SELECT id, user_id, service_type, address, dispatch_exhausted_at FROM service_requests WHERE id = ? LIMIT 1",
    [requestId]
  );
  const row = rows?.[0] || {};
  console.warn(`[Dispatch Queue] No technician accepted requestId=${requestId}; customer and admins notified.`);
  sockets.notifyUser(row.user_id, "job:status_update", {
    requestId: String(requestId),
    id: String(requestId),
    status: "pending",
    dispatchOutcome: "no_technician",
    dispatchExhaustedAt: row.dispatch_exhausted_at || new Date().toISOString(),
  });

  const title = "No technician available";
  const where = row.address ? ` at ${row.address}` : "";
  const message = `Request #${shortId(requestId)} (${row.service_type || "service"})${where} found no technician. Assign one manually or contact the customer.`;
  await raiseAdminAlert({ pool, sockets, title, message, requestId });
  return { marked: true };
}

/**
 * The customer's "Try again": only the owner, only while the request is still waiting
 * with no technician and was marked exhausted. Restarts through the same durable
 * handoff as a new booking (booking_dispatch_pending + the 15-second recovery sweep).
 * dispatch_restarted_at gives this search its own queue job ID and asks technicians who
 * only missed the earlier offer again.
 */
export async function retryExhaustedDispatch({ pool, requestId, userId, deliver = deliverBookingDispatch, sockets = socketService }) {
  const [result] = await pool.execute(
    `UPDATE service_requests SET dispatch_exhausted_at = NULL, booking_dispatch_pending = 1, dispatch_restarted_at = NOW()
      WHERE id = ? AND user_id = ? AND ${WAITING_FOR_TECHNICIAN} AND dispatch_exhausted_at IS NOT NULL`,
    [requestId, userId]
  );
  if (Number(result?.affectedRows) !== 1) {
    return { ok: false, statusCode: 409, error: "This request is no longer waiting for a technician." };
  }
  sockets.notifyUser(userId, "job:status_update", {
    requestId: String(requestId), id: String(requestId), status: "pending", dispatchOutcome: "searching",
  });
  try {
    await deliver(pool, requestId);
  } catch (error) {
    console.error(`[Dispatch Queue] Retry handoff deferred to recovery requestId=${requestId}:`, error?.message || error);
  }
  return { ok: true };
}

/**
 * With nobody nearby, look again soon at first and then less often: 1.5 s, later up to 9 s. Each
 * longer wait uses up as many tries as it lasts, so the customer is told at the same moment as before.
 */
export const noCandidateWait = (retryCount) => Math.min(6, 1 + Math.floor(Math.max(0, retryCount) / 4));

export async function processNewDispatchJob(data, options = {}) {
  const payload = buildQueuePayload(data);
  const jobId = payload.jobId;
  if (!jobId) return { skipped: true, reason: "invalid_job_id" };
  if (payload.retryCount > DISPATCH_MAX_RETRIES) {
    // Out of retries: say so instead of leaving the customer on "searching" forever.
    const { marked } = await markDispatchExhausted(options.pool || await getPool(), jobId, {
      sockets: options.sockets || socketService,
    });
    return { skipped: true, reason: "max_retries_reached", exhausted: marked };
  }
  console.log(
    `[Dispatch Queue] Processing new-job requestId=${jobId} retryCount=${payload.retryCount} source=${payload.source}`
  );

  const pool = options.pool || await getPool();
  const requestRow = await fetchRequestRow(pool, jobId);
  if (!requestRow) return { skipped: true, reason: "request_not_found" };
  if (!isPendingUnassignedRequest(requestRow)) {
    return { skipped: true, reason: `request_not_dispatchable:${normalizeStatus(requestRow.status)}` };
  }

  await expireStaleOffers(pool, jobId);
  const activePendingOffers = await getActivePendingOffers(pool, jobId);
  if ((activePendingOffers || []).length > 0) {
    // This job ran before and stopped (an error or a crash) after it sent the offer, maybe before
    // it scheduled the timeout. Without a timeout nobody else would ever be asked.
    if (options.rerun) {
      const technicianIds = [...new Set(activePendingOffers.map(({ technician_id }) => String(technician_id)))];
      await (options.scheduleTimeout || scheduleDispatchTimeout)({
        jobId,
        technicianIds,
        retryCount: payload.retryCount + 1,
        attemptedTechnicianIds: [...new Set([...payload.attemptedTechnicianIds, ...technicianIds])],
        source: "offer_timeout",
      });
    }
    return { skipped: true, reason: "pending_offer_active" };
  }

  const attemptedSet = await getAttemptedTechnicianSet(pool, jobId, payload.attemptedTechnicianIds);
  const candidates = await (options.findTechnicians || jobDispatchService.findTopTechnicians.bind(jobDispatchService))({
    id: requestRow.id,
    service_type: requestRow.service_type,
    vehicle_type: requestRow.vehicle_type,
    vehicle_brand: requestRow.vehicle_brand,
    vehicle_subtype: requestRow.vehicle_subtype,
    tow_truck_type: requestRow.tow_truck_type,
    request_details_json: requestRow.request_details_json,
    address: requestRow.address,
    location_lat: requestRow.location_lat,
    location_lng: requestRow.location_lng,
    amount: requestRow.amount,
    drop_address: requestRow.drop_address,
    drop_latitude: requestRow.drop_latitude,
    drop_longitude: requestRow.drop_longitude,
    route_distance_km: requestRow.route_distance_km,
    estimated_duration: requestRow.estimated_duration,
    pricing_breakdown_json: requestRow.pricing_breakdown_json,
    contact_name: requestRow.contact_name || DEFAULT_CUSTOMER_NAME,
  });
  console.log(
    `[Dispatch Queue] Technician candidates requestId=${jobId} count=${Array.isArray(candidates) ? candidates.length : 0}`
  );

  // Every eligible technician not asked yet in this search gets the offer at once, nearest first;
  // the first to accept gets the job (acceptJob locks the request) and the others are told (#42).
  let fresh = (candidates || []).filter((candidate) => {
    const candidateId = String(candidate?.id || "").trim();
    return candidateId && !attemptedSet.has(candidateId);
  }).slice(0, DISPATCH_BROADCAST_LIMIT);

  // Nobody new nearby: ask those who did not answer again. The customer used to wait another minute
  // in silence while nobody was being asked (T-40).
  let askingAgain = false;
  if (fresh.length === 0 && (candidates || []).length > 0) {
    const unanswered = await getUnansweredTechnicianSet(pool, jobId);
    fresh = candidates.filter((candidate) => unanswered.has(String(candidate?.id || "").trim())).slice(0, DISPATCH_BROADCAST_LIMIT);
    askingAgain = fresh.length > 0;
  }

  if (fresh.length === 0) {
    const shouldResetAttempts = (candidates || []).length > 0 && attemptedSet.size >= (candidates || []).length;
    const nextAttempted = shouldResetAttempts ? [] : Array.from(attemptedSet);
    const wait = noCandidateWait(payload.retryCount);

    await (options.requeue || requeueJob)(
      {
        ...payload,
        attemptedTechnicianIds: nextAttempted,
        retryCount: payload.retryCount + wait,
        source: "no_candidate_retry",
      },
      DISPATCH_RETRY_DELAY_MS * wait
    );
    console.warn(
      `[Dispatch Queue] No eligible technician for requestId=${jobId}. Requeued retryCount=${payload.retryCount + wait}`
    );
    return { queued: true, reason: "no_available_candidate" };
  }

  const sockets = options.sockets || socketService;
  const offered = [];
  const passedOver = [];
  for (const candidate of fresh) {
    const technicianId = asPositiveInt(candidate.id);
    if (!technicianId) continue;
    let offer;
    try {
      offer = await createPricedDispatchOffer(pool, requestRow, candidate, { timeoutMs: DISPATCH_OFFER_TIMEOUT_MS,
        ...(options.estimateEarning ? { estimateEarning: options.estimateEarning } : {}) });
    } catch (error) {
      // The request was taken or closed meanwhile: stop. Offers already out are closed by
      // the acceptance (taken) or by the round's timeout.
      if (error.code === "offer_unavailable") {
        if (offered.length === 0) return { skipped: true, reason: error.code };
        break;
      }
      // This technician can't be offered the job (no price, or unsupported EV connector): skip.
      if (error.code !== "pricing_unavailable" && Number(error.statusCode) !== 409) throw error;
      console.warn(`[Dispatch Queue] Skipped technicianId=${technicianId} requestId=${jobId}: ${
        error.code === "pricing_unavailable" ? "no price for this vehicle and service" : error.code}.`);
      passedOver.push(String(technicianId));
      continue;
    }
    const offerPayload = buildOfferPayload(requestRow, candidate, offer);
    console.log(
      `[Dispatch Queue] Dispatching JOB_ALERT requestId=${jobId} technicianId=${technicianId} retryCount=${payload.retryCount}`
    );
    if (sockets.io) {
      sockets.io.to(`technician_${technicianId}`).emit("JOB_ALERT", offerPayload);
      sockets.io.to(`technician_${technicianId}`).emit("job:list_update", {
        requestId: String(jobId),
        action: "created",
      });
    }
    sockets.notifyTechnician(technicianId, "job_offer", offerPayload);
    offered.push(String(technicianId));
  }

  const nextAttempted = [...new Set([...attemptedSet, ...passedOver, ...offered])];
  if (offered.length === 0) {
    await (options.requeue || requeueJob)({ ...payload, attemptedTechnicianIds: nextAttempted,
      retryCount: payload.retryCount + 1, source: "unpriced_candidate" });
    return { queued: true, reason: "pricing_unavailable" };
  }

  // One timeout for the whole round: it closes the offers nobody answered and searches again.
  await (options.scheduleTimeout || scheduleDispatchTimeout)({
    jobId,
    technicianIds: offered,
    retryCount: payload.retryCount + (askingAgain ? ASK_AGAIN_TRIES : 1),
    attemptedTechnicianIds: nextAttempted,
    source: "offer_timeout",
  });
  console.log(
    `[Dispatch Queue] Offered requestId=${jobId} to ${offered.length} technician(s) at once${askingAgain ? ", again" : ""}; timeoutMs=${DISPATCH_OFFER_TIMEOUT_MS}`
  );

  return { queued: true, technicianId: asPositiveInt(offered[0]), technicianIds: offered.map(asPositiveInt) };
}

export async function processDispatchTimeoutJob(data, options = {}) {
  const payload = buildQueuePayload(data);
  const jobId = payload.jobId;
  const technicianIds = roundTechnicianIds(data);
  if (!jobId || technicianIds.length === 0) return { skipped: true, reason: "invalid_timeout_payload" };
  console.log(
    `[Dispatch Queue] Processing timeout requestId=${jobId} technicians=${technicianIds.length} retryCount=${payload.retryCount}`
  );

  const result = await jobDispatchService.expirePendingOffer(jobId, technicianIds, options.pool ? { pool: options.pool } : {});
  // Accepted, cancelled or closed: nothing more to do. Otherwise (offers ran out, or everyone
  // declined) the customer is still waiting, so keep searching.
  if (result.reason === "request_resolved") return { skipped: true, reason: result.reason };
  const sockets = options.sockets || socketService;
  for (const technicianId of result.expiredTechnicianIds || []) {
    console.log(`[Dispatch Queue] Offer expired requestId=${jobId} technicianId=${technicianId}`);
    if (sockets.io) {
      sockets.io.to(`technician_${technicianId}`).emit("JOB_TAKEN", {
        jobId: String(jobId),
        technicianId: null,
        code: "offer_expired",
        message: "Job offer timed out.",
      });
    }
    sockets.notifyTechnician(technicianId, "job:revoked", {
      requestId: String(jobId),
      jobId: String(jobId),
      code: "offer_expired",
      message: "Job offer timed out. Reassigning request.",
    });
  }

  const nextAttempted = [...new Set([...payload.attemptedTechnicianIds, ...technicianIds])];
  await (options.requeue || requeueJob)(
    {
      ...payload,
      attemptedTechnicianIds: nextAttempted,
      retryCount: payload.retryCount + 1,
      source: "timeout_retry",
    },
    DISPATCH_RETRY_DELAY_MS
  );
  console.log(
    `[Dispatch Queue] Requeued after timeout requestId=${jobId} nextRetryCount=${payload.retryCount + 1}`
  );
  return { queued: true, reason: "requeued_after_timeout" };
}

async function processDispatchQueueJob(job, dependencies = {}) {
  if (!job || !job.name) return { skipped: true, reason: "invalid_job" };
  console.log(`[Dispatch Queue] Worker received job name=${job.name} id=${job.id}`);
  if (job.name === NEW_JOB_EVENT) return processNewDispatchJob(job.data || {}, { ...dependencies, rerun: Number(job.attemptsStarted) > 1 });
  if (job.name === DISPATCH_TIMEOUT_EVENT) return processDispatchTimeoutJob(job.data || {}, dependencies);
  if (job.name === LATE_JOIN_EVENT) return joinRunningRounds({ ...dependencies, technicianId: job.data?.technicianId });
  return { skipped: true, reason: `unknown_event:${job.name}` };
}

export async function enqueueDispatchJob(payload, options = {}) {
  if (!isDispatchQueueEnabled()) {
    return { queued: false, reason: "redis_not_configured" };
  }

  const normalizedPayload = buildQueuePayload(payload);
  if (!normalizedPayload.jobId) {
    return { queued: false, reason: "invalid_job_id" };
  }

  let addAttempted = false;
  try {
    const q = await getDispatchQueue();
    if (!q) return { queued: false, reason: "queue_unavailable" };

    // A follow-up is queued by the worker itself, so it needs no such check. A worker process that is
    // starting again takes the job in a few seconds, and then keeps searching; the direct way asks only once.
    const hasActiveWorker = options.fromWorker || await hasRegisteredDispatchWorker(q) || workerProcess()?.coming;
    if (!hasActiveWorker) {
      console.error(
        `[Dispatch Queue] No registered worker for requestId=${normalizedPayload.jobId}. Using direct fallback.`
      );
      return { queued: false, reason: "no_active_dispatch_worker" };
    }

    const delayMs = Math.max(0, Number(options.delayMs || 0));
    console.log(
      `[Dispatch Queue] Adding job requestId=${normalizedPayload.jobId} retryCount=${normalizedPayload.retryCount} delayMs=${delayMs}`
    );
    addAttempted = true;
    const queuedJob = await q.add(NEW_JOB_EVENT, normalizedPayload, {
      delay: delayMs,
      // A booking keeps one ID per search, so queueing it twice after a lost reply runs it once.
      jobId: options.initialBooking
        ? queueJobId("booking", normalizedPayload.jobId, ...(options.restartedAt ? [options.restartedAt] : []))
        : queueJobId(NEW_JOB_EVENT, normalizedPayload.jobId, Date.now(), Math.random().toString(36).slice(2, 8)),
    });
    console.log(
      `[Dispatch Queue] Job added requestId=${normalizedPayload.jobId} queueJobId=${queuedJob?.id || "n/a"}`
    );
    return { queued: true, id: queuedJob?.id || null };
  } catch (error) {
    console.error(
      `[Dispatch Queue] Failed to enqueue requestId=${normalizedPayload.jobId}:`,
      error?.message || error
    );
    return { queued: false, reason: options.initialBooking && !addAttempted ? "queue_unavailable" : "enqueue_failed" };
  }
}

/** The booking transaction leaves this flag set until its first dispatch is durable. The
 * request lock serializes the original HTTP handler, retries and the recovery sweep. */
export async function deliverBookingDispatch(pool, requestId) {
  const conn = await pool.getConnection();
  const notifications = [];
  try {
    await conn.beginTransaction();
    const [[row]] = await conn.query("SELECT * FROM service_requests WHERE id = ? FOR UPDATE", [requestId]);
    if (Number(row?.booking_dispatch_pending)) {
      if (isPendingUnassignedRequest(row)) {
        const queued = await enqueueDispatchJob({ jobId: requestId, userId: row.user_id, source: "service_request_create" }, {
          initialBooking: true,
          restartedAt: row.dispatch_restarted_at ? new Date(row.dispatch_restarted_at).getTime() : null,
        });
        if (!queued.queued) {
          // An acknowledgement can be lost after Redis accepted the job. Retry its stable ID.
          if (queued.reason === "enqueue_failed") throw new Error("Dispatch queue acknowledgement unavailable.");
          const candidates = await jobDispatchService.findTopTechnicians(row, null, { pool: conn, throwOnError: true });
          await jobDispatchService.dispatchJob(row, candidates, { pool: conn, connection: conn, notify: action => notifications.push(action) });
        }
      }
      await conn.execute("UPDATE service_requests SET booking_dispatch_pending = 0 WHERE id = ?", [requestId]);
    }
    await conn.commit();
  } catch (error) {
    await conn.rollback();
    throw error;
  } finally { conn.release(); }
  for (const notify of notifications) notify();
}

export function startBookingDispatchRecovery() {
  let running = false;
  let cursor = "";
  bookingSweep.startedAt = Date.now();
  const sweep = async () => {
    if (running) return;
    running = true;
    try {
      const pool = await getPool();
      const [rows] = await pool.query("SELECT id FROM service_requests WHERE booking_dispatch_pending = 1 AND id > ? ORDER BY id LIMIT 50", [cursor]);
      for (const { id } of rows) {
        try { await deliverBookingDispatch(pool, id); }
        catch (error) { console.error("[Booking Dispatch] Retaining pending handoff", id, error.message); }
      }
      cursor = rows.length === 50 ? rows.at(-1).id : "";
    } catch (error) { console.error("[Booking Dispatch] Recovery query failed", error.message); }
    finally { running = false; bookingSweep.lastRunAt = Date.now(); }
  };
  const timer = setInterval(() => void sweep(), 15_000);
  timer.unref();
  return timer;
}

// Fix #29: is dispatch alive? The recovery sweep must have finished a run in the last minute
// (until its first run, it counts from its start), and this server's worker must be running. A worker
// process that stopped may take a minute to come back: jobs wait for it in the queue.
export function assessDispatch({ sweep, now, staleAfterMs = 60_000, expectWorker, workerRunning, workerRestarting = false }) {
  if (!sweep.startedAt) return { ok: false, error: "booking recovery has not started" };
  const lastSweepAt = sweep.lastRunAt ? new Date(sweep.lastRunAt).toISOString() : null;
  const ageMs = now - (sweep.lastRunAt || sweep.startedAt);
  if (ageMs > staleAfterMs) {
    return { ok: false, error: `booking recovery last ran ${Math.round(ageMs / 1000)} s ago`, lastSweepAt };
  }
  if (expectWorker && !workerRunning && workerRestarting) return { ok: true, lastSweepAt, worker: "restarting" };
  if (expectWorker && !workerRunning) return { ok: false, error: "dispatch worker is not running", lastSweepAt };
  return { ok: true, lastSweepAt, worker: expectWorker ? "running" : "not embedded" };
}

/** The queue worker in this process. */
export function dispatchWorkerHealth() {
  return {
    running: Boolean(worker) && (typeof worker.isRunning !== "function" || worker.isRunning()),
    failedJobs: queueFailures.count,
    lastFailedAt: queueFailures.lastAt,
  };
}

export function dispatchReadiness({ expectWorker = true, now = Date.now() } = {}) {
  const queueWorker = expectWorker && isDispatchQueueEnabled();
  const here = dispatchWorkerHealth();
  const own = workerProcess();
  const lastFailedAt = Math.max(here.lastFailedAt, own?.lastFailedAt || 0);
  return {
    ...assessDispatch({
      sweep: bookingSweep,
      now,
      expectWorker: queueWorker,
      workerRunning: here.running || Boolean(own?.running),
      workerRestarting: Boolean(own?.restarting),
    }),
    failedJobs: here.failedJobs + (own?.failedJobs || 0),
    ...(lastFailedAt ? { lastFailedAt: new Date(lastFailedAt).toISOString() } : {}),
  };
}

/** Requests the queue is already working on. Searching them again would offer the job twice. */
async function queuedRequestIds() {
  try {
    const q = await getDispatchQueue();
    if (!q) return new Set();
    const jobs = await q.getJobs(["active", "waiting", "delayed", "prioritized", "paused"]);
    return new Set(jobs.map((job) => String(job?.data?.jobId || "")).filter(Boolean));
  } catch (error) {
    console.error("[Dispatch Queue] Could not read the queued requests:", error?.message || error);
    return new Set();
  }
}

export async function recoverRecentPendingDispatchJobs(options = {}) {
  if (!isDispatchQueueEnabled() && !options.enqueue) {
    return { scanned: 0, queued: 0, failed: 0, reason: "redis_not_configured" };
  }

  const maxAgeMinutes = Math.floor(Math.max(
    1,
    Number(options.maxAgeMinutes || DISPATCH_RECOVERY_WINDOW_MINUTES)
  ));
  const limit = Math.floor(Math.max(
    1,
    Number(options.limit || DISPATCH_RECOVERY_LIMIT)
  ));
  const pool = options.pool || (await getPool());
  const enqueue = options.enqueue || enqueueDispatchJob;
  const [rows] = await pool.query(
    `SELECT sr.id, sr.user_id
     FROM service_requests sr
     WHERE LOWER(COALESCE(sr.status, '')) = 'pending'
       AND sr.technician_id IS NULL
       AND sr.booking_dispatch_pending = 0
       AND sr.dispatch_exhausted_at IS NULL
       AND sr.created_at >= DATE_SUB(NOW(), INTERVAL ? MINUTE)
       AND NOT EXISTS (
         SELECT 1
         FROM dispatch_offers offer
         WHERE offer.service_request_id = sr.id
           AND LOWER(COALESCE(offer.status, '')) = 'pending'
           AND offer.pricing_snapshot IS NOT NULL
           AND (offer.expires_at IS NULL OR offer.expires_at > NOW())
       )
     ORDER BY sr.created_at ASC
     LIMIT ?`,
    [maxAgeMinutes, limit]
  );

  let queued = 0;
  let failed = 0;
  // Queued jobs outlive a deploy, so most waiting requests need nothing.
  const inProgress = (rows || []).length > 0 ? await (options.queuedRequestIds || queuedRequestIds)() : new Set();
  for (const row of rows || []) {
    if (inProgress.has(String(row.id))) continue;
    const result = await enqueue({
      jobId: row.id,
      userId: row.user_id,
      retryCount: 0,
      attemptedTechnicianIds: [],
      source: "startup_recovery",
    });
    if (result?.queued) {
      queued += 1;
    } else {
      failed += 1;
      console.error(
        `[Dispatch Queue] Startup recovery failed requestId=${row.id} reason=${result?.reason || "unknown"}`
      );
    }
  }

  return {
    scanned: (rows || []).length,
    queued,
    failed,
    maxAgeMinutes,
  };
}

/** dependencies: replacements for the database, sockets and matching, for tests. */
export async function startDispatchQueueWorker(dependencies = {}) {
  if (!isDispatchQueueEnabled()) {
    console.warn("[Dispatch Queue] REDIS_URL missing. Queue worker is disabled.");
    return false;
  }
  if (worker) return true;

  try {
    console.log(`[Dispatch Queue] Starting worker. pid=${process.pid}, queue=${DISPATCH_QUEUE_NAME}`);
    await getDispatchQueue();

    queueEvents = new QueueEvents(DISPATCH_QUEUE_NAME, {
      connection: await getEventsConnection(),
    });
    queueEvents.on("failed", ({ jobId, failedReason }) => {
      console.error(`[Dispatch Queue] Job ${jobId} failed: ${failedReason}`);
    });
    queueEvents.on("waiting", ({ jobId }) => {
      console.log(`[Dispatch Queue] Job waiting id=${jobId}`);
    });
    queueEvents.on("active", ({ jobId }) => {
      console.log(`[Dispatch Queue] Job active id=${jobId}`);
    });
    await queueEvents.waitUntilReady();

    worker = new Worker(
      DISPATCH_QUEUE_NAME,
      async (job) => processDispatchQueueJob(job, dependencies),
      {
        connection: await getWorkerConnection(),
        concurrency: DISPATCH_WORKER_CONCURRENCY,
        // When a worker dies, the next one takes over its unfinished jobs within about 25 s (BullMQ's own setting: up to 90 s).
        lockDuration: 15_000,
        stalledInterval: 5_000,
        maxStalledCount: 3,
      }
    );

    worker.on("completed", (job) => {
      if (!job) return;
      console.log(`[Dispatch Queue] Completed ${job.name} job id=${job.id}`);
    });

    worker.on("failed", (job, error) => {
      if (!job || job.attemptsMade >= (job.opts?.attempts || 1)) {
        queueFailures.count += 1;
        queueFailures.lastAt = Date.now();
      }
      console.error(
        `[Dispatch Queue] Failed ${job?.name || "unknown"} job id=${job?.id || "n/a"}:`,
        error?.message || error
      );
    });

    await worker.waitUntilReady();
    // Technicians who became free some other way (finished a job, approved, moved into range) join
    // running rounds within 10 seconds (#45). Going on duty joins them at once (routes/technicians.js).
    lateJoinTimer = setInterval(() => {
      void joinRunningRounds(dependencies).catch((error) => console.error("[Dispatch Queue] Late join failed:", error?.message || error));
    }, 10_000);
    lateJoinTimer.unref();
    console.log(
      `[Dispatch Queue] Worker started. queue=${DISPATCH_QUEUE_NAME}, concurrency=${DISPATCH_WORKER_CONCURRENCY}, timeoutMs=${DISPATCH_OFFER_TIMEOUT_MS}`
    );
    return true;
  } catch (error) {
    console.error("[Dispatch Queue] Worker start failed:", error?.message || error);
    await stopDispatchQueueWorker();
    return false;
  }
}

export async function stopDispatchQueueWorker() {
  const closeSafely = async (resource, label) => {
    if (!resource) return;
    try {
      await resource.close();
    } catch (error) {
      console.error(`[Dispatch Queue] Failed to close ${label}:`, error?.message || error);
    }
  };

  clearInterval(lateJoinTimer);
  await closeSafely(worker, "worker");
  await lateJoinChain;
  await closeSafely(queueEvents, "queueEvents");
  await closeSafely(queue, "queue");

  worker = null;
  queueEvents = null;
  queue = null;

  const disconnectSafely = async (connection, label) => {
    if (!connection) return;
    try {
      await connection.quit();
    } catch {
      try {
        connection.disconnect();
      } catch (error) {
        console.error(`[Dispatch Queue] Failed to disconnect ${label}:`, error?.message || error);
      }
    }
  };

  await disconnectSafely(producerConnection, "producerConnection");
  await disconnectSafely(workerConnection, "workerConnection");
  await disconnectSafely(eventsConnection, "eventsConnection");

  producerConnection = null;
  workerConnection = null;
  eventsConnection = null;
}

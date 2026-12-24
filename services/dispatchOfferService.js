import { recordId, isRecordId } from "../models/identifiers.js";
import { retryOnDeadlock } from "./deadlockRetry.js";
import { buildDispatchPricingSnapshot, readDispatchPricingSnapshot } from './dispatchPricingService.js';
import { getVehicleServicePolicy, evaluateVehicleServiceSupport, chargingCompatibility, loadChargingServiceProfiles } from './vehicleServiceCompatibility.js';

function unavailable(message, code = 'offer_unavailable') {
  const error = new Error(message);
  error.code = code;
  error.statusCode = 409;
  return error;
}

/** Persist an immutable quote before any socket, push, or list can advertise it. */
export function createPricedDispatchOffer(pool, request, technician, options = {}) {
  // Inside the caller's transaction only the caller can start again.
  if (options.connection) return savePricedDispatchOffer(pool, request, technician, options);
  return retryOnDeadlock(() => savePricedDispatchOffer(pool, request, technician, options));
}

async function savePricedDispatchOffer(pool, request, technician, options) {
  const conn = options.connection || (pool.getConnection ? await pool.getConnection() : pool);
  const ownsTransaction = !options.connection && Boolean(pool.getConnection);
  try {
    if (ownsTransaction) await conn.beginTransaction();
    const [rows] = await conn.query('SELECT * FROM service_requests WHERE id = ? FOR UPDATE', [request.id]);
    const current = rows[0];
    const technicianId = recordId(technician.id ?? technician.technician_id);
    const status = String(current?.status || '').toLowerCase();
    if (!current || !['pending', 'assigned'].includes(status) ||
        (current.technician_id != null && recordId(current.technician_id) !== technicianId)) {
      throw unavailable('This request is no longer available for this technician.');
    }
    const policy = getVehicleServicePolicy(current);
    if (policy.family === 'ev' || policy.invalidCode) {
      let profile = technician;
      if (profile.vehicle_types == null) profile = (await conn.query('SELECT * FROM technicians WHERE id = ? LIMIT 1', [technicianId]))[0][0];
      if (profile) [profile] = await loadChargingServiceProfiles(conn, current, [profile]);
      const support = evaluateVehicleServiceSupport(current, profile);
      if (!support.eligible) throw unavailable('This technician does not support this vehicle and service combination.', support.code);
    }
    const charging = chargingCompatibility(current);
    if (!charging.eligible) throw unavailable('Choose a supported EV charging connector and vehicle brand.', charging.code);
    const snapshot = options.pricingSnapshot
      ? readDispatchPricingSnapshot(options.pricingSnapshot, { requestId: current.id, technicianId })
      : await buildDispatchPricingSnapshot({ request: current, technician, technicianId, connection: conn,
          ...(options.estimateEarning ? { estimateEarning: options.estimateEarning } : {}) });
    if (!snapshot) throw unavailable('No valid registered price is available for this offer.', 'pricing_unavailable');
    const expiresAt = options.expiresAt !== undefined ? options.expiresAt
      : new Date(Date.now() + (options.timeoutMs ?? 20_000));
    // An older offer to the same technician ends. It is looked up first: in MySQL an update that finds nothing still
    // locks the place in the table where it looked, and bookings made at the same moment then stopped each other
    // ("deadlock") and waited two seconds. The request's own row, locked above, keeps two rounds of it apart.
    const [older] = await conn.query("SELECT id FROM dispatch_offers WHERE service_request_id = ? AND technician_id = ? AND status = 'pending'", [current.id, technicianId]);
    for (const { id } of older || []) {
      await conn.query("UPDATE dispatch_offers SET status = 'expired', expires_at = COALESCE(expires_at, NOW()) WHERE id = ? AND status = 'pending'", [id]);
    }
    const [result] = await conn.query(
      "INSERT INTO dispatch_offers (service_request_id, technician_id, status, sent_at, expires_at, pricing_snapshot) VALUES (?, ?, 'pending', NOW(), ?, ?)",
      [current.id, technicianId, expiresAt, JSON.stringify(snapshot)]
    );
    if (!isRecordId(recordId(result.insertId))) throw unavailable('The priced offer could not be saved.');
    if (ownsTransaction) await conn.commit();
    return { id: recordId(result.insertId), technician_id: technicianId, pricing_snapshot: snapshot, expires_at: expiresAt };
  } catch (error) {
    if (ownsTransaction) await conn.rollback();
    throw error;
  } finally { if (ownsTransaction) conn.release(); }
}

/** Closes every open offer of a request that no longer needs a technician. Returns who had one. */
export async function closePendingOffers(conn, requestId) {
  const [open] = await conn.query("SELECT technician_id FROM dispatch_offers WHERE service_request_id = ? AND status = 'pending' FOR UPDATE", [requestId]);
  if (!open?.length) return [];
  await conn.execute("UPDATE dispatch_offers SET status = 'expired', expires_at = COALESCE(expires_at, NOW()) WHERE service_request_id = ? AND status = 'pending'", [requestId]);
  return [...new Set(open.map((offer) => String(offer.technician_id)))];
}

/** Closes the offer card on those technicians' phones, by socket and push. */
export function tellOffersClosed(sockets, technicianIds, requestId, message) {
  for (const id of technicianIds || []) {
    const technicianId = recordId(id);
    sockets.notifyTechnician(technicianId, "job:revoked", { requestId: String(requestId), jobId: String(requestId), code: "request_cancelled", message });
    sockets.io?.to(`technician_${technicianId}`).emit("job:list_update", { requestId: String(requestId), action: "revoked" });
  }
}

/** Same earnings meaning in queue, fallback, direct booking, list and push payloads. */
export function dispatchOfferPricingFields(offer) {
  const snapshot = readDispatchPricingSnapshot(offer?.pricing_snapshot);
  if (!snapshot) throw unavailable('The saved offer price is invalid.', 'pricing_unavailable');
  return { offerId: recordId(offer.id), offer_id: recordId(offer.id),
    amount: snapshot.technician_earning, priceAmount: snapshot.technician_earning,
    technicianEstimatedEarning: snapshot.technician_earning,
    technician_estimated_earning: snapshot.technician_earning,
    estimatedEarnings: snapshot.technician_earning,
    earningsSource: snapshot.earnings_source, earningsBreakdown: snapshot.pricing_breakdown,
    pricingBreakdown: snapshot.pricing_breakdown, finalEstimatedPrice: snapshot.customer_total_amount,
    expiresAt: offer.expires_at ?? null };
}

/**
 * The offers this technician can still answer, newest first, by the database's clock. The app asks for
 * them when it opens or reconnects, so a job card lost to a refresh comes back; the card's details come
 * from GET /api/service-requests/:id/technician-offer.
 */
export async function listOpenOffers(pool, technicianId) {
  const [rows] = await pool.query(
    `SELECT d.id AS offer_id, sr.id AS request_id, sr.service_type, sr.address,
            COALESCE(d.sent_at, sr.updated_at, sr.created_at) AS offered_at,
            TIMESTAMPDIFF(SECOND, NOW(), d.expires_at) AS seconds_left
     FROM dispatch_offers d
     JOIN service_requests sr ON sr.id = d.service_request_id
     WHERE d.technician_id = ?
       AND d.status = 'pending'
       AND (d.expires_at IS NULL OR d.expires_at > NOW())
       AND LOWER(COALESCE(sr.status, '')) IN ('pending', 'assigned', 'technician_assigned')
       AND (sr.technician_id = d.technician_id OR (sr.technician_id IS NULL AND d.pricing_snapshot IS NOT NULL))
     ORDER BY offered_at DESC, d.id DESC
     LIMIT 20`,
    [technicianId]
  );
  const seen = new Set();
  // One card per request: when it was offered again, the newest offer is the one that counts.
  return rows.filter((row) => !seen.has(row.request_id) && seen.add(row.request_id)).map((row) => ({
    requestId: recordId(row.request_id),
    offerId: recordId(row.offer_id),
    serviceType: row.service_type || null,
    address: row.address || null,
    sentAt: row.offered_at,
    expiresIn: row.seconds_left == null ? null : Math.max(0, Number(row.seconds_left)),
  }));
}

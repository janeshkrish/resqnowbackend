import { distanceMeters } from "./liveTrackingContract.js";
import { resolveLiveTrackingDestination } from "./liveTrackingRouteMetrics.js";
import { currentLiveTrackingRuntime } from "./liveTrackingRuntime.js";
import { normalizeStatusForWorkflow } from "./requestStatusWorkflow.js";

// "I've arrived" and "Reached drop" are compared with where the phone really is (T-12).
export const ARRIVAL_RADIUS_METERS = 200;
// A weak GPS signal may add this much, not more.
const MAX_GPS_ALLOWANCE_METERS = 100;
const LOOKUP_TIMEOUT_MS = 1_500;

export const isArrival = (status) => ["arrived", "arrived_pickup", "arrived_drop"].includes(String(status || ""));

/** The newest live position for this job (the driver's, when one was sent). Null when the phone sends none. */
export async function livePositionForJob({ technicianId, requestId, store = currentLiveTrackingRuntime()?.store }) {
  if (!store) return null;
  let timer;
  try {
    return await Promise.race([
      store.getForRequest(String(technicianId), String(requestId)),
      new Promise((resolve) => { timer = setTimeout(resolve, LOOKUP_TIMEOUT_MS, null); }),
    ]);
  } catch (error) {
    console.warn(`[Arrival check] No live position requestId=${requestId}:`, error?.message || error);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * How far the technician is from the place they say they reached.
 * { known: false } without a live position or a saved place: a phone without GPS must not stop a job.
 */
export function checkArrival({ request, status, position }) {
  const nextStatus = normalizeStatusForWorkflow(status, { serviceType: request.service_type }) || status;
  const place = resolveLiveTrackingDestination({ ...request, status: nextStatus });
  const lat = Number(position?.lat);
  const lng = Number(position?.lng);
  const where = nextStatus === "arrived_drop" ? "drop" : "pickup";
  if (!position || !place || !Number.isFinite(lat) || !Number.isFinite(lng)) return { known: false, where };
  const meters = Math.round(distanceMeters({ lat, lng }, place));
  const allowance = Math.min(Math.max(Number(position.accuracy) || 0, 0), MAX_GPS_ALLOWANCE_METERS);
  return { known: true, where, meters, tooFar: meters > ARRIVAL_RADIUS_METERS + allowance };
}

export const distanceText = (meters) => (meters >= 1000 ? `${(meters / 1000).toFixed(1)} km` : `${Math.round(meters / 10) * 10} m`);

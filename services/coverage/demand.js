import { canonicalizeServiceDomain, canonicalizeVehicleFamily } from "../serviceNormalization.js";
import { toPoint } from "./geo.js";
import { median, rows, toMs } from "./store.js";

export const DEMAND_DAYS = 90;
const DAY = 86_400_000;
// Longer than this is a clock or a record that was closed by hand, not a drive.
const MAX_MINUTES = 240;

const minutes = (from, to) => (from == null || to == null || to < from || to - from > MAX_MINUTES * 60_000 ? null : (to - from) / 60_000);

/**
 * What customers asked for, place by place: how many requests, how many found no technician, and how long
 * arrival really took. The clock runs from dispatch (the first technician was alerted) to arrival.
 */
export async function loadDemand({ pool, book, now = Date.now() }) {
  const since = new Date(now - DEMAND_DAYS * DAY);
  const [requests, offers, events] = await Promise.all([
    rows(pool, "SELECT id, service_type, vehicle_type, status, technician_id, location_lat, location_lng, created_at, dispatch_exhausted_at FROM service_requests WHERE created_at >= ?", [since]),
    rows(pool, "SELECT service_request_id, MIN(sent_at) AS sent_at FROM dispatch_offers WHERE sent_at >= ? GROUP BY service_request_id", [since]),
    rows(pool, "SELECT request_id, event_type, MIN(created_at) AS created_at FROM request_timeline WHERE event_type IN ('accepted', 'set_off', 'arrived') AND created_at >= ? GROUP BY request_id, event_type", [since]),
  ]);
  const sent = new Map(offers.map((row) => [String(row.service_request_id), toMs(row.sent_at)]));
  const times = new Map();
  for (const row of events) {
    const key = String(row.request_id);
    if (!times.has(key)) times.set(key, {});
    times.get(key)[row.event_type] = toMs(row.created_at);
  }
  const places = new Map();
  const ready = [];
  let placed = 0;
  for (const row of requests) {
    const key = String(row.id), event = times.get(key) || {}, dispatched = sent.get(key) ?? toMs(row.created_at);
    const setOff = minutes(dispatched, event.set_off ?? event.accepted);
    if (setOff != null && sent.has(key)) ready.push(setOff);
    const place = book.nearest(toPoint(row.location_lat, row.location_lng));
    if (!place) continue;
    placed += 1;
    if (!places.has(place.ref)) places.set(place.ref, []);
    const service = canonicalizeServiceDomain(String(row.service_type || "").replace(/^(car|bike|ev|commercial)-/i, "")) || "other";
    const vehicle = canonicalizeVehicleFamily(row.vehicle_type) || null;
    const arrival = minutes(dispatched, event.arrived);
    places.get(place.ref).push({ service, vehicle, none: row.dispatch_exhausted_at != null && row.technician_id == null, minutes: arrival == null ? null : Math.round(arrival) });
  }
  const middle = median(ready);
  return {
    days: DEMAND_DAYS, total: requests.length, placed,
    byPlace: Object.fromEntries(places),
    ready: { minutes: middle == null ? null : Math.round(middle * 10) / 10, jobs: ready.length },
  };
}

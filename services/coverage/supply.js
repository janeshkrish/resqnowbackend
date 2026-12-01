import { maskPhone } from "../adminMonitorService.js";
import { jobDispatchService } from "../jobDispatchService.js";
import { loadTechnicianFleetVehicles } from "../towTruckCapability.js";
import { canonicalizeServiceDomain } from "../serviceNormalization.js";
import { TOW_TRUCK_TYPES } from "../vehicleClasses.js";
import { loadBases } from "./bases.js";
import { toPoint } from "./geo.js";
import { baseOf } from "./places.js";
import { iso, parseJson, rows, toMs } from "./store.js";

export const VEHICLE_FAMILIES = Object.freeze(["car", "bike", "commercial", "ev"]);
const TOWING = "towing";
export const FREE_DAYS = 28;
const HOUR = 3_600_000;
const IST = 330 * 60_000;

/** The services on offer: the ones in the admin's service list, and any a technician already does. */
export async function loadServices(pool, technicians) {
  const listed = (await rows(pool, "SELECT service_name, service_slug FROM service_master WHERE active = 1"))
    .map((row) => canonicalizeServiceDomain(row.service_slug) || canonicalizeServiceDomain(row.service_name));
  const offered = technicians.flatMap((technician) => technician.services);
  return [...new Set([...listed, ...offered])].filter((service) => service && service !== "other");
}

/**
 * What a technician would be offered, asked of dispatch itself so the map can never disagree with it:
 * the same checks, for someone on duty, free, and standing where the customer is.
 */
export function capabilitiesOf(row, services, refused = null) {
  const here = { lat: 11, lng: 77 };
  const ready = { ...row, status: "approved", is_active: 1, is_available: 1, current_job_id: null, admin_hidden: 0, latitude: here.lat, longitude: here.lng };
  const can = [];
  for (const service of services) for (const vehicle of VEHICLE_FAMILIES) {
    for (const truck of service === TOWING ? TOW_TRUCK_TYPES : [null]) {
      const request = { service_type: service, vehicle_type: vehicle, location_lat: here.lat, location_lng: here.lng, ...(truck ? { tow_truck_type: truck } : {}) };
      const criteria = jobDispatchService.buildRequestCriteria(request);
      const { reasons } = jobDispatchService.evaluateTechnicianForRequest(ready, criteria);
      // Which plug a charging customer needs is only known when they ask, so it does not rule anyone out here.
      if (reasons.every((reason) => /^ev_(connector|brand)/.test(reason))) can.push([service, vehicle, truck].filter(Boolean).join("|"));
      else if (refused && !reasons.includes("service_mismatch")) refused.push(reasons);
    }
  }
  return can;
}

const domainsOf = (row) => {
  const listed = parseJson(row.specialties, []);
  return [...new Set([...(Array.isArray(listed) ? listed : []), row.service_type].map((value) => canonicalizeServiceDomain(value)).filter(Boolean))];
};

/**
 * How often each technician was logged in and not on a job, for every hour of the day (IST) over four weeks.
 * 0 to 1. Someone who joined last week is judged on that week.
 */
export function freeShares({ technicians, sessions, jobs, now }) {
  const start = now - FREE_DAYS * 24 * HOUR;
  const by = new Map(technicians.map((row) => [String(row.id), { from: Math.max(start, toMs(row.created_at) ?? start), on: new Float64Array(24), busy: new Float64Array(24) }]));
  const spread = (target, from, to) => {
    for (let at = from; at < to;) {
      const next = Math.min(to, (Math.floor((at + IST) / HOUR) + 1) * HOUR - IST);
      target[new Date(at + IST).getUTCHours()] += next - at;
      at = next;
    }
  };
  const merge = (list) => {
    const out = [];
    for (const [from, to] of list.sort((a, b) => a[0] - b[0])) {
      const last = out.at(-1);
      if (last && from <= last[1]) last[1] = Math.max(last[1], to);
      else out.push([from, to]);
    }
    return out;
  };
  const group = (list, read) => {
    const map = new Map();
    for (const row of list) {
      const item = by.get(String(row.technician_id));
      const span = item && read(row);
      if (!span || span[0] == null || span[1] == null) continue;
      const from = Math.max(item.from, span[0]), to = Math.min(now, span[1]);
      if (to <= from) continue;
      const key = String(row.technician_id);
      if (!map.has(key)) map.set(key, []);
      map.get(key).push([from, to]);
    }
    return map;
  };
  const on = group(sessions, (row) => [toMs(row.login_at), toMs(row.logout_at) ?? toMs(row.last_seen_at)]);
  const busy = group(jobs, (row) => [toMs(row.accepted_time) ?? toMs(row.started_at), toMs(row.completed_at) ?? toMs(row.cancelled_at)]);
  const result = {};
  for (const [id, item] of by) {
    const online = merge(on.get(id) || []);
    online.forEach(([from, to]) => spread(item.on, from, to));
    // Only the part of a job done while logged in takes away free time.
    for (const [from, to] of merge(busy.get(id) || [])) for (const [a, b] of online) if (Math.max(a, from) < Math.min(b, to)) spread(item.busy, Math.max(a, from), Math.min(b, to));
    const total = new Float64Array(24);
    if (item.from < now) spread(total, item.from, now);
    result[id] = Array.from(total, (ms, hour) => (ms > 0 ? Math.round(Math.max(0, Math.min(1, (item.on[hour] - item.busy[hour]) / ms)) * 1000) / 1000 : 0));
  }
  return result;
}

/** Every approved technician: where they are based, where they are, how far they go and what they can take. */
export async function loadSupply({ pool, book, settings, now = Date.now() }) {
  const since = new Date(now - FREE_DAYS * 24 * HOUR);
  const [raw, bases, sessions, jobs] = await Promise.all([
    rows(pool, "SELECT * FROM technicians WHERE LOWER(COALESCE(status, '')) = 'approved'"),
    loadBases(pool),
    rows(pool, "SELECT technician_id, login_at, logout_at, last_seen_at FROM technician_login_sessions WHERE COALESCE(logout_at, last_seen_at, login_at) >= ?", [since]),
    rows(pool, "SELECT technician_id, accepted_time, started_at, completed_at, cancelled_at FROM service_requests WHERE technician_id IS NOT NULL AND created_at >= ?", [since]),
  ]);
  const withFleet = raw.length ? await loadTechnicianFleetVehicles(pool, raw) : [];
  const listed = withFleet.map((row) => ({ row, services: domainsOf(row) }));
  const services = await loadServices(pool, listed);
  const free = freeShares({ technicians: raw, sessions, jobs, now });
  const technicians = listed.map(({ row, services: own }) => {
    const { point, source } = baseOf(row, bases.get(String(row.id)));
    const live = toPoint(row.current_lat ?? row.latitude, row.current_lng ?? row.longitude);
    const place = book.resolve({ point, state: row.state, district: row.district, locality: row.locality, region: row.region });
    const radius = Number(row.service_area_range);
    // Someone dispatch would offer nothing to: say why, in dispatch's own words, from the jobs they come closest to.
    const refused = [], can = capabilitiesOf(row, services, refused);
    const closest = refused.reduce((min, reasons) => Math.min(min, reasons.length), Infinity);
    const blocked = can.length ? [] : own.length ? [...new Set(refused.filter((reasons) => reasons.length === closest).flat())] : ["service_profile_missing"];
    return {
      id: row.id, name: row.name, owner: row.proprietor_name || null, phoneMasked: maskPhone(row.phone),
      base: point, baseSource: source, live, liveAt: iso(row.last_location_update), ...place,
      radiusKm: radius > 0 ? radius : settings.defaultRadiusKm, radiusSet: radius > 0,
      services: own, can, blocked, trucks: [...new Set(can.filter((key) => key.startsWith(`${TOWING}|`)).map((key) => key.split("|")[2]))],
      now: row.current_job_id != null ? "job" : Number(row.is_active) && Number(row.is_available) ? "free" : Number(row.is_active) ? "duty" : "off",
      hidden: Boolean(Number(row.admin_hidden)), free: free[String(row.id)],
    };
  });
  return { technicians, services };
}

import axios from "axios";
import { median, rows, toMs } from "./store.js";
import { distanceKm } from "./geo.js";
import { isPublicServer, mapSharing, userAgent } from "../mapSharing.js";

// Road times from every technician's shop to the places inside their radius, kept in the database. They are
// measured on real roads without traffic; live traffic is laid over them (traffic.js).
const MAX_KM = 60;
const PER_CALL = 90;
const FRESH_MS = 30 * 86_400_000;
const PAUSE_MS = 1_200; // between two requests to a route server of our own
const MAX_CALLS = 120;
const PUBLIC_OSRM = "public OSRM"; // the name its turns go by in routeService.js too

export const originKey = (point) => `${point.lat.toFixed(4)},${point.lng.toFixed(4)}`;

export function tableUrl(env = process.env) {
  const route = String(env.OSRM_CAR_ROUTE_URL || env.OSRM_ROUTE_URL || env.OSRM_URL || "https://router.project-osrm.org/route/v1/driving").replace(/\/+$/, "");
  return route.replace("/route/v1/", "/table/v1/");
}

export function createTravelRefresher({ http = axios, env = process.env, now = () => Date.now(), wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); }), warn = console.warn } = {}) {
  // The public server allows one request a second for all of us, customers' routes included.
  const shared = isPublicServer(tableUrl(env));
  let running = null;

  async function measure(origin, places) {
    const points = [origin, ...places].map((point) => `${point.lng},${point.lat}`).join(";");
    const response = await http.get(`${tableUrl(env)}/${points}`, { params: { sources: 0, annotations: "duration,distance" }, timeout: 20_000, validateStatus: () => true, headers: { Accept: "application/json", "User-Agent": userAgent(env) } });
    if (shared && [403, 429].includes(response.status)) await mapSharing().rest(PUBLIC_OSRM, response.status);
    const seconds = response.data?.durations?.[0], metres = response.data?.distances?.[0];
    if (response.status !== 200 || response.data?.code !== "Ok" || !Array.isArray(seconds)) throw new Error(`route server answered ${response.status}`);
    return places.map((place, i) => ({ ref: place.ref, seconds: seconds[i + 1], metres: metres?.[i + 1] ?? null })).filter((item) => Number.isFinite(item.seconds));
  }

  async function run(pool, { technicians, book }) {
    const saved = await rows(pool, "SELECT technician_id, place_ref, origin_key, measured_at FROM coverage_travel");
    const have = new Map(saved.map((row) => [`${row.technician_id}|${row.place_ref}`, row]));
    const result = { calls: 0, pairs: 0, failed: 0, left: 0 };
    for (const technician of technicians) {
      if (!technician.base) continue;
      const key = originKey(technician.base);
      const missing = book.near(technician.base, Math.min(MAX_KM, technician.radiusKm)).map(({ item }) => item).filter((place) => {
        const row = have.get(`${technician.id}|${place.ref}`);
        return !row || row.origin_key !== key || now() - (toMs(row.measured_at) ?? 0) > FRESH_MS;
      });
      for (let i = 0; i < missing.length; i += PER_CALL) {
        if (result.calls >= MAX_CALLS || result.failed >= 3) { result.left += missing.length - i; break; }
        if (shared && !(await mapSharing().turn(PUBLIC_OSRM, { maxWaitMs: 60_000, wait }))) { result.left += missing.length - i; break; }
        const batch = missing.slice(i, i + PER_CALL);
        result.calls += 1;
        try {
          const found = await measure(technician.base, batch);
          if (found.length) {
            await pool.query(
              "INSERT INTO coverage_travel (technician_id, place_ref, origin_key, seconds, metres, measured_at) VALUES ? ON DUPLICATE KEY UPDATE origin_key = VALUES(origin_key), seconds = VALUES(seconds), metres = VALUES(metres), measured_at = VALUES(measured_at)",
              [found.map((item) => [technician.id, item.ref, key, Math.round(item.seconds), item.metres == null ? null : Math.round(item.metres), new Date(now())])]
            );
          }
          result.pairs += found.length;
        } catch (error) {
          result.failed += 1;
          warn(`[coverage] road times: ${error.message}`);
        }
        if (!shared) await wait(PAUSE_MS);
      }
    }
    return result;
  }

  return {
    get running() { return Boolean(running); },
    refresh(pool, data) {
      running ||= run(pool, data).finally(() => { running = null; });
      return running;
    },
  };
}

/** The stored times that still belong to where each technician is based, and how fast roads are around here. */
export async function loadTravel(pool, { technicians, book }) {
  const byId = new Map(technicians.filter((technician) => technician.base).map((technician) => [String(technician.id), { technician, key: originKey(technician.base) }]));
  const times = {};
  const paces = [];
  const byDistrict = new Map();
  for (const row of await rows(pool, "SELECT technician_id, place_ref, origin_key, seconds FROM coverage_travel")) {
    const owner = byId.get(String(row.technician_id));
    if (!owner || owner.key !== row.origin_key) continue;
    (times[owner.technician.id] ||= {})[row.place_ref] = Number(row.seconds);
    const place = book.place(row.place_ref);
    const km = place ? distanceKm(owner.technician.base, place) : null;
    if (!(km >= 1)) continue;
    const pace = Number(row.seconds) / km;
    paces.push(pace);
    if (!byDistrict.has(place.districtRef)) byDistrict.set(place.districtRef, []);
    byDistrict.get(place.districtRef).push(pace);
  }
  // Seconds of driving per straight-line kilometre, learned from the measured roads: used between places.
  return { times, pace: median(paces), paceByDistrict: Object.fromEntries([...byDistrict].map(([ref, list]) => [ref, median(list)])), measured: paces.length };
}

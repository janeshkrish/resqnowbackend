import * as db from "../../db.js";
import { ensureCoverageSchema } from "../../models/coverageSchema.js";
import { rememberSignupPoints } from "./bases.js";
import { loadDemand } from "./demand.js";
import { distanceKm, toPoint } from "./geo.js";
import { createCoverageImporter } from "./importer.js";
import { loadPlaceBook } from "./places.js";
import { forgetOldProspects, markJoined } from "./prospects.js";
import { getCoverageSettings } from "./settings.js";
import { iso, rows } from "./store.js";
import { loadSupply } from "./supply.js";
import { ROUND_MS, createTraffic } from "./traffic.js";
import { createTravelRefresher, loadTravel } from "./travel.js";

const SNAPSHOT_MS = 30_000;
const PLACES_MS = 6 * 3_600_000;
const NEAR_LIMIT = 8;

/** Everything behind the coverage pages, and the background work that keeps it current. */
export function createCoverage({
  getPool = db.getPool, now = () => Date.now(), warn = console.warn,
  importer = createCoverageImporter({ getPool, now, warn }), travel = createTravelRefresher({ now, warn }), traffic = createTraffic({ now, warn }),
} = {}) {
  let snapshot = null;
  let working = null;
  let trafficAt = 0;
  let placesAt = 0;

  async function facts(pool) {
    const settings = await getCoverageSettings(pool);
    const book = await loadPlaceBook(pool, { now: now() });
    const [supply, demand] = await Promise.all([loadSupply({ pool, book, settings, now: now() }), loadDemand({ pool, book, now: now() })]);
    return { settings, book, demand, ...supply };
  }

  async function build(pool) {
    const { settings, book, demand, technicians, services } = await facts(pool);
    const [roads, live, districts, prospects] = await Promise.all([
      loadTravel(pool, { technicians, book }), traffic.load(pool, book),
      rows(pool, "SELECT osm_ref, name, state, status, last_error, imported_at FROM coverage_districts"),
      rows(pool, "SELECT place_ref, COUNT(*) AS n FROM technician_prospects WHERE stage NOT IN ('joined', 'no', 'dnc') AND place_ref IS NOT NULL GROUP BY place_ref"),
    ]);
    // A few jobs, often our own trials, would say technicians set off in seconds: measured only once there are enough.
    const measured = { minutes: demand.ready.jobs >= settings.readyMinJobs ? demand.ready.middle : null, jobs: demand.ready.jobs, needed: settings.readyMinJobs };
    return {
      generatedAt: new Date(now()).toISOString(),
      settings: { ...settings, readyMinutes: settings.readyMinutes ?? measured.minutes, readyMeasured: measured, readySetByAdmin: settings.readyMinutes != null },
      services, districts: book.districts, places: book.places.map(({ ref, name, kind, lat, lng, districtRef }) => ({ ref, name, kind, lat, lng, districtRef })),
      technicians, demand: { days: demand.days, total: demand.total, placed: demand.placed, byPlace: demand.byPlace },
      travel: roads, traffic: live,
      prospects: Object.fromEntries(prospects.map((row) => [String(row.place_ref), Number(row.n)])),
      work: {
        importing: importer.running, measuringRoads: travel.running,
        districts: districts.map((row) => ({ ref: String(row.osm_ref), name: row.name, state: row.state, status: row.status, error: row.last_error || null, importedAt: iso(row.imported_at) })),
      },
    };
  }

  /** One pass of the background work, in order: each step needs what the one before it found. */
  async function pass() {
    const pool = await getPool();
    await ensureCoverageSchema({ getPool });
    await rememberSignupPoints(pool);
    if (now() - placesAt > PLACES_MS || (await rows(pool, "SELECT osm_ref FROM coverage_districts WHERE status <> 'ready' LIMIT 1")).length) {
      const result = await importer.sync();
      if (!result.failed) placesAt = now();
      snapshot = null;
    }
    const data = await facts(pool);
    await travel.refresh(pool, data);
    // A minute early is on time: waiting for the next pass would make every round ten minutes late.
    if (now() - trafficAt >= ROUND_MS - 60_000) {
      trafficAt = now();
      await traffic.sample(pool, data);
    }
    await markJoined(pool, { now: now() });
    await forgetOldProspects(pool, { keepDays: data.settings.prospectKeepDays, now: now() });
    snapshot = null;
  }

  return {
    traffic, importer,
    ensure: () => ensureCoverageSchema({ getPool }),
    /** Runs the background work unless it is already running. Never throws: a page must not fail because of it. */
    work() {
      working ||= pass().catch((error) => warn(`[coverage] background work stopped: ${error?.message || error}`)).finally(() => { working = null; });
      return working;
    },
    get working() { return Boolean(working); },
    forget() { snapshot = null; },
    async map(pool) {
      if (!snapshot || now() - snapshot.at >= SNAPSHOT_MS) {
        const entry = { at: now(), value: build(pool) };
        snapshot = entry;
        entry.value.catch(() => { if (snapshot === entry) snapshot = null; });
      }
      return snapshot.value;
    },
    /** How long each of the nearest technicians needs right now, in this minute's traffic, to one point. */
    async arrivals(pool, { lat, lng, technicianIds = [], from = "base" }) {
      const point = toPoint(lat, lng);
      if (!point) return { error: "Choose a place on the map." };
      const { technicians, settings } = await this.map(pool);
      const wanted = new Set((Array.isArray(technicianIds) ? technicianIds : []).map(String));
      const near = technicians.filter((technician) => wanted.has(String(technician.id)))
        .map((technician) => ({ technician, origin: from === "live" ? technician.live : technician.base }))
        .filter(({ origin }) => origin).map((item) => ({ ...item, km: distanceKm(item.origin, point) }))
        .sort((a, b) => a.km - b.km).slice(0, NEAR_LIMIT);
      const minutes = await traffic.exactMinutes(near.map(({ origin }) => origin), point, pool);
      return {
        at: new Date(now()).toISOString(), readyMinutes: settings.readyMinutes,
        rows: near.map(({ technician, km }, i) => ({ technicianId: technician.id, km: Math.round(km * 10) / 10, driveMinutes: minutes[i] ? Math.round(minutes[i].minutes * 10) / 10 : null, trafficAware: Boolean(minutes[i]?.trafficAware), provider: minutes[i]?.provider ?? null })),
      };
    },
    /** Keeps places, roads and traffic current for as long as the server runs. */
    start({ everyMs = 10 * 60_000, firstMs = 15_000 } = {}) {
      if (String(process.env.COVERAGE_JOBS_ENABLED ?? "true").trim().toLowerCase() === "false") return () => {};
      const first = setTimeout(() => void this.work(), firstMs);
      const timer = setInterval(() => void this.work(), everyMs);
      first.unref?.();
      timer.unref?.();
      return () => { clearTimeout(first); clearInterval(timer); };
    },
  };
}

export const coverage = createCoverage();

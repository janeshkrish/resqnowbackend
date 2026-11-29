import axios from "axios";
import { toPoint, insideRings, joinRings, simplifyRing } from "./geo.js";
import { forgetPlaceBook } from "./places.js";
import { parseJson, rows, toMs } from "./store.js";

// Place names, districts and borders come from OpenStreetMap (© OpenStreetMap contributors, ODbL), for the
// districts our own technicians and requests are in. Public servers are slow, so this runs in the background.
const OVERPASS_URLS = ["https://overpass-api.de/api/interpreter", "https://maps.mail.ru/osm/tools/overpass/api/interpreter", "https://overpass.kumi.systems/api/interpreter"];
const configuredUrls = (env) => String(env.COVERAGE_OVERPASS_URLS || "").split(",").map((url) => url.trim()).filter(Boolean);
const userAgentOf = (env) => env.LOCATION_PROVIDER_USER_AGENT || "ResQNow/1.0 (support@resqnow.com)";
const PLACE_KINDS = ["city", "town", "suburb", "quarter", "neighbourhood", "village", "hamlet"];
const RETRY_MS = 30 * 60_000;
const REFRESH_MS = 60 * 86_400_000;
const PAUSE_MS = 2_000;
const MAX_DISCOVERIES = 12;

const nameOf = (tags = {}) => String(tags["name:en"] || tags.name || "").replace(/\s+/g, " ").replace(/\s+district$/i, "").trim().slice(0, 160);

export function createCoverageImporter({
  getPool, http = axios, now = () => Date.now(), env = process.env, urls = null,
  wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); }), warn = console.warn,
} = {}) {
  const servers = urls || (configuredUrls(env).length ? configuredUrls(env) : OVERPASS_URLS);
  let running = null;

  async function overpass(query) {
    const tried = [];
    for (const url of servers) {
      try {
        const response = await http.post(url, new URLSearchParams({ data: query }).toString(), {
          timeout: 120_000, validateStatus: () => true,
          headers: { "Content-Type": "application/x-www-form-urlencoded", "User-Agent": userAgentOf(env), Accept: "application/json" },
        });
        // A server that ran out of time still answers 200, with a remark and only part of the list.
        if (response.status === 200 && Array.isArray(response.data?.elements) && !/error|timed out/i.test(String(response.data.remark || ""))) return response.data.elements;
        tried.push(response.data?.remark ? "incomplete" : response.status);
      } catch (error) { tried.push(error?.code || "network"); }
    }
    throw new Error(`OpenStreetMap did not answer (${tried.join(", ")})`);
  }

  /** Every point that matters: where technicians are based or were last seen, and where help was asked for. */
  async function pointsOfInterest(pool) {
    const [bases, technicians, requests] = await Promise.all([
      rows(pool, "SELECT latitude, longitude FROM technician_bases"),
      rows(pool, "SELECT latitude, longitude FROM technicians WHERE LOWER(COALESCE(status, '')) = 'approved'"),
      rows(pool, "SELECT location_lat AS latitude, location_lng AS longitude FROM service_requests WHERE created_at >= ?", [new Date(now() - 365 * 86_400_000)]),
    ]);
    return [...bases, ...technicians, ...requests].map((row) => toPoint(row.latitude, row.longitude)).filter(Boolean);
  }

  async function discover(pool) {
    const known = (await rows(pool, "SELECT osm_ref, outline FROM coverage_districts")).map((row) => ({ ref: String(row.osm_ref), outline: parseJson(row.outline, []) || [] }));
    const asked = new Set();
    let found = 0;
    for (const point of await pointsOfInterest(pool)) {
      if (known.some((district) => insideRings(point, district.outline))) continue;
      const key = `${point.lat.toFixed(1)},${point.lng.toFixed(1)}`;
      if (asked.has(key)) continue;
      if (asked.size >= MAX_DISCOVERIES) break;
      asked.add(key);
      const areas = await overpass(`[out:json][timeout:60];is_in(${point.lat},${point.lng})->.a;rel(pivot.a)["boundary"="administrative"]["admin_level"~"^(4|5)$"];out tags;`);
      await wait(PAUSE_MS);
      const state = areas.find((area) => area.tags?.admin_level === "4"), district = areas.find((area) => area.tags?.admin_level === "5");
      if (!state || !district || !nameOf(district.tags) || known.some((item) => item.ref === String(district.id))) continue;
      await pool.execute(
        "INSERT INTO coverage_districts (osm_ref, name, state) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE name = VALUES(name), state = VALUES(state)",
        [district.id, nameOf(district.tags), nameOf(state.tags)]
      );
      known.push({ ref: String(district.id), outline: [] });
      found += 1;
    }
    return found;
  }

  async function importDistrict(pool, ref) {
    const [relation] = await overpass(`[out:json][timeout:90];rel(${ref});out geom;`);
    const ways = (relation?.members || []).filter((member) => member.type === "way" && Array.isArray(member.geometry))
      .map((member) => member.geometry.filter(Boolean).map((node) => [node.lon, node.lat]));
    const outline = joinRings(ways).map((ring) => simplifyRing(ring)).filter((ring) => ring.length > 3);
    if (!outline.length) throw new Error("The border could not be read");
    await wait(PAUSE_MS);
    const nodes = await overpass(`[out:json][timeout:90];area(${3_600_000_000 + Number(ref)})->.a;node(area.a)["place"~"^(${PLACE_KINDS.join("|")})$"]["name"];out qt;`);
    const places = nodes.filter((node) => nameOf(node.tags) && toPoint(node.lat, node.lon)).map((node) => [node.id, ref, nameOf(node.tags), node.tags.place, node.lat, node.lon]);
    if (!places.length) throw new Error("No places were found");
    for (let i = 0; i < places.length; i += 200) {
      await pool.query(
        "INSERT INTO coverage_places (osm_ref, district_ref, name, kind, latitude, longitude) VALUES ? ON DUPLICATE KEY UPDATE district_ref = VALUES(district_ref), name = VALUES(name), kind = VALUES(kind), latitude = VALUES(latitude), longitude = VALUES(longitude)",
        [places.slice(i, i + 200)]
      );
    }
    await pool.execute("UPDATE coverage_districts SET status = 'ready', outline = ?, last_error = NULL, imported_at = ? WHERE osm_ref = ?", [JSON.stringify(outline), new Date(now()), ref]);
    return places.length;
  }

  async function run() {
    const pool = await getPool();
    const result = { found: 0, imported: 0, failed: 0 };
    try {
      result.found = await discover(pool);
    } catch (error) {
      result.failed += 1;
      warn(`[coverage] looking for districts stopped: ${error.message}`);
    }
    for (const district of await rows(pool, "SELECT osm_ref, status, attempted_at, imported_at FROM coverage_districts")) {
      const due = district.status === "ready" ? now() - (toMs(district.imported_at) ?? 0) > REFRESH_MS : true;
      if (!due || now() - (toMs(district.attempted_at) ?? 0) < RETRY_MS) continue;
      await pool.execute("UPDATE coverage_districts SET attempted_at = ? WHERE osm_ref = ?", [new Date(now()), district.osm_ref]);
      try {
        await importDistrict(pool, district.osm_ref);
        result.imported += 1;
        forgetPlaceBook(pool);
      } catch (error) {
        result.failed += 1;
        warn(`[coverage] district ${district.osm_ref} was not imported: ${error.message}`);
        await pool.execute("UPDATE coverage_districts SET status = IF(status = 'ready', 'ready', 'failed'), last_error = ? WHERE osm_ref = ?", [String(error.message).slice(0, 255), district.osm_ref]);
      }
      await wait(PAUSE_MS);
    }
    return result;
  }

  return {
    get running() { return Boolean(running); },
    /** One import at a time; a second call joins the first. */
    sync() {
      running ||= run().finally(() => { running = null; });
      return running;
    },
  };
}

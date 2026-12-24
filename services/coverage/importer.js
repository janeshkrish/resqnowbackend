import axios from "axios";
import { toPoint, insideRings, joinRings, simplifyRing } from "./geo.js";
import { forgetPlaceBook } from "./places.js";
import { parseJson, rows, toMs } from "./store.js";
import { placesInTile, tilesFor } from "./tiles.js";
import { isPublicServer, mapSharing, userAgent } from "../mapSharing.js";

// Place names, districts and borders come from OpenStreetMap (© OpenStreetMap contributors, ODbL), for the
// districts our own technicians and requests are in. Each step asks a quick server first (Nominatim for a district
// and its border, OpenFreeMap's tiles for the names) and the slow, often overloaded Overpass only if that fails.
const OVERPASS_URLS = ["https://overpass-api.de/api/interpreter", "https://maps.mail.ru/osm/tools/overpass/api/interpreter", "https://overpass.kumi.systems/api/interpreter"];
const configuredUrls = (env) => String(env.COVERAGE_OVERPASS_URLS || "").split(",").map((url) => url.trim()).filter(Boolean);
const PLACE_KINDS = ["city", "town", "suburb", "quarter", "neighbourhood", "village", "hamlet"];
const RETRY_MS = 9 * 60_000;
const REFRESH_MS = 60 * 86_400_000;
const PAUSE_MS = 1_500;
const TILE_ZOOM = 12;
const TILES_AT_ONCE = 6;
const MAX_TILES = 900;
const MAX_DISCOVERIES = 12;

const nameOf = (tags = {}) => String(tags["name:en"] || tags.name || "").replace(/\s+/g, " ").replace(/\s+district$/i, "").trim().slice(0, 160);

export function createCoverageImporter({
  getPool, http = axios, now = () => Date.now(), env = process.env, urls = null,
  wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); }), warn = console.warn,
} = {}) {
  const servers = urls || (configuredUrls(env).length ? configuredUrls(env) : OVERPASS_URLS);
  const nominatim = String(env.NOMINATIM_BASE_URL || "https://nominatim.openstreetmap.org").replace(/\/+$/, "");
  const tileSource = String(env.COVERAGE_TILES_URL || "https://tiles.openfreemap.org/planet").trim();
  const headers = { "User-Agent": userAgent(env), Accept: "application/json" };
  let running = null;

  async function askNominatim(path, params) {
    // The public server allows one request a second for all of us, customers' addresses included.
    const shared = isPublicServer(nominatim);
    if (shared && !(await mapSharing().turn("public Nominatim", { maxWaitMs: 60_000, wait }))) throw new Error("Nominatim is being left alone for a while");
    const response = await http.get(`${nominatim}${path}`, { timeout: 20_000, validateStatus: () => true, headers, params: { format: "jsonv2", "accept-language": "en", ...params } });
    if (shared && [403, 429].includes(response.status)) await mapSharing().rest("public Nominatim", response.status);
    if (response.status !== 200 || !response.data || response.data.error) throw new Error(`Nominatim did not answer (${response.status})`);
    return response.data;
  }

  /** The first way that works. What went wrong with each is kept, so an admin can see why a district is missing. */
  async function firstOf(...ways) {
    const wrong = [];
    for (const way of ways) {
      try { return await way(); } catch (error) { wrong.push(error?.message || error?.code || "network"); }
    }
    throw new Error(wrong.join("; "));
  }

  async function overpass(query) {
    const tried = [];
    for (const url of servers) {
      try {
        const response = await http.post(url, new URLSearchParams({ data: query }).toString(), {
          timeout: 120_000, validateStatus: () => true,
          headers: { "Content-Type": "application/x-www-form-urlencoded", "User-Agent": userAgent(env), Accept: "application/json" },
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

  async function districtFromNominatim({ lat, lng }) {
    const found = await askNominatim("/reverse", { lat, lon: lng, zoom: 6, addressdetails: 1 });
    // Rank 10 is a district. Anything else (a state, the sea) is not one, and the other server is asked.
    if (found.osm_type !== "relation" || Number(found.place_rank) !== 10) throw new Error("No district at this point");
    const name = nameOf({ name: found.name }), state = nameOf({ name: found.address?.state || found.address?.territory });
    if (!name || !state) throw new Error("The district has no name");
    return { id: found.osm_id, name, state };
  }
  async function districtFromOverpass({ lat, lng }) {
    const areas = await overpass(`[out:json][timeout:60];is_in(${lat},${lng})->.a;rel(pivot.a)["boundary"="administrative"]["admin_level"~"^(4|5)$"];out tags;`);
    const state = areas.find((area) => area.tags?.admin_level === "4"), district = areas.find((area) => area.tags?.admin_level === "5");
    return state && district && nameOf(district.tags) ? { id: district.id, name: nameOf(district.tags), state: nameOf(state.tags) } : null;
  }

  const tidy = (rings) => {
    const outline = rings.map((ring) => simplifyRing(ring)).filter((ring) => ring.length > 3);
    if (!outline.length) throw new Error("The border could not be read");
    return outline;
  };
  async function borderFromNominatim(ref) {
    const [found] = await askNominatim("/lookup", { osm_ids: `R${ref}`, polygon_geojson: 1, polygon_threshold: 0.0005 });
    const shape = found?.geojson;
    if (shape?.type === "Polygon") return tidy(shape.coordinates);
    if (shape?.type === "MultiPolygon") return tidy(shape.coordinates.flat());
    throw new Error("The border could not be read");
  }
  async function borderFromOverpass(ref) {
    const [relation] = await overpass(`[out:json][timeout:90];rel(${ref});out geom;`);
    const ways = (relation?.members || []).filter((member) => member.type === "way" && Array.isArray(member.geometry))
      .map((member) => member.geometry.filter(Boolean).map((node) => [node.lon, node.lat]));
    return tidy(joinRings(ways));
  }

  async function placesFromTiles(outline) {
    const source = await http.get(tileSource, { timeout: 20_000, validateStatus: () => true, headers });
    const address = source.status === 200 ? source.data?.tiles?.[0] : null;
    if (!address) throw new Error(`The map tiles did not answer (${source.status})`);
    const tiles = tilesFor(outline, TILE_ZOOM);
    if (tiles.length > MAX_TILES) throw new Error("The district is too large for the map tiles");
    const found = new Map();
    const take = async (tile) => {
      const response = await http.get(address.replace("{z}", tile.z).replace("{x}", tile.x).replace("{y}", tile.y), { timeout: 20_000, responseType: "arraybuffer", validateStatus: () => true, headers: { ...headers, Accept: "*/*" } });
      // A tile of open sea is answered with nothing. Any other trouble would leave a hole in the list, so it fails the district.
      if (response.status === 204 || response.status === 404) return;
      if (response.status !== 200) throw new Error(`A map tile did not answer (${response.status})`);
      for (const place of placesInTile(Buffer.from(response.data), tile)) found.set(place.id, place);
    };
    for (let i = 0; i < tiles.length; i += TILES_AT_ONCE) await Promise.all(tiles.slice(i, i + TILES_AT_ONCE).map((tile) => take(tile).catch(() => take(tile))));
    const places = [...found.values()].filter((place) => PLACE_KINDS.includes(place.kind) && insideRings(place, outline));
    if (!places.length) throw new Error("No places were found");
    return places;
  }
  async function placesFromOverpass(ref) {
    const nodes = await overpass(`[out:json][timeout:90];area(${3_600_000_000 + Number(ref)})->.a;node(area.a)["place"~"^(${PLACE_KINDS.join("|")})$"]["name"];out qt;`);
    const places = nodes.map((node) => ({ id: node.id, name: nameOf(node.tags), kind: node.tags?.place, lat: node.lat, lng: node.lon }));
    if (!places.some((place) => place.name)) throw new Error("No places were found");
    return places;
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
      const district = await firstOf(() => districtFromNominatim(point), () => districtFromOverpass(point));
      await wait(PAUSE_MS);
      if (!district || known.some((item) => item.ref === String(district.id))) continue;
      await pool.execute(
        "INSERT INTO coverage_districts (osm_ref, name, state) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE name = VALUES(name), state = VALUES(state)",
        [district.id, district.name, district.state]
      );
      known.push({ ref: String(district.id), outline: [] });
      found += 1;
    }
    return found;
  }

  async function importDistrict(pool, ref) {
    const outline = await firstOf(() => borderFromNominatim(ref), () => borderFromOverpass(ref));
    await wait(PAUSE_MS);
    const places = (await firstOf(() => placesFromTiles(outline), () => placesFromOverpass(ref)))
      .map((place) => [place.id, ref, nameOf({ name: place.name }), place.kind, place.lat, place.lng]).filter(([, , name, , lat, lng]) => name && toPoint(lat, lng));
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

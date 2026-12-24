import axios from "axios";
import { roundMoney } from "../utils/money.js";
import { RouteServiceError } from "./routeServiceError.js";
import { normalizeRoutePoints } from "./routePointNormalizer.js";
import { restOfRoute } from "./routeRemainder.js";
import { isPublicServer, mapSharing, userAgent } from "./mapSharing.js";
import { mayAskTomTom } from "./tomtomBudget.js";
import { simplifyRing } from "./coverage/geo.js";

const ROUTE_TIMEOUT_MS = Math.max(1500, Number(process.env.ROUTE_PROVIDER_TIMEOUT_MS || process.env.TOWING_ROUTE_TIMEOUT_MS || 6500));
// Roads hardly change, so a route is kept for three days.
const ROUTE_CACHE_TTL_MS = Math.max(30_000, Number(process.env.ROUTE_CACHE_TTL_MS || 3 * 24 * 60 * 60 * 1000));
const TRIP_TTL_MS = 30 * 60 * 1000;
const ROUTE_RETRY_ATTEMPTS = Math.max(1, Math.min(3, Number(process.env.ROUTE_PROVIDER_RETRY_ATTEMPTS || 2)));
const ROUTE_RETRY_DELAY_MS = Math.max(100, Number(process.env.ROUTE_PROVIDER_RETRY_DELAY_MS || 250));
export { normalizeRoutePoints } from "./routePointNormalizer.js";

const PUBLIC_OSRM_URL = "https://router.project-osrm.org/route/v1/driving";
// TomTom also refuses bursts, and one booking may ask for 25 routes at once.
const TOMTOM_PACE = { everyMs: 200, maxWaitMs: 3_000 };
const TOMTOM_MODES = { car: "car", "two-wheeler": "motorcycle", "commercial-tow": "truck" };

export function normalizeRouteVehicleMode(value) {
  const normalized = String(value || "").trim().toLowerCase();
  if (/bike|motorcycle|scooter|two.?wheel/.test(normalized)) return "two-wheeler";
  if (/tow|truck|flatbed|commercial|heavy/.test(normalized)) return "commercial-tow";
  return "car";
}

function getOsrmBaseUrl(vehicleMode, env) {
  const modeSpecificUrl = vehicleMode === "two-wheeler"
    ? env.OSRM_TWO_WHEELER_ROUTE_URL
    : vehicleMode === "commercial-tow"
      ? env.OSRM_COMMERCIAL_ROUTE_URL
      : env.OSRM_CAR_ROUTE_URL;
  return String(
    modeSpecificUrl ||
      env.OSRM_ROUTE_URL ||
      env.OSRM_URL ||
      PUBLIC_OSRM_URL
  ).replace(/\/+$/, "");
}

function coordinatesToPolyline(coordinates = []) {
  return coordinates
    .map((entry) => {
      if (!Array.isArray(entry) || entry.length < 2) return null;
      const lng = Number(entry[0]);
      const lat = Number(entry[1]);
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
      return [lat, lng];
    })
    .filter(Boolean);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRetryableRouteError(error) {
  if (error instanceof RouteServiceError) return false;
  return !error?.status || error.status === 429 || error.status >= 500;
}

async function withRouteRetry(operation) {
  let lastError = null;
  for (let attempt = 1; attempt <= ROUTE_RETRY_ATTEMPTS; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      lastError = error;
      if (attempt >= ROUTE_RETRY_ATTEMPTS || !isRetryableRouteError(error)) break;
      await sleep(ROUTE_RETRY_DELAY_MS * attempt);
    }
  }
  throw lastError;
}

const noRoad = () => new RouteServiceError(
  "Unable to calculate a road route for these locations. Please adjust the pickup or drop location.",
  502,
  "route_unavailable"
);

// What is saved of a route: { provider, distanceMeters, durationSeconds, coordinates }.
function usableRoute(found) {
  if (!(found.distanceMeters > 0) || !(found.durationSeconds > 0) || coordinatesToPolyline(found.coordinates).length < 3) throw noRoad();
  return found;
}

const osrmRoute = (route) => ({
  provider: "osrm",
  distanceMeters: Number(route?.distance || 0),
  durationSeconds: Number(route?.duration || 0),
  coordinates: Array.isArray(route?.geometry?.coordinates) ? route.geometry.coordinates : [],
});

/** The answer the app and the towing price read; the same whoever found the route. */
function routeAnswer(found, vehicleMode) {
  const { provider, distanceMeters, durationSeconds, coordinates } = usableRoute(found);
  const distanceKm = roundMoney(distanceMeters / 1000);
  const durationMinutes = Math.max(1, Math.round(durationSeconds / 60));
  return {
    provider,
    source: provider,
    distanceKm,
    distance_km: distanceKm,
    durationMinutes,
    estimatedDuration: durationMinutes,
    estimated_duration: durationMinutes,
    geometry: {
      type: "LineString",
      coordinates,
    },
    polyline: coordinatesToPolyline(coordinates),
    vehicleMode,
    vehicle_mode: vehicleMode,
    trafficAware: false,
    traffic_aware: false,
    tollDetected: false,
    toll_detected: false,
    summary: `${provider === "tomtom" ? "TomTom" : "OSRM"} ${vehicleMode} route`,
    warnings: [],
    calculatedAt: new Date().toISOString(),
  };
}

export function normalizeOsrmRoute(route, _points, vehicleMode = "car") {
  return routeAnswer(osrmRoute(route), normalizeRouteVehicleMode(vehicleMode));
}

/** Refused or down: 403, 429, 5xx, or no answer at all. */
const isRefusal = (error) => [401, 403].includes(error?.status) || isRetryableRouteError(error);

export function createRouteService({ http = axios, env = process.env, sharing = mapSharing(), mayAsk = mayAskTomTom, warn = console.warn } = {}) {
  // Statuses are turned into plain errors here: a library error carries the address, and TomTom's has the key in it.
  async function askServer(name, url, params, headers = {}) {
    let response;
    try {
      response = await http.get(url, { timeout: ROUTE_TIMEOUT_MS, params, headers: { Accept: "application/json", ...headers }, validateStatus: () => true });
    } catch (error) {
      throw new Error(`${name} ${error?.code === "ECONNABORTED" ? "timed out" : "could not be reached"}`);
    }
    if (response.status === 400) throw noRoad();
    if (response.status !== 200) throw Object.assign(new Error(`${name} answered ${response.status}`), { status: response.status });
    return response.data?.routes?.[0];
  }

  async function askOsrm(baseUrl, { points, overview }) {
    const path = points.map((point) => `${point.lng},${point.lat}`).join(";");
    const route = await askServer("OSRM", `${baseUrl}/${path}`, { overview, alternatives: false, steps: false, geometries: "geojson" }, { "User-Agent": userAgent(env) });
    return usableRoute(osrmRoute(route));
  }

  async function askTomTom(key, { points, overview, vehicleMode }) {
    const baseUrl = String(env.TOMTOM_ROUTE_BASE_URL || "https://api.tomtom.com").trim().replace(/\/+$/, "");
    const path = points.map((point) => `${point.lat},${point.lng}`).join(":");
    const route = await askServer("TomTom", `${baseUrl}/routing/1/calculateRoute/${path}/json`, {
      key, traffic: false, travelMode: TOMTOM_MODES[vehicleMode], routeType: "fastest", routeRepresentation: "polyline",
    });
    const line = (route?.legs || []).flatMap((leg) => leg.points || []).map((point) => [Number(point.longitude), Number(point.latitude)])
      .filter(([lng, lat], i, all) => !i || lng !== all[i - 1][0] || lat !== all[i - 1][1]);
    const found = usableRoute({ provider: "tomtom", distanceMeters: Number(route?.summary?.lengthInMeters || 0), durationSeconds: Number(route?.summary?.travelTimeInSeconds || 0), coordinates: line });
    if (overview === "full") return found;
    // OSRM's "simplified" is the shape seen with the whole route on the screen; TomTom always sends every bend.
    const width = (axis) => {
      const [low, high] = line.reduce(([from, to], point) => [Math.min(from, point[axis]), Math.max(to, point[axis])], [Infinity, -Infinity]);
      return high - low;
    };
    return { ...found, coordinates: simplifyRing(line, Math.max(width(0), width(1)) / 400) };
  }

  /** Our own server first, then TomTom while the month's budget allows, then the public server, one request a second. */
  async function findRoute(request) {
    const baseUrl = getOsrmBaseUrl(request.vehicleMode, env);
    const own = !isPublicServer(baseUrl);
    const tomtomKey = request.tomtom ? String(env.TOMTOM_API_KEY || "").trim() : "";
    const ways = [
      own && {
        name: "own route server",
        allowed: () => sharing.turn("own route server", { everyMs: 1 }),
        ask: () => withRouteRetry(() => askOsrm(baseUrl, request)),
        rests: isRefusal,
      },
      tomtomKey && {
        name: "TomTom routes",
        allowed: async () => (await sharing.turn("TomTom routes", TOMTOM_PACE)) && mayAsk("routing", request.use),
        ask: () => askTomTom(tomtomKey, request),
        // One slow answer is no reason to send everyone to the public server.
        rests: (error) => [401, 403, 429].includes(error?.status),
      },
      {
        name: "public OSRM",
        allowed: () => sharing.turn("public OSRM", request.use === "operations" ? { maxWaitMs: 1_100 } : {}),
        ask: () => askOsrm(own ? PUBLIC_OSRM_URL : baseUrl, request),
        rests: isRefusal,
      },
    ].filter(Boolean);
    let unavailable = null;
    for (const way of ways) {
      if (!(await way.allowed())) continue;
      try {
        return await way.ask();
      } catch (error) {
        if (error instanceof RouteServiceError) { unavailable = error; continue; }
        warn(`[Route Service] ${way.name} failed:`, error.message);
        if (way.rests(error)) await sharing.rest(way.name, error.status || "no answer");
      }
    }
    throw unavailable || new RouteServiceError("Route provider failed.", 502, "route_failed");
  }

  /**
   * A road route. `use`: who asks, for TomTom's budget (tomtomBudget.js). `tomtom: false`: not from TomTom.
   * `moving: true`: a map that follows someone, who may already be on a route found for them.
   */
  async function getRoute(input = {}) {
    const points = normalizeRoutePoints(input.points || []);
    const overview = String(input.overview || "full").trim().toLowerCase() === "simplified" ? "simplified" : "full";
    const vehicleMode = normalizeRouteVehicleMode(input.vehicleMode ?? input.vehicle_mode);
    // About 11 metres: a parked phone's position moves by as much.
    const places = points.map((point) => `${point.lat.toFixed(4)},${point.lng.toFixed(4)}`);
    const tripKey = input.moving && overview === "full" && points.length === 2 ? `trip:${vehicleMode}:${places[1]}` : null;
    if (tripKey) {
      const rest = restOfRoute(await sharing.read(tripKey), points[0]);
      if (rest) return routeAnswer(rest, vehicleMode);
    }
    // A route that starts at someone on the road is not asked for again later, and its long line fills Redis.
    const found = await sharing.saved(`route:${vehicleMode}:${overview}:${places.join(";")}`, async () => ({
      value: await findRoute({ points, overview, vehicleMode, use: input.use, tomtom: input.tomtom !== false }),
      ttlMs: tripKey ? Math.min(TRIP_TTL_MS, ROUTE_CACHE_TTL_MS) : ROUTE_CACHE_TTL_MS,
    }));
    if (tripKey) await sharing.keep(tripKey, found, TRIP_TTL_MS);
    return routeAnswer(found, vehicleMode);
  }

  return { getRoute };
}

let service = null;
export const getRoute = (input) => (service ??= createRouteService()).getRoute(input);

export function normalizeRouteServiceError(error) {
  if (error instanceof RouteServiceError) {
    return {
      statusCode: error.statusCode,
      payload: { error: error.message, code: error.code },
    };
  }
  return {
    statusCode: 500,
    payload: { error: "Failed to calculate route.", code: "route_failed" },
  };
}

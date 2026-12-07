import axios from 'axios';
import { distanceMeters } from './liveTrackingContract.js';
import { getEvModelService } from './evModels.js';
import { batteryAlongLegs, pctPerKm, planStops } from './evTripPlanner.js';
import { energyModel, estimateWeightKg, flatProfile, profileFromProgress } from './evEnergy.js';
import { detectBrand } from './evChargingService.js';
import { placeFromTomTom, plugFromTomTom } from './tomtomPlaces.js';

// "Will I make it?": can the driver reach a place on the charge they have now, and if not,
// where should they charge on the way. Everything is looked up live when asked:
// - the road route, distance and drive time with today's traffic: TomTom Calculate Route;
// - chargers along that route that take the car's plug: TomTom Along Route Search;
// - which of the chosen chargers are free right now: TomTom EV Charging Availability.
// The car's energy use is the driver's own dashboard reading (charge % and range shown).
// Called with the server's key only; no provider error (which carries the key) leaves here.

export const TOMTOM_ROUTE_URL = 'https://api.tomtom.com/routing/1/calculateRoute';
export const TOMTOM_ALONG_ROUTE_URL = 'https://api.tomtom.com/search/2/searchAlongRoute';
export const TOMTOM_AVAILABILITY_URL = 'https://api.tomtom.com/search/2/chargingAvailability.json';
const EV_STATION_CATEGORY = '7309';
const EV_STATION_CATEGORY_NAME = 'electric vehicle station';
const SEARCHES_AT_ONCE = 2;
// The car plugs the app offers, as TomTom's connector names for the along-route search.
const TOMTOM_CONNECTORS = {
  CCS2: ['IEC62196Type2CCS'],
  CCS1: ['IEC62196Type1CCS'],
  CHAdeMO: ['Chademo'],
  'Type 2': ['IEC62196Type2Outlet', 'IEC62196Type2CableAttached'],
  'Type 1': ['IEC62196Type1'],
  'Type 3': ['IEC62196Type3'],
  'GB/T': ['GBT20234Part2', 'GBT20234Part3'],
  Tesla: ['Tesla'],
  'Home socket': ['StandardHouseholdCountrySpecific'],
  'Industrial socket': ['IEC60309AC1PhaseBlue', 'IEC60309AC3PhaseRed', 'IEC60309DCWhite'],
};
export const TRIP_PLUGS = Object.keys(TOMTOM_CONNECTORS);
const MAX_ROUTE_POINTS_OUT = 800;

export class EvTripError extends Error {
  constructor(message, statusCode, code) {
    super(message);
    this.name = 'EvTripError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

const bounded = (value, fallback, min, max) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.min(max, Math.max(min, parsed)) : fallback;
};

export function getEvTripConfig(env = process.env) {
  return {
    tomtomKey: String(env.TOMTOM_API_KEY || '').trim(),
    // How far off the route a charger may be, as extra driving time.
    maxDetourSeconds: Math.round(bounded(env.EV_TRIP_MAX_DETOUR_SECONDS, 900, 60, 3600)),
    // Along-route searches per trip; each returns up to 20 chargers.
    maxSearches: Math.round(bounded(env.EV_TRIP_MAX_SEARCHES, 12, 1, 30)),
    // Route points sent with each along-route search.
    maxSearchPoints: Math.round(bounded(env.EV_TRIP_SEARCH_POINTS, 400, 20, 2000)),
    timeoutMs: Math.round(bounded(env.EV_TRIP_TIMEOUT_MS, 10_000, 2_000, 30_000)),
    // How long to wait before trying a search again when TomTom says too many requests.
    retryAfterMs: Math.round(bounded(env.EV_TRIP_RETRY_AFTER_MS, 1_000, 0, 10_000)),
    // Minutes a stop costs beyond charging (parking, plugging in, paying), used only to prefer
    // fewer stops when choosing; never added to the times shown.
    stopMinutes: bounded(env.EV_TRIP_STOP_MINUTES, 5, 0, 30),
    // A route averaging at least this speed (km/h, without traffic hold-ups) is called a fast
    // road, where the battery drains faster than the dashboard's range suggests.
    fastRoadKmh: bounded(env.EV_TRIP_FAST_ROAD_KMH, 60, 30, 150),
  };
}

const fail = (message, code = 'ev_trip_invalid') => { throw new EvTripError(message, 400, code); };

function point(value, label) {
  const lat = Number(value?.lat);
  const lng = Number(value?.lng ?? value?.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180 || (lat === 0 && lng === 0)) {
    fail(`Pass a valid ${label} lat and lng.`, `ev_trip_${label}_invalid`);
  }
  const name = typeof value?.label === 'string' ? value.label.trim().slice(0, 160) : '';
  return { lat, lng, label: name || undefined };
}

function numberIn(value, label, min, max, { optional = false } = {}) {
  if (optional && (value === undefined || value === null || value === '')) return undefined;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) fail(`${label} must be between ${min} and ${max}.`);
  return parsed;
}

/** The trip as asked, checked. The car's specs come from Open EV Data when a model id is given. */
export function parseTripInput(body = {}) {
  const vehicle = body.vehicle || {};
  const plugs = [...new Set((Array.isArray(vehicle.plugs) ? vehicle.plugs : []).map(String))].filter((plug) => TRIP_PLUGS.includes(plug));
  const input = {
    from: point(body.from, 'from'),
    to: point(body.to, 'to'),
    chargePct: numberIn(body.chargePct, 'Battery now', 1, 100),
    rangeKm: numberIn(body.rangeKm, 'Range shown', 1, 2000),
    reservePct: numberIn(body.reservePct, 'Arrive with at least', 0, 50),
    chargeToPct: numberIn(body.chargeToPct, 'Charge up to', 20, 100),
    vehicle: {
      modelId: typeof vehicle.modelId === 'string' && vehicle.modelId.trim() ? vehicle.modelId.trim().slice(0, 64) : undefined,
      kind: vehicle.kind === 'two-wheeler' ? 'two-wheeler' : 'car',
      batteryKWh: numberIn(vehicle.batteryKWh, 'Battery size', 0.5, 300, { optional: true }),
      maxDcKW: numberIn(vehicle.maxDcKW, 'Fast charging', 1, 1000, { optional: true }),
      maxAcKW: numberIn(vehicle.maxAcKW, 'AC charging', 0.5, 50, { optional: true }),
      plugs,
    },
  };
  if (input.chargeToPct <= input.reservePct) fail('Charge up to must be more than the battery you want to arrive with.');
  if (!input.vehicle.modelId && !input.vehicle.batteryKWh) fail('Pick your car or enter its battery size.', 'ev_trip_vehicle_required');
  if (!input.vehicle.modelId && !plugs.length) fail('Pick the plug your car uses.', 'ev_trip_vehicle_required');
  // A two-wheeler charges through its own small charger, far slower than the charging point;
  // without its speed every charge time would be wrong.
  if (input.vehicle.kind === 'two-wheeler' && !input.vehicle.modelId && !input.vehicle.maxAcKW) {
    fail('Pick how long a full charge takes at home.', 'ev_trip_charge_time_required');
  }
  return input;
}

/** Cumulative distance (km) at each route point. */
function cumulativeKm(points) {
  const out = [0];
  for (let i = 1; i < points.length; i += 1) out.push(out[i - 1] + distanceMeters(points[i - 1], points[i]) / 1000);
  return out;
}

/** Every n-th point so at most `max` remain, always keeping the first and last. */
export function thin(points, max) {
  if (points.length <= max) return points;
  const stride = (points.length - 1) / (max - 1);
  return Array.from({ length: max }, (_, i) => points[Math.round(i * stride)]);
}

/** The route cut into pieces of about `chunkKm`, each with where it starts along the route. */
export function routeChunks(points, chunkKm) {
  const along = cumulativeKm(points);
  const chunks = [];
  let start = 0;
  while (start < points.length - 1) {
    let end = start + 1;
    while (end < points.length - 1 && along[end] - along[start] < chunkKm) end += 1;
    chunks.push({ startKm: along[start], points: points.slice(start, end + 1) });
    start = end;
  }
  return chunks;
}

/**
 * Battery % used along the route: TomTom's point-by-point figures with hills when it gave them;
 * else its route total spread evenly; else the dashboard's flat rate.
 */
export function profileFor(base, batteryKWh, use) {
  if (base.energyKWh !== undefined && batteryKWh > 0) {
    const detailed = profileFromProgress({ progress: base.progress, totalKWh: base.energyKWh, batteryKWh, routeKm: base.km });
    if (detailed) return detailed;
    const totalPct = (base.energyKWh / batteryKWh) * 100;
    if (base.km > 0 && totalPct > 0) return { ...flatProfile(totalPct / base.km, base.km), hills: true };
  }
  return flatProfile(use, base.km);
}

/** Runs `task` on each item, at most `atOnce` at a time, keeping the order of the items. */
export async function inTurns(items, atOnce, task) {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await task(items[index], index);
    }
  };
  await Promise.all(Array.from({ length: Math.min(atOnce, items.length) }, worker));
  return results;
}

/** The point `km` along the route. */
function pointAtKm(points, km) {
  const along = cumulativeKm(points);
  const index = along.findIndex((value) => value >= km);
  const at = index === -1 ? points[points.length - 1] : points[index];
  return { lat: Number(at.lat.toFixed(5)), lng: Number(at.lng.toFixed(5)) };
}

export function createEvTripService({
  http = axios,
  config: given = getEvTripConfig(),
  models = getEvModelService(),
  now = Date.now,
  warn = console.warn,
  wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
  // Any setting not given takes its usual value.
  const config = { ...getEvTripConfig({}), ...given };
  async function call(request, label) {
    try {
      return await http.request({ timeout: config.timeoutMs, validateStatus: () => true, headers: { Accept: 'application/json' }, ...request });
    } catch (error) {
      warn(`[EV Trip] TomTom ${label} ${error?.code === 'ECONNABORTED' ? 'timed out' : 'unreachable'}.`);
      return null;
    }
  }

  async function routeOnce(stops, travelMode, energy) {
    const path = stops.map((stop) => `${stop.lat},${stop.lng}`).join(':');
    const params = {
      key: config.tomtomKey,
      traffic: true,
      departAt: 'now',
      routeType: 'fastest',
      travelMode,
      computeTravelTimeFor: 'all',
      routeRepresentation: 'polyline',
    };
    if (energy) {
      // TomTom's electric consumption model: the dashboard's flat rate, plus hills from its own
      // elevation data, reported for every point along the route.
      Object.assign(params, {
        vehicleEngineType: 'electric',
        constantSpeedConsumptionInkWhPerHundredkm: `50,${energy.flatKWhPer100Km}`,
        // Hills by weight and drivetrain efficiency. (TomTom took the per-1,000 m altitude figures
        // but left climbs out of its answers on Indian roads.)
        vehicleWeight: energy.weightKg,
        uphillEfficiency: energy.uphillEfficiency,
        downhillEfficiency: energy.downhillEfficiency,
        extendedRouteRepresentation: ['distance', 'consumption'],
      });
    }
    return call({
      method: 'GET',
      url: `${TOMTOM_ROUTE_URL}/${path}/json`,
      params,
      paramsSerializer: { indexes: null },
    }, 'route');
  }

  async function route(stops, travelMode, energy) {
    let response = await routeOnce(stops, travelMode, energy);
    let withEnergy = Boolean(energy);
    if (energy && response?.status === 400 && !['NO_ROUTE_FOUND', 'MAP_MATCHING_FAILURE'].includes(response.data?.detailedError?.code)) {
      // If TomTom won't take the energy figures, the trip is still checked at the dashboard's rate.
      warn(`[EV Trip] TomTom refused the energy model (${response.data?.detailedError?.code || 400}); using the flat rate.`);
      response = await routeOnce(stops, travelMode, null);
      withEnergy = false;
    }
    const found = response?.status === 200 ? response.data?.routes?.[0] : null;
    if (found?.summary && Array.isArray(found.legs)) {
      const kwh = (value) => (withEnergy && Number.isFinite(value) ? value : undefined);
      return {
        km: found.summary.lengthInMeters / 1000,
        minutes: found.summary.travelTimeInSeconds / 60,
        delayMinutes: (found.summary.trafficDelayInSeconds || 0) / 60,
        energyKWh: kwh(found.summary.batteryConsumptionInkWh),
        progress: withEnergy && Array.isArray(found.progress) ? found.progress : undefined,
        legs: found.legs.map((leg) => ({
          km: leg.summary.lengthInMeters / 1000,
          minutes: leg.summary.travelTimeInSeconds / 60,
          delayMinutes: (leg.summary.trafficDelayInSeconds || 0) / 60,
          energyKWh: kwh(leg.summary.batteryConsumptionInkWh),
        })),
        points: found.legs.flatMap((leg) => (leg.points || []).map((p) => ({ lat: p.latitude, lng: p.longitude }))),
      };
    }
    const code = response?.data?.detailedError?.code || response?.data?.error?.code;
    if (response && (code === 'NO_ROUTE_FOUND' || code === 'MAP_MATCHING_FAILURE')) {
      throw new EvTripError('There’s no road route to that place.', 422, 'ev_trip_no_route');
    }
    if (response) warn(`[EV Trip] TomTom route failed (${response.status}${code ? ` ${code}` : ''}).`);
    throw new EvTripError('Couldn’t get the route right now. Try again.', 502, 'ev_trip_route_failed');
  }

  /** A TomTom search call that waits and tries once more if TomTom says too many requests. */
  async function callPaced(request, label) {
    const response = await call(request, label);
    if (response?.status !== 429) return response;
    await wait(config.retryAfterMs);
    return call(request, label);
  }

  async function chargersAlong(chunk, plugs) {
    const params = {
      key: config.tomtomKey,
      maxDetourTime: config.maxDetourSeconds,
      limit: 20,
      categorySet: EV_STATION_CATEGORY,
      spreadingMode: 'plan',
      detourOffset: true,
      language: 'en-GB',
      view: 'IN',
    };
    const connectorSet = plugs.flatMap((plug) => TOMTOM_CONNECTORS[plug] || []).join(',');
    const request = (extra, query = '') => callPaced({
      method: 'POST',
      url: `${TOMTOM_ALONG_ROUTE_URL}/${encodeURIComponent(query)}.json`,
      params: { ...params, ...extra },
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      data: { route: { points: thin(chunk.points, config.maxSearchPoints).map((p) => ({ lat: p.lat, lon: p.lng })) } },
    }, 'along-route search');
    const resultsOf = (response) => (Array.isArray(response?.data?.results) ? response.data.results : []);
    let response = await request(connectorSet ? { connectorSet } : {});
    // If TomTom doesn't take a connector name, or finds nothing with it, search without it;
    // plugs are checked below anyway.
    if (connectorSet && (response?.status === 400 || (response?.status === 200 && !resultsOf(response).length))) {
      response = await request({});
    }
    // Searching by category alone needs no words; if TomTom insists on some, use the category's own name.
    if (response?.status === 400) response = await request({}, EV_STATION_CATEGORY_NAME);
    if (response?.status !== 200) {
      if (response) warn(`[EV Trip] TomTom along-route search failed (${response.status}).`);
      return null;
    }
    const found = resultsOf(response);
    const candidates = found.map((result) => {
      const place = placeFromTomTom(result, 'ev', { detectBrand, fallbackName: 'EV charging station' });
      const offset = Number(result.detourOffset);
      if (!place || !Number.isFinite(offset)) return null;
      return {
        id: place.id,
        name: place.name,
        brand: place.brand,
        address: place.address,
        phone: place.phone,
        lat: place.latitude,
        lng: place.longitude,
        connectors: place.connectors || [],
        offsetKm: chunk.startKm + offset / 1000,
        detourKm: Math.max(0, Number(result.detourDistance) || 0) / 1000,
        detourMinutes: Math.max(0, Number(result.detourTime) || 0) / 60,
        availabilityId: typeof result.dataSources?.chargingAvailability?.id === 'string' ? result.dataSources.chargingAvailability.id : undefined,
      };
    }).filter(Boolean);
    if (found.length && !candidates.some((candidate) => candidate.connectors.length)) {
      warn(`[EV Trip] TomTom along-route search found ${found.length} chargers but none with plug details.`);
    }
    return { found: found.map((result) => result?.id).filter(Boolean), candidates };
  }

  /** Free and total points of this plug type right now, or undefined when TomTom doesn't share it. */
  async function liveAvailability(stop) {
    if (!stop.availabilityId) return undefined;
    const response = await call({
      method: 'GET',
      url: TOMTOM_AVAILABILITY_URL,
      params: { key: config.tomtomKey, chargingAvailability: stop.availabilityId },
    }, 'availability');
    const connectors = response?.status === 200 && Array.isArray(response.data?.connectors) ? response.data.connectors : [];
    const mine = connectors.filter((connector) => plugFromTomTom(connector?.type) === stop.plug.type);
    if (!mine.length) return undefined;
    const sum = (pick) => mine.reduce((total, connector) => total + (Number(pick(connector)) || 0), 0);
    const total = sum((connector) => connector.total);
    const available = sum((connector) => connector.availability?.current?.available);
    const known = total - sum((connector) => connector.availability?.current?.unknown);
    return known > 0 ? { available, total } : undefined;
  }

  async function vehicleFor(input) {
    const chosen = input.vehicle;
    if (chosen.modelId) {
      const model = await models.get(chosen.modelId).catch(() => null);
      if (model) {
        return {
          name: model.name,
          kind: model.kind,
          batteryKWh: model.batteryKWh,
          plugs: model.plugs,
          maxDcKW: model.maxDcKW,
          maxAcKW: model.maxAcKW,
          curve: model.curve,
        };
      }
      if (!chosen.batteryKWh || !chosen.plugs.length) {
        throw new EvTripError('Couldn’t load that car’s details. Enter its battery size and plug instead.', 502, 'ev_trip_model_unavailable');
      }
    }
    return { kind: chosen.kind, batteryKWh: chosen.batteryKWh, plugs: chosen.plugs, maxDcKW: chosen.maxDcKW, maxAcKW: chosen.maxAcKW };
  }

  async function checkTrip(body) {
    const input = parseTripInput(body);
    if (!config.tomtomKey) throw new EvTripError('The trip check is not set up.', 503, 'ev_trip_unavailable');
    const vehicle = await vehicleFor(input);
    if (!vehicle.plugs.length) fail('Pick the plug your car uses.', 'ev_trip_vehicle_required');
    const travelMode = vehicle.kind === 'two-wheeler' ? 'motorcycle' : 'car';
    const startedAt = now();
    const energy = vehicle.batteryKWh ? energyModel({ chargePct: input.chargePct, rangeKm: input.rangeKm, vehicle }) : null;
    const base = await route([input.from, input.to], travelMode, energy);
    const use = pctPerKm(input);
    const profile = profileFor(base, vehicle.batteryKWh, use);
    const trip = { ...input, vehicle, profile };

    let plan = planStops({ ...trip, routeKm: base.km, candidates: [], stopMinutes: config.stopMinutes });
    let searched = 0;
    let found;
    let searchFailed = false;
    if (plan.status !== 'direct') {
      // Search the route in pieces of half a full charge's reach, so every stretch the car
      // could reach on one charge has its own results.
      const windowKm = (input.chargeToPct - input.reservePct) / use;
      const chunkKm = Math.max(windowKm / 2, base.km / config.maxSearches);
      const chunks = routeChunks(base.points, chunkKm).slice(0, config.maxSearches);
      const results = await inTurns(chunks, SEARCHES_AT_ONCE, (chunk) => chargersAlong(chunk, vehicle.plugs));
      searched = results.filter(Boolean).length;
      searchFailed = searched === 0;
      found = new Set(results.filter(Boolean).flatMap((result) => result.found)).size;
      const byId = new Map();
      for (const candidate of results.filter(Boolean).flatMap((result) => result.candidates)) {
        const seen = byId.get(candidate.id);
        if (!seen || candidate.detourMinutes < seen.detourMinutes) byId.set(candidate.id, candidate);
      }
      plan = planStops({ ...trip, routeKm: base.km, candidates: [...byId.values()], stopMinutes: config.stopMinutes });
    }
    if (searchFailed) throw new EvTripError('Couldn’t find chargers on the way right now. Try again.', 502, 'ev_trip_search_failed');

    let final = base;
    let stops = plan.stops;
    let arrivePct = plan.arrivePct;
    if (plan.status === 'stops') {
      final = await route([input.from, ...stops.map((stop) => ({ lat: stop.lat, lng: stop.lng })), input.to], travelMode, energy);
      const legsPct = final.legs.map((leg) => (leg.energyKWh !== undefined ? (leg.energyKWh / vehicle.batteryKWh) * 100 : undefined));
      const timeline = batteryAlongLegs({ ...trip, legsKm: final.legs.map((leg) => leg.km), legsPct, stops });
      stops = stops.map((stop, index) => ({ ...stop, ...timeline[index] }));
      arrivePct = timeline[timeline.length - 1].arrivePct;
    }

    const live = await Promise.all(stops.map(liveAvailability));
    const chargeMinutes = stops.reduce((total, stop) => total + stop.chargeMinutes, 0);
    const driveMinutes = Math.round(final.minutes);
    const totalMinutes = driveMinutes + chargeMinutes;
    const reachable = plan.status !== 'unreachable';
    const movingHours = (base.minutes - base.delayMinutes) / 60;
    const avgSpeedKmh = movingHours > 0 ? Math.round(base.km / movingHours) : undefined;
    const notes = [];
    if (avgSpeedKmh >= config.fastRoadKmh) notes.push('fast_road');
    if (!vehicle.curve && stops.some((stop) => stop.plug.current === 'DC' && stop.leavePct > 80)) notes.push('no_curve');
    if (!vehicle.maxAcKW && stops.some((stop) => stop.plug.current === 'AC')) notes.push('ac_rate_unknown');
    return {
      status: plan.status,
      checkedAt: new Date(startedAt).toISOString(),
      from: input.from,
      to: input.to,
      distanceKm: Math.round(final.km * 10) / 10,
      driveMinutes,
      trafficDelayMinutes: Math.round(final.delayMinutes),
      chargeMinutes,
      totalMinutes: reachable ? totalMinutes : undefined,
      arriveAt: reachable ? new Date(startedAt + totalMinutes * 60_000).toISOString() : undefined,
      arrivePct: reachable ? arrivePct : undefined,
      reservePct: input.reservePct,
      chargeToPct: input.chargeToPct,
      vehicle: { name: vehicle.name, batteryKWh: vehicle.batteryKWh, plugs: vehicle.plugs, curveUsed: Boolean(vehicle.curve) },
      stops: stops.map((stop, index) => ({
        id: stop.id,
        name: stop.name,
        brand: stop.brand,
        address: stop.address,
        phone: stop.phone,
        lat: stop.lat,
        lng: stop.lng,
        atKm: Math.round(stop.offsetKm),
        detourMinutes: Math.round(stop.detourMinutes),
        plug: { type: stop.plug.type, current: stop.plug.current, kw: stop.plug.ratedKw },
        arrivePct: stop.arrivePct,
        leavePct: stop.leavePct,
        chargeMinutes: stop.chargeMinutes,
        live: live[index],
      })),
      runsOutAtKm: reachable ? undefined : plan.runsOutAtKm,
      reserveAtKm: reachable ? undefined : plan.reserveAtKm,
      runsOutAt: reachable ? undefined : pointAtKm(base.points, plan.runsOutAtKm),
      chargersSearched: plan.status === 'direct' ? undefined : searched,
      chargersFound: found,
      avgSpeedKmh,
      // Hills: the extra battery the climbs take on this route (negative when it's mostly downhill).
      energy: {
        hills: profile.hills,
        hillsPct: profile.hills ? Math.round((profile.totalPct - base.km * use) * 10) / 10 : undefined,
        weightKg: profile.hills ? estimateWeightKg(vehicle) : undefined,
      },
      notes,
      route: thin(final.points, MAX_ROUTE_POINTS_OUT).map((p) => [Number(p.lat.toFixed(5)), Number(p.lng.toFixed(5))]),
      sources: { route: 'TomTom', chargers: plan.status === 'direct' ? undefined : 'TomTom', specs: input.vehicle.modelId && vehicle.name ? 'Open EV Data' : undefined },
    };
  }

  return { checkTrip };
}

let service = null;
export function getEvTripService() {
  if (!service) service = createEvTripService();
  return service;
}

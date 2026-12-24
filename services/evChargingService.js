import axios from 'axios';
import { distanceMeters } from './liveTrackingContract.js';
import { openFromRanges, searchTomTomPlaces } from './tomtomPlaces.js';
import { mayAskTomTom } from './tomtomBudget.js';

// Nearby EV charging stations and fuel pumps for the customer radar, from TomTom's
// place search. TomTom is called only from here with the server-side key; the
// browser gets normalized places. Fields TomTom does not return stay undefined:
// nothing about a place (plugs, power, hours, availability) is inferred.

// Brands we can show a logo for, matched on the place name.
const BRANDS = {
  fuel: [
    ['indianoil', /indian\s*oil|\biocl?\b/i],
    ['bpcl', /bharat\s*petroleum|\bbpcl\b/i],
    ['hpcl', /hindustan\s*petroleum|\bhpcl\b|\bhp\s+(petrol|pump|fuel|filling)/i],
    ['nayara', /nayara|\bessar\b/i],
    ['shell', /\bshell\b/i],
    ['jiobp', /jio[\s-]*bp|reliance\s*(bp|petrol|fuel)/i],
  ],
  ev: [
    ['tatapower', /tata\s*power|ez\s*charge/i],
    ['statiq', /statiq/i],
    ['jiobp', /jio[\s-]*bp|bp\s*pulse/i],
    ['bpcl', /bharat\s*petroleum|\bbpcl\b/i],
    ['indianoil', /indian\s*oil|\biocl?\b/i],
    ['hpcl', /hindustan\s*petroleum|\bhpcl\b/i],
    ['chargezone', /charge\s*zone/i],
    ['zeon', /\bzeon\b/i],
    ['ather', /\bather\b/i],
  ],
};

export function detectBrand(name, kind = 'ev') {
  const value = String(name || '');
  const match = (BRANDS[kind] || []).find(([, pattern]) => pattern.test(value));
  return match ? match[0] : undefined;
}

const KINDS = {
  ev: { fallbackName: 'EV charging station', label: 'EV charging stations', envPrefix: 'EV_SEARCH' },
  fuel: { fallbackName: 'Fuel station', label: 'Fuel stations', envPrefix: 'FUEL_SEARCH' },
};

// The radar searches between 500 m and 10 km around the customer.
const MIN_RADIUS_METERS = 500;
const MAX_RADIUS_METERS = 10_000;
const MAX_CACHE_ENTRIES = 500;

const boundedNumber = (value, fallback, min, max) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.min(max, Math.max(min, parsed)) : fallback;
};

export function getEvChargingConfig(env = process.env, kind = 'ev') {
  const prefix = KINDS[kind].envPrefix;
  return {
    kind,
    provider: 'tomtom',
    tomtomKey: String(env.TOMTOM_API_KEY || '').trim(),
    defaultRadiusMeters: boundedNumber(env[`${prefix}_RADIUS_METERS`], 5_000, MIN_RADIUS_METERS, MAX_RADIUS_METERS),
    timeoutMs: boundedNumber(env[`${prefix}_TIMEOUT_MS`], 5_000, 1_000, 15_000),
    searchCacheTtlMs: boundedNumber(env[`${prefix}_CACHE_TTL_MS`], 15 * 60_000, 60_000, 24 * 60 * 60_000),
  };
}

export const getFuelStationConfig = (env = process.env) => getEvChargingConfig(env, 'fuel');

export class EvChargingError extends Error {
  constructor(message, statusCode, code, { providerStatus = null } = {}) {
    super(message);
    this.name = 'EvChargingError';
    this.statusCode = statusCode;
    this.code = code;
    this.providerStatus = providerStatus;
  }
}

const text = (value) => (typeof value === 'string' && value.trim() ? value.trim() : undefined);

const istMinutesNow = (nowMs) => {
  const ist = new Date(nowMs + 5.5 * 60 * 60_000);
  return ist.getUTCHours() * 60 + ist.getUTCMinutes();
};

/**
 * Open/closed only when the hours are unambiguous: round-the-clock, or one
 * daily HH:MM-HH:MM window. Anything else stays unknown, with the raw hours shown.
 */
export function openStatusFromHours(hours, nowMs = Date.now()) {
  const value = text(hours);
  if (!value) return undefined;
  const namesDays = /\b(mon|tue|wed|thu|fri|sat|sun)/i.test(value);
  const everyDay = !namesDays || /mon\w*\s*(-|to)\s*sun|daily|all\s*days|every\s*day/i.test(value);
  if (!everyDay) return undefined;
  if (/24\s*(x|\*)\s*7|24\s*hours?|open\s*24|00:00\s*-\s*(23:59|24:00)/i.test(value)) return true;
  const windows = [...value.matchAll(/(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})/g)];
  if (windows.length !== 1) return undefined;
  const [, openH, openM, closeH, closeM] = windows[0].map(Number);
  const open = openH * 60 + openM;
  const close = closeH * 60 + closeM;
  const now = istMinutesNow(nowMs);
  return close > open ? now >= open && now < close : now >= open || now < close;
}

const withoutUndefined = (value) =>
  Object.fromEntries(Object.entries(value).filter(([, field]) => field !== undefined));

function boundedSet(map, key, value) {
  map.delete(key);
  map.set(key, value);
  if (map.size > MAX_CACHE_ENTRIES) map.delete(map.keys().next().value);
}

export function createEvChargingService({
  config = getEvChargingConfig(),
  http = axios,
  now = () => Date.now(),
  warn = console.warn,
} = {}) {
  const searchCache = new Map();
  const inFlight = new Map();

  const kind = config.kind || 'ev';
  const unavailable = `${KINDS[kind].label} are temporarily unavailable.`;

  // TomTom returns each place's position, plugs and hours in one answer.
  async function searchTomTom(center, radiusMeters) {
    void mayAskTomTom('search', 'only'); // counted in TomTom's month; nobody else can answer this
    const { status, places } = await searchTomTomPlaces({
      http, apiKey: config.tomtomKey, kind, center, radiusMeters,
      timeoutMs: config.timeoutMs, detectBrand, fallbackName: KINDS[kind].fallbackName,
    });
    if (status !== 200) {
      warn(`[Radar] TomTom ${kind} search failed (${status}).`);
      throw new EvChargingError(unavailable, 502, `${kind}_search_failed`, { providerStatus: status });
    }
    return places;
  }

  /**
   * Stations within `radiusMeters` of the customer, nearest first.
   * Searches are shared per ~110 m area and cached; simultaneous requests
   * for the same area make a single TomTom call.
   */
  async function findStations({ lat, lng, radiusMeters }) {
    if (!config.tomtomKey) {
      throw new EvChargingError(`${KINDS[kind].label} search is not configured.`, 503, `${kind}_search_unavailable`);
    }
    const origin = { lat: Number(lat), lng: Number(lng) };
    if (!(Math.abs(origin.lat) <= 90) || !(Math.abs(origin.lng) <= 180) || (origin.lat === 0 && origin.lng === 0)) {
      throw new EvChargingError('Pass a valid lat and lng.', 400, `${kind}_location_invalid`);
    }
    const radius = Math.round(boundedNumber(radiusMeters, config.defaultRadiusMeters, MIN_RADIUS_METERS, MAX_RADIUS_METERS));
    const center = { lat: Number(origin.lat.toFixed(3)), lng: Number(origin.lng.toFixed(3)) };
    const key = `${center.lat},${center.lng}:${radius}`;

    let stations;
    const cached = searchCache.get(key);
    if (cached && cached.expiresAt > now()) {
      stations = cached.stations;
    } else {
      if (!inFlight.has(key)) {
        inFlight.set(key, searchTomTom(center, radius)
          .then((result) => {
            boundedSet(searchCache, key, { stations: result, expiresAt: now() + config.searchCacheTtlMs });
            return result;
          })
          .finally(() => inFlight.delete(key)));
      }
      stations = await inFlight.get(key);
    }

    // Distance is measured from the customer; TomTom's own distance is from the rounded search centre.
    const exact = (station) => station.latitude !== undefined && station.longitude !== undefined;
    const results = stations
      .map((station) => {
        const { providerDistanceMeters, openRanges, ...rest } = station;
        const distance = exact(station)
          ? Math.round(distanceMeters(origin, { lat: station.latitude, lng: station.longitude }))
          : providerDistanceMeters;
        return withoutUndefined({
          ...rest,
          latitude: rest.latitude ?? null,
          longitude: rest.longitude ?? null,
          distance,
          isOpen: openRanges ? openFromRanges(openRanges, now()) : openStatusFromHours(rest.openingHours?.[0], now()),
          // No live occupancy source yet; kept explicit so one can be added later.
          availability: kind === 'ev' ? { status: 'unknown' } : undefined,
        });
      })
      .sort((left, right) => (left.distance ?? Infinity) - (right.distance ?? Infinity));

    return {
      source: 'tomtom',
      radiusMeters: radius,
      stations: results,
      total: results.length,
      located: results.filter((station) => station.latitude !== null).length,
    };
  }

  return { findStations };
}

export const createFuelStationService = (options = {}) =>
  createEvChargingService({ ...options, config: options.config ?? getFuelStationConfig() });

let evService = null;
let fuelService = null;

export function getEvChargingService() {
  if (!evService) evService = createEvChargingService();
  return evService;
}

export function getFuelStationService() {
  if (!fuelService) fuelService = createFuelStationService();
  return fuelService;
}

import axios from 'axios';

// Car specs for the EV trip check, from Open EV Data (MIT licence with attribution:
// "Open EV Data (https://github.com/KilowattApp/open-ev-data)"). The dataset is fetched
// live and kept for a day; nothing about a car is typed in here. Cars it doesn't list
// (most Indian models) are entered by the driver in the app instead.

export const OPEN_EV_DATA_URL = 'https://raw.githubusercontent.com/KilowattApp/open-ev-data/master/data/ev-data.json';
export const OPEN_EV_DATA_ATTRIBUTION = {
  label: 'Open EV Data',
  url: 'https://github.com/KilowattApp/open-ev-data',
};

// Open EV Data's port names, in the words used at Indian chargers (the same names the radar
// shows from TomTom). Its "ccs" is the European Combo 2 inlet, which is India's CCS2.
const PORTS = {
  ccs: 'CCS2',
  tesla_ccs: 'CCS2',
  chademo: 'CHAdeMO',
  tesla_suc: 'Tesla',
  type2: 'Type 2',
  type1: 'Type 1',
};

const number = (value) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
};
const text = (value) => (typeof value === 'string' && value.trim() ? value.trim().replace(/\s+/g, ' ') : undefined);
const unique = (values) => [...new Set(values.filter(Boolean))];

export class EvModelError extends Error {
  constructor(message, statusCode, code) {
    super(message);
    this.name = 'EvModelError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

/** One Open EV Data entry as the specs the trip check needs, or null when it lacks a battery size. */
export function modelFromOpenEvData(entry) {
  const id = text(entry?.id);
  const batteryKWh = number(entry?.usable_battery_size);
  if (!id || !batteryKWh) return null;
  const brand = text(entry.brand) ?? '';
  const model = text(entry.model) ?? '';
  const variant = text(entry.variant);
  const year = number(entry.release_year);
  const dc = entry.dc_charger || {};
  const ac = entry.ac_charger || {};
  const curve = (Array.isArray(dc.charging_curve) ? dc.charging_curve : [])
    .map((point) => ({ pct: Number(point?.percentage), kw: number(point?.power) }))
    .filter((point) => Number.isFinite(point.pct) && point.pct >= 0 && point.pct <= 100 && point.kw)
    .sort((left, right) => left.pct - right.pct);
  return {
    id,
    name: [brand, model].filter(Boolean).join(' '),
    detail: [variant, year].filter(Boolean).join(' · ') || undefined,
    kind: entry.vehicle_type === 'motorbike' ? 'two-wheeler' : 'car',
    batteryKWh,
    plugs: unique([...(dc.ports || []), ...(ac.ports || [])].map((port) => PORTS[port])),
    maxDcKW: number(dc.max_power),
    maxAcKW: number(ac.max_power),
    // Open EV Data marks curves it filled in from a generic shape; only the car's own is used.
    curve: curve.length >= 2 && !dc.is_default_charging_curve ? curve : undefined,
    consumptionKWhPer100Km: number(entry.energy_consumption?.average_consumption),
  };
}

const words = (value) => String(value || '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9.]+/g, ' ').trim().split(' ').filter(Boolean);

export function createEvModelService({ http = axios, url = process.env.OPEN_EV_DATA_URL || OPEN_EV_DATA_URL, ttlMs = 24 * 60 * 60_000, timeoutMs = 10_000, now = Date.now, warn = console.warn } = {}) {
  let cache = null;
  let inFlight = null;

  async function load() {
    if (cache && cache.expiresAt > now()) return cache.models;
    if (!inFlight) {
      inFlight = (async () => {
        let response;
        try {
          response = await http.get(url, { timeout: timeoutMs, headers: { Accept: 'application/json' }, validateStatus: () => true });
        } catch {
          response = null;
        }
        const list = Array.isArray(response?.data?.data) ? response.data.data : null;
        if (response?.status !== 200 || !list) {
          warn(`[EV Models] Open EV Data unavailable (${response?.status ?? 'network'}).`);
          // A day-old list is better than none while the source is down.
          if (cache) return cache.models;
          throw new EvModelError('Car models are unavailable right now. Enter your car’s details instead.', 502, 'ev_models_unavailable');
        }
        const models = list.map(modelFromOpenEvData).filter(Boolean);
        cache = { models, byId: new Map(models.map((model) => [model.id, model])), expiresAt: now() + ttlMs };
        return models;
      })().finally(() => { inFlight = null; });
    }
    return inFlight;
  }

  /** Models whose name contains every word typed, best match first. */
  async function search(query, limit = 12) {
    const terms = words(query);
    if (!terms.length) throw new EvModelError('Type a car name to search.', 400, 'ev_models_query_required');
    const models = await load();
    const scored = [];
    for (const model of models) {
      const haystack = words(`${model.name} ${model.detail ?? ''}`);
      if (!terms.every((term) => haystack.some((word) => word.startsWith(term)))) continue;
      const exact = terms.filter((term) => haystack.includes(term)).length;
      scored.push({ model, score: exact * 10 - haystack.length });
    }
    return {
      models: scored.sort((left, right) => right.score - left.score).slice(0, Math.max(1, Math.min(25, Number(limit) || 12))).map(({ model }) => model),
      attribution: OPEN_EV_DATA_ATTRIBUTION,
    };
  }

  async function get(id) {
    await load();
    return cache?.byId.get(String(id)) ?? null;
  }

  return { search, get };
}

let service = null;
export function getEvModelService() {
  if (!service) service = createEvModelService();
  return service;
}

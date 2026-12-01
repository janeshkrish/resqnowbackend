import axios from "axios";
import { getRoute } from "../routeService.js";
import { createMapplsEtaProvider, getTrafficEtaConfig } from "../trafficEtaService.js";
import { istDayStart, istHour } from "../istTime.js";
import { distanceKm } from "./geo.js";
import { rows, toMs } from "./store.js";

// Live traffic, measured on real journeys to real places: the time now against the time on an empty road.
// Without a traffic provider there is no live traffic, and the pages say so; nothing is made up.
const NOW_MS = 75 * 60_000;
const HISTORY_DAYS = 28;
const BACKOFF_MS = 15 * 60_000;
const NEAR_KM = 6;
const EXACT_TTL_MS = 3 * 60_000;
// So many journeys in a row without an answer is not one odd road: the service is down, or refusing us.
const GIVE_UP_AFTER = 5;

export class TrafficUnavailable extends Error {}

/** TomTom answers one call with both times: with the traffic now, and without any. The key never leaves here. */
export function createTomTomProvider({ apiKey, baseUrl = "https://api.tomtom.com", http = axios, timeoutMs = 8_000 }) {
  return async ({ origin, destination }) => {
    let response;
    try {
      response = await http.get(`${baseUrl}/routing/1/calculateRoute/${origin.lat},${origin.lng}:${destination.lat},${destination.lng}/json`, {
        params: { key: apiKey, traffic: true, travelMode: "car", routeType: "fastest", computeTravelTimeFor: "all", routeRepresentation: "summaryOnly" },
        timeout: timeoutMs, validateStatus: () => true, headers: { Accept: "application/json" },
      });
    } catch {
      throw new TrafficUnavailable("network");
    }
    const summary = response.data?.routes?.[0]?.summary;
    const live = Number(summary?.travelTimeInSeconds), free = Number(summary?.noTrafficTravelTimeInSeconds);
    if (response.status !== 200 || !(live > 0) || !(free > 0)) throw Object.assign(new TrafficUnavailable(`HTTP ${response.status}`), { status: response.status });
    return { liveSeconds: Math.round(live), freeSeconds: Math.round(free) };
  };
}

/** Mappls gives the time in traffic; the empty-road time comes from the route server. */
export function createMapplsTrafficProvider({ apiKey, baseUrl, timeoutMs, fetchEta = createMapplsEtaProvider({ apiKey, baseUrl, timeoutMs }), route = getRoute }) {
  return async ({ origin, destination }) => {
    let live;
    try {
      live = await fetchEta({ origin, destination, vehicleMode: "car" });
    } catch (error) {
      throw Object.assign(new TrafficUnavailable(error?.code || "provider"), { status: error?.status });
    }
    const empty = await route({ points: [origin, destination], overview: "simplified" });
    const free = Number(empty?.durationMinutes) * 60;
    if (!(live?.etaSeconds > 0) || !(free > 0)) throw new TrafficUnavailable("no route");
    return { liveSeconds: live.etaSeconds, freeSeconds: Math.round(free) };
  };
}

export function trafficProviders(env = process.env) {
  const providers = [];
  const tomtom = String(env.TOMTOM_API_KEY || "").trim();
  if (tomtom) providers.push({ name: "tomtom", route: createTomTomProvider({ apiKey: tomtom }) });
  const eta = getTrafficEtaConfig(env);
  if (eta.mapplsApiKey) providers.push({ name: "mappls", route: createMapplsTrafficProvider({ apiKey: eta.mapplsApiKey, baseUrl: eta.mapplsBaseUrl, timeoutMs: eta.timeoutMs }) });
  return providers;
}

export function createTraffic({ env = process.env, providers = trafficProviders(env), now = () => Date.now(), route = getRoute, warn = console.warn } = {}) {
  const dailyLimit = Math.max(0, Number(env.COVERAGE_TRAFFIC_DAILY_LIMIT || 600) || 0);
  const rest = new Map();
  const misses = new Map();
  const problems = new Map();
  const exact = new Map();
  let spent = { day: 0, calls: 0 };
  let working = null;
  let sampling = null;

  const spend = () => {
    const day = istDayStart(now());
    if (spent.day !== day) spent = { day, calls: 0 };
    if (spent.calls >= dailyLimit) return false;
    spent.calls += 1;
    return true;
  };

  /** One journey in the traffic of this minute, from the first provider that answers. */
  async function live(origin, destination) {
    for (const provider of providers) {
      if ((rest.get(provider.name) || 0) > now()) continue;
      if (!spend()) return null;
      try {
        const result = await provider.route({ origin, destination });
        working = provider.name;
        misses.delete(provider.name);
        problems.delete(provider.name);
        return { ...result, provider: provider.name };
      } catch (error) {
        // Refused or out of quota: leave it alone for a while. A single odd route is not held against it, several in a row are.
        const refused = [401, 402, 403].includes(error?.status), quota = error?.status === 429, missed = (misses.get(provider.name) || 0) + 1;
        misses.set(provider.name, missed);
        if (!refused && !quota && missed < GIVE_UP_AFTER) continue;
        misses.delete(provider.name);
        rest.set(provider.name, now() + BACKOFF_MS);
        problems.set(provider.name, { provider: provider.name, reason: refused ? "refused" : quota ? "quota" : "silent", at: now() });
        if (working === provider.name) working = null;
        warn(`[coverage] ${provider.name} traffic is unavailable (${error?.status ? `HTTP ${error.status}` : error?.message || "no answer"}); trying again in ${BACKOFF_MS / 60_000} min.`);
      }
    }
    return null;
  }

  /** Nobody left to ask for now: today's calls are spent, or every service is being left alone. */
  const closed = () => (spent.day === istDayStart(now()) && spent.calls >= dailyLimit) || providers.every((provider) => (rest.get(provider.name) || 0) > now());

  async function sampleRun(pool, { technicians, book, demand, perDistrict }) {
    const based = technicians.filter((technician) => technician.base);
    const at = new Date(now());
    let saved = 0;
    for (const district of book.districts.filter((item) => item.status === "ready")) {
      const weight = { city: 400, town: 60, suburb: 30, quarter: 10, neighbourhood: 6, village: 3, hamlet: 1 };
      const places = book.places.filter((place) => place.districtRef === district.ref)
        .map((place) => ({ place, score: (weight[place.kind] || 1) + 40 * (demand.byPlace[place.ref]?.length || 0) }))
        .sort((a, b) => b.score - a.score).slice(0, perDistrict * 3).map(({ place }) => place);
      // A different third each time, so over the day the whole district is covered.
      const turn = Math.floor(now() / 1_800_000) % 3;
      for (const place of places.filter((_, i) => i % 3 === turn)) {
        const near = based.map((technician) => ({ technician, km: distanceKm(technician.base, place) })).filter(({ km }) => km > 1).sort((a, b) => a.km - b.km)[0];
        if (!near || near.km > 40) continue;
        const result = await live(near.technician.base, place);
        if (!result) { if (closed()) return saved; continue; }
        await pool.execute(
          "INSERT INTO coverage_traffic (district_ref, place_ref, ist_day, ist_hour, live_seconds, free_seconds, provider, measured_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
          [district.ref, place.ref, new Date(istDayStart(now()) + 330 * 60_000).toISOString().slice(0, 10), istHour(now()), result.liveSeconds, result.freeSeconds, result.provider, at]
        );
        saved += 1;
      }
    }
    await pool.execute("DELETE FROM coverage_traffic WHERE measured_at < ?", [new Date(now() - 2 * HISTORY_DAYS * 86_400_000)]);
    return saved;
  }

  return {
    get configured() { return providers.length > 0; },
    get provider() { return working; },
    /** Measures the roads around every district once. Skipped when no provider is set up. */
    sample(pool, data) {
      if (!providers.length) return Promise.resolve(0);
      sampling ||= sampleRun(pool, { perDistrict: 8, ...data }).finally(() => { sampling = null; });
      return sampling;
    },
    /** Traffic now and by hour: 1 is an empty road, 1.5 takes half as long again. Null where nothing was measured. */
    async load(pool, book) {
      const since = now() - HISTORY_DAYS * 86_400_000;
      const list = await rows(pool, "SELECT district_ref, place_ref, ist_hour, live_seconds, free_seconds, provider, measured_at FROM coverage_traffic WHERE measured_at >= ?", [new Date(since)]);
      const empty = () => ({ live: 0, free: 0 });
      const add = (map, key, row) => { if (!map.has(key)) map.set(key, empty()); const sum = map.get(key); sum.live += Number(row.live_seconds); sum.free += Number(row.free_seconds); };
      const ratio = (sum) => (sum && sum.free > 0 ? Math.round((sum.live / sum.free) * 1000) / 1000 : null);
      const nowMap = new Map(), hourMap = new Map(), recent = [];
      let measuredAt = null, provider = null;
      for (const row of list) {
        const at = toMs(row.measured_at);
        add(hourMap, `${row.district_ref}|${row.ist_hour}`, row);
        if (at == null || now() - at > NOW_MS) continue;
        add(nowMap, String(row.district_ref), row);
        const place = book.place(row.place_ref);
        if (place) recent.push({ lat: place.lat, lng: place.lng, live: Number(row.live_seconds), free: Number(row.free_seconds) });
        if (measuredAt == null || at > measuredAt) { measuredAt = at; provider = row.provider; }
      }
      return {
        configured: providers.length > 0, providers: providers.map(({ name }) => name), problems: [...problems.values()].map((item) => ({ ...item, at: new Date(item.at).toISOString() })),
        provider, measuredAt: measuredAt == null ? null : new Date(measuredAt).toISOString(),
        now: Object.fromEntries(book.districts.map((district) => [district.ref, ratio(nowMap.get(district.ref))]).filter(([, value]) => value != null)),
        byHour: Object.fromEntries(book.districts.map((district) => [district.ref, Array.from({ length: 24 }, (_, hour) => ratio(hourMap.get(`${district.ref}|${hour}`)))])),
        nowByPlace: Object.fromEntries(book.places.map((place) => {
          const sum = empty();
          for (const item of recent) if (distanceKm(place, item) <= NEAR_KM) { sum.live += item.live; sum.free += item.free; }
          return [place.ref, ratio(sum)];
        }).filter(([, value]) => value != null)),
        samples: list.length,
      };
    },
    /** The exact time for a few journeys, asked for when an admin opens one place. */
    async exactMinutes(origins, destination) {
      const answers = [];
      for (const origin of origins) {
        const key = `${origin.lat.toFixed(4)},${origin.lng.toFixed(4)}>${destination.lat.toFixed(4)},${destination.lng.toFixed(4)}`;
        const cached = exact.get(key);
        if (cached && now() - cached.at < EXACT_TTL_MS) { answers.push(cached.value); continue; }
        let value = null;
        const traffic = await live(origin, destination);
        if (traffic) value = { minutes: traffic.liveSeconds / 60, trafficAware: true, provider: traffic.provider };
        else {
          try {
            const plain = await route({ points: [origin, destination], overview: "simplified" });
            value = { minutes: Number(plain.durationMinutes), trafficAware: false, provider: plain.provider };
          } catch { /* no road between them: the answer stays empty */ }
        }
        if (value) { exact.set(key, { at: now(), value }); if (exact.size > 2_000) exact.delete(exact.keys().next().value); }
        answers.push(value);
      }
      return answers;
    },
  };
}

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

// The services answer only so many questions for free. The day's allowance is spread over all of the day: more where
// the roads are busy, little at night, and a part kept for when an admin opens a place.
export const ROUND_MS = 30 * 60_000;
const DAY_MS = 86_400_000;
const FOR_OPENED = 0.25;
const PER_DISTRICT = 8;
const WANTED_PER_DISTRICT = 24;
const REMEMBER_MS = 3 * DAY_MS;
const weightAt = (hour) => ((hour >= 8 && hour < 11) || (hour >= 17 && hour < 21) ? 3 : hour >= 6 && hour < 23 ? 2 : 0.5);
const weightOfDay = Array.from({ length: 24 }, (_, hour) => weightAt(hour)).reduce((sum, weight) => sum + weight, 0) * (3_600_000 / ROUND_MS);
export const istDate = (ms) => new Date(istDayStart(ms) + 330 * 60_000).toISOString().slice(0, 10);

/** How many questions the round that starts now may ask, so that what is left lasts until midnight. */
export function roundAllowance({ left, limit, now }) {
  if (left <= 0) return 0;
  const midnight = istDayStart(now) + DAY_MS, own = weightAt(istHour(now));
  let ahead = 0;
  for (let at = now; at < midnight; at += ROUND_MS) ahead += weightAt(istHour(at));
  // After a pause there is more left than usual: it is not poured into a few rounds.
  return Math.min(left, Math.max(1, Math.round((left * own) / ahead)), Math.ceil((2 * limit * own) / weightOfDay));
}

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
  const limits = { rounds: dailyLimit - Math.floor(dailyLimit * FOR_OPENED), opened: Math.floor(dailyLimit * FOR_OPENED) };
  const asked = new Map();
  let spent = { day: 0, rounds: 0, opened: 0 };
  let working = null;
  let sampling = null;

  const today = () => {
    const day = istDayStart(now());
    if (spent.day !== day) spent = { day, rounds: 0, opened: 0 };
    return spent;
  };
  const left = (kind) => Math.max(0, limits[kind] - today()[kind]);
  /** What was asked before this server started, or by another one. Never counts down: the larger number is the true one. */
  async function recall(pool) {
    if (!pool) return;
    try {
      const [row] = await rows(pool, "SELECT rounds, opened FROM coverage_traffic_usage WHERE ist_day = ?", [istDate(now())]);
      const [kept] = row ? [] : await rows(pool, "SELECT COUNT(*) AS n FROM coverage_traffic WHERE ist_day = ?", [istDate(now())]);
      const day = today();
      day.rounds = Math.max(day.rounds, Number(row?.rounds ?? kept?.n) || 0);
      day.opened = Math.max(day.opened, Number(row?.opened) || 0);
    } catch (error) { warn(`[coverage] today's traffic count could not be read: ${error?.message || error}`); }
  }
  async function remember(pool) {
    if (!pool) return;
    const { rounds, opened } = today();
    try {
      await pool.execute("INSERT INTO coverage_traffic_usage (ist_day, rounds, opened) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE rounds = GREATEST(rounds, VALUES(rounds)), opened = GREATEST(opened, VALUES(opened))", [istDate(now()), rounds, opened]);
    } catch (error) { warn(`[coverage] today's traffic count could not be saved: ${error?.message || error}`); }
  }
  const spend = (kind) => {
    if (!left(kind)) return false;
    today()[kind] += 1;
    return true;
  };

  /** One journey in the traffic of this minute, from the first provider that answers. */
  async function live(origin, destination, kind) {
    for (const provider of providers) {
      if ((rest.get(provider.name) || 0) > now()) continue;
      if (!spend(kind)) return null;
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
  const closed = () => !left("rounds") || providers.every((provider) => (rest.get(provider.name) || 0) > now());

  /**
   * The journeys worth measuring, the most wanted first in each district: from the nearest shop to a place that is
   * large or is asked from, and the longer ago it was measured the more it is wanted. So each has its turn.
   */
  function wanted({ technicians, book, demand }, measured) {
    const weight = { city: 400, town: 60, suburb: 30, quarter: 10, neighbourhood: 6, village: 3, hamlet: 1 };
    const based = technicians.filter((technician) => technician.base);
    return book.districts.filter((item) => item.status === "ready").map((district) => {
      const list = book.places.filter((place) => place.districtRef === district.ref)
        .map((place) => ({ place, score: (weight[place.kind] || 1) + 40 * (demand.byPlace[place.ref]?.length || 0) }))
        .sort((a, b) => b.score - a.score).slice(0, WANTED_PER_DISTRICT)
        .map(({ place, score }) => {
          const near = based.map(({ base }) => ({ base, km: distanceKm(base, place) })).filter(({ km }) => km > 1).sort((a, b) => a.km - b.km)[0];
          const at = Math.max(asked.get(place.ref) || 0, measured.get(String(place.ref)) || 0);
          return { district, place, from: near && near.km <= 40 ? near.base : null, at, wish: Math.min(REMEMBER_MS, now() - at) * Math.sqrt(score) };
        }).filter(({ from }) => from).sort((a, b) => b.wish - a.wish);
      return { list, at: list.reduce((latest, { at }) => Math.max(latest, at), 0) };
    }).filter(({ list }) => list.length).sort((a, b) => a.at - b.at).map(({ list }) => list.slice(0, PER_DISTRICT));
  }

  async function sampleRun(pool, data) {
    await recall(pool);
    const latest = await rows(pool, "SELECT place_ref, MAX(measured_at) AS last_at FROM coverage_traffic WHERE measured_at >= ? GROUP BY place_ref", [new Date(now() - REMEMBER_MS)]);
    const measured = new Map(latest.map((row) => [String(row.place_ref), toMs(row.last_at) || 0]));
    // The server may have restarted a moment after a round.
    if ([...measured.values()].some((at) => now() - at < ROUND_MS / 2)) return 0;
    const at = new Date(now()), queues = wanted(data, measured);
    let allowed = roundAllowance({ left: left("rounds"), limit: limits.rounds, now: now() }), saved = 0;
    // One from each district in turn, the one that has waited longest first, so a small allowance still reaches all of them.
    for (let turn = 0; allowed > 0 && queues.some((list) => list.length > turn); turn += 1) for (const list of queues) {
      const item = list[turn];
      if (!item || allowed <= 0 || closed()) continue;
      const before = today().rounds;
      asked.set(item.place.ref, now());
      const result = await live(item.from, item.place, "rounds");
      allowed -= Math.max(1, today().rounds - before);
      if (!result) continue;
      await pool.execute(
        "INSERT INTO coverage_traffic (district_ref, place_ref, ist_day, ist_hour, live_seconds, free_seconds, provider, measured_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        [item.district.ref, item.place.ref, istDate(now()), istHour(now()), result.liveSeconds, result.freeSeconds, result.provider, at]
      );
      saved += 1;
    }
    await remember(pool);
    await pool.execute("DELETE FROM coverage_traffic WHERE measured_at < ?", [new Date(now() - 2 * HISTORY_DAYS * DAY_MS)]);
    await pool.execute("DELETE FROM coverage_traffic_usage WHERE ist_day < ?", [istDate(now() - 2 * HISTORY_DAYS * DAY_MS)]);
    return saved;
  }

  return {
    get configured() { return providers.length > 0; },
    get provider() { return working; },
    /** Measures some of the roads around every district. Skipped when no provider is set up. */
    sample(pool, data) {
      if (!providers.length) return Promise.resolve(0);
      sampling ||= sampleRun(pool, data).finally(() => { sampling = null; });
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
        samples: list.length, today: { limit: limits.rounds, asked: today().rounds },
      };
    },
    /** The exact time for a few journeys, asked for when an admin opens one place. */
    async exactMinutes(origins, destination, pool = null) {
      const answers = [];
      let counted = false;
      for (const origin of origins) {
        const key = `${origin.lat.toFixed(4)},${origin.lng.toFixed(4)}>${destination.lat.toFixed(4)},${destination.lng.toFixed(4)}`;
        const cached = exact.get(key);
        if (cached && now() - cached.at < EXACT_TTL_MS) { answers.push(cached.value); continue; }
        let value = null;
        if (!counted) { await recall(pool); counted = true; }
        const traffic = await live(origin, destination, "opened");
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
      if (counted) await remember(pool);
      return answers;
    },
  };
}

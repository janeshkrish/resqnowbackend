import { mapSharing } from "./mapSharing.js";

// TomTom answers a fixed number of requests a month for free, counted for each kind of API. This counts
// what all our servers ask and keeps the last of it for what matters most. Free amounts: docs.tomtom.com/pricing,
// read on 2026-12-23. 0 means no limit, for a paid plan.
const LIMITS = {
  routing: ["TOMTOM_ROUTING_MONTHLY_LIMIT", 20_000],
  geocoding: ["TOMTOM_GEOCODING_MONTHLY_LIMIT", 20_000], // addresses to points and back
  search: ["TOMTOM_SEARCH_MONTHLY_LIMIT", 2_500], // places by name, chargers and fuel pumps
};

// How much of the month each use may see spent before it has to stop:
//   live      the ETA of a running job: all of it
//   customer  routes, prices and address search: another server can answer these too
//   only      nobody else can answer: counted, never stopped by us
// and the office's pages, which come last: 40% together, and only what is on pace for the month:
//   rounds      the traffic measured all day
//   opened      an admin opens one place
//   operations  the operations page's ETAs
const SHARE = { live: 1, customer: 0.9 };
const OFFICE_SHARE = { rounds: 0.25, opened: 0.05, operations: 0.1 };
const NO_LIMIT = Number.MAX_SAFE_INTEGER;
const DAY_MS = 86_400_000;

const COUNT_SCRIPT = `
local all = tonumber(redis.call('HGET', KEYS[1], 'all') or '0')
local own = tonumber(redis.call('HGET', KEYS[1], ARGV[1]) or '0')
if all >= tonumber(ARGV[2]) or own >= tonumber(ARGV[3]) then return {0, all, own} end
redis.call('PEXPIRE', KEYS[1], ARGV[4])
return {1, redis.call('HINCRBY', KEYS[1], 'all', 1), redis.call('HINCRBY', KEYS[1], ARGV[1], 1)}
`;

export function createTomTomBudget({ sharing = mapSharing(), env = process.env, now = () => Date.now(), warn = console.warn } = {}) {
  const counts = new Map(); // what this server knows, for when Redis does not answer
  const warned = new Map();

  function limitOf(kind) {
    const [name, free] = LIMITS[kind];
    const text = String(env[name] ?? "").trim(), limit = Number(text);
    return text && Number.isFinite(limit) && limit >= 0 ? Math.floor(limit) : free;
  }

  const month = () => new Date(now()).toISOString().slice(0, 7);
  const keyOf = (kind) => `map:tomtom:${month()}:${kind}`;
  function known(kind) {
    const key = keyOf(kind);
    if (!counts.has(key)) {
      for (const old of counts.keys()) if (!old.includes(`:${month()}:`)) counts.delete(old);
      counts.set(key, { all: 0 });
    }
    return counts.get(key);
  }

  /** The part of the month that has passed, today included. */
  function pace() {
    const date = new Date(now()), start = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1), end = Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1);
    return Math.min(1, (now() - start + DAY_MS) / (end - start));
  }

  /** The most all requests together, and those of this use, may have reached. */
  function ceilings(use, limit) {
    if (!limit || use === "only") return [NO_LIMIT, NO_LIMIT];
    if (OFFICE_SHARE[use]) return [Math.floor(limit * pace()), Math.floor(limit * OFFICE_SHARE[use] * pace())];
    return [Math.floor(limit * SHARE[use]), NO_LIMIT];
  }

  /** Counts one request and says whether it may be sent. Never throws. */
  async function mayAsk(kind, use = "customer") {
    const limit = limitOf(kind), [most, mostOwn] = ceilings(use, limit), here = known(kind);
    const answer = await sharing.ask((redis) => redis.eval(COUNT_SCRIPT, 1, keyOf(kind), use, String(most), String(mostOwn), String(40 * DAY_MS)));
    let allowed;
    if (Array.isArray(answer)) {
      allowed = Number(answer[0]) === 1;
      here.all = Number(answer[1]);
      here[use] = Number(answer[2]);
    } else {
      allowed = here.all < most && (here[use] || 0) < mostOwn;
      if (allowed) { here.all += 1; here[use] = (here[use] || 0) + 1; }
    }
    // The office stops and starts with the pace of the month: that is not the budget being used up.
    if (limit && !OFFICE_SHARE[use] && (!allowed || here.all > limit)) sayUsedUp(kind, use, here.all, limit);
    return allowed;
  }

  function sayUsedUp(kind, use, used, limit) {
    const day = new Date(now()).toISOString().slice(0, 10), key = `${kind}:${use}`;
    if (warned.get(key) === day) return;
    warned.set(key, day);
    const next = { live: "live ETAs", customer: "customer requests" }[use];
    warn(`[Maps] TomTom ${kind}: ${used} of ${limit} requests used in ${month()}. ${next ? `Until next month ${next} use other servers` : "Still asked where only TomTom can answer"}; raise ${LIMITS[kind][0]} after choosing a paid plan.`);
  }

  /** For /ready: how much of the month is used. Never the key. */
  async function usage() {
    const kinds = Object.keys(LIMITS);
    const used = await Promise.all(kinds.map((kind) => sharing.ask((redis) => redis.hget(keyOf(kind), "all"))));
    return { month: month(), ...Object.fromEntries(kinds.map((kind, i) => [kind, { used: Number(used[i] ?? known(kind).all), limit: limitOf(kind) || null }])) };
  }

  return { mayAsk, usage };
}

let shared = null;
const budget = () => (shared ??= createTomTomBudget());
export const mayAskTomTom = (kind, use) => budget().mayAsk(kind, use);
export const tomtomUsage = () => budget().usage();

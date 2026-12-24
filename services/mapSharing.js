import { currentLiveTrackingRuntime } from "./liveTrackingRuntime.js";

// What all API servers share about the map services: saved answers, whose turn it is to ask a public
// server, and the rest a server gets after it refused us. Kept in Redis; without Redis, or while it does
// not answer, each server uses its own memory. Nothing here ever fails a request.

const MAX_ENTRIES = 1_000;
const MAX_TEXT = 300_000; // a longer answer (a route across India) is not worth its memory
const REDIS_COPY_MS = 10 * 60_000;
const QUIET_MS = 5_000;
export const REST_MS = 3 * 60_000;

// A real name and address, as the public servers ask for.
export const userAgent = (env = process.env) => String(env.LOCATION_PROVIDER_USER_AGENT || "ResQNow/1.0 (support@resqnow.com)").trim();

const PUBLIC_HOSTS = new Set(["router.project-osrm.org", "routing.openstreetmap.de", "nominatim.openstreetmap.org", "photon.komoot.io"]);
/** A server everyone may use a little, not one of our own. */
export function isPublicServer(url) {
  try { return PUBLIC_HOSTS.has(new URL(url).hostname.toLowerCase()); } catch { return false; }
}

// Everyone who asks gets the next free moment, by Redis's own clock. -1: the server rests, or the line is too long.
const TURN_SCRIPT = `
if redis.call('EXISTS', KEYS[2]) == 1 then return -1 end
local t = redis.call('TIME')
local now = t[1] * 1000 + math.floor(t[2] / 1000)
local at = math.max(now, tonumber(redis.call('GET', KEYS[1]) or '0'))
if at - now > tonumber(ARGV[2]) then return -1 end
redis.call('SET', KEYS[1], string.format('%.0f', at + tonumber(ARGV[1])), 'PX', at - now + tonumber(ARGV[1]))
return at - now
`;

export function createMapSharing({
  getRedis = () => currentLiveTrackingRuntime()?.redis, now = () => Date.now(),
  wait: sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); }), warn = console.warn,
} = {}) {
  const local = new Map();
  const running = new Map();
  const freeAt = new Map();
  const restUntil = new Map();
  let quietUntil = 0;

  /** Undefined when there is no Redis or it fails; after a failure it is left out for some seconds, so nobody waits for it. */
  async function ask(work) {
    const redis = getRedis();
    if (!redis || redis.status !== "ready" || now() < quietUntil) return undefined;
    try { return await work(redis); } catch { quietUntil = now() + QUIET_MS; return undefined; }
  }

  // A test copy that shares this Redis has its own database name, and so its own answers.
  const savedKey = (key) => `map:saved:${process.env.DB_NAME || ""}:${key}`;

  function keepLocal(key, text, ttlMs) {
    local.delete(key);
    local.set(key, { text, until: now() + ttlMs });
    if (local.size > MAX_ENTRIES) local.delete(local.keys().next().value);
  }

  /** The saved answer, or null. */
  async function read(key) {
    const kept = local.get(key);
    if (kept?.until > now()) return JSON.parse(kept.text);
    const text = await ask((redis) => redis.get(savedKey(key)));
    if (!text) return null;
    try {
      const value = JSON.parse(text);
      keepLocal(key, text, REDIS_COPY_MS);
      return value;
    } catch { return null; }
  }

  async function keep(key, value, ttlMs) {
    const text = JSON.stringify(value);
    if (text.length > MAX_TEXT) return;
    keepLocal(key, text, ttlMs);
    await ask((redis) => redis.set(savedKey(key), text, "PX", Math.round(ttlMs)));
  }

  /** The saved answer, or what `make` finds ({ value, ttlMs }). Many who ask together share one search; a failure is not saved. */
  function saved(key, make) {
    if (!running.has(key)) {
      running.set(key, (async () => {
        const kept = await read(key);
        if (kept) return kept;
        const { value, ttlMs } = await make();
        await keep(key, value, ttlMs);
        return value;
      })().finally(() => running.delete(key)));
    }
    return running.get(key);
  }

  function localTurn(name, everyMs, maxWaitMs) {
    const at = Math.max(now(), freeAt.get(name) || 0);
    if (at - now() > maxWaitMs) return -1;
    freeAt.set(name, at + everyMs);
    return at - now();
  }

  /**
   * Waits for this server's next free moment: one request every `everyMs` for all of us together (the public
   * servers allow one a second). False when the server rests or the line is longer than `maxWaitMs`.
   */
  async function turn(name, { everyMs = 1_100, maxWaitMs = 4_000, wait = sleep } = {}) {
    const resting = () => (restUntil.get(name) || 0) > now();
    if (resting()) return false;
    const keys = [`map:turn:${name}`, `map:rest:${name}`];
    const ms = Number(await ask((redis) => redis.eval(TURN_SCRIPT, 2, ...keys, String(everyMs), String(maxWaitMs))) ?? localTurn(name, everyMs, maxWaitMs));
    if (ms < 0) return false;
    if (!ms) return true;
    await wait(ms);
    // It may have refused someone who was before us in the line.
    return !resting() && !(await ask((redis) => redis.exists(keys[1])));
  }

  /** Leaves a server alone for a few minutes after it refused us. */
  async function rest(name, reason, ms = REST_MS) {
    restUntil.set(name, now() + ms);
    warn(`[Maps] ${name} refused (${reason}); left alone for ${Math.round(ms / 60_000)} min.`);
    await ask((redis) => redis.set(`map:rest:${name}`, "1", "PX", ms));
  }

  return { ask, read, keep, saved, turn, rest };
}

let shared = null;
export const mapSharing = () => (shared ??= createMapSharing());

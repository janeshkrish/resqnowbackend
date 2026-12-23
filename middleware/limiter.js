import { createHash } from "node:crypto";
import rateLimit, { MemoryStore } from "express-rate-limit";
import { currentLiveTrackingRuntime } from "../services/liveTrackingRuntime.js";
import { verifyLoginToken } from "../services/loginToken.js";

// Request limits that every API server shares (LOAD-018), and that count a signed-in person rather
// than the internet address, which a mobile company shares between many customers (LOAD-006, 007).

const COUNT_SCRIPT = `
local hits = redis.call('INCR', KEYS[1])
if hits == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) end
return { hits, redis.call('PTTL', KEYS[1]) }
`;

// Takes one back (a request that failed does not count), but never starts a count below nothing.
const TAKE_BACK_SCRIPT = `
if tonumber(redis.call('GET', KEYS[1]) or '0') > 0 then return redis.call('DECR', KEYS[1]) end
return 0
`;

/** Counts in Redis. Without Redis, or while it does not answer, each server counts in its own memory. */
export class SharedLimitStore {
  constructor(name, getRedis = () => currentLiveTrackingRuntime()?.redis) {
    // A test copy that shares this Redis has its own database name, and so its own counts.
    this.prefix = `limit:${process.env.DB_NAME || ""}:${name}:`;
    this.getRedis = getRedis;
    this.local = new MemoryStore();
  }

  init(options) {
    this.windowMs = options.windowMs;
    this.local.init(options);
  }

  // Never an email or address in Redis, only its fingerprint.
  key(key) { return this.prefix + createHash("sha256").update(String(key)).digest("base64url"); }

  async ask(work) {
    const redis = this.getRedis();
    if (!redis || redis.status !== "ready") return undefined;
    try { return await work(redis); } catch { return undefined; }
  }

  async increment(key) {
    const answer = await this.ask((redis) => redis.eval(COUNT_SCRIPT, 1, this.key(key), String(this.windowMs)));
    const totalHits = Number(answer?.[0]);
    if (!(totalHits > 0)) return this.local.increment(key);
    const left = Number(answer[1]);
    return { totalHits, resetTime: new Date(Date.now() + (left > 0 ? left : this.windowMs)) };
  }

  async decrement(key) {
    if (await this.ask((redis) => redis.eval(TAKE_BACK_SCRIPT, 1, this.key(key))) === undefined) await this.local.decrement(key);
  }

  async resetKey(key) {
    await this.ask((redis) => redis.del(this.key(key)));
    await this.local.resetKey(key);
  }

  shutdown() { this.local.shutdown(); }
}

/** The signed-in person behind this request ("user:12"), or null. The token's signature is checked. */
export function signedInAs(req) {
  const [scheme, token] = String(req.headers?.authorization || "").split(" ");
  if (scheme !== "Bearer" || !token) return null;
  try {
    const { payload, role } = verifyLoginToken(token);
    const id = payload?.id ?? payload?.userId ?? payload?.technicianId ?? payload?.email;
    return id ? `${role}:${id}` : null;
  } catch { return null; }
}

/** One limit for each signed-in person; visitors are counted by internet address. */
export const personOrAddress = (req) => signedInAs(req) || `address:${req.ip}`;

/** A request limit. `name` must be different for every limit. */
export function limiter({ name, ...options }) {
  return rateLimit({ standardHeaders: true, legacyHeaders: false, passOnStoreError: true, store: new SharedLimitStore(name), ...options });
}

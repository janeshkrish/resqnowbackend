import crypto from "node:crypto";
import { getPool } from "../db.js";
import { normalizeIp } from "../utils/clientIp.js";

// Brute-force protection for credential endpoints.
//
// - Per account and address together: every attempt counts, atomically, so parallel
//   guesses cannot slip past the limit. A successful sign-in clears it. Somebody who types
//   wrong passwords for another person's account is stopped; that person, on their own
//   connection, still gets in (T-31).
// - Per account over all addresses: only failures count. When many addresses guess at one
//   account, each of them gets very few tries. The owner needs only one.
// - Per IP: only failures count, so busy carrier-NAT addresses (Jio/Airtel
//   share one IP across many customers) are not blocked by normal logins.
// - A sign-up code has only six digits, so its few attempts count for the email as a whole.
//
// The IP is req.ip, which Express resolves through the single trusted proxy hop
// (app.set("trust proxy", 1)). Never key this on client-supplied headers such as
// x-forwarded-for or cf-connecting-ip: an attacker can rotate those freely.

export const LOGIN_LIMITS = Object.freeze({
  windowSeconds: 15 * 60,
  accountAttempts: 8,
  accountFailures: 30,
  attemptsWhenGuessed: 2,
  otpAttempts: 5,
  ipFailures: 100,
});

const FAILURE_STATUSES = Object.freeze({
  password: new Set([401, 404]),
  otp: new Set([400, 401]),
});

function bucket(scope, key) {
  return crypto.createHash("sha256").update(`login:${scope}:${key}`).digest("hex");
}

/** One home has a whole IPv6 network (/64) and can change the rest of the address at will, so that part does not count. */
export function addressForLimit(ip) {
  const address = normalizeIp(String(ip || "")).split("%")[0].toLowerCase();
  if (!address.includes(":")) return address;
  const [head, tail] = address.split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const zeros = tail === undefined ? 0 : Math.max(0, 8 - left.length - right.length);
  const groups = [...left, ...Array(zeros).fill("0"), ...right];
  return `${groups.slice(0, 4).map((group) => group.replace(/^0+(?=.)/, "")).join(":")}::/64`;
}

/** Durable store shared by every backend instance (reuses recovery_rate_limits). */
export function createMysqlThrottleStore({ getPool }) {
  async function transaction(action) {
    const conn = await (await getPool()).getConnection();
    try { await conn.beginTransaction(); const result = await action(conn); await conn.commit(); return result; }
    catch (failure) { await conn.rollback(); throw failure; }
    finally { conn.release(); }
  }
  async function readLocked(conn, key) {
    await conn.execute(
      "INSERT INTO recovery_rate_limits (bucket_key, request_count, window_started_at) VALUES (?, 0, UTC_TIMESTAMP(3)) ON DUPLICATE KEY UPDATE bucket_key = bucket_key",
      [key]
    );
    const [[row]] = await conn.query(
      "SELECT request_count, TIMESTAMPDIFF(SECOND, window_started_at, UTC_TIMESTAMP(3)) AS age_seconds FROM recovery_rate_limits WHERE bucket_key = ? FOR UPDATE",
      [key]
    );
    return row;
  }
  async function bump(conn, key, row, windowSeconds) {
    const reset = Number(row.age_seconds) >= windowSeconds;
    await conn.execute(
      "UPDATE recovery_rate_limits SET request_count = ?, window_started_at = IF(?, UTC_TIMESTAMP(3), window_started_at), last_request_at = UTC_TIMESTAMP(3) WHERE bucket_key = ?",
      [reset ? 1 : Number(row.request_count) + 1, reset, key]
    );
  }
  return {
    async take(key, max, windowSeconds) {
      return transaction(async (conn) => {
        const row = await readLocked(conn, key);
        const expired = Number(row.age_seconds) >= windowSeconds;
        if (!expired && Number(row.request_count) >= max) return false;
        await bump(conn, key, row, windowSeconds);
        return true;
      });
    },
    async exceeded(key, max, windowSeconds) {
      const [[row]] = await (await getPool()).query(
        "SELECT request_count, TIMESTAMPDIFF(SECOND, window_started_at, UTC_TIMESTAMP(3)) AS age_seconds FROM recovery_rate_limits WHERE bucket_key = ?",
        [key]
      );
      return Boolean(row) && Number(row.age_seconds) < windowSeconds && Number(row.request_count) >= max;
    },
    async increment(key, windowSeconds) {
      await transaction(async (conn) => bump(conn, key, await readLocked(conn, key), windowSeconds));
    },
    async clear(key) {
      await (await getPool()).execute("DELETE FROM recovery_rate_limits WHERE bucket_key = ?", [key]);
    },
  };
}

export function createLoginThrottle({ store, limits = LOGIN_LIMITS, onError = () => {} }) {
  const { windowSeconds } = limits;

  /**
   * Express middleware for one credential endpoint.
   * kind: "password" | "otp"; scope: which account table ("user", "technician", "admin", "otp").
   */
  return function loginThrottle({ kind = "password", scope, account }) {
    const failures = FAILURE_STATUSES[kind];
    const isCode = kind === "otp";

    return async function loginThrottleMiddleware(req, res, next) {
      const address = addressForLimit(req.ip);
      const ipKey = bucket("ip", address);
      const rawAccount = String(account(req) || "").trim().toLowerCase();
      const attemptKey = rawAccount ? bucket(scope, isCode ? rawAccount : `${rawAccount}|${address}`) : null;
      const failuresKey = rawAccount && !isCode ? bucket(`${scope}-failures`, rawAccount) : null;

      let allowed;
      try {
        const [addressBlocked, guessed] = await Promise.all([
          store.exceeded(ipKey, limits.ipFailures, windowSeconds),
          failuresKey ? store.exceeded(failuresKey, limits.accountFailures, windowSeconds) : false,
        ]);
        const maxAttempts = isCode ? limits.otpAttempts : guessed ? limits.attemptsWhenGuessed : limits.accountAttempts;
        allowed = !addressBlocked && (attemptKey === null || await store.take(attemptKey, maxAttempts, windowSeconds));
      } catch (error) {
        onError(error);
        res.set("Cache-Control", "no-store");
        return res.status(503).json({ error: "Sign-in is temporarily unavailable. Please retry." });
      }
      if (!allowed) {
        res.set("Retry-After", String(windowSeconds));
        return res.status(429).json({ error: "Too many sign-in attempts. Please wait 15 minutes and try again." });
      }

      res.on("finish", () => {
        const status = res.statusCode;
        const work = [];
        if (failures.has(status)) {
          work.push(store.increment(ipKey, windowSeconds));
          if (failuresKey) work.push(store.increment(failuresKey, windowSeconds));
        } else if (attemptKey && ((status >= 200 && status < 300) || status === 403)) {
          work.push(store.clear(attemptKey));
        }
        for (const step of work) Promise.resolve(step).catch(onError);
      });
      return next();
    };
  };
}

/** In-memory store for tests and single-process tools. Not shared across instances. */
export function createMemoryThrottleStore({ now = () => Date.now() } = {}) {
  const rows = new Map();
  const live = (key, windowSeconds) => {
    const row = rows.get(key);
    if (!row || now() - row.start >= windowSeconds * 1000) return null;
    return row;
  };
  return {
    rows,
    async take(key, max, windowSeconds) {
      const row = live(key, windowSeconds);
      if (row && row.count >= max) return false;
      rows.set(key, row ? { ...row, count: row.count + 1 } : { start: now(), count: 1 });
      return true;
    },
    async exceeded(key, max, windowSeconds) {
      const row = live(key, windowSeconds);
      return Boolean(row) && row.count >= max;
    },
    async increment(key, windowSeconds) {
      const row = live(key, windowSeconds);
      rows.set(key, row ? { ...row, count: row.count + 1 } : { start: now(), count: 1 });
    },
    async clear(key) { rows.delete(key); },
  };
}

/** Shared production throttle. Every credential route must use it (tests/login_throttle.test.js checks). */
export const loginThrottle = createLoginThrottle({
  store: createMysqlThrottleStore({ getPool }),
  onError: (error) => console.error("[Login throttle]", error?.message || error),
});

export const emailFromBody = (req) => req.body?.email;

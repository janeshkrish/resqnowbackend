import crypto from "node:crypto";
import { TABLES } from "../models/schema/index.js";

// Google sign-in, made safe (launch checklist #11 and #13).
//
// 1. The website or app makes a random secret (the "verifier"), keeps it, and sends only
//    its SHA-256 hash (the "challenge") when it asks for the Google link.
// 2. The `state` we give Google is signed by this server and holds the platform, that
//    challenge and an expiry. A missing, edited or expired state is refused.
// 3. When Google sends the person back, we hand the website or app a one-time code, never
//    a login token. The code works once, for 60 seconds, and only together with the
//    verifier that matches its challenge.
//
// So a stolen link, a link someone else sent you, or another app catching the
// resqnow:// address cannot sign anyone in.
//
// Old app versions (installed APKs) send no challenge. Until the next APK is out they still
// get the token in the resqnow:// address, but only through a valid signed state.
// The website always uses the new way.

export const STATE_TTL_MS = 10 * 60 * 1000;
export const CODE_TTL_SECONDS = 60;
const PLATFORMS = new Set(["web", "capacitor"]);
const BASE64URL_43 = /^[A-Za-z0-9_-]{43}$/;
// RFC 7636 code_verifier: 43-128 characters from the unreserved set.
const VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;

function signingKey() {
  const secret = String(process.env.JWT_SECRET || "").trim();
  if (!secret) throw new Error("JWT_SECRET is required for Google sign-in.");
  return crypto.createHmac("sha256", secret).update("resqnow:google-login-state:v1").digest();
}

function sign(payload) {
  return crypto.createHmac("sha256", signingKey()).update(payload).digest("base64url");
}

function sameText(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

export function isChallenge(value) {
  return typeof value === "string" && BASE64URL_43.test(value);
}

export function isVerifier(value) {
  return typeof value === "string" && VERIFIER.test(value);
}

export function challengeFor(verifier) {
  return crypto.createHash("sha256").update(String(verifier)).digest("base64url");
}

export function hashCode(code) {
  return crypto.createHash("sha256").update(String(code)).digest("hex");
}

/** Old installed apps ask with platform=capacitor and no challenge. */
export function isLegacyApp(platform, challenge) {
  return platform === "capacitor" && !challenge;
}

export function createState({ platform, challenge = "", now = Date.now() }) {
  if (!PLATFORMS.has(platform)) throw new Error("Unknown platform.");
  if (challenge && !isChallenge(challenge)) throw new Error("Invalid challenge.");
  const payload = Buffer.from(JSON.stringify({
    p: platform,
    c: challenge || "",
    n: crypto.randomBytes(12).toString("base64url"),
    e: now + STATE_TTL_MS,
  })).toString("base64url");
  return `${payload}.${sign(payload)}`;
}

/** Returns { platform, challenge } for a state this server made and that hasn't expired, else null. */
export function readState(state, { now = Date.now() } = {}) {
  if (typeof state !== "string" || state.length > 512) return null;
  const [payload, signature, extra] = state.split(".");
  if (!payload || !signature || extra !== undefined) return null;
  if (!sameText(signature, sign(payload))) return null;
  let data;
  try { data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")); } catch { return null; }
  if (!data || !PLATFORMS.has(data.p) || typeof data.e !== "number" || data.e <= now) return null;
  if (data.c && !isChallenge(data.c)) return null;
  return { platform: data.p, challenge: data.c || "" };
}

/**
 * One-time sign-in codes. `store` keeps only hashes:
 *   save({ codeHash, userId, challenge }) and consume({ codeHash, challenge }) -> userId | null.
 */
export function createGoogleLoginCodes({ store }) {
  return {
    async issue({ userId, challenge }) {
      if (!isChallenge(challenge)) throw new Error("Invalid challenge.");
      const code = crypto.randomBytes(32).toString("base64url");
      await store.save({ codeHash: hashCode(code), userId: String(userId), challenge });
      return code;
    },
    /** The user id once, if the code is current and the verifier matches; otherwise null. */
    async redeem({ code, verifier }) {
      if (!isChallenge(code) || !isVerifier(verifier)) return null;
      return store.consume({ codeHash: hashCode(code), challenge: challengeFor(verifier) });
    },
  };
}

/** For tests: the same rules, kept in memory, with an adjustable clock. */
export function createMemoryCodeStore({ now = () => Date.now() } = {}) {
  const rows = new Map();
  return {
    rows,
    async save({ codeHash, userId, challenge }) {
      rows.set(codeHash, { userId, challenge, expiresAt: now() + CODE_TTL_SECONDS * 1000, consumed: false });
    },
    async consume({ codeHash, challenge }) {
      const row = rows.get(codeHash);
      if (!row || row.consumed || row.expiresAt <= now() || !sameText(row.challenge, challenge)) return null;
      row.consumed = true;
      return row.userId;
    },
  };
}

export function createDatabaseCodeStore(getPool) {
  return {
    async save({ codeHash, userId, challenge }) {
      const pool = await getPool();
      await pool.query(
        `INSERT INTO google_login_codes (code_hash, user_id, challenge, expires_at) VALUES (?, ?, ?, UTC_TIMESTAMP(3) + INTERVAL ${CODE_TTL_SECONDS} SECOND)`,
        [codeHash, userId, challenge],
      );
      // Housekeeping: old rows are useless once expired.
      await pool.query("DELETE FROM google_login_codes WHERE expires_at < UTC_TIMESTAMP(3) - INTERVAL 1 DAY LIMIT 200").catch(() => {});
    },
    async consume({ codeHash, challenge }) {
      const pool = await getPool();
      const [rows] = await pool.query(
        "SELECT id, user_id, challenge FROM google_login_codes WHERE code_hash = ? AND consumed_at IS NULL AND expires_at > UTC_TIMESTAMP(3) LIMIT 1",
        [codeHash],
      );
      const row = rows?.[0];
      // A wrong verifier does not use the code up, so another app can't burn it.
      if (!row || !sameText(row.challenge, challenge)) return null;
      const [result] = await pool.query(
        "UPDATE google_login_codes SET consumed_at = UTC_TIMESTAMP(3) WHERE id = ? AND consumed_at IS NULL AND expires_at > UTC_TIMESTAMP(3)",
        [row.id],
      );
      return Number(result?.affectedRows) === 1 ? String(row.user_id) : null;
    },
  };
}

export async function ensureGoogleLoginSchema(pool) {
  await pool.execute(TABLES.google_login_codes);
}

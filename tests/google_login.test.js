import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import express from "express";
import jwt from "jsonwebtoken";

// Launch checklist #11 + #13: Google sign-in never puts a login token in the website's
// address, refuses states this server didn't make, and gives out one-time codes that only
// the device that started the sign-in can use.

process.env.JWT_SECRET = "test-secret-for-google-login";
process.env.GOOGLE_CLIENT_ID = "client-id";
process.env.GOOGLE_CLIENT_SECRET = "client-secret";
process.env.GOOGLE_CALLBACK_URL = "https://api.test/auth/google/callback";
process.env.FRONTEND_PUBLIC_URL = "https://www.resqnow.test";

const { createAuthRouter } = await import("../routes/auth.js");
const { createGoogleLoginCodes, createMemoryCodeStore, challengeFor, createState, STATE_TTL_MS } = await import("../services/googleLogin.js");

const EMAIL = "priya.customer@gmail.com";

function newVerifier() {
  return crypto.randomBytes(32).toString("base64url");
}

async function withServer(body, { profile = { id: "g-1", email: EMAIL, name: "Priya", verified_email: true } } = {}) {
  let clock = Date.now();
  const now = () => clock;
  const store = createMemoryCodeStore({ now });
  const googleCalls = [];
  const google = {
    authUrl: ({ state }) => `https://accounts.google.test/o/oauth2/auth?state=${encodeURIComponent(state)}`,
    profile: async (code) => { googleCalls.push(code); return profile; },
  };
  const accounts = new Map();
  const users = {
    async findOrCreate({ email }) {
      if (!accounts.has(email)) accounts.set(email, { id: crypto.randomUUID(), email, auth_version: 3 });
      return accounts.get(email).id;
    },
    async load(id) { return [...accounts.values()].find((user) => user.id === id) || null; },
  };
  const app = express();
  app.use(express.json());
  app.use("/api/auth", createAuthRouter({ google, users, codes: createGoogleLoginCodes({ store }), now }));
  const server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  const startLogin = async ({ platform, challenge } = {}) => {
    const query = new URLSearchParams();
    if (platform) query.set("platform", platform);
    if (challenge) query.set("challenge", challenge);
    const res = await fetch(`${base}/api/auth/google/url?${query}`);
    const data = await res.json();
    return { res, data, state: data.url ? new URL(data.url).searchParams.get("state") : null };
  };
  const callback = async (params) => {
    const res = await fetch(`${base}/api/auth/google/callback?${new URLSearchParams(params)}`, { redirect: "manual" });
    return res.headers.get("location") || "";
  };
  const exchange = async (code, verifier) => {
    const res = await fetch(`${base}/api/auth/google/exchange`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code, verifier }),
    });
    return { status: res.status, body: await res.json() };
  };
  /** Runs the website flow up to the redirect back to the site; returns the code in that address. */
  const webLoginCode = async (verifier) => {
    const { state } = await startLogin({ challenge: challengeFor(verifier) });
    const location = await callback({ code: "google-code", state });
    assert.ok(location.startsWith("https://www.resqnow.test/auth/success?code="), location);
    return new URL(location).searchParams.get("code");
  };
  try {
    await body({ startLogin, callback, exchange, webLoginCode, googleCalls, users, advance: (ms) => { clock += ms; } });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test("the website gets a one-time code, never a login token, and swaps it once with its own secret", () => withServer(async ({ callback, startLogin, exchange }) => {
  const verifier = newVerifier();
  const { state } = await startLogin({ challenge: challengeFor(verifier) });
  const location = await callback({ code: "google-code", state });

  assert.ok(location.startsWith("https://www.resqnow.test/auth/success?code="), location);
  assert.doesNotMatch(location, /token=|eyJ/, "no login token in the address");

  const code = new URL(location).searchParams.get("code");
  const first = await exchange(code, verifier);
  assert.equal(first.status, 200);
  const claims = jwt.verify(first.body.token, process.env.JWT_SECRET);
  assert.equal(claims.email, EMAIL);
  assert.equal(claims.role, "user");
  assert.equal(claims.sv, 3);

  const again = await exchange(code, verifier);
  assert.equal(again.status, 400, "the code works only once");
}));

test("someone else's sign-in link cannot sign you in to their account", () => withServer(async ({ webLoginCode, exchange }) => {
  const attackerCode = await webLoginCode(newVerifier());
  // The victim's browser opens the attacker's link but holds a different secret (or none).
  const victim = await exchange(attackerCode, newVerifier());
  assert.equal(victim.status, 400);
  assert.equal(victim.body.token, undefined);
}));

test("a wrong secret does not use the code up for the real device", () => withServer(async ({ webLoginCode, exchange }) => {
  const verifier = newVerifier();
  const code = await webLoginCode(verifier);
  assert.equal((await exchange(code, newVerifier())).status, 400);
  assert.equal((await exchange(code, verifier)).status, 200);
}));

test("the code stops working after 60 seconds", () => withServer(async ({ webLoginCode, exchange, advance }) => {
  const verifier = newVerifier();
  const code = await webLoginCode(verifier);
  advance(61_000);
  assert.equal((await exchange(code, verifier)).status, 400);
}));

test("missing, made-up, altered or expired states are refused before Google is asked", () => withServer(async ({ startLogin, callback, googleCalls, advance }) => {
  const failed = "https://www.resqnow.test/login?error=google_auth_failed";
  assert.equal(await callback({ code: "c" }), failed);
  assert.equal(await callback({ code: "c", state: "web" }), failed);
  assert.equal(await callback({ code: "c", state: "capacitor" }), failed);

  const { state } = await startLogin({ challenge: challengeFor(newVerifier()) });
  const [payload, signature] = state.split(".");
  const altered = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(payload, "base64url")), c: challengeFor(newVerifier()) })).toString("base64url");
  assert.equal(await callback({ code: "c", state: `${altered}.${signature}` }), failed);

  const badSignature = createState({ platform: "web", challenge: challengeFor(newVerifier()) }).replace(/.$/, (ch) => (ch === "A" ? "B" : "A"));
  assert.equal(await callback({ code: "c", state: badSignature }), failed);

  advance(STATE_TTL_MS + 1);
  assert.equal(await callback({ code: "c", state }), failed);
  assert.deepEqual(googleCalls, [], "Google was never asked for a refused sign-in");
}));

test("a bad challenge is refused", () => withServer(async ({ startLogin }) => {
  assert.equal((await startLogin({ challenge: "short" })).res.status, 400);
}));

test("an out-of-date copy of the website is sent back to the login page to load the latest version", () => withServer(async ({ startLogin }) => {
  for (const ask of [{}, { platform: "web" }]) {
    const { res, data, state } = await startLogin(ask);
    assert.equal(res.status, 200, "old pages follow data.url; an error would leave them stuck");
    assert.equal(data.url, "https://www.resqnow.test/login?error=google_page_updated");
    assert.equal(data.reloadRequired, true);
    assert.equal(state, null, "no Google sign-in is started for it");
  }
}));

test("the new app gets a one-time code in the resqnow:// address", () => withServer(async ({ startLogin, callback, exchange }) => {
  const verifier = newVerifier();
  const { state } = await startLogin({ platform: "capacitor", challenge: challengeFor(verifier) });
  const location = await callback({ code: "google-code", state });
  assert.match(location, /^resqnow:\/\/auth\/callback\?code=[A-Za-z0-9_-]{43}$/);
  const code = new URL(location).searchParams.get("code");
  // Another app that catches the address has the code but not the secret.
  assert.equal((await exchange(code, newVerifier())).status, 400);
  assert.equal((await exchange(code, verifier)).status, 200);
}));

test("old installed apps keep working until the next APK (token in the resqnow:// address)", () => withServer(async ({ startLogin, callback }) => {
  const { res, state } = await startLogin({ platform: "capacitor" });
  assert.equal(res.status, 200);
  const location = await callback({ code: "google-code", state });
  assert.match(location, /^resqnow:\/\/auth\/callback\?token=eyJ/);
  const claims = jwt.verify(new URL(location).searchParams.get("token"), process.env.JWT_SECRET);
  assert.equal(claims.email, EMAIL);
}));

test("an unverified Google email cannot take over an account with that email", () => withServer(async ({ startLogin, callback }) => {
  const { state } = await startLogin({ challenge: challengeFor(newVerifier()) });
  assert.equal(await callback({ code: "c", state }), "https://www.resqnow.test/login?error=google_auth_failed");
}, { profile: { id: "g-2", email: EMAIL, name: "X", verified_email: false } }));

test("Google sign-in logs no tokens, codes, secrets or email addresses", () => withServer(async ({ startLogin, callback, exchange }) => {
  const lines = [];
  const original = {};
  for (const level of ["log", "info", "warn", "error"]) {
    original[level] = console[level];
    console[level] = (...args) => { lines.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" ")); };
  }
  let code;
  const verifier = newVerifier();
  try {
    const { state } = await startLogin({ challenge: challengeFor(verifier) });
    code = new URL(await callback({ code: "google-code", state })).searchParams.get("code");
    await exchange(code, verifier);
    const old = await startLogin({ platform: "capacitor" });
    await callback({ code: "google-code", state: old.state });
    await callback({ code: "c", state: "web" });
  } finally {
    Object.assign(console, original);
  }
  const output = lines.join("\n");
  assert.doesNotMatch(output, /eyJ/, "no login tokens");
  assert.ok(!output.includes(code), "no one-time codes");
  assert.ok(!output.includes(verifier), "no secrets");
  assert.ok(!output.includes(EMAIL), "no email addresses");
  assert.ok(!output.includes("client-secret"), "no Google client secret");
}));

// The same rules against a real MySQL (CI starts one): the SQL, the expiry and the single use.
const realDb = process.env.APP_ANALYTICS_TEST_DB === "1";
test("real DB: a one-time code works once, only with its secret, and expires", { skip: !realDb }, async () => {
  const { createDisposableDatabase } = await import("./helpers/appAnalyticsDatabase.mjs");
  const { withUuidPersistence } = await import("../models/persistence.js");
  const { createDatabaseCodeStore, ensureGoogleLoginSchema } = await import("../services/googleLogin.js");
  const database = await createDisposableDatabase();
  try {
    const pool = withUuidPersistence(database.pool);
    await ensureGoogleLoginSchema(pool);
    await ensureGoogleLoginSchema(pool); // safe to run at every start-up
    const codes = createGoogleLoginCodes({ store: createDatabaseCodeStore(async () => pool) });
    const userId = crypto.randomUUID();

    const verifier = newVerifier();
    const code = await codes.issue({ userId, challenge: challengeFor(verifier) });
    const [[row]] = await pool.query("SELECT code_hash, user_id FROM google_login_codes");
    assert.notEqual(row.code_hash, code, "only the hash is stored");
    assert.equal(await codes.redeem({ code, verifier: newVerifier() }), null, "wrong secret");
    assert.equal(await codes.redeem({ code, verifier }), userId);
    assert.equal(await codes.redeem({ code, verifier }), null, "used once");

    const late = newVerifier();
    const lateCode = await codes.issue({ userId, challenge: challengeFor(late) });
    await pool.query("UPDATE google_login_codes SET expires_at = UTC_TIMESTAMP(3) - INTERVAL 1 SECOND WHERE consumed_at IS NULL");
    assert.equal(await codes.redeem({ code: lateCode, verifier: late }), null, "expired");
  } finally {
    await database.close();
  }
});

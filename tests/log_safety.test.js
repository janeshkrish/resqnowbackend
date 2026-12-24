import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import express from "express";

// Launch checklist #11: secrets and personal data stay out of server logs.
// A source check, so a new log line can't quietly bring them back.

const source = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const logCalls = (text) => text.split(/\r?\n/).filter((line) => /console\.(log|info|warn|error|debug)\(/.test(line));

test("payment checks never log the expected or supplied signature", () => {
  for (const line of logCalls(source("routes/payments.js"))) {
    assert.doesNotMatch(line, /\bexpected\b|razorpay_signature|generated_signature|signature:/, line.trim());
  }
});

test("no log line prints everything a person sent", () => {
  for (const folder of ["routes", "controllers", "middleware", "services"]) {
    for (const file of readdirSync(new URL(`../${folder}`, import.meta.url), { recursive: true }).filter((name) => name.endsWith(".js"))) {
      for (const line of logCalls(source(`${folder}/${file}`))) {
        assert.doesNotMatch(line, /req\.body\s*[,)]|JSON\.stringify\(req\.body/, `${folder}/${file}: ${line.trim()}`);
      }
    }
  }
});

test("customer sign-in logs show masked emails only", () => {
  for (const line of logCalls(source("routes/users.js"))) {
    assert.doesNotMatch(line, /\$\{(normalizedEmail|email)\}/, line.trim());
  }
});

test("email logs show masked addresses only", () => {
  const text = source("services/mailer.js");
  for (const line of logCalls(text)) assert.doesNotMatch(line, /\$\{to\}/, line.trim());
  for (const [details] of text.matchAll(/logEmailError\([^;]*;/g)) assert.doesNotMatch(details, /^\s*to,\s*$/m, details);
});

test("request logs leave out query strings (they can carry one-time codes)", () => {
  for (const file of ["index.js", "middleware/requestLog.js"]) {
    for (const line of source(file).split(/\r?\n/)) {
      if (/req\.originalUrl|req\.url\b/.test(line) && /console\.|`\[|split/.test(line)) {
        assert.match(line, /originalUrl\.split\("\?"\)\[0\]/, `${file}: ${line.trim()}`);
      }
    }
  }
});

// Launch checklist #28: one request line, from one place, filtered by LOG_LEVEL.

test("index.js logs requests only through the request log, with no API HIT line", () => {
  const index = source("index.js");
  assert.doesNotMatch(index, /API HIT/);
  assert.equal(index.match(/app\.use\(requestLog\(\)\)/g)?.length, 1);
  assert.doesNotMatch(index, /res\.on\("finish"/);
});

async function captureRequests(level, send) {
  const { requestLog } = await import("../middleware/requestLog.js");
  const lines = [];
  const app = express();
  app.use(requestLog({ level, log: (line) => lines.push(["log", line]), logError: (line) => lines.push(["error", line]) }));
  app.get("/health", (_req, res) => res.json({ ok: true }));
  app.get("/ready", (_req, res) => res.status(503).json({ ok: false }));
  app.get("/api/thing", (req, res) => res.json({ id: req.requestId }));
  app.get("/api/missing", (_req, res) => res.status(404).end());
  app.get("/api/broken", (_req, res) => res.status(500).end());
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const responses = await send((path, headers = {}) => fetch(base + path, { headers }));
    // "finish" fires as the last byte goes out; give the log line a moment.
    await new Promise((resolve) => setTimeout(resolve, 20));
    return { lines, responses };
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

const everyKind = async (get) => {
  const results = [];
  for (const path of ["/health", "/ready", "/api/thing?code=4/0AX-secret", "/api/missing", "/api/broken"]) results.push(await get(path));
  return results;
};
const paths = (lines) => lines.map(([, line]) => line.split(" ")[3]);

test("one line per finished request, with the path but never the query string", async () => {
  const { lines } = await captureRequests("debug", everyKind);
  assert.deepEqual(paths(lines), ["/health", "/ready", "/api/thing", "/api/missing", "/api/broken"]);
  for (const [, line] of lines) {
    assert.match(line, /^\[\S+\] req_[0-9a-f-]{36} GET \/\S* status=\d{3} duration_ms=\d+\.\d origin=none$/);
    assert.doesNotMatch(line, /code=|secret/);
  }
  // Server errors (the 503 probe, the 500) go to stderr, which Railway shows as errors.
  assert.deepEqual(lines.map(([kind]) => kind), ["log", "error", "log", "log", "error"]);
});

test("LOG_LEVEL info skips successful health probes; warn and error keep only failures", async () => {
  assert.deepEqual(paths((await captureRequests("info", everyKind)).lines), ["/ready", "/api/thing", "/api/missing", "/api/broken"]);
  assert.deepEqual(paths((await captureRequests("warn", everyKind)).lines), ["/ready", "/api/missing", "/api/broken"]);
  assert.deepEqual(paths((await captureRequests("error", everyKind)).lines), ["/ready", "/api/broken"]);
  // Unset or unknown means info.
  assert.deepEqual(paths((await captureRequests("loud", everyKind)).lines), ["/ready", "/api/thing", "/api/missing", "/api/broken"]);
  const { resolveLogLevel } = await import("../middleware/requestLog.js");
  assert.equal(resolveLogLevel(undefined), "info");
  assert.equal(resolveLogLevel(" WARN "), "warn");
  assert.equal(resolveLogLevel("constructor"), "info");
});

test("a client's request id is kept only when it is a short plain id; the Origin header likewise", async () => {
  const { lines, responses } = await captureRequests("info", async (get) => [
    await get("/api/thing", { "x-request-id": "app-7f3a_01", origin: "https://resqnow.app" }),
    await get("/api/thing", { "x-request-id": "x status=200 GET /api/admin", origin: "https://a.b status=200" }),
    await get("/api/thing", { "x-request-id": "a".repeat(65), origin: "capacitor://localhost" }),
  ]);
  const ids = await Promise.all(responses.map(async (response) => [response.headers.get("x-request-id"), (await response.json()).id]));
  assert.deepEqual(ids[0], ["app-7f3a_01", "app-7f3a_01"]);
  for (const [header, seenByRoute] of ids.slice(1)) {
    assert.match(header, /^req_[0-9a-f-]{36}$/);
    assert.equal(seenByRoute, header);
  }
  assert.match(lines[0][1], / app-7f3a_01 GET \/api\/thing .* origin=https:\/\/resqnow\.app$/);
  assert.match(lines[1][1], /^\[\S+\] req_[0-9a-f-]{36} GET \/api\/thing status=200 duration_ms=\S+ origin=invalid$/);
  assert.match(lines[2][1], / origin=capacitor:\/\/localhost$/);
});

test("sign-in code logs reuse the request log's id instead of the raw header", () => {
  const users = source("routes/users.js");
  const build = users.slice(users.indexOf("function buildRequestId"), users.indexOf("}", users.indexOf("function buildRequestId")) + 1);
  assert.match(build, /req\.requestId \|\| safeRequestId\(req\.get\("x-request-id"\), "otp"\)/);
});

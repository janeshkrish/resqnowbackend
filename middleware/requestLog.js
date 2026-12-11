import { randomUUID } from "node:crypto";

// Fix #28 (SEC-03): one log line per request, after it finishes: method, path (never the
// query string, which can carry one-time codes, #11), status, duration, request id, origin.
// LOG_LEVEL (debug | info | warn | error, default info) chooses which lines are written:
//   debug  every request, health probes included
//   info   every request except successful /health and /ready probes
//   warn   failed requests only (4xx and 5xx)
//   error  server errors only (5xx)

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
const PROBES = new Set(["/health", "/ready"]);
const SAFE_REQUEST_ID = /^[A-Za-z0-9_-]{1,64}$/;

export function resolveLogLevel(value = process.env.LOG_LEVEL) {
  const name = String(value ?? "").trim().toLowerCase();
  return Object.hasOwn(LEVELS, name) ? name : "info";
}

// A client may send its own x-request-id to match its logs with ours. Only a short plain
// id is kept: anything else could write fake text into our log lines.
export function safeRequestId(value, prefix = "req") {
  const supplied = String(value ?? "").trim();
  return SAFE_REQUEST_ID.test(supplied) ? supplied : `${prefix}_${randomUUID()}`;
}

// The Origin header is client-chosen too: log it only when it looks like an origin.
function safeOrigin(value) {
  const origin = String(value ?? "").trim();
  if (!origin) return "none";
  if (origin === "null") return "null";
  return /^[A-Za-z][A-Za-z0-9+.-]*:\/\/[A-Za-z0-9.:\[\]-]{1,200}$/.test(origin) ? origin : "invalid";
}

function levelOf(path, status) {
  if (status >= 500) return "error";
  if (status >= 400) return "warn";
  return PROBES.has(path) ? "debug" : "info";
}

export function requestLog({ level = resolveLogLevel(), log = console.log, logError = console.error } = {}) {
  const threshold = LEVELS[resolveLogLevel(level)];
  return (req, res, next) => {
    const start = process.hrtime.bigint();
    const requestId = safeRequestId(req.get("x-request-id"));
    req.requestId = requestId;
    res.setHeader("x-request-id", requestId);

    res.on("finish", () => {
      const path = req.originalUrl.split("?")[0];
      const lineLevel = levelOf(path, res.statusCode);
      if (LEVELS[lineLevel] < threshold) return;
      const durationMs = Number(process.hrtime.bigint() - start) / 1e6;
      const origin = safeOrigin(req.get("origin"));
      (lineLevel === "error" ? logError : log)(
        `[${new Date().toISOString()}] ${requestId} ${req.method} ${path} ` +
        `status=${res.statusCode} duration_ms=${durationMs.toFixed(1)} origin=${origin}`
      );
    });
    next();
  };
}

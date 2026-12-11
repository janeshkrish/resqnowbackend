import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { readFileSync } from "node:fs";
import IORedis from "ioredis";
import { createReadiness } from "../services/readiness.js";
import { assessDispatch } from "../services/dispatchQueueService.js";

// Fix #29 (QA-020): /ready reports live health (database, Redis, dispatch), not only the
// result of startup, and recovers when they do.

const source = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const started = { ready: true, lastCheckedAt: "2026-12-11T10:00:00.000Z", lastError: null };

function fakeChecks() {
  const state = { database: "up", redis: "up", dispatch: "up", calls: 0 };
  const check = (name) => async () => {
    state.calls += 1;
    if (state[name] === "down") throw new Error(`${name} refused the connection`);
    if (state[name] === "hang") await new Promise(() => {});
  };
  return {
    state,
    checks: {
      database: check("database"),
      redis: check("redis"),
      dispatch: () => (state.dispatch === "up" ? { ok: true } : { ok: false, error: "booking recovery last ran 75 s ago" }),
    },
  };
}

test("each failing check makes /ready not ok and names it; recovery makes it ok again", async () => {
  let clock = 0;
  const { state, checks } = fakeChecks();
  const readiness = createReadiness({ startup: () => started, checks, now: () => clock, cacheMs: 5000 });
  assert.equal((await readiness()).ok, true);

  for (const name of ["database", "redis", "dispatch"]) {
    state[name] = "down";
    clock += 5001;
    const down = await readiness();
    assert.equal(down.ok, false, name);
    assert.equal(down.checks[name].ok, false, name);
    assert.match(down.checks[name].error, /refused|75 s ago/);
    for (const other of Object.keys(checks).filter((key) => key !== name)) assert.equal(down.checks[other].ok, true);
    state[name] = "up";
    clock += 5001;
    assert.equal((await readiness()).ok, true, `${name} recovered`);
  }
});

test("a check that hangs fails after the time limit instead of holding /ready", async () => {
  const { state, checks } = fakeChecks();
  state.database = "hang";
  const readiness = createReadiness({ startup: () => started, checks, timeoutMs: 50 });
  const begun = Date.now();
  const result = await readiness();
  assert.ok(Date.now() - begun < 1000);
  assert.equal(result.ok, false);
  assert.deepEqual(result.checks.database, { ok: false, error: "no answer within 50 ms" });
  assert.equal(result.checks.redis.ok, true);
});

test("results are reused for 5 seconds, and callers at the same moment share one round of checks", async () => {
  let clock = 1000;
  const { state, checks } = fakeChecks();
  const readiness = createReadiness({ startup: () => started, checks, now: () => clock });
  await Promise.all([readiness(), readiness(), readiness()]);
  assert.equal(state.calls, 2); // database + redis, once
  clock += 4999;
  await readiness();
  assert.equal(state.calls, 2);
  clock += 2;
  await readiness();
  assert.equal(state.calls, 4);
});

test("a failed startup still means not ready, even when every live check passes", async () => {
  const { checks } = fakeChecks();
  const result = await createReadiness({ startup: () => ({ ready: false, lastCheckedAt: "t", lastError: "REDIS_URL missing" }), checks })();
  assert.equal(result.ok, false);
  assert.deepEqual(result.startup, { ready: false, at: "t", error: "REDIS_URL missing" });
});

test("dispatch is alive while the booking recovery sweep keeps running and the worker runs", () => {
  const minute = 60_000;
  const base = { now: 10 * minute, expectWorker: true, workerRunning: true };
  assert.deepEqual(assessDispatch({ ...base, sweep: { startedAt: 0, lastRunAt: 0 } }), { ok: false, error: "booking recovery has not started" });
  // Grace: no run yet, but started 30 s ago.
  assert.equal(assessDispatch({ ...base, sweep: { startedAt: base.now - 30_000, lastRunAt: 0 } }).ok, true);
  assert.equal(assessDispatch({ ...base, sweep: { startedAt: 1, lastRunAt: base.now - 15_000 } }).ok, true);
  assert.match(assessDispatch({ ...base, sweep: { startedAt: 1, lastRunAt: base.now - 75_000 } }).error, /last ran 75 s ago/);
  assert.equal(assessDispatch({ ...base, workerRunning: false, sweep: { startedAt: 1, lastRunAt: base.now } }).error, "dispatch worker is not running");
  assert.equal(assessDispatch({ ...base, expectWorker: false, workerRunning: false, sweep: { startedAt: 1, lastRunAt: base.now } }).ok, true);
});

test("/ready runs the live checks, answers 503 when one fails, and keeps database.ready for the login check", () => {
  const index = source("index.js");
  const ready = index.slice(index.indexOf("const readiness = createReadiness("), index.indexOf("app.use((err, _req, res, _next)"));
  assert.match(ready, /database: async \(\) => \{ await \(await getPool\(\)\)\.query\("SELECT 1"\); \}/);
  assert.match(ready, /redis: async \(\) => \{ await getLiveTrackingRuntime\(\)\.ping\(\); \}/);
  assert.match(ready, /dispatch: \(\) => dispatchReadiness\(/);
  assert.match(ready, /res\.status\(live\.ok \? 200 : 503\)/);
  assert.match(ready, /ready: live\.startup\.ready && live\.checks\.database\.ok/);
  assert.match(source("scripts/production-login-check.mjs"), /status\?\.database\?\.ready === true/);
  assert.match(index, /app\.get\("\/health", \(_req, res\) => \{\r?\n    return res\.status\(200\)\.send\("OK"\);/);
});

// The dispatch producer is fail-fast. This shows, with the real Redis client, why it must be
// replaced after an outage: once it gives up it stays closed even when Redis is back.
test("a fail-fast Redis connection stays closed after a short outage, so dispatch replaces it", async () => {
  const sockets = new Set();
  const listen = (port) => new Promise((resolve) => {
    const server = net.createServer((socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
      socket.on("data", (data) => socket.write(/ping/i.test(String(data)) ? "+PONG\r\n" : "+OK\r\n"));
    });
    server.listen(port, "127.0.0.1", () => resolve(server));
  });
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  let server = await listen(0);
  const { port } = server.address();
  // The same options as createRedisConnection(..., { failFast: true }).
  const connection = new IORedis(`redis://127.0.0.1:${port}`, {
    maxRetriesPerRequest: 1, enableReadyCheck: false, lazyConnect: true, connectTimeout: 1000,
    retryStrategy: (attempt) => (attempt <= 1 ? 250 : null),
  });
  connection.on("error", () => {});
  try {
    await connection.connect();
    assert.equal(await connection.ping(), "PONG");
    await new Promise((resolve) => { server.close(resolve); for (const socket of sockets) socket.destroy(); });
    await wait(800);
    server = await listen(port);
    await wait(500);
    assert.equal(connection.status, "end");
    await assert.rejects(connection.ping(), /Connection is closed/);
  } finally {
    connection.disconnect();
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
  }

  const dispatch = source("services/dispatchQueueService.js");
  const drop = dispatch.slice(dispatch.indexOf("function dropEndedProducer()"), dispatch.indexOf("async function getProducerConnection()"));
  assert.match(drop, /producerConnection\.status !== "end"/);
  assert.match(drop, /queue = null;/);
  assert.match(drop, /producerConnection = null;/);
  assert.match(dispatch, /async function getProducerConnection\(\) \{\r?\n  dropEndedProducer\(\);/);
  assert.match(dispatch, /async function getDispatchQueue\(\) \{\r?\n  if \(!isDispatchQueueEnabled\(\)\) return null;\r?\n  dropEndedProducer\(\);/);
});

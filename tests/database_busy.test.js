import assert from "node:assert/strict";
import test from "node:test";
import { databaseLimits, limitDatabaseWait } from "../db.js";
import { refuseWhenBusy } from "../middleware/busyDatabase.js";
import { locationHistoryDays, purgeOldLocations } from "../services/locationHistoryMaintenance.js";

test("the pool size, the queue and the waiting time can be set, and a wrong value is ignored", () => {
  assert.deepEqual(databaseLimits({}), { connections: 100, waiting: 1000, waitMs: 10_000 });
  assert.deepEqual(databaseLimits({ DB_POOL_SIZE: "25", DB_QUEUE_LIMIT: "0", DB_WAIT_MS: "fast" }), { connections: 25, waiting: 1000, waitMs: 10_000 });
});

test("work that waits too long for a connection fails, and a connection that comes too late goes back", async () => {
  const waiting = []; let released = 0;
  const pool = { getConnection: (done) => waiting.push(done) };
  limitDatabaseWait(pool, 20);
  const ask = () => new Promise((resolve) => pool.getConnection((error, connection) => resolve({ error, connection })));
  const late = await ask();
  assert.equal(late.error.code, "DATABASE_BUSY");
  waiting[0](null, { release: () => { released += 1; } });
  assert.equal(released, 1);
  const inTime = ask(); waiting[1](null, "connection");
  assert.deepEqual(await inTime, { error: null, connection: "connection" });
  const full = ask(); waiting[2](new Error("Queue limit reached."));
  assert.equal((await full).error.statusCode, 503);
});

test("a busy server refuses new requests with a clear message, but still answers the health checks", () => {
  const ask = (path, busy) => {
    const seen = { headers: {} };
    refuseWhenBusy({ busy: () => busy })({ path }, { setHeader: (key, value) => { seen.headers[key] = value; }, status(code) { seen.status = code; return this; }, json(body) { seen.body = body; } }, () => { seen.next = true; });
    return seen;
  };
  assert.equal(ask("/api/service-requests", false).next, true);
  assert.equal(ask("/health", true).next, true);
  const refused = ask("/api/service-requests", true);
  assert.equal(refused.status, 503);
  assert.match(refused.body.error, /very busy/);
  assert.equal(refused.headers["Retry-After"], "5");
});

test("saved locations are kept 90 days, never fewer than 30, and 0 keeps them all", async () => {
  assert.deepEqual([undefined, "", "45", "7", "0", "x", "-3"].map(locationHistoryDays), [90, 90, 45, 30, 0, 90, 90]);
  const asked = [];
  const poolLike = { query: async (sql) => { asked.push(sql); return [{ affectedRows: 4 }]; } };
  assert.equal(await purgeOldLocations({ poolLike, days: 0 }), 0);
  assert.equal(await purgeOldLocations({ poolLike, days: 60 }), 4);
  assert.equal(asked.length, 1);
  assert.match(asked[0], /captured_at < NOW\(\) - INTERVAL 60 DAY LIMIT 5000/);
});

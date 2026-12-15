import assert from "node:assert/strict";
import test from "node:test";
import { purgeOldRateLimits, startRateLimitMaintenance } from "../services/rateLimitMaintenance.js";

// Fix #34: login-attempt and password-recovery counters were never removed.

test("the clean-up removes rows in batches until none are left, one run at a time", async () => {
  const batches = [5000, 5000, 12];
  let calls = 0;
  const maintenance = startRateLimitMaintenance({ purge: async () => { calls += 1; return batches.shift() ?? 0; } });
  try {
    const [total, skipped] = await Promise.all([maintenance.runNow(), maintenance.runNow()]);
    assert.equal(total, 10012);
    assert.equal(skipped, 0, "a second run waits for the first");
    assert.equal(calls, 3);
  } finally { maintenance.stop(); }
});

test("a failing clean-up is logged and doesn't stop the server", async () => {
  const maintenance = startRateLimitMaintenance({ purge: async () => { throw new Error("database down"); } });
  const warn = console.warn;
  const warnings = [];
  console.warn = (...args) => warnings.push(args.join(" "));
  try { assert.equal(await maintenance.runNow(), 0); } finally { console.warn = warn; maintenance.stop(); }
  assert.match(warnings[0], /database down/);
});

test("the server starts the clean-up", async () => {
  const { readFileSync } = await import("node:fs");
  assert.match(readFileSync(new URL("../index.js", import.meta.url), "utf8"), /^\s*startRateLimitMaintenance\(\);/m);
});

// Real MySQL (CI only): the SQL keeps live counters and removes old ones.
test("real DB: counters untouched for two days are removed, live ones kept",
  { skip: process.env.APP_ANALYTICS_TEST_DB !== "1" }, async () => {
    const [{ createDisposableDatabase }, { recovery_rate_limits }, { randomUUID }] = await Promise.all([
      import("./helpers/appAnalyticsDatabase.mjs"), import("../models/schema/recovery.js"), import("node:crypto")]);
    const db = await createDisposableDatabase();
    try {
      await db.pool.query(recovery_rate_limits);
      const row = (key, windowAgo, lastAgo) => db.pool.query(
        `INSERT INTO recovery_rate_limits (id, bucket_key, request_count, window_started_at, last_request_at)
         VALUES (?, ?, 1, UTC_TIMESTAMP(3) - INTERVAL ${windowAgo}, ${lastAgo ? `UTC_TIMESTAMP(3) - INTERVAL ${lastAgo}` : "NULL"})`,
        [randomUUID(), key.padEnd(64, "0")]);
      await row("old", "3 DAY", "3 DAY");
      await row("oldnever", "3 DAY", null);
      await row("fresh", "10 MINUTE", "1 MINUTE");
      await row("longwindow", "3 DAY", "1 HOUR"); // a long-running window still in use
      await row("dayold", "30 HOUR", "30 HOUR"); // inside the two-day margin
      assert.equal(await purgeOldRateLimits({ poolLike: db.pool }), 2);
      const [kept] = await db.pool.query("SELECT bucket_key FROM recovery_rate_limits ORDER BY bucket_key");
      assert.deepEqual(kept.map((entry) => entry.bucket_key.replace(/0+$/, "")), ["dayold", "fresh", "longwindow"]);
    } finally { await db.close(); }
  });

import assert from "node:assert/strict";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import express from "express";
import { createAppAnalyticsAdminRouter, createAppAnalyticsRouter } from "../routes/appAnalytics.js";
import { getAndroidDownloadState } from "../routes/public.js";
import { createAppAnalyticsSchema } from "../services/appAnalyticsSchema.js";
import { appAnalyticsEnabled, appAnalyticsRetentionEnabled, createAppAnalyticsService } from "../services/appAnalyticsService.js";

// App installs said "disabled" in production because every switch in the chain was off until someone turned it on.
const real = process.env.APP_ANALYTICS_TEST_DB === "1";
const pass = (_req, _res, next) => next();
const report = () => ({ installationId: randomUUID(), installationSecret: "a".repeat(64), consentRevision: 1, consentPolicyVersion: "2026-10-27", appId: "com.resqnow1.app", versionName: "1.4.9", versionCode: 9 });
const withServer = async (mount, body) => {
  const app = express();
  mount(app);
  const server = app.listen(0, "127.0.0.1");
  await new Promise((done) => server.once("listening", done));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (path, value) => fetch(base + path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(value) });
  const get = async (path) => { const response = await fetch(base + path); return { status: response.status, body: await response.json() }; };
  try { await body({ get, post }); } finally { await new Promise((done) => { server.close(done); server.closeAllConnections(); }); }
};
const withEnv = async (values, body) => {
  const before = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries(values)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  try { await body(); } finally { for (const [key, value] of Object.entries(before)) if (value === undefined) delete process.env[key]; else process.env[key] = value; }
};

test("counting is on unless it is switched off, and a test run never counts by accident", async () => {
  for (const [key, read] of [["APP_ANALYTICS_ENABLED", appAnalyticsEnabled], ["APP_ANALYTICS_RETENTION_ENABLED", appAnalyticsRetentionEnabled]]) {
    for (const [value, production, testing] of [[undefined, true, false], ["", true, false], ["true", true, true], ["false", false, false]]) {
      await withEnv({ [key]: value, NODE_ENV: "production" }, () => assert.equal(read(), production, `${key}=${value} in production`));
      await withEnv({ [key]: value, NODE_ENV: "test" }, () => assert.equal(read(), testing, `${key}=${value} in a test`));
    }
  }
});

test("the tables are prepared once, a failure waits before it is tried again, and it never throws", async () => {
  let clock = 0, calls = 0, broken = true;
  const said = [];
  const schema = createAppAnalyticsSchema({ getPool: async () => ({}), migrate: async ({ mode }) => { calls += 1; assert.equal(mode, "apply"); if (broken) throw Object.assign(new Error("secret text"), { code: "ER_TABLEACCESS_DENIED_ERROR" }); }, now: () => clock, warn: (line) => said.push(line) });
  assert.equal(schema.state, "preparing");
  assert.deepEqual(await Promise.all([schema.prepare(), schema.prepare()]), [false, false]);
  assert.deepEqual([calls, schema.state, said.length], [1, "failed", 1]);
  assert.match(said[0], /ER_TABLEACCESS_DENIED_ERROR/);
  clock = 59_000;
  assert.equal(await schema.prepare(), false);
  assert.equal(calls, 1, "left alone for a minute");
  clock = 61_000; broken = false;
  assert.deepEqual(await Promise.all([schema.prepare(), schema.prepare()]), [true, true]);
  assert.equal(await schema.prepare(), true);
  assert.deepEqual([calls, schema.state], [2, "ready"]);
});

test("the admin page is told which link is missing: the switch, the tables or the website's download", async () => {
  let on = false, ready = false, download = { state: "unavailable", reason: "no_release" };
  const store = { prepare: async () => ready, storage: () => (ready ? "ready" : "failed"), health: () => ({ dropped: 0 }), getInstallSummary: async () => ({ state: "ready", totals: { installations: 0 } }), listInstallations: async () => ({ state: "ready", rows: [] }) };
  await withServer((app) => app.use("/admin", createAppAnalyticsAdminRouter({ store, guard: pass, enabled: () => on, download: () => download })), async ({ get }) => {
    assert.deepEqual((await get("/admin/summary")).body, { state: "disabled", setup: { collection: false, storage: "failed", download } });
    on = true;
    assert.deepEqual((await get("/admin/summary")).body, { state: "preparing", setup: { collection: true, storage: "failed", download } });
    assert.deepEqual((await get("/admin")).body, { state: "preparing" });
    ready = true;
    assert.deepEqual((await get("/admin/summary")).body, { state: "ready", totals: { installations: 0 }, health: { dropped: 0 }, setup: { collection: true, storage: "ready", download } });
    assert.equal((await get("/admin")).body.setup, undefined, "the list does not look it up again");
    download = undefined;
    assert.equal((await get("/admin/summary?days=13")).status, 400);
  });
  await withServer((app) => app.use("/admin", createAppAnalyticsAdminRouter({ store, guard: pass, enabled: () => true, download: () => { throw new Error("GitHub is down"); } })), async ({ get }) => {
    const { status, body } = await get("/admin/summary");
    assert.deepEqual([status, body.state, body.setup.download], [200, "ready", { state: "unknown" }], "a download that cannot be checked never hides the counts");
  });
});

test("the website's download: a published release, the bundled file, or the reason there is none", async () => {
  const service = (result) => ({ getRelease: async () => result });
  const released = { ANDROID_RELEASE_DOWNLOADS_ENABLED: "true" };
  assert.deepEqual(await getAndroidDownloadState({ env: released, releaseService: service({ state: "ready", release: { versionName: "1.4.9" } }) }), { state: "ready", version: "1.4.9" });
  assert.deepEqual(await getAndroidDownloadState({ env: released, releaseService: service({ state: "unavailable" }) }), { state: "unavailable", reason: "no_release" });
  assert.deepEqual(await getAndroidDownloadState({ env: {}, resolve: () => ({ apkPath: "/x/resqnow.apk" }) }), { state: "ready", version: null });
  assert.deepEqual(await getAndroidDownloadState({ env: {}, resolve: () => ({ apkPath: null }) }), { state: "unavailable", reason: "no_file" });
});

test("reports wait for the tables, withdrawing does not, and a missing table is not a lost report", async () => {
  let ready = false;
  const schema = { get state() { return ready ? "ready" : "preparing"; }, prepare: async () => ready };
  const asked = [];
  const pool = { getConnection: async () => { asked.push(1); throw Object.assign(new Error("no table"), { code: "ER_NO_SUCH_TABLE" }); } };
  const service = createAppAnalyticsService({ schema, getPool: async () => pool });
  await withServer((app) => app.use("/a", createAppAnalyticsRouter({ store: service, enabled: () => true })), async ({ post }) => {
    assert.equal((await post("/a/installations/register", report())).status, 503, "the app asks again later");
    assert.deepEqual([asked.length, service.health().dropped, service.health().circuitOpen], [0, 0, false]);
    const { installationId, installationSecret } = report();
    assert.equal((await post("/a/installations/withdraw", { installationId, installationSecret, consentRevision: 1 })).status, 200);
    assert.equal(asked.length, 1);
  });
  await withEnv({ APP_ANALYTICS_ENABLED: "true" }, async () => { service.enqueueDownload({ downloadId: randomUUID(), releaseKey: "x" }); await new Promise((done) => setTimeout(done, 20)); });
  await service.purge();
  assert.equal(asked.length, 1, "nothing is written before the tables are there");
});

test("an admin reading the page cannot use up what the apps' reports are allowed", async () => {
  let fail = true;
  const pool = { query: async () => { throw new Error("slow database"); }, getConnection: async () => ({ beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {}, release: () => {}, query: async (sql) => (/^SELECT \* FROM android_app_installations/.test(sql) ? [[{ proof_hash: "x".repeat(64), consent_revision: 0, consent_granted: 0 }]] : [[]]) }) };
  const service = createAppAnalyticsService({ getPool: async () => { if (fail) throw new Error("slow database"); return pool; } });
  for (let i = 0; i < 8; i += 1) await assert.rejects(service.getInstallSummary({ days: 30 }));
  assert.deepEqual([service.health().dropped, service.health().circuitOpen], [0, false]);
  fail = false;
  await assert.rejects(service.registerInstallation({ report: report() }), (error) => error.status === 403, "it reached the database: the proof did not match");
});

test("real DB: from an empty database, the first report and the admin page work with nothing run by hand", { skip: !real }, async () => {
  const { createDisposableDatabase } = await import("./helpers/appAnalyticsDatabase.mjs");
  const { createAnalyticsPool } = await import("../services/appAnalyticsDatabase.js");
  const db = await createDisposableDatabase(), pool = createAnalyticsPool(db.config);
  const service = createAppAnalyticsService({ schema: createAppAnalyticsSchema({ getPool: async () => db.pool }), getPool: async () => pool });
  try {
    await withServer((app) => {
      app.use("/a", createAppAnalyticsRouter({ store: service, enabled: () => true }));
      app.use("/admin", createAppAnalyticsAdminRouter({ store: service, guard: pass, enabled: () => true, download: () => ({ state: "ready", version: "1.4.9" }) }));
    }, async ({ get, post }) => {
      const empty = await get("/admin/summary");
      assert.deepEqual([empty.status, empty.body.state, empty.body.totals.installations, empty.body.setup.storage], [200, "ready", 0, "ready"]);
      const first = report();
      assert.equal((await post("/a/installations/register", first)).status, 201);
      assert.equal((await post("/a/installations/register", first)).status, 200, "the same phone is not counted twice");
      const { body } = await get("/admin/summary?days=7");
      assert.deepEqual([body.totals.installations, body.period.active, body.versions], [1, 1, [{ version: "1.4.9", build: 9, installations: 1 }]]);
      assert.equal((await get("/admin?days=7")).body.total, 1);
    });
  } finally { await pool.end(); await db.close(); }
});

test("real DB: the server the browser tests use accepts an admin of today", { skip: !real }, async () => {
  const { startAppAnalyticsTestServer } = await import("./helpers/appAnalyticsServer.mjs");
  const before = { secret: process.env.JWT_SECRET, enabled: process.env.APP_ANALYTICS_ENABLED, apk: process.env.ANDROID_APK_PATH };
  const harness = await startAppAnalyticsTestServer({ port: 0 });
  try {
    const base = `http://127.0.0.1:${harness.server.address().port}`, session = await (await fetch(`${base}/__test/session`)).json();
    const summary = await fetch(`${base}/api/admin/portal/app-installs/summary`, { headers: { Authorization: `Bearer ${session.adminToken}` } });
    assert.equal(summary.status, 200);
    assert.equal((await summary.json()).state, "ready");
    assert.equal((await fetch(`${base}/api/admin/portal/app-installs/summary`, { headers: { Authorization: `Bearer ${session.customerToken}` } })).status, 403);
  } finally {
    await harness.close();
    for (const [key, value] of [["JWT_SECRET", before.secret], ["APP_ANALYTICS_ENABLED", before.enabled], ["ANDROID_APK_PATH", before.apk]]) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
});

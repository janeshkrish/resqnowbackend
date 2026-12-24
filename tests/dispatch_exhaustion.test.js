import test from "node:test";
import assert from "node:assert/strict";

// Fix #10 (QA-008): when dispatch runs out of retries the customer is told, admins
// are alerted, and the customer can try again or cancel, instead of the request
// staying on "searching" forever.

process.env.JWT_SECRET ||= "synthetic-dispatch-exhaustion-secret";
Object.assign(process.env, { DB_MIGRATION_MODE: "off" });

const {
  processNewDispatchJob,
  markDispatchExhausted,
  retryExhaustedDispatch,
  recoverRecentPendingDispatchJobs,
  processDispatchTimeoutJob,
  queueJobId,
} = await import("../services/dispatchQueueService.js");
const { notificationService } = await import("../services/notificationService.js");

const REQUEST = "55555555-5555-4555-8555-555555555555";
const OWNER = "66666666-6666-4666-8666-666666666666";
const STRANGER = "77777777-7777-4777-8777-777777777777";

// A tiny in-memory service_requests row that understands the statements under test.
function fakePool(row) {
  const calls = [];
  const notifications = [];
  const matches = (sql, args) => {
    if (String(args[0]) !== row.id) return false;
    if (/user_id = \?/.test(sql) && String(args[1]) !== row.user_id) return false;
    if (/status, ''\)\) = 'pending'/.test(sql) && String(row.status).toLowerCase() !== "pending") return false;
    if (/technician_id IS NULL/.test(sql) && row.technician_id != null) return false;
    if (/dispatch_exhausted_at IS NULL/.test(sql) && row.dispatch_exhausted_at != null) return false;
    if (/dispatch_exhausted_at IS NOT NULL/.test(sql) && row.dispatch_exhausted_at == null) return false;
    return true;
  };
  return {
    row, calls, notifications,
    async execute(sql, args = []) {
      calls.push(sql);
      if (sql.startsWith("UPDATE service_requests SET dispatch_exhausted_at = UTC_TIMESTAMP(3)")) {
        if (!matches(sql, args)) return [{ affectedRows: 0 }];
        row.dispatch_exhausted_at = new Date();
        if (/no_technician_at = COALESCE\(no_technician_at, UTC_TIMESTAMP\(3\)\)/.test(sql)) row.no_technician_at ??= row.dispatch_exhausted_at;
        return [{ affectedRows: 1 }];
      }
      if (sql.startsWith("UPDATE service_requests SET dispatch_exhausted_at = NULL")) {
        if (!matches(sql, args)) return [{ affectedRows: 0 }];
        row.dispatch_exhausted_at = null;
        row.booking_dispatch_pending = 1;
        return [{ affectedRows: 1 }];
      }
      if (sql.startsWith("INSERT INTO notifications")) {
        notifications.push(args);
        return [{ affectedRows: 1 }];
      }
      throw new Error(`unexpected execute: ${sql}`);
    },
    async query(sql, args = []) {
      calls.push(sql);
      if (/FROM service_requests/.test(sql) && /WHERE (sr\.)?id = \?/.test(sql)) {
        return [String(args[0]) === row.id ? [{ ...row }] : []];
      }
      if (/FROM service_requests sr/.test(sql)) return [[]];
      throw new Error(`unexpected query: ${sql}`);
    },
  };
}

function fakeSockets() {
  const user = [];
  const admin = [];
  return {
    user, admin, io: null,
    notifyUser: (userId, event, data) => user.push({ userId, event, data }),
    notifyAdmins: (event, data) => admin.push({ event, data }),
    notifyTechnician() {},
  };
}

const pendingRow = (extra = {}) => ({
  id: REQUEST, user_id: OWNER, status: "pending", technician_id: null, dispatch_exhausted_at: null,
  booking_dispatch_pending: 0, service_type: "car-towing", address: "Anna Salai, Chennai", ...extra,
});

test("running out of retries marks the request once, tells the customer and alerts admins", async () => {
  const pool = fakePool(pendingRow());
  const sockets = fakeSockets();
  const result = await processNewDispatchJob({ jobId: REQUEST, userId: OWNER, retryCount: 100_000 }, { pool, sockets });
  assert.equal(result.reason, "max_retries_reached");
  assert.equal(result.exhausted, true);
  assert.ok(pool.row.dispatch_exhausted_at instanceof Date);

  assert.equal(sockets.user.length, 1);
  assert.equal(sockets.user[0].userId, OWNER);
  assert.equal(sockets.user[0].event, "job:status_update");
  assert.equal(sockets.user[0].data.requestId, REQUEST);
  assert.equal(sockets.user[0].data.status, "pending", "status is unchanged so older apps keep working");
  assert.equal(sockets.user[0].data.dispatchOutcome, "no_technician");

  assert.equal(pool.notifications.length, 1, "an admin bell notification is stored");
  assert.match(pool.notifications[0][1], /no technician/i);
  assert.equal(sockets.admin.length, 1);
  assert.equal(sockets.admin[0].event, "admin:notification");
  assert.equal(sockets.admin[0].data.requestId, REQUEST);

  // A second exhausted job for the same request (e.g. a duplicate queue entry) is silent.
  const again = await processNewDispatchJob({ jobId: REQUEST, userId: OWNER, retryCount: 100_000 }, { pool, sockets });
  assert.equal(again.exhausted, false);
  assert.equal(sockets.user.length, 1);
  assert.equal(pool.notifications.length, 1);
});

test("a request that was assigned, cancelled or is no longer pending is never marked", async () => {
  for (const extra of [{ technician_id: "88888888-8888-4888-8888-888888888888", status: "assigned" }, { status: "cancelled" }]) {
    const pool = fakePool(pendingRow(extra));
    const sockets = fakeSockets();
    assert.deepEqual(await markDispatchExhausted(pool, REQUEST, { sockets }), { marked: false });
    assert.equal(pool.row.dispatch_exhausted_at, null);
    assert.equal(sockets.user.length + sockets.admin.length, 0);
  }
});

test("the customer can try again: the mark is cleared and dispatch restarts through the reliable handoff", async () => {
  const pool = fakePool(pendingRow({ dispatch_exhausted_at: new Date() }));
  const sockets = fakeSockets();
  const delivered = [];
  const result = await retryExhaustedDispatch({ pool, requestId: REQUEST, userId: OWNER, sockets, deliver: async (_p, id) => delivered.push(id) });
  assert.deepEqual(result, { ok: true });
  assert.equal(pool.row.dispatch_exhausted_at, null);
  assert.equal(pool.row.booking_dispatch_pending, 1, "the 15-second recovery sweep will finish it if the handoff fails");
  assert.deepEqual(delivered, [REQUEST]);
  assert.equal(sockets.user[0].data.dispatchOutcome, "searching");
});

test("the record that nobody came stays after the customer tries again, and keeps the first time", async () => {
  const pool = fakePool(pendingRow());
  const sockets = fakeSockets();
  await markDispatchExhausted(pool, REQUEST, { sockets });
  const first = pool.row.no_technician_at;
  assert.ok(first instanceof Date);
  await retryExhaustedDispatch({ pool, requestId: REQUEST, userId: OWNER, sockets, deliver: async () => {} });
  assert.equal(pool.row.dispatch_exhausted_at, null);
  assert.equal(pool.row.no_technician_at, first, "trying again does not clear it");
  await new Promise((resolve) => { setTimeout(resolve, 5); });
  assert.deepEqual(await markDispatchExhausted(pool, REQUEST, { sockets }), { marked: true });
  assert.equal(pool.row.no_technician_at, first, "a second time with nobody keeps the first time");
});

test("try again works even if the immediate handoff fails (the recovery sweep picks it up)", async () => {
  const pool = fakePool(pendingRow({ dispatch_exhausted_at: new Date() }));
  const result = await retryExhaustedDispatch({ pool, requestId: REQUEST, userId: OWNER, sockets: fakeSockets(),
    deliver: async () => { throw new Error("queue unavailable"); } });
  assert.deepEqual(result, { ok: true });
  assert.equal(pool.row.booking_dispatch_pending, 1);
});

test("only the owner can try again, and only while the request is waiting with no technician", async () => {
  const cases = [
    { row: pendingRow({ dispatch_exhausted_at: new Date() }), userId: STRANGER },
    { row: pendingRow(), userId: OWNER }, // still searching: nothing to retry
    { row: pendingRow({ dispatch_exhausted_at: new Date(), status: "cancelled" }), userId: OWNER },
    { row: pendingRow({ dispatch_exhausted_at: new Date(), status: "assigned", technician_id: "88888888-8888-4888-8888-888888888888" }), userId: OWNER },
  ];
  for (const { row, userId } of cases) {
    const pool = fakePool(row);
    const delivered = [];
    const result = await retryExhaustedDispatch({ pool, requestId: REQUEST, userId, sockets: fakeSockets(), deliver: async (_p, id) => delivered.push(id) });
    assert.equal(result.ok, false);
    assert.equal(result.statusCode, 409);
    assert.equal(delivered.length, 0);
  }
});

test("startup recovery leaves requests that already ran out of technicians alone", async () => {
  const pool = fakePool(pendingRow());
  await recoverRecentPendingDispatchJobs({ pool, enqueue: async () => ({ queued: true }) });
  const recoverySql = pool.calls.find((sql) => /FROM service_requests sr/.test(sql));
  assert.match(recoverySql, /dispatch_exhausted_at IS NULL/);
});

test("the customer's phone gets a clear 'no technician' notification; a restarted search sends none", async () => {
  const pool = { query: async () => [[{ service_type: "car-towing", technician_name: null }]] };
  const payload = await notificationService.buildPayload(OWNER, "user", "job:status_update",
    { requestId: REQUEST, status: "pending", dispatchOutcome: "no_technician" }, pool);
  assert.ok(payload, "a push is built");
  const text = JSON.stringify(payload);
  assert.match(text, /No technician free right now/);
  assert.match(text, /try again or cancel/i);
  assert.match(text, new RegExp(`/service-tracking/${REQUEST}`));

  const searching = await notificationService.buildPayload(OWNER, "user", "job:status_update",
    { requestId: REQUEST, status: "pending", dispatchOutcome: "searching" }, pool);
  assert.equal(searching, null);

  const gaveUp = await notificationService.buildPayload(OWNER, "user", "job:status_update",
    { requestId: REQUEST, status: "pending", dispatchOutcome: "searching", reason: "technician_cancelled" }, pool);
  assert.match(JSON.stringify(gaveUp), /We are finding you another technician/, "the technician gave the job up (T-11)");
});

test("the try-again route is registered for signed-in customers", async () => {
  const { default: router } = await import("../routes/service_requests.js");
  const layer = router.stack.find((l) => l.route?.path === "/:id/retry-dispatch" && l.route.methods.post);
  assert.ok(layer, "POST /:id/retry-dispatch exists");
  assert.ok(layer.route.stack.some((s) => s.handle?.name === "verifyUser"), "requires a signed-in customer");
});

// Fix #38. tests/dispatch_queue_live.test.js runs the whole search through a real queue (CI).
test("every dispatch queue job ID is one BullMQ accepts", async () => {
  const { Job } = await import("bullmq");
  const accepts = (jobId) => Job.prototype.validateOptions.call({ opts: { jobId } }, {});
  assert.throws(() => accepts(`new-job:${REQUEST}:${Date.now()}:abc123`), /Custom Id cannot contain :/, "the old IDs were refused");
  for (const parts of [["booking", REQUEST], ["booking", REQUEST, Date.now()], ["new-job", REQUEST, Date.now(), "abc123"],
    ["dispatch-timeout", REQUEST, STRANGER, Date.now()]]) accepts(queueJobId(...parts));
  const { readFileSync } = await import("node:fs");
  const ids = readFileSync(new URL("../services/dispatchQueueService.js", import.meta.url), "utf8").match(/jobId: [^\n]*`[^\n]*/g);
  assert.equal(ids, null, "build queue job IDs with queueJobId, not by hand");
});

test("a technician has 25 seconds to accept an offer unless the server is told otherwise", async () => {
  const { readFileSync } = await import("node:fs");
  const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
  assert.match(read("../services/dispatchQueueService.js"), /process\.env\.DISPATCH_OFFER_TIMEOUT_MS \|\| 25000\)/);
  assert.match(read("../README.md"), /`DISPATCH_OFFER_TIMEOUT_MS` \| `25000`/);
});

const timeoutCase = async (outcome) => {
  const connection = { async query(sql) {
    if (/FROM service_requests/.test(sql)) return [[pendingRow(outcome.row)]];
    if (/UPDATE dispatch_offers/.test(sql)) return [{ affectedRows: outcome.expired ? 1 : 0 }];
    throw new Error(`unexpected query: ${sql}`);
  }, async beginTransaction() {}, async commit() {}, async rollback() {}, release() {} };
  const next = [];
  const revoked = [];
  const result = await processDispatchTimeoutJob({ jobId: REQUEST, technicianId: STRANGER, retryCount: 1 }, {
    pool: { getConnection: async () => connection }, requeue: async (payload) => next.push(payload),
    sockets: { ...fakeSockets(), notifyTechnician: (id, event) => revoked.push(event) } });
  return { result, next, revoked };
};

test("when an offer runs out or is declined, the search goes on to the next technician", async () => {
  const ranOut = await timeoutCase({ expired: true });
  assert.deepEqual(ranOut.next.map((payload) => payload.attemptedTechnicianIds), [[STRANGER]]);
  assert.deepEqual(ranOut.revoked, ["job:revoked"]);
  const declined = await timeoutCase({ expired: false });
  assert.equal(declined.next.length, 1, "a declined offer must not end the search");
  assert.deepEqual(declined.revoked, [], "only an offer that ran out is taken back");
  const accepted = await timeoutCase({ expired: false, row: { status: "accepted", technician_id: STRANGER } });
  assert.deepEqual([accepted.next.length, accepted.result.reason], [0, "request_resolved"]);
});

test("a job that runs again after sending its offer still schedules the offer's timeout", async () => {
  const pool = { async query(sql) {
    if (/UPDATE dispatch_offers/.test(sql)) return [{ affectedRows: 0 }];
    if (/FROM dispatch_offers/.test(sql)) return [[{ technician_id: STRANGER }]];
    return [[pendingRow()]];
  } };
  const run = async (rerun) => {
    const timeouts = [];
    await processNewDispatchJob({ jobId: REQUEST, userId: OWNER }, { pool, rerun, scheduleTimeout: async (payload) => timeouts.push(payload.technicianIds) });
    return timeouts;
  };
  assert.deepEqual(await run(true), [[STRANGER]]);
  assert.deepEqual(await run(false), []);
});

// Real MySQL (CI only): the SQL that decides who a restarted search may ask again.
test("real DB: Try again asks technicians whose offer ran out, not those who declined or were just asked",
  { skip: process.env.APP_ANALYTICS_TEST_DB !== "1" }, async () => {
    const [{ createDisposableDatabase }, { TABLES }, { withUuidPersistence }] = await Promise.all([
      import("./helpers/appAnalyticsDatabase.mjs"), import("../models/schema/index.js"), import("../models/persistence.js")]);
    const db = await createDisposableDatabase();
    try {
      const [RAN_OUT, DECLINED, NOW_ASKED] = ["1", "2", "3"].map((n) => `${n.repeat(8)}-${n.repeat(4)}-4${n.repeat(3)}-8${n.repeat(3)}-${n.repeat(12)}`);
      await db.pool.query(TABLES.service_requests);
      // Columns the server adds to this table at start-up (models/bootstrap.js).
      for (const column of ["vehicle_brand", "vehicle_subtype", "tow_truck_type", "request_details_json", "contact_name",
        "scheduled_time", "payment_method", "service_charge"]) await db.pool.query(`ALTER TABLE service_requests ADD COLUMN ${column} VARCHAR(100) NULL`);
      await db.pool.query(TABLES.dispatch_offers);
      const pool = withUuidPersistence(db.pool); // same wrapper as production getPool()
      await db.pool.query("INSERT INTO users (id) VALUES (?)", [OWNER]);
      for (const id of [RAN_OUT, DECLINED, NOW_ASKED]) await db.pool.query("INSERT INTO technicians (id) VALUES (?)", [id]);
      await db.pool.query("INSERT INTO service_requests (id, user_id, service_type, status, dispatch_exhausted_at) VALUES (?, ?, 'car-towing', 'pending', UTC_TIMESTAMP(3))", [REQUEST, OWNER]);
      const offer = (technician, status, sentAt) => pool.query(
        `INSERT INTO dispatch_offers (service_request_id, technician_id, status, sent_at, expires_at, pricing_snapshot) VALUES (?, ?, ?, ${sentAt}, ${sentAt}, '{}')`,
        [REQUEST, technician, status]);
      await offer(RAN_OUT, "expired", "NOW() - INTERVAL 2 MINUTE");
      await offer(DECLINED, "rejected", "NOW() - INTERVAL 2 MINUTE");

      const search = async () => {
        let next = null;
        // No price, so dispatch moves on without an offer and reports whom it would have asked.
        await processNewDispatchJob({ jobId: REQUEST, userId: OWNER }, { pool, sockets: fakeSockets(),
          findTechnicians: async () => [DECLINED, NOW_ASKED, RAN_OUT].map((id) => ({ id })),
          estimateEarning: async () => null, requeue: async (payload) => { next = payload; } });
        return next.attemptedTechnicianIds;
      };
      // Same search: whoever was asked is not asked again.
      assert.deepEqual((await search()).sort(), [RAN_OUT, DECLINED, NOW_ASKED].sort());
      // Restarted: the one who missed the offer counts as not asked yet.
      assert.deepEqual(await retryExhaustedDispatch({ pool, requestId: REQUEST, userId: OWNER, sockets: fakeSockets(), deliver: async () => {} }), { ok: true });
      await offer(NOW_ASKED, "expired", "NOW() + INTERVAL 1 SECOND");
      const [[row]] = await db.pool.query("SELECT booking_dispatch_pending, dispatch_restarted_at FROM service_requests WHERE id = ?", [REQUEST]);
      assert.equal(Number(row.booking_dispatch_pending), 1);
      assert.ok(row.dispatch_restarted_at);
      const asked = new Set(await search());
      assert.ok(asked.has(RAN_OUT), "the technician who missed the offer was the next one tried");
      const [offers] = await db.pool.query("SELECT technician_id FROM dispatch_offers WHERE status = 'pending'");
      assert.deepEqual(offers, []);
    } finally { await db.close(); }
  });

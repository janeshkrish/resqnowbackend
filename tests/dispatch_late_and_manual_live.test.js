import test from "node:test";
import assert from "node:assert/strict";

// #45 on a real BullMQ queue and Redis: joining a running round edits its waiting timeout job
// (updateData, changeDelay). The other #45 tests use a stand-in queue.
// Opt in with DISPATCH_TEST_REDIS_URL, a disposable Redis. CI always sets it.

const redisUrl = String(process.env.DISPATCH_TEST_REDIS_URL || "").trim();
const REQUEST = 101;
const [A, LATE] = [7, 9];

function booking() {
  const row = { id: REQUEST, user_id: 1, status: "pending", technician_id: null, dispatch_exhausted_at: null, service_type: "bike-flat-tire",
    vehicle_type: "bike", address: "Anna Salai", location_lat: 13.06, location_lng: 80.26, amount: 0 };
  const offers = [{ id: 1, technician_id: A, status: "pending", pricing_snapshot: "{}", expires_at: new Date(Date.now() + 20_000) }];
  const run = async (sql, args = []) => {
    if (/UPDATE service_requests/.test(sql)) return [{ affectedRows: 0 }];
    if (/FROM service_requests/.test(sql)) return [[{ ...row }]];
    if (/INSERT INTO dispatch_offers/.test(sql)) {
      offers.push({ id: offers.length + 1, technician_id: args[1], status: "pending", expires_at: args[2], pricing_snapshot: args[3] });
      return [{ insertId: offers.length }];
    }
    if (/UPDATE dispatch_offers/.test(sql)) return [{ affectedRows: 0 }];
    if (/FROM dispatch_offers/.test(sql)) return [/status IN/.test(sql) ? [] : offers.filter((offer) => offer.status === "pending")];
    throw new Error(`Unexpected SQL: ${sql}`);
  };
  const connection = { query: run, execute: run, beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {}, release() {} };
  return { offers, pool: { query: run, execute: run, getConnection: async () => connection } };
}

test("a real queue: a late technician and an admin's offer join the running round's timeout",
  { skip: !redisUrl && "needs DISPATCH_TEST_REDIS_URL", timeout: 60_000 }, async () => {
    const [{ Queue }, { default: IORedis }, dispatch] = await Promise.all([
      import("bullmq"), import("ioredis"), import("../services/dispatchQueueService.js")]);
    const connection = new IORedis(redisUrl, { maxRetriesPerRequest: null });
    const queue = new Queue(`late-join-${Date.now()}`, { connection });
    try {
      await queue.add("dispatch-timeout", { jobId: REQUEST, technicianIds: [String(A)], retryCount: 2, attemptedTechnicianIds: [String(A)] },
        { delay: 21_000, jobId: "round-1" });
      const sockets = { notifyUser() {}, notifyAdmins() {}, notifyTechnician() {}, io: { to: () => ({ emit() {} }) } };
      const db = booking();
      const joined = await dispatch.joinRunningRounds({ technicianId: LATE, pool: db.pool, queue, sockets,
        findTechnicians: async () => [{ id: LATE }], estimateEarning: async () => ({ amount: 170, source: "technician_pricing" }) });
      assert.deepEqual(joined.map((item) => item.technicianId), [String(LATE)]);
      let [round] = await queue.getDelayed();
      assert.deepEqual(round.data.technicianIds, [String(A), String(LATE)], "stored in Redis");

      // An admin offer running past the round makes the round wait for it.
      db.offers.push({ id: 99, technician_id: 11, status: "pending", pricing_snapshot: "{}", expires_at: new Date(Date.now() + 40_000) });
      const result = await dispatch.followUpManualOffers(db.pool, REQUEST, { queue, sockets });
      assert.equal(result.joinedRound, true);
      const delayed = await queue.getDelayed();
      assert.equal(delayed.length, 1, "still one timeout");
      [round] = delayed;
      assert.ok(round.data.technicianIds.includes("11"));
      assert.ok(round.data.firesAt >= Date.now() + 39_000, "its recorded end moved");
      const score = Number(await connection.zscore(`bull:${queue.name}:delayed`, round.id));
      assert.ok(Number.isFinite(score), "still waiting in the delayed set");
    } finally {
      await queue.obliterate({ force: true }).catch(() => {});
      await queue.close();
      await connection.quit();
    }
  });

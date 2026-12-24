import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

// Fix #38 (and #42, all at once): dispatch run through the real BullMQ queue and a real Redis. The other dispatch tests
// replace the queue, so they all passed while BullMQ refused every follow-up job: only the first
// technician was ever asked, and "No technician free right now" and "Try again" did nothing.
//
// Opt in with DISPATCH_TEST_REDIS_URL, a disposable Redis: this test empties it. CI always sets it.

const redisUrl = String(process.env.DISPATCH_TEST_REDIS_URL || "").trim();
const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const C = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

// One booking and its offers, for the statements dispatch runs. Like the dispatch_offers table, it
// keeps whole seconds: expires_at is rounded, NOW() is cut off.
function bookingDatabase() {
  const seconds = () => Math.floor(Date.now() / 1000);
  const row = { id: randomUUID(), user_id: randomUUID(), status: "pending", technician_id: null,
    booking_dispatch_pending: 1, dispatch_exhausted_at: null, dispatch_restarted_at: null,
    service_type: "car-towing", vehicle_type: "car", address: "Anna Salai, Chennai", location_lat: 13.06, location_lng: 80.26 };
  const offers = [];
  const run = async (sql, args = []) => {
    if (/UPDATE service_requests SET dispatch_exhausted_at = UTC_TIMESTAMP/.test(sql)) {
      if (row.status !== "pending" || row.dispatch_exhausted_at) return [{ affectedRows: 0 }];
      row.dispatch_exhausted_at = new Date();
      return [{ affectedRows: 1 }];
    }
    if (/UPDATE service_requests SET dispatch_exhausted_at = NULL/.test(sql)) {
      if (!row.dispatch_exhausted_at) return [{ affectedRows: 0 }];
      Object.assign(row, { dispatch_exhausted_at: null, booking_dispatch_pending: 1 });
      if (/dispatch_restarted_at = NOW\(\)/.test(sql)) row.dispatch_restarted_at = new Date(seconds() * 1000);
      return [{ affectedRows: 1 }];
    }
    if (/SET booking_dispatch_pending = 0/.test(sql)) { row.booking_dispatch_pending = 0; return [{ affectedRows: 1 }]; }
    if (/INSERT INTO dispatch_offers/.test(sql)) {
      const offer = { id: randomUUID(), technician_id: args[1], status: "pending", sent_at: seconds(),
        expires_at: Math.round(new Date(args[2]).getTime() / 1000), pricing_snapshot: args[3] };
      offers.push(offer);
      return [{ insertId: offer.id }];
    }
    if (/UPDATE dispatch_offers/.test(sql)) {
      const open = offers.filter((offer) => offer.status === "pending"
        && (!/WHERE id = \?/.test(sql) || offer.id === args[0])
        && (!/technician_id = \?/.test(sql) || offer.technician_id === args[1])
        && (!/expires_at <= NOW\(\)/.test(sql) || offer.expires_at <= seconds())
        && (!/sent_at <= \?/.test(sql) || offer.sent_at * 1000 <= new Date(args[1]).getTime()));
      for (const offer of open) offer.status = "expired";
      return [{ affectedRows: open.length }];
    }
    if (/^SELECT id FROM dispatch_offers/.test(sql)) return [offers.filter((offer) => offer.status === "pending" && offer.technician_id === args[1])];
    if (/AS answered/.test(sql)) {
      const thisSearch = offers.filter((offer) => offer.status !== "expired" || !row.dispatch_restarted_at || offer.sent_at * 1000 >= row.dispatch_restarted_at.getTime());
      return [[...new Set(thisSearch.map((offer) => offer.technician_id))].map((id) => {
        const mine = thisSearch.filter((offer) => offer.technician_id === id);
        return { technician_id: id, asked: mine.length, answered: mine.filter((offer) => offer.status !== "expired").length };
      })];
    }
    if (/FROM dispatch_offers/.test(sql)) {
      if (!/status IN/.test(sql)) return [offers.filter((offer) => offer.status === "pending" && offer.expires_at > seconds())];
      return [offers.filter((offer) => offer.status === "accepted" || offer.status === "rejected"
        || (offer.status === "expired" && (!row.dispatch_restarted_at || offer.sent_at * 1000 >= row.dispatch_restarted_at.getTime())))];
    }
    if (/FROM service_requests/.test(sql)) return [[{ ...row }]];
    if (/INSERT INTO notifications/.test(sql)) return [{ affectedRows: 1 }];
    throw new Error(`Unexpected SQL: ${sql}`);
  };
  const connection = { query: run, execute: run, beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {}, release() {} };
  return { row, offers, pool: { query: run, execute: run, getConnection: async () => connection } };
}

async function until(check, what, timeoutMs = 20_000) {
  const end = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > end) assert.fail(`timed out waiting until ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("the real queue asks every free technician at once, says when nobody is free, and Try again searches again",
  { skip: !redisUrl && "needs DISPATCH_TEST_REDIS_URL", timeout: 120_000 }, async (t) => {
    Object.assign(process.env, { REDIS_URL: redisUrl, DB_MIGRATION_MODE: "off", DISPATCH_OFFER_TIMEOUT_MS: "3000",
      DISPATCH_RETRY_DELAY_MS: "500", DISPATCH_MAX_RETRIES: "6" });
    const { default: IORedis } = await import("ioredis");
    const cleaner = new IORedis(redisUrl);
    await cleaner.flushdb();
    const dispatch = await import("../services/dispatchQueueService.js");

    const db = bookingDatabase();
    let free = [A, B];
    let searches = 0;
    const revoked = [];
    const sockets = { io: null, notifyUser() {}, notifyAdmins() {},
      notifyTechnician: (id, event) => { if (event === "job:revoked") revoked.push(id); } };
    assert.equal(await dispatch.startDispatchQueueWorker({ pool: db.pool, sockets,
      findTechnicians: async () => { searches += 1; return free.map((id) => ({ id, distanceText: "2 km", etaText: "5 mins" })); },
      estimateEarning: async () => ({ amount: 1200, source: "technician_pricing" }) }), true);
    const book = () => dispatch.deliverBookingDispatch(db.pool, db.row.id);
    const tryAgain = () => dispatch.retryExhaustedDispatch({ pool: db.pool, requestId: db.row.id, userId: db.row.user_id, sockets });
    const asked = () => db.offers.map((offer) => ({ [A]: "A", [B]: "B", [C]: "C" })[offer.technician_id]).join("");
    const offerOf = (id) => db.offers.findLast((offer) => offer.technician_id === id);
    const told = () => Boolean(db.row.dispatch_exhausted_at);

    try {
      await t.test("both technicians get the offer at the same time, and once more when nobody answers; then the customer is told", async () => {
        await book();
        await until(() => asked() === "AB", "both are asked", 1500);
        assert.ok(db.offers[1].sent_at - db.offers[0].sent_at <= 1, "the second offer doesn't wait for the first");
        await until(told, "the customer is told nobody is free");
        // Asking again uses up the tries it takes (T-40), so here there is time for one more round.
        assert.equal(asked(), "ABAB");
        assert.deepEqual(db.offers.map((offer) => offer.status), ["expired", "expired", "expired", "expired"]);
        assert.deepEqual(revoked, [A, B, A, B]);
      });

      await t.test("Try again asks them again; once both reject the search goes on at once, and an accepted job stops it", async () => {
        assert.deepEqual(await tryAgain(), { ok: true });
        await until(() => asked() === "ABABAB", "both are asked again");
        free = [A, B, C];
        offerOf(A).status = "rejected";
        assert.equal(await dispatch.askNextTechnicianNow(db.row.id, A, { pool: db.pool }), false, "B is still deciding");
        offerOf(B).status = "rejected";
        await until(async () => dispatch.askNextTechnicianNow(db.row.id, B, { pool: db.pool }), "the round's timeout is moved up");
        await until(() => asked() === "ABABABC", "C, now free, is asked without waiting out the 3 seconds", 2500);
        offerOf(C).status = "accepted";
        Object.assign(db.row, { status: "accepted", technician_id: C });
        await pause(6000);
        assert.equal(asked(), "ABABABC", "an accepted job is not offered again");
        assert.equal(told(), false);
      });

      await t.test("nobody free at all: the search is repeated before the customer is told, also after Try again", async () => {
        free = [];
        Object.assign(db.row, { id: randomUUID(), status: "pending", technician_id: null, booking_dispatch_pending: 1,
          dispatch_exhausted_at: null, dispatch_restarted_at: null });
        db.offers.length = 0;
        searches = 0;
        await book();
        await until(told, "the customer is told nobody is free");
        // Tries 0 1 2 3 4 6: from the fifth on, a longer wait counts as two.
        assert.equal(searches, 6, "the search is repeated until DISPATCH_MAX_RETRIES tries are used up");
        await pause(1100); // the restart time keeps whole seconds
        await tryAgain();
        await until(told, "the customer is told again");
        assert.equal(searches, 12);
      });

      await t.test("start-up recovery leaves a request alone while the queue still works on it", async () => {
        const waiting = { id: randomUUID(), user_id: db.row.user_id };
        Object.assign(db.row, { id: waiting.id, dispatch_exhausted_at: null });
        const enqueued = [];
        const recover = () => dispatch.recoverRecentPendingDispatchJobs({
          pool: { query: async () => [[waiting]] },
          enqueue: async (payload) => { enqueued.push(payload.jobId); return dispatch.enqueueDispatchJob(payload, { delayMs: 60_000 }); },
        });
        assert.equal((await recover()).queued, 1);
        assert.equal((await recover()).queued, 0);
        assert.deepEqual(enqueued, [waiting.id]);
      });

      assert.equal(dispatch.dispatchReadiness().failedJobs, 0, "no queue job failed on the way");
    } finally {
      await dispatch.stopDispatchQueueWorker();
      await cleaner.flushdb();
      cleaner.disconnect();
    }
  });

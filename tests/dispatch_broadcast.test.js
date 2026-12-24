import assert from "node:assert/strict";
import test from "node:test";
import { askNextTechnicianNow, processDispatchTimeoutJob, processNewDispatchJob } from "../services/dispatchQueueService.js";

// Fix #42: a new booking reaches every eligible technician at the same time. Before, dispatch
// offered it to the nearest one and asked the next only after 25 seconds or a Reject.

const REQUEST = 101;
const [A, B, C] = [7, 8, 9];

// One pending booking and its offers, for the statements a round of offers runs.
function booking() {
  const row = { id: REQUEST, user_id: 1, status: "pending", technician_id: null, service_type: "bike-flat-tire",
    vehicle_type: "bike", address: "Anna Salai", location_lat: 13.06, location_lng: 80.26, amount: 0 };
  const offers = [];
  const run = async (sql, args = []) => {
    if (/FROM service_requests/.test(sql)) return [[{ ...row }]];
    if (/INSERT INTO dispatch_offers/.test(sql)) {
      const offer = { id: offers.length + 1, technician_id: args[1], status: "pending", expires_at: args[2], pricing_snapshot: args[3] };
      offers.push(offer);
      return [{ insertId: offer.id }];
    }
    if (/UPDATE dispatch_offers/.test(sql)) return [{ affectedRows: 0 }];
    if (/AS answered/.test(sql)) {
      return [[...new Set(offers.map((offer) => offer.technician_id))].map((id) => {
        const mine = offers.filter((offer) => offer.technician_id === id);
        return { technician_id: id, asked: mine.length, answered: mine.filter((offer) => offer.status !== "expired").length };
      })];
    }
    if (/FROM dispatch_offers/.test(sql)) {
      if (/status IN/.test(sql)) return [offers.filter((offer) => offer.status !== "pending")];
      return [offers.filter((offer) => offer.status === "pending")];
    }
    if (/INSERT INTO notifications/.test(sql)) return [{ affectedRows: 1 }];
    throw new Error(`Unexpected SQL: ${sql}`);
  };
  const connection = { query: run, execute: run, beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {}, release() {} };
  return { row, offers, pool: { query: run, execute: run, getConnection: async () => connection } };
}

function sockets() {
  const alerts = [];
  const pushed = [];
  return { alerts, pushed, notifyUser() {}, notifyAdmins() {},
    io: { to: (room) => ({ emit: (event, data) => { if (event === "JOB_ALERT") alerts.push([room, data]); } }) },
    notifyTechnician: (id, event) => pushed.push([String(id), event]) };
}

const prices = { [A]: 170, [B]: 190, [C]: 210 };
const earning = async ({ technicianId }) => (prices[technicianId] ? { amount: prices[technicianId], source: "technician_pricing" } : null);
const nearby = (...ids) => async () => ids.map((id) => ({ id, distanceText: "1 km", etaText: "3 mins" }));

test("a new booking is offered to every eligible technician at once, each at their own price", async () => {
  const db = booking();
  const live = sockets();
  const timeouts = [];
  const requeued = [];
  const result = await processNewDispatchJob({ jobId: REQUEST }, { pool: db.pool, sockets: live, estimateEarning: earning,
    findTechnicians: nearby(A, B, C), scheduleTimeout: async (payload) => timeouts.push(payload), requeue: async (payload) => requeued.push(payload) });

  assert.deepEqual(result.technicianIds, [A, B, C]);
  assert.deepEqual(live.alerts.map(([room]) => room), ["technician_7", "technician_8", "technician_9"]);
  assert.deepEqual(live.alerts.map(([, alert]) => alert.amount), [170, 190, 210]);
  assert.deepEqual(live.pushed, [["7", "job_offer"], ["8", "job_offer"], ["9", "job_offer"]], "phones in the background are woken too");
  assert.deepEqual(db.offers.map((offer) => [offer.technician_id, offer.status]), [[A, "pending"], [B, "pending"], [C, "pending"]]);
  assert.equal(timeouts.length, 1, "one timer for the whole round");
  assert.deepEqual(timeouts[0].technicianIds, ["7", "8", "9"]);
  assert.deepEqual(requeued, [], "nobody waits for a second round");
});

test("a technician with no price is left out and the others still get the offer", async () => {
  const db = booking();
  const live = sockets();
  const timeouts = [];
  const unpriced = 99;
  await processNewDispatchJob({ jobId: REQUEST }, { pool: db.pool, sockets: live, estimateEarning: earning,
    findTechnicians: nearby(A, unpriced, B), scheduleTimeout: async (payload) => timeouts.push(payload), requeue: async () => {} });
  assert.deepEqual(live.alerts.map(([room]) => room), ["technician_7", "technician_8"]);
  assert.deepEqual(timeouts[0].technicianIds, ["7", "8"]);
  assert.ok(timeouts[0].attemptedTechnicianIds.includes(String(unpriced)), "not tried again in this search");
});

test("once the job is taken while offers go out, no more are sent", async () => {
  const db = booking();
  const live = sockets();
  const timeouts = [];
  // The first technician accepts the moment their alert arrives.
  const emit = live.io.to;
  live.io.to = (room) => ({ emit: (event, data) => {
    emit(room).emit(event, data);
    if (event === "JOB_ALERT") Object.assign(db.row, { status: "accepted", technician_id: A });
  } });
  await processNewDispatchJob({ jobId: REQUEST }, { pool: db.pool, sockets: live, estimateEarning: earning,
    findTechnicians: nearby(A, B, C), scheduleTimeout: async (payload) => timeouts.push(payload), requeue: async () => {} });
  assert.deepEqual(live.alerts.map(([room]) => room), ["technician_7"]);
  assert.deepEqual(timeouts[0].technicianIds, ["7"], "the offer already out still gets its timer");
});

test("when nobody in the round answers, all their offers close together and the search goes on", async () => {
  const declined = String(B);
  const expired = [];
  const connection = { async query(sql, args) {
    if (/FROM service_requests/.test(sql)) return [[{ id: REQUEST, status: "pending", technician_id: null }]];
    if (/UPDATE dispatch_offers/.test(sql)) {
      if (String(args[1]) === declined) return [{ affectedRows: 0 }];
      expired.push(String(args[1]));
      return [{ affectedRows: 1 }];
    }
    throw new Error(`Unexpected SQL: ${sql}`);
  }, async beginTransaction() {}, async commit() {}, async rollback() {}, release() {} };
  const live = sockets();
  const next = [];
  await processDispatchTimeoutJob({ jobId: REQUEST, technicianIds: ["7", "8", "9"], retryCount: 1 }, {
    pool: { getConnection: async () => connection }, sockets: live, requeue: async (payload) => next.push(payload) });
  assert.deepEqual(expired, ["7", "9"]);
  assert.deepEqual(live.pushed, [["7", "job:revoked"], ["9", "job:revoked"]], "only offers that ran out are taken back");
  assert.equal(next.length, 1);
  assert.deepEqual(next[0].attemptedTechnicianIds, ["7", "8", "9"]);
});

test("one Reject doesn't end the round while someone else is still deciding", async () => {
  const db = booking();
  db.offers.push({ id: 1, technician_id: A, status: "rejected" }, { id: 2, technician_id: B, status: "pending" });
  assert.equal(await askNextTechnicianNow(REQUEST, A, { pool: db.pool }), false);
});

// T-40: after the first 25 seconds nobody was asked any more, and the customer waited another minute in silence.
async function search(db, { retryCount = 1, attempted = [], near }) {
  const live = sockets();
  const timeouts = [];
  const requeued = [];
  await processNewDispatchJob({ jobId: REQUEST, retryCount, attemptedTechnicianIds: attempted }, { pool: db.pool, sockets: live, estimateEarning: earning,
    findTechnicians: nearby(...near), scheduleTimeout: async (payload) => timeouts.push(payload), requeue: async (payload) => requeued.push(payload) });
  return { alerts: live.alerts.map(([room]) => room), timeouts, requeued };
}

test("technicians who let the offer run out are asked again; one who declined is not", async () => {
  const db = booking();
  db.offers.push({ id: 1, technician_id: A, status: "expired" }, { id: 2, technician_id: B, status: "rejected" }, { id: 3, technician_id: C, status: "expired" });
  const again = await search(db, { attempted: ["7", "8", "9"], near: [A, B, C] });
  assert.deepEqual(again.alerts, ["technician_7", "technician_9"]);
  assert.deepEqual(again.timeouts[0].technicianIds, ["7", "9"]);
  assert.ok(again.timeouts[0].retryCount > 10, "asking again uses up the tries it takes, so the customer does not wait longer than before");
  assert.deepEqual(again.requeued, []);
});

test("someone new nearby is asked before anyone is asked again", async () => {
  const db = booking();
  db.offers.push({ id: 1, technician_id: A, status: "expired" });
  const next = await search(db, { attempted: ["7"], near: [A, B] });
  assert.deepEqual(next.alerts, ["technician_8"]);
  assert.equal(next.timeouts[0].retryCount, 2);
});

test("a technician is asked three times at most, then the search only looks for others", async () => {
  const db = booking();
  for (const id of [1, 2, 3]) db.offers.push({ id, technician_id: A, status: "expired" });
  const last = await search(db, { attempted: ["7"], near: [A] });
  assert.deepEqual(last.alerts, []);
  assert.equal(last.requeued.length, 1);
});

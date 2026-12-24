import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { followUpManualOffers, joinRunningRounds, processDispatchTimeoutJob } from "../services/dispatchQueueService.js";

// Checklist #45.
// 1. Offers an admin sent by hand had no timeout: after 20 seconds nothing followed, and the search
//    already running stopped while they were open.
// 2. A technician who became free during a round waited for it to end (up to 25 seconds).

const REQUEST = 101;
const [A, B, LATE, ASKED] = [7, 8, 9, 10];
const NOW = Date.UTC(2026, 11, 16, 6, 0, 0);

function booking({ exhausted = false, offers = [] } = {}) {
  const row = { id: REQUEST, user_id: 1, status: "pending", technician_id: null, service_type: "bike-flat-tire", vehicle_type: "bike",
    address: "Anna Salai", location_lat: 13.06, location_lng: 80.26, amount: 0, dispatch_exhausted_at: exhausted ? new Date(NOW) : null };
  const list = offers.map((offer, index) => ({ id: index + 1, pricing_snapshot: "{}", ...offer }));
  const run = async (sql, args = []) => {
    if (/UPDATE service_requests SET dispatch_exhausted_at = NULL/.test(sql)) {
      const was = row.dispatch_exhausted_at != null;
      row.dispatch_exhausted_at = null;
      return [{ affectedRows: was ? 1 : 0 }];
    }
    if (/FROM service_requests/.test(sql)) return [[{ ...row }]];
    if (/INSERT INTO dispatch_offers/.test(sql)) {
      const offer = { id: list.length + 1, technician_id: args[1], status: "pending", expires_at: args[2], pricing_snapshot: args[3] };
      list.push(offer);
      return [{ insertId: offer.id }];
    }
    if (/UPDATE dispatch_offers SET status = 'expired', expires_at = NOW\(\) WHERE status = 'pending' AND id IN/.test(sql)) {
      for (const offer of list) if (args.includes(offer.id)) offer.status = "expired";
      return [{ affectedRows: 1 }];
    }
    if (/UPDATE dispatch_offers/.test(sql)) return [{ affectedRows: 0 }];
    if (/FROM dispatch_offers/.test(sql)) {
      if (/status IN/.test(sql)) return [list.filter((offer) => offer.status !== "pending")];
      return [list.filter((offer) => offer.status === "pending")];
    }
    throw new Error(`Unexpected SQL: ${sql}`);
  };
  const connection = { query: run, execute: run, beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {}, release() {} };
  return { row, offers: list, pool: { query: run, execute: run, getConnection: async () => connection } };
}

// A BullMQ queue holding delayed jobs.
function queue(delayed = []) {
  const added = [];
  const job = (name, data, timestamp, delay, state = "delayed") => {
    const entry = { name, data, timestamp, delay, state, changedDelay: null,
      async updateData(next) { entry.data = JSON.parse(JSON.stringify(next)); },
      async changeDelay(ms) { entry.changedDelay = ms; },
      async getState() { return entry.state; } };
    return entry;
  };
  const jobs = delayed.map(({ data, timestamp, delay, state }) => job("dispatch-timeout", data, timestamp, delay, state));
  return { jobs, added, job,
    async getDelayed() { return jobs; },
    async add(name, data, options) { added.push({ name, data, options }); return { id: options.jobId }; } };
}

function sockets() {
  const alerts = [], customer = [];
  return { alerts, customer, notifyAdmins() {}, notifyTechnician() {},
    notifyUser: (id, event, data) => customer.push(data),
    io: { to: (room) => ({ emit: (event, data) => { if (event === "JOB_ALERT") alerts.push([room, data]); } }) } };
}

const earning = async () => ({ amount: 170, source: "technician_pricing" });
const now = () => NOW;

test("an admin's offers get a timeout, so the search goes on after them; 'no technician' turns back to searching", async () => {
  const db = booking({ exhausted: true, offers: [{ technician_id: A, status: "pending", expires_at: new Date(NOW + 20_000) }] });
  const q = queue();
  const live = sockets();
  const result = await followUpManualOffers(db.pool, REQUEST, { queue: q, sockets: live, now });
  assert.equal(result.followedUp, true);
  assert.equal(q.added.length, 1);
  const [{ name, data, options }] = q.added;
  assert.equal(name, "dispatch-timeout");
  assert.deepEqual(data.technicianIds, [String(A)]);
  assert.ok(options.delay >= 20_000, "it fires after the offers end");
  assert.equal(db.row.dispatch_exhausted_at, null);
  assert.equal(live.customer.at(-1).dispatchOutcome, "searching");

  // When it fires, the search goes on.
  const requeued = [];
  const expirePendingOffer = async () => ({ expiredTechnicianIds: [String(A)] });
  const { jobDispatchService } = await import("../services/jobDispatchService.js");
  const original = jobDispatchService.expirePendingOffer;
  jobDispatchService.expirePendingOffer = expirePendingOffer;
  try {
    await processDispatchTimeoutJob(data, { pool: db.pool, sockets: live, requeue: async (payload) => requeued.push(payload) });
  } finally { jobDispatchService.expirePendingOffer = original; }
  assert.equal(requeued.length, 1);
  assert.equal(requeued[0].source, "timeout_retry");
});

test("an admin's offers made during a round join that round, which waits for them", async () => {
  const db = booking({ offers: [{ technician_id: A, status: "pending", expires_at: new Date(NOW + 5_000) },
    { technician_id: B, status: "pending", expires_at: new Date(NOW + 20_000) }] });
  const q = queue([{ data: { jobId: REQUEST, technicianIds: [String(A)], retryCount: 3, attemptedTechnicianIds: [String(A)] }, timestamp: NOW - 20_000, delay: 26_000 }]);
  const result = await followUpManualOffers(db.pool, REQUEST, { queue: q, sockets: sockets(), now });
  assert.equal(result.joinedRound, true);
  assert.equal(q.added.length, 0, "still one timeout, so still one search");
  assert.deepEqual(q.jobs[0].data.technicianIds.sort(), [String(A), String(B)]);
  assert.ok(q.jobs[0].changedDelay >= 20_000, "the round now ends after the admin's offers");
  assert.equal(q.jobs[0].data.retryCount, 3);
});

test("no open offers (nobody matched): nothing is scheduled and 'no technician' stays", async () => {
  const db = booking({ exhausted: true });
  const q = queue();
  assert.equal((await followUpManualOffers(db.pool, REQUEST, { queue: q, sockets: sockets(), now })).followedUp, false);
  assert.equal(q.added.length, 0);
  assert.notEqual(db.row.dispatch_exhausted_at, null);
});

const round = (left, state = "delayed") => ({ data: { jobId: REQUEST, technicianIds: [String(A)], retryCount: 2, attemptedTechnicianIds: [String(A)] },
  timestamp: NOW - (26_000 - left), delay: 26_000, state });
const nearby = (...ids) => async (request, { exclude, onlyTechnicianId }) => ids
  .filter((id) => !exclude?.has(String(id)) && (onlyTechnicianId == null || String(onlyTechnicianId) === String(id)))
  .map((id) => ({ id, distanceText: "2 km", etaText: "5 mins" }));

test("a technician who comes free mid-round gets the booking now, ending with the round", async () => {
  const db = booking({ offers: [{ technician_id: A, status: "pending", expires_at: new Date(NOW + 20_000) }] });
  const q = queue([round(20_000)]);
  const live = sockets();
  const joined = await joinRunningRounds({ technicianId: LATE, pool: db.pool, queue: q, sockets: live, findTechnicians: nearby(LATE), estimateEarning: earning, now });
  assert.deepEqual(joined, [{ requestId: String(REQUEST), technicianId: String(LATE) }]);
  assert.deepEqual(live.alerts.map(([room]) => room), [`technician_${LATE}`]);
  assert.ok(Math.abs(live.alerts[0][1].expiresIn - 19) <= 1, "their countdown is what is left of the round");
  const offer = db.offers.find((item) => item.technician_id === LATE);
  assert.equal(new Date(offer.expires_at).getTime(), NOW + 19_000, "it ends when the round's offers end");
  assert.deepEqual(q.jobs[0].data.technicianIds, [String(A), String(LATE)], "the round's timeout closes it too");
});

test("the periodic run finds every newly free match; nobody already asked is asked again", async () => {
  const db = booking({ offers: [{ technician_id: A, status: "pending", expires_at: new Date(NOW + 20_000) },
    { technician_id: ASKED, status: "rejected" }] });
  const q = queue([round(20_000)]);
  const live = sockets();
  await joinRunningRounds({ pool: db.pool, queue: q, sockets: live, findTechnicians: nearby(A, ASKED, LATE, B), estimateEarning: earning, now });
  assert.deepEqual(live.alerts.map(([room]) => room).sort(), [`technician_${B}`, `technician_${LATE}`]);
});

test("not when the round is about to end, nor when nobody new matches", async () => {
  for (const [left, find] of [[5_000, nearby(LATE)], [20_000, nearby()]]) {
    const db = booking({ offers: [{ technician_id: A, status: "pending", expires_at: new Date(NOW + left) }] });
    const live = sockets();
    assert.deepEqual(await joinRunningRounds({ technicianId: LATE, pool: db.pool, queue: queue([round(left)]), sockets: live,
      findTechnicians: find, estimateEarning: earning, now }), []);
    assert.equal(live.alerts.length, 0);
  }
});

test("if the round ended while joining, the new offer is closed unseen", async () => {
  const db = booking({ offers: [{ technician_id: A, status: "pending", expires_at: new Date(NOW + 20_000) }] });
  const live = sockets();
  await joinRunningRounds({ technicianId: LATE, pool: db.pool, queue: queue([round(20_000, "active")]), sockets: live,
    findTechnicians: nearby(LATE), estimateEarning: earning, now });
  assert.equal(live.alerts.length, 0);
  assert.equal(db.offers.find((item) => item.technician_id === LATE).status, "expired");
});

test("admin re-dispatch, Reassign > Send out again, widen search and going on duty are wired in", () => {
  const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
  assert.match(read("../routes/admin.js"), /dispatchJob\(requestRow, candidates\);\s+\/\/ The search goes on[^\n]*\n\s+const \{ followUpManualOffers \}[^\n]*\n\s+await followUpManualOffers\(pool, requestId\)/);
  assert.match(read("../services/operationsCommandCenterService.js"), /dispatchJob\(requestRow, topCandidates\);\s+\/\/ The search goes on[^\n]*\n\s+await followUpManualOffers\(pool, requestRow\.id\)/,
    "the admin portal's Reassign > Send out again");
  assert.match(read("../services/adminExtendedDispatchOverride.js"), /dispatchJob\(requestRow, candidates\);\s+\/\/ The search goes on[^\n]*\n\s+await followUpManualOffers\(pool, requestRow\.id\)/);
  const technicians = read("../routes/technicians.js");
  assert.equal(technicians.match(/if \(active\) joinNowOnDuty\(req\.technicianId\);/g)?.length, 1, "going on duty, in one place");
  assert.equal(technicians.match(/if \(!\(await changeDuty\(req, active\)\)\) return/g)?.length, 2, "both on-duty routes");
  assert.match(read("../services/dispatchQueueService.js"), /setInterval\(\(\) => \{\s+void joinRunningRounds\(dependencies\)/);
});

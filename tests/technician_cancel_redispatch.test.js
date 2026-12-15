import assert from "node:assert/strict";
import test from "node:test";
import { handleTechnicianStatusUpdate } from "../routes/service_requests.js";
import { jobDispatchService } from "../services/jobDispatchService.js";

// Fix #43: a technician who cancels within a minute of accepting gives the job back, and the
// other technicians are asked again. Later than that, the request is dropped.

const recorder = () => ({ statusCode: 200, body: null, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } });

async function cancel({ recent }) {
  const row = { id: 101, user_id: 3, technician_id: 7, status: "accepted", service_type: "bike-flat-tire", accepted_time: new Date() };
  const writes = [];
  let committed = false;
  const run = async (sql, params = []) => {
    if (/AS recent/.test(sql)) return [[{ recent: recent ? 1 : 0 }]];
    if (/FROM service_requests/.test(sql) && /SELECT/.test(sql)) return [[{ ...row }]];
    if (/^\s*UPDATE service_requests SET status = 'pending'/.test(sql)) {
      Object.assign(row, { status: "pending", technician_id: null, booking_dispatch_pending: 1 });
    }
    if (/^\s*(UPDATE|INSERT)/.test(sql)) { writes.push({ sql, params, afterCommit: committed }); return [{ affectedRows: 1 }]; }
    return [[]];
  };
  const conn = { query: run, execute: run, beginTransaction: async () => {}, commit: async () => { committed = true; }, rollback: async () => {}, release() {} };
  const res = recorder();
  await handleTechnicianStatusUpdate({ technicianId: 7, params: { id: 101 }, body: { status: "cancelled" } }, res,
    { getPool: async () => ({ getConnection: async () => conn, query: run, execute: run }) });
  return { res, writes, row };
}

test("cancelling within a minute of accepting puts the job back for the other technicians", async () => {
  const { res, writes, row } = await cancel({ recent: true });
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.deepEqual(res.body, { success: true, status: "cancelled", redispatched: true });
  assert.deepEqual([row.status, row.technician_id], ["pending", null], "the customer is waiting again, with nobody assigned");
  const restart = writes.find(({ sql }) => /booking_dispatch_pending = 1/.test(sql));
  assert.match(restart.sql, /dispatch_restarted_at = NOW\(\)/, "a new search, so the others are asked again");
  assert.ok(writes.some(({ sql, params }) => /UPDATE dispatch_offers SET status = 'rejected'/.test(sql) && params[1] === 7),
    "the technician who cancelled isn't offered it again");
  assert.ok(writes.some(({ sql }) => /current_job_id = NULL/.test(sql)), "the technician is free for other jobs");
  assert.ok(writes.some(({ sql, afterCommit }) => /booking_dispatch_pending = 0/.test(sql) && afterCommit), "the search starts at once");
  assert.ok(!writes.some(({ params }) => params.includes("cancelled")), "the request isn't cancelled");
});

test("cancelling more than a minute after accepting drops the request", async () => {
  const { res, writes } = await cancel({ recent: false });
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(res.body.status, "cancelled");
  assert.equal(res.body.redispatched, undefined);
  const update = writes.find(({ sql }) => /UPDATE service_requests SET status = \?/.test(sql));
  assert.equal(update.params[0], "cancelled");
  assert.match(update.sql, /cancelled_at = COALESCE\(cancelled_at, NOW\(\)\)/);
  assert.match(update.sql, /Cancelled by technician/);
  assert.ok(!writes.some(({ sql }) => /booking_dispatch_pending = 1/.test(sql)), "no new search");
});

test("the window is one minute unless the server is told otherwise", async () => {
  const { readFileSync } = await import("node:fs");
  const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
  assert.match(read("../routes/service_requests.js"), /process\.env\.TECHNICIAN_CANCEL_REDISPATCH_SECONDS \|\| 60\)/);
  assert.match(read("../README.md"), /`TECHNICIAN_CANCEL_REDISPATCH_SECONDS` \| `60`/);
});

test("technicians beaten to a job are told it's taken, and their offer counts as closed, not declined", async () => {
  const writes = [];
  const pushed = [];
  const offers = [{ id: 1, technician_id: 7, status: "pending" }, { id: 2, technician_id: 8, status: "pending" }, { id: 3, technician_id: 9, status: "rejected" }];
  const run = async (sql, params = []) => {
    if (/SELECT id FROM service_requests/.test(sql)) return [[]]; // no other active job
    if (/FROM service_requests/.test(sql)) return [[{ id: 101, user_id: 3, status: "pending", technician_id: null, service_type: "bike-flat-tire", location_lat: 13, location_lng: 80 }]];
    if (/FROM technicians/.test(sql)) return [[{ id: 7, status: "approved", is_active: 1, is_available: 1, current_job_id: null, latitude: 13, longitude: 80 }]];
    if (/SELECT technician_id FROM dispatch_offers/.test(sql)) return [offers.filter((offer) => offer.status === "pending" && offer.id !== params[1])];
    if (/FROM dispatch_offers/.test(sql)) return [[{ id: 1, status: "pending", expired: 0, pricing_snapshot: JSON.stringify(quote) }]];
    if (/^\s*UPDATE/.test(sql)) { writes.push(sql); return [{ affectedRows: 1 }]; }
    return [[]];
  };
  const conn = { query: run, execute: run, beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {}, release() {} };
  const result = await jobDispatchService.acceptJob(7, 101, { offerId: 1, pool: { getConnection: async () => conn, query: run },
    sockets: { io: null, notifyUser() {}, notifyAdmins() {}, notifyTechnician: (id, event) => pushed.push([id, event]) } });
  assert.equal(result.success, true, JSON.stringify(result));
  assert.ok(writes.some((sql) => /SET status = 'expired'[^]*id != \?/.test(sql)), "the other open offers are closed");
  assert.ok(!writes.some((sql) => /SET status = 'rejected'/.test(sql)), "nobody is marked as having declined");
  assert.deepEqual(pushed.filter(([, event]) => event === "job:revoked"), [["8", "job:revoked"]], "only those still deciding are told");
});

const quote = { version: 1, request_id: 101, technician_id: 7, currency: "INR", technician_earning: 170,
  customer_base_amount: 170, customer_total_amount: 187, platform_fee: 17, payment_fee: 0, discount_amount: 0,
  payment_mode: "cash", pricing_breakdown: { tax_amount: 0, tax_percent: 0 }, earnings_source: "technician_pricing", calculated_at: "2026-12-15T07:00:00.000Z" };

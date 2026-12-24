import assert from "node:assert/strict";
import test from "node:test";
import { listOpenDues, listTechnicianDues, loadPendingDues } from "../services/technicianDues.js";
import { getCashDues, getTechnicianPayouts } from "../services/adminPortalService.js";

// T-19: the admin pages read technician_dues, which nothing writes any more, and showed ₹0 while the
// technician's own app said what they owe.

function fakePool(routes) {
  const query = async (sql, params = []) => {
    for (const [pattern, reply] of routes) if (pattern.test(sql)) return [typeof reply === "function" ? reply(params, sql) : reply];
    throw new Error(`Unexpected SQL: ${sql.slice(0, 120)}`);
  };
  return { query, execute: query };
}

const FEES = /FROM payments p\s+JOIN service_requests sr/;
const OLD = /FROM technician_dues/;

test("each technician's open cash fees are listed, the largest first", async () => {
  const seen = [];
  const pool = fakePool([
    [FEES, (params, sql) => { seen.push(sql); return [
      { technician_id: "a", amount: "184.50", jobs: 2, oldest: "2026-12-01T00:00:00.000Z" },
      { technician_id: "b", amount: "364.00", jobs: 3, oldest: "2026-12-02T00:00:00.000Z" }]; }],
    [OLD, [{ technician_id: "a", amount: 999, jobs: 1, oldest: "2026-01-01T00:00:00.000Z" }, { technician_id: "c", amount: 20, jobs: 1, oldest: "2026-01-02T00:00:00.000Z" }]],
  ]);
  assert.deepEqual((await listOpenDues(pool)).map((row) => [row.technician_id, row.amount, row.jobs]), [["b", 364, 3], ["a", 184.5, 2], ["c", 20, 1]],
    "the old table counts only for someone without an open fee");
  assert.match(seen[0], /payment_method, ''\)\) = 'cash'/);
  assert.match(seen[0], /is_settled, FALSE\) = FALSE/);
});

test("the admin's total for a technician is the total the technician sees", async () => {
  const payments = [{ id: 1, platform_fee: 180 }, { id: 2, platform_fee: 184 }];
  const pool = fakePool([
    [/SELECT p\.id, COALESCE\(p\.platform_fee, 0\)/, payments],
    [FEES, [{ technician_id: "a", amount: 364, jobs: 2 }]],
    [OLD, []],
  ]);
  const [row] = await listOpenDues(pool, { technicianId: "a" });
  assert.equal(row.amount, (await loadPendingDues(pool, "a")).total);
});

test("Payouts shows who owes how much, with a name and a hidden phone number", async () => {
  const pool = fakePool([
    [FEES, [{ technician_id: "a", amount: 364, jobs: 2, oldest: "2026-12-01T00:00:00.000Z" }]],
    [OLD, []],
    [/SELECT id, name, phone FROM technicians/, [{ id: "a", name: "Selvam R", phone: "+919400000507" }]],
  ]);
  const [row] = await getCashDues({ pool });
  assert.deepEqual([row.technicianId, row.name, row.jobs, row.amount, row.oldest], ["a", "Selvam R", 2, 364, "2026-12-01T00:00:00.000Z"]);
  assert.ok(!String(row.phoneMasked).includes("9400000507"));
  assert.deepEqual(await getCashDues({ pool: fakePool([[FEES, []], [OLD, []]]) }), []);
});

test("a technician's page lists the dues job by job, and an old row for the same job only once", async () => {
  const pool = fakePool([
    [/FROM technician_wallets/, []], [/FROM withdrawal_requests/, []], [/FROM payouts/, []],
    [/SELECT p\.id, p\.service_request_id/, [
      { id: "p2", service_request_id: "job-2", amount: "30.00", status: "pending", created_at: "2026-12-03T00:00:00.000Z" },
      { id: "p1", service_request_id: "job-1", amount: "20.00", status: "paid", created_at: "2026-12-01T00:00:00.000Z" }]],
    [OLD, [
      { id: "d1", service_request_id: "job-1", amount: 20, status: "paid", created_at: "2026-12-01T00:00:00.000Z" },
      { id: "d0", service_request_id: "job-0", amount: 10, status: "paid", created_at: "2026-11-01T00:00:00.000Z" }]],
  ]);
  assert.deepEqual((await listTechnicianDues(pool, "a")).map((row) => row.id), ["p2", "p1", "d0"]);
  const { dues } = await getTechnicianPayouts({ pool, technicianId: "a" });
  assert.deepEqual(dues.map((row) => [row.requestId, row.amount, row.status]), [["job-2", 30, "pending"], ["job-1", 20, "paid"], ["job-0", 10, "paid"]]);
});

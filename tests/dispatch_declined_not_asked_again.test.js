import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { jobDispatchService } from "../services/jobDispatchService.js";

// A technician who turned a job down is not offered it again, whoever sends it out (an admin's
// "Send offers again", "widen search" and re-dispatch all go through dispatchJob).

test("dispatchJob skips a technician who turned this job down", async () => {
  const queries = [];
  const pool = { query: async (sql, params = []) => {
    queries.push(sql);
    if (/status = 'rejected'/.test(sql)) return [[{ technician_id: 7, status: "rejected" }]];
    if (/FROM dispatch_offers/.test(sql)) return [[]];
    throw new Error(`unexpected SQL: ${sql}`);
  } };
  const sent = [];
  const sockets = { io: { to: () => ({ emit: (...args) => sent.push(args) }) }, notifyTechnician: (...args) => sent.push(args) };
  await jobDispatchService.dispatchJob({ id: 101, service_type: "car-flat-tire" }, [{ id: 7 }], { pool, sockets });
  assert.equal(sent.length, 0, "the technician who declined is not rung again");
  assert.ok(!queries.some(sql => /INSERT INTO dispatch_offers/.test(sql)), "no new offer is saved");
});

test("declinedTechnicianIds reads only declined offers for the request", async () => {
  let seen;
  const pool = { query: async (sql, params) => { seen = { sql, params }; return [[{ technician_id: 7, status: "rejected" }, { technician_id: 8, status: "expired" }]]; } };
  const ids = await jobDispatchService.declinedTechnicianIds(101, { pool });
  assert.deepEqual([...ids], ["7"]);
  assert.deepEqual(seen.params, [101]);
  assert.match(seen.sql, /status = 'rejected'/);
});

test("Send offers again leaves out those who declined before choosing the top technicians", () => {
  const source = readFileSync(new URL("../services/operationsCommandCenterService.js", import.meta.url), "utf8");
  const reassign = source.slice(source.indexOf("export async function reassignMonitoredRequest"));
  const filter = reassign.indexOf("!declined.has(");
  assert.ok(filter > 0, "reassign filters out decliners");
  assert.ok(filter < reassign.indexOf("const topCandidates"), "before the top places are picked");
});

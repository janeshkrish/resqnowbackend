import assert from "node:assert/strict";
import test from "node:test";
import { isDeadlock, retryOnDeadlock } from "../services/deadlockRetry.js";
import { createRequestWithReservation } from "../services/technicianStateService.js";
import { replaceTechnicianPricingRows } from "../services/technicianPricingStore.js";
import { replaceTechnicianServicePricing } from "../controllers/technicianPricingController.js";

// T-25, T-26: people who paid or signed up at the same moment saw an error, because the database had stopped
// one of them ("deadlock"). Now that one simply runs again.

const deadlock = () => Object.assign(new Error("Deadlock found when trying to get lock; try restarting transaction"), { code: "ER_LOCK_DEADLOCK", errno: 1213 });
const wait = async () => {};

test("work the database stopped runs again until it is saved", async () => {
  const tries = [];
  assert.equal(await retryOnDeadlock(async (attempt) => { tries.push(attempt); if (attempt < 3) throw deadlock(); return "saved"; }, { wait }), "saved");
  assert.deepEqual(tries, [1, 2, 3]);
});

test("other errors are not repeated, and a deadlock is not repeated for ever", async () => {
  let runs = 0;
  await assert.rejects(retryOnDeadlock(async () => { runs += 1; throw new Error("Unknown column"); }, { wait }), /Unknown column/);
  assert.equal(runs, 1);
  runs = 0;
  await assert.rejects(retryOnDeadlock(async () => { runs += 1; throw deadlock(); }, { wait, tries: 4 }), { code: "ER_LOCK_DEADLOCK" });
  assert.equal(runs, 4);
  assert.equal(isDeadlock({ errno: 9007 }), true, "TiDB's write conflict");
  assert.equal(isDeadlock({ code: "ER_DUP_ENTRY", errno: 1062 }), false);
});

test("a booking the database stopped is saved once, on the second try", async () => {
  const steps = [];
  let inserts = 0;
  const conn = { beginTransaction: async () => steps.push("begin"), commit: async () => steps.push("commit"), rollback: async () => steps.push("rollback"), release: () => steps.push("release"),
    query: async () => [[]], execute: async () => { inserts += 1; if (inserts === 1) throw deadlock(); return [{ insertId: "new" }]; } };
  const result = await createRequestWithReservation({ getConnection: async () => conn }, "INSERT INTO service_requests", [], null);
  assert.equal(result.insertId, "new");
  assert.deepEqual(steps, ["begin", "rollback", "release", "begin", "commit", "release"]);
});

test("saving a new technician's prices deletes nothing: there is nothing to replace, and the search for it blocked others", async () => {
  const record = () => { const sql = []; return { sql, execute: async (text) => { sql.push(text); return [{ affectedRows: 1 }]; }, query: async () => [[]] }; };
  const ID = "22222222-2222-4222-8222-222222222222";
  const fresh = record();
  await replaceTechnicianPricingRows(fresh, ID, [], { isNew: true });
  await replaceTechnicianServicePricing(fresh, ID, [], { isNew: true });
  assert.deepEqual(fresh.sql, []);
  const edited = record();
  await replaceTechnicianPricingRows(edited, ID, []);
  await replaceTechnicianServicePricing(edited, ID, []);
  assert.equal(edited.sql.filter((text) => /^DELETE/.test(text)).length, 2, "an edit still replaces the old prices");
});

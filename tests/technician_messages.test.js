import assert from "node:assert/strict";
import { test } from "node:test";
import { listTechnicianMessages, markTechnicianMessagesRead, messageReceivers, saveTechnicianMessage } from "../services/technicianMessages.js";

// T-20: an admin's announcement was only pushed. A technician whose phone was off never saw it.

const ID = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const recorder = (answer = () => [[]]) => { const calls = []; return { calls, query: async (sql, params) => { calls.push({ sql, params }); return answer(sql, params); } }; };

test("everyone means every approved technician; named ones must exist", async () => {
  const all = recorder(() => [[{ id: ID(1) }, { id: ID(2) }]]);
  assert.deepEqual(await messageReceivers(all, null), [ID(1), ID(2)]);
  assert.match(all.calls[0].sql, /= 'approved'/);
  const named = recorder((sql, params) => [params.filter((id) => id !== ID(9)).map((id) => ({ id }))]);
  assert.deepEqual(await messageReceivers(named, [ID(1), ID(1), "not-an-id", ID(9)]), [ID(1)]);
  assert.deepEqual(named.calls[0].params, [ID(1), ID(9)]);
});

test("one row is saved for each technician, a few hundred at a time", async () => {
  const pool = recorder(() => [{ affectedRows: 1 }]);
  await saveTechnicianMessage(pool, Array.from({ length: 1200 }, (_, i) => ID(i + 1)), { kind: "emergency", title: "T".repeat(400), message: "Flood on the bypass" });
  assert.deepEqual(pool.calls.map(({ params }) => params[0].length), [500, 500, 200]);
  assert.deepEqual(pool.calls[2].params[0][199], [ID(1200), "emergency", "T".repeat(200), "Flood on the bypass"]);
  await saveTechnicianMessage(pool, [], { kind: "message", title: "x", message: "y" });
  assert.equal(pool.calls.length, 3, "nobody to send to: nothing is saved");
});

test("the app gets them in the shape of its notification list", async () => {
  const pool = recorder(() => [[
    { id: ID(1), kind: "emergency", title: "Rain", message: "Stay safe", created_at: "2026-12-24", is_read: 0 },
    { id: ID(2), kind: "announcement", title: "New", message: "Hello", created_at: "2026-12-01", is_read: 1 },
  ]]);
  assert.deepEqual(await listTechnicianMessages(pool, ID(7)), [
    { id: ID(1), type: "warning", title: "Rain", message: "Stay safe", created_at: "2026-12-24", is_read: false },
    { id: ID(2), type: "info", title: "New", message: "Hello", created_at: "2026-12-01", is_read: true },
  ]);
  assert.deepEqual(pool.calls[0].params, [ID(7)]);
});

test("marking as read touches only the technician's own messages", async () => {
  const pool = recorder(() => [{ affectedRows: 1 }]);
  assert.equal(await markTechnicianMessagesRead(pool, ID(7), [ID(1), "offer-123"]), 1);
  assert.deepEqual(pool.calls[0].params, [ID(7), ID(1)]);
  await markTechnicianMessagesRead(pool, ID(7));
  assert.deepEqual(pool.calls[1].params, [ID(7)]);
  for (const { sql } of pool.calls) assert.match(sql, /WHERE technician_id = \?/);
  assert.equal(await markTechnicianMessagesRead(pool, ID(7), ["offer-123"]), 0);
  assert.equal(pool.calls.length, 2, "nothing named: nothing is marked");
});

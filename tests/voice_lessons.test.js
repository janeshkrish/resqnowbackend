import assert from "node:assert/strict";
import { test } from "node:test";
import { exportLessons, lessonsFrom } from "../services/voiceLessons.js";

const row = (extra = {}) => ({
  id: "a1", user_id: "never-read",
  understood: { service: "flat-tire", family: "bike", answers: {} },
  confirmed: { service: "flat-tire", family: "bike", answers: { tyretype: "tubeless", spare: "repair", tyre: ["rear"] } },
  turns: [
    { asked: "start", result: "understood", said: "bike puncture", heardAs: "bike puncher" },
    { asked: "tyretype", result: "missed", said: "you bless" },
    { asked: "tyretype", result: "tap", value: ["tubeless"] },
    { asked: "spare", result: "ai", said: "stepney kondu varala", value: ["repair"] },
    { asked: "tyre", result: "understood", said: "pinnadi", value: ["rear"] },
    { asked: "landmark", result: "understood" },
    { asked: "spare", result: "question", said: "evlo aagum" },
  ], ...extra,
});

test("a sentence is taught with what the customer finally sent; what Thozhan missed waits for a person", () => {
  assert.deepEqual(lessonsFrom(row(), 1), [
    { talk: 1, asked: "", said: "bike puncture", answer: "flat-tire", ready: true },
    { talk: 1, asked: "", said: "bike puncher", answer: "flat-tire", ready: true },
    { talk: 1, asked: "flat-tire.tyretype", said: "you bless", answer: "tubeless", ready: false },
    { talk: 1, asked: "flat-tire.spare", said: "stepney kondu varala", answer: "repair", ready: true },
  ]);
  const changed = lessonsFrom(row({ confirmed: JSON.stringify({ service: "towing", family: "bike", answers: {} }) }), 2);
  assert.deepEqual(changed.map((l) => [l.answer, l.ready]), [["towing", false], ["towing", false]]);
  assert.deepEqual(lessonsFrom(row({ confirmed: null }), 3), []);
});

test("every page is read once, and no lesson says whose it is", async () => {
  const rows = ["a", "b", "c"].map((id) => row({ id, turns: JSON.stringify([{ asked: "start", result: "understood", said: `bike puncture ${id}` }]) }));
  const out = [];
  const db = { query: async (sql, [last, page]) => { assert.doesNotMatch(sql, /user_id|client_key/); return [rows.filter((r) => r.id > last).slice(0, page)]; } };
  assert.deepEqual(await exportLessons(db, (line) => out.push(line), { page: 2 }), { talks: 3, lessons: 3 });
  assert.ok(!out.join("").includes("never-read"));
});

import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import express from "express";

import { createVoiceRouter } from "../routes/voice.js";
import { LEARNING_POLICY_VERSION, cleanConversation, createVoiceLearning } from "../services/voiceLearning.js";
import { scrubSpeech } from "../services/voiceScrub.js";

const ASHA = "d9695b75-b6cc-432a-944e-5ca18fb26121", RAVI = "429f0845-8772-4f24-8862-a94ed05f9772";
const KEY = "0f8fad5b-d9cb-469f-a165-70867728950e";
let state;

function fakePool() {
  const run = async (sql, p = []) => {
    const s = sql.replace(/\s+/g, " ").trim();
    if (/^SELECT is_on, policy_version FROM voice_learning_consents/.test(s)) return [state.consents.filter((c) => c.user_id === p[0])];
    if (/^SELECT COALESCE\(SUM/.test(s)) return [[{ saved: String(state.talks.filter((t) => t.user_id === p[0]).reduce((n, t) => n + t.sentences, 0)) }]];
    if (/^SELECT COUNT/.test(s)) return [[{ n: state.many ?? state.talks.filter((t) => t.user_id === p[0]).length }]];
    if (/^SELECT full_name FROM users/.test(s)) return [state.gone ? [] : [{ full_name: "Asha Kumar" }]];
    if (/^INSERT INTO voice_learning_consents/.test(s)) {
      state.consents = state.consents.filter((c) => c.user_id !== p[0]);
      state.consents.push({ user_id: p[0], is_on: p[1], policy_version: p[2] });
      return [{ affectedRows: 1 }];
    }
    if (/^INSERT INTO voice_learning_conversations/.test(s)) {
      if (!state.talks.some((t) => t.user_id === p[0] && t.client_key === p[1])) state.talks.push({ user_id: p[0], client_key: p[1], outcome: p[3], sentences: p[4], turns: JSON.parse(p[5]), understood: JSON.parse(p[6]) });
      return [{ affectedRows: 1 }];
    }
    if (/^UPDATE voice_learning_conversations SET confirmed/.test(s)) {
      const found = state.talks.filter((t) => t.user_id === p[1] && t.client_key === p[2]);
      found.forEach((t) => { t.confirmed = JSON.parse(p[0]); });
      return [{ affectedRows: found.length }];
    }
    if (/^DELETE FROM voice_learning_conversations WHERE user_id/.test(s)) { state.talks = state.talks.filter((t) => t.user_id !== p[0]); return [{ affectedRows: 1 }]; }
    if (/^DELETE FROM voice_learning_conversations WHERE created_at < UTC_TIMESTAMP\(3\) - INTERVAL 12 MONTH LIMIT 1000/.test(s)) return [{ affectedRows: state.old.shift() ?? 0 }];
    throw new Error(`Unexpected SQL: ${s.slice(0, 120)}`);
  };
  return { query: run, execute: run, getConnection: async () => ({ execute: run, query: run, beginTransaction: async () => {}, commit: async () => { state.commits++; }, rollback: async () => { state.rollbacks++; }, release: () => { state.released++; } }) };
}
const make = (extra = {}) => createVoiceLearning({ getPool: async () => fakePool(), ensureSchema: async () => {}, enabled: () => true, ...extra });
const talk = (extra = {}) => ({
  key: KEY, outcome: "form", understood: { service: "flat-tire", family: "bike", answers: { tyre: ["rear"], tyretype: "tubeless" } },
  turns: [
    { asked: "start", via: "voice", lang: "tg", result: "understood", said: "naan Asha, bike puncture aayiduchu, call 98765 43210" },
    { asked: "tyretype", via: "voice", lang: "tg", result: "missed", said: "you bless" },
    { asked: "tyretype", via: "tap", result: "tap", value: "tubeless", said: "ignored" },
    { asked: "landmark", via: "voice", result: "understood", said: "12 Gandhi Street", value: "12 Gandhi Street" },
  ], policyVersion: LEARNING_POLICY_VERSION, ...extra,
});
const SHOWN = LEARNING_POLICY_VERSION, OLD_APP = { policyVersion: undefined };
beforeEach(() => { state = { consents: [], talks: [], old: [], commits: 0, rollbacks: 0, released: 0 }; });

test("names, numbers and places are taken out", () => {
  const names = ["Asha Kumar"];
  for (const [said, wanted] of [
    ["call me on 98765 43210", "call me on [number]"],
    ["my number is +91-98765-43210 please", "my number is [number] please"],
    ["nine eight seven six five four three two one zero", "[number]"],
    ["ஒன்பது எட்டு ஏழு ஆறு அஞ்சு", "[number]"],
    ["TN 37 AB 1234 bike puncture", "[plate] bike puncture"],
    ["tn37ck4521 car", "[plate] car"],
    ["mail me asha@example.com", "mail me [email]"],
    ["my name is Ravi, bike puncture", "my name is [name], bike puncture"],
    ["en per Senthil, petrol illa", "en per [name], petrol illa"],
    ["Asha here, car start aagala", "[name] here, car start aagala"],
    ["my bike is punctured near Gandhipuram bus stand", "my bike is punctured near [place]"],
    ["bike puncture Gandhipuram bus stand kitta", "bike puncture [place] kitta"],
    ["பைக் பஞ்சர் ஆயிடுச்சு காந்திபுரம் பஸ் ஸ்டாண்ட் கிட்ட", "பைக் பஞ்சர் ஆயிடுச்சு [place] கிட்ட"],
  ]) assert.equal(scrubSpeech(said, { names }), wanted, said);
});

test("what Thozhan has to learn from stays as it was said", () => {
  for (const said of ["Ennoda bike punjar aayiduchu", "my car is on fire", "Ather 450X charge 5%", "need 5 litres petrol", "Royal Enfield Classic 350 chain cut", "rendu tyre-um flat", "பெட்ரோல் தீர்ந்து போச்சு", "battery 2 years old", "Pulsar 150 start aagala"]) {
    assert.equal(scrubSpeech(said, { names: ["Asha Kumar"] }), said);
  }
});

test("a conversation keeps the form's own ids, never an address or free text in their place", () => {
  const out = cleanConversation(talk({ understood: { service: "flat tyre at home", family: "bike", answers: { tyre: ["rear", "my back tyre"], note: "call 98765", constructor: "x" } } }), ["Asha"]);
  assert.deepEqual(out.understood, { service: null, family: "bike", answers: { tyre: ["rear"], constructor: "x" } });
  assert.deepEqual(out.turns[0], { asked: "start", via: "voice", lang: "tg", result: "understood", said: "naan [name], bike puncture aayiduchu, call [number]" });
  assert.deepEqual(out.turns[2], { asked: "tyretype", via: "tap", lang: null, result: "tap", value: ["tubeless"] });
  assert.deepEqual(out.turns[3], { asked: "landmark", via: "voice", lang: null, result: "understood" });
  assert.equal(out.sentences, 2);
  assert.ok(!JSON.stringify(out).includes("Gandhi Street"));
  assert.throws(() => cleanConversation(talk({ turns: [] })), /nothing to learn/);
  assert.throws(() => cleanConversation(talk({ key: "../x" })), /key/);
  assert.equal(cleanConversation(talk({ turns: Array(90).fill(talk().turns[0]) })).turns.length, 40);
});

test("on until the customer turns it off, but only from an app that shows today's notice", async () => {
  const learning = make();
  assert.deepEqual(await learning.status(ASHA, SHOWN), { available: true, on: true, chosen: false, saved: 0, policyVersion: LEARNING_POLICY_VERSION, keepMonths: 12 });
  assert.equal((await learning.status(ASHA)).on, false, "an older app told them it is off");
  assert.deepEqual(await learning.save(ASHA, talk(OLD_APP)), { saved: false });
  assert.deepEqual(await learning.save(ASHA, talk({ policyVersion: "2026-12-22" })), { saved: false });
  assert.equal(state.talks.length, 0);
  assert.deepEqual(await learning.save(ASHA, talk()), { saved: true });
  assert.deepEqual(await learning.save(ASHA, talk()), { saved: true });
  assert.equal(state.talks.length, 1, "the same conversation sent twice is kept once");
  assert.equal((await learning.status(ASHA, SHOWN)).saved, 2);
});

test("a no is a no: from any app, for any wording, and only for that customer", async () => {
  const learning = make();
  state.consents.push({ user_id: ASHA, is_on: 0, policy_version: "2026-12-22" });
  assert.deepEqual([(await learning.status(ASHA, SHOWN)).on, (await learning.status(ASHA, SHOWN)).chosen], [false, true]);
  assert.deepEqual(await learning.save(ASHA, talk()), { saved: false });
  assert.deepEqual(await learning.save(RAVI, talk()), { saved: true });
  assert.equal((await learning.choose(RAVI, false)).on, false);
  assert.deepEqual(await learning.save(RAVI, talk({ key: `${KEY}-2` })), { saved: false });
  assert.equal(state.talks.length, 0);
});

test("nothing is saved for an account that is gone", async () => {
  state.gone = true;
  assert.deepEqual(await make().save(ASHA, talk()), { saved: false });
});

test("turning it off deletes what was saved, for that customer only", async () => {
  const learning = make();
  for (const user of [ASHA, RAVI]) { await learning.choose(user, true, LEARNING_POLICY_VERSION); await learning.save(user, talk()); }
  assert.deepEqual(await learning.choose(ASHA, false), { available: true, on: false, chosen: true, saved: 0, policyVersion: LEARNING_POLICY_VERSION, keepMonths: 12 });
  assert.deepEqual(state.talks.map((t) => t.user_id), [RAVI]);
  assert.deepEqual(await learning.save(ASHA, talk({ key: `${KEY}-2` })), { saved: false });
});

test("deleting keeps the switch on; the sent form is the right answer for its own conversation", async () => {
  const learning = make();
  await learning.choose(ASHA, true, LEARNING_POLICY_VERSION);
  await learning.save(ASHA, talk());
  assert.deepEqual(await learning.confirm(RAVI, KEY, { service: "battery" }), { saved: false });
  assert.deepEqual(await learning.confirm(ASHA, KEY, { service: "battery", family: "car", answers: { need: "jump" }, phone: "9876543210" }), { saved: true });
  assert.deepEqual(state.talks[0].confirmed, { service: "battery", family: "car", answers: { need: "jump" } });
  const after = await learning.forget(ASHA, SHOWN);
  assert.equal(after.on, true);
  assert.equal(after.saved, 0);
});

test("a yes given last time still stands in an older app; a yes to unknown wording does not, and an old app can't say yes to new wording", async () => {
  const learning = make();
  state.consents.push({ user_id: ASHA, is_on: 1, policy_version: "2026-12-22" }, { user_id: RAVI, is_on: 1, policy_version: "2026-01-01" });
  assert.equal((await learning.status(ASHA)).on, true);
  assert.deepEqual(await learning.save(ASHA, talk(OLD_APP)), { saved: true });
  assert.equal((await learning.status(RAVI)).on, false);
  assert.deepEqual(await learning.save(RAVI, talk(OLD_APP)), { saved: false });
  await assert.rejects(learning.choose(ASHA, true, "2026-01-01"), { status: 409 });
  await assert.rejects(learning.choose(ASHA, "yes", LEARNING_POLICY_VERSION), { status: 400 });
});

test("one account can't fill the collection, the server switch stops it, and turning off still works then", async () => {
  await make().choose(ASHA, true, LEARNING_POLICY_VERSION);
  state.many = 200;
  assert.deepEqual(await make().save(ASHA, talk()), { saved: false });
  state.many = undefined;
  await make().save(ASHA, talk());
  const off = make({ enabled: () => false });
  assert.deepEqual(await off.status(ASHA, SHOWN), { available: false, on: false, chosen: true, saved: 2, policyVersion: LEARNING_POLICY_VERSION, keepMonths: 12 });
  assert.deepEqual(await off.save(ASHA, talk({ key: `${KEY}-3` })), { saved: false });
  await assert.rejects(off.choose(ASHA, true, LEARNING_POLICY_VERSION), { status: 503 });
  await off.choose(ASHA, false);
  assert.equal(state.talks.length, 0);
});

test("a bad conversation is rolled back and the connection given back", async () => {
  const learning = make();
  await learning.choose(ASHA, true, LEARNING_POLICY_VERSION);
  await assert.rejects(learning.save(ASHA, { key: KEY, turns: [] }), { status: 400 });
  assert.equal(state.rollbacks, 1);
  assert.equal(state.released, 2);
});

test("what is older than 12 months is deleted in batches", async () => {
  state.old = [1000, 1000, 7];
  assert.equal(await make().purge(), 2007);
});

test("the routes: signed in only, own data only, and errors never repeat the words", async (t) => {
  const app = express();
  app.use(express.json());
  app.use("/api/voice", createVoiceRouter({
    auth: (req, res, next) => { if (!req.headers.authorization) return res.status(401).json({ error: "Unauthorized" }); req.user = { userId: req.headers.authorization }; next(); },
    understanding: { enabled: false }, speech: { enabled: false }, learning: make(),
  }));
  const server = app.listen(0);
  t.after(() => server.close());
  const call = async (method, path, body, who = ASHA) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/voice${path}`, { method, headers: { "content-type": "application/json", ...(who ? { authorization: who } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json() };
  };
  assert.equal((await call("GET", "/learning", null, null)).status, 401);
  assert.equal((await call("GET", "/learning")).body.on, false);
  assert.equal((await call("GET", `/learning?policy=${SHOWN}`)).body.on, true);
  assert.equal((await call("PUT", "/learning", { on: true, policyVersion: LEARNING_POLICY_VERSION })).body.on, true);
  assert.deepEqual((await call("POST", "/learning/conversations", talk())).body, { saved: true });
  assert.deepEqual((await call("POST", `/learning/conversations/${KEY}/sent`, { service: "flat-tire" })).body, { saved: true });
  assert.equal((await call("GET", "/learning", null, RAVI)).body.saved, 0);
  assert.equal((await call("POST", "/learning/conversations", { key: "x", turns: talk().turns })).status, 400);
  assert.equal((await call("DELETE", "/learning/conversations")).body.saved, 0);
  assert.equal((await call("PUT", "/learning", { on: false })).body.on, false);
});

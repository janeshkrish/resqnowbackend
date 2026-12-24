import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { LIVE_HOSTS, MUST_BE_EMPTY, databaseProblem, readyProblem, settingsProblems, targetProblem } from "../scripts/capacity/safety.mjs";
import { LIMITS, judge, nextStep, percentile } from "../scripts/capacity/verdict.mjs";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const LIVE = LIVE_HOSTS[0];

/** Runs one of the commands in an empty folder, with nothing in its environment but `env`. */
function run(script, args, env = {}) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "capacity-refusal-"));
  return new Promise((resolve) => {
    execFile(process.execPath, [path.join(ROOT, "scripts", script), ...args], { cwd: folder, env: { PATH: process.env.PATH, ...env }, timeout: 30_000 }, (error, stdout, stderr) => {
      fs.rmSync(folder, { recursive: true, force: true });
      resolve({ code: error ? error.code : 0, text: stdout + stderr });
    });
  });
}

/** A stand-in for a server that says `ready`, and counts what it was asked. */
async function fakeServer(t, ready, status = 200) {
  const asked = [];
  const server = http.createServer((request, response) => {
    asked.push(`${request.method} ${request.url}`);
    response.writeHead(request.url === "/ready" ? status : 401, { "content-type": "application/json" });
    response.end(JSON.stringify(request.url === "/ready" ? ready : { error: "Unknown person" }));
  });
  await new Promise((resolve) => { server.listen(0, "127.0.0.1", resolve); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { url: `http://127.0.0.1:${server.address().port}`, asked };
}

const GOOD_READY = { ok: true, database: { ready: true }, push: { configured: false }, payments: { mode: "test" } };
const GOOD_SETTINGS = {
  NODE_ENV: "staging", RAILWAY_ENVIRONMENT_NAME: "capacity-test", DB_HOST: "127.0.0.1", DB_PORT: "9", DB_USER: "tester", DB_NAME: "resqnow_capacity", DB_MIGRATION_MODE: "off", JWT_SECRET: "a-test-secret",
  REDIS_URL: "redis://default:x@redis.railway.internal:6379", RAZORPAY_KEY_ID: "rzp_test_abc", OSRM_ROUTE_URL: "http://127.0.0.1:9", COVERAGE_JOBS_ENABLED: "false",
  BACKEND_PUBLIC_URL: "https://resqnowbackend-capacity-test.up.railway.app",
};

test("the live server is always refused, however it is written", () => {
  for (const target of [`https://${LIVE}`, `https://${LIVE.toUpperCase()}/`, `https://${LIVE}.`, `https://${LIVE}:443/api`, `http://${LIVE}`, `https://user:pass@${LIVE}`]) {
    assert.match(targetProblem(target, LIVE), /live server/, target);
  }
  for (const host of LIVE_HOSTS) assert.match(targetProblem(`https://${host}`, host), /live server/, host);
});

test("a server whose name contains production is refused", () => {
  assert.match(targetProblem("https://my-Production-copy.example", "my-production-copy.example"), /live server/);
  assert.match(targetProblem("https://api-prod.example", "api-prod.example"), /live server/);
});

test("a target must be repeated exactly, and use https unless it is this computer", () => {
  const target = "https://resqnowbackend-capacity-test.up.railway.app";
  assert.match(targetProblem(target, ""), /repeat the name/);
  assert.match(targetProblem(target, "true"), /repeat the name/);
  assert.match(targetProblem(target, "another.up.railway.app"), /repeat the name/);
  assert.equal(targetProblem(target, "resqnowbackend-capacity-test.up.railway.app"), null);
  assert.equal(targetProblem(target, target), null);
  assert.match(targetProblem("http://staging.example", "staging.example"), /https/);
  assert.match(targetProblem("http://127.0.0.1:5000", ""), /repeat the name/);
  assert.equal(targetProblem("http://127.0.0.1:5000", "127.0.0.1"), null);
  assert.match(targetProblem("https://a:b@staging.example", "staging.example"), /password/);
  assert.match(targetProblem("staging", "staging"), /not a web address/);
  assert.match(targetProblem("", ""), /not a web address/);
});

test("a server with live payments, push alerts or an unknown answer is refused", () => {
  assert.equal(readyProblem(200, GOOD_READY), null);
  assert.match(readyProblem(200, { ...GOOD_READY, payments: { mode: "live" } }), /LIVE payment keys/);
  assert.match(readyProblem(503, { ...GOOD_READY, ok: false, payments: { mode: "live" } }), /LIVE payment keys/);
  assert.match(readyProblem(200, { ...GOOD_READY, payments: { mode: "something new" } }), /payment keys/);
  assert.match(readyProblem(200, { ...GOOD_READY, payments: undefined }), /does not look like ResQNow/);
  assert.match(readyProblem(200, null), /does not look like ResQNow/);
  assert.match(readyProblem(200, { ...GOOD_READY, push: { configured: true } }), /push alerts/);
  assert.match(readyProblem(200, { ...GOOD_READY, push: undefined }), /push alerts/);
  assert.match(readyProblem(503, { ...GOOD_READY, ok: false }), /not ready/);
});

test("good settings of a test copy are accepted", () => {
  assert.deepEqual(settingsProblems(GOOD_SETTINGS, { database: "resqnow_capacity" }), []);
});

test("every setting of the live system stops the filling", () => {
  const refused = (changes, expected, database = "resqnow_capacity") => {
    const problems = settingsProblems({ ...GOOD_SETTINGS, ...changes }, { database });
    assert.ok(problems.some((problem) => expected.test(problem)), `${JSON.stringify(changes)} → ${JSON.stringify(problems)}`);
  };
  refused({ NODE_ENV: "production" }, /NODE_ENV/);
  refused({ RAILWAY_ENVIRONMENT_NAME: "production" }, /RAILWAY_ENVIRONMENT_NAME/);
  refused({ RAILWAY_ENVIRONMENT: "Production" }, /RAILWAY_ENVIRONMENT/);
  refused({ RENDER: "true" }, /RENDER/);
  refused({ BACKEND_PUBLIC_URL: `https://${LIVE}` }, /BACKEND_PUBLIC_URL/);
  refused({ GOOGLE_CALLBACK_URL: `https://${LIVE}/auth/google/callback` }, /GOOGLE_CALLBACK_URL/);
  refused({ RAZORPAY_KEY_ID: "rzp_live_abc" }, /LIVE payment key/);
  refused({ REDIS_URL: "redis://default:x@shuttle.proxy.rlwy.net:1234" }, /REDIS_URL/);
  refused({ REDIS_URL: "" }, /REDIS_URL/);
  refused({ OSRM_ROUTE_URL: "" }, /OSRM_ROUTE_URL/);
  refused({ OSRM_ROUTE_URL: "https://router.project-osrm.org" }, /OSRM_ROUTE_URL/);
  refused({ COVERAGE_JOBS_ENABLED: undefined }, /COVERAGE_JOBS_ENABLED/);
  refused({ DB_MIGRATION_MODE: "auto" }, /DB_MIGRATION_MODE/);
  refused({ JWT_SECRET: "" }, /JWT_SECRET/);
  refused({}, /repeat the name/, "");
  for (const name of ["test", "test_relational_v2", "resqnow"]) refused({ DB_NAME: name }, /can never be the live one/, name);
  for (const name of Object.keys(MUST_BE_EMPTY)) refused({ [name]: "a-key" }, new RegExp(`${name} must be empty`));
});

test("a database with real people or real payments is refused", async () => {
  const database = ({ users = 0, technicians = 0, payments = 0 }) => async (sql) => [{ n: /FROM users/.test(sql) ? users : /FROM technicians/.test(sql) ? technicians : payments }];
  assert.equal(await databaseProblem(database({ users: 1 })), null);
  assert.equal(await databaseProblem(database({ users: 3, technicians: 2 })), null);
  assert.match(await databaseProblem(database({ users: 3, technicians: 3 })), /6 real people/);
  assert.match(await databaseProblem(database({ payments: 1 })), /real online payments/);
  assert.match(await databaseProblem(async () => { throw Object.assign(new Error("no table"), { code: "ER_NO_SUCH_TABLE" }); }), /no ResQNow tables/);
  await assert.rejects(databaseProblem(async () => { throw Object.assign(new Error("lost"), { code: "ECONNRESET" }); }), /lost/);
});

test("the test command stops before it sends anything to a refused server", async (t) => {
  const live = await run("capacity-test.mjs", ["--target", `https://${LIVE}`, "--i-am-sure-this-is-staging", LIVE]);
  assert.equal(live.code, 2, live.text);
  assert.match(live.text, /live server/);

  const server = await fakeServer(t, GOOD_READY);
  const unsure = await run("capacity-test.mjs", ["--target", server.url]);
  assert.equal(unsure.code, 2, unsure.text);
  assert.match(unsure.text, /repeat the name/);
  assert.deepEqual(server.asked, []);
});

test("the test command asks a confirmed server only /ready when that shows live payments", async (t) => {
  const server = await fakeServer(t, { ...GOOD_READY, payments: { mode: "live" } });
  const result = await run("capacity-test.mjs", ["--target", server.url, "--i-am-sure-this-is-staging", "127.0.0.1"]);
  assert.equal(result.code, 2, result.text);
  assert.match(result.text, /LIVE payment keys/);
  assert.deepEqual(server.asked, ["GET /ready"]);
});

test("the test command stops when the server does not know the test people", async (t) => {
  const server = await fakeServer(t, GOOD_READY);
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "capacity-accounts-"));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const file = path.join(folder, "accounts.json");
  const args = ["--target", server.url, "--i-am-sure-this-is-staging", "127.0.0.1", "--accounts", file];
  const missing = await run("capacity-test.mjs", args);
  assert.equal(missing.code, 2, missing.text);
  assert.match(missing.text, /Run scripts\/capacity-fill\.mjs first/);
  fs.writeFileSync(file, JSON.stringify({ customers: [{ token: "x" }], technicians: [], office: {} }));
  const unknown = await run("capacity-test.mjs", args);
  assert.equal(unknown.code, 2, unknown.text);
  assert.match(unknown.text, /does not know the test people/);
});

test("the fill command refuses live settings and does not read a .env file", async () => {
  const live = await run("capacity-fill.mjs", ["--database", "resqnow_capacity"], { ...GOOD_SETTINGS, NODE_ENV: "production", RAZORPAY_KEY_ID: "rzp_live_abc" });
  assert.equal(live.code, 2, live.text);
  assert.match(live.text, /Nothing was changed/);
  assert.match(live.text, /NODE_ENV is "production"/);
  assert.match(live.text, /LIVE payment key/);

  const nothing = await run("capacity-fill.mjs", ["--database", "resqnow_capacity"]);
  assert.equal(nothing.code, 2, nothing.text);
  assert.match(nothing.text, /DB_HOST is missing/);
  for (const file of ["capacity-fill.mjs", "capacity/testPeople.mjs", "capacity/safety.mjs"]) {
    assert.doesNotMatch(fs.readFileSync(path.join(ROOT, "scripts", file), "utf8"), /dotenv|loadEnv|from "\.\.\/(\.\.\/)?db\.js"/, file);
  }
});

test("the time within which 95 of 100 were done", () => {
  assert.equal(percentile([]), null);
  assert.equal(percentile([7]), 7);
  assert.equal(percentile(Array.from({ length: 100 }, (_, index) => 100 - index)), 95);
  assert.equal(percentile([1, 2, 3, 4], 0.5), 2);
});

const GOOD_STEP = { answers: [100, 200], bookings: [300], live: [50], errors: 0, total: 1000 };

test("a step is good only when everything was measured and within the limits", () => {
  assert.equal(judge(GOOD_STEP).good, true);
  assert.equal(judge({ ...GOOD_STEP, answers: [LIMITS.answerMs], bookings: [LIMITS.bookingMs], live: [LIMITS.liveMs], errors: 9 }).good, true);
  for (const [change, reason] of [
    [{ answers: [1001] }, /^answers: 1\.0 s/], [{ bookings: [2500] }, /^bookings: 2\.5 s/], [{ live: [5000] }, /^live messages: 5\.0 s/], [{ errors: 10 }, /^errors: 1\.0%/],
    [{ answers: [] }, /no answers measured/], [{ bookings: [] }, /no bookings measured/], [{ live: [] }, /no live messages measured/], [{ total: 0 }, /nothing measured/],
  ]) {
    const result = judge({ ...GOOD_STEP, ...change });
    assert.equal(result.good, false);
    assert.match(result.reasons.join("; "), reason);
  }
  assert.equal(judge({ ...GOOD_STEP, answers: [...Array(96).fill(100), ...Array(4).fill(9000)] }).good, true);
});

/** Plays the whole search against a server that is good up to `limit`; `mood` can change single answers. */
function search(limit, mood = {}) {
  const history = [];
  for (let turn = 0; turn < 20; turn += 1) {
    const plan = nextStep(history, [25, 50, 100, 200]);
    if (plan.done) return { ...plan.done, tested: history.map(({ people }) => people) };
    history.push({ people: plan.people, good: mood[turn] ?? plan.people <= limit });
  }
  throw new Error("the search never ends");
}

test("the search climbs to the first bad step, tries the middle, and repeats the best", () => {
  assert.deepEqual(search(1000), { people: 200, atLeast: true, sure: true, tested: [25, 50, 100, 200] });
  assert.deepEqual(search(160), { people: 150, atLeast: false, sure: true, tested: [25, 50, 100, 200, 150, 150] });
  assert.deepEqual(search(110), { people: 100, atLeast: false, sure: true, tested: [25, 50, 100, 200, 150, 100] });
});

test("a repeat that fails gives the next lower good number, marked as not sure", () => {
  assert.deepEqual(search(160, { 5: false }), { people: 100, atLeast: false, sure: false, tested: [25, 50, 100, 200, 150, 150] });
  assert.deepEqual(search(110, { 5: false }), { people: 50, atLeast: false, sure: false, tested: [25, 50, 100, 200, 150, 100] });
});

test("a bad first step is tried once more", () => {
  assert.deepEqual(search(10), { people: 0, atLeast: false, sure: true, tested: [25, 25] });
  assert.deepEqual(search(10, { 1: true }), { people: 25, atLeast: false, sure: false, tested: [25, 25] });
});

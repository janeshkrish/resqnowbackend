// How many people can the server take at once? See docs/CAPACITY_TEST.md.
//   npm run test:capacity                                   its own server and test data on this computer
//   npm run test:capacity -- --target https://<test server> --i-am-sure-this-is-staging <test server>
import fs from "node:fs";
import path from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { setTimeout as wait } from "node:timers/promises";
import { parseArgs } from "node:util";
import { readyProblem, targetProblem } from "./capacity/safety.mjs";
import { LIMITS, judge, nextStep, percentile } from "./capacity/verdict.mjs";

const { values: options } = parseArgs({ options: {
  target: { type: "string" },
  "i-am-sure-this-is-staging": { type: "string", default: "" },
  accounts: { type: "string", default: "output/quality/capacity-accounts.json" },
  steps: { type: "string", default: "25,50,100,200,400,800,1600,3200" },
  seconds: { type: "string", default: "30" },
  technicians: { type: "string", default: "5000" },
  customers: { type: "string", default: "20000" },
  "server-cpus": { type: "string" },
  "server-memory": { type: "string" },
  copies: { type: "string", default: "1" },
  out: { type: "string" },
} });
const steps = options.steps.split(",").map(Number);
const seconds = Number(options.seconds);
if (!steps.length || steps.some((step, index) => !Number.isInteger(step) || step < 10 || step <= (steps[index - 1] ?? 0)) || !(seconds >= 5)) {
  console.error("--steps must be rising whole numbers from 10, and --seconds at least 5.");
  process.exit(2);
}
const refuse = (problem) => { console.error(`Not started. ${problem}`); process.exit(2); };

// The address is judged before anything is loaded or sent.
if (options.target !== undefined) {
  const problem = targetProblem(options.target, options["i-am-sure-this-is-staging"]);
  if (problem) refuse(problem);
}
const { Meter, closeConnections, send } = await import("./capacity/meter.mjs");

const RAMP_MS = 12_000;
const SETTLE_MS = 3000;
const LOW_MEMORY_MB = 500;
// This computer must keep up too, or it measures itself instead of the server.
const LOAD_MAKER_LATE_MS = 100;
const folder = path.resolve("output/quality");
fs.mkdirSync(folder, { recursive: true });
const started = Date.now();
const say = (line) => console.log(`[${String(Math.round((Date.now() - started) / 1000)).padStart(4)} s] ${line}`);
const freeMemoryMb = () => { try { return Number(/MemAvailable:\s+(\d+)/.exec(fs.readFileSync("/proc/meminfo", "utf8"))[1]) / 1024; } catch { return Infinity; } };

/** The people and the addresses to use: an own server here, or the test server after its last checks. */
async function prepare() {
  if (options.target === undefined) {
    const [{ startLocalServer }, { fillDatabase }] = await Promise.all([import("./capacity/localServer.mjs"), import("./capacity/testPeople.mjs")]);
    say("Starting an own server and database on this computer …");
    const local = await startLocalServer({ cpus: options["server-cpus"], copies: Number(options.copies), memoryMb: Number(options["server-memory"]) || null, logFile: path.join(folder, "capacity-server.log") });
    try {
      const accounts = await fillDatabase(local.connection, { technicians: Number(options.technicians), customers: Number(options.customers), bookings: Math.round(Number(options.customers) / 2), jwtSecret: local.jwtSecret, say });
      return { local, accounts, servers: local.urls };
    } catch (error) { await local.stop(); throw error; }
  }
  const server = new URL(options.target).origin;
  const ready = await send(server, "GET", "/ready", { read: true });
  const problem = readyProblem(ready.status, ready.body);
  if (problem) refuse(problem);
  let accounts;
  try { accounts = JSON.parse(fs.readFileSync(options.accounts, "utf8")); } catch { refuse(`There are no test people in ${options.accounts}. Run scripts/capacity-fill.mjs first.`); }
  // The people exist only in a database that capacity-fill.mjs accepted, so this server uses that database.
  const known = await send(server, "GET", "/api/service-requests?limit=1", { token: accounts.customers[0].token });
  if (known.status !== 200) refuse(`This server does not know the test people (it answered ${known.status}). Run scripts/capacity-fill.mjs again with this server's settings.`);
  return { accounts, servers: [server] };
}

const { local, accounts, servers } = await prepare();
const { Crowd } = await import("./capacity/people.mjs");
const meter = new Meter();
const crowd = new Crowd({ servers, accounts, meter });
const history = [];
const lateness = monitorEventLoopDelay({ resolution: 20 });
let interrupted = null;
let done = null;
const guard = setInterval(() => {
  if (local && freeMemoryMb() < LOW_MEMORY_MB) interrupted ??= "this computer ran low on memory";
  if (local && !local.alive()) interrupted ??= "the server stopped by itself";
}, 1000);
process.once("SIGINT", () => { interrupted ??= "you stopped it"; });

const emptyQuestion = async () => { const times = []; for (let i = 0; i < 7; i += 1) { const from = performance.now(); await send(servers[0], "GET", "/health"); times.push(performance.now() - from); } return percentile(times, 0.5); };
const time = (ms) => (ms === null ? "–" : `${(ms / 1000).toFixed(2)} s`);
const columns = (cells) => `| ${cells.map((cell, index) => String(cell).padEnd([7, 11, 11, 13, 7, 9, 9, 7, 4][index])).join(" | ")} |`;

/** After a step that was too much, the server first gets time to finish what is waiting. */
async function recover() {
  for (let tries = 0; tries < 20 && !interrupted; tries += 1) {
    const from = performance.now();
    if ((await send(servers[0], "GET", "/health")).status === 200 && performance.now() - from < 300) return;
    await wait(1000);
  }
}

async function measure(people) {
  const down = people < (history.at(-1)?.people ?? 0);
  if (history.at(-1)?.good === false) await recover();
  await crowd.resize(people, down ? 2000 : RAMP_MS);
  await wait(down ? 6000 : SETTLE_MS);
  const before = local && { usage: local.usage(), questions: await local.databaseQuestions(), at: performance.now() };
  lateness.enable();
  lateness.reset();
  meter.start();
  const end = Date.now() + seconds * 1000;
  while (Date.now() < end && !interrupted) await wait(250);
  const numbers = meter.stop();
  const lateMs = lateness.percentile(95) / 1e6 - 20;
  const verdict = judge(numbers);
  const step = { people, ...verdict, kinds: crowd.kinds(), requestsPerSecond: numbers.perSecond, bookingsPerMinute: numbers.bookingsPerMinute, bookings: numbers.bookings.length, liveMessages: numbers.live.length,
    firstOfferMs: numbers.firstOfferMs, loadMakerLateMs: Math.max(0, Math.round(lateMs)), slowest: numbers.slowest, most: numbers.most, problems: numbers.problems };
  if (before) {
    const passed = (performance.now() - before.at) / 1000;
    step.servers = local.usage().map((after, index) => ({ cpuPercent: Math.round(((after.all - before.usage[index].all) / passed) * 100),
      mainThreadPercent: Math.round(((after.main - before.usage[index].main) / passed) * 100), memoryMb: after.memoryMb }));
    step.databaseQuestionsPerSecond = Math.round((await local.databaseQuestions() - before.questions) / passed);
    step.freeMemoryMb = Math.round(freeMemoryMb());
  }
  if (step.loadMakerLateMs > LOAD_MAKER_LATE_MS) step.loadMakerTooSlow = true;
  return step;
}

try {
  const distance = await emptyQuestion();
  say(`An empty question takes ${Math.round(distance)} ms from here. Good means: 95 of 100 answers within ${LIMITS.answerMs / 1000} s, bookings and live messages within ${LIMITS.bookingMs / 1000} s, under ${LIMITS.errorShare * 100}% errors.`);
  console.log(columns(["People", "Answers", "Bookings", "Live messages", "Errors", "Questions", "Processor", "Memory", "Good"]));
  for (;;) {
    const plan = nextStep(history, steps);
    if (plan.done) { done = plan.done; break; }
    const step = await measure(plan.people);
    if (interrupted) break;
    const { servers: load } = step;
    console.log(columns([step.people, time(step.answerMs), time(step.bookingMs), time(step.liveMs), step.errorShare === null ? "–" : `${(step.errorShare * 100).toFixed(1)}%`, `${step.requestsPerSecond}/s`,
      load ? load.map(({ cpuPercent }) => `${cpuPercent}%`).join(" ") : "–", load ? load.map(({ memoryMb }) => `${memoryMb} MB`).join(" ") : "–", step.good ? "yes" : "NO"]));
    if (!step.good) console.log(`          ${step.reasons.join("; ")}`);
    if (!step.good && step.loadMakerTooSlow) { history.push(step); interrupted = "this computer could not make more load, so the bad step says nothing about the server"; break; }
    history.push(step);
  }

  const lastGood = history.filter((step) => step.good).reduce((most, { people }) => Math.max(most, people), 0);
  done ??= { people: lastGood, atLeast: true, sure: false };
  const at = history.findLast((step) => step.people === done.people);
  const result = { answer: done, interrupted, target: options.target ? new URL(options.target).host : "this computer", emptyQuestionMs: Math.round(distance), limits: LIMITS,
    settings: { seconds, technicians: Number(options.technicians), customers: Number(options.customers), serverCpus: options["server-cpus"] ?? null, serverMemoryMb: Number(options["server-memory"]) || null, copies: servers.length }, bookingsNotMade: crowd.skipped, history };
  const file = path.resolve(options.out || path.join(folder, `capacity-${new Date().toISOString().replace(/[:.]/g, "-")}.json`));
  fs.writeFileSync(file, `${JSON.stringify(result, null, 2)}\n`);
  console.log("");
  if (interrupted) say(`Stopped early: ${interrupted}.`);
  if (!done.people) say(`RESULT: the server is not good even with ${steps[0]} people at once.`);
  else say(`RESULT: ${done.atLeast ? "at least " : "about "}${done.people} people at once${at ? `, with ${at.bookingsPerMinute} bookings a minute` : ""}.${done.sure ? "" : " Not sure: run it again."}`);
  if (local) say("This is an estimate on this computer, not the number of the live system.");
  say(`All numbers: ${file}`);
} finally {
  clearInterval(guard);
  await crowd.close(local ? 0 : 60_000);
  closeConnections();
  await local?.stop();
}
process.exit(interrupted && !done?.people ? 1 : 0);

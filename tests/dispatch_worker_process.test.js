import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { assessDispatch, useDispatchWorkerProcess } from "../services/dispatchQueueService.js";
import { createDispatchWorkerProcess, dispatchWorkerMode } from "../services/dispatchWorkerProcess.js";

// LOAD-019: how the API looks after the matching process. The real processes: dispatch_worker_process_live.test.js.
const HEALTHY = { running: true, failedJobs: 0, lastFailedAt: 0 };

function fakeProcess() {
  const child = new EventEmitter();
  return Object.assign(child, { pid: 1, connected: true, killed: null, disconnect() { child.connected = false; child.emit("exit", 0, null); },
    kill(signal) { child.killed = signal; child.emit("exit", null, signal); } });
}

function setup(t, { inline = async () => false } = {}) {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 1_000_000 });
  for (const level of ["log", "error"]) t.mock.method(console, level, () => {});
  const started = [];
  const worker = createDispatchWorkerProcess({ launch: () => { const child = fakeProcess(); started.push(child); return child; }, startInline: inline });
  t.after(() => useDispatchWorkerProcess(() => null));
  const pass = async (ms) => { t.mock.timers.tick(ms); for (let i = 0; i < 5; i += 1) await Promise.resolve(); };
  return { worker, started, pass, last: () => started.at(-1) };
}

test("the settings: its own process by default, inline in tests, and DISPATCH_WORKER_EMBEDDED=false always means none here", (t) => {
  t.mock.method(console, "warn", () => {});
  assert.equal(dispatchWorkerMode({}), "process");
  assert.equal(dispatchWorkerMode({ NODE_ENV: "production" }), "process");
  assert.equal(dispatchWorkerMode({ NODE_ENV: "production", DISPATCH_WORKER_EMBEDDED: "true", DISPATCH_WORKER_MODE: "oops" }), "process");
  assert.equal(dispatchWorkerMode({ NODE_ENV: "test" }), "inline");
  assert.equal(dispatchWorkerMode({ DISPATCH_WORKER_MODE: "Inline" }), "inline");
  assert.equal(dispatchWorkerMode({ DISPATCH_WORKER_MODE: "off" }), "off");
  assert.equal(dispatchWorkerMode({ DISPATCH_WORKER_MODE: "process", DISPATCH_WORKER_EMBEDDED: "false" }), "off");
});

test("it is started again after growing waits, and only counts as running once it says so", async (t) => {
  const { worker, started, pass, last } = setup(t);
  worker.start();
  assert.deepEqual([worker.status().running, worker.status().coming, worker.status().restarting], [false, true, false]);
  last().emit("message", HEALTHY);
  assert.equal(worker.status().running, true);
  const waits = [1000, 2000, 4000, 8000, 16_000, 30_000, 30_000]; // Matching inside the API does not start here either.
  for (const [index, wait] of waits.entries()) {
    last().emit("exit", 1, null);
    await pass(0);
    assert.equal(worker.status().running, false);
    await pass(wait - 1);
    assert.equal(started.length, index + 1, `wait ${index + 1} is not over`);
    await pass(1);
    assert.equal(started.length, index + 2, `started again after ${wait} ms`);
  }
  assert.deepEqual([worker.status().coming, worker.status().restarting], [false, false], "after a minute, bookings no longer wait for it");
});

test("a process that is no longer heard from is replaced; one that ran well starts from a short wait again", async (t) => {
  const { worker, started, pass, last } = setup(t);
  worker.start();
  last().emit("message", { ...HEALTHY, failedJobs: 2, lastFailedAt: 5 });
  for (let i = 0; i < 20; i += 1) { await pass(5000); last().emit("message", { ...HEALTHY, failedJobs: 2, lastFailedAt: 5 }); }
  assert.equal(started.length, 1);
  await pass(30_000);
  assert.equal(started[0].killed, "SIGKILL");
  assert.equal(worker.status().restarting, true);
  await pass(1000);
  last().emit("message", { ...HEALTHY, failedJobs: 1, lastFailedAt: 0 });
  assert.equal(started.length, 2);
  assert.deepEqual([worker.status().failedJobs, worker.status().lastFailedAt], [3, 5], "failed jobs of the earlier process still count");
});

test("the API does the matching itself after four failures in a row, and starts no other process then", async (t) => {
  let inline = 0;
  const { worker, started, pass, last } = setup(t, { inline: async () => { inline += 1; return true; } });
  worker.start();
  for (const wait of [1000, 2000, 4000]) { last().emit("error", new Error("no memory")); last().emit("exit", 1, null); await pass(wait); }
  assert.deepEqual([started.length, inline], [4, 0]);
  last().emit("exit", 1, null);
  await pass(120_000);
  assert.deepEqual([started.length, inline], [4, 1]);
});

test("stopping ends the process, also while it waits to be started again", async (t) => {
  const { worker, started, pass, last } = setup(t);
  worker.start();
  last().emit("exit", null, "SIGKILL");
  await pass(0);
  await worker.stop();
  await pass(60_000);
  worker.start();
  assert.equal(started.length, 1);

  const other = createDispatchWorkerProcess({ launch: () => { const child = fakeProcess(); started.push(child); return child; } });
  other.start();
  await other.stop();
  assert.equal(last().connected, false);
  await pass(60_000);
  assert.equal(started.length, 2);
});

test("/ready: a process that is coming back is fine for a while, one that is gone is not", () => {
  const base = { sweep: { startedAt: 1, lastRunAt: 600_000 }, now: 600_000, expectWorker: true, workerRunning: false };
  const { ok, worker } = assessDispatch({ ...base, workerRestarting: true });
  assert.deepEqual({ ok, worker }, { ok: true, worker: "restarting" });
  assert.equal(assessDispatch(base).ok, false);
});

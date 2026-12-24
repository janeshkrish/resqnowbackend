import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";
import { recoverRecentPendingDispatchJobs, startDispatchQueueWorker, useDispatchWorkerProcess } from "./dispatchQueueService.js";

// LOAD-019: the API starts the matching worker as a process of its own, on another CPU core, so a
// burst of bookings never holds up the other requests. The API watches it and starts it again.

const SCRIPT = fileURLToPath(new URL("../workers/dispatchWorker.js", import.meta.url));
export const HEARTBEAT_MS = 5_000;
const SILENT_MS = 30_000; // Not heard from for this long: it hangs, and is replaced.
const START_MS = 60_000; // The longest a start may take.
const STEADY_MS = 60_000; // Ran this long: earlier failures no longer count.
const BACK_SOON_MS = 60_000; // After this long without a worker, bookings no longer wait for it.
const FAILURES_BEFORE_INLINE = 4;

/**
 * Where matching runs: "process" (own process, the default), "inline" (inside the API, as before) or
 * "off" (a separate service does it). Tests use "inline" unless they ask: a second process for every
 * test server would only cost time and memory.
 */
export function dispatchWorkerMode(env = process.env) {
  if (["0", "false", "no", "off"].includes(String(env.DISPATCH_WORKER_EMBEDDED || "").trim().toLowerCase())) return "off";
  const mode = String(env.DISPATCH_WORKER_MODE || "").trim().toLowerCase();
  if (["process", "inline", "off"].includes(mode)) return mode;
  if (mode) console.warn(`[Dispatch Worker] DISPATCH_WORKER_MODE=${mode} is not process, inline or off; using the default.`);
  return env.NODE_ENV === "test" ? "inline" : "process";
}

export async function startInlineDispatchWorker() {
  if (!(await startDispatchQueueWorker())) return false;
  await recoverRecentPendingDispatchJobs()
    .then((recovery) => console.log("[Dispatch Queue] Startup recovery:", recovery))
    .catch((error) => console.error("[Dispatch Queue] Startup recovery failed:", error?.message || error));
  return true;
}

export function createDispatchWorkerProcess({ launch = () => fork(SCRIPT), startInline = startInlineDispatchWorker } = {}) {
  let child = null;
  let restart = null;
  let running = false;
  let stopping = false;
  let hasRun = false;
  let failures = 0;
  let heardAt = 0; // Last sign of life of any worker process; the start counts as one.
  let failed = { before: 0, now: 0, lastAt: 0 };

  function begin() {
    const current = launch();
    const startedAt = Date.now();
    let readyAt = 0;
    let over = false;
    child = current;
    const watch = setInterval(() => {
      if (Date.now() - (readyAt ? heardAt : startedAt) < (readyAt ? SILENT_MS : START_MS)) return;
      console.error(`[Dispatch Worker] Process ${current.pid} does not answer; replacing it.`);
      current.kill("SIGKILL");
    }, HEARTBEAT_MS);
    watch.unref();

    current.on("message", ({ failedJobs, lastFailedAt }) => {
      if (over) return;
      heardAt = Date.now();
      if (!readyAt) console.log(`[Dispatch Worker] Process ${current.pid} runs the matching.`);
      readyAt ||= heardAt;
      running = hasRun = true;
      failed = { ...failed, now: failedJobs, lastAt: Math.max(failed.lastAt, lastFailedAt) };
    });
    const ended = (why) => {
      if (over) return;
      over = true;
      clearInterval(watch);
      child = null;
      running = false;
      failed = { ...failed, before: failed.before + failed.now, now: 0 };
      if (readyAt && Date.now() - readyAt >= STEADY_MS) failures = 0;
      failures += 1;
      if (!stopping) void replace(why);
    };
    current.once("exit", (code, signal) => ended(signal || `code ${code}`));
    current.once("error", (error) => ended(error.message));
  }

  async function replace(why) {
    console.error(`[Dispatch Worker] The process stopped (${why}), ${failures} in a row.`);
    if (failures >= FAILURES_BEFORE_INLINE && await startInline().catch(() => false)) {
      console.error("[Dispatch Worker] Matching now runs INSIDE the API, until the server is started again: its own process keeps stopping. See the lines above for the reason.");
      return;
    }
    if (stopping) return;
    const wait = Math.min(30_000, 1000 * 2 ** (failures - 1));
    console.log(`[Dispatch Worker] Starting it again in ${wait / 1000} s.`);
    restart = setTimeout(begin, wait);
  }

  return {
    start() {
      if (stopping || child) return;
      heardAt = Date.now();
      useDispatchWorkerProcess(this.status);
      begin();
    },
    status() {
      const coming = !stopping && (running || Date.now() - heardAt < BACK_SOON_MS);
      return { running, coming, restarting: coming && hasRun && !running, failedJobs: failed.before + failed.now, lastFailedAt: failed.lastAt };
    },
    /** Resolves when no worker process is left. It finishes the bookings in hand first, within 8 seconds. */
    async stop() {
      stopping = true;
      clearTimeout(restart);
      const current = child;
      if (!current) return;
      const gone = new Promise((resolve) => current.once("exit", resolve));
      if (current.connected) current.disconnect();
      const timer = setTimeout(() => current.kill("SIGKILL"), 8_000);
      await gone;
      clearTimeout(timer);
    },
  };
}

import os from "node:os";
import { Worker } from "node:worker_threads";
import bcrypt from "bcryptjs";

// Password checks are slow on purpose (about 60 ms of pure computing each). Done in the main thread, a
// rush of log-ins made everybody else's screens wait (T-23), so they run in background threads.
// Same bcrypt hashes as before: stored passwords keep working.

const cores = () => (typeof os.availableParallelism === "function" ? os.availableParallelism() : os.cpus().length);
/** One thread less than the computer has cores, so the server itself always has room; at most four. */
export const passwordThreads = (env = process.env, available = cores()) => {
  const wanted = Number.parseInt(env.PASSWORD_THREADS, 10);
  if (Number.isInteger(wanted) && wanted >= 0) return Math.min(wanted, 16);
  return Math.min(4, Math.max(1, available - 1));
};

export function createPasswordHasher({
  threads = passwordThreads(),
  start = () => new Worker(new URL("./passwordWorker.js", import.meta.url)),
  inline = bcrypt,
  onError = (error) => console.error("[Passwords] Background thread failed:", error?.message || error),
} = {}) {
  const workers = new Set();
  const waiting = [];
  let nextId = 0;

  const run = (job) => (job.kind === "hash" ? inline.hash(job.value, job.against) : inline.compare(job.value, job.against));
  /** Without a background thread the check still has to be done: slower for others, never refused. */
  const runHere = (job) => run(job).then(job.resolve, job.reject);

  function startWorker() {
    const worker = { thread: start(), job: null };
    // An idle thread must not keep a finished script or test running; a busy one must.
    worker.thread.unref();
    worker.thread.on("message", ({ id, result, error }) => {
      const job = worker.job;
      if (!job || job.id !== id) return;
      worker.job = null;
      worker.thread.unref();
      if (error) job.reject(new Error(error));
      else job.resolve(result);
      give();
    });
    const lost = (error) => {
      if (!workers.delete(worker)) return;
      if (error) onError(error);
      const job = worker.job;
      worker.job = null;
      if (job) runHere(job);
      give();
    };
    worker.thread.on("error", lost);
    worker.thread.on("exit", () => lost(null));
    workers.add(worker);
    return worker;
  }

  function give() {
    while (waiting.length) {
      let worker = [...workers].find((entry) => !entry.job);
      if (!worker && workers.size < threads) {
        try { worker = startWorker(); } catch (error) { onError(error); }
      }
      if (!worker) {
        if (workers.size) return; // every thread is busy: the next one that is free takes it
        for (const job of waiting.splice(0)) runHere(job);
        return;
      }
      const job = waiting.shift();
      worker.job = job;
      worker.thread.ref();
      worker.thread.postMessage({ id: job.id, kind: job.kind, value: job.value, against: job.against });
    }
  }

  const ask = (kind, value, against) => new Promise((resolve, reject) => {
    if (typeof value !== "string" || (kind === "hash" ? !Number.isInteger(against) : typeof against !== "string")) {
      reject(new TypeError(kind === "hash" ? "A password and a cost are needed." : "A password and a hash are needed."));
      return;
    }
    waiting.push({ id: ++nextId, kind, value, against, resolve, reject });
    give();
  });

  return {
    hash: (password, cost) => ask("hash", password, cost),
    compare: (password, hash) => ask("compare", password, hash),
    stats: () => ({ threads: workers.size, busy: [...workers].filter((entry) => entry.job).length, waiting: waiting.length }),
    stop: () => Promise.all([...workers].map((entry) => { workers.delete(entry); return entry.thread.terminate(); })),
  };
}

/** The server's one password checker. Everything that hashes or compares a password uses it. */
export default createPasswordHasher();

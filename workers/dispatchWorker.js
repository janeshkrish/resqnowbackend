import "../loadEnv.js";

import { validateEnvironmentOrThrow, logEnvironmentSummary } from "../config/envValidation.js";
import { closePool, getPool } from "../db.js";
import { assertUuidSchema } from "../models/persistence.js";
import {
  dispatchWorkerHealth,
  recoverRecentPendingDispatchJobs,
  startDispatchQueueWorker,
  stopDispatchQueueWorker,
} from "../services/dispatchQueueService.js";
import { HEARTBEAT_MS } from "../services/dispatchWorkerProcess.js";
import { closeLiveTrackingRuntime, getLiveTrackingRuntime } from "../services/liveTrackingRuntime.js";
import { enableRequestEvents } from "../services/requestEvents.js";
import { socketService } from "../services/socket.js";

// Matching in a process of its own (LOAD-019). The API starts it, or it is a separate service.

const startedByApi = Boolean(process.send);
let shuttingDown = false;
let heartbeat;

async function shutdown(reason, code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[Dispatch Worker] Stopping: ${reason}.`);
  clearInterval(heartbeat);
  // Whatever hangs, this process ends. A job cut short is taken over by the next worker.
  setTimeout(() => process.exit(1), 7_000).unref();
  await stopDispatchQueueWorker();
  await socketService.pushesSent();
  await closeLiveTrackingRuntime();
  await closePool();
  process.exit(code);
}

process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("unhandledRejection", (reason) => {
  console.error("[Dispatch Worker] Unhandled rejection:", reason);
});
process.on("uncaughtException", (error) => {
  console.error("[Dispatch Worker] Uncaught exception:", error?.stack || error);
});

/** Tells the API that matching runs. It replaces a process it no longer hears from. */
function sayAlive() {
  const health = dispatchWorkerHealth();
  if (health.running && process.connected) process.send(health, () => {});
}

async function main() {
  // The channel closes when the API stops or dies: then this process must not stay behind.
  if (startedByApi) {
    process.once("disconnect", () => void shutdown("the API stopped"));
    if (!process.connected) return shutdown("the API stopped");
  }
  validateEnvironmentOrThrow();
  if (!startedByApi) logEnvironmentSummary();
  // A small pool of its own: the API's setting is for a whole server.
  process.env.DB_POOL_SIZE = String(Math.max(1, Number.parseInt(process.env.DISPATCH_WORKER_DB_POOL_SIZE, 10) || 10));

  await assertUuidSchema(await getPool());
  socketService.startSending({ socketAdapter: getLiveTrackingRuntime().socketAdapter });
  enableRequestEvents();
  const started = await startDispatchQueueWorker();
  if (!started) {
    throw new Error("Dispatch queue worker failed to start.");
  }
  if (startedByApi) {
    sayAlive();
    heartbeat = setInterval(sayAlive, HEARTBEAT_MS);
  }

  const recovery = await recoverRecentPendingDispatchJobs();
  console.log("[Dispatch Worker] Startup recovery:", recovery);
  console.log(`[Dispatch Worker] Running. pid=${process.pid}`);
}

main().catch(async (error) => {
  console.error("[Dispatch Worker] Fatal startup error:", error?.stack || error);
  await shutdown("it could not start", 1);
});

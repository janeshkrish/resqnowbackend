import { getPool as businessPool } from "../db.js";
import { migrateAppAnalytics } from "../models/migrations/appAnalyticsMigration.js";

/**
 * The four analytics tables, created the first time they are needed. They only add: nothing existing changes, and
 * running it again does nothing. Before this they came from a script someone had to remember to run by hand, so
 * switching analytics on gave an error on every report and on the admin page.
 */
export function createAppAnalyticsSchema({ getPool = businessPool, migrate = migrateAppAnalytics, now = Date.now, warn = console.warn, retryMs = 60_000 } = {}) {
  let state = "preparing", pending = null, failedAt = -Infinity;
  return {
    get state() { return state; },
    /** True once the tables are there. Never throws, and after a failure waits a little before trying again. */
    prepare() {
      if (state === "ready") return Promise.resolve(true);
      if (pending) return pending;
      if (now() - failedAt < retryMs) return Promise.resolve(false);
      pending = (async () => {
        try {
          await migrate({ pool: await getPool(), mode: "apply" });
          state = "ready";
          return true;
        } catch (error) {
          state = "failed";
          failedAt = now();
          warn(`[App analytics] The tables could not be prepared (${error?.code || error?.message || "unknown"}); trying again in ${retryMs / 1000} s.`);
          return false;
        } finally {
          pending = null;
        }
      })();
      return pending;
    },
  };
}

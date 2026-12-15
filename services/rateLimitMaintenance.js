import { getPool } from "../db.js";

// Old login-attempt and password-recovery counters (launch checklist #34). The longest window
// using recovery_rate_limits is one day (technician password help), so a row untouched for two
// days counts nothing any more.
const BATCH = 5000;

export async function purgeOldRateLimits({ poolLike } = {}) {
  const pool = poolLike || (await getPool());
  const [result] = await pool.query(
    `DELETE FROM recovery_rate_limits
      WHERE COALESCE(last_request_at, window_started_at) < UTC_TIMESTAMP(3) - INTERVAL 2 DAY
      LIMIT ${BATCH}`
  );
  return Number(result?.affectedRows) || 0;
}

/** Runs the clean-up a minute after start-up, then every six hours; one run at a time. */
export function startRateLimitMaintenance({ intervalMs = 6 * 3600000, purge = purgeOldRateLimits, enabled = () => true } = {}) {
  let inFlight = false;
  async function runNow() {
    if (!enabled() || inFlight) return 0;
    inFlight = true;
    let total = 0;
    try {
      let deleted;
      do {
        deleted = await purge();
        total += deleted;
      } while (deleted === BATCH);
    } catch (err) {
      console.warn("[RateLimitMaintenance] Cleanup warning:", err?.message || err);
    } finally {
      inFlight = false;
    }
    return total;
  }
  const first = setTimeout(() => void runNow(), 60000);
  first.unref?.();
  const timer = setInterval(() => void runNow(), intervalMs);
  timer.unref?.();
  return { runNow, stop: () => { clearTimeout(first); clearInterval(timer); } };
}

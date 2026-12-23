import { getPool } from "../db.js";
import { startRateLimitMaintenance } from "./rateLimitMaintenance.js";

// The saved path of every job (technician_location_history) grew for ever (LOAD-026). Points older than
// LOCATION_HISTORY_DAYS are removed; the default is 90, the least is 30, and 0 keeps everything.
const BATCH = 5000;

export function locationHistoryDays(value = process.env.LOCATION_HISTORY_DAYS) {
  const days = String(value ?? "").trim() === "" ? 90 : Number(value);
  if (!Number.isInteger(days) || days < 0) return 90;
  return days === 0 ? 0 : Math.max(30, days);
}

export async function purgeOldLocations({ poolLike, days = locationHistoryDays() } = {}) {
  if (!days) return 0;
  const pool = poolLike || (await getPool());
  const [result] = await pool.query(`DELETE FROM technician_location_history WHERE captured_at < NOW() - INTERVAL ${days} DAY LIMIT ${BATCH}`);
  return Number(result?.affectedRows) || 0;
}

export const startLocationHistoryMaintenance = () => startRateLimitMaintenance({ purge: purgeOldLocations });

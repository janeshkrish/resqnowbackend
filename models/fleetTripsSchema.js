import { TABLES } from "./schema/index.js";
import { getPool } from "../db.js";

// On: the owner's drivers do the jobs, so the account may hold one job per ready driver.
const TECHNICIAN_COLUMNS = {
  fleet_dispatch: "TINYINT(1) NOT NULL DEFAULT 0",
};

let ready = null;

/** Adds the trips table and the fleet switch. Only adds; nothing existing changes. Safe to call on every use. */
export function ensureFleetTripsSchema({ getPool: pool = getPool } = {}) {
  ready ||= (async () => {
    const connection = await pool();
    await connection.execute(TABLES.fleet_trips);
    for (const [column, definition] of Object.entries(TECHNICIAN_COLUMNS)) {
      const [rows] = await connection.query(
        "SELECT COLUMN_NAME FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'technicians' AND column_name = ?",
        [column]
      );
      if (rows.length) continue;
      try { await connection.execute(`ALTER TABLE technicians ADD COLUMN ${column} ${definition}`); }
      catch (failure) { if (failure.code !== "ER_DUP_FIELDNAME") throw failure; }
    }
  })().catch((error) => {
    ready = null;
    throw error;
  });
  return ready;
}

/** For tests: forget that the schema was made. */
export function resetFleetTripsSchema() { ready = null; }

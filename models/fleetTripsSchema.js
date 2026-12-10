import { getPool } from "../db.js";

// A fleet owner's driver carries one job at a time on a trip pass: a link that needs no login.
// Only a hash of the link's secret is kept, so the table never holds a usable link.
export const FLEET_TRIPS_TABLE = `
CREATE TABLE IF NOT EXISTS fleet_trips (
  id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL PRIMARY KEY,
  request_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  technician_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  member_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  vehicle_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  token_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'active',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  opened_at DATETIME(3) NULL,
  last_location_at DATETIME(3) NULL,
  quiet_alerted_at DATETIME(3) NULL,
  expires_at DATETIME(3) NOT NULL,
  ended_at DATETIME(3) NULL,
  end_reason VARCHAR(32) NULL,
  UNIQUE KEY uniq_fleet_trips_token (token_hash),
  INDEX idx_fleet_trips_request (request_id, status),
  INDEX idx_fleet_trips_owner (technician_id, status),
  INDEX idx_fleet_trips_member (member_id, status),
  INDEX idx_fleet_trips_vehicle (vehicle_id, status)
)
`.trim();

// On: the owner's drivers do the jobs, so the account may hold one job per ready driver.
const TECHNICIAN_COLUMNS = {
  fleet_dispatch: "TINYINT(1) NOT NULL DEFAULT 0",
};

let ready = null;

/** Adds the trips table and the fleet switch. Only adds; nothing existing changes. Safe to call on every use. */
export function ensureFleetTripsSchema({ getPool: pool = getPool } = {}) {
  ready ||= (async () => {
    const connection = await pool();
    await connection.execute(FLEET_TRIPS_TABLE);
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

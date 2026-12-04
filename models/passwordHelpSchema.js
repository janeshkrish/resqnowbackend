import { TABLES } from "./schema/index.js";
import { getPool } from "../db.js";

// Two technician columns: a temporary password must be replaced at the next login, and stops working after a day.
const TECHNICIAN_COLUMNS = {
  password_must_change: "TINYINT(1) NOT NULL DEFAULT 0",
  password_temp_expires_at: "DATETIME(3) NULL",
};

let ready = null;

/** Adds the password-help table and columns. Only adds; nothing existing changes. Safe to call on every use. */
export function ensurePasswordHelpSchema({ getPool: pool = getPool } = {}) {
  ready ||= (async () => {
    const connection = await pool();
    await connection.execute(TABLES.technician_password_requests);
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
export function resetPasswordHelpSchema() { ready = null; }

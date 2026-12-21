import { getPool } from "../db.js";
import { TABLES } from "./schema/index.js";

let ready = null;

/** Creates the join requests table. It only adds; nothing existing changes. */
export function ensureJoinRequestSchema({ getPool: pool = getPool } = {}) {
  ready ||= (async () => {
    await (await pool()).execute(TABLES.technician_join_requests);
  })().catch((error) => {
    ready = null;
    throw error;
  });
  return ready;
}

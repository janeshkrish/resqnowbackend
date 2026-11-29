import { TABLES } from "./schema/index.js";
import * as coverage from "./schema/coverage.js";
import { getPool } from "../db.js";

export const COVERAGE_TABLES = Object.keys(coverage);
let ready = null;

/** Creates the coverage tables the first time an admin opens the feature. They only add; nothing existing changes. */
export function ensureCoverageSchema({ getPool: pool = getPool } = {}) {
  ready ||= (async () => {
    const connection = await pool();
    for (const table of COVERAGE_TABLES) await connection.execute(TABLES[table]);
  })().catch((error) => {
    ready = null;
    throw error;
  });
  return ready;
}

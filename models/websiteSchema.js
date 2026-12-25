import { getPool } from "../db.js";
import { TABLES } from "./schema/index.js";

let ready = null;

/** Creates the website settings table. It only adds; nothing existing changes. */
export function ensureWebsiteSchema({ getPool: pool = getPool } = {}) {
  ready ||= (async () => {
    await (await pool()).execute(TABLES.website_settings);
  })().catch((error) => {
    ready = null;
    throw error;
  });
  return ready;
}

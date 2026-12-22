import { getPool } from "../db.js";
import { TABLES } from "./schema/index.js";

let ready = null;

/** Creates the two "Help Thozhan learn" tables. It only adds; nothing existing changes. */
export function ensureVoiceLearningSchema({ getPool: pool = getPool } = {}) {
  ready ||= (async () => {
    const db = await pool();
    await db.execute(TABLES.voice_learning_consents);
    await db.execute(TABLES.voice_learning_conversations);
  })().catch((error) => {
    ready = null;
    throw error;
  });
  return ready;
}

// "Help Thozhan learn": on unless the customer turns it off, and only from an app that has first shown them the notice
// (components/voice/LearnNotice.tsx in the website). While it is on, a finished conversation is saved as
// what was said, what Thozhan read in it and what the customer finally sent: the lesson a later model learns from.
//   - names, numbers and places are taken out first (services/voiceScrub.js), and drop points and landmarks never come here
//   - text only: no sound reaches this server
//   - turning it off deletes everything saved, and anything older than 12 months is deleted every day
import * as db from "../db.js";
import { ensureVoiceLearningSchema } from "../models/voiceLearningSchema.js";
import { scrubSpeech } from "./voiceScrub.js";

/**
 * The wording of the notice. An app sends the version it shows. Change it together with the website's when the wording
 * changes: an app that still shows older wording then shares nothing for customers who have not chosen for themselves.
 */
export const LEARNING_POLICY_VERSION = "2026-12-23";
/** Older wording for the same use of the same words: a customer's own yes to it still stands. */
const SAME_USE = new Set([LEARNING_POLICY_VERSION, "2026-12-22"]);
export const KEEP_MONTHS = 12;
const MAX_TURNS = 40;
/** One account can't fill the collection, by accident or to teach Thozhan something wrong. */
const MAX_CONVERSATIONS = 200;
const PURGE_BATCH = 1000;
const ID = /^[a-z0-9_:.-]{1,60}$/i;
const KEY = /^[a-z0-9-]{16,40}$/i;
const RESULTS = new Set(["understood", "ai", "missed", "question", "danger", "tap"]);
/** What is said at these steps is an address, so the words themselves are never kept. */
const PLACE_STEPS = new Set(["drop", "landmark", "location"]);

export class VoiceLearningError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

const id = (value) => { const text = String(value ?? ""); return ID.test(text) ? text : null; };
/** The form's own ids only, never free text. */
function answers(raw) {
  const out = {};
  for (const [key, value] of Object.entries(raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}).slice(0, 20)) {
    if (!id(key) || key === "__proto__") continue;
    const values = (Array.isArray(value) ? value : [value]).map(id).filter(Boolean).slice(0, 8);
    if (values.length) out[key] = Array.isArray(value) ? values : values[0];
  }
  return out;
}
const reading = (raw) => ({ service: id(raw?.service), family: id(raw?.family), answers: answers(raw?.answers) });

export function cleanConversation(body, names = []) {
  const key = String(body?.key ?? "");
  if (!KEY.test(key)) throw new VoiceLearningError("A conversation key is required.");
  const turns = (Array.isArray(body?.turns) ? body.turns : []).slice(0, MAX_TURNS).map((turn) => {
    const asked = id(turn?.asked);
    const result = RESULTS.has(turn?.result) ? turn.result : null;
    if (!result) return null;
    const kept = result !== "tap" && !PLACE_STEPS.has(asked);
    const said = kept ? scrubSpeech(turn.said, { names }) : "";
    const heardAs = kept && turn.heardAs ? scrubSpeech(turn.heardAs, { names }) : "";
    const value = PLACE_STEPS.has(asked) || asked === "name" ? [] : (Array.isArray(turn.value) ? turn.value : [turn.value]).map(id).filter(Boolean).slice(0, 8);
    return {
      asked, via: ["voice", "typed", "tap"].includes(turn.via) ? turn.via : "typed", lang: ["en", "tg", "ta"].includes(turn.lang) ? turn.lang : null, result,
      ...(said ? { said } : {}), ...(heardAs && heardAs !== said ? { heardAs } : {}), ...(value.length ? { value } : {}),
    };
  }).filter(Boolean);
  const sentences = turns.filter((turn) => turn.said).length;
  if (!sentences) throw new VoiceLearningError("There is nothing to learn from.");
  return { key, outcome: body?.outcome === "form" ? "form" : "left", sentences, turns, understood: reading(body?.understood) };
}

export function createVoiceLearning({ getPool = db.getPool, ensureSchema = () => ensureVoiceLearningSchema({ getPool }), enabled = () => String(process.env.VOICE_LEARNING || "on").toLowerCase() !== "off", now = () => new Date() } = {}) {
  const ready = async () => { await ensureSchema(); return getPool(); };
  /** Their own no always counts, whatever the wording was. Without a choice it is on, once the app shows today's notice. */
  const isOn = (row, shown) => {
    if (row && !Number(row.is_on)) return false;
    return shown === LEARNING_POLICY_VERSION || Boolean(row && SAME_USE.has(row.policy_version));
  };
  /** One customer's choice and savings go one after the other, also when no choice is stored yet. */
  const lockCustomer = async (conn, userId) => (await conn.execute("SELECT full_name FROM users WHERE id = ? FOR UPDATE", [userId]))[0][0];

  async function inTransaction(work) {
    const conn = await (await ready()).getConnection();
    try {
      await conn.beginTransaction();
      const result = await work(conn);
      await conn.commit();
      return result;
    } catch (error) {
      await conn.rollback().catch(() => {});
      throw error;
    } finally { conn.release(); }
  }

  const service = {
    enabled,

    /** `shown`: the wording this app shows; left out by apps from before it was on by default. */
    async status(userId, shown) {
      const pool = await ready();
      const [[consent]] = await pool.execute("SELECT is_on, policy_version FROM voice_learning_consents WHERE user_id = ?", [userId]);
      const [[count]] = await pool.execute("SELECT COALESCE(SUM(sentences), 0) AS saved FROM voice_learning_conversations WHERE user_id = ?", [userId]);
      // Switched off on the server: nothing new is saved, but what is there can still be seen and deleted.
      const available = enabled();
      return { available, on: available && isOn(consent, shown), chosen: Boolean(consent), saved: Number(count?.saved) || 0, policyVersion: LEARNING_POLICY_VERSION, keepMonths: KEEP_MONTHS };
    },

    /** On: from now on. Off: stops, and everything saved is deleted with it. */
    async choose(userId, on, policyVersion) {
      if (typeof on !== "boolean") throw new VoiceLearningError("Choose on or off.");
      if (on && !enabled()) throw new VoiceLearningError("This is not available right now.", 503);
      // An old app must not say yes to wording it never showed.
      if (on && policyVersion !== LEARNING_POLICY_VERSION) throw new VoiceLearningError("Please update the app and choose again.", 409);
      await inTransaction(async (conn) => {
        await lockCustomer(conn, userId);
        await conn.execute(
          `INSERT INTO voice_learning_consents (user_id, is_on, policy_version, changed_at) VALUES (?, ?, ?, ?)
           ON DUPLICATE KEY UPDATE is_on = VALUES(is_on), policy_version = VALUES(policy_version), changed_at = VALUES(changed_at)`,
          [userId, on ? 1 : 0, LEARNING_POLICY_VERSION, now()]);
        if (!on) await conn.execute("DELETE FROM voice_learning_conversations WHERE user_id = ?", [userId]);
      });
      return service.status(userId, policyVersion);
    },

    async forget(userId, shown) {
      await (await ready()).execute("DELETE FROM voice_learning_conversations WHERE user_id = ?", [userId]);
      return service.status(userId, shown);
    },

    /** Saves one conversation, only if this customer's switch is on at this moment. */
    async save(userId, body) {
      if (!enabled()) return { saved: false };
      return inTransaction(async (conn) => {
        // Locked, so turning it off at the same moment can't leave a conversation behind.
        const user = await lockCustomer(conn, userId);
        const [[consent]] = await conn.execute("SELECT is_on, policy_version FROM voice_learning_consents WHERE user_id = ? FOR UPDATE", [userId]);
        if (!user || !isOn(consent, body?.policyVersion)) return { saved: false };
        const talk = cleanConversation(body, [user.full_name]);
        const [[count]] = await conn.execute("SELECT COUNT(*) AS n FROM voice_learning_conversations WHERE user_id = ?", [userId]);
        if (Number(count?.n) >= MAX_CONVERSATIONS) return { saved: false };
        await conn.execute(
          `INSERT INTO voice_learning_conversations (user_id, client_key, policy_version, outcome, sentences, turns, understood, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON DUPLICATE KEY UPDATE client_key = client_key`,
          [userId, talk.key, LEARNING_POLICY_VERSION, talk.outcome, talk.sentences, JSON.stringify(talk.turns), JSON.stringify(talk.understood), now()]);
        return { saved: true };
      });
    },

    /** What the customer finally sent, after checking the form: the right answer for that conversation. */
    async confirm(userId, key, body) {
      if (!enabled()) return { saved: false };
      if (!KEY.test(String(key))) throw new VoiceLearningError("A conversation key is required.");
      const [result] = await (await ready()).execute(
        "UPDATE voice_learning_conversations SET confirmed = ? WHERE user_id = ? AND client_key = ?", [JSON.stringify(reading(body)), userId, key]);
      return { saved: Number(result?.affectedRows) > 0 };
    },

    async purge() {
      let total = 0, deleted;
      do {
        const [result] = await (await ready()).query(`DELETE FROM voice_learning_conversations WHERE created_at < UTC_TIMESTAMP(3) - INTERVAL ${KEEP_MONTHS} MONTH LIMIT ${PURGE_BATCH}`);
        deleted = Number(result?.affectedRows) || 0;
        total += deleted;
      } while (deleted === PURGE_BATCH);
      return total;
    },
  };
  return service;
}

export const voiceLearning = createVoiceLearning();

/** Deletes what is older than 12 months: two minutes after start-up, then once a day, even when collecting is switched off. */
export function startVoiceLearningMaintenance({ purge = () => voiceLearning.purge(), intervalMs = 24 * 3600000, firstMs = 120000 } = {}) {
  const run = () => Promise.resolve().then(purge).catch((error) => console.warn("[voice] learning clean-up failed:", error?.message || error));
  const first = setTimeout(run, firstMs);
  const timer = setInterval(run, intervalMs);
  first.unref?.(); timer.unref?.();
  return { run, stop: () => { clearTimeout(first); clearInterval(timer); } };
}

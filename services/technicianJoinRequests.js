import crypto from "node:crypto";
import { iso, parseJson, rows } from "./coverage/store.js";
import { SERVICE_DOMAINS } from "./serviceNormalization.js";
import { findTechniciansByPhone, loginPhone } from "./technicianLoginPhone.js";

// "Ask ResQNow to call me", on the technician sign-up page.
// 1. Someone who wants to join leaves a name, a number, their services and where they work.
// 2. The office sees them in Applications, calls them, and selects or rejects them.
// 3. Whoever is selected is sent the full form. Only that form makes a technician, and the office approves it
//    as before: these four details have no password, prices or documents, so they can never take a job.
// The page gives every number the same answer, so it cannot tell who is already with us.

const DAY = 24 * 60 * 60;
/** Decided requests are deleted after this; the ones still waiting or selected are kept. */
export const KEEP_DECIDED_DAYS = 180;
const LANGUAGES = ["en", "ta", "hi"];
const DECISIONS = { select: "selected", reject: "rejected" };

const failure = (message, statusCode) => Object.assign(new Error(message), { statusCode });
const text = (value, max) => (typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, max) : "");
const digest = (value) => crypto.createHash("sha256").update(`join-request:${value}`).digest("hex");
const list = (value) => { const parsed = parseJson(value, []); return Array.isArray(parsed) ? parsed.map(String) : []; };

function pointOf(lat, lng) {
  if (lat == null || lng == null || lat === "" || lng === "") return null;
  const point = { lat: Number(lat), lng: Number(lng) };
  return Number.isFinite(point.lat) && Number.isFinite(point.lng) && Math.abs(point.lat) <= 90 && Math.abs(point.lng) <= 180 ? point : null;
}

function readRequest(body) {
  const from = body && typeof body === "object" ? body : {};
  const name = text(from.name, 80);
  if (!name) throw failure("Enter your name.", 400);
  const phone = loginPhone(from.phone);
  if (!/^[6-9]\d{9}$/.test(phone)) throw failure("Enter your 10-digit mobile number.", 400);
  const services = [...new Set((Array.isArray(from.services) ? from.services : []).filter((item) => SERVICE_DOMAINS.includes(item)))];
  if (!services.length) throw failure("Choose at least one service.", 400);
  const area = text(from.area, 160), point = pointOf(from.lat, from.lng);
  if (!area && !point) throw failure("Tell us where you work.", 400);
  return { name, phone, services, area: area || null, point, language: LANGUAGES.includes(from.language) ? from.language : null };
}

const shape = (row, technician = null) => ({
  id: String(row.id), name: row.name, phone: row.phone, services: list(row.services), area: row.area || null,
  lat: row.latitude == null ? null : Number(row.latitude), lng: row.longitude == null ? null : Number(row.longitude),
  language: row.language || null, status: row.status, note: row.note || null, askedCount: Number(row.asked_count) || 1,
  askedAt: iso(row.asked_at), decidedAt: iso(row.decided_at), decidedBy: row.decided_by || null,
  // The number is already on the technicians list, so the office should look at that record first.
  technician: technician ? { id: String(technician.id), name: technician.name, status: String(technician.status || "pending").toLowerCase() } : null,
});

/** How many people are waiting, and who has waited longest. None when the table is not there yet. */
export async function waitingJoinRequests(pool) {
  const found = await rows(pool, "SELECT id, name, asked_at FROM technician_join_requests WHERE status = 'waiting' ORDER BY asked_at ASC");
  return { count: found.length, oldest: found[0] ? { id: String(found[0].id), name: found[0].name, since: iso(found[0].asked_at) } : null };
}

export function createTechnicianJoinRequests({ getPool, ensureSchema = async () => {}, limiter = null, notify = async () => {}, now = () => Date.now(), onError = () => {} }) {
  const take = async (key, max, seconds) => (limiter ? limiter.take(digest(key), max, seconds) : true);

  /** Saves the request. True when the office has something new to look at. */
  async function save(pool, asked) {
    const at = new Date(now());
    const details = [asked.name, JSON.stringify(asked.services), asked.area, asked.point?.lat ?? null, asked.point?.lng ?? null, asked.language, at];
    const [known] = await rows(pool, "SELECT id, status FROM technician_join_requests WHERE phone = ? LIMIT 1", [asked.phone]);
    if (!known) {
      await pool.execute(
        "INSERT INTO technician_join_requests (name, services, area, latitude, longitude, language, asked_at, phone) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        [...details, asked.phone]
      );
      return true;
    }
    await pool.execute(
      `UPDATE technician_join_requests SET name = ?, services = ?, area = ?, latitude = ?, longitude = ?, language = ?, asked_at = ?,
         asked_count = asked_count + 1, status = 'waiting', decided_at = NULL, decided_by = NULL WHERE id = ?`,
      [...details, known.id]
    );
    return known.status !== "waiting";
  }

  async function read(pool, id) {
    const [row] = await rows(pool, "SELECT * FROM technician_join_requests WHERE id = ? LIMIT 1", [id]);
    if (!row || row.status === "applied") throw failure("Not found.", 404);
    return row;
  }

  return {
    async ask(body, { ip } = {}) {
      const asked = readRequest(body);
      if (!await take(`ip:${String(ip || "unknown")}`, 20, 3600)) throw failure("Too many requests. Please wait and try again.", 429);
      // Sending again and again for one number adds nothing; the office already has it.
      if (!await take(`phone:${asked.phone}`, 5, DAY)) return { ok: true };
      await ensureSchema();
      const pool = await getPool();
      // They asked the office never to call again, and anyone can type a number here: it stays that way.
      const [stopped] = await rows(pool, "SELECT id FROM technician_prospects WHERE phone_key = ? AND stage = 'dnc' LIMIT 1", [asked.phone]);
      if (stopped) return { ok: true };
      let fresh;
      try { fresh = await save(pool, asked); } catch (error) {
        // Two taps at once: the first one made the row, so this one updates it.
        if (error?.code !== "ER_DUP_ENTRY") throw error;
        fresh = await save(pool, asked);
      }
      // The request is saved, so a failed alert must not tell them it was not.
      if (fresh) await Promise.resolve(notify(asked)).catch(onError);
      await pool.execute("DELETE FROM technician_join_requests WHERE status IN ('rejected', 'applied') AND decided_at < ?", [new Date(now() - KEEP_DECIDED_DAYS * DAY * 1000)]).catch(onError);
      return { ok: true };
    },

    async list() {
      await ensureSchema();
      const pool = await getPool();
      const found = await rows(pool, "SELECT * FROM technician_join_requests WHERE status <> 'applied' ORDER BY asked_at DESC LIMIT 500");
      const technicians = found.length ? await rows(pool, "SELECT id, name, phone, status FROM technicians") : [];
      const byPhone = new Map();
      for (const row of technicians) {
        const key = loginPhone(row.phone), before = byPhone.get(key);
        if (key && (!before || String(before.status).toLowerCase() === "rejected")) byPhone.set(key, row);
      }
      return { rows: found.map((row) => shape(row, byPhone.get(row.phone))) };
    },

    /** Selected: send them the full form. Rejected: not now. Either can be changed later. */
    async decide({ id, decision, note, by = null }) {
      if (!Object.hasOwn(DECISIONS, decision)) throw failure("Choose select or reject.", 400);
      await ensureSchema();
      const pool = await getPool();
      await read(pool, id);
      await pool.execute(
        "UPDATE technician_join_requests SET status = ?, note = ?, decided_at = ?, decided_by = ? WHERE id = ? AND status <> 'applied'",
        [DECISIONS[decision], text(note, 500) || null, new Date(now()), text(by, 255) || null, id]
      );
      const row = await read(pool, id);
      const [technician] = await findTechniciansByPhone(pool, row.phone, "id, name, phone, status");
      return shape(row, technician);
    },

    /** Their full form has come in, so the application itself takes over. Never stops the sign-up. */
    async applied(phone) {
      const key = loginPhone(phone);
      if (!key) return;
      try {
        await ensureSchema();
        await (await getPool()).execute("UPDATE technician_join_requests SET status = 'applied', decided_at = ? WHERE phone = ? AND status <> 'applied'", [new Date(now()), key]);
      } catch (error) { onError(error); }
    },
  };
}

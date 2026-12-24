import { recordId, isRecordId } from "../models/identifiers.js";

// What an admin writes to technicians. Every message is saved for each technician first and then pushed,
// so somebody whose phone was off, or who missed the pop-up, still finds it in the app (T-20).

const CHUNK = 500;
const KEEP_DAYS = 180;
const SHOW_DAYS = 60;
const SHOW_MOST = 30;
// App versions from before "mark as read" can never clear a message, so an old one stops counting as new.
const NEW_FOR_DAYS = 3;
const TITLE_MAX = 200;

const chunks = (list) => Array.from({ length: Math.ceil(list.length / CHUNK) }, (_, i) => list.slice(i * CHUNK, (i + 1) * CHUNK));

/** Who a message goes to: the technicians named, or every approved one. Accounts that do not exist are left out. */
export async function messageReceivers(pool, technicianIds) {
  const named = Array.isArray(technicianIds) ? [...new Set(technicianIds.map((id) => recordId(id)).filter((id) => isRecordId(id)))] : [];
  if (!named.length) {
    const [rows] = await pool.query("SELECT id FROM technicians WHERE LOWER(TRIM(COALESCE(status, ''))) = 'approved'");
    return rows.map((row) => String(row.id));
  }
  const found = [];
  for (const some of chunks(named)) {
    const [rows] = await pool.query(`SELECT id FROM technicians WHERE id IN (${some.map(() => "?").join(", ")})`, some);
    found.push(...rows.map((row) => String(row.id)));
  }
  return found;
}

export async function saveTechnicianMessage(pool, technicianIds, { kind, title, message }) {
  const row = [String(kind || "announcement"), String(title || "").slice(0, TITLE_MAX), String(message || "")];
  for (const some of chunks(technicianIds)) {
    await pool.query("INSERT INTO technician_messages (technician_id, kind, title, message) VALUES ?", [some.map((id) => [id, ...row])]);
  }
}

export async function removeOldTechnicianMessages(pool) {
  const [result] = await pool.query(`DELETE FROM technician_messages WHERE created_at < DATE_SUB(NOW(), INTERVAL ${KEEP_DAYS} DAY) LIMIT 5000`);
  return Number(result?.affectedRows || 0);
}

/** In the shape the app's notification list already shows. */
export async function listTechnicianMessages(pool, technicianId) {
  const [rows] = await pool.query(
    `SELECT id, kind, title, message, created_at,
            (read_at IS NOT NULL OR created_at < DATE_SUB(NOW(), INTERVAL ${NEW_FOR_DAYS} DAY)) AS is_read
     FROM technician_messages
     WHERE technician_id = ? AND created_at >= DATE_SUB(NOW(), INTERVAL ${SHOW_DAYS} DAY)
     ORDER BY created_at DESC, id DESC
     LIMIT ${SHOW_MOST}`,
    [technicianId]
  );
  return rows.map(({ kind, is_read, ...row }) => ({ ...row, type: kind === "emergency" ? "warning" : "info", is_read: Boolean(Number(is_read)) }));
}

/** Marks the messages named, or all of them. Only ever the technician's own. */
export async function markTechnicianMessagesRead(pool, technicianId, ids = null) {
  const named = Array.isArray(ids) ? [...new Set(ids.map((id) => recordId(id)).filter((id) => isRecordId(id)))].slice(0, 100) : null;
  if (named && !named.length) return 0;
  const [result] = await pool.query(
    `UPDATE technician_messages SET read_at = NOW()
     WHERE technician_id = ? AND read_at IS NULL${named ? ` AND id IN (${named.map(() => "?").join(", ")})` : ""}`,
    [technicianId, ...(named || [])]
  );
  return Number(result?.affectedRows || 0);
}

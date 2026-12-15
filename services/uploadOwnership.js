import jwt from "jsonwebtoken";
import { getPool as defaultGetPool } from "../db.js";
import { canonicalUploadPath, UPLOAD_PREFIX } from "./uploadLinks.js";

// Who owns each uploaded file (launch checklist #36).
//
// Every response signs any text that is exactly an upload path (uploadLinks.js), so
// whoever can get a path stored on their own record can download that file. Uploads
// therefore record their owner, and a request may only send in paths of files it owns:
//   - files uploaded while signed in belong to that account;
//   - files uploaded signed out (technician sign-up, older apps) or by an admin for a
//     technician are unowned for a day, and the first account to send one in claims it;
//   - files already on records get their owner from those records (backfillFileOwners);
//   - admins may send any file.
// Anything else is refused, so the path never reaches a record or a response.

const CLAIM_WINDOW_HOURS = 24;
const MAX_DEPTH = 32;
const MAX_FILES_PER_REQUEST = 50;

/** { role, id } from a valid Bearer token; null when signed out or the token is invalid. */
export function requestIdentity(req) {
  const header = String(req?.headers?.authorization || "");
  if (!header.startsWith("Bearer ")) return null;
  try {
    const payload = jwt.verify(header.slice(7), String(process.env.JWT_SECRET || "").trim());
    const role = String(payload.role || payload.type || "user").toLowerCase();
    const id = payload.userId || payload.id || payload.technicianId;
    return id ? { role, id: String(id) } : null;
  } catch {
    return null;
  }
}

/** File names of every upload path (stored or signed) anywhere in a JSON value. */
export function uploadFilenames(value) {
  const names = new Set();
  const seen = new WeakSet();
  const walk = (node, depth) => {
    if (typeof node === "string") {
      const path = canonicalUploadPath(node);
      if (path) names.add(path.slice(UPLOAD_PREFIX.length));
      return;
    }
    if (depth > MAX_DEPTH || node === null || typeof node !== "object" || seen.has(node)) return;
    seen.add(node);
    for (const item of Array.isArray(node) ? node : Object.values(node)) walk(item, depth + 1);
  };
  walk(value, 0);
  return [...names];
}

const placeholders = (items) => items.map(() => "?").join(", ");

/**
 * Names among `filenames` this account may not use. Unowned recent files are claimed for it.
 * `ownersKnown` is false until the first backfill has run: old unowned files are allowed then.
 */
export async function filesNotUsableBy(pool, filenames, identity, { ownersKnown = true } = {}) {
  if (!filenames.length || identity?.role === "admin") return [];
  const [rows] = await pool.query(
    `SELECT filename, owner_type, owner_id, created_at > NOW() - INTERVAL ${CLAIM_WINDOW_HOURS} HOUR AS recent
       FROM files WHERE filename IN (${placeholders(filenames)})`,
    filenames
  );
  const refused = [];
  for (const row of rows || []) {
    const owner = row.owner_id == null ? null : { role: String(row.owner_type || ""), id: String(row.owner_id) };
    if (owner && identity && owner.role === identity.role && owner.id === identity.id) continue;
    const claimable = !owner || owner.role === "admin";
    if (claimable && (Number(row.recent) || (!owner && !ownersKnown))) {
      if (identity && Number(row.recent)) {
        await pool.query(
          "UPDATE files SET owner_type = ?, owner_id = ? WHERE filename = ? AND (owner_id IS NULL OR owner_type = 'admin')",
          [identity.role, identity.id, row.filename]
        );
      }
      continue;
    }
    refused.push(row.filename);
  }
  return refused;
}

let ownersKnown = false;

/** Express middleware, after the body parsers: refuses requests carrying someone else's files. */
export function fileOwnershipGuard({ getPool = defaultGetPool, backfilled = () => ownersKnown } = {}) {
  return async function fileOwnershipGuardMiddleware(req, res, next) {
    const filenames = uploadFilenames([req.body, req.query]);
    if (!filenames.length) return next();
    if (filenames.length > MAX_FILES_PER_REQUEST) return res.status(400).json({ error: "Too many files in one request." });
    try {
      const identity = requestIdentity(req);
      const refused = await filesNotUsableBy(await getPool(), filenames, identity, { ownersKnown: backfilled() });
      if (!refused.length) return next();
      console.warn(`[Uploads] Refused ${refused.length} file(s) not owned by ${identity ? `${identity.role}:${identity.id}` : "a signed-out request"} on ${req.method} ${req.path}`);
      return res.status(400).json({ code: "file_not_yours", error: "One of the attached files can't be used. Please upload it again." });
    } catch (error) {
      console.error("[Uploads] File owner check failed:", error?.message || error);
      return res.status(503).json({ error: "Please try again in a moment." });
    }
  };
}

async function assignOwner(pool, filenames, role, id) {
  if (!filenames.length || id == null) return 0;
  const [result] = await pool.query(
    `UPDATE files SET owner_type = ?, owner_id = ?
      WHERE filename IN (${placeholders(filenames)}) AND (owner_id IS NULL OR owner_type = 'admin')`,
    [role, String(id), ...filenames]
  );
  return Number(result?.affectedRows) || 0;
}

/**
 * Gives files already on records their owner: technician documents and resumes (also those an
 * admin uploaded for them), and customers' request attachments. `sinceHours` limits requests to
 * recent ones for the periodic run.
 */
export async function backfillFileOwners(pool, { sinceHours = null } = {}) {
  let assigned = 0;
  const [technicians] = await pool.query(
    "SELECT id, documents, resume_url FROM technicians WHERE documents LIKE '%api/upload/files/%' OR resume_url LIKE '%api/upload/files/%'"
  );
  for (const row of technicians || []) {
    let documents = row.documents;
    try { documents = typeof documents === "string" ? JSON.parse(documents) : documents; } catch { /* plain text */ }
    assigned += await assignOwner(pool, uploadFilenames([documents, row.resume_url]), "technician", row.id);
  }
  const recent = sinceHours ? ` AND sr.created_at > NOW() - INTERVAL ${Number(sinceHours)} HOUR` : "";
  const [requests] = await pool.query(
    `SELECT sr.id, sr.user_id, sr.request_details_json FROM service_requests sr
      WHERE sr.user_id IS NOT NULL AND sr.request_details_json LIKE '%api/upload/files/%'${recent}`
  );
  for (const row of requests || []) {
    let details = row.request_details_json;
    try { details = typeof details === "string" ? JSON.parse(details) : details; } catch { /* plain text */ }
    assigned += await assignOwner(pool, uploadFilenames(details), "user", row.user_id);
  }
  const [attachments] = await pool.query(
    `SELECT ra.file_url, sr.user_id FROM request_attachments ra JOIN service_requests sr ON sr.id = ra.request_id
      WHERE sr.user_id IS NOT NULL AND ra.file_url LIKE '%api/upload/files/%'${recent}`
  );
  for (const row of attachments || []) assigned += await assignOwner(pool, uploadFilenames(row.file_url), "user", row.user_id);
  return assigned;
}

/** Full backfill at start-up, then every hour for recent records. */
export function startFileOwnerMaintenance({ getPool = defaultGetPool, intervalMs = 3600000 } = {}) {
  let inFlight = false;
  async function run() {
    if (inFlight) return;
    inFlight = true;
    try {
      // Until one full run has worked (the owner columns may still be on their way), every run is full.
      const assigned = await backfillFileOwners(await getPool(), ownersKnown ? { sinceHours: 48 } : {});
      ownersKnown = true;
      if (assigned) console.log(`[Uploads] Owners recorded for ${assigned} file(s).`);
    } catch (error) {
      console.warn("[Uploads] Owner backfill warning:", error?.message || error);
    } finally {
      inFlight = false;
    }
  }
  const first = setTimeout(() => void run(), 5000);
  first.unref?.();
  const timer = setInterval(() => void run(), intervalMs);
  timer.unref?.();
  return { run, stop: () => { clearTimeout(first); clearInterval(timer); } };
}

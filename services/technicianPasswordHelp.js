import crypto from "node:crypto";
import passwords from "./passwordHash.js";
import { byLoginPreference, findTechniciansByPhone, loginPhone } from "./technicianLoginPhone.js";

// Forgot password, for technicians, without SMS or email.
// 1. The technician asks from the login page with their mobile number.
// 2. The office calls the number on their record, checks it is them, and gives a temporary password.
// 3. The temporary password works for one day, and only to choose their own password.
// Changing a password the technician still knows needs no office: current password, then the new one.

export const TEMPORARY_PASSWORD_HOURS = 24;
export const MIN_PASSWORD_LENGTH = 8;
const MAX_PASSWORD_BYTES = 72; // bcrypt reads no further.
const CLOSE_REASONS = new Set(["not_them", "remembered", "duplicate", "unknown_number", "other"]);
const DAY_SECONDS = 24 * 60 * 60;

// Passwords that are guessed first. Kept short: the length rule does most of the work.
const EASY = new Set([
  "password", "password1", "password123", "passw0rd", "12345678", "123456789", "1234567890", "87654321",
  "11111111", "00000000", "12341234", "11223344", "abcd1234", "abcdefgh", "qwertyui", "qwerty123", "iloveyou",
  "resqnow", "resqnow1", "resqnow123", "resqnow@123", "admin123", "welcome1", "welcome123", "india123",
]);

const failure = (message, statusCode, code) => Object.assign(new Error(message), { statusCode, code });

/** Why a new password cannot be used, or null. The codes are shown in the technician's language by the app. */
export function newPasswordProblem(password, { current = "" } = {}) {
  if (typeof password !== "string" || password.trim().length < MIN_PASSWORD_LENGTH) return "short";
  if (Buffer.byteLength(password, "utf8") > MAX_PASSWORD_BYTES) return "long";
  if (current && password === current) return "same";
  const plain = password.trim().toLowerCase();
  const steps = [...plain].map((char, index) => (index ? char.charCodeAt(0) - plain.charCodeAt(index - 1) : 0)).slice(1);
  if (EASY.has(plain) || new Set(plain).size === 1 || steps.every((step) => step === 1) || steps.every((step) => step === -1)) return "easy";
  return null;
}

const PROBLEM_MESSAGE = {
  short: `Use at least ${MIN_PASSWORD_LENGTH} letters or numbers.`,
  long: "That password is too long.",
  same: "Choose a password different from the one you have now.",
  easy: "That password is too easy to guess. Choose another.",
};

/** Eight digits, easy to read out on a call and to type on a phone. */
export function temporaryPassword(randomInt = crypto.randomInt) {
  return Array.from({ length: 8 }, () => String(randomInt(0, 10))).join("");
}

/** What a stored password allows at login: "temporary_expired", "must_change", or null for an ordinary password. */
export function technicianPasswordState(row, now = Date.now()) {
  if (!row || !Number(row.password_must_change)) return null;
  const expires = row.password_temp_expires_at ? new Date(row.password_temp_expires_at).getTime() : NaN;
  if (!Number.isFinite(expires) || expires <= now) return "temporary_expired";
  return "must_change";
}

const text = (value) => (value == null ? "" : String(value).trim());
const list = (value) => {
  if (Array.isArray(value)) return value.map(String);
  try { const parsed = JSON.parse(String(value || "[]")); return Array.isArray(parsed) ? parsed.map(String) : []; } catch { return []; }
};
const iso = (value) => (value ? new Date(value).toISOString() : null);
const digest = (value) => crypto.createHash("sha256").update(value).digest("hex");

function requestRow(row) {
  return {
    id: String(row.id),
    status: row.status,
    outcome: row.outcome || null,
    phone: text(row.phone),
    askedCount: Number(row.asked_count) || 1,
    callAttempts: Number(row.call_attempts) || 0,
    createdAt: iso(row.created_at),
    lastAskedAt: iso(row.last_asked_at),
    lastCallAt: iso(row.last_call_at),
    handledAt: iso(row.handled_at),
    handledBy: row.handled_by || null,
    technician: row.technician_id && row.t_id ? {
      id: String(row.technician_id),
      shopName: text(row.t_name),
      ownerName: text(row.t_proprietor_name),
      phone: text(row.t_phone),
      alternatePhone: text(row.t_alternate_phone) || null,
      area: [text(row.t_locality), text(row.t_district) || text(row.t_region)].filter(Boolean).join(", ") || null,
      services: list(row.t_specialties),
      experience: row.t_experience == null ? null : Number(row.t_experience),
      status: text(row.t_status).toLowerCase() || "pending",
      joinedAt: iso(row.t_created_at),
      lastLoginAt: iso(row.t_last_login_at),
    } : null,
  };
}

export function createTechnicianPasswordHelp({
  getPool,
  ensureSchema = async () => {},
  limiter = null,
  revokeSessions = async () => {},
  notifyAdmins = () => {},
  hash = (value) => passwords.hash(value, 10),
  compare = passwords.compare,
  randomInt = crypto.randomInt,
  now = () => Date.now(),
  onError = () => {},
}) {
  async function transaction(action) {
    const conn = await (await getPool()).getConnection();
    try { await conn.beginTransaction(); const result = await action(conn); await conn.commit(); return result; }
    catch (error) { await conn.rollback(); throw error; }
    finally { conn.release(); }
  }
  const take = async (key, max, windowSeconds) => (limiter ? limiter.take(digest(`password-help:${key}`), max, windowSeconds) : true);
  const tell = (event, data) => { try { notifyAdmins(event, data); } catch (error) { onError(error); } };

  async function giveTemporary(conn, technicianId, { by, adminId, requestId = null }) {
    const [[technician]] = await conn.query("SELECT id, name, status FROM technicians WHERE id = ? LIMIT 1 FOR UPDATE", [technicianId]);
    if (!technician) throw failure("Technician not found.", 404);
    if (String(technician.status || "").toLowerCase() !== "approved") {
      throw failure("They are not approved yet, so they cannot log in. Approve them first.", 409);
    }
    const password = temporaryPassword(randomInt);
    await conn.execute(
      `UPDATE technicians SET password_hash = ?, password_must_change = 1,
         password_temp_expires_at = DATE_ADD(UTC_TIMESTAMP(3), INTERVAL ${TEMPORARY_PASSWORD_HOURS} HOUR),
         auth_version = auth_version + 1 WHERE id = ?`,
      [await hash(password), technicianId]
    );
    // A lost or stolen phone stops getting this technician's job alerts.
    await conn.execute("DELETE FROM device_tokens WHERE user_id = ? AND user_type = 'technician'", [technicianId]);
    await conn.execute(
      `UPDATE technician_password_requests SET status = 'done', outcome = 'temporary_password', handled_at = UTC_TIMESTAMP(3), handled_by = ?
       WHERE technician_id = ? AND status = 'open'`,
      [by || null, technicianId]
    );
    await conn.execute(
      `INSERT INTO admin_actions_log (admin_id, action_type, target_type, target_id, metadata) VALUES (?, 'giveTemporaryPassword', 'technician', ?, ?)`,
      [adminId || null, String(technicianId), JSON.stringify({ requestId, by: by || null })]
    );
    return { password, expiresAt: new Date(now() + TEMPORARY_PASSWORD_HOURS * 3600 * 1000).toISOString(), name: technician.name || null };
  }

  return {
    /** From the login page. Always the same answer, so it cannot be used to find out who is a technician. */
    async ask({ phone, ip }) {
      const digits = loginPhone(phone);
      if (!digits) throw failure("A valid mobile number is required.", 400);
      if (!await take(`ip:${String(ip || "unknown")}`, 10, 3600)) throw failure("Too many requests. Please wait and try again.", 429);
      // Asking again and again for one number adds nothing; the office already has it.
      if (!await take(`phone:${digits}`, 5, DAY_SECONDS)) return { ok: true };
      await ensureSchema();
      const pool = await getPool();
      const technician = (await findTechniciansByPhone(pool, digits, "id, phone, status, last_login_at")).sort(byLoginPreference)[0] || null;
      const [[open]] = await pool.query("SELECT id FROM technician_password_requests WHERE phone = ? AND status = 'open' LIMIT 1", [digits]);
      let id;
      if (open) {
        id = String(open.id);
        await pool.execute("UPDATE technician_password_requests SET asked_count = asked_count + 1, last_asked_at = UTC_TIMESTAMP(3) WHERE id = ?", [id]);
      } else {
        const [result] = await pool.execute("INSERT INTO technician_password_requests (technician_id, phone) VALUES (?, ?)", [technician ? String(technician.id) : null, digits]);
        id = result?.insertId != null ? String(result.insertId) : null;
      }
      tell("admin:password_request", { id, again: Boolean(open) });
      return { ok: true };
    },

    /** The office's list: waiting first-asked-first; done and closed from the last 30 days. */
    async list({ status = "open" } = {}) {
      await ensureSchema();
      const pool = await getPool();
      const waiting = status !== "done";
      const [rows] = await pool.query(
        `SELECT r.*, t.id AS t_id, t.name AS t_name, t.proprietor_name AS t_proprietor_name, t.phone AS t_phone,
                t.alternate_phone AS t_alternate_phone, t.locality AS t_locality, t.district AS t_district, t.region AS t_region,
                t.specialties AS t_specialties, t.experience AS t_experience, t.status AS t_status, t.created_at AS t_created_at,
                t.last_login_at AS t_last_login_at
           FROM technician_password_requests r LEFT JOIN technicians t ON t.id = r.technician_id
          WHERE ${waiting ? "r.status = 'open'" : "r.status <> 'open' AND r.handled_at >= DATE_SUB(UTC_TIMESTAMP(3), INTERVAL 30 DAY)"}
          ORDER BY ${waiting ? "r.created_at ASC" : "r.handled_at DESC"} LIMIT 200`
      );
      const [counts] = await pool.query(
        `SELECT SUM(status = 'open') AS open,
                SUM(status <> 'open' AND handled_at >= DATE_SUB(UTC_TIMESTAMP(3), INTERVAL 30 DAY)) AS done
           FROM technician_password_requests`
      );
      return { rows: rows.map(requestRow), counts: { open: Number(counts?.[0]?.open) || 0, done: Number(counts?.[0]?.done) || 0 } };
    },

    async noAnswer({ id }) {
      await ensureSchema();
      const [result] = await (await getPool()).execute(
        "UPDATE technician_password_requests SET call_attempts = call_attempts + 1, last_call_at = UTC_TIMESTAMP(3) WHERE id = ? AND status = 'open'",
        [id]
      );
      if (!result?.affectedRows) throw failure("This request is already closed.", 409);
      tell("admin:password_request", { id });
      return { ok: true };
    },

    /**
     * After the call. `checked` says the admin spoke to the technician on the number on their record and they
     * answered the questions. The password is returned once, to read out; only its hash is kept.
     */
    async giveTemporaryPassword({ requestId = null, technicianId = null, checked, by, adminId }) {
      if (checked !== true) throw failure("First call them on the number on their record and check it is them.", 400);
      await ensureSchema();
      const given = await transaction(async (conn) => {
        let target = technicianId;
        if (requestId) {
          const [[request]] = await conn.query("SELECT id, technician_id, status FROM technician_password_requests WHERE id = ? LIMIT 1 FOR UPDATE", [requestId]);
          if (!request) throw failure("Not found.", 404);
          if (request.status !== "open") throw failure("This request is already closed.", 409);
          if (!request.technician_id) throw failure("No technician has this number. Find them under Technicians first.", 409);
          target = String(request.technician_id);
        }
        if (!target) throw failure("Not found.", 404);
        return { technicianId: target, ...await giveTemporary(conn, target, { by, adminId, requestId }) };
      });
      try { await revokeSessions("technician", given.technicianId); } catch (error) { onError(error); }
      tell("admin:password_request", { id: requestId, technicianId: given.technicianId });
      return { password: given.password, expiresAt: given.expiresAt, hours: TEMPORARY_PASSWORD_HOURS };
    },

    async close({ id, reason, by, adminId }) {
      if (!CLOSE_REASONS.has(reason)) throw failure("Choose why you are closing it.", 400);
      await ensureSchema();
      const pool = await getPool();
      const [result] = await pool.execute(
        "UPDATE technician_password_requests SET status = 'closed', outcome = ?, handled_at = UTC_TIMESTAMP(3), handled_by = ? WHERE id = ? AND status = 'open'",
        [reason, by || null, id]
      );
      if (!result?.affectedRows) throw failure("This request is already closed.", 409);
      await pool.execute(
        `INSERT INTO admin_actions_log (admin_id, action_type, target_type, target_id, metadata) VALUES (?, 'closePasswordRequest', 'technician_password_request', ?, ?)`,
        [adminId || null, String(id), JSON.stringify({ reason, by: by || null })]
      ).catch(onError);
      tell("admin:password_request", { id });
      return { ok: true };
    },

    /** Logging in with their own password answers their request: nobody needs to call. */
    async closeOnLogin(technicianId) {
      try {
        await (await getPool()).execute(
          "UPDATE technician_password_requests SET status = 'done', outcome = 'self', handled_at = UTC_TIMESTAMP(3) WHERE technician_id = ? AND status = 'open'",
          [String(technicianId)]
        );
      } catch (error) {
        if (!/doesn't exist|no such table|Unknown column/i.test(String(error?.message || ""))) onError(error);
      }
    },

    /**
     * The technician's new password. With a temporary password this is the only thing they can do.
     * Every other phone is logged out; the caller gives this phone a new login.
     */
    async changePassword({ technicianId, currentPassword, newPassword, keepPushToken = null }) {
      if (typeof currentPassword !== "string" || !currentPassword || Buffer.byteLength(currentPassword, "utf8") > MAX_PASSWORD_BYTES) {
        throw failure("Enter your current password.", 400, "wrong_current");
      }
      await ensureSchema();
      const changed = await transaction(async (conn) => {
        const [[row]] = await conn.query(
          "SELECT id, email, password_hash, auth_version, password_must_change, password_temp_expires_at FROM technicians WHERE id = ? LIMIT 1 FOR UPDATE",
          [technicianId]
        );
        if (!row) throw failure("Please sign in again.", 401);
        if (technicianPasswordState(row, now()) === "temporary_expired") {
          throw failure("This temporary password has expired. Ask ResQNow for a new one.", 401, "temporary_expired");
        }
        if (!await compare(currentPassword, row.password_hash || "")) throw failure("Your current password is not right.", 400, "wrong_current");
        const problem = newPasswordProblem(newPassword, { current: currentPassword });
        if (problem) throw failure(PROBLEM_MESSAGE[problem], 400, problem);
        const version = Number(row.auth_version || 0);
        const wasTemporary = Boolean(Number(row.password_must_change));
        const [result] = await conn.execute(
          `UPDATE technicians SET password_hash = ?, password_must_change = 0, password_temp_expires_at = NULL, auth_version = auth_version + 1
           WHERE id = ? AND auth_version = ?`,
          [await hash(newPassword), technicianId, version]
        );
        if (result?.affectedRows !== 1) throw failure("Please try again.", 409);
        // Other phones stop getting job alerts. This phone keeps them, unless it had only a temporary password.
        const keep = !wasTemporary && typeof keepPushToken === "string" && keepPushToken && keepPushToken.length <= 512 ? keepPushToken : null;
        await conn.execute(
          `DELETE FROM device_tokens WHERE user_id = ? AND user_type = 'technician'${keep ? " AND token <> ?" : ""}`,
          keep ? [technicianId, keep] : [technicianId]
        );
        return { id: String(row.id), email: row.email, authVersion: version + 1, wasTemporary };
      });
      try { await revokeSessions("technician", changed.id); } catch (error) { onError(error); }
      return changed;
    },
  };
}

import { getPool } from "../db.js";
import { isUuid } from "./identifiers.js";

// Admin credentials still come from the existing environment configuration, but
// their audit identity is a real users.id instead of a copied email address.
export async function ensureAdminIdentity(email, pool = null) {
  const normalizedEmail = String(email || "").trim().toLowerCase();
  if (!normalizedEmail) throw new Error("Admin email is required.");
  const connection = pool || await getPool();
  await connection.execute(
    `INSERT INTO users (full_name, email, role, is_verified, status)
     VALUES ('Admin', ?, 'admin', TRUE, 'approved')
     ON DUPLICATE KEY UPDATE role = 'admin'`,
    [normalizedEmail]
  );
  const [rows] = await connection.query("SELECT id FROM users WHERE email = ? LIMIT 1", [normalizedEmail]);
  if (!isUuid(rows[0]?.id)) throw new Error("Admin account requires a migrated UUID identity.");
  return rows[0].id;
}

/** The admin with this id or email address, or null. */
export async function findAdmin(pool, idOrEmail) {
  const value = String(idOrEmail || "").trim();
  if (!value) return null;
  const [rows] = await pool.query(
    `SELECT id, email, full_name FROM users WHERE ${isUuid(value) ? "id" : "email"} = ? AND role = 'admin' LIMIT 1`,
    [value.toLowerCase()]
  );
  return rows[0] || null;
}

/** What people call an admin: their name, or the first part of their email while the name is still the automatic "Admin". */
export function adminDisplayName({ full_name: fullName, email } = {}) {
  const name = String(fullName || "").trim();
  if (name && name.toLowerCase() !== "admin") return name;
  return String(email || "").split("@")[0].trim() || "Admin";
}

/**
 * Turns the admin ids of a list into names with one read: `(id) => name`, or null for no id (T-53).
 * An id nobody has any more is "Admin". Records from before the ids hold the email address.
 */
export async function adminNamer(pool, ids) {
  const wanted = [...new Set((ids || []).filter(isUuid).map((id) => id.toLowerCase()))];
  const names = new Map();
  if (wanted.length) {
    const [rows] = await pool.query(`SELECT id, full_name, email FROM users WHERE id IN (${wanted.map(() => "?").join(", ")})`, wanted);
    for (const row of rows) names.set(String(row.id).toLowerCase(), adminDisplayName(row));
  }
  return (id) => {
    const value = String(id ?? "").trim();
    if (!value) return null;
    return names.get(value.toLowerCase()) || adminDisplayName({ email: value.includes("@") ? value : "" });
  };
}

export function adminActorId(req) {
  return req.adminExtended?.adminId || req.admin?.userId || req.admin?.id || null;
}

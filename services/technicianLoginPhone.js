// Technicians log in with their primary mobile number (technicians.phone). Numbers are stored as
// they were typed ("+91 98431 22760", "098431-22760"), so they are compared by their digits.

export const PHONE_TAKEN = "This mobile number is already registered.";
export const PHONE_INVALID = "A valid mobile number is required.";

/** The digits that identify a number, without +91, a leading 0 or any separators. "" when it is not a number. */
export function loginPhone(value) {
  if (typeof value !== "string" && typeof value !== "number") return "";
  const text = String(value).trim();
  if (!/^\+?[\d\s().-]+$/.test(text)) return "";
  let digits = text.replace(/\D/g, "").replace(/^0+/, "");
  if (digits.length === 12 && digits.startsWith("91")) digits = digits.slice(2);
  return digits.length >= 10 && digits.length <= 15 ? digits : "";
}

// The last ten digits narrow the search in SQL; loginPhone then decides.
const PHONE_DIGITS_SQL = [" ", "-", "(", ")", ".", "+"].reduce((sql, mark) => `REPLACE(${sql}, '${mark}', '')`, "phone");

/** Every technician with this primary number. The alternate number never counts. */
export async function findTechniciansByPhone(pool, phone, columns = "*") {
  const wanted = loginPhone(phone);
  if (!wanted) return [];
  const [rows] = await pool.query(
    `SELECT ${columns} FROM technicians WHERE RIGHT(${PHONE_DIGITS_SQL}, 10) = ?`,
    [wanted.slice(-10)]
  );
  return rows.filter((row) => loginPhone(row.phone) === wanted);
}

/** Whether another technician already logs in with this number. A rejected application does not hold it. */
export async function isTechnicianPhoneTaken(pool, phone, exceptId = null) {
  const rows = await findTechniciansByPhone(pool, phone, "id, phone, status");
  return rows.some((row) => String(row.id) !== String(exceptId ?? "") && String(row.status || "").toLowerCase() !== "rejected");
}

const RANK = { approved: 0, pending: 1, rejected: 2 };

/** Old records can share a number: approved first, then the one used last, then a steady order. */
export function byLoginPreference(a, b) {
  const rank = (row) => RANK[String(row.status || "pending").trim().toLowerCase()] ?? 1;
  const used = (row) => (row.last_login_at ? new Date(row.last_login_at).getTime() || 0 : 0);
  return rank(a) - rank(b) || used(b) - used(a) || String(a.id).localeCompare(String(b.id));
}

/** One attempt counter per account, however the number is written. Apps installed before mobile login send an email. */
export function technicianLoginAccount(req) {
  const { phone, email } = req.body || {};
  return phone ? `phone:${loginPhone(phone)}` : email;
}

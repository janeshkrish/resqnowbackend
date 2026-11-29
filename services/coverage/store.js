export const parseJson = (value, fallback = null) => {
  if (value == null || value === "") return fallback;
  if (typeof value === "object") return value;
  try { return JSON.parse(value); } catch { return fallback; }
};

/** A read that may meet a table the database does not have yet answers with no rows. */
export async function rows(pool, sql, params = []) {
  try {
    const [result] = await pool.query(sql, params);
    return Array.isArray(result) ? result : [];
  } catch (error) {
    if (/doesn't exist|no such table/i.test(String(error?.message || ""))) return [];
    throw error;
  }
}

export const toMs = (value) => {
  if (value == null) return null;
  // A bare "2026-11-29 10:30:00" from the database is UTC, whatever clock this server keeps.
  const text = value instanceof Date ? null : String(value).trim().replace(/^(\d{4}-\d\d-\d\d) (\d\d:\d\d(?::\d\d(?:\.\d+)?)?)$/, "$1T$2Z");
  const ms = text === null ? value.getTime() : Date.parse(text);
  return Number.isFinite(ms) ? ms : null;
};
export const iso = (value) => {
  const ms = toMs(value);
  return ms == null ? null : new Date(ms).toISOString();
};
export const median = (list) => {
  if (!list.length) return null;
  const sorted = [...list].sort((a, b) => a - b), middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};

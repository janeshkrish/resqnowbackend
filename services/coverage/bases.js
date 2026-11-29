import { toPoint } from "./geo.js";
import { rows } from "./store.js";

export async function loadBases(pool) {
  return new Map((await rows(pool, "SELECT technician_id, latitude, longitude, source, set_by, updated_at FROM technician_bases")).map((row) => [String(row.technician_id), row]));
}

/** An admin sets the shop on the map: this always wins over what was guessed. */
export async function setBase(pool, technicianId, lat, lng, { source = "admin", by = null } = {}) {
  const point = toPoint(lat, lng);
  if (!point) return { error: "Choose the shop on the map." };
  const [found] = await pool.query("SELECT id FROM technicians WHERE id = ? LIMIT 1", [technicianId]);
  if (!found?.length) return { notFound: true };
  await pool.execute(
    "INSERT INTO technician_bases (technician_id, latitude, longitude, source, set_by) VALUES (?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE latitude = VALUES(latitude), longitude = VALUES(longitude), source = VALUES(source), set_by = VALUES(set_by)",
    [technicianId, point.lat, point.lng, source, by]
  );
  return { ok: true, base: { ...point, source } };
}

/**
 * Keeps the point given at sign-up before live tracking writes over it. A technician who has already been
 * tracked has no sign-up point left: theirs stays a guess until an admin sets the shop.
 */
export async function rememberSignupPoints(pool) {
  const missing = await rows(pool, `SELECT t.id, t.latitude, t.longitude FROM technicians t LEFT JOIN technician_bases b ON b.technician_id = t.id
    WHERE b.technician_id IS NULL AND t.last_location_update IS NULL AND t.latitude IS NOT NULL AND t.longitude IS NOT NULL LIMIT 500`);
  let saved = 0;
  for (const row of missing) {
    const point = toPoint(row.latitude, row.longitude);
    if (!point) continue;
    await pool.execute("INSERT IGNORE INTO technician_bases (technician_id, latitude, longitude, source) VALUES (?, ?, ?, 'signup')", [row.id, point.lat, point.lng]);
    saved += 1;
  }
  return saved;
}

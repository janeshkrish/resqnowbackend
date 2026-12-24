// Platform dues: ResQNow's fee on cash jobs, which the technician collected and still owes.
const cents = (value) => Math.round(Number(value || 0) * 100);

/** What a technician owes now, and exactly which rows make it up. */
export async function loadPendingDues(pool, technicianId) {
  const [payments] = await pool.query(
    `SELECT p.id, COALESCE(p.platform_fee, 0) AS platform_fee
     FROM payments p
     JOIN service_requests sr ON sr.id = p.service_request_id
     WHERE sr.technician_id = ?
       AND LOWER(COALESCE(p.payment_method, '')) = 'cash'
       AND LOWER(COALESCE(p.status, '')) = 'completed'
       AND COALESCE(p.is_settled, FALSE) = FALSE`,
    [technicianId]
  );
  const [dues] = await pool.query(
    "SELECT id, amount FROM technician_dues WHERE technician_id = ? AND LOWER(COALESCE(status, '')) = 'pending'",
    [technicianId]
  );
  // The payments ledger is the current record; technician_dues only counts for jobs from before it.
  const owed = payments.reduce((sum, row) => sum + cents(row.platform_fee), 0);
  const legacy = dues.reduce((sum, row) => sum + cents(row.amount), 0);
  return { total: (owed > 0 ? owed : legacy) / 100, covers: { payments: payments.map((row) => row.id), dues: dues.map((row) => row.id) } };
}

// Fees on cash jobs that ResQNow has not received yet (the same rows as in loadPendingDues).
const OPEN_CASH_FEES = `LOWER(COALESCE(p.payment_method, '')) = 'cash'
       AND LOWER(COALESCE(p.status, '')) = 'completed'
       AND COALESCE(p.is_settled, FALSE) = FALSE
       AND COALESCE(p.platform_fee, 0) > 0`;

/**
 * What every technician (or only the one given) owes now, largest first: [{ technician_id, amount, jobs, oldest }].
 * The admin pages use this, so they show what the technician's own app shows. They used to read technician_dues
 * alone, which nothing writes any more, and showed 0 (T-19).
 */
export async function listOpenDues(pool, { technicianId = null } = {}) {
  const values = technicianId == null ? [] : [technicianId];
  const [[fees], [older]] = await Promise.all([
    pool.query(
      `SELECT sr.technician_id, SUM(p.platform_fee) AS amount, COUNT(*) AS jobs, MIN(p.created_at) AS oldest
       FROM payments p
       JOIN service_requests sr ON sr.id = p.service_request_id
       WHERE ${values.length ? "sr.technician_id = ?" : "sr.technician_id IS NOT NULL"}
         AND ${OPEN_CASH_FEES}
       GROUP BY sr.technician_id`,
      values
    ),
    pool.query(
      `SELECT technician_id, SUM(amount) AS amount, COUNT(*) AS jobs, MIN(created_at) AS oldest
       FROM technician_dues
       WHERE ${values.length ? "technician_id = ? AND " : ""}LOWER(COALESCE(status, '')) = 'pending'
       GROUP BY technician_id`,
      values
    ),
  ]);
  const owed = new Map();
  const add = (row) => {
    const key = String(row.technician_id);
    const known = owed.get(key) || { technician_id: row.technician_id, paise: 0, jobs: 0, oldest: null };
    known.paise += cents(row.amount);
    known.jobs += Number(row.jobs ?? 1);
    if (row.oldest && (!known.oldest || new Date(row.oldest) < new Date(known.oldest))) known.oldest = row.oldest;
    owed.set(key, known);
  };
  for (const row of fees || []) add(row);
  // As in loadPendingDues: the old table counts only for a technician with no open cash fee.
  const current = new Set(owed.keys());
  for (const row of older || []) if (!current.has(String(row.technician_id))) add(row);
  return [...owed.values()].filter((row) => row.paise > 0).sort((a, b) => b.paise - a.paise)
    .map(({ paise, ...row }) => ({ ...row, amount: paise / 100 }));
}

/** One technician's dues job by job, newest first, paid ones included: [{ id, service_request_id, amount, status, created_at }]. */
export async function listTechnicianDues(pool, technicianId, limit = 50) {
  const [[fees], [older]] = await Promise.all([
    pool.query(
      `SELECT p.id, p.service_request_id, p.platform_fee AS amount, CASE WHEN p.is_settled THEN 'paid' ELSE 'pending' END AS status, p.created_at
       FROM payments p
       JOIN service_requests sr ON sr.id = p.service_request_id
       WHERE sr.technician_id = ? AND LOWER(COALESCE(p.payment_method, '')) = 'cash'
         AND LOWER(COALESCE(p.status, '')) = 'completed' AND COALESCE(p.platform_fee, 0) > 0
       ORDER BY p.created_at DESC LIMIT ?`,
      [technicianId, limit]
    ),
    pool.query("SELECT id, service_request_id, amount, status, created_at FROM technician_dues WHERE technician_id = ? ORDER BY created_at DESC LIMIT ?", [technicianId, limit]),
  ]);
  const listed = new Set(fees.map((row) => String(row.service_request_id)));
  const owesFees = fees.some((row) => row.status === "pending");
  const extra = older.filter((row) => !listed.has(String(row.service_request_id)) && !(owesFees && String(row.status).toLowerCase() === "pending"));
  return [...fees, ...extra].sort((a, b) => new Date(b.created_at) - new Date(a.created_at)).slice(0, limit);
}

/** Settle only the dues this checkout listed. Returns how many were still open. */
export async function settleCoveredDues(connection, { technicianId, covers }) {
  const list = typeof covers === "string" ? JSON.parse(covers) : covers || {};
  const marks = (ids) => ids.map(() => "?").join(",");
  let settled = 0;
  if (list.payments?.length) {
    const [result] = await connection.query(
      `UPDATE payments p
       JOIN service_requests sr ON p.service_request_id = sr.id
       SET p.is_settled = TRUE
       WHERE sr.technician_id = ? AND p.status = 'completed' AND p.is_settled = FALSE AND p.id IN (${marks(list.payments)})`,
      [technicianId, ...list.payments]
    );
    settled += result.affectedRows;
  }
  if (list.dues?.length) {
    const [result] = await connection.query(
      `UPDATE technician_dues SET status = 'paid' WHERE technician_id = ? AND status = 'pending' AND id IN (${marks(list.dues)})`,
      [technicianId, ...list.dues]
    );
    settled += result.affectedRows;
  }
  return settled;
}

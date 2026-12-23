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

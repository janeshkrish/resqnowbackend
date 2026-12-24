import { istDayStartSql, istDaySql } from "./istTime.js";

// A technician earns in two ways: online payments are credited to the wallet, and on a cash job the customer
// pays the technician directly. The app counted only the wallet, so cash jobs were missing (T-49).
const CASH_JOBS = `FROM payments p
  JOIN service_requests sr ON sr.id = p.service_request_id
  WHERE sr.technician_id = ? AND LOWER(COALESCE(p.payment_method, '')) = 'cash' AND LOWER(COALESCE(p.status, '')) = 'completed'`;
const WALLET_CREDITS = "FROM wallet_transactions wt WHERE wt.technician_id = ? AND wt.entry_type = 'payment_credit'";

const money = (value) => Math.round((Number(value) || 0) * 100) / 100;

/** The technician's share of every cash job. */
export async function cashEarned(pool, technicianId) {
  const [rows] = await pool.query(`SELECT COALESCE(SUM(p.technician_amount), 0) AS total ${CASH_JOBS}`, [technicianId]);
  return money(rows?.[0]?.total);
}

/** Earnings for each of the last `days` days in India, as a Map of "2026-12-24" → { online, cash, jobs }. */
export async function earningsByDay(pool, technicianId, days = 1) {
  const since = istDayStartSql(days - 1);
  const [[online], [cash]] = await Promise.all([
    pool.query(`SELECT ${istDaySql("wt.created_at")} AS day, SUM(wt.amount) AS amount, COUNT(DISTINCT wt.service_request_id) AS jobs
       ${WALLET_CREDITS} AND wt.created_at >= ${since} GROUP BY day`, [technicianId]),
    pool.query(`SELECT ${istDaySql("p.created_at")} AS day, SUM(p.technician_amount) AS amount, COUNT(DISTINCT p.service_request_id) AS jobs
       ${CASH_JOBS} AND p.created_at >= ${since} GROUP BY day`, [technicianId]),
  ]);
  const byDay = new Map();
  const add = (rows, kind) => {
    for (const row of rows || []) {
      const day = byDay.get(String(row.day)) || { online: 0, cash: 0, jobs: 0 };
      day[kind] = money(day[kind] + (Number(row.amount) || 0));
      day.jobs += Number(row.jobs) || 0;
      byDay.set(String(row.day), day);
    }
  };
  add(online, "online");
  add(cash, "cash");
  return byDay;
}

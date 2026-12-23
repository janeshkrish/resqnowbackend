import { getPool } from "../db.js";
import { toNumber, toPositiveInt } from "./utils.js";
import { istDayStartSql } from "../services/istTime.js";

export async function getDashboard(req, res) {
  try {
    const pool = await getPool();

    const [
      [activeRequestsRows],
      [availableTechniciansRows],
      [completedTodayRows],
      [avgResponseRows],
      [todayRevenueRows],
      [pendingPaymentsRows],
    ] = await Promise.all([
      pool.query(
        `SELECT COUNT(*) AS count
         FROM service_requests
         WHERE LOWER(COALESCE(status, '')) IN (
           'pending', 'assigned', 'accepted', 'en_route_pickup', 'arrived_pickup',
           'vehicle_loaded', 'enroute_drop', 'arrived_drop', 'service_completed',
           'processing', 'service_started', 'en-route', 'on-the-way', 'arrived',
           'in_progress', 'in-progress', 'awaiting_payment', 'payment_pending'
         )`
      ),
      pool.query(
        `SELECT COUNT(*) AS count
         FROM technicians
         WHERE (
           LOWER(COALESCE(status, '')) = 'online'
           OR (
             LOWER(COALESCE(status, '')) = 'approved'
             AND COALESCE(is_active, 0) = 1
           )
         )
           AND COALESCE(is_available, 0) = 1`
      ),
      pool.query(
        `SELECT COUNT(*) AS count
         FROM service_requests
         WHERE LOWER(COALESCE(status, '')) = 'completed'
           AND COALESCE(updated_at, completed_at, created_at) >= ${istDayStartSql()}`
      ),
      pool.query(
        `SELECT AVG(TIMESTAMPDIFF(MINUTE, created_at, COALESCE(started_at, updated_at))) AS avg_response_minutes
         FROM service_requests
         WHERE technician_id IS NOT NULL
           AND COALESCE(started_at, updated_at) IS NOT NULL
           AND COALESCE(started_at, updated_at) >= created_at
           AND created_at >= DATE_SUB(NOW(), INTERVAL 30 DAY)`
      ),
      pool.query(
        `SELECT IFNULL(SUM(p.amount), 0) AS total
         FROM payments p
         LEFT JOIN service_requests sr ON sr.id = p.service_request_id
         WHERE LOWER(COALESCE(p.status, '')) = 'completed'
           AND p.created_at >= ${istDayStartSql()}
           AND (sr.id IS NULL OR LOWER(COALESCE(sr.status, '')) <> 'cancelled')`
      ),
      pool.query(
        `SELECT COUNT(*) AS count
         FROM payments
         WHERE LOWER(COALESCE(status, '')) = 'processing'`
      ),
    ]);

    const activeRequests = toNumber(activeRequestsRows?.[0]?.count);
    const availableTechnicians = toNumber(availableTechniciansRows?.[0]?.count);
    const completedToday = toNumber(completedTodayRows?.[0]?.count);
    const avgResponseTime = Number(toNumber(avgResponseRows?.[0]?.avg_response_minutes).toFixed(2));
    const todayRevenue = Number(toNumber(todayRevenueRows?.[0]?.total).toFixed(2));
    const pendingPayments = toNumber(pendingPaymentsRows?.[0]?.count);

    return res.json({
      activeRequests,
      availableTechnicians,
      completedToday,
      avgResponseTime,
      todayRevenue,
      pendingPayments,
      // Compatibility aliases for older extended dashboard consumers.
      activeRequestsCount: activeRequests,
      availableTechniciansCount: availableTechnicians,
    });
  } catch (error) {
    console.error("[admin.dashboard] failed:", error?.message || error);
    return res.status(500).json({ error: "Failed to fetch dashboard data." });
  }
}

export async function getAdminAuditLogs(req, res) {
  try {
    const limit = toPositiveInt(req.query?.limit, 50, { min: 1, max: 200 });
    const pool = await getPool();
    const [rows] = await pool.query(
      `SELECT id, admin_id, action_type, target_type, target_id, metadata, created_at
       FROM admin_actions_log
       WHERE source = 'action'
       ORDER BY created_at DESC, id DESC
       LIMIT ?`,
      [limit]
    );

    return res.json({
      data: rows,
      total: rows.length,
    });
  } catch (error) {
    console.error("[admin.auditLogs] failed:", error?.message || error);
    return res.status(500).json({ error: "Failed to fetch audit logs." });
  }
}

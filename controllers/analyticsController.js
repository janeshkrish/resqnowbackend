import { getPool } from "../db.js";
import { toPositiveInt } from "./utils.js";
import { istDayKey, istDaySql, istDayStart, istDayStartSql, istHourSql, istMonthSql } from "../services/istTime.js";

const DISTRIBUTION_COLORS = [
  "#ef4444",
  "#0ea5e9",
  "#14b8a6",
  "#f59e0b",
  "#10b981",
  "#6366f1",
  "#f97316",
  "#8b5cf6",
];

/** One entry for each day in India, also for days without a request. */
export function buildDailySeries(rows, daysBack, now = Date.now()) {
  const countMap = new Map(rows.map((row) => [String(row.day), Number(row.request_count || 0)]));
  const result = [];
  for (let index = daysBack - 1; index >= 0; index -= 1) {
    const day = istDayKey(now, index);
    result.push({ day, requestCount: countMap.get(day) || 0 });
  }

  return result;
}

/** The last six months in India, oldest first, as YYYY-MM. */
function lastSixMonths(now = Date.now()) {
  const [year, month] = istDayKey(now).split("-").map(Number);
  return Array.from({ length: 6 }, (_, index) => new Date(Date.UTC(year, month - 6 + index, 1)).toISOString().slice(0, 7));
}
const monthStartSql = (monthKey, now = Date.now()) =>
  istDayStartSql(Math.round((istDayStart(now) - istDayStart(Date.parse(`${monthKey}-01T00:00:00+05:30`))) / 86_400_000), now);

function buildLastSixMonthsSeries(requestRows, technicianRows) {
  const requestMap = new Map(
    (requestRows || []).map((row) => [row.month_key, Number(row.request_count || 0)])
  );
  const technicianMap = new Map(
    (technicianRows || []).map((row) => [row.month_key, Number(row.technician_count || 0)])
  );

  return lastSixMonths().map((monthKey) => ({
    name: new Date(`${monthKey}-01T00:00:00Z`).toLocaleString("en-US", { month: "short", timeZone: "UTC" }),
    requests: requestMap.get(monthKey) || 0,
    technicians: technicianMap.get(monthKey) || 0,
  }));
}

async function safeQuery(pool, label, sql, params = []) {
  try {
    const [rows] = await pool.query(sql, params);
    return rows || [];
  } catch (error) {
    console.error(`[admin.analytics] ${label} failed:`, error?.message || error);
    return [];
  }
}

export async function getAnalytics(req, res) {
  try {
    const daysBack = toPositiveInt(req.query?.days, 14, { min: 7, max: 90 });
    const peakLimit = toPositiveInt(req.query?.peakLimit, 8, { min: 3, max: 24 });

    const pool = await getPool();
    const [
      requestsOverTimeRows,
      peakHoursRows,
      serviceDistributionRows,
      utilizationRows,
      usersRows,
      techniciansRows,
      totalRequestsRows,
      completedRequestsRows,
      activeUsersRows,
      revenueRows,
      monthlyRequestRows,
      monthlyTechnicianRows,
    ] = await Promise.all([
      safeQuery(
        pool,
        "requestsOverTime",
        `SELECT ${istDaySql("created_at")} AS day, COUNT(*) AS request_count
         FROM service_requests
         WHERE created_at >= ${istDayStartSql(daysBack - 1)}
         GROUP BY day
         ORDER BY day ASC`
      ),
      safeQuery(
        pool,
        "peakHours",
        `SELECT ${istHourSql("created_at")} AS hour_of_day, COUNT(*) AS request_count
         FROM service_requests
         GROUP BY hour_of_day
         ORDER BY request_count DESC, hour_of_day ASC
         LIMIT ?`,
        [peakLimit]
      ),
      safeQuery(
        pool,
        "serviceDistribution",
        `SELECT COALESCE(service_type, 'unknown') AS issue_category, COUNT(*) AS request_count
         FROM service_requests
         GROUP BY service_type
         ORDER BY request_count DESC`
      ),
      safeQuery(
        pool,
        "technicianUtilization",
        `SELECT
           t.id AS technician_id,
           t.name AS technician_name,
           SUM(CASE WHEN LOWER(COALESCE(sr.status, '')) IN ('assigned', 'accepted', 'en_route_pickup', 'arrived_pickup', 'vehicle_loaded', 'enroute_drop', 'arrived_drop', 'service_completed', 'processing', 'en-route', 'on-the-way', 'arrived', 'in_progress', 'in-progress', 'awaiting_payment', 'payment_pending') THEN 1 ELSE 0 END) AS active_requests,
           COUNT(sr.id) AS total_assigned
         FROM technicians t
         LEFT JOIN service_requests sr ON sr.technician_id = t.id
         GROUP BY t.id, t.name
         ORDER BY total_assigned DESC, active_requests DESC`
      ),
      safeQuery(pool, "totalUsers", "SELECT COUNT(*) AS total FROM users WHERE COALESCE(status, '') <> 'deleted'"),
      safeQuery(pool, "totalTechnicians", "SELECT COUNT(*) AS total FROM technicians"),
      safeQuery(pool, "totalRequests", "SELECT COUNT(*) AS total FROM service_requests"),
      safeQuery(
        pool,
        "completedRequests",
        `SELECT COUNT(*) AS total
         FROM service_requests
         WHERE LOWER(COALESCE(status, '')) IN ('completed', 'paid', 'closed')`
      ),
      safeQuery(
        pool,
        "activeUsers",
        `SELECT COUNT(DISTINCT user_id) AS total
         FROM service_requests
         WHERE user_id IS NOT NULL
           AND created_at >= DATE_SUB(NOW(), INTERVAL 30 DAY)`
      ),
      safeQuery(
        pool,
        "totalRevenue",
        `SELECT IFNULL(SUM(p.amount), 0) AS total
         FROM payments p
         LEFT JOIN service_requests sr ON sr.id = p.service_request_id
         WHERE LOWER(COALESCE(p.status, '')) = 'completed'
           AND (sr.id IS NULL OR LOWER(COALESCE(sr.status, '')) <> 'cancelled')`
      ),
      safeQuery(
        pool,
        "monthlyRequests",
        // Not "year_month": that is a reserved word, and the query failed on every database.
        `SELECT ${istMonthSql("created_at")} AS month_key, COUNT(*) AS request_count
         FROM service_requests
         WHERE created_at >= ${monthStartSql(lastSixMonths()[0])}
         GROUP BY month_key
         ORDER BY month_key ASC`
      ),
      safeQuery(
        pool,
        "monthlyTechnicians",
        `SELECT ${istMonthSql("created_at")} AS month_key, COUNT(*) AS technician_count
         FROM technicians
         WHERE created_at >= ${monthStartSql(lastSixMonths()[0])}
         GROUP BY month_key
         ORDER BY month_key ASC`
      ),
    ]);

    const requestsOverTime = (requestsOverTimeRows || []).map((row) => ({
      date: row.day,
      count: Number(row.request_count || 0),
    })).filter((row) => row.date);

    const requestsPerDay = buildDailySeries(requestsOverTimeRows, daysBack);
    const peakHours = peakHoursRows.map((row) => ({
      hourOfDay: Number(row.hour_of_day || 0),
      requestCount: Number(row.request_count || 0),
    }));
    const issueCategoryBreakdown = serviceDistributionRows.map((row) => ({
      issueCategory: row.issue_category || "unknown",
      requestCount: Number(row.request_count || 0),
    }));
    const technicianUtilization = utilizationRows.map((row) => {
      const totalAssigned = Number(row.total_assigned || 0);
      const activeRequests = Number(row.active_requests || 0);
      return {
        technicianId: row.technician_id,
        technicianName: row.technician_name,
        activeRequests,
        totalAssigned,
        utilizationRate: totalAssigned > 0 ? Number(((activeRequests / totalAssigned) * 100).toFixed(2)) : 0,
      };
    });

    const monthlyData = buildLastSixMonthsSeries(monthlyRequestRows, monthlyTechnicianRows);
    const serviceDistribution = issueCategoryBreakdown.map((item, index) => ({
      name: item.issueCategory,
      value: item.requestCount,
      color: DISTRIBUTION_COLORS[index % DISTRIBUTION_COLORS.length],
    }));

    const totalTechnicians = Number(techniciansRows?.[0]?.total || 0);
    const totalUsers = Number(usersRows?.[0]?.total || 0);
    const activeUsers = Number(activeUsersRows?.[0]?.total || 0);
    const totalRequests = Number(totalRequestsRows?.[0]?.total || 0);
    const completedRequests = Number(completedRequestsRows?.[0]?.total || 0);
    const revenue = Number(revenueRows?.[0]?.total || 0);

    return res.json({
      totalTechnicians,
      totalRequests,
      completedRequests,
      activeUsers,
      revenue,
      requestsOverTime,
      serviceDistribution,
      requestsPerDay,
      peakHours,
      issueCategoryBreakdown,
      technicianUtilization,
      // Keep legacy keys for existing /admin analytics page compatibility.
      totalUsers,
      totalServiceRequests: totalRequests,
      totalRevenue: revenue,
      monthlyData,
    });
  } catch (error) {
    console.error("[admin.analytics] failed:", error?.message || error);
    return res.status(500).json({ error: "Failed to fetch analytics." });
  }
}

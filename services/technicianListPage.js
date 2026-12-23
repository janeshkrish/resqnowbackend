// The admin's list of technicians and applications (GET /api/technicians/list), one page at a time (LOAD-024):
// ?status=pending&limit=50&page=1. Those who wait come longest waiting first, the others newest first.
// A caller that sends no limit gets everyone who waits and the newest 200 of the others.

const STATUSES = ["pending", "approved", "rejected"];
const STATUS = "CASE WHEN LOWER(COALESCE(status, 'pending')) IN ('approved', 'rejected') THEN LOWER(status) ELSE 'pending' END";
const whole = (value, fallback, most) => {
  const number = Number.parseInt(value, 10);
  return Number.isInteger(number) ? Math.min(most, Math.max(1, number)) : fallback;
};

export async function technicianListPage(pool, query = {}) {
  const asked = String(query.status || "").toLowerCase();
  const status = STATUSES.includes(asked) ? asked : null;
  const paged = Number.isInteger(Number.parseInt(query.limit, 10));
  if (!paged) {
    const read = async (condition, limit) => (await pool.query(`SELECT * FROM technicians WHERE ${condition} ORDER BY created_at DESC, id DESC LIMIT ${limit}`))[0];
    if (status) return { paged, rows: await read(`${STATUS} = '${status}'`, status === "pending" ? 1000 : 200) };
    const [waiting, others] = await Promise.all([read(`${STATUS} = 'pending'`, 1000), read(`${STATUS} <> 'pending'`, 200)]);
    return { paged, rows: [...waiting, ...others].sort((a, b) => new Date(b.created_at || 0) - new Date(a.created_at || 0)) };
  }
  const limit = whole(query.limit, 50, 100);
  const page = whole(query.page, 1, 10_000);
  const order = status === "pending" ? "ASC" : "DESC";
  const [[rows], [groups]] = await Promise.all([
    pool.query(`SELECT * FROM technicians ${status ? `WHERE ${STATUS} = '${status}'` : ""} ORDER BY created_at ${order}, id ${order} LIMIT ${limit} OFFSET ${(page - 1) * limit}`),
    pool.query(`SELECT ${STATUS} AS stage, COUNT(*) AS n FROM technicians GROUP BY stage`),
  ]);
  const counts = Object.fromEntries(STATUSES.map((key) => [key, Number(groups.find((group) => group.stage === key)?.n) || 0]));
  return { paged, rows, page, counts, total: status ? counts[status] : STATUSES.reduce((sum, key) => sum + counts[key], 0) };
}

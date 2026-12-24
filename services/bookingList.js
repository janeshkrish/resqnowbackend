import { isRecordId, recordId } from "../models/identifiers.js";

// Lists of bookings are sent in pages, newest first (LOAD-014, 015):
//   ?limit=30            the newest 30, and every booking that is still open however old it is
//   ?limit=30&before=ID  the 30 before that one
//   ?show=past           only a part of the list (SHOW below)
// An app from before this change sends no limit: it gets the newest 200 and the open ones.
const WITHOUT_LIMIT = 200;
const MOST = 100;

const STATUS = "LOWER(COALESCE(status, ''))";
const CANCELLED = `${STATUS} IN ('cancelled', 'canceled', 'rejected')`;
// A paid towing job ends as "closed".
const DONE = `${STATUS} IN ('completed', 'paid', 'closed')`;
// The same rule as isPast in the app (src/lib/myRequests.ts): cancelled, or done and paid.
const PAST = `(${CANCELLED} OR ${STATUS} = 'paid' OR (${STATUS} IN ('completed', 'closed') AND LOWER(COALESCE(payment_status, '')) IN ('completed', 'paid')))`;
const SHOW = { past: PAST, "past-done": `(${PAST} AND NOT ${CANCELLED})`, done: DONE, cancelled: CANCELLED };
// A job the technician turned down is not a cancelled one in their own list: it says "You said no", under All.
const JOB_SHOW = { ...SHOW, cancelled: `${STATUS} IN ('cancelled', 'canceled')` };

/** Which bookings one page holds. `column` is whose list it is: user_id or technician_id. */
export async function bookingPage(pool, { column, owner, query = {} }) {
  if (!["user_id", "technician_id"].includes(column)) throw new TypeError("Unknown booking list.");
  const asked = Number.parseInt(query.limit, 10);
  const paged = Number.isInteger(asked);
  const limit = paged ? Math.min(MOST, Math.max(1, asked)) : WITHOUT_LIMIT;
  const parts = column === "technician_id" ? JOB_SHOW : SHOW;
  const show = Object.hasOwn(parts, String(query.show)) ? parts[query.show] : null;
  const before = recordId(query.before);
  const first = !isRecordId(before);

  const where = [`${column} = ?`];
  const params = [owner];
  if (show) where.push(show);
  if (!first) {
    const last = `(SELECT seen.created_at FROM service_requests seen WHERE seen.id = ? AND seen.${column} = ?)`;
    where.push(`(created_at < ${last} OR (created_at = ${last} AND id < ?))`);
    params.push(before, owner, before, owner, before);
  }
  const [[page], [open], [[counted]]] = await Promise.all([
    pool.query(`SELECT id FROM service_requests WHERE ${where.join(" AND ")} ORDER BY created_at DESC, id DESC LIMIT ${limit + 1}`, params),
    first && !show
      ? pool.query(`SELECT id FROM service_requests WHERE ${column} = ? AND NOT ${PAST} ORDER BY created_at DESC, id DESC LIMIT ${WITHOUT_LIMIT}`, [owner])
      : [[]],
    paged && first
      ? pool.query(`SELECT COUNT(*) AS total, SUM(${PAST}) AS past, SUM(${DONE}) AS done, SUM(${parts.cancelled}) AS cancelled FROM service_requests WHERE ${column} = ?`, [owner])
      : [[null]],
  ]);
  const ids = page.slice(0, limit).map((row) => String(row.id));
  return {
    paged,
    ids: [...new Set([...ids, ...open.map((row) => String(row.id))])],
    next: page.length > limit ? ids.at(-1) : null,
    ...(counted && { counts: { all: Number(counted.total) || 0, past: Number(counted.past) || 0, done: Number(counted.done) || 0, cancelled: Number(counted.cancelled) || 0 } }),
  };
}

/** What the app gets: a page when it asked for one, a plain list otherwise. */
export const bookingAnswer = ({ paged, next, counts }, items) => (paged ? { items, next, ...(counts && { counts }) } : items);

// India Standard Time day boundaries. The business runs in India; servers run in UTC.
const DAY_MS = 86_400_000;
const IST_OFFSET_MS = 330 * 60_000;

export const istDayStart = (ms) => Math.floor((ms + IST_OFFSET_MS) / DAY_MS) * DAY_MS - IST_OFFSET_MS;
/** The date in India, `daysAgo` days back, as YYYY-MM-DD. */
export const istDayKey = (ms, daysAgo = 0) => new Date(istDayStart(ms) + IST_OFFSET_MS - daysAgo * DAY_MS).toISOString().slice(0, 10);
export const istHour = (ms) => new Date(ms + IST_OFFSET_MS).getUTCHours();
export const istWeekday = (ms) => new Date(ms + IST_OFFSET_MS).getUTCDay();

// The same for SQL. Built from exact moments, so the answer does not depend on the time zone the
// database session uses; CURDATE() and DATE() do.
/** The moment a day started in India, `daysAgo` days back. */
export const istDayStartSql = (daysAgo = 0, now = Date.now()) => `FROM_UNIXTIME(${Math.floor((istDayStart(now) - daysAgo * DAY_MS) / 1000)})`;
/** A time column as the clock in India showed it. */
export const istClockSql = (column) => `DATE_ADD(TIMESTAMP'1970-01-01 00:00:00', INTERVAL (UNIX_TIMESTAMP(${column}) + 19800) SECOND)`;
export const istDaySql = (column) => `DATE_FORMAT(${istClockSql(column)}, '%Y-%m-%d')`;
export const istMonthSql = (column) => `DATE_FORMAT(${istClockSql(column)}, '%Y-%m')`;
export const istHourSql = (column) => `HOUR(${istClockSql(column)})`;

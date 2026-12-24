import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import mysql from "mysql2/promise";
import { buildDailySeries } from "../controllers/analyticsController.js";
import { istClockSql, istDayKey, istDaySql, istDayStartSql, istHourSql, istMonthSql } from "../services/istTime.js";

// "Today" is the day in India. The database and the server run on UTC, so CURDATE() started the day
// at 5:30 in the morning: payments after midnight were counted on the day before.

const enabled = Boolean(process.env.APP_ANALYTICS_TEST_DB || process.env.DISPATCH_TEST_REDIS_URL);

test("the day starts at midnight in India", () => {
  assert.equal(istDayKey(Date.parse("2026-12-22T18:29:59Z")), "2026-12-22");
  assert.equal(istDayKey(Date.parse("2026-12-22T18:30:00Z")), "2026-12-23");
  assert.equal(istDayKey(Date.parse("2026-12-31T20:00:00Z"), 1), "2026-12-31");
});

test("a day chart has every day, with the counts on the right one", () => {
  const now = Date.parse("2026-12-22T19:00:00Z"); // 00:30 on the 23rd in India
  assert.deepEqual(buildDailySeries([{ day: "2026-12-23", request_count: "2" }, { day: "2026-12-21", request_count: 1 }], 3, now),
    [{ day: "2026-12-21", requestCount: 1 }, { day: "2026-12-22", requestCount: 0 }, { day: "2026-12-23", requestCount: 2 }]);
});

test("the database gives the same day, whatever time zone its session uses", { skip: !enabled && "needs the throwaway MySQL" }, async () => {
  const connection = await mysql.createConnection({ host: "127.0.0.1", port: Number(process.env.APP_ANALYTICS_TEST_PORT || 13307), user: "root",
    password: process.env.APP_ANALYTICS_TEST_PASSWORD || "analytics-test-only", dateStrings: true, allowPublicKeyRetrieval: true });
  try {
    const now = Date.parse("2026-12-31T20:00:00Z"); // 01:30 on 1 January in India
    for (const zone of ["+00:00", "+05:30", "-08:00"]) {
      await connection.query("SET time_zone = ?", [zone]);
      const paid = "FROM_UNIXTIME(1798741800)"; // 00:00 on 1 January 2027 in India
      const [[row]] = await connection.query(`SELECT ${istDaySql(paid)} AS day, ${istMonthSql(paid)} AS month, ${istHourSql("FROM_UNIXTIME(1798743600)")} AS hour,
        ${istClockSql(paid)} AS clock, ${paid} >= ${istDayStartSql(0, now)} AS today, ${paid} >= ${istDayStartSql(-1, now)} AS tomorrow`);
      assert.deepEqual({ ...row, clock: String(row.clock).slice(0, 19) }, { day: "2027-01-01", month: "2027-01", hour: 0, clock: "2027-01-01 00:00:00", today: 1, tomorrow: 0 }, zone);
    }
  } finally { await connection.end(); }
});

test("no screen asks the database what day it is", () => {
  const offenders = [];
  for (const folder of ["controllers", "routes", "services", "repositories"]) {
    for (const file of fs.readdirSync(new URL(`../${folder}/`, import.meta.url))) {
      if (!file.endsWith(".js") || file.endsWith(".test.js")) continue;
      const text = fs.readFileSync(new URL(`../${folder}/${file}`, import.meta.url), "utf8").replace(/^\s*(\/\/|\*).*$/gm, "");
      if (/CURDATE\(\)|CURRENT_DATE/i.test(text)) offenders.push(`${folder}/${file}`);
    }
  }
  assert.deepEqual(offenders, [], "use istDayStartSql / istDaySql from services/istTime.js");
});

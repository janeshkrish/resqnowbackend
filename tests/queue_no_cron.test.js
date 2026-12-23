import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

// package.json overrides cron-parser with the patched 5.x (GHSA-r9w7-75q6-r884). BullMQ 5 was written
// for cron-parser 4 and uses it only for recurring jobs with a cron pattern, which would now fail.
// The dispatch queue has none. To add one, move to BullMQ 6 first (it uses cron-parser 5 itself).
test("no queue job uses a recurring pattern, which BullMQ 5 cannot run with the patched cron-parser", () => {
  const files = ["index.js", ...["services", "controllers", "routes"].flatMap((folder) =>
    readdirSync(folder, { recursive: true }).filter((name) => /\.m?js$/.test(name)).map((name) => `${folder}/${name}`))];
  const recurring = files.filter((file) => {
    const source = readFileSync(file, "utf8");
    return /upsertJobScheduler|getNextMillis/.test(source) || (/from ["']bullmq["']/.test(source) && /\brepeat\s*:/.test(source));
  });
  assert.ok(files.length > 50);
  assert.deepEqual(recurring, []);
});

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { COLUMN_TARGETS, POLYMORPHIC, UNLINKED_TABLES } from "../models/relationships.js";
import { TABLES } from "../models/schema/index.js";

// An admin could not delete a technician who had a truck, a driver or a payout: a row in a table the
// delete did not know about still pointed at them, and the database refused. This finds the next such table.

test("deleting a technician deals with every table that points at one", async () => {
  const source = await readFile(new URL("../routes/admin.js", import.meta.url), "utf8");
  const start = source.indexOf('router.delete("/technicians/:id"');
  const route = source.slice(start, source.indexOf("\nrouter.", start + 10));
  const targets = new Set(["technicians", "technician_fleet_vehicles", "technician_team_members"]);
  let links = 0;
  for (const [table, sql] of Object.entries(TABLES)) {
    if (table === "technicians" || UNLINKED_TABLES.includes(table)) continue;
    for (const [, column] of sql.matchAll(/^\s*(\w+)\s+CHAR\(36\)/gm)) {
      if (!targets.has(COLUMN_TARGETS[column]) || POLYMORPHIC[table]?.[column]) continue;
      links += 1;
      const table_ = `\\b${table}\\b`;
      assert.match(route, new RegExp(`(DELETE FROM|UPDATE) ${table_}|"${table}",\\s*"id"`), `${table}.${column} still points at the technician`);
    }
  }
  assert.ok(links >= 20, `found only ${links} links: the check itself is broken`);
  assert.match(route, /assigned_vehicle_id = NULL/);
  assert.match(route, /assigned_employee_id = NULL/);
  assert.ok(route.indexOf("DELETE FROM technician_team_members") < route.indexOf("DELETE FROM technician_fleet_vehicles"), "drivers go before the trucks they drive");
});

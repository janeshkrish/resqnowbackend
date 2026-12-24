import assert from "node:assert/strict";
import { after, beforeEach, mock, test } from "node:test";
import mysql from "mysql2/promise";
import { NO_TRUCK_NUMBER, truckNumber } from "../services/truckNumber.js";

// T-51: a technician saw "TBD-FLATBED" as the truck's number plate and "tech-…@resqnow.invalid" as their
// own email address, and could save "12" as a driver's phone number.

Object.assign(process.env, { DB_HOST: "simulated.invalid", DB_MIGRATION_MODE: "off", DB_USER: "simulated", DB_PASSWORD: "simulated", DB_NAME: "simulated" });

const OWNER = "22222222-2222-4222-8222-222222222222";
const TRUCK = "33333333-3333-4333-8333-333333333333";
const DRIVER = "44444444-4444-4444-8444-444444444444";
let truck;
let driver;
let writes;
const query = async (sql, params = []) => {
  if (sql === "SELECT 1") return [[{ result: 1 }]];
  if (/^\s*(UPDATE|INSERT)/.test(sql)) {
    writes.push(params);
    if (/UPDATE technician_fleet_vehicles/.test(sql)) [truck.vehicle_type, truck.vehicle_number, truck.capacity, truck.status] = params;
    return [{ affectedRows: 1, insertId: DRIVER }];
  }
  if (/FROM technician_fleet_vehicles/.test(sql)) return [[{ ...truck }]];
  if (/FROM technician_team_members|technician_employees/.test(sql)) return [[{ ...driver }]];
  if (/FROM technicians/.test(sql)) return [[{ id: OWNER, service_type: "towing", specialties: JSON.stringify(["towing"]) }]];
  throw new Error(`Unexpected simulated query: ${sql}`);
};
const pool = { query, execute: query, end: async () => {} };
mock.method(mysql, "createPool", () => pool);
const db = await import("../db.js");
const { default: router } = await import("../routes/technicians.js");
beforeEach(async () => {
  await db.closePool();
  writes = [];
  truck = { id: TRUCK, technician_id: OWNER, vehicle_type: "flatbed", vehicle_number: "TBD-FLATBED", capacity: null, status: "available" };
  driver = { id: DRIVER, technician_id: OWNER, name: "Ravi", phone: "12", role: "driver", status: "active", assigned_vehicle: TRUCK, assigned_vehicle_id: TRUCK,
    assigned_vehicle_number: "TBD-FLATBED", assigned_vehicle_type: "flatbed", assigned_vehicle_status: "available" };
});
after(async () => { await db.closePool(); mock.restoreAll(); });

async function call(method, path, { body = {}, params = {} } = {}) {
  const handler = router.stack.find((entry) => entry.route?.path === path && entry.route.methods[method])?.route.stack.at(-1).handle;
  assert.ok(handler, `${method} ${path} exists`);
  const res = { statusCode: 200, body: null, status(code) { this.statusCode = code; return this; }, json(value) { this.body = value; return this; } };
  await handler({ technicianId: OWNER, params, body, query: {} }, res);
  return res;
}

test("a missing number plate is recognised however it was saved", () => {
  for (const value of ["TBD-FLATBED", "tbd-wheel_lift", "", null, "  ", NO_TRUCK_NUMBER]) assert.equal(truckNumber(value), "");
  assert.equal(truckNumber(" TN 37 AB 1234 "), "TN 37 AB 1234");
});

test("the truck list says the number is not added yet", async () => {
  const { body } = await call("get", "/vehicles");
  assert.deepEqual([body[0].vehicle_number, body[0].needs_number], [NO_TRUCK_NUMBER, true]);
  truck.vehicle_number = "TN 37 AB 1234";
  assert.deepEqual([(await call("get", "/vehicles")).body[0].vehicle_number, (await call("get", "/vehicles")).body[0].needs_number], ["TN 37 AB 1234", false]);
});

test("saving the form without touching the number keeps the truck; typing one saves it", async () => {
  const kept = await call("patch", "/vehicles/:id", { params: { id: TRUCK }, body: { vehicle_type: "flatbed", vehicle_number: NO_TRUCK_NUMBER, status: "offline" } });
  assert.equal(kept.statusCode, 200, JSON.stringify(kept.body));
  assert.deepEqual([truck.vehicle_number, truck.status], ["TBD-FLATBED", "offline"]);
  const typed = await call("patch", "/vehicles/:id", { params: { id: TRUCK }, body: { vehicle_number: "tn 37 ab 1234" } });
  assert.deepEqual([typed.body.vehicle_number, truck.vehicle_number], ["TN 37 AB 1234", "TN 37 AB 1234"]);
});

test("a new truck needs a real number", async () => {
  for (const vehicle_number of ["TBD-FLATBED", NO_TRUCK_NUMBER, " "]) assert.equal((await call("post", "/vehicles", { body: { vehicle_type: "flatbed", vehicle_number } })).statusCode, 400);
  assert.equal(writes.length, 0);
});

test("a team member needs a real mobile number", async () => {
  for (const phone of ["12", "0000000000", "abcd"]) {
    const refused = await call("post", "/employees", { body: { name: "Ravi", phone, role: "driver", status: "active" } });
    assert.deepEqual([refused.statusCode, refused.body.code], [400, "invalid_phone"], phone);
  }
  const wrong = await call("patch", "/employees/:id", { params: { id: DRIVER }, body: { phone: "99" } });
  assert.equal(wrong.statusCode, 400);
  assert.equal(writes.length, 0);
});

test("someone saved earlier with a wrong number can still be switched off", async () => {
  const saved = await call("patch", "/employees/:id", { params: { id: DRIVER }, body: { name: "Ravi", phone: "12", status: "inactive" } });
  assert.equal(saved.statusCode, 200, JSON.stringify(saved.body));
  assert.equal(writes.length, 1);
});

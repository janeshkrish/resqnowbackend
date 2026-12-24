import assert from "node:assert/strict";
import test from "node:test";
import { jobDispatchService } from "../services/jobDispatchService.js";
import { processNewDispatchJob } from "../services/dispatchQueueService.js";
import { parseTechnicianRangeKm, technicianRangeKm } from "../services/technicianRange.js";

// Checklist #44. A booking goes to every technician at once (#42), but only to those who do
// this service, for this vehicle and its subtype, within the distance they travel. One booking
// (a flat tyre on a commuter bike) against technicians who each miss exactly one rule, through
// the real matching and the real price lookup.

const REQUEST = "44444444-4444-4444-8444-444444444444";
const AT = { lat: 13.0600, lng: 80.2600 };
const KM = 1 / 111; // degrees of latitude per km
const tech = (n) => `00000000-0000-4000-8000-00000000000${n}`;

const flatTyre = (vehicle, subtypes) => ({ service_name: "flat-tire", service_domain: "flat-tire", vehicle_categories: [vehicle],
  flat_tire_vehicle_pricing: { [vehicle]: { service_charge: 99, visit_charge: 50,
    subcategories: subtypes.map((id) => ({ id, label: id, tube_tyre_price: 99, tubeless_price: 120 })) } } });
const battery = { service_name: "battery", service_domain: "battery", vehicle_categories: ["bike"],
  battery_vehicle_pricing: { bike: { service_charge: 300, visit_charge: 50 } } };

const technician = (n, { km = 2, range = 10, services = ["flat-tire"], vehicles = ["bike"], costs = [flatTyre("bike", ["commuter-bike", "scooter"])] } = {}) => ({
  id: tech(n), name: `T${n}`, status: "approved", is_active: 1, is_available: 1, current_job_id: null,
  service_type: services[0], specialties: JSON.stringify(services), service_costs: JSON.stringify(costs),
  vehicle_types: JSON.stringify(vehicles), latitude: AT.lat + km * KM, longitude: AT.lng, service_area_range: range,
});

const everyone = [
  technician(1),                                                                              // does it all, 2 km
  technician(2, { services: ["battery"], costs: [battery] }),                                 // wrong service
  technician(3, { vehicles: ["car"], costs: [flatTyre("car", ["sedan"])] }),                  // cars only
  technician(4, { costs: [flatTyre("bike", ["scooter", "sports-bike"])] }),                   // bikes, but not commuter bikes
  technician(5, { km: 15 }),                                                                  // 15 km away, covers 10
  technician(6, { km: 40, range: 0 }),                                                        // cleared their range, 40 km away
  technician(7, { km: 6, range: 8 }),                                                         // 6 km straight, 12 km by road
  technician(8, { km: 5, range: null }),                                                      // no range set, 5 km away
];
const roadKm = { [tech(7)]: 12 };

function booking(changes = {}) {
  const row = { id: REQUEST, user_id: 1, status: "pending", technician_id: null, service_type: "bike-flat-tire", vehicle_type: "bike",
    vehicle_subtype: "commuter-bike", request_details_json: JSON.stringify({ answers: { tyretype: "tubeless" } }),
    address: "Anna Salai", location_lat: AT.lat, location_lng: AT.lng, amount: 0, payment_method: "cash", ...changes };
  const offered = [];
  const prices = [];
  const run = async (sql, args = []) => {
    if (/^SELECT \* FROM technicians WHERE status/.test(sql.trim())) return [everyone.map((t) => ({ ...t }))];
    if (/FROM technician_services/.test(sql)) return [[]]; // prices come from the profile
    if (/FROM service_requests/.test(sql)) return [[{ ...row }]];
    if (/INSERT INTO dispatch_offers/.test(sql)) { offered.push(args[1]); prices.push(JSON.parse(args.find((arg) => /earnings_source/.test(String(arg))))); return [{ insertId: offered.length }]; }
    if (/UPDATE dispatch_offers/.test(sql)) return [{ affectedRows: 0 }];
    if (/FROM dispatch_offers/.test(sql)) return [[]];
    if (/INSERT INTO notifications/.test(sql)) return [{ affectedRows: 1 }];
    throw new Error(`Unexpected SQL: ${sql}`);
  };
  const connection = { query: run, execute: run, beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {}, release() {} };
  return { offered, prices, pool: { query: run, execute: run, getConnection: async () => connection } };
}

const quiet = async (fn) => {
  const saved = [console.log, console.warn];
  console.log = console.warn = () => {};
  try { return await fn(); } finally { [console.log, console.warn] = saved; }
};

async function dispatch(db) {
  const routeProvider = async ({ points }) => {
    const id = everyone.find((t) => Math.abs(t.latitude - points[0].lat) < 1e-9)?.id;
    const straight = Math.abs(points[0].lat - AT.lat) / KM;
    return { distanceKm: roadKm[id] ?? straight * 1.1, durationMinutes: straight * 2 };
  };
  const findTechnicians = (request) => jobDispatchService.findTopTechnicians(request, null, { pool: db.pool, routeProvider });
  const alerts = [];
  const sockets = { notifyUser() {}, notifyAdmins() {}, notifyTechnician() {},
    io: { to: (room) => ({ emit: (event) => { if (event === "JOB_ALERT") alerts.push(room); } }) } };
  const result = await quiet(() => processNewDispatchJob({ jobId: REQUEST }, { pool: db.pool, sockets, findTechnicians,
    scheduleTimeout: async () => {}, requeue: async () => {} }));

  return { result, alerts };
}

test("a booking is offered only to technicians who match the service, vehicle, subtype and distance", async () => {
  const db = booking();
  const { result, alerts } = await dispatch(db);
  assert.deepEqual([...db.offered].sort(), [tech(1), tech(8)], "only the two who match every rule get an offer");
  assert.deepEqual(alerts.sort(), [`technician_${tech(1)}`, `technician_${tech(8)}`]);
  assert.deepEqual([...result.technicianIds].sort(), [tech(1), tech(8)]);
});

// Nobody signs up for "SOS" or "Something else" (T-01), so these used to reach no one at all.
test("an SOS goes to every free technician in range, whatever they usually repair", async () => {
  const db = booking({ service_type: "bike-emergency", vehicle_subtype: null, request_details_json: null });
  const { alerts } = await dispatch(db);
  assert.deepEqual([...db.offered].sort(), [tech(1), tech(2), tech(3), tech(4), tech(8)], "all but those too far away");
  assert.equal(alerts.length, 5);
  for (const price of db.prices) {
    assert.equal(price.earnings_source, "platform_base");
    assert.equal(price.technician_earning, 500, "the Other price in Admin > Pricing");
  }
});

test("\"Something else\" goes to every free technician in range who takes the vehicle", async () => {
  const db = booking({ service_type: "bike-other", vehicle_subtype: null, request_details_json: null });
  await dispatch(db);
  assert.deepEqual([...db.offered].sort(), [tech(1), tech(2), tech(4), tech(8)], "not the one who only repairs cars");
});

test("Admin's own price is never used for a service technicians price themselves", async () => {
  const { buildDispatchPricingSnapshot, readDispatchPricingSnapshot } = await import("../services/dispatchPricingService.js");
  const offer = (service_type) => buildDispatchPricingSnapshot({ request: { id: REQUEST, service_type, vehicle_type: "bike", payment_method: "cash" }, technicianId: tech(1),
    estimateEarning: async () => ({ amount: 500, currency: "INR", source: "platform_base", breakdown: {} }) });
  const sos = await offer("bike-emergency");
  assert.equal(readDispatchPricingSnapshot(sos).technician_earning, 500);
  await assert.rejects(offer("bike-battery"), { code: "pricing_unavailable" });
  assert.equal(readDispatchPricingSnapshot({ ...sos, pricing_breakdown: { ...sos.pricing_breakdown, service_type: "bike-battery" } }), null);
});

test("why each of the others was left out", () => {
  const request = { id: REQUEST, service_type: "bike-flat-tire", vehicle_type: "bike", vehicle_subtype: "commuter-bike",
    location_lat: AT.lat, location_lng: AT.lng };
  const reasons = Object.fromEntries(jobDispatchService.analyzeTechnicians(request, everyone).analysis
    .map((row) => [row.technicianId, row.reasons]));
  assert.deepEqual(reasons[tech(2)], ["service_mismatch"]);
  assert.deepEqual(reasons[tech(3)], ["vehicle_mismatch"]);
  assert.deepEqual(reasons[tech(4)], [], "a subtype they didn't price is caught by the price check, as #41 does");
  assert.deepEqual(reasons[tech(5)], ["out_of_range"]);
  assert.deepEqual(reasons[tech(6)], ["out_of_range"], "a cleared range is 10 km, not anywhere");
  assert.deepEqual(reasons[tech(8)], []);
});

test("ranges: unset or 0 means 10 km; a technician can save 1 to 200 km", () => {
  assert.equal(technicianRangeKm({ service_area_range: 0 }), 10);
  assert.equal(technicianRangeKm({ service_area_range: null }), 10);
  assert.equal(technicianRangeKm({ service_area_range: "25" }), 25);
  for (const bad of ["", 0, -5, "abc", 500, null, true]) assert.equal(parseTechnicianRangeKm(bad), null, String(bad));
  assert.equal(parseTechnicianRangeKm("15"), 15);
  assert.equal(parseTechnicianRangeKm(1), 1);
});

test("the profile and sign-up refuse a range that would mean no limit", async () => {
  const { readFileSync } = await import("node:fs");
  const source = readFileSync(new URL("../routes/technicians.js", import.meta.url), "utf8");
  assert.match(source, /const range = parseTechnicianRangeKm\(service_area_range\);\s+if \(range == null\)/);
  assert.match(source, /service_area_range: parseTechnicianRangeKm\(serviceAreaRange\) \?\? DEFAULT_TECHNICIAN_RANGE_KM/);
});

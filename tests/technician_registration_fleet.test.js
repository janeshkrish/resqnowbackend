import assert from "node:assert/strict";
import { after, beforeEach, mock, test } from "node:test";
import mysql from "mysql2/promise";
import * as db from "../db.js";
import techniciansRouter from "../routes/technicians.js";
import adminRouter from "../routes/admin.js";
import { reassignMonitoredRequest } from "../services/operationsCommandCenterService.js";
import { jobDispatchService } from "../services/jobDispatchService.js";
import EmailTemplate from "../models/EmailTemplate.js";
import { readPricingMetadata } from '../services/vehicleServiceCompatibility.js';

// Replace the database driver before any route opens a pool. No real DB or mail provider is used.
process.env.DB_HOST = "simulated.invalid";
process.env.DB_MIGRATION_MODE = "off";
process.env.DB_USER = "simulated";
process.env.DB_PASSWORD = "simulated";
process.env.DB_NAME = "simulated";
process.env.JWT_SECRET = "simulated-jwt-secret";
delete process.env.ADMIN_EMAIL;
let state;
const clone = value => JSON.parse(JSON.stringify(value));
const pricing = [{ service_domain: "towing", vehicle_categories: ["car"],
  towing_fleet_types: ["flatbed", "wheel-lift", "heavy-duty-wrecker"],
  towing_vehicle_pricing: { car: { base_charge: 900, extra_km_charge: 30 } },
}];
const payload = () => ({ name: "Simulated operator", phone: "9876543210", email: "operator@example.invalid",
  password: "simulated-password", specialties: ["towing"], vehicle_types: { car: true },
  service_costs: clone(pricing), pricing_config: clone(pricing),
});

async function query(sql, params = []) {
  if (sql === "SELECT 1") return [[{ result: 1 }]];
  if (/FROM email_templates/.test(sql)) return [[{ enabled: 0, is_enabled: 0 }]];
  if (/FROM technician_fleet_vehicles/.test(sql)) return [clone(state.fleet)];
  if (/FROM dispatch_offers|FROM technician_services/.test(sql)) return [[]];
  if (/FROM service_requests/.test(sql)) return [state.request ? [clone(state.request)] : []];
  if (/FROM technicians/.test(sql)) {
    if (/WHERE email =/.test(sql)) return [state.technicians.filter(row => row.email === params[0])];
    if (/WHERE id =/.test(sql)) return [state.technicians.filter(row => String(row.id) === String(params[0]))];
    return [clone(state.technicians)];
  }
  throw new Error(`Unexpected query: ${sql}`);
}

async function execute(sql, params = []) {
  if (/INSERT INTO technician_service_pricing\s*\(/.test(sql)) {
    state.dynamicPricing.push(JSON.parse(params[6]));
    return [{ affectedRows: 1 }];
  }
  if (/INSERT INTO technician_services\s*\(/.test(sql)) {
    for (let index = 0; index < params.length; index += 20) state.normalizedPricing.push(JSON.parse(params[index + 19]));
    return [{ affectedRows: 1 }];
  }
  if (/INSERT INTO technicians\s*\(/.test(sql)) {
    const columns = sql.match(/INSERT INTO technicians\s*\(([^)]*)\)/s)[1].split(",").map(column => column.trim());
    state.technicians.push({ id: 7, ...Object.fromEntries(columns.map((column, index) => [column, params[index]])) });
    return [{ insertId: 0, affectedRows: 1 }];
  }
  if (/DELETE FROM technician_fleet_vehicles/.test(sql)) { state.fleet = []; return [{ affectedRows: 1 }]; }
  if (/INSERT INTO technician_fleet_vehicles/.test(sql)) {
    if (state.failFleetInsert) throw new Error("Simulated fleet storage failure");
    for (let index = 0; index < params.length; index += 5) {
      const [id, technician_id, vehicle_type, vehicle_number, status] = params.slice(index, index + 5);
      if (state.fleet.some(row => row.technician_id === technician_id && row.vehicle_number === vehicle_number)) throw new Error("Duplicate vehicle number");
      state.fleet.push({ id, technician_id, vehicle_type, vehicle_number, status });
    }
    return [{ affectedRows: 1 }];
  }
  if (/UPDATE technicians/.test(sql)) {
    const row = state.technicians.find(item => String(item.id) === String(params.at(-1)));
    const fields = [...sql.matchAll(/([a-z_]+)\s*=\s*\?/g)].map(match => match[1]);
    fields.forEach((field, index) => { row[field] = params[index]; });
    return [{ affectedRows: 1 }];
  }
  if (/UPDATE service_requests/.test(sql)) { state.request.technician_id = null; state.request.status = "pending"; return [{ affectedRows: 1 }]; }
  if (/technician_services|technician_service_pricing|dispatch_offers|notifications/.test(sql)) return [{ affectedRows: 1 }];
  throw new Error(`Unexpected execute: ${sql}`);
}

const pool = { query, execute, end: async () => {}, getConnection: async () => {
  let before;
  return { query, execute, beginTransaction: async () => { before = clone(state); },
    commit: async () => { state.commits++; },
    rollback: async () => { state = { ...before, rollbacks: state.rollbacks + 1 }; }, release: () => {},
  };
} };
const driverMock = mock.method(mysql, "createPool", () => pool);
const emailTemplateMock = mock.method(EmailTemplate, "findOne", async () => null);
beforeEach(() => { state = { technicians: [], fleet: [], request: null, commits: 0, rollbacks: 0, dynamicPricing: [], normalizedPricing: [] }; });
after(async () => { await db.closePool(); driverMock.mock.restore(); emailTemplateMock.mock.restore(); });

function handler(router, path, method) {
  const route = router.stack.find(layer => layer.route?.path === path && layer.route.methods[method]);
  assert.ok(route, `Missing route ${method} ${path}`);
  return route.route.stack.at(-1).handle;
}
const response = () => ({ statusCode: 200, body: null, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } });

for (const path of ["/register", "/create"]) {
  test(`${path} commits charging capabilities in profile, normalized rates and dynamic pricing JSON`, async () => {
    const tier = { vehicle_subtype: 'scooter', service_charge: 400, visit_charge: 100,
      supported_connectors: 'home,brand', supported_ev_brands: 'Ather, Ola' };
    const costs = [{ service_domain: 'ev-charging', vehicle_categories: ['ev'],
      vehicle_pricing: { ev: { service_charge: 400, visit_charge: 100, selected_subcategories: ['scooter'], subcategories: { scooter: tier } } } }];
    const res = response();
    await handler(techniciansRouter, path, 'post')({ body: { ...payload(), specialties: ['ev-charging'], vehicle_types: { ev: true },
      consent: { agreed: true }, technician_agreement_accepted: true,
      service_costs: costs, pricing_config: costs, dynamic_pricing_config: [{ service_id: 8, vehicle_category_id: 4,
        pricing_json: { service_domain: 'ev-charging', vehicle_type: 'ev', ...tier } }] } }, res);
    assert.equal(res.statusCode, 201, JSON.stringify(res.body));
    assert.equal(state.commits, 1);
    assert.equal(state.dynamicPricing[0].supported_connectors, 'home,brand');
    assert.equal(state.dynamicPricing[0].supported_ev_brands, 'Ather, Ola');
    assert.equal(readPricingMetadata(state.normalizedPricing[0]).subcategories.scooter.supported_connectors, 'home,brand');
    assert.deepEqual(JSON.parse(state.technicians[0].service_costs), costs);
  });
  test(`${path} stores every selected towing truck in the registration transaction`, async () => {
    const res = response();
    await handler(techniciansRouter, path, "post")({ body: payload() }, res);
    assert.equal(res.statusCode, 201);
    assert.deepEqual(state.fleet.map(row => row.vehicle_type), ["flatbed", "wheel-lift", "heavy-duty-wrecker"]);
    assert.equal(state.commits, 1);
    assert.deepEqual(JSON.parse(state.technicians[0].service_costs)[0].towing_fleet_types, ["flatbed", "wheel-lift", "heavy-duty-wrecker"]);
  });
  test(`${path} rolls back the technician when fleet persistence fails`, async () => {
    state.failFleetInsert = true;
    const res = response();
    await handler(techniciansRouter, path, "post")({ body: payload() }, res);
    assert.ok(res.statusCode >= 400);
    assert.equal(state.technicians.length, 0);
    assert.equal(state.commits, 0);
    assert.equal(state.rollbacks, 1);
  });
}

test("an admin pricing edit preserves actual fleet records and unavailable status", async () => {
  state.technicians = [{ id: 7, name: "Towing operator", specialties: '["towing"]', service_type: "towing", service_costs: JSON.stringify(pricing) }];
  const fleet = [{ id: 11, technician_id: 7, vehicle_type: "flatbed", vehicle_number: "TN01AB1234", capacity: "3 tonnes", status: "offline" }];
  state.fleet = clone(fleet);
  const res = response();
  await handler(adminRouter, "/technician/:id/pricing", "put")({ params: { id: "7" }, body: { service_costs: clone(pricing) } }, res);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.deepEqual(state.fleet, fleet);
});

const ready = (id, latitude = 11.0168) => ({ id, name: "Operator", status: "approved", is_active: 1, is_available: 1,
  current_job_id: null, service_type: "towing", vehicle_types: '{"car":true}', specialties: '["towing"]',
  latitude, longitude: 76.9558, service_area_range: 25,
});
function matchingScenario() {
  state.request = { id: 101, user_id: 41, service_type: "car-towing", vehicle_type: "car", tow_truck_type: "wheel-lift", technician_id: null,
    location_lat: 11.0168, location_lng: 76.9558, status: "pending" };
  state.technicians = [ready(8), ready(9, 11.02)];
  state.fleet = [
    { technician_id: 8, vehicle_type: "flatbed", status: "available" },
    { technician_id: 9, vehicle_type: "wheel-lift", status: "available" },
  ];
}

test("the per-request admin audit evaluates the actual truck requirement and current equipment", async () => {
  matchingScenario();
  state.request.route_distance_km = 10;
  const audit = async () => {
    const res = response();
    await handler(adminRouter, "/dispatch-audit/:requestId", "get")({ params: { requestId: "101" } }, res);
    assert.equal(res.statusCode, 200);
    return res.body;
  };
  // Dispatch sends no offer without a price, so the page must not say "Yes" (#41).
  const unpriced = await audit();
  assert.equal(unpriced.criteria.requiredTowTruckType, "wheel-lift");
  assert.equal(unpriced.summary.eligible_count, 0);
  assert.equal(unpriced.summary.rejection_reason_counts.no_price, 1);
  assert.deepEqual(unpriced.technicians.find((row) => String(row.technician_id) === "9").reject_reasons, ["no_price"]);

  state.technicians[1].service_costs = JSON.stringify([{ service_domain: "towing", vehicle_type: "car", base_price: 900, free_km: 5, per_km_price: 30 }]);
  const priced = await audit();
  assert.equal(priced.summary.eligible_count, 1);
  assert.equal(priced.summary.rejection_reason_counts.no_price, undefined);

  // Nobody knows where they are: the page says so, never "0 km", and lists them last (T-55).
  Object.assign(state.technicians[1], { latitude: null, longitude: null });
  const lost = (await audit()).technicians;
  assert.equal(String(lost.at(-1).technician_id), "9");
  assert.deepEqual([lost.at(-1).distance_km, lost.at(-1).reject_reasons], [null, ["missing_location"]]);
});

test("operations reassignment retains a compatible candidate", async t => {
  matchingScenario();
  t.mock.method(jobDispatchService, "dispatchJob", async () => {});
  const result = await reassignMonitoredRequest({ requestId: 101 });
  assert.equal(result.success, true);
  assert.deepEqual(result.candidates.map(row => row.technicianId), [9]);
});

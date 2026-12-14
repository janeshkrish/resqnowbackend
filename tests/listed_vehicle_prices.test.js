import assert from "node:assert/strict";
import test from "node:test";

import { normalizeTechnicianPricingEntries } from "../models/technicianPricing.js";
import { hasOfferPrice } from "../services/dispatchPricingService.js";
import { resolveFlatTirePrice } from "../services/pricingEstimator.js";
import { estimateTechnicianEarningForRequest } from "../services/technicianEarningsService.js";
import { subcategoryPrices } from "../services/vehicleClasses.js";

// Checklist #41. A flat tyre on a Honda Shine, with an approved, free technician 70 m away: no offer.
// Their prices were saved as a list of vehicle types, and dispatch looked them up by name.

const TECH = "11111111-1111-4111-8111-111111111111";
const request = { id: "22222222-2222-4222-8222-222222222222", service_type: "bike-flat-tire", vehicle_type: "bike",
  vehicle_subtype: "commuter-bike", request_details_json: JSON.stringify({ answers: { tyretype: "tubeless" } }) };
const price = (id) => ({ id, label: id, tube_tyre_price: 99, tubeless_price: 120 });
const profile = (subcategories) => [{ service_name: "flat-tire", service_domain: "flat-tire", vehicle_categories: ["bike"],
  flat_tire_vehicle_pricing: { bike: { service_charge: 99, visit_charge: 50, subcategories } } }];
const asList = profile([price("commuter-bike"), price("scooter")]);
const byName = profile({ "commuter-bike": price("commuter-bike"), scooter: price("scooter") });
const scooterOnly = profile([price("scooter")]);

// Prices are read from technician_services, or from the profile when that table has no row.
const sources = (costs) => [
  normalizeTechnicianPricingEntries(costs).map((row) => ({ ...row, metadata: JSON.stringify(row.metadata) })), []].map((rows) => ({
  request, technicianId: TECH, technician: { id: TECH, service_costs: JSON.stringify(costs) },
  connection: { query: async (sql) => (/technician_services/.test(sql) ? [rows] : [[{ service_costs: JSON.stringify(costs) }]]) } }));

test("a technician is paid the same whether their prices were saved as a list or by name", async () => {
  for (const costs of [byName, asList]) for (const source of sources(costs)) {
    assert.equal((await estimateTechnicianEarningForRequest({ ...source, requireRegisteredPricing: true }))?.amount, 170);
    assert.equal(await hasOfferPrice(source), true);
  }
});

test("a vehicle type the technician did not price still brings no offer", async () => {
  for (const source of sources(scooterOnly)) assert.equal(await hasOfferPrice(source), false);
});

test("a price that could not be read is an error, not a missing price", async () => {
  const [source] = sources(asList);
  await assert.rejects(hasOfferPrice({ ...source, estimateEarning: async () => { throw new Error("database down"); } }));
});

test("lists are read by id, or by label in the oldest ones", () => {
  assert.deepEqual(Object.keys(subcategoryPrices([price("sports-bike"), { label: "Commuter Bike" }, null, {}])), ["sports-bike", "commuter-bike"]);
  assert.equal(subcategoryPrices(null), null);
  assert.equal(resolveFlatTirePrice({ metadata: { subcategories: [price("commuter-bike")] } }, { vehicleSubtype: "commuter-bike", tyreType: "tube" }), 99);
});

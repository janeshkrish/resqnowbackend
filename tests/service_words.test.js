import assert from "node:assert/strict";
import test from "node:test";
import { canonicalizeServiceDomain, canonicalizeVehicleFamily } from "../services/serviceNormalization.js";

test("a word means the same the second time, and after thousands of other words", () => {
  const services = { "Tyre / Puncture Repair": "flat-tire", "towing services": "towing", "Something New": "something-new", "": "" };
  const vehicles = { Car: "car", "electric bike": "ev", Scooter: "bike", "heavy vehicle": "commercial", tractor: "tractor", "": "" };
  const check = () => {
    for (const [word, meaning] of Object.entries(services)) assert.equal(canonicalizeServiceDomain(word), meaning, word);
    for (const [word, meaning] of Object.entries(vehicles)) assert.equal(canonicalizeVehicleFamily(word), meaning, word);
  };
  check();
  check();
  for (let i = 0; i < 5000; i += 1) assert.equal(canonicalizeVehicleFamily(`made up ${i}`), `made up ${i}`);
  check();
});

test("values that are not words are still answered", () => {
  for (const nothing of [null, undefined, 0, false]) {
    assert.equal(canonicalizeServiceDomain(nothing), "");
    assert.equal(canonicalizeVehicleFamily(nothing), "");
  }
  assert.equal(canonicalizeVehicleFamily(["car"]), "car");
  assert.equal(canonicalizeVehicleFamily(`car ${"x".repeat(200)}`), `car ${"x".repeat(200)}`);
});

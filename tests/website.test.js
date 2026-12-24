import assert from "node:assert/strict";
import { test } from "node:test";
import express from "express";

import { TABLES } from "../models/schema/index.js";
import { createAdminPortalRouter } from "../routes/adminPortal.js";
import { createWebsite, WEBSITE_KEYS } from "../services/website.js";

// What the company website shows: the cities come from the technicians, the rest from what the office saved.
const NOW = Date.parse("2026-12-23T06:00:00.000Z");
const square = (lat, lng) => JSON.stringify([[[lng, lat], [lng + 1, lat], [lng + 1, lat + 1], [lng, lat + 1], [lng, lat]]]);
const technician = (id, extra = {}) => ({
  id, name: `Shop ${id}`, phone: "9876543210", status: "approved", is_active: 1, is_available: 1, admin_hidden: 0, latitude: 11.02, longitude: 76.97,
  service_type: "flat-tire", specialties: JSON.stringify(["flat-tire", "battery"]), vehicle_types: JSON.stringify(["car", "bike"]), state: "Tamil Nadu", district: "Coimbatore", ...extra,
});

function world(technicians = [technician(1), technician(2), technician(3, { latitude: 11.2, longitude: 77.6, district: "Tiruppur" })]) {
  const state = { technicians, saved: new Map(), enough: null, reads: 0, broken: false, clock: NOW };
  const run = async (sql, params = []) => {
    const s = sql.replace(/\s+/g, " ").trim();
    if (/FROM technicians WHERE/.test(s)) {
      state.reads += 1;
      if (state.broken) throw new Error("database away");
      assert.match(s, /'approved'/); assert.match(s, /admin_hidden/);
      return [state.technicians];
    }
    if (/FROM technician_fleet_vehicles/.test(s)) return [[]];
    if (/FROM technician_bases/.test(s)) return [[]];
    if (/FROM coverage_settings/.test(s)) return [state.enough == null ? [] : [{ setting_key: "enough", setting_value: String(state.enough) }]];
    if (/FROM coverage_districts/.test(s)) return [[{ osm_ref: 1, name: "Coimbatore", state: "Tamil Nadu", status: "ready", outline: square(10.5, 76.5) }, { osm_ref: 2, name: "Tiruppur", state: "Tamil Nadu", status: "ready", outline: square(10.5, 77.5) }]];
    if (/FROM coverage_places/.test(s)) return [[{ osm_ref: 11, district_ref: 1, name: "Gandhipuram", kind: "suburb", latitude: 11.018, longitude: 76.972 }]];
    if (/FROM website_settings/.test(s)) return [[...state.saved].map(([setting_key, setting_value]) => ({ setting_key, setting_value }))];
    if (/^INSERT INTO website_settings/.test(s)) { state.saved.set(params[0], params[1]); state.by = params[2]; return [{ affectedRows: 1 }]; }
    throw new Error(`Unexpected SQL: ${s.slice(0, 120)}`);
  };
  state.pool = { query: run, execute: run };
  state.site = createWebsite({ getPool: async () => state.pool, ensureSchema: async () => {}, now: () => state.clock, warn: () => {} });
  return state;
}

test("a city is served once it has as many technicians as the coverage map calls enough, with only what they really do", async () => {
  const w = world();
  const site = await w.site.site();
  assert.deepEqual(site.cities.map(({ name, state }) => [name, state]), [["Coimbatore", "Tamil Nadu"]], "one technician in Tiruppur is not enough");
  assert.deepEqual(site.cities[0].services, ["flat-tire", "battery"]);
  assert.ok(site.cities[0].vehicles.includes("car") && site.cities[0].vehicles.includes("bike"));
  assert.equal(site.citiesKnown, true);
  const one = world(); one.enough = 1;
  assert.deepEqual((await one.site.site()).cities.map((city) => city.name), ["Coimbatore", "Tiruppur"], "most technicians first");
});

test("nothing about a technician, and no phone number, reaches the public answer", async () => {
  const answer = JSON.stringify(await world().site.site());
  assert.doesNotMatch(answer, /Shop 1|98765|latitude|"lat"|technicians/);
  assert.doesNotMatch(answer, /\d{10}/);
});

test("a technician dispatch would offer nothing to does not put a city on the map", async () => {
  const w = world([technician(1, { service_type: null, specialties: "[]" }), technician(2, { service_type: null, specialties: "[]" })]);
  assert.deepEqual((await w.site.site()).cities, []);
});

test("a next city moves to the served cities by itself", async () => {
  const w = world([technician(1, { latitude: null, longitude: null, district: "Madurai" }), technician(2, { latitude: null, longitude: null, district: "madurai district" })]);
  const site = await w.site.site();
  assert.deepEqual(site.cities.map((city) => city.name), ["Madurai"]);
  assert.deepEqual(site.nextCities, ["Trichy", "Chennai"]);
});

test("the answer is worked out once a minute, and again straight after the office changes something", async () => {
  const w = world();
  await Promise.all([w.site.site(), w.site.site(), w.site.site()]);
  assert.equal(w.reads, 1);
  assert.deepEqual((await w.site.site()).nextCities, ["Madurai", "Trichy", "Chennai"]);
  assert.equal((await w.site.save({ nextCities: ["Salem", " salem ", "Erode"], instagram: "https://www.instagram.com/resqnow/" }, "ops")).error, undefined);
  const site = await w.site.site();
  assert.deepEqual(site.nextCities, ["Salem", "Erode"]);
  assert.deepEqual(site.social, { instagram: "https://www.instagram.com/resqnow/" }, "only the pages that exist are listed");
  assert.equal(w.by, "ops");
  w.clock += 61_000;
  await w.site.site();
  assert.equal(w.reads, 3);
});

test("the page still opens when the cities cannot be read, and claims none", async () => {
  const w = world(); w.broken = true;
  const site = await w.site.site();
  assert.deepEqual([site.cities, site.citiesKnown, site.contact.email], [[], false, "resqnow01@gmail.com"]);
});

test("the office cannot save a setting that would break the page or send people somewhere else", async () => {
  const w = world();
  for (const bad of [
    { email: "not an email" }, { email: "a@b.co\"><script>" }, { address: "" }, { nextCities: "Salem" }, { nextCities: ["<b>Salem</b>"] }, { nextCities: Array.from({ length: 13 }, (_, i) => `City ${"abcdefghijklm"[i]}`) },
    { instagram: "http://instagram.com/resqnow" }, { instagram: "https://instagram.com.evil.test/resqnow" }, { linkedin: "javascript:alert(1)" }, { playStoreUrl: "https://example.com/app" }, { constructor: 1 }, { nothing: 1 },
    { nextCities: ["Salem"], email: "broken" },
  ]) assert.ok((await w.site.save(bad)).error, JSON.stringify(bad));
  assert.equal(w.saved.size, 0, "a refused change saves nothing");
  assert.deepEqual(Object.keys(await w.site.settings()), WEBSITE_KEYS);
  await w.site.save({ playStoreUrl: "https://play.google.com/store/apps/details?id=com.example" });
  assert.equal((await w.site.site()).playStoreUrl, "https://play.google.com/store/apps/details?id=com.example");
  await w.site.save({ playStoreUrl: "" });
  assert.equal((await w.site.site()).playStoreUrl, null);
});

test("only an admin reads or changes the settings", async () => {
  const w = world();
  const open = async (guard, body) => {
    const app = express(); app.use(express.json()); app.use("/portal", createAdminPortalRouter({ getPool: async () => w.pool, ensureSchema: async () => {}, guard, website: w.site }));
    const server = app.listen(0);
    try { return await body(`http://127.0.0.1:${server.address().port}/portal/website`); } finally { server.close(); }
  };
  await open((_req, res) => res.status(401).json({ error: "no" }), async (url) => {
    assert.equal((await fetch(url)).status, 401);
    assert.equal((await fetch(url, { method: "PUT", headers: { "content-type": "application/json" }, body: "{\"nextCities\":[]}" })).status, 401);
  });
  assert.equal(w.saved.size, 0);
  await open((req, _res, next) => { req.admin = { id: "admin-1" }; next(); }, async (url) => {
    const put = (data) => fetch(url, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(data) });
    assert.equal((await put({ email: "x" })).status, 400);
    const saved = await put({ nextCities: ["Salem"] });
    assert.deepEqual([saved.status, (await saved.json()).nextCities], [200, ["Salem"]]);
    assert.equal(w.by, "admin-1");
    assert.deepEqual((await (await fetch(url)).json()).nextCities, ["Salem"]);
  });
});

test("the table only adds, with a UUID key and one row for a setting", () => {
  assert.match(TABLES.website_settings, /^CREATE TABLE IF NOT EXISTS website_settings/);
  assert.match(TABLES.website_settings, /UNIQUE KEY \w+ \(setting_key\)/);
});

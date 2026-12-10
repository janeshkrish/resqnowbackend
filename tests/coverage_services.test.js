import assert from "node:assert/strict";
import { test } from "node:test";
import { PointIndex, distanceKm, insideRings, joinRings, simplifyRing, toPoint } from "../services/coverage/geo.js";
import { baseOf, createPlaceBook, tellApart } from "../services/coverage/places.js";
import { createCoverageImporter } from "../services/coverage/importer.js";
import { placesInTile, tilesFor } from "../services/coverage/tiles.js";
import { capabilitiesOf, freeShares, loadSupply } from "../services/coverage/supply.js";
import { loadDemand } from "../services/coverage/demand.js";
import { createTomTomProvider, createTraffic, roundAllowance, trafficProviders } from "../services/coverage/traffic.js";
import { createTravelRefresher, loadTravel, tableUrl } from "../services/coverage/travel.js";
import { getCoverageSettings, saveCoverageSettings } from "../services/coverage/settings.js";

// The sums behind the coverage pages, without a database.
const HOUR = 3_600_000;
const square = (lat, lng, size = 1) => [[[lng, lat], [lng + size, lat], [lng + size, lat + size], [lng, lat + size], [lng, lat]]];
const book = createPlaceBook({
  districts: [{ osm_ref: 1, name: "Coimbatore", state: "Tamil Nadu", status: "ready", outline: JSON.stringify(square(10.5, 76.5)) }, { osm_ref: 2, name: "Tiruppur", state: "Tamil Nadu", status: "ready", outline: square(10.5, 77.5) }],
  places: [
    { osm_ref: 11, district_ref: 1, name: "Gandhipuram", kind: "suburb", latitude: "11.0180", longitude: "76.9720" },
    { osm_ref: 12, district_ref: 1, name: "Annur", kind: "town", latitude: 11.233, longitude: 77.106 },
    { osm_ref: 21, district_ref: 2, name: "Avinashi", kind: "town", latitude: 11.193, longitude: 77.52 },
    { osm_ref: 99, district_ref: 7, name: "Orphan", kind: "town", latitude: 11, longitude: 77 },
  ],
});
const quietPool = (reply = () => []) => {
  const seen = [];
  const run = async (sql, params = []) => { seen.push({ sql, params }); return [reply(sql, params) ?? [], []]; };
  return { query: run, execute: run, seen };
};

test("a point that is not really a point is refused", () => {
  for (const [lat, lng] of [[null, 77], ["", ""], [0, 0], [95, 10], [10, 190], ["x", 1], [undefined, undefined]]) assert.equal(toPoint(lat, lng), null);
  assert.deepEqual(toPoint("11.01", "76.97"), { lat: 11.01, lng: 76.97 });
});

test("the grid finds exactly what a full search finds, near and far", () => {
  const items = Array.from({ length: 400 }, (_, i) => ({ id: i, lat: 10.2 + ((i * 37) % 100) / 70, lng: 76.4 + ((i * 53) % 100) / 70 }));
  const index = new PointIndex(items);
  for (const km of [0.5, 5, 12, 40, 90]) for (const point of [items[3], { lat: 11.01, lng: 76.95 }]) {
    const slow = items.filter((item) => distanceKm(point, item) <= km).map((item) => item.id).sort((a, b) => a - b);
    assert.deepEqual(index.within(point, km).map(({ item }) => item.id).sort((a, b) => a - b), slow, `${km} km`);
  }
});

test("a border given in pieces, in any order and direction, is joined; islands stay separate", () => {
  const rings = joinRings([[[0, 0], [1, 0]], [[1, 1], [1, 0]], [[0, 0], [0, 1]], [[0, 1], [1, 1]], [[5, 5], [6, 5], [6, 6], [5, 5]], [[9, 9], [9, 8]]]);
  assert.equal(rings.length, 2);
  assert.equal(insideRings({ lat: 0.5, lng: 0.5 }, rings), true);
  assert.equal(insideRings({ lat: 3, lng: 3 }, rings), false);
  const noisy = Array.from({ length: 721 }, (_, i) => [Math.cos((i * Math.PI) / 360), Math.sin((i * Math.PI) / 360)]);
  const simple = simplifyRing(noisy, 0.01);
  assert.ok(simple.length < 60 && simple.length > 8);
  assert.deepEqual(simple[0].map(String), simple.at(-1).map(String));
});

test("a technician's place comes from the map, and from what they typed only when there is no map point", () => {
  assert.deepEqual(book.resolve({ point: { lat: 11.02, lng: 76.97 }, state: "Kerala", district: "Somewhere" }), { state: "Tamil Nadu", district: "Coimbatore", area: "Gandhipuram", placeRef: "11", source: "map" });
  assert.deepEqual(book.resolve({ state: " tamil  NADU ", district: "COIMBATORE District", locality: "peelamedu" }), { state: "Tamil Nadu", district: "Coimbatore", area: "Peelamedu", placeRef: null, source: "typed" });
  assert.deepEqual(book.resolve({}), { state: "Not set", district: "Not set", area: "Not set", placeRef: null, source: "none" });
  // Just over the border the nearest name belongs to the other district, so it is not used.
  assert.equal(book.nearest({ lat: 11.2, lng: 77.49 }), null);
  assert.equal(book.place(99), null, "a place without its district is ignored");
});

test("the shop wins over where the phone was last seen", () => {
  const row = { latitude: 11, longitude: 77, last_location_update: "2026-11-01" };
  assert.deepEqual(baseOf(row, { latitude: "10.5", longitude: "76.5", source: "admin" }), { point: { lat: 10.5, lng: 76.5 }, source: "admin" });
  assert.equal(baseOf(row).source, "last_seen");
  assert.equal(baseOf({ ...row, last_location_update: null }).source, "signup");
  assert.deepEqual(baseOf({}), { point: null, source: "none" });
});

test("what a technician can take is dispatch's own answer: service, vehicle and tow truck", () => {
  const row = { id: "1", status: "approved", specialties: JSON.stringify(["towing", "flat-tire"]), vehicle_types: JSON.stringify({ car: true, bike: true }), service_area_range: 5, admin_hidden: 1, is_active: 0, current_job_id: "busy", fleet_vehicles: [{ vehicle_type: "flatbed", status: "available" }] };
  const can = capabilitiesOf(row, ["towing", "flat-tire", "battery"]);
  assert.ok(can.includes("towing|car|flatbed"));
  assert.ok(!can.some((key) => key.includes("wheel-lift") || key.includes("heavy-duty")));
  assert.ok(can.includes("flat-tire|bike"));
  assert.ok(!can.some((key) => key.startsWith("battery") || key.endsWith("|commercial")));
  assert.deepEqual(capabilitiesOf({ ...row, fleet_vehicles: [] }, ["towing"]), []);
});

test("free time is logged-in time minus jobs, hour by hour in India, judged from when they joined", () => {
  const now = Date.parse("2026-11-29T18:30:00Z"); // midnight in India
  const ist = (day, hour, minute = 0) => new Date(now - day * 24 * HOUR + hour * HOUR + minute * 60_000).toISOString();
  const technicians = [{ id: "a", created_at: ist(200, 0) }, { id: "b", created_at: ist(2, 0) }, { id: "c", created_at: ist(9, 0) }];
  const sessions = [
    ...Array.from({ length: 28 }, (_, i) => ({ technician_id: "a", login_at: ist(i + 1, 10), logout_at: ist(i + 1, 12) })),
    { technician_id: "a", login_at: ist(1, 10, 30), logout_at: ist(1, 11) }, // a second phone: the same hour is not counted twice
    { technician_id: "b", login_at: ist(1, 10), logout_at: ist(1, 11) },
  ];
  const jobs = [{ technician_id: "a", accepted_time: ist(1, 10), completed_at: ist(1, 11) }, { technician_id: "a", accepted_time: ist(2, 3), completed_at: ist(2, 4) }];
  const free = freeShares({ technicians, sessions, jobs, now });
  assert.equal(free.a[11], 1);
  assert.equal(free.a[10], Math.round((27 / 28) * 1000) / 1000);
  assert.equal(free.a[3], 0, "a job while logged out does not make free time negative");
  assert.equal(free.b[10], 0.5, "joined two days ago");
  assert.deepEqual(free.c, Array(24).fill(0));
});

test("demand: the clock runs from dispatch to arrival, and a request is counted where it happened", async () => {
  const now = Date.parse("2026-11-29T06:00:00Z"), at = (minutes) => new Date(now - 86_400_000 + minutes * 60_000);
  const near = { location_lat: 11.019, location_lng: 76.973 };
  const pool = quietPool((sql) => {
    if (/FROM service_requests/.test(sql)) return [
      { id: 1, service_type: "car-towing", vehicle_type: "car", technician_id: 7, created_at: at(0), ...near },
      { id: 2, service_type: "battery", vehicle_type: "Bike", technician_id: null, created_at: at(0), dispatch_exhausted_at: at(9), ...near },
      { id: 3, service_type: "battery", vehicle_type: "car", technician_id: 8, created_at: at(0), dispatch_exhausted_at: at(9), ...near },
      { id: 4, service_type: "car-flat-tire", vehicle_type: "car", technician_id: 9, created_at: at(0), ...near },
      { id: 5, service_type: "towing", vehicle_type: "car", created_at: at(0), location_lat: 20, location_lng: 80 },
    ];
    if (/FROM dispatch_offers/.test(sql)) return [{ service_request_id: 1, sent_at: at(2) }, { service_request_id: 4, sent_at: at(1) }];
    if (/FROM request_timeline/.test(sql)) return [
      { request_id: 1, event_type: "accepted", created_at: at(3) }, { request_id: 1, event_type: "set_off", created_at: at(6) }, { request_id: 1, event_type: "arrived", created_at: at(27) },
      { request_id: 3, event_type: "arrived", created_at: at(9000) }, { request_id: 4, event_type: "accepted", created_at: at(3) },
    ];
    return [];
  });
  const demand = await loadDemand({ pool, book, now });
  assert.equal(demand.total, 5);
  assert.equal(demand.placed, 4);
  assert.deepEqual(demand.byPlace["11"], [
    { service: "towing", vehicle: "car", none: false, minutes: 25 },
    { service: "battery", vehicle: "bike", none: true, minutes: null },
    { service: "battery", vehicle: "car", none: false, minutes: null },
    { service: "flat-tire", vehicle: "car", none: false, minutes: null },
  ]);
  assert.deepEqual(demand.ready, { middle: 3, jobs: 2 }, "the middle of 4 min (set off) and 2 min (accepted)");
});

test("road times: one call for many places, kept, and asked again only when the shop moves", async () => {
  assert.equal(tableUrl({}), "https://router.project-osrm.org/table/v1/driving");
  assert.equal(tableUrl({ OSRM_URL: "http://osrm.local/route/v1/driving/" }), "http://osrm.local/table/v1/driving");
  const saved = [];
  const pool = quietPool((sql, params) => {
    if (/^INSERT INTO coverage_travel/.test(sql)) { params[0].forEach((row) => saved.push({ technician_id: row[0], place_ref: row[1], origin_key: row[2], seconds: row[3], measured_at: row[5] })); return { affectedRows: params[0].length }; }
    return saved;
  });
  const calls = [];
  const http = { get: async (url) => { calls.push(url); const n = url.split(";").length; return { status: 200, data: { code: "Ok", durations: [Array.from({ length: n }, (_, i) => (i === n - 1 && n > 2 ? null : i * 60))], distances: [Array.from({ length: n }, () => 1000)] } }; } };
  const refresher = createTravelRefresher({ http, env: {}, wait: async () => {}, warn: () => {} });
  const technician = { id: "t", base: { lat: 11.02, lng: 76.97 }, radiusKm: 50 };
  const first = await refresher.refresh(pool, { technicians: [technician, { id: "u", base: null, radiusKm: 50 }], book });
  assert.equal(calls.length, 1);
  assert.ok(first.pairs >= 1);
  const again = await refresher.refresh(pool, { technicians: [{ ...technician, radiusKm: 2 }], book });
  assert.equal(again.calls, 0);
  const moved = { ...technician, base: { lat: 11.1, lng: 77 } };
  assert.deepEqual((await loadTravel(pool, { technicians: [moved], book })).times, {}, "times from the old shop are not used");
  await refresher.refresh(pool, { technicians: [moved], book });
  assert.equal(calls.length, 2);
  const travel = await loadTravel(pool, { technicians: [technician], book });
  assert.equal(typeof travel.times.t["11"], "number");
});

test("road times: a server that keeps failing is left alone", async () => {
  let calls = 0;
  const refresher = createTravelRefresher({ http: { get: async () => { calls += 1; throw new Error("down"); } }, env: {}, wait: async () => {}, warn: () => {} });
  const technicians = Array.from({ length: 9 }, (_, i) => ({ id: String(i), base: { lat: 11.02, lng: 76.97 }, radiusKm: 30 }));
  const result = await refresher.refresh(quietPool(), { technicians, book });
  assert.equal(calls, 3);
  assert.equal(result.failed, 3);
});

test("live traffic: both times come from one call, and the key is never part of an error", async () => {
  const seen = [];
  const provider = createTomTomProvider({ apiKey: "secret-key", http: { get: async (url, options) => { seen.push({ url, options }); return { status: 200, data: { routes: [{ summary: { travelTimeInSeconds: 900, noTrafficTravelTimeInSeconds: 600 } }] } }; } } });
  assert.deepEqual(await provider({ origin: { lat: 1, lng: 2 }, destination: { lat: 3, lng: 4 } }), { liveSeconds: 900, freeSeconds: 600 });
  assert.match(seen[0].url, /calculateRoute\/1,2:3,4\/json$/);
  assert.ok(!seen[0].url.includes("secret-key"));
  assert.equal(seen[0].options.params.traffic, true);
  const bad = createTomTomProvider({ apiKey: "secret-key", http: { get: async () => ({ status: 403, data: {} }) } });
  await assert.rejects(bad({ origin: { lat: 1, lng: 2 }, destination: { lat: 3, lng: 4 } }), (error) => error.status === 403 && !String(error.message).includes("secret-key"));
  assert.deepEqual(trafficProviders({}).map((item) => item.name), []);
  assert.deepEqual(trafficProviders({ TOMTOM_API_KEY: "a", MAPPLS_REST_API_KEY: "b" }).map((item) => item.name), ["tomtom"], "Mappls is no longer a traffic source");
});

test("live traffic: refused providers rest, the daily limit holds, and nothing is made up without one", async () => {
  let clock = Date.parse("2026-11-29T12:00:00Z"), first = 0, second = 0;
  const providers = [{ name: "a", route: async () => { first += 1; throw Object.assign(new Error("no"), { status: 429 }); } }, { name: "b", route: async () => { second += 1; return { liveSeconds: 900, freeSeconds: 600 }; } }];
  const traffic = createTraffic({ providers, now: () => clock, env: { COVERAGE_TRAFFIC_DAILY_LIMIT: "16" }, route: async () => ({ durationMinutes: 12, provider: "osrm" }), warn: () => {} });
  const to = (n) => ({ lat: 11 + n / 10, lng: 77 });
  assert.deepEqual(await traffic.exactMinutes([{ lat: 10, lng: 77 }], to(1)), [{ minutes: 15, trafficAware: true, provider: "b" }]);
  await traffic.exactMinutes([{ lat: 10, lng: 77 }], to(1));
  assert.deepEqual([first, second], [1, 1], "the second look is cached, the refused provider rests");
  await traffic.exactMinutes([{ lat: 10, lng: 77 }], to(2));
  await traffic.exactMinutes([{ lat: 10, lng: 77 }], to(3));
  const over = await traffic.exactMinutes([{ lat: 10, lng: 77 }], to(4));
  assert.deepEqual(over, [{ minutes: 12, trafficAware: false, provider: "osrm" }], "over the limit: an honest answer without traffic");
  clock += 24 * HOUR;
  assert.equal((await traffic.exactMinutes([{ lat: 10, lng: 77 }], to(5)))[0].trafficAware, true, "a new day");
  const none = createTraffic({ providers: [], now: () => clock, env: {} });
  assert.equal(none.configured, false);
  assert.equal(await none.sample(quietPool(), {}), 0);
  const loaded = await none.load(quietPool(), book);
  assert.deepEqual([loaded.configured, loaded.now, loaded.nowByPlace, loaded.measuredAt], [false, {}, {}, null]);
});

test("live traffic: one odd road does not end the round, and a service that never answers is said to be silent", async () => {
  let clock = Date.parse("2026-11-29T12:00:00Z"), n = 0;
  const said = [];
  const people = [{ base: { lat: 11.1, lng: 77.0 } }];
  const places = Array.from({ length: 24 }, (_, i) => ({ ref: String(100 + i), districtRef: "1", kind: "town", lat: 11.15 + i / 1000, lng: 77.05 }));
  const data = { technicians: people, book: { districts: [{ ref: "1", status: "ready" }], places }, demand: { byPlace: {} } };
  const saved = [];
  const pool = quietPool((sql, params) => { if (/^INSERT INTO coverage_traffic/.test(sql)) saved.push(params); return []; });
  const odd = createTraffic({ providers: [{ name: "a", route: async () => { n += 1; if (n === 1) throw new Error("no route"); return { liveSeconds: 900, freeSeconds: 600 }; } }], now: () => clock, env: {}, warn: (line) => said.push(line) });
  assert.equal(await odd.sample(pool, data), 7, "eight journeys, one without a road");
  assert.equal(said.length, 0);
  const dead = createTraffic({ providers: [{ name: "backup", route: async () => { n += 1; throw new Error("secret-free"); } }], now: () => clock, env: {}, warn: (line) => said.push(line) });
  n = 0;
  assert.equal(await dead.sample(pool, data), 0);
  assert.equal(n, 5, "it stops after five, not after every place on the map");
  assert.equal(said.length, 1);
  const loaded = await dead.load(quietPool(), book);
  assert.deepEqual([loaded.configured, loaded.providers], [true, ["backup"]]);
  assert.deepEqual(loaded.problems, [{ provider: "backup", reason: "silent", at: "2026-11-29T12:00:00.000Z" }]);
  assert.equal(await dead.sample(pool, data), 0);
  assert.equal(n, 5, "left alone for a while");
});

// A day of the coverage job on a made-up map: seven districts, one of them too far from anyone.
const DAY = 24 * HOUR;
const trafficWorld = () => {
  const districts = Array.from({ length: 7 }, (_, i) => ({ ref: String(i + 1), status: "ready" }));
  const places = districts.flatMap(({ ref }, d) => Array.from({ length: 40 }, (_, i) => ({ ref: `${ref}${String(i).padStart(2, "0")}`, districtRef: ref, kind: i === 0 ? "city" : i < 6 ? "town" : "village", lat: 11 + d + (i % 8) / 100, lng: 77 + Math.floor(i / 8) / 100 })));
  const technicians = districts.slice(0, 6).map((_, d) => ({ base: { lat: 11.1 + d, lng: 77.1 } }));
  const kept = [], usage = new Map();
  const pool = quietPool((sql, params) => {
    if (/^INSERT INTO coverage_traffic \(/.test(sql)) kept.push({ district: params[0], place: params[1], day: params[2], hour: params[3], at: params[7].getTime() });
    if (/^INSERT INTO coverage_traffic_usage/.test(sql)) { const old = usage.get(params[0]) || { rounds: 0, opened: 0 }; usage.set(params[0], { rounds: Math.max(old.rounds, params[1]), opened: Math.max(old.opened, params[2]) }); }
    if (/FROM coverage_traffic_usage/.test(sql)) return usage.has(params[0]) ? [usage.get(params[0])] : [];
    if (/COUNT\(\*\) AS n FROM coverage_traffic WHERE ist_day/.test(sql)) return [{ n: kept.filter((row) => row.day === params[0]).length }];
    if (/MAX\(measured_at\)/.test(sql)) { const last = new Map(); for (const row of kept) if (row.at >= params[0].getTime()) last.set(row.place, Math.max(last.get(row.place) || 0, row.at)); return [...last].map(([place_ref, at]) => ({ place_ref, last_at: new Date(at) })); }
    return [];
  });
  return { data: { technicians, book: { districts, places }, demand: { byPlace: {} } }, kept, usage, pool };
};

test("live traffic: the day's allowance lasts until midnight, more on busy roads, and every district and place has its turn", async () => {
  const { data, kept, usage, pool } = trafficWorld();
  let clock = Date.parse("2026-12-01T18:30:00Z"), calls = 0; // midnight in India
  const start = clock, traffic = createTraffic({ providers: [{ name: "tomtom", route: async () => { calls += 1; return { liveSeconds: 900, freeSeconds: 600 }; } }], now: () => clock, env: {}, route: async () => ({ durationMinutes: 9, provider: "osrm" }), warn: () => {} });
  for (; clock < start + DAY; clock += 30 * 60_000) await traffic.sample(pool, data);
  assert.ok(calls <= 450 && calls >= 430, `${calls} of 450`);
  const inHours = (from, to) => kept.filter((row) => row.hour >= from && row.hour < to).length / (to - from);
  assert.ok(inHours(17, 21) > inHours(11, 17) && inHours(11, 17) > 2 * inHours(0, 6), JSON.stringify([inHours(17, 21), inHours(11, 17), inHours(0, 6)]));
  for (let at = start + HOUR; at < start + DAY; at += HOUR) assert.ok(kept.some((row) => row.at <= at && row.at > at - 75 * 60_000), `traffic at ${new Date(at).toISOString()}`);
  for (const ref of ["1", "2", "3", "4", "5", "6"]) {
    for (let hour = 6; hour < 23; hour += 1) assert.ok(kept.some((row) => row.district === ref && row.hour === hour), `district ${ref} at ${hour}`);
    const own = kept.filter((row) => row.district === ref), times = (place) => own.filter((row) => row.place === place).length;
    assert.equal(new Set(own.map((row) => row.place)).size, 24, "every wanted place had a turn");
    assert.ok(times(`${ref}00`) >= times(`${ref}20`), "the town people know at least as often as a village");
  }
  assert.ok(!kept.some((row) => row.district === "7"), "nothing is spent on a place nobody could reach");
  clock = start + DAY - 60_000;
  assert.deepEqual((await traffic.load(pool, { districts: [], places: [], place: () => null })).today, { limit: 450, asked: calls });
  assert.equal((await traffic.exactMinutes([{ lat: 10, lng: 77 }], { lat: 11, lng: 77 }, pool))[0].trafficAware, true, "opening a place works at the end of the day");
  assert.deepEqual(usage.get("2026-12-02"), { rounds: calls - 1, opened: 1 });
});

test("live traffic: a restart keeps today's count, does not measure twice, and opening places cannot use the rounds' share", async () => {
  const { data, kept, usage, pool } = trafficWorld();
  let clock = Date.parse("2026-12-02T03:30:00Z"), calls = 0;
  const server = () => createTraffic({ providers: [{ name: "tomtom", route: async () => { calls += 1; return { liveSeconds: 900, freeSeconds: 600 }; } }], now: () => clock, env: {}, route: async () => ({ durationMinutes: 9, provider: "osrm" }), warn: () => {} });
  const first = await server().sample(pool, data);
  assert.ok(first > 5);
  clock += 60_000;
  assert.equal(await server().sample(pool, data), 0, "restarted a minute later");
  // Restarting every half hour until midnight still keeps to the allowance.
  for (clock += 29 * 60_000; clock < Date.parse("2026-12-02T18:30:00Z"); clock += 30 * 60_000) await server().sample(pool, data);
  assert.ok(calls <= 450, String(calls));
  assert.equal(usage.get("2026-12-02").rounds, calls);
  // Deployed in the middle of a day that was counted the old way: the rows it wrote are counted.
  const old = trafficWorld();
  for (let i = 0; i < 449; i += 1) old.kept.push({ district: "1", place: "100", day: "2026-12-03", hour: 1, at: Date.parse("2026-12-02T20:00:00Z") });
  clock = Date.parse("2026-12-03T06:00:00Z");
  assert.equal(await server().sample(old.pool, old.data), 1);
  // An admin opening place after place uses the share kept for that, and no more.
  const busy = trafficWorld(), admin = server();
  let aware = 0;
  for (let i = 0; i < 200; i += 1) aware += (await admin.exactMinutes([{ lat: 10, lng: 77 }], { lat: 11 + i / 100, lng: 77 }, busy.pool))[0].trafficAware ? 1 : 0;
  assert.equal(aware, 150);
  assert.ok(await admin.sample(busy.pool, busy.data) > 5);
  assert.equal(kept.length, calls - 1 - 150 - busy.kept.length);
});

test("live traffic: a late start does not pour the day into a few rounds, and a broken count never stops the pages", async () => {
  const at = (text) => Date.parse(`2026-12-02T${text}:00Z`);
  assert.equal(roundAllowance({ left: 0, limit: 450, now: at("06:00") }), 0);
  assert.ok(roundAllowance({ left: 450, limit: 450, now: at("17:30") }) <= 21, "eleven at night, with everything left");
  assert.equal(roundAllowance({ left: 1, limit: 450, now: at("20:00") }), 1);
  assert.ok(roundAllowance({ left: 450, limit: 450, now: at("20:00") }) <= 3, "at night");
  const said = [], { data } = trafficWorld();
  const broken = { query: async () => { throw new Error("connection lost"); }, execute: async () => { throw new Error("connection lost"); } };
  const traffic = createTraffic({ providers: [{ name: "tomtom", route: async () => ({ liveSeconds: 900, freeSeconds: 600 }) }], now: () => at("06:00"), env: {}, warn: (line) => said.push(line) });
  assert.equal((await traffic.exactMinutes([{ lat: 10, lng: 77 }], { lat: 11, lng: 77 }, broken))[0].minutes, 15);
  assert.equal(said.length, 2);
  await assert.rejects(traffic.sample(broken, data), /connection lost/);
  // The service that is down costs no more than it must, and the other one's answers still count.
  const { data: own, pool, usage } = trafficWorld();
  let dead = 0;
  const two = createTraffic({ providers: [{ name: "tomtom", route: async () => { dead += 1; throw Object.assign(new Error("no"), { status: 403 }); } }, { name: "backup", route: async () => ({ liveSeconds: 900, freeSeconds: 600 }) }], now: () => at("06:00"), env: {}, warn: () => {} });
  const saved = await two.sample(pool, own);
  assert.equal(dead, 1);
  assert.equal(usage.get("2026-12-02").rounds, saved + 1);
});

test("live traffic: refused and out of quota are told apart, and an answer clears it", async () => {
  let clock = Date.parse("2026-11-29T12:00:00Z"), status = 403;
  const traffic = createTraffic({ providers: [{ name: "tomtom", route: async () => { if (status) throw Object.assign(new Error("no"), { status }); return { liveSeconds: 900, freeSeconds: 600 }; } }], now: () => clock, env: {}, route: async () => { throw new Error("none"); }, warn: () => {} });
  const ask = (i) => traffic.exactMinutes([{ lat: 10, lng: 77 }], { lat: 11 + i / 10, lng: 77 });
  const reason = async () => (await traffic.load(quietPool(), book)).problems.map((item) => item.reason);
  assert.deepEqual(await reason(), [], "not asked yet is not a problem");
  await ask(1);
  assert.deepEqual(await reason(), ["refused"]);
  clock += 16 * 60_000; status = 429;
  await ask(2);
  assert.deepEqual(await reason(), ["quota"]);
  clock += 16 * 60_000; status = 0;
  await ask(3);
  assert.deepEqual(await reason(), []);
});

test("two places with one name are told apart by a better-known place near each, the same way every time", () => {
  const place = (ref, name, kind, lat, lng, districtRef = "1") => ({ ref, name, kind, lat, lng, districtRef });
  const list = [place("1", "Koramangala", "suburb", 12.93, 77.62), place("2", "Jayanagar", "suburb", 12.925, 77.58), place("3", "1st Block", "suburb", 12.931, 77.621), place("4", "1st Block", "suburb", 12.926, 77.581),
    place("5", "1st block", "neighbourhood", 12.9262, 77.5812), place("6", "Alone", "village", 12.99, 77.7), place("7", "1st Block", "suburb", 11, 77, "2"), place("8", "Far", "village", 20, 70), place("9", "Far", "village", 21, 71)];
  const names = (items) => Object.fromEntries(items.map((item) => [item.ref, item.name]));
  const told = names(tellApart(list));
  assert.deepEqual(told, { 1: "Koramangala", 2: "Jayanagar", 3: "1st Block (near Koramangala)", 4: "1st Block (near Jayanagar)", 5: "1st block 2 (near Jayanagar)", 6: "Alone", 7: "1st Block", 8: "Far", 9: "Far 2" });
  assert.deepEqual(names(tellApart([...list].reverse())), told, "the order they were read in changes nothing");
  const seen = new Set(tellApart(list).map((item) => `${item.districtRef}|${item.name.toLowerCase()}`));
  assert.equal(seen.size, list.length);
  assert.equal(list[2].name, "1st Block", "what was given is not changed");
});

test("a technician dispatch would offer nothing to is told why, in dispatch's own words", () => {
  const row = { service_type: "towing", specialties: JSON.stringify(["towing"]), vehicle_types: JSON.stringify({ car: true }) };
  const why = (extra) => { const refused = []; const can = capabilitiesOf({ ...row, ...extra }, ["towing", "flat-tire"], refused); return [can.length > 0, [...new Set(refused.flat())]]; };
  const [none, missing] = why({ fleet_vehicles: [] });
  assert.equal(none, false);
  assert.ok(missing.includes("tow_truck_profile_missing"));
  assert.ok(!missing.includes("service_mismatch"), "a service they never offered is not a reason");
});

test("the reason is the job they come closest to, not every vehicle and truck they do not have", async () => {
  const base = { status: "approved", service_type: "towing", specialties: JSON.stringify(["towing"]), vehicle_types: JSON.stringify({ car: true }), created_at: new Date("2026-01-01") };
  const people = [{ ...base, id: "a" }, { ...base, id: "b" }, { ...base, id: "c" }, { ...base, id: "d", service_type: null, specialties: null }, { ...base, id: "e", service_area_range: 300 }];
  const fleet = [{ technician_id: "b", vehicle_type: "flatbed", status: "maintenance" }, { technician_id: "c", vehicle_type: "flatbed", status: "available" }];
  const answer = (sql) => (/FROM technicians WHERE/.test(sql) ? people : /technician_fleet_vehicles/.test(sql) ? fleet : []);
  const pool = { execute: async (sql) => [answer(sql)], query: async (sql) => [answer(sql)] };
  const { technicians } = await loadSupply({ pool, book, settings: { defaultRadiusKm: 10 }, now: Date.parse("2026-12-01T00:00:00Z") });
  const by = Object.fromEntries(technicians.map((item) => [item.id, item]));
  assert.deepEqual(by.a.blocked, ["tow_truck_profile_missing"]);
  assert.deepEqual(by.b.blocked.filter((code) => /vehicle_mismatch|profile_missing/.test(code)), [], "a truck that is off the road is not a missing one");
  assert.ok(by.b.blocked.includes("tow_truck_unavailable"));
  assert.ok(by.c.can.length > 0);
  assert.deepEqual([by.c.blocked, by.d.blocked], [[], ["service_profile_missing"]]);
  assert.equal(by.e.radiusKm, 300, "a radius is passed on as it is, never quietly cut down");
});

test("live traffic: now is the last hour, each hour of the day is its own history", async () => {
  const now = Date.parse("2026-11-29T12:30:00Z");
  const row = (minutesAgo, hour, live, place = 11) => ({ district_ref: 1, place_ref: place, ist_hour: hour, live_seconds: live, free_seconds: 600, provider: "tomtom", measured_at: new Date(now - minutesAgo * 60_000) });
  const traffic = createTraffic({ providers: [], now: () => now, env: {} });
  const loaded = await traffic.load(quietPool((sql) => (/FROM coverage_traffic/.test(sql) ? [row(10, 18, 900), row(20, 18, 1200, 12), row(24 * 60, 18, 600), row(8 * 60, 10, 660)] : [])), book);
  assert.equal(loaded.now["1"], 1.75);
  assert.equal(loaded.byHour["1"][18], 1.5);
  assert.equal(loaded.byHour["1"][10], 1.1);
  assert.equal(loaded.byHour["1"][3], null);
  assert.equal(loaded.byHour["2"][18], null);
  assert.deepEqual([loaded.nowByPlace["11"], loaded.nowByPlace["12"]], [1.5, 2]);
  assert.equal(loaded.provider, "tomtom");
});

// A map tile, written the way the tile server writes one.
const varint = (n) => { const out = []; let rest = n; while (rest > 127) { out.push((rest % 128) + 128); rest = Math.floor(rest / 128); } return Buffer.from([...out, rest]); };
const bytes = (field, body) => { const data = Buffer.isBuffer(body) ? body : Buffer.from(body); return Buffer.concat([varint(field * 8 + 2), varint(data.length), data]); };
const number = (field, value) => Buffer.concat([varint(field * 8), varint(value)]);
const zigzag = (n) => (n < 0 ? -n * 2 - 1 : n * 2);
const mapTile = (places, layer = "place") => {
  const keys = ["class", "name", "name:en"], values = [];
  const features = places.map(({ id, kind, name, en, x, y, type = 1 }) => {
    const tags = [["class", kind], ["name", name], ["name:en", en]].filter(([, value]) => value).flatMap(([key, value]) => [keys.indexOf(key), values.push(value) - 1]);
    return bytes(2, Buffer.concat([number(1, id), bytes(2, Buffer.concat(tags.map(varint))), number(3, type), bytes(4, Buffer.concat([varint(9), varint(zigzag(x)), varint(zigzag(y))]))]));
  });
  return bytes(3, Buffer.concat([bytes(1, layer), ...features, ...keys.map((key) => bytes(3, key)), ...values.map((value) => bytes(4, bytes(1, value))), number(5, 4096), number(15, 2)]));
};

test("a map tile gives the named points in it, with OpenStreetMap's own numbers", () => {
  const tile = Buffer.concat([
    mapTile([{ id: 99, kind: "road", name: "Not a place", x: 0, y: 0 }], "transportation"),
    mapTile([
      { id: 11946840001, kind: "city", name: "கோயம்புத்தூர்", en: "Coimbatore", x: 2048, y: 1024 },
      { id: 121, kind: "village", name: "Annur", x: -5, y: 4096 },
      { id: 133, kind: "town", name: "A whole area, not a point", x: 10, y: 10 },
      { id: 141, kind: "town", name: "A line", x: 10, y: 10, type: 2 },
    ]),
  ]);
  const [at] = tilesFor([[[76.97, 11.01], [76.97, 11.01]]], 12);
  const found = placesInTile(tile, at);
  assert.deepEqual(found.map(({ id, name, kind }) => [id, name, kind]), [[1194684000, "Coimbatore", "city"], [12, "Annur", "village"]], "numbers past 32 bits stay whole");
  assert.ok(Math.abs(found[0].lat - 11.0) < 0.1 && Math.abs(found[0].lng - 76.97) < 0.1);
  assert.deepEqual(placesInTile(Buffer.alloc(0), at), []);
  assert.throws(() => placesInTile(Buffer.from([0x1a, 0xff]), at), /could not be read/, "a cut-off file is an error, not a short list");
});

test("every tile around a border is asked for", () => {
  const tiles = tilesFor([[[76.6, 10.2], [77.3, 10.2], [77.3, 11.4], [76.6, 11.4], [76.6, 10.2]]], 12);
  assert.equal(new Set(tiles.map(({ x, y }) => `${x}/${y}`)).size, tiles.length);
  assert.ok(tiles.length > 80 && tiles.length < 160, String(tiles.length));
});

const idAt = (url) => { const [, x, y] = /(\d+)\/(\d+)\.pbf$/.exec(url); return (Number(x) * 10_000 + Number(y)) * 10 + 1; };
const quickServers = ({ reverse, lookup, tiles, tile } = {}) => {
  const asked = [];
  return { asked, async get(url, options = {}) {
    asked.push(`${url}${options.params ? `?${new URLSearchParams(options.params)}` : ""}`);
    if (url.includes("/reverse")) return reverse ? reverse(options) : { status: 200, data: { osm_type: "relation", osm_id: 1, place_rank: 10, name: "Coimbatore District", address: { state: "Tamil Nadu" } } };
    if (url.includes("/lookup")) return lookup ? lookup(options) : { status: 200, data: [{ geojson: { type: "MultiPolygon", coordinates: [square(10.9, 76.9, 0.2)] } }] };
    if (url.endsWith(".pbf")) return tile ? tile(url) : { status: 200, data: mapTile([{ id: idAt(url), kind: "suburb", name: "காந்திபுரம்", en: "Gandhipuram", x: 2048, y: 2048 }, { id: 121, kind: "isolated_dwelling", name: "A hut", x: 2000, y: 2000 }]) };
    return tiles ? tiles() : { status: 200, data: { tiles: ["https://tiles.test/{z}/{x}/{y}.pbf"] } };
  }, post: async () => { throw new Error("The slow server was asked"); } };
};
const importWorld = () => {
  const districts = [], places = [];
  const pool = quietPool((sql, params) => {
    if (/^INSERT INTO coverage_districts/.test(sql)) { districts.push({ osm_ref: params[0], name: params[1], state: params[2], status: "pending" }); return {}; }
    if (/^INSERT INTO coverage_places/.test(sql)) { places.push(...params[0]); return {}; }
    if (/SET attempted_at/.test(sql)) { districts.find((d) => d.osm_ref === params[1]).attempted_at = params[0]; return {}; }
    if (/SET status = 'ready'/.test(sql)) { Object.assign(districts.find((d) => d.osm_ref === params[2]), { status: "ready", outline: params[0], imported_at: params[1] }); return {}; }
    if (/SET status = IF/.test(sql)) { Object.assign(districts.find((d) => d.osm_ref === params[1]), { status: "failed", last_error: params[0] }); return {}; }
    if (/FROM coverage_districts/.test(sql)) return districts.map((d) => ({ ...d }));
    if (/FROM technicians WHERE/.test(sql)) return [{ latitude: 11.02, longitude: 76.97 }];
    return [];
  });
  return { districts, places, make: (http, extra = {}) => createCoverageImporter({ getPool: async () => pool, http, wait: async () => {}, warn: () => {}, env: {}, urls: ["https://slow"], ...extra }) };
};

test("the quick servers alone are enough: the district, its border and its places, and the slow one is never asked", async () => {
  const world = importWorld(), http = quickServers();
  assert.deepEqual(await world.make(http).sync(), { found: 1, imported: 1, failed: 0 });
  assert.deepEqual([world.districts[0].name, world.districts[0].state, world.districts[0].status], ["Coimbatore", "Tamil Nadu", "ready"]);
  assert.ok(world.places.length >= 1);
  assert.ok(world.places.every((row) => row[2] === "Gandhipuram" && row[3] === "suburb"), "a hut is not a place people know");
  assert.equal(JSON.parse(world.districts[0].outline).length, 1);
  assert.ok(http.asked.some((url) => /reverse.*zoom=6/.test(url)) && http.asked.some((url) => /lookup.*osm_ids=R1/.test(url)));
});

test("places outside the border are left out, even when they are on the same tile", async () => {
  const world = importWorld();
  const http = quickServers({ lookup: () => ({ status: 200, data: [{ geojson: { type: "Polygon", coordinates: square(10.9, 76.9, 0.02) } }] }), tile: () => ({ status: 200, data: mapTile([{ id: 211, kind: "town", name: "Over the border", x: 4095, y: 10 }]) }), tiles: () => ({ status: 200, data: { tiles: ["https://tiles.test/{z}/{x}/{y}.pbf"] } }) });
  const result = await world.make(http).sync();
  assert.deepEqual([result.imported, result.failed], [0, 1]);
  assert.match(world.districts[0].last_error, /No places were found/);
});

test("a tile that will not come fails the district, so half a list is never shown as the whole; an empty tile is fine", async () => {
  const broken = importWorld();
  assert.equal((await broken.make(quickServers({ tile: () => ({ status: 503 }) })).sync()).failed, 1);
  assert.match(broken.districts[0].last_error, /A map tile did not answer \(503\); .*OpenStreetMap did not answer/);
  let first = true;
  const once = importWorld();
  const flaky = quickServers();
  const get = flaky.get.bind(flaky);
  flaky.get = async (url, options) => { if (url.endsWith(".pbf") && first) { first = false; return { status: 500 }; } return get(url, options); };
  assert.equal((await once.make(flaky).sync()).imported, 1, "one bad answer is asked again");
  const sea = importWorld();
  let n = 0;
  const withSea = quickServers({ tile: (url) => { n += 1; return n % 2 ? { status: 204, data: "" } : { status: 200, data: mapTile([{ id: idAt(url), kind: "town", name: "Port", x: 2048, y: 2048 }]) }; } });
  assert.equal((await sea.make(withSea).sync()).imported, 1);
});

test("a point that is in no district is not filed under a state", async () => {
  const world = importWorld();
  const http = quickServers({ reverse: () => ({ status: 200, data: { osm_type: "relation", osm_id: 96905, place_rank: 8, name: "Tamil Nadu", address: { state: "Tamil Nadu" } } }) });
  assert.deepEqual(await world.make(http).sync(), { found: 0, imported: 0, failed: 1 });
  assert.equal(world.districts.length, 0);
});

test("places are imported for the districts our own people are in, and a failed one is tried later", async () => {
  let clock = Date.parse("2026-11-29T00:00:00Z"), broken = true;
  const districts = [], places = [];
  const pool = quietPool((sql, params) => {
    if (/^INSERT INTO coverage_districts/.test(sql)) { districts.push({ osm_ref: params[0], name: params[1], state: params[2], status: "pending" }); return {}; }
    if (/^INSERT INTO coverage_places/.test(sql)) { places.push(...params[0]); return {}; }
    if (/SET attempted_at/.test(sql)) { districts.find((d) => d.osm_ref === params[1]).attempted_at = params[0]; return {}; }
    if (/SET status = 'ready'/.test(sql)) { Object.assign(districts.find((d) => d.osm_ref === params[2]), { status: "ready", outline: params[0], imported_at: params[1] }); return {}; }
    if (/SET status = IF/.test(sql)) { Object.assign(districts.find((d) => d.osm_ref === params[1]), { status: "failed", last_error: params[0] }); return {}; }
    if (/FROM coverage_districts/.test(sql)) return districts.map((d) => ({ ...d }));
    if (/FROM technicians WHERE/.test(sql)) return [{ latitude: 11.02, longitude: 76.97 }, { latitude: 11.03, longitude: 76.98 }, { latitude: 0, longitude: 0 }];
    return [];
  });
  const queries = [];
  const http = { post: async (url, body) => {
    const query = new URLSearchParams(body).get("data");
    queries.push(query);
    if (/is_in/.test(query)) return { status: 200, data: { elements: [{ id: 96905, tags: { admin_level: "4", name: "தமிழ்நாடு", "name:en": "Tamil Nadu" } }, { id: 1, tags: { admin_level: "5", name: "Coimbatore district" } }] } };
    if (broken) return url.includes("second") ? { status: 200, data: { elements: [], remark: "runtime error: Query timed out" } } : { status: 504 };
    if (/out geom/.test(query)) return { status: 200, data: { elements: [{ members: [{ type: "way", geometry: square(10.5, 76.5)[0].map(([lon, lat]) => ({ lat, lon })) }, { type: "node" }] }] } };
    return { status: 200, data: { elements: [{ id: 11, lat: 11.018, lon: 76.972, tags: { place: "suburb", name: "காந்திபுரம்", "name:en": "Gandhipuram" } }, { id: 12, lat: 11.2, lon: 77.1, tags: { place: "town", name: "Annur" } }, { id: 13, lat: 11, lon: 77, tags: { place: "town" } }] } };
  } };
  const importer = createCoverageImporter({ getPool: async () => pool, http, now: () => clock, wait: async () => {}, warn: () => {}, env: {}, urls: ["https://first", "https://second"] });
  const down = createCoverageImporter({ getPool: async () => pool, http: { post: async () => ({ status: 502 }) }, now: () => clock, wait: async () => {}, warn: () => {}, env: {}, urls: ["https://first"] });
  assert.deepEqual(await down.sync(), { found: 0, imported: 0, failed: 1 }, "a lookup that got no answer counts as failed, so it is tried again soon");
  assert.deepEqual(await importer.sync(), { found: 1, imported: 0, failed: 1 });
  assert.deepEqual([districts[0].name, districts[0].state, districts[0].status], ["Coimbatore", "Tamil Nadu", "failed"]);
  broken = false;
  assert.deepEqual(await importer.sync(), { found: 0, imported: 0, failed: 0 }, "not again straight away");
  clock += 31 * 60_000;
  assert.deepEqual(await importer.sync(), { found: 0, imported: 1, failed: 0 });
  assert.deepEqual(places.map((row) => row[2]), ["Gandhipuram", "Annur"]);
  const before = queries.length;
  clock += HOUR;
  await importer.sync();
  assert.equal(queries.length, before, "nothing is asked again once every point is inside a known district");
});

test("settings: an admin's numbers are kept, and nonsense is refused", async () => {
  const saved = new Map();
  const pool = quietPool((sql, params) => {
    if (/^INSERT INTO coverage_settings/.test(sql)) { saved.set(params[0], params[1]); return {}; }
    return [...saved].map(([setting_key, setting_value]) => ({ setting_key, setting_value }));
  });
  assert.equal((await getCoverageSettings(pool)).targetMinutes, 25);
  assert.equal((await getCoverageSettings(pool)).readyMinutes, null);
  const result = await saveCoverageSettings(pool, { targetMinutes: "30", enough: 3, readyMinutes: 4 }, "ops");
  assert.deepEqual([result.targetMinutes, result.enough, result.readyMinutes], [30, 3, 4]);
  assert.equal((await saveCoverageSettings(pool, { readyMinutes: null })).readyMinutes, null);
  for (const bad of [{ targetMinutes: 0 }, { enough: null }, { goalPercent: 100 }, { enough: "" }, { enough: true }, { nothing: 1 }, { constructor: 1 }, { enough: 2, goalPercent: 10 }]) {
    assert.ok((await saveCoverageSettings(pool, bad)).error, JSON.stringify(bad));
  }
  assert.equal((await getCoverageSettings(pool)).enough, 3, "a refused change saves nothing");
});

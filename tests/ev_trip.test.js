import assert from 'node:assert/strict';
import test from 'node:test';

import { createEvModelService, modelFromOpenEvData } from '../services/evModels.js';
import { batteryAlongLegs, bestPlug, chargeMinutes, planStops } from '../services/evTripPlanner.js';
import { createEvTripService, parseTripInput, routeChunks } from '../services/evTripService.js';
import { energyModel, estimateWeightKg, flatProfile, profileFromProgress } from '../services/evEnergy.js';
import { distanceMeters } from '../services/liveTrackingContract.js';

const KEY = 'tomtom-trip-secret-do-not-log';
const START = { lat: 11, lng: 77 };
// A straight road due north: 0.01° of latitude is about 1.11 km.
const KM_PER_DEG = distanceMeters({ lat: 11, lng: 77 }, { lat: 12, lng: 77 }) / 1000;
const atKm = (km) => ({ lat: START.lat + km / KM_PER_DEG, lng: START.lng });
const kmOf = (point) => distanceMeters(START, point) / 1000;

const car = { batteryKWh: 40, plugs: ['CCS2', 'Type 2'], maxDcKW: 50, maxAcKW: 7.2 };
const ccs = (kw) => ({ type: 'CCS2', current: 'DC', kw, count: 1 });
const type2 = (kw) => ({ type: 'Type 2', current: 'AC', kw, count: 1 });
const candidate = (id, offsetKm, connectors, extra = {}) => ({ id, offsetKm, detourKm: 0, detourMinutes: 2, connectors, ...extra });

test('a trip within the battery needs no stop and says what is left on arrival', () => {
  const plan = planStops({ routeKm: 150, travelMinutes: 150, candidates: [], vehicle: car, chargePct: 80, rangeKm: 240, reservePct: 10, chargeToPct: 80 });
  assert.equal(plan.status, 'direct');
  assert.deepEqual(plan.stops, []);
  assert.equal(plan.arrivePct, 30);
});

test('stops at the charger that costs the least time per km, and the last charge covers only what is left', () => {
  const candidates = [
    candidate('A', 70, [ccs(60)]),
    candidate('B', 75, [type2(7.4)]),
    candidate('C', 150, [ccs(30)]),
    candidate('D', 200, [ccs(60)]),
  ];
  const plan = planStops({ routeKm: 300, travelMinutes: 300, candidates, vehicle: car, chargePct: 50, rangeKm: 100, reservePct: 10, chargeToPct: 80 });
  assert.equal(plan.status, 'stops');
  assert.deepEqual(plan.stops.map((stop) => stop.id), ['A', 'D']);
  assert.deepEqual(plan.stops.map((stop) => [stop.arrivePct, stop.leavePct]), [[15, 80], [15, 60]]);
  // 26 kWh at the car's 50 kW limit, then 18 kWh.
  assert.deepEqual(plan.stops.map((stop) => stop.chargeMinutes), [31, 22]);
  assert.equal(plan.arrivePct, 10);
});

test('a charger the trip cannot go on from is passed over', () => {
  const candidates = [
    // Further on and faster, but a long way off the road: after charging there the car can't reach the next one.
    candidate('dead-end', 75, [ccs(120)], { detourKm: 60 }),
    candidate('onward', 62, [ccs(50)]),
    candidate('next', 195, [ccs(50)]),
  ];
  const plan = planStops({ routeKm: 320, travelMinutes: 320, candidates, vehicle: car, chargePct: 50, rangeKm: 100, reservePct: 10, chargeToPct: 80 });
  assert.equal(plan.status, 'stops');
  assert.deepEqual(plan.stops.map((stop) => stop.id), ['onward', 'next']);
});

test('when no charger is in reach it says where the battery runs out', () => {
  const plan = planStops({ routeKm: 400, travelMinutes: 400, candidates: [candidate('far', 300, [ccs(60)]), candidate('wrong-plug', 40, [{ type: 'GB/T', current: 'DC', kw: 60 }])], vehicle: car, chargePct: 50, rangeKm: 100, reservePct: 10, chargeToPct: 80 });
  assert.equal(plan.status, 'unreachable');
  assert.deepEqual(plan.stops, []);
  assert.equal(plan.reserveAtKm, 80);
  assert.equal(plan.runsOutAtKm, 100);
});

test('a long trip takes two good stops, not a top-up at every charger it passes', () => {
  // Chennai to Madurai as checked live: chargers all the way, the battery still high early on.
  const candidates = [61, 103, 151, 200, 344].map((km) => candidate(`km${km}`, km, [ccs(60)]));
  const plan = planStops({ routeKm: 454, candidates, vehicle: car, chargePct: 90, rangeKm: 250, reservePct: 10, chargeToPct: 80, stopMinutes: 5 });
  assert.equal(plan.status, 'stops');
  assert.equal(plan.stops.length, 2);
  assert.ok(plan.stops.every((stop) => stop.offsetKm >= 151), plan.stops.map((stop) => stop.id).join());
  assert.ok(plan.stops.every((stop) => stop.arrivePct >= 10));
  assert.ok(plan.arrivePct >= 10 && plan.arrivePct < 11);
});

test('of two chargers at about the same place, the faster one is chosen', () => {
  const candidates = [candidate('slow', 75, [type2(7.4)]), candidate('fast', 70, [ccs(60)])];
  const plan = planStops({ routeKm: 200, candidates, vehicle: car, chargePct: 50, rangeKm: 100, reservePct: 10, chargeToPct: 80, stopMinutes: 5 });
  assert.deepEqual(plan.stops.map((stop) => [stop.id, stop.arrivePct, stop.leavePct]), [['fast', 15, 75]]);
});

test('out of reach, it goes to the charger that takes the car furthest, with no extra stop', () => {
  // Chennai to Vellore on a scooter as checked live: two chargers just after home, nothing later.
  const scooter = { kind: 'two-wheeler', batteryKWh: 4, plugs: ['Type 2'], maxAcKW: 3 };
  const candidates = [candidate('km4', 4, [type2(22)]), candidate('km7', 7, [type2(11)])];
  const plan = planStops({ routeKm: 137, candidates, vehicle: scooter, chargePct: 80, rangeKm: 90, reservePct: 10, chargeToPct: 100, stopMinutes: 5 });
  assert.equal(plan.status, 'unreachable');
  assert.deepEqual(plan.stops.map((stop) => [stop.id, stop.leavePct]), [['km7', 100]]);
  assert.equal(plan.reserveAtKm, 108.3);
  assert.equal(plan.runsOutAtKm, 119.5);
});

test('the plug chosen is one the car takes, at the most power the car accepts', () => {
  assert.deepEqual(bestPlug([{ type: 'GB/T', current: 'DC', kw: 120 }, ccs(30), type2(22)], car), { type: 'CCS2', current: 'DC', ratedKw: 30, kw: 30 });
  assert.deepEqual(bestPlug([ccs(150)], car), { type: 'CCS2', current: 'DC', ratedKw: 150, kw: 50 });
  assert.deepEqual(bestPlug([type2(22)], car), { type: 'Type 2', current: 'AC', ratedKw: 22, kw: 7.2 });
  assert.equal(bestPlug([{ type: 'CHAdeMO', kw: 50 }, ccs(undefined)], car), null);
});

test('charge time follows the car’s own curve when it is known', () => {
  const plug = { type: 'CCS2', current: 'DC', ratedKw: 100 };
  const flat = chargeMinutes(10, 80, plug, { batteryKWh: 60, maxDcKW: 100 });
  const curved = chargeMinutes(10, 80, plug, { batteryKWh: 60, maxDcKW: 100, curve: [{ pct: 0, kw: 100 }, { pct: 50, kw: 100 }, { pct: 80, kw: 40 }] });
  assert.equal(flat, 25);
  assert.ok(curved > flat + 5, `curve should slow the charge (${curved} vs ${flat})`);
  assert.equal(chargeMinutes(30, 30, plug, car), 0);
  // AC charging is held to the car's on-board charger.
  assert.equal(chargeMinutes(20, 80, { type: 'Type 2', current: 'AC', ratedKw: 22 }, car), 200);
});

test('battery along the real legs recomputes the last charge for the real final leg', () => {
  const stops = [{ leavePct: 80, plug: { type: 'CCS2', current: 'DC', ratedKw: 60 } }, { leavePct: 60, plug: { type: 'CCS2', current: 'DC', ratedKw: 60 } }];
  const timeline = batteryAlongLegs({ legsKm: [70, 130, 104], stops, vehicle: car, chargePct: 50, rangeKm: 100, reservePct: 10 });
  assert.deepEqual(timeline.map((leg) => [leg.arrivePct, leg.leavePct]), [[15, 80], [15, 62], [10, undefined]]);
});

test('weight is estimated from the vehicle type and battery, and climbs cost energy for that weight', () => {
  assert.equal(estimateWeightKg({ kind: 'car', batteryKWh: 30 }), 1500);
  assert.equal(estimateWeightKg({ kind: 'two-wheeler', batteryKWh: 4 }), 195);
  const model = energyModel({ chargePct: 50, rangeKm: 100, vehicle: { kind: 'car', batteryKWh: 40 } });
  // 40 kWh × 50% over 100 km is 20 kWh per 100 km; 1,650 kg lifted 1,000 m is 4.5 kWh.
  assert.equal(model.flatKWhPer100Km, 20);
  assert.equal(model.climbKWhPer1000m, 6.076);
  assert.equal(model.descentKWhPer1000m, 3.282);
});

test('battery along the route follows TomTom’s figures, whether running totals or per point', () => {
  const totals = [0, 10, 20, 30].map((km, i) => ({ distanceInMeters: km * 1000, batteryConsumptionInkWh: [0, 2, 6, 7][i] }));
  const profile = profileFromProgress({ progress: totals, totalKWh: 7, batteryKWh: 40, routeKm: 30 });
  assert.equal(profile.hills, true);
  assert.equal(profile.pctAt(10), 5);
  assert.equal(profile.pctAt(15), 10);
  assert.equal(profile.totalPct, 17.5);
  // From km 10, 5% more battery is used by km 15 (half way up the climb), 10% by km 20.
  assert.equal(profile.kmAfter(10, 5), 15);
  assert.equal(profile.kmAfter(10, 10), 20);
  const perPoint = [0, 10, 20, 30].map((km, i) => ({ distanceInMeters: km * 1000, batteryConsumptionInkWh: [0, 2, 4, 1][i] }));
  assert.equal(profileFromProgress({ progress: perPoint, totalKWh: 7, batteryKWh: 40, routeKm: 30 }).pctAt(20), 15);
  assert.equal(profileFromProgress({ progress: totals, totalKWh: 50, batteryKWh: 40, routeKm: 30 }), null);
  assert.equal(flatProfile(0.5, 100).kmAfter(20, 10), 40);
});

test('a climb can turn a trip that looks direct into one that needs a stop', () => {
  const candidates = [candidate('A', 60, [ccs(60)])];
  const flat = planStops({ routeKm: 100, candidates, vehicle: car, chargePct: 70, rangeKm: 140, reservePct: 10, chargeToPct: 80 });
  assert.equal(flat.status, 'direct');
  // The same road with a climb after km 60 that takes 15% more battery.
  const hilly = { hills: true, pctAt: (km) => km * 0.5 + (km > 60 ? Math.min(15, (km - 60) * 0.375) : 0), totalPct: 65, kmAfter: () => 0 };
  const plan = planStops({ routeKm: 100, candidates, vehicle: car, chargePct: 70, rangeKm: 140, reservePct: 10, chargeToPct: 80, profile: hilly });
  assert.equal(plan.status, 'stops');
  assert.deepEqual(plan.stops.map((stop) => [stop.id, stop.arrivePct, stop.leavePct]), [['A', 40, 45]]);
});

test('trip input is checked before anything is looked up', () => {
  const ok = { from: START, to: atKm(100), chargePct: 60, rangeKm: 200, reservePct: 10, chargeToPct: 80, vehicle: { batteryKWh: 30, plugs: ['CCS2', 'Bogus'] } };
  assert.deepEqual(parseTripInput(ok).vehicle.plugs, ['CCS2']);
  const bad = (patch, code = 'ev_trip_invalid') => assert.throws(() => parseTripInput({ ...ok, ...patch }), (error) => error.statusCode === 400 && error.code === code);
  bad({ to: { lat: 0, lng: 0 } }, 'ev_trip_to_invalid');
  bad({ chargePct: 0 });
  bad({ rangeKm: 'far' });
  bad({ reservePct: 30, chargeToPct: 25 });
  bad({ vehicle: { plugs: ['CCS2'] } }, 'ev_trip_vehicle_required');
  bad({ vehicle: { batteryKWh: 30, plugs: [] } }, 'ev_trip_vehicle_required');
  // A two-wheeler's own charger sets its charging speed, so it is needed.
  bad({ vehicle: { kind: 'two-wheeler', batteryKWh: 3.7, plugs: ['Home socket'] } }, 'ev_trip_charge_time_required');
  assert.equal(parseTripInput({ ...ok, vehicle: { kind: 'two-wheeler', batteryKWh: 3.7, plugs: ['Home socket'], maxAcKW: 0.75 } }).vehicle.maxAcKW, 0.75);
});

test('the route is searched in pieces that each start where the last ended', () => {
  const points = Array.from({ length: 301 }, (_, i) => atKm(i));
  const chunks = routeChunks(points, 70);
  assert.equal(chunks.length, 5);
  chunks.forEach((chunk, index) => assert.ok(Math.abs(chunk.startKm - index * 70) <= 2, `piece ${index} starts at ${chunk.startKm}`));
  assert.deepEqual(chunks[1].points[0], chunks[0].points.at(-1));
});

// ---- The service, with TomTom answered by a fake ----

function legsFor(path) {
  return path.slice(1).map((to, index) => {
    const from = path[index];
    const km = Math.abs(kmOf(to) - kmOf(from));
    const steps = Math.max(1, Math.round(km));
    return {
      summary: { lengthInMeters: Math.round(km * 1000), travelTimeInSeconds: Math.round(km * 60), trafficDelayInSeconds: 300 },
      points: Array.from({ length: steps + 1 }, (_, i) => {
        const at = atKm(kmOf(from) + ((kmOf(to) - kmOf(from)) * i) / steps);
        return { latitude: at.lat, longitude: at.lng };
      }),
    };
  });
}

const tomtomCharger = (id, km, connectors, availability) => ({ id, km, connectors, availability });
const CHARGERS = [
  tomtomCharger('A', 70, [{ connectorType: 'IEC62196Type2CCS', ratedPowerKW: 60, currentType: 'DC' }], 'avail-A'),
  tomtomCharger('B', 75, [{ connectorType: 'IEC62196Type2Outlet', ratedPowerKW: 7.4, currentType: 'AC3' }]),
  tomtomCharger('C', 150, [{ connectorType: 'IEC62196Type2CCS', ratedPowerKW: 30, currentType: 'DC' }]),
  tomtomCharger('D', 200, [{ connectorType: 'IEC62196Type2CCS', ratedPowerKW: 60, currentType: 'DC' }]),
];

function fakeTomTom({ routeFails, searchStatus = () => 200, searchEmpty = () => false, availability = {}, hillKWhAt, refuseEnergy } = {}) {
  const calls = [];
  const searching = { now: 0, most: 0 };
  const http = {
    async request(config) {
      calls.push(config);
      if (config.url.includes('/searchAlongRoute/')) {
        searching.now += 1;
        searching.most = Math.max(searching.most, searching.now);
        await new Promise((resolve) => setTimeout(resolve, 2));
        searching.now -= 1;
      }
      if (config.url.includes('/calculateRoute/')) {
        if (routeFails) return { status: 400, data: { detailedError: { code: routeFails } } };
        const path = config.url.split('/calculateRoute/')[1].replace('/json', '').split(':').map((pair) => {
          const [lat, lng] = pair.split(',').map(Number);
          return { lat, lng };
        });
        const electric = config.params.vehicleEngineType === 'electric';
        if (electric && refuseEnergy) return { status: 400, data: { detailedError: { code: 'BAD_INPUT', message: 'consumption' } } };
        const legs = legsFor(path);
        const sum = (key) => legs.reduce((total, leg) => total + leg.summary[key], 0);
        const summary = { lengthInMeters: sum('lengthInMeters'), travelTimeInSeconds: sum('travelTimeInSeconds'), trafficDelayInSeconds: sum('trafficDelayInSeconds') };
        let progress;
        if (electric && hillKWhAt) {
          // Energy at each point: the flat rate asked for, plus the climbs up to that point.
          const flat = Number(config.params.constantSpeedConsumptionInkWhPerHundredkm.split(',')[1]) / 100;
          const used = (km, absKm) => flat * km + hillKWhAt(absKm);
          progress = [];
          let along = 0;
          legs.forEach((leg, index) => {
            const startAlong = along;
            leg.points.forEach((point, i) => {
              if (index > 0 && i === 0) return;
              const km = startAlong + (i / (leg.points.length - 1)) * (leg.summary.lengthInMeters / 1000);
              progress.push({ pointIndex: progress.length, distanceInMeters: Math.round(km * 1000), batteryConsumptionInkWh: used(km, kmOf({ lat: point.latitude, lng: point.longitude })) });
            });
            along += leg.summary.lengthInMeters / 1000;
            const endPoint = leg.points.at(-1);
            leg.summary.batteryConsumptionInkWh = used(along, kmOf({ lat: endPoint.latitude, lng: endPoint.longitude })) - used(startAlong, kmOf({ lat: leg.points[0].latitude, lng: leg.points[0].longitude }));
          });
          summary.batteryConsumptionInkWh = progress.at(-1).batteryConsumptionInkWh;
        }
        return { status: 200, data: { routes: [{ summary, legs, progress }] } };
      }
      if (config.url.includes('/searchAlongRoute/')) {
        const status = searchStatus(config);
        if (status !== 200) return { status, data: {} };
        if (searchEmpty(config)) return { status: 200, data: { results: [] } };
        const points = config.data.route.points;
        const from = kmOf({ lat: points[0].lat, lng: points[0].lon });
        const to = kmOf({ lat: points.at(-1).lat, lng: points.at(-1).lon });
        const results = CHARGERS.filter((c) => c.km >= from && c.km < to).map((c) => ({
          type: 'POI', id: c.id, poi: { name: `Charger ${c.id}` }, address: { freeformAddress: `Highway km ${c.km}` },
          position: { lat: atKm(c.km).lat, lon: atKm(c.km).lng + 0.001 },
          chargingPark: { connectors: c.connectors },
          detourTime: 120, detourDistance: 0, detourOffset: Math.round((c.km - from) * 1000),
          dataSources: c.availability ? { chargingAvailability: { id: c.availability } } : undefined,
        }));
        return { status: 200, data: { results } };
      }
      if (config.url.includes('chargingAvailability')) {
        return { status: 200, data: availability[config.params.chargingAvailability] ?? { connectors: [] } };
      }
      throw new Error(`unexpected ${config.url}`);
    },
  };
  return { http, calls, searching };
}

const trip = (patch = {}) => ({
  from: { ...START, label: 'Home' },
  to: { ...atKm(300), label: 'Far town' },
  chargePct: 50, rangeKm: 100, reservePct: 10, chargeToPct: 80,
  vehicle: { batteryKWh: 40, plugs: ['CCS2', 'Type 2'], maxDcKW: 50, maxAcKW: 7.2 },
  ...patch,
});

const service = (fake, extra = {}) => {
  const warnings = [];
  return {
    warnings,
    svc: createEvTripService({
      http: fake.http,
      config: { tomtomKey: KEY, maxDetourSeconds: 900, maxSearches: 12, maxSearchPoints: 400, timeoutMs: 5000 },
      models: { get: async () => null },
      now: () => Date.parse('2026-12-06T09:00:00Z'),
      warn: (message) => warnings.push(message),
      ...extra,
    }),
  };
};

test('a short trip is one live route call and an arrival charge', async () => {
  const fake = fakeTomTom();
  const { svc } = service(fake);
  const result = await svc.checkTrip(trip({ to: atKm(60) }));
  assert.equal(fake.calls.length, 1);
  const [call] = fake.calls;
  assert.equal(call.params.key, KEY);
  assert.equal(call.params.traffic, true);
  assert.equal(call.params.departAt, 'now');
  assert.equal(call.params.travelMode, 'car');
  assert.equal(result.status, 'direct');
  assert.equal(result.distanceKm, 60);
  assert.equal(result.arrivePct, 20);
  assert.equal(result.driveMinutes, 60);
  assert.equal(result.trafficDelayMinutes, 5);
  assert.equal(result.arriveAt, '2026-12-06T10:00:00.000Z');
  assert.deepEqual(result.stops, []);
  assert.ok(result.route.length > 2);
  assert.equal(result.sources.route, 'TomTom');
});

test('a long trip finds chargers along the route, re-routes through them and shows which are free now', async () => {
  const fake = fakeTomTom({ availability: { 'avail-A': { connectors: [
    { type: 'IEC62196Type2CCS', total: 2, availability: { current: { available: 1, occupied: 1, reserved: 0, unknown: 0, outOfService: 0 } } },
    { type: 'IEC62196Type2Outlet', total: 4, availability: { current: { available: 4, unknown: 0 } } },
  ] } } });
  const { svc } = service(fake);
  const result = await svc.checkTrip(trip());

  const searches = fake.calls.filter((call) => call.url.includes('/searchAlongRoute/') && call.params.connectorSet);
  assert.equal(searches.length, 5);
  // The two stretches with no charger at all are searched once more without the plug filter.
  assert.equal(fake.calls.filter((call) => call.url.includes('/searchAlongRoute/') && !call.params.connectorSet).length, 2);
  for (const search of searches) {
    assert.equal(search.method, 'POST');
    assert.equal(search.params.categorySet, '7309');
    assert.equal(search.params.connectorSet, 'IEC62196Type2CCS,IEC62196Type2Outlet,IEC62196Type2CableAttached');
    assert.equal(search.params.detourOffset, true);
    assert.equal(search.params.maxDetourTime, 900);
    assert.ok(search.data.route.points.length <= 400);
  }
  const routes = fake.calls.filter((call) => call.url.includes('/calculateRoute/'));
  assert.equal(routes.length, 2);
  assert.equal(routes[1].url.split('/calculateRoute/')[1].split(':').length, 4);

  assert.equal(result.status, 'stops');
  assert.deepEqual(result.stops.map((stop) => [stop.id, stop.atKm, stop.arrivePct, stop.leavePct, stop.chargeMinutes]), [
    ['tomtom:A', 70, 15, 80, 31],
    ['tomtom:D', 200, 15, 60, 22],
  ]);
  assert.deepEqual(result.stops[0].plug, { type: 'CCS2', current: 'DC', kw: 60 });
  assert.deepEqual(result.stops[0].live, { available: 1, total: 2 });
  assert.equal(result.stops[1].live, undefined);
  assert.equal(result.arrivePct, 10);
  assert.equal(result.chargeMinutes, 53);
  assert.equal(result.totalMinutes, result.driveMinutes + 53);
  assert.equal(result.chargersSearched, 5);
  assert.equal(result.chargersFound, CHARGERS.length);
  // Chargers are found by category alone, not by words in their name, and TomTom is asked two at a time.
  for (const search of searches) assert.ok(search.url.endsWith('/searchAlongRoute/.json'), search.url);
  assert.equal(fake.searching.most, 2);
});

test('if TomTom says too many requests, the search waits and tries once more', async () => {
  const refused = new Set();
  const fake = fakeTomTom({
    searchStatus: (config) => {
      const key = JSON.stringify([config.data.route.points[0], config.params.connectorSet ?? null]);
      if (refused.has(key)) return 200;
      refused.add(key);
      return 429;
    },
  });
  const waits = [];
  const { svc } = service(fake, { config: { tomtomKey: KEY, maxDetourSeconds: 900, maxSearches: 12, maxSearchPoints: 400, timeoutMs: 5000, retryAfterMs: 1000 }, wait: async (ms) => { waits.push(ms); } });
  const result = await svc.checkTrip(trip());
  assert.equal(result.status, 'stops');
  assert.deepEqual(result.stops.map((stop) => stop.id), ['tomtom:A', 'tomtom:D']);
  assert.ok(waits.length >= 5 && waits.every((ms) => ms === 1000), JSON.stringify(waits));
});

test('if TomTom wants words in the search, it uses the category name', async () => {
  const fake = fakeTomTom({ searchStatus: (config) => (config.url.endsWith('/searchAlongRoute/.json') ? 400 : 200) });
  const { svc } = service(fake);
  const result = await svc.checkTrip(trip());
  assert.equal(result.status, 'stops');
  assert.ok(fake.calls.some((call) => call.url.endsWith('/searchAlongRoute/electric%20vehicle%20station.json')));
});

test('hills come from TomTom’s energy figures for the route, with the dashboard rate as the base', async () => {
  // A 300 km road climbing between km 100 and 140 (4 kWh more).
  const fake = fakeTomTom({ hillKWhAt: (km) => Math.max(0, Math.min(4, (km - 100) * 0.1)) });
  const { svc } = service(fake);
  const result = await svc.checkTrip(trip());
  const routeCall = fake.calls.find((call) => call.url.includes('/calculateRoute/'));
  assert.equal(routeCall.params.vehicleEngineType, 'electric');
  assert.equal(routeCall.params.constantSpeedConsumptionInkWhPerHundredkm, '50,20');
  assert.equal(routeCall.params.vehicleWeight, 1650);
  assert.equal(routeCall.params.uphillEfficiency, 0.74);
  assert.equal(routeCall.params.downhillEfficiency, 0.73);
  // TomTom refuses the altitude figures together with the efficiencies.
  assert.equal(routeCall.params.consumptionInkWhPerkmAltitudeGain, undefined);
  assert.deepEqual(routeCall.params.extendedRouteRepresentation, ['distance', 'consumption']);
  assert.deepEqual(routeCall.paramsSerializer, { indexes: null });
  assert.equal(result.energy.hills, true);
  assert.equal(result.energy.weightKg, 1650);
  // 4 kWh of a 40 kWh battery: hills add 10%.
  assert.equal(result.energy.hillsPct, 10);
  assert.equal(result.status, 'stops');
  // The planned battery reflects the climb: the stops leave with more than on a flat road.
  const flatResult = await service(fakeTomTom()).svc.checkTrip(trip());
  assert.equal(flatResult.energy.hills, false);
  const sumLeave = (r) => r.stops.reduce((total, stop) => total + stop.leavePct, 0);
  assert.ok(sumLeave(result) > sumLeave(flatResult), `${sumLeave(result)} vs ${sumLeave(flatResult)}`);
});

test('if TomTom refuses the energy figures, the trip is checked at the dashboard rate', async () => {
  const fake = fakeTomTom({ refuseEnergy: true });
  const { svc, warnings } = service(fake);
  const result = await svc.checkTrip(trip());
  assert.equal(result.status, 'stops');
  assert.equal(result.energy.hills, false);
  assert.equal(result.energy.hillsPct, undefined);
  assert.ok(warnings.some((w) => w.includes('energy model')));
  assert.ok(!warnings.join(' ').includes(KEY));
});

test('the answer flags a fast road, charging past 80% without a known curve, and unknown AC speed', async () => {
  const { svc } = service(fakeTomTom());
  // The fake road runs at 60 km/h, the fast-road line.
  const result = await svc.checkTrip(trip({ chargeToPct: 90 }));
  assert.equal(result.avgSpeedKmh, 61);
  assert.ok(result.notes.includes('fast_road'));
  assert.ok(result.notes.includes('no_curve'));
  assert.ok(!result.notes.includes('ac_rate_unknown'));
  const slow = await service(fakeTomTom(), { config: { tomtomKey: KEY, maxDetourSeconds: 900, maxSearches: 12, maxSearchPoints: 400, timeoutMs: 5000, fastRoadKmh: 80 } }).svc.checkTrip(trip());
  assert.ok(!slow.notes.includes('fast_road'));
});

test('if TomTom refuses the plug filter, chargers are searched without it', async () => {
  const fake = fakeTomTom({ searchStatus: (config) => (config.params.connectorSet ? 400 : 200) });
  const { svc } = service(fake);
  const result = await svc.checkTrip(trip());
  assert.equal(result.status, 'stops');
  assert.deepEqual(result.stops.map((stop) => stop.id), ['tomtom:A', 'tomtom:D']);
});

test('if the plug filter finds nothing, chargers are searched again without it', async () => {
  const fake = fakeTomTom({ searchEmpty: (config) => Boolean(config.params.connectorSet) });
  const { svc } = service(fake);
  const result = await svc.checkTrip(trip());
  assert.equal(result.status, 'stops');
  assert.deepEqual(result.stops.map((stop) => stop.id), ['tomtom:A', 'tomtom:D']);
  const searches = fake.calls.filter((call) => call.url.includes('/searchAlongRoute/'));
  assert.equal(searches.filter((call) => call.params.connectorSet).length, 5);
  assert.equal(searches.filter((call) => !call.params.connectorSet).length, 5);
});

test('with no charger in reach it says so and where the battery runs out', async () => {
  const fake = fakeTomTom();
  const { svc } = service(fake);
  const result = await svc.checkTrip(trip({ vehicle: { batteryKWh: 40, plugs: ['CHAdeMO'] } }));
  assert.equal(result.status, 'unreachable');
  assert.equal(result.arrivePct, undefined);
  assert.equal(result.arriveAt, undefined);
  assert.equal(result.runsOutAtKm, 100);
  assert.equal(result.reserveAtKm, 80);
  assert.ok(Math.abs(kmOf(result.runsOutAt) - 100) < 1.5);
});

test('route and search failures are reported without the key', async () => {
  const noRoute = service(fakeTomTom({ routeFails: 'NO_ROUTE_FOUND' }));
  await assert.rejects(noRoute.svc.checkTrip(trip()), (error) => error.statusCode === 422 && error.code === 'ev_trip_no_route');

  const failing = service(fakeTomTom({ routeFails: 'BAD_INPUT' }));
  await assert.rejects(failing.svc.checkTrip(trip()), (error) => error.statusCode === 502 && !error.message.includes(KEY));

  const noSearch = service(fakeTomTom({ searchStatus: () => 403 }));
  await assert.rejects(noSearch.svc.checkTrip(trip()), (error) => error.code === 'ev_trip_search_failed');
  for (const message of [...failing.warnings, ...noSearch.warnings]) assert.ok(!message.includes(KEY));

  const unset = createEvTripService({ http: fakeTomTom().http, config: { tomtomKey: '' }, models: { get: async () => null } });
  await assert.rejects(unset.checkTrip(trip()), (error) => error.statusCode === 503);
});

test('a picked car model brings its battery, plugs and charging curve from Open EV Data', async () => {
  const fake = fakeTomTom();
  const curve = [{ pct: 0, kw: 50 }, { pct: 80, kw: 50 }, { pct: 100, kw: 10 }];
  const { svc } = service(fake, { models: { get: async (id) => (id === 'm1' ? { name: 'Some EV', kind: 'car', batteryKWh: 40, plugs: ['CCS2'], maxDcKW: 50, maxAcKW: 7.2, curve } : null) } });
  const result = await svc.checkTrip(trip({ vehicle: { modelId: 'm1' } }));
  assert.equal(result.vehicle.name, 'Some EV');
  assert.equal(result.vehicle.curveUsed, true);
  assert.equal(result.sources.specs, 'Open EV Data');
  assert.equal(fake.calls.find((call) => call.url.includes('/searchAlongRoute/')).params.connectorSet, 'IEC62196Type2CCS');
});

// ---- Car specs ----

const openEvEntry = (patch = {}) => ({
  id: 'id-1', brand: 'Hyundai', model: 'Kona Electric 39 kWh', vehicle_type: 'car', variant: 'suv', release_year: 2021,
  usable_battery_size: 39.2, energy_consumption: { average_consumption: 15.4 },
  ac_charger: { ports: ['type2'], max_power: 7.2 }, dc_charger: { ports: ['ccs'], max_power: 44, charging_curve: [{ percentage: 0, power: 44 }, { percentage: 80, power: 30 }], is_default_charging_curve: false },
  ...patch,
});

test('Open EV Data entries become the specs the trip check needs', () => {
  assert.deepEqual(modelFromOpenEvData(openEvEntry()), {
    id: 'id-1', name: 'Hyundai Kona Electric 39 kWh', detail: 'suv · 2021', kind: 'car', batteryKWh: 39.2,
    plugs: ['CCS2', 'Type 2'], maxDcKW: 44, maxAcKW: 7.2, curve: [{ pct: 0, kw: 44 }, { pct: 80, kw: 30 }], consumptionKWhPer100Km: 15.4,
  });
  // A curve Open EV Data filled in from a generic shape is not the car's own.
  assert.equal(modelFromOpenEvData(openEvEntry({ dc_charger: { ports: ['ccs'], max_power: 44, charging_curve: [{ percentage: 0, power: 44 }, { percentage: 80, power: 30 }], is_default_charging_curve: true } })).curve, undefined);
  assert.equal(modelFromOpenEvData(openEvEntry({ usable_battery_size: null })), null);
});

test('car search matches every typed word, keeps the list a day and falls back to it if the source fails', async () => {
  let clock = 0;
  let status = 200;
  let fetches = 0;
  const http = { get: async () => { fetches += 1; return { status, data: { data: [openEvEntry(), openEvEntry({ id: 'id-2', brand: 'MG', model: 'ZS EV' }), openEvEntry({ id: 'id-3', brand: 'Hyundai', model: 'IONIQ 5' })] } }; } };
  const models = createEvModelService({ http, now: () => clock, ttlMs: 1000, warn: () => {} });
  const found = await models.search('hyundai kona');
  assert.deepEqual(found.models.map((model) => model.id), ['id-1']);
  assert.equal(found.attribution.label, 'Open EV Data');
  assert.deepEqual((await models.search('zs')).models.map((model) => model.id), ['id-2']);
  assert.equal(fetches, 1);
  assert.equal((await models.get('id-3')).name, 'Hyundai IONIQ 5');
  clock = 5000;
  status = 503;
  assert.equal((await models.search('ioniq')).models.length, 1);
  assert.equal(fetches, 2);
  await assert.rejects(models.search('  '), (error) => error.statusCode === 400);

  const down = createEvModelService({ http: { get: async () => ({ status: 500, data: null }) }, warn: () => {} });
  await assert.rejects(down.search('kona'), (error) => error.statusCode === 502 && error.code === 'ev_models_unavailable');
});

test('the public routes check the request before any lookup', async () => {
  const express = (await import('express')).default;
  const { default: publicRouter } = await import('../routes/public.js');
  const app = express();
  app.use(express.json());
  app.use('/api/public', publicRouter);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((done) => server.once('listening', done));
  const base = `http://127.0.0.1:${server.address().port}/api/public`;
  try {
    const trip = await fetch(`${base}/ev-trip`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ to: START }) });
    assert.equal(trip.status, 400);
    assert.equal(trip.headers.get('cache-control'), null);
    assert.equal((await trip.json()).code, 'ev_trip_from_invalid');
    const models = await fetch(`${base}/ev-models?q=%20`);
    assert.equal(models.status, 400);
    assert.equal((await models.json()).code, 'ev_models_query_required');
  } finally {
    server.close();
  }
});

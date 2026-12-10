import assert from 'node:assert/strict';
import test from 'node:test';

import {
  EvChargingError,
  createEvChargingService,
  getEvChargingConfig,
  openStatusFromHours,
} from '../services/evChargingService.js';

const SECRET = 'test-tomtom-key-do-not-log';
const USER = { lat: 11.01684, lng: 76.95583 };
const IST = (hhmm) => Date.parse(`2026-09-26T${hhmm}:00+05:30`);

const charger = (overrides = {}) => ({
  type: 'POI',
  id: 'IN/POI/p0/1',
  dist: 1800,
  poi: { name: 'Tata Power Charging Station' },
  address: { freeformAddress: 'Race Course Road, Coimbatore, Tamil Nadu' },
  position: { lat: 11.0301, lon: 76.9712 },
  ...overrides,
});

function createHarness({ reply, config = {}, clock = { now: IST('10:00') } } = {}) {
  const calls = [];
  const warnings = [];
  const http = {
    get: async (url, options) => {
      calls.push({ url, options });
      return reply ? reply(options) : { status: 200, data: { results: [charger()] } };
    },
  };
  const service = createEvChargingService({
    config: { ...getEvChargingConfig({ TOMTOM_API_KEY: SECRET }), ...config },
    http,
    now: () => clock.now,
    warn: (...entry) => warnings.push(entry),
  });
  return { service, calls, warnings, clock };
}

test('config defaults to a 5 km TomTom search and keeps the radius between 500 m and 10 km', () => {
  const config = getEvChargingConfig({ TOMTOM_API_KEY: SECRET });
  assert.equal(config.provider, 'tomtom');
  assert.equal(config.tomtomKey, SECRET);
  assert.equal(config.defaultRadiusMeters, 5_000);
  assert.equal(getEvChargingConfig({ EV_SEARCH_RADIUS_METERS: '50' }).defaultRadiusMeters, 500);
  assert.equal(getEvChargingConfig({ EV_SEARCH_RADIUS_METERS: '99999' }).defaultRadiusMeters, 10_000);
  assert.equal(getEvChargingConfig({}).tomtomKey, '');
});

test('searches TomTom server-side for chargers around the customer, with the key kept out of the answer', async () => {
  const { service, calls } = createHarness();
  const result = await service.findStations({ ...USER, radiusMeters: 50_000 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.params.key, SECRET);
  assert.equal(calls[0].options.params.radius, 10_000, 'the radius is kept within 10 km');
  assert.equal(result.source, 'tomtom');
  assert.equal(result.radiusMeters, 10_000);
  assert.equal(result.stations[0].name, 'Tata Power Charging Station');
  assert.equal(result.stations[0].brand, 'tatapower');
  assert.ok(!JSON.stringify(result).includes(SECRET));
});

test('stations are sorted nearest first, measured from the customer', async () => {
  const { service } = createHarness({
    reply: () => ({ status: 200, data: { results: [
      charger({ id: 'far', position: { lat: 11.06, lon: 76.99 } }),
      charger({ id: 'near', position: { lat: 11.018, lon: 76.957 } }),
    ] } }),
  });
  const { stations, total, located } = await service.findStations(USER);
  assert.deepEqual(stations.map((station) => station.id), ['tomtom:near', 'tomtom:far']);
  assert.ok(stations[0].distance < 300, `got ${stations[0].distance}`);
  assert.equal(total, 2);
  assert.equal(located, 2);
});

test('the same area is cached and simultaneous searches share one TomTom call', async () => {
  const { service, calls, clock } = createHarness();
  await Promise.all([service.findStations(USER), service.findStations({ lat: 11.0169, lng: 76.9559 })]);
  assert.equal(calls.length, 1);

  await service.findStations(USER);
  assert.equal(calls.length, 1, 'cache hit');

  await service.findStations({ lat: 11.05, lng: 76.99 });
  assert.equal(calls.length, 2, 'a different area searches again');

  clock.now += 15 * 60_000 + 1;
  await service.findStations(USER);
  assert.equal(calls.length, 3, 'expired cache searches again');
});

test('no results is an empty list, and failures are errors without the key', async () => {
  const empty = createHarness({ reply: () => ({ status: 200, data: { results: [] } }) });
  assert.deepEqual((await empty.service.findStations(USER)).stations, []);

  const failing = createHarness({ reply: () => ({ status: 500, data: {} }) });
  await assert.rejects(failing.service.findStations(USER), (error) => {
    assert.ok(error instanceof EvChargingError);
    assert.equal(error.statusCode, 502);
    assert.equal(error.code, 'ev_search_failed');
    assert.ok(!error.message.includes(SECRET));
    return true;
  });
  assert.ok(!JSON.stringify(failing.warnings).includes(SECRET));

  const offline = createHarness({ reply: () => { throw Object.assign(new Error(`GET https://x?key=${SECRET}`), { code: 'ECONNABORTED' }); } });
  await assert.rejects(offline.service.findStations(USER), (error) => !String(error.message).includes(SECRET));
});

test('refuses to search without a key or a valid location', async () => {
  const unconfigured = createEvChargingService({ config: getEvChargingConfig({}), http: { get: async () => { throw new Error('must not call'); } } });
  await assert.rejects(unconfigured.findStations(USER), { statusCode: 503, code: 'ev_search_unavailable' });

  const { service } = createHarness();
  await assert.rejects(service.findStations({ lat: 'x', lng: 76 }), { statusCode: 400 });
  await assert.rejects(service.findStations({ lat: 0, lng: 0 }), { statusCode: 400 });
});

test('open or closed is only reported for unambiguous hours', () => {
  assert.equal(openStatusFromHours('Open 24 Hours', IST('03:00')), true);
  assert.equal(openStatusFromHours('24x7', IST('03:00')), true);
  assert.equal(openStatusFromHours('09:00-18:00', IST('10:00')), true);
  assert.equal(openStatusFromHours('09:00 - 18:00', IST('20:00')), false);
  assert.equal(openStatusFromHours('Mon-Sun 22:00-06:00', IST('23:30')), true);
  assert.equal(openStatusFromHours('Mon-Fri 09:00-18:00', IST('10:00')), undefined);
  assert.equal(openStatusFromHours('09:00-13:00, 14:00-18:00', IST('10:00')), undefined);
  assert.equal(openStatusFromHours('', IST('10:00')), undefined);
});

test('a station with no hours from TomTom has no open status', async () => {
  const { service } = createHarness();
  const [station] = (await service.findStations(USER)).stations;
  assert.equal(station.openingHours, undefined);
  assert.equal(station.isOpen, undefined);
  assert.deepEqual(station.availability, { status: 'unknown' });
});

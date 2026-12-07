import assert from 'node:assert/strict';
import test from 'node:test';

import { createEvChargingService, createFuelStationService, getEvChargingConfig, getFuelStationConfig } from '../services/evChargingService.js';
import { chargingFromTomTom, englishOnly, openFromRanges, openingFromTomTom, plugFromTomTom } from '../services/tomtomPlaces.js';

const KEY = 'tomtom-secret-do-not-log';
const USER = { lat: 11.01684, lng: 76.95583 };
const IST = (when) => Date.parse(`${when}+05:30`);

const day = (date, from, to) => ({
  startTime: { date, hour: from[0], minute: from[1] },
  endTime: { date, hour: to[0], minute: to[1] },
});

const charger = {
  type: 'POI', id: 'IN/POI/p0/1234', dist: 1520.4,
  poi: {
    name: 'Tata Power EZ Charge, Brookefields', phone: '+91 1800 209 5161',
    brands: [{ name: 'Tata Power' }],
    openingHours: { mode: 'nextSevenDays', timeRanges: [day('2026-12-04', [8, 0], [22, 0]), day('2026-12-05', [8, 0], [22, 0])] },
  },
  address: { freeformAddress: 'Krishnaswamy Road, Coimbatore 641001' },
  position: { lat: 11.0101, lon: 76.9601 },
  chargingPark: { connectors: [
    { connectorType: 'IEC62196Type2CCS', ratedPowerKW: 60, currentType: 'DC' },
    { connectorType: 'IEC62196Type2Outlet', ratedPowerKW: 22, currentType: 'AC3' },
  ] },
};

const pump = {
  type: 'POI', id: 'IN/POI/p0/99', dist: 640,
  poi: { name: 'Indian Oil - Sri Murugan Fuels', brands: [{ name: 'Indian Oil' }] },
  address: { freeformAddress: 'Avinashi Road, Coimbatore' },
  position: { lat: 11.0201, lon: 76.9601 },
};

function harness(reply, { kind = 'ev', now = IST('2026-12-04T10:00:00') } = {}) {
  const calls = [];
  const warnings = [];
  const http = { get: async (url, options) => { calls.push({ url, options }); if (reply instanceof Error) throw reply; return reply; } };
  const env = { TOMTOM_API_KEY: KEY, MAPPLS_REST_API_KEY: 'mappls-key' };
  const config = kind === 'ev' ? getEvChargingConfig(env) : getFuelStationConfig(env);
  const create = kind === 'ev' ? createEvChargingService : createFuelStationService;
  return { calls, warnings, service: create({ config, http, now: () => now, warn: (line) => warnings.push(line) }) };
}

test('with a TomTom key the radar searches TomTom, and Mappls only when told to or without one', () => {
  assert.equal(getEvChargingConfig({ TOMTOM_API_KEY: KEY }).provider, 'tomtom');
  assert.equal(getFuelStationConfig({ TOMTOM_API_KEY: KEY }).provider, 'tomtom');
  assert.equal(getEvChargingConfig({ TOMTOM_API_KEY: KEY, RADAR_PLACES_PROVIDER: 'mappls' }).provider, 'mappls');
  assert.equal(getEvChargingConfig({ MAPPLS_REST_API_KEY: 'k' }).provider, 'mappls');
});

test('EV chargers come from TomTom with their plugs, power, hours and exact distance', async () => {
  const { calls, service } = harness({ status: 200, data: { results: [charger] } });
  const result = await service.findStations({ ...USER, radiusMeters: 5000 });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.tomtom.com/search/2/nearbySearch/.json');
  assert.equal(calls[0].options.params.categorySet, '7309');
  assert.equal(calls[0].options.params.countrySet, 'IN');
  assert.equal(calls[0].options.params.radius, 5000);
  assert.equal(result.source, 'tomtom');
  assert.equal(result.total, 1);
  assert.equal(result.located, 1);
  const [station] = result.stations;
  assert.equal(station.id, 'tomtom:IN/POI/p0/1234');
  assert.equal(station.name, 'Tata Power EZ Charge, Brookefields');
  assert.equal(station.brand, 'tatapower');
  assert.equal(station.latitude, 11.0101);
  assert.equal(station.longitude, 76.9601);
  assert.deepEqual(station.connectorTypes, ['CCS2', 'Type 2']);
  assert.deepEqual(station.chargingTypes, ['AC', 'DC']);
  assert.equal(station.chargingPower, 60);
  assert.deepEqual(station.connectors, [{ type: 'CCS2', current: 'DC', kw: 60, count: 1 }, { type: 'Type 2', current: 'AC', kw: 22, count: 1 }]);
  assert.deepEqual(station.openingHours, ['08:00-22:00']);
  assert.equal(station.isOpen, true);
  assert.equal(station.phone, '+91 1800 209 5161');
  assert.deepEqual(station.availability, { status: 'unknown' });
  assert.ok(station.distance > 700 && station.distance < 1000, `distance from the customer, got ${station.distance}`);
  assert.equal(station.openRanges, undefined);
  assert.ok(!JSON.stringify(result).includes(KEY));
});

test('fuel pumps come from TomTom with their brand, and a place with no position is left out', async () => {
  const lost = { ...pump, id: 'IN/POI/p0/100', position: {} };
  const { calls, service } = harness({ status: 200, data: { results: [pump, lost] } }, { kind: 'fuel' });
  const result = await service.findStations(USER);
  assert.equal(calls[0].options.params.categorySet, '7311');
  assert.equal(result.total, 1);
  const [station] = result.stations;
  assert.equal(station.brand, 'indianoil');
  assert.deepEqual(station.stationTypes, ['petrol']);
  assert.equal(station.availability, undefined);
  assert.equal(station.connectorTypes, undefined);
});

test('the same area is asked of TomTom once', async () => {
  const { calls, service } = harness({ status: 200, data: { results: [charger] } });
  await Promise.all([service.findStations(USER), service.findStations({ lat: USER.lat + 0.0001, lng: USER.lng })]);
  await service.findStations(USER);
  assert.equal(calls.length, 1);
});

test('when TomTom refuses or cannot be reached, the radar gets a plain error without the key', async () => {
  for (const reply of [{ status: 403, data: {} }, { status: 429, data: {} }, Object.assign(new Error(`timeout ?key=${KEY}`), { code: 'ECONNABORTED' })]) {
    const { service, warnings } = harness(reply);
    await assert.rejects(service.findStations(USER), (error) => {
      assert.equal(error.statusCode, 502);
      assert.equal(error.code, 'ev_search_failed');
      assert.ok(!error.message.includes(KEY));
      return true;
    });
    assert.ok(warnings.every((line) => !line.includes(KEY)));
  }
});

test('plug names read the way Indian drivers say them', () => {
  assert.equal(plugFromTomTom('IEC62196Type2CCS'), 'CCS2');
  assert.equal(plugFromTomTom('IEC62196Type2CableAttached'), 'Type 2');
  assert.equal(plugFromTomTom('Chademo'), 'CHAdeMO');
  assert.equal(plugFromTomTom('GBT20234Part3'), 'GB/T');
  assert.equal(plugFromTomTom('StandardHouseholdCountrySpecific'), 'Home socket');
  assert.equal(plugFromTomTom(''), undefined);
  assert.deepEqual(chargingFromTomTom(undefined), { chargingTypes: undefined, connectorTypes: undefined, chargingPower: undefined, connectors: undefined });
});

test('each kind of plug keeps its own power and count, fastest first', () => {
  const { connectors, chargingPower } = chargingFromTomTom({ connectors: [
    { connectorType: 'IEC62196Type2Outlet', ratedPowerKW: 7.4, currentType: 'AC1' },
    { connectorType: 'IEC62196Type2CCS', ratedPowerKW: 30, currentType: 'DC' },
    { connectorType: 'IEC62196Type2CCS', ratedPowerKW: 30, currentType: 'DC' },
    { connectorType: 'IEC62196Type2CCS', ratedPowerKW: 120, currentType: 'DC' },
    { connectorType: 'Chademo', currentType: 'DC' },
    { ratedPowerKW: 50, currentType: 'DC' },
  ] });
  assert.equal(chargingPower, 120);
  assert.deepEqual(connectors, [
    { type: 'CCS2', current: 'DC', kw: 120, count: 1 },
    { type: 'CCS2', current: 'DC', kw: 30, count: 2 },
    { type: 'Type 2', current: 'AC', kw: 7.4, count: 1 },
    { type: 'CHAdeMO', current: 'DC', count: 1 },
  ]);
});

test('opening hours: a daily window, round the clock, and unknown once the times run out', () => {
  const week = ['04', '05', '06', '07', '08', '09', '10'].map((dd) => `2026-12-${dd}`);
  const daily = openingFromTomTom({ timeRanges: week.map((date) => day(date, [6, 0], [21, 30])) });
  assert.deepEqual(daily.openingHours, ['06:00-21:30']);
  assert.equal(openFromRanges(daily.openRanges, IST('2026-12-04T07:00:00')), true);
  assert.equal(openFromRanges(daily.openRanges, IST('2026-12-04T22:00:00')), false);
  assert.equal(openFromRanges(daily.openRanges, IST('2026-12-20T10:00:00')), undefined);

  const always = openingFromTomTom({ timeRanges: [{ startTime: { date: '2026-12-04', hour: 0, minute: 0 }, endTime: { date: '2026-12-11', hour: 0, minute: 0 } }] });
  assert.deepEqual(always.openingHours, ['Open 24 hours']);
  assert.deepEqual(openingFromTomTom(undefined), {});
});

test('names and addresses are kept in English: a town TomTom writes in Hindi script is left out', () => {
  const hindiTown = '\u0915\u094b\u092f\u0902\u092c\u091f\u0942\u0930';
  assert.equal(englishOnly(`Cross Cut Road, Tatabad, ${hindiTown} 641002, Tamil Nadu`), 'Cross Cut Road, Tatabad, 641002, Tamil Nadu');
  assert.equal(englishOnly(`${hindiTown}, Tamil Nadu`), 'Tamil Nadu');
  assert.equal(englishOnly(hindiTown), undefined);
  assert.equal(englishOnly('Caf\u00e9 Coffee Day \u2013 R.S. Puram'), 'Caf\u00e9 Coffee Day \u2013 R.S. Puram');
  assert.equal(englishOnly('  '), undefined);
});

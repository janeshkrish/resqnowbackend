import assert from 'node:assert/strict';
import test from 'node:test';
import axios from 'axios';

import { hasEveryWord, normalizeTomTomResult, searchLocations } from '../services/locationProviderService.js';

const KEY = 'tomtom-search-key-do-not-log';

function withTomTom(reply, run) {
  return async () => {
    const original = axios.get;
    const before = process.env.TOMTOM_API_KEY;
    const calls = [];
    process.env.TOMTOM_API_KEY = KEY;
    axios.get = async (url, options) => { calls.push({ url, options }); return typeof reply === 'function' ? reply(url, options) : reply; };
    try { await run(calls); } finally {
      axios.get = original;
      if (before === undefined) delete process.env.TOMTOM_API_KEY; else process.env.TOMTOM_API_KEY = before;
    }
  };
}

const gandhipuram = {
  type: 'POI', id: 'IN/POI/p0/77', score: 9.1,
  poi: { name: 'Gandhipuram Bus Stand', categories: ['bus stop'] },
  address: { freeformAddress: 'Cross Cut Road, Gandhipuram, Coimbatore 641012, Tamil Nadu' },
  position: { lat: 11.0177, lon: 76.9674 },
};

test('place search asks TomTom from the server, near the customer, in India and in English', withTomTom({ status: 200, data: { results: [gandhipuram] } }, async (calls) => {
  const result = await searchLocations({ query: 'gandhipuram bus', provider: 'tomtom', lat: 11.01684, lng: 76.95583, limit: 5 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.tomtom.com/search/2/search/gandhipuram%20bus.json');
  const { params } = calls[0].options;
  assert.equal(params.key, KEY);
  assert.equal(params.typeahead, true);
  assert.equal(params.countrySet, 'IN');
  assert.equal(params.language, 'en-GB');
  assert.equal(params.limit, 5);
  assert.equal(params.lat, 11.017);
  assert.equal(params.lon, 76.956);
  assert.equal(result.provider, 'tomtom');
  assert.deepEqual(result.results[0], {
    id: 'IN/POI/p0/77',
    label: 'Gandhipuram Bus Stand, Cross Cut Road, Gandhipuram, Coimbatore 641012, Tamil Nadu',
    name: 'Gandhipuram Bus Stand',
    address: 'Cross Cut Road, Gandhipuram, Coimbatore 641012, Tamil Nadu',
    lat: 11.0177,
    lng: 76.9674,
    category: 'bus stop',
    provider: 'tomtom',
    importance: 9.1,
  });
  assert.ok(!JSON.stringify(result).includes(KEY));
}));

test('an address without a place name is named by its first part, and Hindi script is left out', () => {
  const hindi = 'कोयंबटूर';
  const street = normalizeTomTomResult({ type: 'Street', id: 's1', address: { freeformAddress: `Avinashi Road, ${hindi}, Tamil Nadu` }, position: { lat: 11.02, lon: 76.99 } });
  assert.equal(street.name, 'Avinashi Road');
  assert.equal(street.label, 'Avinashi Road, Tamil Nadu');
  assert.equal(street.category, 'Street');
  assert.equal(normalizeTomTomResult({ id: 'x', address: {}, position: { lat: 1, lon: 2 } }), null);
  assert.equal(normalizeTomTomResult({ id: 'x', poi: { name: 'Somewhere' }, position: {} }), null);
});

test('a TomTom refusal is a plain search error without the key', withTomTom({ status: 403, data: { error: 'bad key' } }, async () => {
  const warn = console.warn;
  const said = [];
  console.warn = (...line) => said.push(line.join(' '));
  try {
    await assert.rejects(searchLocations({ query: 'refused place', provider: 'tomtom' }), (error) => {
      assert.equal(error.statusCode, 502);
      assert.equal(error.code, 'search_failed');
      assert.ok(!error.message.includes(KEY));
      return true;
    });
  } finally { console.warn = warn; }
  assert.ok(said.every((line) => !line.includes(KEY)), said.join('\n'));
}));

test('without a TomTom key the search says it is not set up', async () => {
  const before = process.env.TOMTOM_API_KEY;
  delete process.env.TOMTOM_API_KEY;
  try {
    await assert.rejects(searchLocations({ query: 'no key place', provider: 'tomtom' }), { statusCode: 503, code: 'provider_not_configured' });
  } finally { if (before !== undefined) process.env.TOMTOM_API_KEY = before; }
});

const msTowing = {
  type: 'POI', id: 'IN/POI/p0/901', score: 6.2, dist: 4213.7,
  poi: { name: 'MS Towing', categories: ['repair facility'] },
  address: { freeformAddress: 'Trichy Road, Singanallur, Coimbatore 641005, Tamil Nadu' },
  position: { lat: 10.999, lon: 77.021 },
};
const farSchool = {
  type: 'POI', id: 'IN/POI/p0/555', score: 9.8, dist: 1180000,
  poi: { name: 'Middle School Tonga', categories: ['middle school'] },
  address: { freeformAddress: 'Lamta, Tonga, Bareli 464671, Madhya Pradesh' },
  position: { lat: 22.9, lon: 78.2 },
};

const farTowing = {
  type: 'POI', id: 'IN/POI/p0/777', score: 8.1, dist: 61000,
  poi: { name: 'MS Towing Services', categories: ['repair facility'] },
  address: { freeformAddress: 'SH-96, Chennimalai 638051, Tamil Nadu' },
  position: { lat: 11.16, lon: 77.6 },
};

test('a shop search made near a point lists the nearby shop first, then the rest of India, once each', withTomTom((url, options) => (
  { status: 200, data: { results: options.params.radius ? [msTowing] : [farSchool, farTowing, msTowing] } }
), async (calls) => {
  const result = await searchLocations({ query: 'ms towing', provider: 'tomtom', lat: 11.0168, lng: 76.9558, limit: 6, near: '50' });
  assert.equal(calls.length, 2);
  const nearbyAsk = calls.find((call) => call.options.params.radius);
  assert.equal(nearbyAsk.options.params.radius, 50000);
  assert.equal(nearbyAsk.options.params.lat, 11.017);
  assert.ok(calls.some((call) => call.options.params.radius === undefined));
  // The far school is a look-alike ("MS" read as "Middle School"), so it is left out.
  assert.deepEqual(result.results.map((place) => place.name), ['MS Towing', 'MS Towing Services']);
  assert.equal(result.results[0].distanceMeters, 4214);
  assert.equal(result.results[0].category, 'repair facility');
}));

test('without a point, or without near, a search asks TomTom once', withTomTom({ status: 200, data: { results: [msTowing] } }, async (calls) => {
  await searchLocations({ query: 'ms towing once', provider: 'tomtom', near: '50' });
  await searchLocations({ query: 'ms towing twice', provider: 'tomtom', lat: 11.0168, lng: 76.9558 });
  assert.equal(calls.length, 2);
  assert.ok(calls.every((call) => call.options.params.radius === undefined));
}));

test('near is capped at 200 km and ignored when it is not a positive number', withTomTom((url, options) => ({ status: 200, data: { results: [] } }), async (calls) => {
  await searchLocations({ query: 'capped shop', provider: 'tomtom', lat: 11, lng: 77, near: '9999' });
  assert.equal(calls.find((call) => call.options.params.radius).options.params.radius, 200000);
  calls.length = 0;
  await searchLocations({ query: 'bad near shop', provider: 'tomtom', lat: 11, lng: 77, near: 'abc' });
  assert.equal(calls.length, 1);
}));

test('a shop search leaves out look-alikes that do not have every typed word', withTomTom({ status: 200, data: { results: [
  { type: 'POI', id: 'l1', dist: 1300, poi: { name: 'TNG Lodge', categories: ['cabins lodges'] }, address: { freeformAddress: 'Lajapathrai Street, Ram Nagar, Coimbatore 641009, Tamil Nadu' }, position: { lat: 11.0, lon: 76.96 } },
  { type: 'POI', id: 'l2', dist: 3600, poi: { name: 'Tangy Cuisines', categories: ['restaurant'] }, address: { freeformAddress: 'Crimson Road, Coimbatore 641035, Tamil Nadu' }, position: { lat: 11.05, lon: 76.99 } },
  { type: 'POI', id: 'l3', dist: 52000, poi: { name: 'Car Towing And Recovery Service', categories: ['automotive dealer'] }, address: { freeformAddress: 'SH-96, Kongunagar, Chennimalai 638051, Tamil Nadu' }, position: { lat: 11.16, lon: 77.6 } },
] } }, async () => {
  const result = await searchLocations({ query: 'towing', provider: 'tomtom', lat: 11.0168, lng: 76.9558, near: 50 });
  assert.deepEqual(result.results.map((place) => place.name), ['Car Towing And Recovery Service']);
}));

test('a plain search (without near) keeps TomTom\'s answers as they are', withTomTom({ status: 200, data: { results: [farSchool] } }, async () => {
  const result = await searchLocations({ query: 'ms towing plain', provider: 'tomtom', lat: 11.0168, lng: 76.9558 });
  assert.deepEqual(result.results.map((place) => place.name), ['Middle School Tonga']);
}));

test('every typed word must start a word of the name or address', () => {
  const shop = { name: 'MS Towing', address: 'Trichy Road, Singanallur, Coimbatore 641005' };
  assert.equal(hasEveryWord(shop, 'ms tow'), true);
  assert.equal(hasEveryWord(shop, 'MS Towing, Singanallur'), true);
  assert.equal(hasEveryWord(shop, 'towing 641005'), true);
  assert.equal(hasEveryWord(shop, 'ms towing chennai'), false);
  assert.equal(hasEveryWord({ name: 'Middle School Tonga', address: 'Bareli' }, 'ms towing'), false);
  assert.equal(hasEveryWord({ name: 'PV Towing & Tyres', address: 'Avinashi Road' }, 'pv towing & tyres'), true);
});

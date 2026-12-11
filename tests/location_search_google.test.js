import assert from 'node:assert/strict';
import test from 'node:test';
import axios from 'axios';

import { normalizeGooglePlace, searchLocations } from '../services/locationProviderService.js';

// Shop search for Add technician and the technician sign-up: Google Places Text Search, one billed
// request per search, with the key kept on the server.

const KEY = 'google-places-key-do-not-log';

function withGoogle(reply, run) {
  return async () => {
    const original = axios.post;
    const before = process.env.GOOGLE_PLACES_API_KEY;
    const calls = [];
    process.env.GOOGLE_PLACES_API_KEY = KEY;
    axios.post = async (url, body, options) => { calls.push({ url, body, options }); return typeof reply === 'function' ? reply(url, body, options) : reply; };
    try { await run(calls); } finally {
      axios.post = original;
      if (before === undefined) delete process.env.GOOGLE_PLACES_API_KEY; else process.env.GOOGLE_PLACES_API_KEY = before;
    }
  };
}

const msTowing = {
  id: 'ChIJ-ms-towing', displayName: { text: 'MS Towing Service', languageCode: 'en' },
  formattedAddress: '12, Trichy Rd, Singanallur, Coimbatore, Tamil Nadu 641005, India',
  location: { latitude: 10.9989, longitude: 77.027 }, primaryTypeDisplayName: { text: 'Towing service' },
};

test('a shop is searched on Google from the server, near the pin, in one request with only the fields we show', withGoogle({ status: 200, data: { places: [msTowing] } }, async (calls) => {
  const result = await searchLocations({ query: 'ms towing', provider: 'google', lat: 11.0168, lng: 76.9558, limit: 6, near: 50 });
  assert.equal(calls.length, 1);
  const [{ url, body, options }] = calls;
  assert.equal(url, 'https://places.googleapis.com/v1/places:searchText');
  assert.deepEqual(body, {
    textQuery: 'ms towing', regionCode: 'IN', languageCode: 'en', pageSize: 6,
    locationBias: { circle: { center: { latitude: 11.017, longitude: 76.956 }, radius: 50000 } },
  });
  assert.equal(options.headers['X-Goog-Api-Key'], KEY);
  assert.equal(options.headers['X-Goog-FieldMask'], 'places.id,places.displayName,places.formattedAddress,places.location,places.primaryTypeDisplayName');
  assert.equal(result.provider, 'google');
  assert.deepEqual(result.results[0], {
    id: 'ChIJ-ms-towing',
    label: 'MS Towing Service, 12, Trichy Rd, Singanallur, Coimbatore, Tamil Nadu 641005',
    name: 'MS Towing Service',
    address: '12, Trichy Rd, Singanallur, Coimbatore, Tamil Nadu 641005',
    lat: 10.9989,
    lng: 77.027,
    category: 'Towing service',
    provider: 'google',
    importance: null,
    distanceMeters: 8007,
  });
  assert.ok(!JSON.stringify(result).includes(KEY));
}));

test('the same search again is answered from the server cache, so it is not charged twice', withGoogle({ status: 200, data: { places: [msTowing] } }, async (calls) => {
  await searchLocations({ query: 'Lakshmi Tyres Cache', provider: 'google', lat: 11.0168, lng: 76.9558, near: 50 });
  await searchLocations({ query: 'lakshmi tyres cache', provider: 'google', lat: 11.0168, lng: 76.9558, near: 50 });
  assert.equal(calls.length, 1);
}));

test('without a point the search is all of India, without a bias circle', withGoogle({ status: 200, data: { places: [msTowing] } }, async (calls) => {
  const result = await searchLocations({ query: 'ms towing anywhere', provider: 'google' });
  assert.equal(calls[0].body.locationBias, undefined);
  assert.equal(result.results[0].distanceMeters, undefined);
}));

test('no answers is an empty list', withGoogle({ status: 200, data: {} }, async () => {
  const result = await searchLocations({ query: 'nothing like this', provider: 'google', lat: 11, lng: 77 });
  assert.deepEqual(result.results, []);
}));

test('without a key the search says it is not set up, and asks nobody', async () => {
  const before = process.env.GOOGLE_PLACES_API_KEY;
  const original = axios.post;
  let asked = 0;
  delete process.env.GOOGLE_PLACES_API_KEY;
  axios.post = async () => { asked += 1; return { status: 200, data: {} }; };
  try {
    await assert.rejects(searchLocations({ query: 'no key shop', provider: 'google' }), (error) => {
      assert.equal(error.statusCode, 503);
      assert.equal(error.code, 'provider_not_configured');
      return true;
    });
    assert.equal(asked, 0);
  } finally {
    axios.post = original;
    if (before !== undefined) process.env.GOOGLE_PLACES_API_KEY = before;
  }
});

test('a Google refusal is a plain search error without the key', withGoogle({ status: 403, data: { error: { message: 'API key not valid' } } }, async () => {
  const warn = console.warn;
  const said = [];
  console.warn = (...line) => said.push(line.join(' '));
  try {
    await assert.rejects(searchLocations({ query: 'refused shop', provider: 'google' }), (error) => {
      assert.equal(error.statusCode, 502);
      assert.equal(error.code, 'search_failed');
      assert.ok(!error.message.includes(KEY));
      return true;
    });
  } finally { console.warn = warn; }
  assert.ok(said.every((line) => !line.includes(KEY)), said.join('\n'));
}));

test('a place without a position or a name is left out; a place without a name is named by its address', () => {
  assert.equal(normalizeGooglePlace({ id: 'x', displayName: { text: 'Somewhere' } }), null);
  assert.equal(normalizeGooglePlace({ id: 'x', location: { latitude: 11, longitude: 77 } }), null);
  const street = normalizeGooglePlace({ id: 's', formattedAddress: 'Avinashi Rd, Coimbatore, Tamil Nadu, India', location: { latitude: 11.02, longitude: 76.99 } });
  assert.equal(street.name, 'Avinashi Rd');
  assert.equal(street.address, 'Avinashi Rd, Coimbatore, Tamil Nadu');
  assert.equal(street.category, null);
});

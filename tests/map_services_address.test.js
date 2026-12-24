import assert from 'node:assert/strict';
import test from 'node:test';
import axios from 'axios';

import { reverseGeocode, searchLocations } from '../services/locationProviderService.js';

// Address search and "where am I": TomTom and the public OpenStreetMap servers stand in for one another.

const KEY = 'tomtom-address-key-do-not-log';
const tomtomPlace = { status: 200, data: { addresses: [{ address: { streetName: 'Avinashi Road', municipality: 'Coimbatore', countrySubdivisionName: 'Tamil Nadu', postalCode: '641018', country: 'India', countryCode: 'IN' } }] } };
const tomtomFound = { status: 200, data: { results: [{ id: 't1', address: { freeformAddress: 'Avinashi Road, Coimbatore' }, position: { lat: 11.02, lon: 76.99 } }] } };
const openFound = { status: 200, data: [{ place_id: 5, lat: '11.02', lon: '76.99', display_name: 'Avinashi Road, Coimbatore, India' }] };

async function withServers({ tomtom, open, key = KEY }, run) {
  const original = axios.get, warn = console.warn, before = process.env.TOMTOM_API_KEY;
  const asked = [], said = [];
  if (key) process.env.TOMTOM_API_KEY = key; else delete process.env.TOMTOM_API_KEY;
  console.warn = (...line) => said.push(line.join(' '));
  axios.get = async (url) => {
    const who = url.includes('api.tomtom.com') ? 'tomtom' : 'open';
    asked.push(who);
    const answer = who === 'tomtom' ? tomtom : open;
    if (answer instanceof Error) throw answer;
    return answer;
  };
  try { return await run(asked, said); } finally {
    axios.get = original; console.warn = warn;
    if (before === undefined) delete process.env.TOMTOM_API_KEY; else process.env.TOMTOM_API_KEY = before;
  }
}

test('an address search goes to TomTom instead of the public server, and to the public server when TomTom fails', async () => {
  await withServers({ tomtom: tomtomFound, open: openFound }, async (asked) => {
    const found = await searchLocations({ query: 'avinashi road one' });
    assert.deepEqual([found.provider, found.results[0].provider], ['tomtom', 'tomtom']);
    assert.deepEqual(asked, ['tomtom']);
    await searchLocations({ query: 'Avinashi Road One' });
    assert.equal(asked.length, 1); // saved
  });
  await withServers({ tomtom: { status: 403, data: { error: KEY } }, open: openFound }, async (asked, said) => {
    const found = await searchLocations({ query: 'avinashi road two' });
    assert.equal(found.provider, 'nominatim');
    assert.deepEqual(asked, ['tomtom', 'open']);
    assert.ok(!said.join('\n').includes(KEY));
  });
});

test('a place TomTom\'s address search does not know is looked for on the public server', async () => {
  await withServers({ tomtom: { status: 200, data: { results: [] } }, open: openFound }, async () => {
    assert.equal((await searchLocations({ query: 'avinashi road three' })).provider, 'nominatim');
  });
});

test('without a TomTom key everything works as before', async () => {
  await withServers({ key: '', open: openFound }, async (asked) => {
    assert.equal((await searchLocations({ query: 'avinashi road four' })).provider, 'nominatim');
    assert.deepEqual(asked, ['open']);
  });
});

test('when the public server refuses, "where am I" is answered by TomTom in the same shape', async () => {
  await withServers({ tomtom: tomtomPlace, open: { status: 429 } }, async (asked, said) => {
    const place = await reverseGeocode({ lat: 11.0211, lng: 76.9911 });
    assert.equal(place.provider, 'tomtom');
    assert.equal(place.display_name, 'Avinashi Road, Coimbatore, Tamil Nadu, 641018, India');
    assert.deepEqual([place.address.road, place.address.city, place.address.postcode], ['Avinashi Road', 'Coimbatore', '641018']);
    assert.deepEqual([place.lat, place.lon, place.normalized.lat], [11.0211, 76.9911, 11.0211]);
    assert.ok(!said.join('\n').includes(KEY));

    // The public server is now left alone.
    asked.length = 0;
    assert.equal((await reverseGeocode({ lat: 11.0311, lng: 76.9811 })).provider, 'tomtom');
    assert.ok(!asked.includes('open'));
  });
});

test('when nobody answers, the error is the one the app knows and has no key in it', async () => {
  const broken = Object.assign(new Error(`connect failed ?key=${KEY}`), { code: 'ECONNRESET' });
  await withServers({ tomtom: broken, open: broken }, async (asked, said) => {
    await assert.rejects(reverseGeocode({ lat: 11.0411, lng: 76.9711 }), { code: 'reverse_failed', statusCode: 502 });
    assert.ok(!said.join('\n').includes(KEY));
  });
});

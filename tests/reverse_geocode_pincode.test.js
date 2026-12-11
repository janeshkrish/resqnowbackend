import assert from 'node:assert/strict';
import test from 'node:test';
import axios from 'axios';

import { isWardName, reverseGeocode, withTomTomAddress } from '../services/locationProviderService.js';

// The pincode in the customer's header comes from the reverse geocode. OpenStreetMap's Indian
// pincodes are often wrong, so the server takes TomTom's pincode instead (postcode=osm turns it off).

const KEY = 'tomtom-key-do-not-log';

const nominatimSaravanampatti = {
  place_id: 11, display_name: 'Sathy Road, Sarvanampatti, Coimbatore, Tamil Nadu, 641001, India',
  address: { road: 'Sathy Road', suburb: 'Sarvanampatti', city: 'Coimbatore', state: 'Tamil Nadu', postcode: '641001', country_code: 'in' },
};

function withProviders({ tomtom, nominatim = nominatimSaravanampatti }, run) {
  return async () => {
    const original = axios.get;
    const before = process.env.TOMTOM_API_KEY;
    const calls = [];
    const warn = console.warn;
    const said = [];
    process.env.TOMTOM_API_KEY = KEY;
    console.warn = (...line) => said.push(line.join(' '));
    axios.get = async (url, options) => {
      calls.push({ url, options });
      if (url.includes('reverseGeocode')) {
        if (tomtom instanceof Error) throw tomtom;
        return typeof tomtom === 'function' ? tomtom(url, options) : tomtom;
      }
      return { status: 200, data: nominatim };
    };
    try { await run(calls, said); } finally {
      axios.get = original;
      console.warn = warn;
      if (before === undefined) delete process.env.TOMTOM_API_KEY; else process.env.TOMTOM_API_KEY = before;
    }
  };
}

const tomtomSays = (postalCode, extra = {}) => ({ status: 200, data: { addresses: [{ address: { postalCode, countryCode: 'IN', municipality: 'Coimbatore', ...extra } }] } });

test('TomTom\'s pincode replaces OpenStreetMap\'s in the address and the address line, without being asked', withProviders({ tomtom: tomtomSays('641035') }, async (calls) => {
  const result = await reverseGeocode({ lat: 11.07801, lng: 77.00051 });
  assert.equal(result.address.postcode, '641035');
  assert.equal(result.address.suburb, 'Sarvanampatti');
  assert.equal(result.display_name, 'Sathy Road, Sarvanampatti, Coimbatore, Tamil Nadu, 641035, India');
  assert.equal(result.postcodeSource, 'tomtom');
  assert.equal(result.nominatimPostcode, '641001');
  assert.match(result.normalized.address, /641035/);
  const tomtom = calls.find((call) => call.url.includes('reverseGeocode'));
  assert.equal(tomtom.url, 'https://api.tomtom.com/search/2/reverseGeocode/11.07801,77.00051.json');
  assert.deepEqual(tomtom.options.params, { key: KEY, language: 'en-GB', view: 'IN', radius: 200 });
}));

test('with postcode=osm, TomTom is not asked and OpenStreetMap\'s pincode stays', withProviders({ tomtom: tomtomSays('641035') }, async (calls) => {
  const result = await reverseGeocode({ lat: 11.07802, lng: 77.00052, postcode: 'OSM' });
  assert.equal(result.address.postcode, '641001');
  assert.equal(result.postcodeSource, 'nominatim');
  assert.equal(calls.filter((call) => call.url.includes('reverseGeocode')).length, 0);
}));

test('when TomTom has no pincode, refuses or cannot be reached, OpenStreetMap\'s stays, and the key is never logged', async () => {
  const cases = [
    [tomtomSays(undefined), 11.1001],
    [tomtomSays('6410'), 11.1002],
    [tomtomSays('560034', { countryCode: 'LK' }), 11.1003],
    [{ status: 429, data: { error: `limit for ${KEY}` } }, 11.1004],
    [Object.assign(new Error(`connect failed https://api.tomtom.com/?key=${KEY}`), { code: 'ECONNRESET' }), 11.1005],
  ];
  for (const [tomtom, lat] of cases) {
    await withProviders({ tomtom }, async (_calls, said) => {
      const result = await reverseGeocode({ lat, lng: 77.0, postcode: 'tomtom' });
      assert.equal(result.address.postcode, '641001', JSON.stringify(tomtom).slice(0, 60));
      assert.equal(result.postcodeSource, 'nominatim');
      assert.ok(said.every((line) => !line.includes(KEY)), said.join('\n'));
    })();
  }
});

test('TomTom\'s pincode is kept for a day per ~100 m square, so nearby lookups do not ask again', withProviders({ tomtom: tomtomSays('641004') }, async (calls) => {
  await reverseGeocode({ lat: 11.02471, lng: 77.00281, postcode: 'tomtom' });
  await reverseGeocode({ lat: 11.02474, lng: 77.00284, postcode: 'tomtom' });
  assert.equal(calls.filter((call) => call.url.includes('reverseGeocode')).length, 1);
}));

test('without a TomTom key the pincode is OpenStreetMap\'s and TomTom is not asked', async () => {
  const before = process.env.TOMTOM_API_KEY;
  const original = axios.get;
  const asked = [];
  delete process.env.TOMTOM_API_KEY;
  axios.get = async (url) => { asked.push(url); return { status: 200, data: nominatimSaravanampatti }; };
  try {
    const result = await reverseGeocode({ lat: 11.2001, lng: 77.0, postcode: 'tomtom' });
    assert.equal(result.address.postcode, '641001');
    assert.ok(asked.every((url) => !url.includes('tomtom')));
  } finally {
    axios.get = original;
    if (before !== undefined) process.env.TOMTOM_API_KEY = before;
  }
});

test('a pincode is added when OpenStreetMap had none', () => {
  const result = withTomTomAddress({ display_name: 'Avinashi Road, Coimbatore', address: { road: 'Avinashi Road' } }, { pincode: '641018', area: null, town: null });
  assert.equal(result.address.postcode, '641018');
  assert.equal(result.display_name, 'Avinashi Road, Coimbatore');
  assert.equal(result.postcodeSource, 'tomtom');
  assert.equal(result.nominatimPostcode, undefined);
});

// RS Puram, as OpenStreetMap files it: a ward, a zone, and the nearby village Perur as its town.
const nominatimRsPuram = {
  place_id: 24, display_name: 'Ward 24, West Zone, Perur, Coimbatore South, Coimbatore, Tamil Nadu, 641002, India',
  address: { suburb: 'Ward 24', city_district: 'West Zone', town: 'Perur', county: 'Coimbatore South', state_district: 'Coimbatore', state: 'Tamil Nadu', postcode: '641002', country_code: 'in' },
};

test('a ward or zone in place of the area is replaced by TomTom\'s area name, and the town by TomTom\'s', withProviders({ tomtom: tomtomSays('641002', { municipalitySubdivision: 'R.S. Puram', municipality: 'Coimbatore' }), nominatim: nominatimRsPuram }, async () => {
  const result = await reverseGeocode({ lat: 11.0069, lng: 76.9498 });
  assert.equal(result.address.suburb, 'R.S. Puram');
  assert.equal(result.address.city_district, undefined);
  assert.equal(result.address.city, 'Coimbatore');
  assert.equal(result.address.town, 'Perur');
  assert.equal(result.address.postcode, '641002');
  assert.equal(result.display_name, 'R.S. Puram, Perur, Coimbatore South, Coimbatore, Tamil Nadu, 641002, India');
  assert.equal(result.areaSource, 'tomtom');
  assert.equal(result.nominatimArea, 'Ward 24, West Zone');
}));

test('a real area name from OpenStreetMap stays, and only the ward and zone labels go', () => {
  const result = withTomTomAddress({
    display_name: 'Sarvanampatti, Ward 28, North Zone, Coimbatore, Tamil Nadu, 641035, India',
    address: { suburb: 'Sarvanampatti', neighbourhood: 'Ward 28', city_district: 'North Zone', city: 'Coimbatore', postcode: '641035' },
  }, { pincode: '641035', area: 'Saravanampatti', town: 'Coimbatore' });
  assert.equal(result.address.suburb, 'Sarvanampatti');
  assert.equal(result.address.neighbourhood, undefined);
  assert.equal(result.areaSource, undefined);
  assert.equal(result.display_name, 'Sarvanampatti, Coimbatore, Tamil Nadu, 641035, India');
});

test('Chennai\'s "Ward 136" and "Zone 10 Kodambakkam" give way to TomTom\'s area', () => {
  const result = withTomTomAddress({
    display_name: 'Gopathi Narayanaswami Road, Ward 136, Zone 10 Kodambakkam, Chennai, Tamil Nadu, 600017, India',
    address: { road: 'Gopathi Narayanaswami Road', neighbourhood: 'Ward 136', suburb: 'Zone 10 Kodambakkam', city: 'Chennai', postcode: '600017' },
  }, { pincode: '600017', area: 'T. Nagar', town: 'Chennai' });
  assert.equal(result.address.suburb, 'T. Nagar');
  assert.equal(result.address.neighbourhood, undefined);
  assert.equal(result.display_name, 'Gopathi Narayanaswami Road, T. Nagar, Chennai, Tamil Nadu, 600017, India');
});

test('without a TomTom area, the ward labels still go and the town OpenStreetMap had is shown', () => {
  const result = withTomTomAddress(nominatimRsPuram, null);
  assert.equal(result.address.suburb, undefined);
  assert.equal(result.address.city_district, undefined);
  assert.equal(result.address.town, 'Perur');
  assert.equal(result.display_name, 'Perur, Coimbatore South, Coimbatore, Tamil Nadu, 641002, India');
});

test('ward and zone labels are told apart from real names', () => {
  for (const ward of ['Ward 24', 'ward no. 7', 'West Zone', 'Central Zone', 'Zone 10 Kodambakkam', 'North-East Zone']) assert.equal(isWardName(ward), true, ward);
  for (const real of ['R.S. Puram', 'Wardha', 'Gandhipuram', 'Zonal Office Road', 'Peelamedu', 'Kodambakkam']) assert.equal(isWardName(real), false, real);
});

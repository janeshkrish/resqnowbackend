import assert from 'node:assert/strict';
import test from 'node:test';
import Redis from 'ioredis';

import { createMapSharing, isPublicServer } from '../services/mapSharing.js';
import { createTomTomBudget } from '../services/tomtomBudget.js';
import { createRouteService } from '../services/routeService.js';
import { restOfRoute } from '../services/routeRemainder.js';
import { nominatimFromTomTom } from '../services/locationProviderService.js';

// Who answers a route or an address, in which order, and how the free amounts and rules of the map
// services are kept. No map service is contacted: `http` below stands in for all of them.

const KEY = 'tomtom-route-key-do-not-log';
const FROM = { lat: 11.0168, lng: 76.9558 }, TO = { lat: 11.0286, lng: 77.0012 };
const LINE = [[76.9558, 11.0168], [76.97, 11.02], [76.985, 11.0201], [77.0012, 11.0286]];

const osrmAnswer = { status: 200, data: { routes: [{ distance: 5400, duration: 780, geometry: { coordinates: LINE } }] } };
const tomtomAnswer = { status: 200, data: { routes: [{ summary: { lengthInMeters: 5200, travelTimeInSeconds: 700 }, legs: [{ points: LINE.map(([longitude, latitude]) => ({ latitude, longitude })) }] }] } };

/** One made-up clock for everything; waiting moves it on. */
function clock(start = Date.UTC(2026, 11, 24, 6)) {
  const time = { at: start };
  return { time, now: () => time.at, wait: async (ms) => { time.at += ms; } };
}

function setup({ answers = {}, env = {}, mayAsk = async () => true, getRedis = () => null } = {}) {
  const { time, now, wait } = clock();
  const said = [], calls = [];
  const warn = (...line) => said.push(line.join(' '));
  const sharing = createMapSharing({ getRedis, now, wait, warn });
  const http = {
    get: async (url, options) => {
      const who = url.includes('tomtom') ? 'tomtom' : isPublicServer(url) ? 'public' : 'own';
      calls.push({ who, url, options, at: time.at });
      const answer = answers[who] ?? { status: 500 };
      if (answer instanceof Error) throw answer;
      return answer;
    },
  };
  const service = createRouteService({ http, env, sharing, mayAsk, warn });
  return { ...service, sharing, calls, said, time, asked: () => calls.map((call) => call.who) };
}

const both = { tomtom: tomtomAnswer, public: osrmAnswer, own: osrmAnswer };

test('a route comes from TomTom when a key is set, and the app gets the same fields as from OSRM', async () => {
  const withKey = setup({ answers: both, env: { TOMTOM_API_KEY: KEY } });
  const tomtom = await withKey.getRoute({ points: [FROM, TO] });
  assert.deepEqual(withKey.asked(), ['tomtom']);
  assert.equal(withKey.calls[0].url, 'https://api.tomtom.com/routing/1/calculateRoute/11.0168,76.9558:11.0286,77.0012/json');
  assert.equal(withKey.calls[0].options.params.traffic, false);

  const without = setup({ answers: both });
  const osrm = await without.getRoute({ points: [FROM, TO] });
  assert.deepEqual(without.asked(), ['public']);
  assert.ok(without.calls[0].options.headers['User-Agent']);

  assert.deepEqual(Object.keys(tomtom).sort(), Object.keys(osrm).sort());
  assert.deepEqual([tomtom.provider, tomtom.distanceKm, tomtom.durationMinutes], ['tomtom', 5.2, 12]);
  assert.deepEqual([osrm.provider, osrm.distanceKm, osrm.durationMinutes], ['osrm', 5.4, 13]);
  assert.deepEqual(tomtom.geometry.coordinates, LINE);
  assert.deepEqual(tomtom.polyline[0], [11.0168, 76.9558]);
  assert.ok(!JSON.stringify(tomtom).includes(KEY));
});

test('our own route server is asked first, and TomTom stands in when it is down', async () => {
  const env = { TOMTOM_API_KEY: KEY, OSRM_ROUTE_URL: 'https://routes.example.test/route/v1/driving' };
  const up = setup({ answers: both, env });
  await up.getRoute({ points: [FROM, TO] });
  assert.deepEqual(up.asked(), ['own']);

  const down = setup({ answers: { ...both, own: { status: 503 } }, env });
  assert.equal((await down.getRoute({ points: [FROM, TO] })).provider, 'tomtom');
  assert.deepEqual(down.asked(), ['own', 'own', 'tomtom']);
});

test('the same route is asked for once, also by many at the same time, and again after three days', async () => {
  const { getRoute, calls, time } = setup({ answers: both, env: { TOMTOM_API_KEY: KEY } });
  await Promise.all(Array.from({ length: 20 }, () => getRoute({ points: [FROM, TO] })));
  // A parked phone's position moves by a metre or two.
  await getRoute({ points: [{ lat: FROM.lat + 0.00001, lng: FROM.lng }, TO] });
  assert.equal(calls.length, 1);
  time.at += 3 * 86_400_000 + 1;
  await getRoute({ points: [FROM, TO] });
  assert.equal(calls.length, 2);
});

test('with the month used up, or when the caller leaves TomTom out, the public server answers', async () => {
  const uses = [];
  const usedUp = setup({ answers: both, env: { TOMTOM_API_KEY: KEY }, mayAsk: async (kind, use) => { uses.push([kind, use]); return false; } });
  assert.equal((await usedUp.getRoute({ points: [FROM, TO], use: 'operations' })).provider, 'osrm');
  assert.deepEqual(uses, [['routing', 'operations']]);

  const leftOut = setup({ answers: both, env: { TOMTOM_API_KEY: KEY }, mayAsk: async () => assert.fail('not asked') });
  assert.equal((await leftOut.getRoute({ points: [FROM, TO], tomtom: false })).provider, 'osrm');
});

test('a server that refuses is left alone for some minutes, and the key is in no log or error', async () => {
  const refused = { status: 429, data: { error: `too many requests for ${KEY}` } };
  const { getRoute, asked, said, time } = setup({ answers: { ...both, tomtom: refused }, env: { TOMTOM_API_KEY: KEY } });
  const place = (i) => [FROM, { lat: TO.lat + i / 100, lng: TO.lng }];
  await getRoute({ points: place(0) });
  time.at += 5_000;
  await getRoute({ points: place(1) });
  assert.deepEqual(asked(), ['tomtom', 'public', 'public']);
  time.at += 4 * 60_000;
  await getRoute({ points: place(2) });
  assert.deepEqual(asked().slice(3), ['tomtom', 'public']);

  const broken = Object.assign(new Error(`connect failed https://api.tomtom.com/?key=${KEY}`), { code: 'ECONNRESET' });
  const all = setup({ answers: { tomtom: broken, public: broken }, env: { TOMTOM_API_KEY: KEY } });
  await assert.rejects(all.getRoute({ points: [FROM, TO] }), (error) => error.code === 'route_failed' && !String(error.stack).includes(KEY));
  assert.ok(all.said.length >= 2);
  assert.ok(![...said, ...all.said].join('\n').includes(KEY));
});

test('a failure is not saved: the next request is answered as soon as a server is back', async () => {
  const answers = { public: { status: 503 } };
  const { getRoute, time } = setup({ answers });
  await assert.rejects(getRoute({ points: [FROM, TO] }), { code: 'route_failed' });
  answers.public = osrmAnswer;
  time.at += 3 * 60_000 + 1;
  assert.equal((await getRoute({ points: [FROM, TO] })).provider, 'osrm');
});

test('no road between two places stays the answer people know', async () => {
  const { getRoute } = setup({ answers: { public: { status: 400, data: { code: 'NoRoute' } } } });
  await assert.rejects(getRoute({ points: [FROM, TO] }), { code: 'route_unavailable', statusCode: 502 });
});

test('a public server gets one request a second from all of us, and nobody waits in a long line', async () => {
  const { now, wait, time } = clock();
  const waits = [];
  const sharing = createMapSharing({ getRedis: () => null, now, wait: async (ms) => { waits.push(ms); }, warn: () => {} });
  const start = time.at;
  const turns = await Promise.all(Array.from({ length: 20 }, () => sharing.turn('public OSRM')));
  assert.equal(time.at, start);
  assert.deepEqual(waits, [1_100, 2_200, 3_300]);
  assert.equal(turns.filter(Boolean).length, 4);
  await wait(60_000);
  assert.equal(await sharing.turn('public OSRM'), true);
});

test('a map that follows the technician is answered with the rest of the route they are on', async () => {
  const { getRoute, calls } = setup({ answers: both, env: { TOMTOM_API_KEY: KEY } });
  const whole = await getRoute({ points: [FROM, TO], moving: true });
  const onTheRoad = await getRoute({ points: [{ lat: 11.02, lng: 76.97 }, TO], moving: true });
  assert.equal(calls.length, 1);
  assert.ok(onTheRoad.distanceKm < whole.distanceKm && onTheRoad.durationMinutes < whole.durationMinutes);
  assert.deepEqual(onTheRoad.polyline.at(-1), whole.polyline.at(-1));
  // About 300 m beside the road: they took another way.
  await getRoute({ points: [{ lat: 11.0235, lng: 76.97 }, TO], moving: true });
  assert.equal(calls.length, 2);
  // A technician's own map left the route or turned back, so it always gets a new one.
  await getRoute({ points: [{ lat: 11.02, lng: 76.98 }, TO], moving: false });
  assert.equal(calls.length, 3);
});

test('the rest of a route has at least the three points the app draws, and none is left at its end', () => {
  const route = { distanceMeters: 1000, durationSeconds: 100, coordinates: [[77, 11], [77.005, 11], [77.01, 11]] };
  const last = restOfRoute(route, { lat: 11, lng: 77.0075 });
  assert.equal(last.coordinates.length, 3);
  assert.ok(Math.abs(last.distanceMeters - 250) < 5);
  assert.equal(restOfRoute(route, { lat: 11, lng: 77.01 }), null);
  assert.equal(restOfRoute(null, FROM), null);
});

function budgetAt(date, env = {}, getRedis = () => null) {
  const time = { at: date };
  const said = [];
  const sharing = createMapSharing({ getRedis, now: () => time.at, warn: () => {} });
  const budget = createTomTomBudget({ sharing, env, now: () => time.at, warn: (line) => said.push(line) });
  const ask = async (use, times, kind = 'routing') => {
    let allowed = 0;
    for (let i = 0; i < times; i += 1) if (await budget.mayAsk(kind, use)) allowed += 1;
    return allowed;
  };
  return { ...budget, ask, said, time };
}

test('when TomTom\'s month gets tight the office stops first, then customers, and live ETAs last', async () => {
  const { ask, said, usage, time } = budgetAt(Date.UTC(2026, 11, 31, 12), { TOMTOM_ROUTING_MONTHLY_LIMIT: '100' });
  assert.equal(await ask('rounds', 60), 25);
  assert.equal(await ask('operations', 60), 10);
  assert.equal(await ask('customer', 100), 55); // up to 90 of 100
  assert.equal(await ask('live', 100), 10);
  assert.deepEqual((await usage()).routing, { used: 100, limit: 100 });
  // Once a day for each use, however many ask.
  assert.equal(said.length, 2);
  assert.match(said[0], /TOMTOM_ROUTING_MONTHLY_LIMIT/);
  // The next month starts again.
  time.at = Date.UTC(2027, 0, 1, 1);
  assert.equal(await ask('customer', 1), 1);
  assert.equal((await usage()).month, '2027-01');
});

test('early in the month the office uses only what is on pace', async () => {
  const { ask } = budgetAt(Date.UTC(2026, 11, 1), { TOMTOM_ROUTING_MONTHLY_LIMIT: '3100' });
  assert.equal(await ask('rounds', 200), 25); // a quarter of the first day's 100
  assert.equal(await ask('customer', 200), 200);
});

test('0 means no limit, a wrong setting means the free amount, and what only TomTom knows is never stopped', async () => {
  const paid = budgetAt(Date.UTC(2026, 11, 24), { TOMTOM_ROUTING_MONTHLY_LIMIT: '0' });
  assert.equal(await paid.ask('customer', 500), 500);
  assert.deepEqual((await paid.usage()).routing, { used: 500, limit: null });
  const wrong = budgetAt(Date.UTC(2026, 11, 24), { TOMTOM_ROUTING_MONTHLY_LIMIT: 'many', TOMTOM_SEARCH_MONTHLY_LIMIT: '2' });
  const { routing, geocoding } = await wrong.usage();
  assert.deepEqual([routing.limit, geocoding.limit], [20_000, 20_000]);
  assert.equal(await wrong.ask('only', 5, 'search'), 5);
});

test('TomTom\'s address has the shape of a Nominatim answer, in English and with a real pincode only', () => {
  const answer = nominatimFromTomTom({
    streetNumber: '21', streetName: 'Race Course Road', municipalitySubdivision: 'Race Course', municipality: 'Coimbatore',
    countrySecondarySubdivision: 'Coimbatore', countrySubdivisionName: 'Tamil Nadu', postalCode: '641018', country: 'India', countryCode: 'IN',
  });
  assert.equal(answer.display_name, '21, Race Course Road, Race Course, Coimbatore, Tamil Nadu, 641018, India');
  assert.deepEqual(
    [answer.address.road, answer.address.suburb, answer.address.city, answer.address.state, answer.address.postcode, answer.address.country_code],
    ['Race Course Road', 'Race Course', 'Coimbatore', 'Tamil Nadu', '641018', 'in'],
  );
  assert.equal(nominatimFromTomTom({ streetName: 'A', postalCode: '6410' }).address.postcode, undefined);
  assert.equal(nominatimFromTomTom({ countryCode: 'IN' }), null);
});

// ---------- With a real Redis: several API servers together ----------

const REDIS = process.env.DISPATCH_TEST_REDIS_URL;

test('several servers share the line, the saved answers and the count through Redis', { skip: !REDIS && 'needs DISPATCH_TEST_REDIS_URL' }, async (t) => {
  const redis = new Redis(REDIS, { maxRetriesPerRequest: 1 });
  const other = new Redis(REDIS, { maxRetriesPerRequest: 1 });
  t.after(async () => { await redis.del(...(await redis.keys('map:*')), 'map:none'); redis.disconnect(); other.disconnect(); });
  await Promise.all([redis, other].map((one) => (one.status === 'ready' ? null : new Promise((resolve) => { one.once('ready', resolve); }))));
  const waits = [];
  const servers = [redis, other].map((one) => createMapSharing({ getRedis: () => one, wait: async (ms) => { waits.push(ms); }, warn: () => {} }));
  const name = `test ${Date.now()}`;

  const turns = await Promise.all(Array.from({ length: 10 }, (_, i) => servers[i % 2].turn(name, { everyMs: 1_000, maxWaitMs: 3_000 })));
  assert.equal(turns.filter(Boolean).length, 4);
  assert.deepEqual(waits.map((ms) => Math.round(ms / 1_000)).sort(), [1, 2, 3]);

  await servers[0].rest(name, 429);
  assert.equal(await servers[1].turn(name, { maxWaitMs: 60_000 }), false);

  await servers[0].saved(`${name} a`, async () => ({ value: { found: 1 }, ttlMs: 60_000 }));
  assert.deepEqual(await servers[1].saved(`${name} a`, async () => assert.fail('already found')), { found: 1 });

  const env = { TOMTOM_ROUTING_MONTHLY_LIMIT: '20' }, now = () => Date.UTC(2031, 4, 31, 12);
  const budgets = servers.map((sharing) => createTomTomBudget({ sharing, env, now, warn: () => {} }));
  const allowed = await Promise.all(Array.from({ length: 60 }, (_, i) => budgets[i % 2].mayAsk('routing', 'live')));
  assert.equal(allowed.filter(Boolean).length, 20);
  assert.deepEqual((await budgets[1].usage()).routing, { used: 20, limit: 20 });
});

test('a Redis that fails never stops a request', async () => {
  const broken = { status: 'ready', get: async () => { throw new Error('down'); }, set: async () => { throw new Error('down'); }, eval: async () => { throw new Error('down'); }, exists: async () => { throw new Error('down'); }, hget: async () => { throw new Error('down'); } };
  const { getRoute } = setup({ answers: both, env: { TOMTOM_API_KEY: KEY }, getRedis: () => broken });
  assert.equal((await getRoute({ points: [FROM, TO] })).provider, 'tomtom');
  const { ask, usage } = budgetAt(Date.UTC(2026, 11, 24), {}, () => broken);
  assert.equal(await ask('live', 3), 3);
  assert.equal((await usage()).routing.used, 3);
});

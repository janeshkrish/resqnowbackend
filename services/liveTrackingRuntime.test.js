import assert from 'node:assert/strict';
import test from 'node:test';
import { createLiveTrackingRuntime } from './liveTrackingRuntime.js';

test('requires a backend Redis URL for live tracking runtime state', () => {
  assert.throws(
    () => createLiveTrackingRuntime({ redisUrl: '' }),
    /REDIS_URL is required/,
  );
});

test('creates separate current-state and Socket.IO pub/sub Redis clients', async () => {
  const clients = [];
  const createRedis = () => {
    const client = {
      duplicate: () => createRedis(),
      on: () => client,
      quit: async () => {},
      eval: async () => ['accepted', '{}'],
      get: async () => null,
    };
    clients.push(client);
    return client;
  };

  const runtime = createLiveTrackingRuntime({
    redisUrl: 'redis://tracking-test.invalid:6379',
    createRedis,
    getPool: async () => ({ execute: async () => [[], []] }),
  });

  assert.equal(clients.length, 3);
  assert.equal(typeof runtime.ingestion.ingest, 'function');
  assert.equal(typeof runtime.socketAdapter, 'function');
  await runtime.close();
});

test('a Redis that does not answer fails a command within two seconds, and never the live messages between servers', async () => {
  const asked = [];
  const { default: Redis } = await import('ioredis');
  const runtime = createLiveTrackingRuntime({
    // Port 9 answers nobody.
    redisUrl: 'redis://127.0.0.1:9',
    createRedis: (url, options) => {
      const client = new Redis(url, { ...options, retryStrategy: () => 60_000 });
      const duplicate = client.duplicate.bind(client);
      client.duplicate = (override) => { asked.push(override); return duplicate({ ...override, lazyConnect: true }); };
      return client;
    },
    getPool: async () => ({ execute: async () => [[], []] }),
  });
  runtime.redis.removeAllListeners('error');
  runtime.redis.on('error', () => {});
  const started = Date.now();
  await assert.rejects(runtime.store.getForRequest('t', 'r'), { code: 'STORE_UNAVAILABLE' });
  assert.equal(await runtime.ingestion.getRecoverySnapshot({ technicianId: 't', requestId: 'r' }), null);
  assert.ok(Date.now() - started < 4_000);
  assert.deepEqual(asked, [{ commandTimeout: undefined }, { commandTimeout: undefined }]);
  runtime.redis.disconnect();
});

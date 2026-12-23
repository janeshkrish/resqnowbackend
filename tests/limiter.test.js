import assert from "node:assert/strict";
import test from "node:test";
import express from "express";
import jwt from "jsonwebtoken";
import { limiter, personOrAddress, SharedLimitStore } from "../middleware/limiter.js";
import { keepFor } from "../utils/keepFor.js";

process.env.JWT_SECRET = "synthetic-limit-secret-synthetic";
const login = (id, secret = process.env.JWT_SECRET) => ({ authorization: `Bearer ${jwt.sign({ userId: id, role: "user" }, secret)}` });

/** A tiny Redis that all "servers" in a test share: only what the limits use. */
function sharedRedis() {
  const values = new Map();
  return {
    status: "ready", values,
    async eval(script, _keys, key, windowMs) {
      if (script.includes("PEXPIRE")) { values.set(key, (values.get(key) || 0) + 1); return [values.get(key), Number(windowMs)]; }
      if ((values.get(key) || 0) > 0) values.set(key, values.get(key) - 1);
      return values.get(key) || 0;
    },
    async del(key) { values.delete(key); },
  };
}

async function serve(t, ...middleware) {
  const app = express();
  app.use(...middleware, (_req, res) => res.json({ ok: true }));
  const server = await new Promise((resolve) => { const started = app.listen(0, "127.0.0.1", () => resolve(started)); });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return async (headers = {}) => (await fetch(`http://127.0.0.1:${server.address().port}/`, { headers })).status;
}

test("two signed-in people on one address each have their own limit; visitors share the address's", async (t) => {
  const ask = await serve(t, limiter({ name: "t1", windowMs: 60_000, max: 2, keyGenerator: personOrAddress }));
  assert.deepEqual([await ask(login("a")), await ask(login("a")), await ask(login("a"))], [200, 200, 429]);
  assert.equal(await ask(login("b")), 200);
  assert.deepEqual([await ask(), await ask(), await ask()], [200, 200, 429]);
  // A made-up login does not give a new limit.
  assert.equal(await ask(login("c", "another-secret-another-secret-123")), 429);
});

test("two servers count together in Redis", async (t) => {
  const redis = sharedRedis();
  const server = () => serve(t, limiter({ name: "t2", windowMs: 60_000, max: 3, store: new SharedLimitStore("t2", () => redis) }));
  const [one, two] = [await server(), await server()];
  assert.deepEqual([await one(), await two(), await one(), await two()], [200, 200, 200, 429]);
  assert.ok([...redis.values.keys()].every((key) => !key.includes("127.0.0.1")), "no address is kept in Redis");
});

test("while Redis is away the limit still works, on this server alone", async (t) => {
  for (const redis of [null, { status: "reconnecting" }, { status: "ready", eval: async () => { throw new Error("Command timed out"); } }]) {
    const ask = await serve(t, limiter({ name: "t3", windowMs: 60_000, max: 1, store: new SharedLimitStore("t3", () => redis) }));
    assert.deepEqual([await ask(), await ask()], [200, 429]);
  }
});

test("a value kept for a while is made once, also when many ask together, and a failure is not kept", async () => {
  let made = 0; let now = 0;
  const get = keepFor(1000, async () => { made += 1; if (made === 3) throw new Error("no"); return made; }, () => now);
  assert.deepEqual(await Promise.all([get(), get(), get()]), [1, 1, 1]);
  now = 999; assert.equal(await get(), 1);
  now = 1000; assert.equal(await get(), 2);
  now = 2000; await assert.rejects(get(), /no/);
  assert.equal(await get(), 4);
});

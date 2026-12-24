import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { after, test } from "node:test";
import bcrypt from "bcryptjs";
import passwords, { createPasswordHasher, passwordThreads } from "../services/passwordHash.js";

// T-23: every password check ran in the server's only main thread, so a rush of log-ins made everybody wait.

const made = [];
const hasher = (options) => { const one = createPasswordHasher(options); made.push(one); return one; };
after(() => Promise.all([passwords, ...made].map((one) => one.stop())));

test("hashes and checks give the same answers as before, with old and new hashes", async () => {
  const old = await bcrypt.hash("Old-password-1", 4);
  assert.equal(await passwords.compare("Old-password-1", old), true);
  assert.equal(await passwords.compare("wrong", old), false);
  const fresh = await passwords.hash("New-password-1", 5);
  assert.match(fresh, /^\$2[aby]\$05\$/);
  assert.equal(await bcrypt.compare("New-password-1", fresh), true);
});

test("the main thread does none of the computing", async () => {
  const mainThread = { hash: () => assert.fail("hashed here"), compare: () => assert.fail("checked here") };
  const pool = hasher({ threads: 2, inline: mainThread });
  const stored = await bcrypt.hash("Password-1", 6);
  const answers = await Promise.all(Array.from({ length: 12 }, (_, i) => pool.compare(i % 2 ? "Password-1" : "wrong", stored)));
  assert.deepEqual(answers, Array.from({ length: 12 }, (_, i) => Boolean(i % 2)), "each caller gets their own answer");
  assert.deepEqual(pool.stats(), { threads: 2, busy: 0, waiting: 0 });
});

test("a missing password or hash is an error, not an endless wait", async () => {
  await assert.rejects(passwords.compare(undefined, "x"), TypeError);
  await assert.rejects(passwords.compare("x", null), TypeError);
  await assert.rejects(passwords.hash(null, 10), TypeError);
  await assert.rejects(passwords.hash("x"), TypeError);
});

test("if background threads cannot start, passwords are still checked", async () => {
  const errors = [];
  const pool = hasher({ threads: 2, start: () => { throw new Error("no threads here"); }, onError: (error) => errors.push(error.message) });
  const stored = await bcrypt.hash("Password-1", 4);
  assert.deepEqual(await Promise.all([pool.compare("Password-1", stored), pool.compare("no", stored)]), [true, false]);
  assert.ok(errors.length);
});

test("a thread that dies in the middle does not lose the person's log-in", async () => {
  const threads = [];
  const start = () => {
    const thread = Object.assign(new EventEmitter(), { ref() {}, unref() {}, terminate: async () => {}, postMessage() { setImmediate(() => { thread.emit("error", new Error("out of memory")); thread.emit("exit", 1); }); } });
    threads.push(thread);
    return thread;
  };
  const pool = hasher({ threads: 1, start, onError: () => {} });
  const stored = await bcrypt.hash("Password-1", 4);
  assert.deepEqual(await Promise.all([pool.compare("Password-1", stored), pool.compare("no", stored)]), [true, false]);
  assert.deepEqual(pool.stats(), { threads: 0, busy: 0, waiting: 0 });
});

test("one processor is left for the server itself", () => {
  assert.equal(passwordThreads({}, 1), 1);
  assert.equal(passwordThreads({}, 2), 1);
  assert.equal(passwordThreads({}, 4), 3);
  assert.equal(passwordThreads({}, 32), 4);
  assert.equal(passwordThreads({ PASSWORD_THREADS: "2" }, 32), 2);
  assert.equal(passwordThreads({ PASSWORD_THREADS: "many" }, 32), 4);
});

test("no part of the server hashes or checks a password in the main thread", async () => {
  const { readdir, readFile } = await import("node:fs/promises");
  for (const folder of ["routes", "services", "controllers", "middleware"]) {
    for (const name of await readdir(new URL(`../${folder}/`, import.meta.url))) {
      if (!name.endsWith(".js") || ["passwordHash.js", "passwordWorker.js"].includes(name)) continue;
      assert.doesNotMatch(await readFile(new URL(`../${folder}/${name}`, import.meta.url), "utf8"), /from ["']bcryptjs["']/, `${folder}/${name} must use services/passwordHash.js`);
    }
  }
});

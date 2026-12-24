import assert from "node:assert/strict";
import { test, mock } from "node:test";
import express from "express";
import jwt from "jsonwebtoken";
import mysql from "mysql2/promise";

// Deleting an account (what /delete-account on the website promises) takes the person's own photos and
// documents too. They sit in `files`, which nothing else in the delete touches.
const PERSON = "11111111-1111-4111-8111-111111111111";
Object.assign(process.env, { DB_HOST: "simulated.invalid", DB_USER: "simulated", DB_PASSWORD: "simulated", DB_NAME: "simulated", DB_MIGRATION_MODE: "off", JWT_SECRET: "synthetic-delete-secret" });
delete process.env.ADMIN_EMAIL;

let files = [];
let accounts = [];
let running = [];
let undo = null;
const run = async (sql, params = []) => {
  const text = String(sql).replace(/\s+/g, " ").trim();
  if (text.includes("information_schema.tables")) return [[{ ok: 1 }], []];
  const mine = (file) => file.owner_type === params[0] && file.owner_id === params[1];
  if (/^DELETE FROM files WHERE owner_type = \? AND owner_id = \?$/.test(text)) { files = files.filter((file) => !mine(file)); return [{ affectedRows: 1 }, []]; }
  if (/^SELECT storage_key FROM files WHERE owner_type = \? AND owner_id = \? AND storage_key IS NOT NULL$/.test(text)) return [files.filter((file) => mine(file) && file.storage_key), []];
  const gone = /^DELETE FROM (users|technicians) WHERE id = \?$/.exec(text);
  if (gone) { accounts = accounts.filter((id) => id !== params[0]); return [{ affectedRows: 1 }, []]; }
  if (/^SELECT .* FROM users WHERE id = \?/.test(text)) return [accounts.includes(params[0]) ? [{ id: params[0], email: "asha@example.test" }] : [], []];
  if (/^SELECT .* FROM technicians WHERE id = \?/.test(text)) return [accounts.includes(params[0]) ? [{ id: params[0], email: "arun@example.test" }] : [], []];
  if (/^SELECT .* FROM service_requests .*technician_id = \?/.test(text) && /status/i.test(text)) return [running, []];
  if (/^SELECT/.test(text)) return [[], []];
  return [{ affectedRows: 0 }, []];
};
const connection = {
  beginTransaction: async () => { undo = { files, accounts }; }, commit: async () => { undo = null; },
  rollback: async () => { if (undo) ({ files, accounts } = undo); undo = null; }, release() {}, query: run, execute: run,
};
mock.method(mysql, "createPool", () => ({ query: run, execute: run, getConnection: async () => connection, end: async () => {} }));

const db = await import("../db.js");
const { removeFromBucket, takeAccountFiles } = await import("../services/accountFiles.js");
const { default: adminRouter } = await import("../routes/admin.js");
const app = express();
app.use(express.json());
app.use("/api/admin", adminRouter);
const server = app.listen(0, "127.0.0.1");
await new Promise((resolve) => server.once("listening", resolve));
test.after(async () => { await new Promise((resolve) => server.close(resolve)); await db.closePool(); });

const remove = (path) => fetch(`http://127.0.0.1:${server.address().port}/api/admin/${path}`, {
  method: "DELETE", headers: { authorization: `Bearer ${jwt.sign({ id: PERSON, role: "admin", sv: 1 }, process.env.JWT_SECRET)}` },
});
const start = () => {
  accounts = [PERSON];
  running = [];
  files = [
    { filename: "flat-tyre.jpg", owner_type: "user", owner_id: PERSON },
    { filename: "licence.pdf", owner_type: "technician", owner_id: PERSON },
    { filename: "someone-else.jpg", owner_type: "user", owner_id: "22222222-2222-4222-8222-222222222222" },
    { filename: "nobody.jpg", owner_type: null, owner_id: null },
  ];
};
const left = () => files.map((file) => file.filename);

test("deleting a customer deletes their photos and nobody else's", async () => {
  start();
  const res = await remove(`users/${PERSON}`);
  assert.equal(res.status, 200, await res.text());
  assert.deepEqual(accounts, []);
  assert.deepEqual(left(), ["licence.pdf", "someone-else.jpg", "nobody.jpg"]);
});

test("deleting a technician deletes their photo and documents and nobody else's", async () => {
  start();
  const res = await remove(`technicians/${PERSON}`);
  assert.equal(res.status, 200, await res.text());
  assert.deepEqual(accounts, []);
  assert.deepEqual(left(), ["flat-tyre.jpg", "someone-else.jpg", "nobody.jpg"]);
});

test("a technician with a running job keeps the account and every file", async () => {
  start();
  running = [{ id: "33333333-3333-4333-8333-333333333333", status: "on-the-way" }];
  assert.equal((await remove(`technicians/${PERSON}`)).status, 409);
  assert.deepEqual(accounts, [PERSON]);
  assert.equal(left().length, 4);
});

test("photos kept in the storage bucket go from there too, and one that will not go is logged", async (t) => {
  start();
  files.push({ filename: "a.jpg", owner_type: "user", owner_id: PERSON, storage_key: "uploads/a" }, { filename: "b.jpg", owner_type: "user", owner_id: PERSON, storage_key: "uploads/b" });
  const keys = await takeAccountFiles(connection, "user", PERSON);
  assert.deepEqual(keys, ["uploads/a", "uploads/b"]);
  assert.ok(!left().includes("a.jpg"));

  const logged = t.mock.method(console, "error", () => {});
  const removed = [];
  await removeFromBucket(keys, async () => ({ remove: async (key) => { if (key === "uploads/b") throw new Error("it answered 503"); removed.push(key); } }));
  assert.deepEqual(removed, ["uploads/a"]);
  assert.match(logged.mock.calls[0].arguments[0], /1 stored file.*503.*uploads\/b/);
  // An account without stored files never needs a bucket.
  await removeFromBucket([], async () => assert.fail("no bucket is needed"));
  assert.equal(logged.mock.callCount(), 1);
});

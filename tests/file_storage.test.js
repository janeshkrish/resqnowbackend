import assert from "node:assert/strict";
import { fork, spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import dns from "node:dns";
import { once } from "node:events";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import express from "express";
import * as db from "../db.js";
import { withUuidPersistence } from "../models/persistence.js";
import { createUploadRouter } from "../routes/upload.js";
import { createBucket, fileStorageSettings, newFileKey } from "../services/fileStorage.js";
import { createMemoryThrottleStore } from "../services/loginThrottle.js";
import { moveFiles } from "../services/moveFiles.js";
import { removeLeftoverUploads, UPLOAD_FOLDER } from "../services/uploadFolder.js";
import { signUploadLinksInJson } from "../services/uploadLinks.js";
import { createTurns, TooManyAtOnce } from "../utils/turns.js";
import { createDisposableDatabase } from "./helpers/appAnalyticsDatabase.mjs";
import { startFakeBucket } from "./helpers/fakeBucket.mjs";
import { redisUrl, startLiveServer, until } from "./helpers/liveServer.mjs";

// LOAD-021: uploads go through a temporary file to a private bucket, not through memory into the
// database. Without a bucket, or when it fails, the database keeps them as before.

process.env.JWT_SECRET = "synthetic-file-storage-secret";
const MB = 1024 * 1024;
const realDatabase = { skip: process.env.APP_ANALYTICS_TEST_DB === "1" ? false : "needs the throwaway MySQL" };
const wholeServer = { skip: redisUrl && !realDatabase.skip ? false : "needs MySQL and Redis" };
const picture = (size) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), randomBytes(size - 4)]);
const temporaryFiles = () => fs.readdir(UPLOAD_FOLDER).catch(() => []);
const noTemporaryFiles = () => until(async () => !(await temporaryFiles()).length, "the temporary files are gone", 3000);
const quietly = (t, ...levels) => levels.map((level) => t.mock.method(console, level, () => {}));

/** The files table as the versions before LOAD-021 made it. */
const OLD_TABLE = `CREATE TABLE files (
  id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL PRIMARY KEY, filename VARCHAR(255) UNIQUE NOT NULL,
  content LONGBLOB NOT NULL, mimetype VARCHAR(100), size INT, owner_type VARCHAR(16) NULL,
  owner_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NULL, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)`;

const addOldFile = async (pool, name, content) => {
  const id = randomUUID();
  await pool.query("INSERT INTO files (id, filename, content, mimetype, size) VALUES (?, ?, ?, 'image/jpeg', ?)", [id, name, content, content.length]);
  return id;
};

/** A database whose files table went through the start-up steps. */
async function filesDatabase(prepare = async () => {}) {
  const database = await createDisposableDatabase();
  await prepare(database.pool);
  const before = { ...process.env };
  Object.assign(process.env, { DB_HOST: "127.0.0.1", DB_PORT: String(database.config.port), DB_USER: "root", DB_PASSWORD: database.config.password, DB_NAME: database.name, DB_MIGRATION_MODE: "off" });
  try {
    // Two servers may start together, and every later start runs it again.
    await Promise.all([db.ensureFilesTable(), db.ensureFilesTable()]);
    await db.ensureFilesTable();
  } finally {
    await db.closePool();
    for (const name of ["DB_HOST", "DB_PORT", "DB_USER", "DB_PASSWORD", "DB_NAME", "DB_MIGRATION_MODE"]) {
      if (before[name] === undefined) delete process.env[name]; else process.env[name] = before[name];
    }
  }
  return database;
}

async function uploadApp(pool, { store = null, ...options } = {}) {
  const app = express();
  app.use(signUploadLinksInJson());
  app.use("/api/upload", createUploadRouter({
    getPool: async () => withUuidPersistence(pool), throttleStore: createMemoryThrottleStore(), getFileStore: () => store,
    limits: { windowSeconds: 60, anonymousPerIp: 1000, perAccount: 1000 }, ...options,
  }));
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    port: server.address().port,
    async upload(content, type = "image/jpeg", name = "flat tyre.jpg") {
      const form = new FormData();
      form.append("file", new Blob([content], { type }), name);
      const answer = await fetch(`${base}/api/upload`, { method: "POST", body: form });
      return { status: answer.status, headers: answer.headers, body: await answer.json() };
    },
    get: (link, init) => fetch(base + link, init),
    async close() { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); },
  };
}

const bytesOf = async (answer) => Buffer.from(await answer.arrayBuffer());
const rowOf = async (pool, filename) => (await pool.query("SELECT * FROM files WHERE filename = ?", [filename]))[0][0];

test("a bucket is used only when all its settings are there", (t) => {
  const [warn] = quietly(t, "warn");
  const ours = { FILE_STORAGE_BUCKET: "photos", FILE_STORAGE_ENDPOINT: "t3.storageapi.dev", FILE_STORAGE_ACCESS_KEY_ID: "id", FILE_STORAGE_SECRET_ACCESS_KEY: "secret" };
  const railway = { BUCKET: "railway", ENDPOINT: "https://t3.storageapi.dev", REGION: "sin", ACCESS_KEY_ID: "id2", SECRET_ACCESS_KEY: "secret2" };
  assert.deepEqual(fileStorageSettings(ours), { bucket: "photos", endpoint: "https://t3.storageapi.dev", region: "auto", accessKeyId: "id", secretAccessKey: "secret", pathStyle: false });
  assert.equal(fileStorageSettings({ ...railway, ...ours }).bucket, "photos", "ours come first");
  assert.deepEqual(fileStorageSettings(railway), { bucket: "railway", endpoint: "https://t3.storageapi.dev", region: "sin", accessKeyId: "id2", secretAccessKey: "secret2", pathStyle: false });
  assert.equal(fileStorageSettings({}), null);
  assert.equal(fileStorageSettings({ ...railway, SECRET_ACCESS_KEY: " " }), null);
  assert.equal(warn.mock.callCount(), 0, "nothing set is not a mistake");
  assert.equal(fileStorageSettings({ ...railway, ...ours, FILE_STORAGE_SECRET_ACCESS_KEY: "" }), null, "half-filled: the other names do not take over");
  assert.match(String(warn.mock.calls[0].arguments[0]), /FILE_STORAGE_SECRET_ACCESS_KEY/);
  assert.equal(fileStorageSettings({ ...ours, FILE_STORAGE_ENDPOINT: "http://" }), null);
});

test("the bucket's name goes in the host name, or in the path when asked", async (t) => {
  const fake = await startFakeBucket();
  t.after(() => fake.close());
  // "files.bucket.test" exists only here.
  t.mock.method(dns, "lookup", (_host, options, done) => (options.all ? done(null, [{ address: "127.0.0.1", family: 4 }]) : done(null, "127.0.0.1", 4)));
  const inHost = createBucket({ ...fake.settings, endpoint: `http://bucket.test:${fake.port}`, pathStyle: false });
  await inHost.put("uploads/a", Buffer.from("one"), { size: 3 });
  assert.deepEqual({ ...fake.requests.at(-1) }, { method: "PUT", url: "/uploads/a", host: `files.bucket.test:${fake.port}` });
  const inPath = createBucket(fake.settings);
  await inPath.put("uploads/b", Buffer.from("two"), { size: 3 });
  assert.equal(fake.requests.at(-1).url, "/files/uploads/b");
  await inPath.remove("uploads/b");
  assert.equal(await inPath.open("uploads/b"), null, "a file that is not there");
  const wrongKey = createBucket({ ...fake.settings, secretAccessKey: "other" });
  await assert.rejects(wrongKey.put("uploads/c", Buffer.from("x"), { size: 1 }), /403 SignatureDoesNotMatch/);
  assert.match(newFileKey(), /^uploads\/[0-9a-f-]{36}$/);
});

test("only a few jobs run together, a few more wait, and the rest are refused", async () => {
  const turn = createTurns({ atOnce: 2, waiting: 1, waitMs: 30 });
  const finish = [];
  const job = () => turn(() => new Promise((resolve) => finish.push(resolve)));
  const first = job(), second = job(), third = job();
  await assert.rejects(job(), TooManyAtOnce, "the queue is full");
  assert.equal(finish.length, 2);
  finish[0]("done");
  assert.equal(await first, "done");
  await until(() => finish.length === 3, "the waiting job starts");
  await assert.rejects(job(), TooManyAtOnce, "waited too long");
  finish[1](); finish[2]();
  await Promise.all([second, third]);
  await assert.rejects(turn(async () => { throw new Error("broken"); }), /broken/);
  assert.equal(await turn(async () => "a place is free again"), "a place is free again");
});

test("temporary files of a server that was killed are removed at start-up; those of a running one stay", async (t) => {
  const gone = spawnSync(process.execPath, ["-e", ""]).pid;
  const folder = (pid) => path.join(os.tmpdir(), `resqnow-uploads-${pid}-${randomBytes(6).toString("hex")}`);
  const [dead, sameNumber, running] = [folder(gone), folder(process.pid), folder(process.ppid)];
  t.after(() => fs.rm(running, { recursive: true, force: true }));
  for (const name of [dead, sameNumber, running, UPLOAD_FOLDER]) { await fs.mkdir(name, { recursive: true }); await fs.writeFile(path.join(name, "half"), "x"); }
  await removeLeftoverUploads();
  const exists = (name) => fs.access(name).then(() => true, () => false);
  assert.deepEqual([await exists(dead), await exists(sameNumber), await exists(running), await exists(UPLOAD_FOLDER)], [false, false, true, true]);
  await fs.rm(path.join(UPLOAD_FOLDER, "half"));
});

test("with a bucket: the file goes there under a random name and comes back only through the server", realDatabase, async (t) => {
  const [database, fake] = await Promise.all([filesDatabase(), startFakeBucket()]);
  const app = await uploadApp(database.pool, { store: createBucket(fake.settings) });
  t.after(async () => { await app.close(); await fake.close(); await database.close(); });
  const photo = picture(3 * MB);

  const { status, body } = await app.upload(photo, "image/jpeg", "Ravi licence.jpg");
  assert.equal(status, 200);
  assert.match(body.url, /^\/api\/upload\/files\/\d+-\d+-Ravi_licence\.jpg\?exp=\d+&sig=/);
  const row = await rowOf(database.pool, body.filename);
  assert.equal(row.content, null);
  assert.equal(row.size, photo.length);
  assert.match(row.storage_key, /^uploads\/[0-9a-f-]{36}$/, "no part of the person's file name");
  assert.deepEqual(fake.objects.get(`/files/${row.storage_key}`).body, photo);
  await noTemporaryFiles();

  const opened = await app.get(body.url);
  assert.equal(opened.status, 200);
  assert.deepEqual(await bytesOf(opened), photo);
  assert.equal(opened.headers.get("content-type"), "image/jpeg");
  assert.equal(opened.headers.get("content-length"), String(photo.length));
  assert.equal(opened.headers.get("content-disposition"), `inline; filename="${body.filename}"`);
  assert.equal(opened.headers.get("x-content-type-options"), "nosniff");
  assert.match(opened.headers.get("cache-control"), /^private, max-age=\d+$/);
  // As a browser asks again (fetch would add "no-cache").
  const again = http.get({ port: app.port, host: "127.0.0.1", path: body.url, agent: false, headers: { "if-none-match": opened.headers.get("etag") } });
  const [unchanged] = await once(again, "response");
  unchanged.resume();
  assert.equal(unchanged.statusCode, 304);
  const head = await app.get(body.url, { method: "HEAD" });
  assert.deepEqual([head.status, head.headers.get("content-length")], [200, String(photo.length)]);

  const asked = fake.requests.length;
  assert.equal((await app.get(body.url.replace(/sig=./, (part) => (part.endsWith("A") ? "sig=B" : "sig=A")))).status, 403);
  assert.equal((await app.get(body.url.split("?")[0])).status, 403);
  assert.equal(fake.requests.length, asked, "a wrong link never reaches the bucket");

  fake.objects.clear();
  const missing = await app.get(body.url);
  assert.deepEqual([missing.status, await missing.text(), missing.headers.get("cache-control")], [404, "File not found", null]);
});

test("without a bucket: everything stays in the database as before", realDatabase, async (t) => {
  const database = await filesDatabase();
  const app = await uploadApp(database.pool);
  t.after(async () => { await app.close(); await database.close(); });
  const photo = picture(10 * MB);
  const { status, body } = await app.upload(photo);
  assert.equal(status, 200);
  const row = await rowOf(database.pool, body.filename);
  assert.deepEqual([row.storage_key, row.content.equals(photo), row.size], [null, true, photo.length]);
  assert.deepEqual(await bytesOf(await app.get(body.url)), photo);

  assert.deepEqual(await app.upload(picture(10 * MB + 1)).then((answer) => [answer.status, answer.body.error]), [413, "The file is larger than 10 MB."]);
  assert.deepEqual(await app.upload(Buffer.from("<html>")).then((answer) => [answer.status, answer.body.error]), [400, "The file's contents do not match its type."]);
  assert.match((await app.upload(Buffer.from("x"), "text/html", "x.html")).body.error, /^Unsupported file type/);
  const empty = await fetch(`http://127.0.0.1:${app.port}/api/upload`, { method: "POST", body: new FormData() });
  assert.deepEqual([empty.status, (await empty.json()).error], [400, "No file uploaded."]);
  await noTemporaryFiles();
});

test("when too many files are saved in the database at once, the sender is told to try again", async (t) => {
  let release;
  const slow = new Promise((resolve) => { release = resolve; });
  const app = await uploadApp({ execute: async () => { await slow; return [{ affectedRows: 1 }]; } }, { databaseSaves: { atOnce: 1, waiting: 1, waitMs: 5000 } });
  t.after(() => app.close());
  const sent = [app.upload(picture(1000)), app.upload(picture(1000)), app.upload(picture(1000))];
  const refused = await Promise.race(sent);
  assert.deepEqual([refused.status, refused.headers.get("retry-after")], [503, "10"]);
  assert.match(refused.body.error, /try again/);
  release();
  assert.deepEqual((await Promise.all(sent)).map((answer) => answer.status).sort(), [200, 200, 503]);
  await noTemporaryFiles();
});

test("a bucket that fails, does not answer or refuses the key never costs a customer the photo", realDatabase, async (t) => {
  const [database, fake] = await Promise.all([filesDatabase(), startFakeBucket()]);
  const store = createBucket(fake.settings, { answerMs: 200, downloadIdleMs: 200 });
  const app = await uploadApp(database.pool, { store });
  const wrongKey = await uploadApp(database.pool, { store: createBucket({ ...fake.settings, secretAccessKey: "wrong" }) });
  t.after(async () => { await app.close(); await wrongKey.close(); await fake.close(); await database.close(); });
  const [warn, error] = quietly(t, "warn", "error");
  const inBucket = (await app.upload(picture(4 * MB))).body;
  const photo = picture(2 * MB);

  for (const [name, server, mode, reason] of [["fails", app, "broken", /500 InternalError/], ["hangs", app, "hang", /does not answer/], ["refuses", wrongKey, "ok", /403 SignatureDoesNotMatch/]]) {
    fake.mode = mode;
    const lines = warn.mock.callCount();
    const { status, body } = await server.upload(photo);
    assert.equal(status, 200, name);
    const row = await rowOf(database.pool, body.filename);
    assert.deepEqual([row.storage_key, row.content.equals(photo)], [null, true], name);
    assert.deepEqual(await bytesOf(await server.get(body.url)), photo, name);
    assert.equal(warn.mock.callCount(), lines + 1, "one line in the log");
    assert.match(String(warn.mock.calls.at(-1).arguments[0]), reason);
  }

  for (const mode of ["broken", "hang"]) {
    fake.mode = mode;
    const answer = await app.get(inBucket.url);
    assert.deepEqual([answer.status, answer.headers.get("retry-after"), answer.headers.get("cache-control")], [503, "10", "no-store"], mode);
    assert.match((await answer.json()).error, /can't be opened right now/);
  }
  fake.mode = "stall";
  await assert.rejects(app.get(inBucket.url).then(bytesOf), "a file that stops halfway is not passed off as a whole one");
  await until(() => error.mock.calls.some((call) => /download from the bucket stopped/.test(call.arguments[0])), "the log says so");
  fake.mode = "ok";
  assert.equal((await app.get(inBucket.url)).status, 200);
  await noTemporaryFiles();
});

test("when the database does not save the name, the copy in the bucket is removed", async (t) => {
  const fake = await startFakeBucket();
  const app = await uploadApp({ execute: async () => { throw new Error("simulated"); } }, { store: createBucket(fake.settings) });
  t.after(async () => { await app.close(); await fake.close(); });
  quietly(t, "error");
  const { status, body } = await app.upload(picture(1000));
  assert.deepEqual([status, body.error], [500, "Failed to store file in database."]);
  await until(() => fake.requests.at(-1).method === "DELETE" && !fake.objects.size, "the copy is removed");
  await noTemporaryFiles();
});

test("someone who leaves during an upload or a download leaves nothing behind", async (t) => {
  const fake = await startFakeBucket();
  const photo = picture(10 * MB);
  const key = newFileKey();
  const store = createBucket(fake.settings);
  await store.put(key, photo, { size: photo.length, type: "image/jpeg" });
  const saved = [];
  const app = await uploadApp({ execute: async (sql, values) => { if (/^INSERT/.test(sql)) saved.push(values); return [[{ filename: values[0], storage_key: key, mimetype: "image/jpeg", size: photo.length }]]; } }, { store });
  t.after(async () => { await app.close(); await fake.close(); });
  const [error] = quietly(t, "error");

  const upload = http.request({ port: app.port, host: "127.0.0.1", method: "POST", path: "/api/upload", headers: { "content-type": "multipart/form-data; boundary=b", "content-length": 9 * MB } });
  upload.on("error", () => {});
  upload.write('--b\r\nContent-Disposition: form-data; name="file"; filename="a.jpg"\r\nContent-Type: image/jpeg\r\n\r\n');
  upload.write(photo.subarray(0, 2 * MB));
  await until(async () => (await temporaryFiles()).length === 1, "the upload has begun");
  upload.destroy();
  await noTemporaryFiles();
  assert.equal(saved.length, 0);

  const { body } = await app.upload(photo);
  const closed = fake.closedEarly;
  fake.mode = "stall"; // The bucket still has half of the file to send.
  const download = http.get({ port: app.port, host: "127.0.0.1", path: body.url, agent: false });
  const [answer] = await once(download, "response");
  answer.on("error", () => {});
  await once(answer, "data");
  answer.destroy();
  await until(() => fake.closedEarly === closed + 1, "the server stopped reading from the bucket");
  assert.equal(error.mock.callCount(), 0, "leaving is not an error");
});

test("a table made by an earlier version is changed at start-up, and its files still open", realDatabase, async (t) => {
  const photo = picture(MB);
  const database = await filesDatabase(async (pool) => { await pool.query(OLD_TABLE); await addOldFile(pool, "1-old.jpg", photo); });
  const fake = await startFakeBucket();
  const app = await uploadApp(database.pool, { store: createBucket(fake.settings) });
  t.after(async () => { await app.close(); await fake.close(); await database.close(); });
  const [columns] = await database.pool.query("SHOW COLUMNS FROM files WHERE Field IN ('content', 'storage_key')");
  assert.deepEqual(columns.map((column) => [column.Field, column.Type, column.Null]), [["content", "longblob", "YES"], ["storage_key", "varchar(255)", "YES"]]);
  const { signUploadLink } = await import("../services/uploadLinks.js");
  const old = await app.get(signUploadLink("/api/upload/files/1-old.jpg"));
  assert.equal(old.status, 200);
  assert.deepEqual(await bytesOf(old), photo);
  assert.equal(fake.requests.length, 0);
});

test("files:move counts first, moves only what it has checked, and can be stopped and started again", realDatabase, async (t) => {
  const photos = Array.from({ length: 25 }, (_, index) => picture(1000 + index));
  const database = await filesDatabase(async (pool) => {
    await pool.query(OLD_TABLE);
    for (const [index, photo] of photos.entries()) await addOldFile(pool, `${index}-old.jpg`, photo);
  });
  const fake = await startFakeBucket();
  const bucket = createBucket(fake.settings);
  const app = await uploadApp(database.pool, { store: bucket });
  t.after(async () => { await app.close(); await fake.close(); await database.close(); });
  const { pool } = database;
  const lines = [];
  const move = (options) => moveFiles({ pool, bucket, log: (line) => lines.push(line), ...options });
  const left = async () => Number((await pool.query("SELECT COUNT(*) AS n FROM files WHERE content IS NOT NULL AND storage_key IS NULL"))[0][0].n);

  assert.deepEqual(await move(), { found: 25, moved: 0, failed: 0 });
  assert.match(lines[0], /^25 file\(s\) are in the database/);
  assert.deepEqual([await left(), fake.requests.length], [25, 0], "counting changes nothing");

  fake.mode = "corrupt";
  await assert.rejects(move({ apply: true }), /Several files in a row failed/);
  assert.deepEqual([await left(), fake.objects.size], [25, 0], "a wrong copy is thrown away and the file stays");
  fake.mode = "ok";

  let asked = 0;
  assert.deepEqual(await move({ apply: true, shouldStop: () => (asked += 1) > 7 }), { found: 25, moved: 7, failed: 0 });
  assert.deepEqual([await left(), fake.objects.size], [18, 7]);
  // Two runs at once share the rest.
  const [one, two] = await Promise.all([move({ apply: true }), move({ apply: true })]);
  assert.deepEqual([one.moved + two.moved, one.failed + two.failed, await left(), fake.objects.size], [18, 0, 0, 25]);
  assert.deepEqual(await move({ apply: true }), { found: 0, moved: 0, failed: 0 });

  const { signUploadLink } = await import("../services/uploadLinks.js");
  for (const [index, photo] of photos.entries()) {
    const opened = await app.get(signUploadLink(`/api/upload/files/${index}-old.jpg`));
    assert.deepEqual(await bytesOf(opened), photo);
  }
});

test("the files:move command refuses without a bucket, and never touches the database then", () => {
  const { FILE_STORAGE_BUCKET, BUCKET, ...env } = process.env;
  const script = fileURLToPath(new URL("../scripts/move-files.mjs", import.meta.url));
  const run = spawnSync(process.execPath, [script, "--apply"], { cwd: os.tmpdir(), env: { ...env, DB_HOST: "127.0.0.1", DB_PORT: "9" }, encoding: "utf8" });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /No bucket is set/);
  assert.doesNotMatch(run.stderr, /connect/i);
});

test("20 uploads of 10 MB together are not held in memory", realDatabase, async (t) => {
  const [database, fake] = await Promise.all([filesDatabase(), startFakeBucket({ keepBodies: false })]);
  t.after(async () => { await fake.close(); await database.close(); });
  const photo = new Blob([picture(10 * MB - 1)], { type: "image/jpeg" });

  async function measure(env) {
    const child = fork(fileURLToPath(new URL("./helpers/uploadServer.mjs", import.meta.url)), {
      execArgv: ["--expose-gc"], env: { ...process.env, ...env, UPLOAD_TEST_DATABASE: JSON.stringify({ ...database.config, connectionLimit: 20 }) },
    });
    const answer = async () => (await once(child, "message"))[0];
    try {
      const { port } = await answer();
      const send = async () => {
        const form = new FormData();
        form.append("file", photo, "a.jpg");
        const response = await fetch(`http://127.0.0.1:${port}/api/upload`, { method: "POST", body: form });
        await response.arrayBuffer();
        return response.status;
      };
      await send(); // Loads everything a first upload needs.
      child.send("start");
      await answer();
      const statuses = await Promise.all(Array.from({ length: 20 }, send));
      child.send("stop");
      const { before, peak } = await answer();
      return { statuses, before: Math.round(before), peak: Math.round(peak), grew: Math.round(peak - before) };
    } finally {
      child.disconnect();
      await once(child, "exit");
    }
  }

  const bucket = await measure(fake.env);
  const inDatabase = await measure({});
  t.diagnostic(`memory in MB for 200 MB of uploads: bucket ${bucket.before} -> ${bucket.peak}; database ${inDatabase.before} -> ${inDatabase.peak}`);
  assert.deepEqual([new Set(bucket.statuses), new Set(inDatabase.statuses)], [new Set([200]), new Set([200])]);
  assert.equal(fake.objects.size, 21);
  assert.ok(bucket.grew < 120, `the bucket: grew ${bucket.grew} MB`);
});

test("the whole server uses the bucket it is given, and /ready says so without the keys", wholeServer, async (t) => {
  const fake = await startFakeBucket();
  const server = await startLiveServer({ redisDb: 9, env: fake.env });
  t.after(async () => { await server.stop(); await fake.close(); });
  const ready = await server.call("GET", "/ready");
  assert.equal(ready.body.files, "bucket");
  assert.doesNotMatch(JSON.stringify(ready.body), new RegExp(`${fake.settings.secretAccessKey}|${fake.settings.accessKeyId}|${fake.port}`));
  const photo = picture(MB);
  const form = new FormData();
  form.append("file", new Blob([photo], { type: "image/jpeg" }), "tyre.jpg");
  const sent = await (await fetch(`${server.url}/api/upload`, { method: "POST", body: form })).json();
  const [[row]] = await server.pool.query("SELECT content, storage_key FROM files WHERE filename = ?", [sent.filename]);
  assert.equal(row.content, null);
  assert.ok(fake.objects.has(`/files/${row.storage_key}`));
  assert.deepEqual(await bytesOf(await fetch(server.url + sent.url)), photo);
});

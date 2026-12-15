import assert from "node:assert/strict";
import test from "node:test";
import express from "express";
import jwt from "jsonwebtoken";
import { signUploadLinksInJson, signUploadLink } from "../services/uploadLinks.js";
import { backfillFileOwners, fileOwnershipGuard, filesNotUsableBy, uploadFilenames } from "../services/uploadOwnership.js";

// Fix #36: every response signs any text that is exactly an upload path, so someone who learned
// another file's name could put it in a field of their own (their name, a request) and get a
// working link. Uploads now have an owner, and requests may only send in files they own.

process.env.JWT_SECRET = "synthetic-upload-owner-secret";
const ALICE = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const BOB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const TECH = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const token = (claims) => jwt.sign(claims, process.env.JWT_SECRET);
const as = { alice: token({ userId: ALICE, role: "user" }), bob: token({ userId: BOB, role: "user" }),
  tech: token({ id: TECH, role: "technician", type: "technician" }), admin: token({ id: "ad", userId: "ad", role: "admin" }) };

// The files table: owner and whether it was uploaded within the last day.
function filesTable(rows) {
  const files = new Map(rows.map((row) => [row.filename, { owner_type: null, owner_id: null, recent: 1, ...row }]));
  const claims = [];
  const query = async (sql, args = []) => {
    if (/^SELECT filename, owner_type/.test(sql)) return [args.filter((name) => files.has(name)).map((name) => ({ ...files.get(name) }))];
    if (/^UPDATE files SET owner_type = \?, owner_id = \? WHERE filename = \?/.test(sql)) {
      const file = files.get(args[2]);
      if (file && (file.owner_id == null || file.owner_type === "admin")) Object.assign(file, { owner_type: args[0], owner_id: args[1] });
      claims.push(args);
      return [{ affectedRows: 1 }];
    }
    throw new Error(`Unexpected SQL: ${sql}`);
  };
  return { files, claims, pool: { query } };
}

test("upload paths are found in any shape: stored, signed, absolute, nested", () => {
  const signed = signUploadLink("/api/upload/files/b.png", { secret: "s" });
  assert.deepEqual(uploadFilenames({ name: "/api/upload/files/a.png", deep: [{ url: signed }],
    full: "https://api.example.invalid/api/upload/files/c.pdf", text: "see /api/upload/files/d.png", n: 3 }).sort(), ["a.png", "b.png", "c.pdf"]);
});

test("who may send in which file", async () => {
  const table = filesTable([
    { filename: "alice.png", owner_type: "user", owner_id: ALICE },
    { filename: "fresh-signed-out.png" },
    { filename: "old-signed-out.png", recent: 0 },
    { filename: "for-tech-by-admin.png", owner_type: "admin", owner_id: "ad" },
  ]);
  const user = (id) => ({ role: "user", id });
  assert.deepEqual(await filesNotUsableBy(table.pool, ["alice.png"], user(ALICE)), [], "your own file");
  assert.deepEqual(await filesNotUsableBy(table.pool, ["alice.png"], user(BOB)), ["alice.png"], "someone else's");
  assert.deepEqual(await filesNotUsableBy(table.pool, ["alice.png"], null), ["alice.png"], "signed out");
  assert.deepEqual(await filesNotUsableBy(table.pool, ["alice.png", "old-signed-out.png"], { role: "admin", id: "ad" }), [], "admins may");
  assert.deepEqual(await filesNotUsableBy(table.pool, ["missing.png"], user(BOB)), [], "no such file: nothing to see");
  assert.deepEqual(await filesNotUsableBy(table.pool, ["old-signed-out.png"], user(BOB)), ["old-signed-out.png"], "an old file nobody claimed");
  assert.deepEqual(await filesNotUsableBy(table.pool, ["old-signed-out.png"], user(BOB), { ownersKnown: false }), [],
    "until owners of existing files are worked out, old files still work");

  assert.deepEqual(await filesNotUsableBy(table.pool, ["fresh-signed-out.png"], null), [], "a technician signing up");
  assert.equal(table.files.get("fresh-signed-out.png").owner_id, null, "signed out claims nothing");
  assert.deepEqual(await filesNotUsableBy(table.pool, ["fresh-signed-out.png"], user(ALICE)), []);
  assert.equal(table.files.get("fresh-signed-out.png").owner_id, ALICE, "the first account to use it claims it");
  assert.deepEqual(await filesNotUsableBy(table.pool, ["fresh-signed-out.png"], user(BOB)), ["fresh-signed-out.png"], "then it's hers");

  assert.deepEqual(await filesNotUsableBy(table.pool, ["for-tech-by-admin.png"], { role: "technician", id: TECH }), []);
  assert.equal(table.files.get("for-tech-by-admin.png").owner_id, TECH, "a file an admin uploaded for a technician becomes theirs");
});

async function withApp(table, body) {
  const app = express();
  app.use(signUploadLinksInJson({ secret: process.env.JWT_SECRET }));
  app.use(express.json());
  app.use(fileOwnershipGuard({ getPool: async () => table.pool, backfilled: () => true }));
  // Like a profile update: whatever is saved comes back in the response.
  app.patch("/me", (req, res) => res.json({ saved: req.body }));
  const server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  const send = (who, saved) => fetch(`http://127.0.0.1:${server.address().port}/me`, { method: "PATCH",
    headers: { "content-type": "application/json", ...(who ? { authorization: `Bearer ${as[who]}` } : {}) }, body: JSON.stringify(saved) })
    .then(async (res) => ({ status: res.status, body: await res.json() }));
  try { await body(send); } finally { await new Promise((resolve) => server.close(resolve)); }
}

test("putting someone else's file path in your own name gets no link to it", () =>
  withApp(filesTable([{ filename: "alice-id-card.png", owner_type: "user", owner_id: ALICE }]), async (send) => {
    const stolen = await send("bob", { full_name: "/api/upload/files/alice-id-card.png" });
    assert.equal(stolen.status, 400);
    assert.equal(stolen.body.code, "file_not_yours");
    assert.doesNotMatch(JSON.stringify(stolen.body), /alice-id-card/);

    const own = await send("alice", { attachments: [{ url: "/api/upload/files/alice-id-card.png" }] });
    assert.equal(own.status, 200);
    assert.match(own.body.saved.attachments[0].url, /alice-id-card\.png\?exp=\d+&sig=/, "the owner's own file still works");

    const ordinary = await send("bob", { full_name: "Bob" });
    assert.equal(ordinary.status, 200, "requests without files are untouched");
  }));

test("if the owner check can't run, the request waits instead of going through", async () => {
  const broken = { pool: { query: async () => { throw new Error("database down"); } } };
  const error = console.error;
  console.error = () => {};
  try {
    await withApp(broken, async (send) => {
      assert.equal((await send("bob", { photo: "/api/upload/files/x.png" })).status, 503);
      assert.equal((await send("bob", { name: "Bob" })).status, 200);
    });
  } finally { console.error = error; }
});

test("existing files get their owner from the records that use them", async () => {
  const updates = [];
  const pool = { query: async (sql, args = []) => {
    if (/FROM technicians/.test(sql)) return [[{ id: TECH, documents: JSON.stringify({ garage_front: "/api/upload/files/garage.png", profile_photo: "" }),
      resume_url: "/api/upload/files/resume.pdf" }]];
    if (/FROM service_requests/.test(sql)) return [[{ id: "r1", user_id: ALICE, request_details_json: JSON.stringify({ attachments: [{ type: "image", url: "/api/upload/files/flat.jpg" }] }) }]];
    if (/FROM request_attachments/.test(sql)) return [[{ file_url: "/api/upload/files/old.jpg", user_id: BOB }]];
    if (/^UPDATE files/.test(sql)) { updates.push(args); return [{ affectedRows: args.length - 2 }]; }
    throw new Error(`Unexpected SQL: ${sql}`);
  } };
  assert.equal(await backfillFileOwners(pool), 4);
  assert.deepEqual(updates, [["technician", TECH, "garage.png", "resume.pdf"], ["user", ALICE, "flat.jpg"], ["user", BOB, "old.jpg"]]);
});

test("the server records upload owners and checks every request", async () => {
  const { readFileSync } = await import("node:fs");
  const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
  assert.match(read("../routes/upload.js"), /INSERT INTO files \(filename, content, mimetype, size, owner_type, owner_id\)/);
  const index = read("../index.js");
  assert.ok(index.indexOf("app.use(fileOwnershipGuard())") > index.indexOf('app.use(express.json('), "after the body is parsed");
  assert.ok(index.indexOf("app.use(fileOwnershipGuard())") < index.indexOf('app.use("/api/upload", uploadRouter)'), "before the routes");
  assert.match(index, /startFileOwnerMaintenance\(\);/);
});

// Real MySQL (CI only): the claim window and the claim itself.
test("real DB: a fresh signed-out upload is claimed by its first user; an old one is refused",
  { skip: process.env.APP_ANALYTICS_TEST_DB !== "1" }, async () => {
    const [{ createDisposableDatabase }, { TABLES }, { randomUUID }] = await Promise.all([
      import("./helpers/appAnalyticsDatabase.mjs"), import("../models/schema/index.js"), import("node:crypto")]);
    const db = await createDisposableDatabase();
    try {
      await db.pool.query(TABLES.files);
      const file = (name, age) => db.pool.query(
        `INSERT INTO files (id, filename, content, mimetype, size, created_at) VALUES (?, ?, 'x', 'image/png', 1, NOW() - INTERVAL ${age})`,
        [randomUUID(), name]);
      await file("fresh.png", "1 HOUR");
      await file("old.png", "2 DAY");
      const alice = { role: "user", id: ALICE };
      assert.deepEqual(await filesNotUsableBy(db.pool, ["fresh.png", "old.png"], alice), ["old.png"]);
      const [[row]] = await db.pool.query("SELECT owner_type, owner_id FROM files WHERE filename = 'fresh.png'");
      assert.deepEqual({ ...row }, { owner_type: "user", owner_id: ALICE });
      assert.deepEqual(await filesNotUsableBy(db.pool, ["fresh.png"], { role: "user", id: BOB }), ["fresh.png"]);
    } finally { await db.close(); }
  });

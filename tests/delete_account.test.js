import assert from "node:assert/strict";
import { test } from "node:test";
import { AccountDeletionRefused, createAccountDeletion } from "../services/accountDeletion.js";
import { TABLES } from "../models/schema/index.js";

// T-44: "Delete my account" only opened the contact page. What the database keeps is in accounts_and_money_live.test.js.

const ID = "00000000-0000-4000-8000-000000000001";
function setup({ user = {}, open = [], files = [], removeFails = false } = {}) {
  const row = { id: ID, full_name: "Asha", email: "Asha@Example.test", password_hash: "stored", auth_version: 3, role: "user", status: "approved", ...user };
  const log = { sql: [], mails: [], signedOut: [], removed: [], errors: [], committed: 0, rolledBack: 0 };
  const query = async (sql, params) => {
    log.sql.push(sql.replace(/\s+/g, " ").trim());
    if (/FROM users WHERE id/.test(sql)) return [user === null ? [] : [row]];
    if (/AS is_over/.test(sql)) return [open];
    if (/SELECT id, request_details_json/.test(sql)) return [[{ id: "r1", request_details_json: { answers: [{ id: "roll", value: "yes", label: "It rolls" }], plate: "TN 37 AB 1234", note: "Blue gate", attachments: [{ type: "photo", url: "/api/upload/files/a.jpg" }] } }]];
    if (/SET request_details_json = \?/.test(sql)) log.details = JSON.parse(params[0]);
    if (/SELECT storage_key FROM files/.test(sql)) return [files.map((storage_key) => ({ storage_key }))];
    if (/voice_learning/.test(sql)) throw Object.assign(new Error("no such table"), { code: "ER_NO_SUCH_TABLE", errno: 1146 });
    return [[], params];
  };
  const conn = { query, execute: query, beginTransaction: async () => {}, commit: async () => { log.committed += 1; }, rollback: async () => { log.rolledBack += 1; }, release() {} };
  const deleteAccount = createAccountDeletion({
    getPool: async () => ({ query, getConnection: async () => conn }),
    compare: async (password, hash) => password === "right" && hash === "stored",
    sendMail: async (mail) => { log.mails.push(mail); },
    bucket: () => ({ remove: async (key) => { if (removeFails) throw new Error("storage is down"); log.removed.push(key); } }),
    revokeSessions: async (...who) => { log.signedOut.push(who); },
    onError: (what) => log.errors.push(what),
  });
  const refused = async (body, code) => {
    await assert.rejects(deleteAccount({ userId: ID, ...body }), (error) => error instanceof AccountDeletionRefused && error.code === code);
    assert.equal(log.committed, 0);
    assert.ok(!log.sql.some((sql) => /^(DELETE|UPDATE)/.test(sql)), "nothing was changed");
  };
  return { log, deleteAccount, refused };
}

test("a password account needs its password; without one, the typed word", async () => {
  await setup().refused({}, "PASSWORD_REQUIRED");
  await setup().refused({ confirm: "DELETE" }, "PASSWORD_REQUIRED");
  await setup().refused({ password: "wrong" }, "WRONG_PASSWORD");
  await setup({ user: { password_hash: null } }).refused({ password: "right" }, "CONFIRM_REQUIRED");
  const google = setup({ user: { password_hash: null } });
  assert.deepEqual(await google.deleteAccount({ userId: ID, confirm: " delete " }), { deleted: true });
});

test("not while a request is open or not paid, and never the admin's account", async () => {
  await setup({ open: [{ is_over: 1 }, { is_over: 0 }] }).refused({ password: "right" }, "BOOKING_OPEN");
  await setup({ open: [{ is_over: 1 }] }).refused({ password: "right" }, "PAYMENT_OPEN");
  await setup({ user: { role: "admin" } }).refused({ password: "right" }, "NOT_A_CUSTOMER");
  await setup({ user: { status: "deleted" } }).refused({ confirm: "DELETE" }, "NOT_FOUND");
});

test("the person is forgotten, signed out everywhere and told by email", async () => {
  const { log, deleteAccount } = setup({ files: ["uploads/a", null, "uploads/b"] });
  await deleteAccount({ userId: ID, password: "right" });
  assert.equal(log.committed, 1);
  assert.deepEqual(log.signedOut, [["user", ID]]);
  assert.deepEqual(log.removed, ["uploads/a", "uploads/b"]);
  assert.deepEqual(log.mails.map((mail) => mail.to), ["Asha@Example.test"]);
  assert.match(log.mails[0].subject, /deleted/);
  assert.deepEqual([log.details.answers[0].value, log.details.plate, log.details.note, log.details.attachments], ["yes", "", "", []]);
  const kept = ["payments", "invoices", "payment_refunds", "account_payment_orders", "service_requests"];
  for (const table of kept) assert.ok(!log.sql.some((sql) => sql.startsWith(`DELETE FROM ${table} `)), `${table} must stay for the books`);
});

test("a problem after the account is gone is logged, not shown as a failure", async () => {
  const { log, deleteAccount } = setup({ files: ["uploads/a"], removeFails: true });
  assert.deepEqual(await deleteAccount({ userId: ID, password: "right" }), { deleted: true });
  assert.deepEqual(log.errors, ["a file was not removed from storage"]);
});

test("every table that holds something about a customer is dealt with", async () => {
  const { log, deleteAccount } = setup();
  await deleteAccount({ userId: ID, password: "right" });
  const touched = log.sql.join("\n");
  // Kept on purpose: they no longer lead to a person once the account row is empty.
  const kept = new Set(["payments", "invoices", "account_payment_orders", "reviews"]);
  for (const [table, sql] of Object.entries(TABLES)) {
    if (kept.has(table) || !/^\s*(user_id|user_email)\s/m.test(sql)) continue;
    assert.match(touched, new RegExp(`(DELETE FROM|UPDATE) ${table}\\b`), `${table} has customer data that account deletion leaves behind`);
  }
});

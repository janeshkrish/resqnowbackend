import assert from "node:assert/strict";
import { after, beforeEach, mock, test } from "node:test";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import mysql from "mysql2/promise";
import * as db from "../db.js";
import techniciansRouter from "../routes/technicians.js";
import adminRouter from "../routes/admin.js";
import EmailTemplate from "../models/EmailTemplate.js";
import { byLoginPreference, loginPhone, technicianLoginAccount } from "../services/technicianLoginPhone.js";

// Technicians log in with their primary mobile number and their password.
process.env.DB_HOST = "simulated.invalid";
process.env.DB_MIGRATION_MODE = "off";
process.env.DB_USER = "simulated";
process.env.DB_PASSWORD = "simulated";
process.env.DB_NAME = "simulated";
process.env.JWT_SECRET = "simulated-jwt-secret";
delete process.env.ADMIN_EMAIL;

let state;
const clone = (value) => JSON.parse(JSON.stringify(value));
const HASH = bcrypt.hashSync("right-password", 4);
const OTHER_HASH = bcrypt.hashSync("other-password", 4);

async function query(sql, params = []) {
  if (sql === "SELECT 1") return [[{ result: 1 }]];
  if (/FROM email_templates/.test(sql)) return [[{ enabled: 0, is_enabled: 0 }]];
  if (/FROM technician_fleet_vehicles/.test(sql)) return [[]];
  if (/FROM technicians/.test(sql)) {
    // What MySQL answers: the last ten digits of the stored primary number.
    if (/WHERE RIGHT\(REPLACE\(/.test(sql)) {
      state.phoneSql = sql;
      return [clone(state.technicians.filter((row) => String(row.phone ?? "").replace(/[ \-().+]/g, "").slice(-10) === params[0]))];
    }
    if (/WHERE email = \? AND id/.test(sql)) return [state.technicians.filter((row) => row.email === params[0] && String(row.id) !== String(params[1]))];
    if (/WHERE email =/.test(sql)) return [clone(state.technicians.filter((row) => row.email === params[0]))];
    if (/WHERE id =/.test(sql)) return [clone(state.technicians.filter((row) => String(row.id) === String(params[0])))];
  }
  throw new Error(`Unexpected query: ${sql}`);
}

async function execute(sql, params = []) {
  if (/^\s*SELECT/i.test(sql)) return query(sql, params);
  if (/INSERT INTO technicians\s*\(/.test(sql)) {
    const columns = sql.match(/INSERT INTO technicians\s*\(([^)]*)\)/s)[1].split(",").map((column) => column.trim());
    state.technicians.push({ id: params[0], ...Object.fromEntries(columns.map((column, index) => [column, params[index]])) });
    return [{ insertId: 0, affectedRows: 1 }];
  }
  if (/UPDATE technicians\s+SET/.test(sql)) {
    const row = state.technicians.find((item) => String(item.id) === String(params.at(-1)));
    const fields = [...sql.matchAll(/([a-z_]+)\s*=\s*\?/g)].map((match) => match[1]);
    if (row) fields.forEach((field, index) => { row[field] = params[index]; });
    return [{ affectedRows: 1 }];
  }
  return [{ affectedRows: 1 }];
}

const pool = { query, execute, end: async () => {}, getConnection: async () => ({
  query, execute, beginTransaction: async () => {}, commit: async () => {}, rollback: async () => { state.rollbacks++; }, release: () => {},
}) };
const driverMock = mock.method(mysql, "createPool", () => pool);
const emailTemplateMock = mock.method(EmailTemplate, "findOne", async () => null);
beforeEach(() => { state = { technicians: [], rollbacks: 0, phoneSql: "" }; });
after(async () => { await db.closePool(); driverMock.mock.restore(); emailTemplateMock.mock.restore(); });

function handler(path, method, router = techniciansRouter) {
  const route = router.stack.find((layer) => layer.route?.path === path && layer.route.methods[method]);
  assert.ok(route, `Missing route ${method} ${path}`);
  return route.route.stack.at(-1).handle;
}
async function call(path, method, req, router) {
  const res = { statusCode: 200, body: null, headers: {}, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; },
    set(name, value) { this.headers[name] = value; return this; } };
  await handler(path, method, router)({ get: () => "", query: {}, params: {}, ...req }, res);
  return res;
}
const login = (body) => call("/login", "post", { body });
const arun = (extra = {}) => ({ id: "7", name: "Arun", email: "arun@example.test", phone: "+91 98431 22760", alternate_phone: "9000000001",
  password_hash: HASH, status: "approved", auth_version: 0, ...extra });
const signup = (extra = {}) => ({ name: "PV Towing", proprietor_name: "Prakash", phone: "98431 22760", email: "", password: "",
  specialties: ["flat-tire"], vehicle_types: { car: true }, ...extra });

test("a number is the same however it is written", () => {
  for (const written of ["9843122760", "+91 98431 22760", "91-98431-22760", "098431 22760", "0091 98431 22760", "(98431) 22760", " 98431.22760 ", 9843122760]) {
    assert.equal(loginPhone(written), "9843122760", String(written));
  }
  for (const bad of ["", null, undefined, "98431", "arun@example.test", "98431 22760 / 98431 22761", {}, ["9843122760"], "1".repeat(16)]) {
    assert.equal(loginPhone(bad), "", String(bad));
  }
  assert.equal(loginPhone("9112345678"), "9112345678", "a ten-digit number starting with 91 keeps its 91");
});

test("logs in with the primary number and password, however the number was stored or typed", async () => {
  for (const stored of ["9843122760", "+91 98431 22760", "098431-22760"]) {
    for (const typed of ["9843122760", "+919843122760", "09843122760"]) {
      state.technicians = [arun({ phone: stored })];
      const res = await login({ phone: typed, password: "right-password" });
      assert.equal(res.statusCode, 200, `${stored} / ${typed}: ${JSON.stringify(res.body)}`);
      assert.equal(String(res.body.technician.id), "7");
      assert.ok(res.body.token);
    }
  }
  assert.match(state.phoneSql, /REPLACE\(phone/);
});

test("someone who never gave an email can log in", async () => {
  state.technicians = [arun({ email: "unclaimed-1@resqnow.invalid" })];
  assert.equal((await login({ phone: "9843122760", password: "right-password" })).statusCode, 200);
});

test("a wrong password, an unknown number and the secondary number all get the same answer", async () => {
  state.technicians = [arun()];
  const answers = [];
  for (const body of [
    { phone: "9843122760", password: "wrong" },
    { phone: "9999999999", password: "right-password" },
    { phone: "9000000001", password: "right-password" },
  ]) answers.push(await login(body));
  for (const res of answers) {
    assert.equal(res.statusCode, 401);
    assert.deepEqual(res.body, { error: "Incorrect mobile number or password. Please try again." });
  }
});

test("an account without a password can never be opened", async () => {
  state.technicians = [arun({ password_hash: null })];
  for (const password of ["", "null", " "]) assert.ok([400, 401].includes((await login({ phone: "9843122760", password })).statusCode));
});

test("an empty or unreadable number is asked for, and never falls back to the email", async () => {
  state.technicians = [arun()];
  for (const body of [{ password: "right-password" }, { phone: "98431", password: "right-password" }, { phone: "9843122760" },
    { phone: "abc", email: "arun@example.test", password: "right-password" }, { phone: { a: 1 }, password: "right-password" }]) {
    assert.equal((await login(body)).statusCode, 400, JSON.stringify(body));
  }
});

test("waiting for approval and rejected are still told apart", async () => {
  state.technicians = [arun({ status: "pending" })];
  const pending = await login({ phone: "9843122760", password: "right-password" });
  assert.equal(pending.statusCode, 403);
  assert.equal(pending.body.status, "pending_approval");
  state.technicians = [arun({ status: "rejected" })];
  assert.equal((await login({ phone: "9843122760", password: "right-password" })).body.status, "rejected");
});

test("old records sharing a number: the password decides whose account opens", async () => {
  state.technicians = [arun(), arun({ id: "8", email: "b@example.test", password_hash: OTHER_HASH })];
  assert.equal(String((await login({ phone: "9843122760", password: "other-password" })).body.technician.id), "8");
  assert.equal(String((await login({ phone: "9843122760", password: "right-password" })).body.technician.id), "7");
});

test("old records sharing a number and a password: approved first, then the one used last", () => {
  const order = (...rows) => rows.sort(byLoginPreference).map((row) => row.id);
  assert.deepEqual(order({ id: "1", status: "rejected" }, { id: "2", status: "pending" }, { id: "3", status: "approved" }), ["3", "2", "1"]);
  assert.deepEqual(order({ id: "1", status: "approved", last_login_at: "2026-01-01" }, { id: "2", status: "approved", last_login_at: "2026-11-01" }), ["2", "1"]);
});

test("apps installed before mobile login can still log in with the email", async () => {
  state.technicians = [arun()];
  assert.equal((await login({ email: " Arun@Example.test ", password: "right-password" })).statusCode, 200);
  const wrong = await login({ email: "arun@example.test", password: "wrong" });
  assert.equal(wrong.statusCode, 401);
  assert.match(wrong.body.error, /email or password/);
});

test("attempts are counted per number, however it is written", () => {
  const account = (body) => technicianLoginAccount({ body });
  assert.equal(account({ phone: "+91 98431 22760" }), account({ phone: "098431-22760" }));
  assert.equal(account({ phone: "9843122760", email: "another@example.test" }), account({ phone: "9843122760" }));
  assert.equal(account({ email: "arun@example.test" }), "arun@example.test");
  assert.equal(technicianLoginAccount({}), undefined);
});

test("sign-up and the admin form refuse a primary number another technician has", async () => {
  state.technicians = [arun()];
  for (const path of ["/register", "/create"]) {
    const res = await call(path, "post", { body: signup({ password: "right-password" }) });
    assert.equal(res.statusCode, 409, path);
    assert.equal(res.body.error, "This mobile number is already registered.");
  }
  assert.equal(state.technicians.length, 1);
});

test("a secondary number, or a rejected application, does not hold a number", async () => {
  state.technicians = [arun({ phone: "9000000009", alternate_phone: "9843122760" }), arun({ id: "8", email: "r@example.test", status: "rejected" })];
  const res = await call("/create", "post", { body: signup() });
  assert.equal(res.statusCode, 201, JSON.stringify(res.body));
});

test("signing up needs a password; an admin can add a technician and set it later", async () => {
  for (const password of ["", undefined, null, "short"]) {
    const res = await call("/register", "post", { body: signup({ password }) });
    assert.equal(res.statusCode, 400, String(password));
    assert.match(res.body.error, /password/i);
  }
  assert.equal(state.technicians.length, 0);
  assert.equal((await call("/create", "post", { body: signup() })).statusCode, 201);
});

test("someone who signs up without an email logs in with the number once approved", async () => {
  assert.equal((await call("/register", "post", { body: signup({ password: "right-password" }) })).statusCode, 201);
  Object.assign(state.technicians[0], { id: "9", status: "approved" });
  assert.equal((await login({ phone: "+91 9843122760", password: "right-password" })).statusCode, 200);
});

test("a technician can change their number, but not to another's or to one nobody can log in with", async () => {
  state.technicians = [arun(), arun({ id: "8", email: "b@example.test", phone: "9777777777" })];
  const save = (phone) => call("/me/profile", "patch", { technicianId: "7", body: { phone, name: "Arun" } });
  const taken = await save("97777 77777");
  assert.deepEqual([taken.statusCode, taken.body.code], [409, "phone_taken"]);
  const bad = await save("12345");
  assert.deepEqual([bad.statusCode, bad.body.code], [400, "phone_invalid"]);
  assert.equal(state.technicians[0].phone, "+91 98431 22760");
  assert.equal((await save("9843122760")).statusCode, 200, "the same number written differently");
  assert.equal((await save("9666666666")).statusCode, 200);
  assert.equal((await login({ phone: "9843122760", password: "right-password" })).statusCode, 401);
  assert.equal((await login({ phone: "9666666666", password: "right-password" })).statusCode, 200);
});

test("old records that share a number can still save the rest of their profile", async () => {
  state.technicians = [arun(), arun({ id: "8", email: "b@example.test" })];
  assert.equal((await call("/me/profile", "patch", { technicianId: "7", body: { phone: "+91 98431 22760", name: "Arun K" } })).statusCode, 200);
  assert.equal((await call("/:id/profile", "put", { params: { id: "7" }, body: signup({ name: "Arun K" }) })).statusCode, 200);
});

test("an admin cannot move a technician to another technician's number, from any of the edit screens", async () => {
  state.technicians = [arun(), arun({ id: "8", email: "b@example.test", phone: "9777777777" })];
  const full = await call("/:id/profile", "put", { params: { id: "7" }, body: signup({ phone: "9777777777" }) });
  assert.equal(full.statusCode, 409);
  const short = await call("/technicians/:id", "put", { params: { id: "7" }, body: { name: "Arun", email: "arun@example.test", phone: "9777777777" } }, adminRouter);
  assert.equal(short.statusCode, 409);
  assert.equal(state.technicians[0].phone, "+91 98431 22760");
});

test("a temporary password from the office: only to choose their own, and only for a day", async () => {
  const soon = new Date(Date.now() + 3600e3);
  state.technicians = [arun({ password_must_change: 1, password_temp_expires_at: soon, proprietor_name: "Arun Kumar" })];
  // Apps from before this change cannot show the new-password screen: they are told where to go.
  const old = await login({ phone: "9843122760", password: "right-password" });
  assert.equal(old.statusCode, 403);
  assert.equal(old.body.status, "password_change_required");
  assert.match(old.body.error, /resqnow\.org\/technician\/login/);
  assert.equal(old.body.token, undefined);

  const res = await login({ phone: "9843122760", password: "right-password", canChooseNewPassword: true });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.mustChangePassword, true);
  assert.equal(res.body.name, "Arun Kumar");
  assert.equal(res.body.technician, undefined, "nothing about the account until the password is chosen");
  assert.equal(jwt.decode(res.body.token).pwc, 1);
  assert.equal(res.headers["Cache-Control"], "no-store");

  state.technicians = [arun({ password_must_change: 1, password_temp_expires_at: new Date(Date.now() - 1000) })];
  const expired = await login({ phone: "9843122760", password: "right-password", canChooseNewPassword: true });
  assert.equal(expired.statusCode, 401);
  assert.equal(expired.body.status, "temporary_expired");
  // A wrong password is still just wrong, whatever kind the right one is.
  assert.equal((await login({ phone: "9843122760", password: "nope", canChooseNewPassword: true })).body.status, undefined);
});

test("an ordinary login is a full login", async () => {
  state.technicians = [arun()];
  const res = await login({ phone: "9843122760", password: "right-password", canChooseNewPassword: true });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.mustChangePassword, undefined);
  assert.equal(jwt.decode(res.body.token).pwc, undefined);
});

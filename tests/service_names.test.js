import assert from "node:assert/strict";
import { after, beforeEach, mock, test } from "node:test";
import mysql from "mysql2/promise";

// T-88: adding a service that exists answered "Internal server error".

Object.assign(process.env, { DB_HOST: "simulated.invalid", DB_MIGRATION_MODE: "off", DB_USER: "simulated", DB_PASSWORD: "simulated", DB_NAME: "simulated" });
let services = [];
let race = false;
const query = async (sql, params = []) => {
  if (/SELECT id FROM service_master WHERE/.test(sql)) {
    return [race ? [] : services.filter((row) => row.service_name.toLowerCase() === params[0].toLowerCase() || row.service_slug === params[1]).map(({ id }) => ({ id }))];
  }
  if (/INSERT INTO service_master/.test(sql)) {
    const [service_name, service_slug] = params.slice(-5);
    if (services.some((row) => row.service_slug === service_slug)) throw Object.assign(new Error("Duplicate entry 'x' for key 'service_slug'"), { code: "ER_DUP_ENTRY", errno: 1062 });
    services.push({ id: `s${services.length + 1}`, service_name, service_slug });
    return [{ insertId: `s${services.length}`, affectedRows: 1 }];
  }
  if (/UPDATE service_master/.test(sql)) { services.find((row) => row.id === params.at(-1)).service_name = params[0]; return [{ affectedRows: 1 }]; }
  return [[]];
};
const connection = { query, execute: query, beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {}, release() {} };
const driver = mock.method(mysql, "createPool", () => ({ query, execute: query, end: async () => {}, getConnection: async () => connection }));
const db = await import("../db.js");
const { createService, updateService } = await import("../controllers/adminServicesController.js");
after(async () => { await db.closePool(); driver.mock.restore(); });
beforeEach(() => { services = [{ id: "s1", service_name: "Flat Tyre", service_slug: "flat_tyre" }, { id: "s2", service_name: "Towing", service_slug: "towing" }]; race = false; });

async function call(handler, body, id) {
  const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(data) { this.body = data; return this; } };
  await handler({ body, params: { id } }, res);
  return [res.statusCode, res.body];
}

test("a service that already exists gets a clear answer, however it is typed", async () => {
  for (const service_name of ["Towing", " towing ", "TOWING", "flat  tyre"]) {
    assert.deepEqual(await call(createService, { service_name }), [409, { error: "This service already exists." }], service_name);
  }
  assert.equal(services.length, 2);
});

test("two admins adding it at the same moment: one gets it, the other the same clear answer", async () => {
  race = true;
  assert.deepEqual(await call(createService, { service_name: "Towing" }), [409, { error: "This service already exists." }]);
});

test("a name is needed; a new one is saved tidy", async () => {
  for (const service_name of [undefined, "", "   ", 7]) assert.deepEqual(await call(createService, { service_name }), [400, { error: "Enter the service name." }]);
  const [status, saved] = await call(createService, { service_name: "  Key   Making " });
  assert.deepEqual([status, saved.service_name, saved.service_slug], [200, "Key Making", "key_making"]);
});

test("a service cannot be renamed to another one, but can keep or change its own name", async () => {
  assert.equal((await call(updateService, { service_name: "Towing" }, "s1"))[0], 409);
  assert.equal((await call(updateService, { service_name: "Flat Tyre", active: false }, "s1"))[0], 200);
  assert.equal((await call(updateService, { service_name: "Puncture" }, "s1"))[0], 200);
  assert.equal((await call(updateService, {}, "s1"))[0], 400);
});

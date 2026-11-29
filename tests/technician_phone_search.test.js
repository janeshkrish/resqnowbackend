import assert from "node:assert/strict";
import { test } from "node:test";
import { findTechniciansByPhone, isTechnicianPhoneTaken } from "../services/technicianLoginPhone.js";

// Real MySQL (CI): a mistake in the number search would make every technician log in fail. This lives apart from
// technician_phone_login.test.js, which replaces the database driver for the whole file.
test("real DB: finds a primary number however it was stored", { skip: process.env.APP_ANALYTICS_TEST_DB !== "1" }, async () => {
  const { createDisposableDatabase } = await import("./helpers/appAnalyticsDatabase.mjs");
  const database = await createDisposableDatabase();
  try {
    await database.pool.query("ALTER TABLE technicians ADD COLUMN phone VARCHAR(50), ADD COLUMN alternate_phone VARCHAR(50), ADD COLUMN status VARCHAR(20)");
    await database.pool.query("INSERT INTO technicians (id, phone, alternate_phone, status) VALUES ('1', '+91 98431 22760', NULL, 'approved'), ('2', '(098431) 22-760', NULL, 'rejected'), ('3', '9000000001', '9843122760', 'approved'), ('4', NULL, NULL, 'approved'), ('5', '1 984 312 2760', NULL, 'approved')");
    const found = await findTechniciansByPhone(database.pool, "9843122760", "id, phone");
    assert.deepEqual(found.map((row) => row.id).sort(), ["1", "2"]);
    assert.equal(await isTechnicianPhoneTaken(database.pool, "09843122760"), true);
    assert.equal(await isTechnicianPhoneTaken(database.pool, "09843122760", "1"), false, "a rejected application does not hold the number");
  } finally {
    await database.close();
  }
});

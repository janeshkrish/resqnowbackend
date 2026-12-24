import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { redisUrl, startLiveServer } from "./helpers/liveServer.mjs";

// Batches 3 and 4 on the real server and a real database: deleting accounts, closing jobs, messages to
// technicians, approving a garage, and the admin's name on everything they do.

test("accounts, closed jobs and messages on a real database",
  { skip: !redisUrl && "needs DISPATCH_TEST_REDIS_URL", timeout: 180_000 }, async (t) => {
    const server = await startLiveServer({ redisDb: 10 });
    const { pool } = server;
    const add = async (table, row) => { const id = randomUUID(); await pool.query(`INSERT INTO ${table} SET ?`, [{ id, ...row }]); return id; };
    const one = async (sql, params) => (await pool.query(sql, params))[0][0];
    const count = async (table, where, params) => Number((await one(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`, params)).n);
    const addJob = (customer, fields = {}) => add("service_requests", { user_id: customer.id, service_type: "car-flat-tire", vehicle_type: "car", address: "12 Blue Gate Street",
      location_lat: 11.016812, location_lng: 76.955834, contact_name: "Asha", contact_phone: "9000000001", status: "completed", payment_status: "completed", amount: 420, ...fields });
    try {
      const admin = await server.login("/api/admin/login", { email: "admin@example.invalid" });
      const asAdmin = (method, route, body) => server.call(method, route, { token: admin, body });

      await t.test("a customer deletes their account: the person goes, the bills stay", async () => {
        const customer = await server.addCustomer({ full_name: "Asha", phone_e164: "+919000000001", google_id: "google-1" });
        const token = await server.login("/api/users/login", { email: customer.email });
        const deleteMe = (body) => server.call("POST", "/api/users/me/delete", { token, body });
        const details = { answers: [{ id: "roll", question: "Can it roll?", value: "yes", label: "It rolls" }], plate: "TN 37 AB 1234", landmark: "Blue gate", attachments: [{ type: "photo", url: "/api/upload/files/mine.jpg" }] };
        const job = await addJob(customer, { request_details_json: JSON.stringify(details), description: "Near the blue gate" });
        const payment = await add("payments", { user_id: customer.id, service_request_id: job, status: "completed", amount: 420 });
        const invoice = await add("invoices", { user_id: customer.id, order_id: "o1", service_request_id: job, total_amount: 420 });
        await add("user_vehicles", { user_id: customer.id, type: "car", make: "Maruti", model: "Swift", license_plate: "TN 37 AB 1234" });
        await add("device_tokens", { user_id: customer.id, user_type: "user", token: "push-1" });
        await add("files", { filename: "mine.jpg", content: Buffer.from("photo"), mimetype: "image/jpeg", size: 5, owner_type: "user", owner_id: customer.id });
        const other = await server.addCustomer({ full_name: "Ravi" });
        const otherJob = await addJob(other);

        const open = await addJob(customer, { status: "accepted", payment_status: "pending" });
        assert.deepEqual([(await deleteMe({ password: "Test-password-1" })).status, (await deleteMe({ password: "Test-password-1" })).body.code], [409, "BOOKING_OPEN"]);
        await pool.query("UPDATE service_requests SET status = 'completed' WHERE id = ?", [open]);
        assert.equal((await deleteMe({ password: "Test-password-1" })).body.code, "PAYMENT_OPEN");
        await pool.query("UPDATE service_requests SET status = 'cancelled' WHERE id = ?", [open]);
        assert.equal((await deleteMe({ password: "not it" })).body.code, "WRONG_PASSWORD");
        assert.equal((await one("SELECT email FROM users WHERE id = ?", [customer.id])).email, customer.email);

        const deleted = await deleteMe({ password: "Test-password-1" });
        assert.deepEqual([deleted.status, deleted.body], [200, { deleted: true }], server.log().slice(-1500));
        const row = await one("SELECT * FROM users WHERE id = ?", [customer.id]);
        assert.deepEqual([row.full_name, row.status], ["Deleted customer", "deleted"]);
        for (const column of ["email", "phone", "phone_e164", "password_hash", "google_id", "settings", "recovery_email"]) assert.equal(row[column], null, column);
        const kept = await one("SELECT * FROM service_requests WHERE id = ?", [job]);
        for (const column of ["contact_name", "contact_phone", "address", "description"]) assert.equal(kept[column], null, column);
        assert.deepEqual([Number(kept.location_lat), Number(kept.location_lng), Number(kept.amount)], [11.02, 76.96, 420]);
        assert.doesNotMatch(JSON.stringify(kept.request_details_json), /TN 37|Blue gate|mine\.jpg/);
        for (const table of ["user_vehicles", "device_tokens"]) assert.equal(await count(table, "user_id = ?", [customer.id]), 0, table);
        assert.equal(await count("files", "owner_id = ?", [customer.id]), 0);
        assert.equal(await count("payments", "id = ? AND amount = 420", [payment]), 1);
        assert.equal(await count("invoices", "id = ?", [invoice]), 1);
        assert.equal((await one("SELECT address FROM service_requests WHERE id = ?", [otherJob])).address, "12 Blue Gate Street", "nobody else is touched");

        assert.equal((await server.call("GET", "/api/users/me/settings", { token })).status, 401, "signed out everywhere");
        assert.equal((await server.call("POST", "/api/users/login", { body: { email: customer.email, password: "Test-password-1" } })).status, 401);
        const list = (await asAdmin("GET", "/api/admin/portal/customers")).body;
        assert.ok(Array.isArray(list.rows), JSON.stringify(list).slice(0, 300));
        assert.deepEqual(list.rows.map((person) => person.name), ["Ravi"]);
        const again = await server.addCustomer({ email: customer.email });
        assert.ok(again.id, "the same email can be used for a new account");
      });

      await t.test("a technician with trucks, a driver and payouts can be deleted; the jobs stay", async () => {
        const customer = await server.addCustomer();
        const technician = await server.addTechnician();
        const link = { technician_id: technician.id };
        const truck = await add("technician_fleet_vehicles", { ...link, vehicle_type: "flatbed", vehicle_number: "TN 37 T 1" });
        const driver = await add("technician_team_members", { ...link, name: "Kumar", phone: "9000000009", assigned_vehicle_id: truck });
        const job = await addJob(customer, { ...link, assigned_vehicle_id: truck, assigned_employee_id: driver });
        const payment = await add("payments", { user_id: customer.id, service_request_id: job, status: "completed", amount: 420 });
        const wallet = await add("technician_wallets", link);
        const withdrawal = await add("withdrawal_requests", { ...link, wallet_id: wallet, withdrawal_reference: "W1", amount: 100, requested_by: technician.id });
        const payout = await add("payouts", { ...link, wallet_id: wallet, payout_reference: "P1", amount: 100, withdrawal_request_id: withdrawal });
        const line = await add("wallet_transactions", { ...link, wallet_id: wallet, payout_id: payout, entry_type: "payout_debit", direction: "debit", amount: 100, balance_before: 100, balance_after: 0 });
        await add("payout_allocations", { payout_id: payout, wallet_transaction_id: line, amount: 100 });
        await add("technician_messages", { ...link, kind: "message", title: "Hi", message: "Hello" });
        await add("technician_password_requests", { ...link, phone: "9000000009" });
        // Set on the coverage map, as an admin does: the first use of that page makes its tables.
        const shop = await asAdmin("PUT", `/api/admin/coverage/technicians/${technician.id}/base`, { lat: 11, lng: 77 });
        assert.equal(shop.status, 200, `${JSON.stringify(shop.body)} ${server.log().slice(-1500)}`);
        assert.equal(await count("technician_bases", "technician_id = ?", [technician.id]), 1);
        await add("coverage_travel", { ...link, place_ref: 1, origin_key: "x", seconds: 60, measured_at: new Date() });
        const prospect = await add("technician_prospects", { name: "Kumar", joined_technician_id: technician.id });
        const fee = await add("account_payment_orders", { ...link, purpose: "registration", amount_paise: 100, currency: "INR", razorpay_order_id: "order_1", status: "completed" });

        const answer = await asAdmin("DELETE", `/api/admin/technicians/${technician.id}`);
        assert.equal(answer.status, 200, `${JSON.stringify(answer.body)} ${server.log().slice(-1500)}`);
        assert.equal(await count("technicians", "id = ?", [technician.id]), 0);
        for (const table of ["technician_bases", "coverage_travel", "technician_fleet_vehicles", "technician_team_members", "technician_messages", "technician_wallets", "wallet_transactions", "payouts"]) {
          assert.equal(await count(table, "technician_id = ?", [technician.id]), 0, table);
        }
        assert.equal((await one("SELECT joined_technician_id FROM technician_prospects WHERE id = ?", [prospect])).joined_technician_id, null);
        const kept = await one("SELECT technician_id, assigned_vehicle_id, assigned_employee_id, amount FROM service_requests WHERE id = ?", [job]);
        assert.deepEqual([kept.technician_id, kept.assigned_vehicle_id, kept.assigned_employee_id, Number(kept.amount)], [null, null, null, 420]);
        assert.equal(await count("payments", "id = ?", [payment]), 1);
        assert.equal((await one("SELECT technician_id FROM account_payment_orders WHERE id = ?", [fee])).technician_id, null, "the fee that was paid stays in the books");
      });

      await t.test("closing an unpaid job brings no money into the reports", async () => {
        const customer = await server.addCustomer();
        const technician = await server.addTechnician();
        const paidJob = await addJob(customer, { technician_id: technician.id, status: "arrived", payment_status: "completed" });
        const unpaidJob = await addJob(customer, { technician_id: technician.id, status: "arrived", payment_status: "pending" });
        const summary = async () => (await asAdmin("GET", "/api/admin/finance/summary")).body;
        const before = await summary();
        const paid = await add("payments", { user_id: customer.id, service_request_id: paidJob, status: "completed", amount: 300, platform_fee: 30 });
        const unpaid = await add("payments", { user_id: customer.id, service_request_id: unpaidJob, status: "PENDING", amount: 500, platform_fee: 50 });
        for (const requestId of [unpaidJob, paidJob]) {
          const closed = await asAdmin("POST", "/api/admin/requests/close", { requestId, status: requestId === paidJob ? "cancelled" : "completed", reason: "Customer called" });
          assert.ok(closed.status < 300, `${JSON.stringify(closed.body)} ${server.log().slice(-1500)}`);
        }
        const status = async (id) => (await one("SELECT status FROM payments WHERE id = ?", [id])).status;
        assert.deepEqual([await status(paid), await status(unpaid)], ["completed", "cancelled"]);
        assert.equal((await one("SELECT technician_id FROM service_requests WHERE id = ?", [paidJob])).technician_id, technician.id);
        const after = await summary();
        assert.equal(after.completedTransactions - before.completedTransactions, 1);
        assert.equal(Number((after.todayRevenue - before.todayRevenue).toFixed(2)), 30);
        assert.equal(after.pendingPayments, before.pendingPayments);
        const rows = new Map((await asAdmin("GET", "/api/admin/finance/transactions?limit=50")).body.data.map((row) => [row.transactionId, row.status]));
        assert.deepEqual([rows.get(paid), rows.get(unpaid)], ["completed", "cancelled"]);
        for (const route of ["/api/admin/finance/transactions?status=cancelled", "/api/admin/finance/flagged", "/api/admin/finance/export"]) assert.equal((await asAdmin("GET", route)).status, 200, route);
      });

      await t.test("an announcement waits in the app for approved technicians until they read it", async () => {
        const technician = await server.addTechnician();
        const waiting = await server.addTechnician({ status: "pending" });
        const token = await server.login("/api/technicians/login", { email: technician.email });
        const sent = await asAdmin("POST", "/api/admin/notifications/broadcast", { type: "emergency", title: "Flood", message: "Avoid the bypass" });
        assert.equal(sent.status, 201, `${JSON.stringify(sent.body)} ${server.log().slice(-1500)}`);
        const mine = async () => (await server.call("GET", "/api/technicians/me/notifications", { token })).body;
        const [message, ...others] = await mine();
        assert.equal(others.length, 0);
        assert.deepEqual([message.type, message.title, message.message, message.is_read], ["warning", "Flood", "Avoid the bypass", false]);
        assert.equal(await count("technician_messages", "technician_id = ?", [waiting.id]), 0);
        assert.deepEqual((await server.call("POST", "/api/technicians/me/notifications/read", { token, body: { ids: [message.id] } })).body, { success: true, marked: 1 });
        assert.equal((await mine())[0].is_read, true);
      });

      await t.test("a garage is approved only with a place on the map, and everything shows the admin's name", async () => {
        await pool.query("UPDATE users SET full_name = 'Kavya R' WHERE email = 'admin@example.invalid'");
        const adminId = (await one("SELECT id FROM users WHERE email = 'admin@example.invalid'")).id;
        const customer = await server.addCustomer();
        const technician = await server.addTechnician({ email: `unclaimed-${randomUUID()}@resqnow.invalid`, status: "pending", is_active: 0, is_available: 0, latitude: null, longitude: null });
        const state = async () => { const row = await one("SELECT status, is_active FROM technicians WHERE id = ?", [technician.id]); return [row.status, Number(row.is_active)]; };
        const ok = async (method, route, body) => {
          const answer = await asAdmin(method, route, body);
          assert.ok(answer.status < 300, `${method} ${route} ${answer.status} ${JSON.stringify(answer.body)} ${server.log().slice(-1500)}`);
          return answer.body;
        };

        const refused = await asAdmin("PATCH", `/api/technicians/${technician.id}/approve`, { reason: "Documents checked" });
        assert.deepEqual([refused.status, refused.body.code], [409, "SHOP_LOCATION_MISSING"], server.log().slice(-1500));
        assert.deepEqual(await state(), ["pending", 0]);
        await ok("PUT", `/api/technicians/${technician.id}/profile`, { name: technician.name, phone: technician.phone, latitude: 11.0168, longitude: 76.9558 });
        await ok("PATCH", `/api/technicians/${technician.id}/approve`, { reason: "Documents checked" });
        assert.deepEqual(await state(), ["approved", 1]);
        assert.deepEqual((await ok("GET", `/api/technicians/${technician.id}/approval-audit`)).map((row) => [row.action, row.reason, row.admin_email]), [["approved", "Documents checked", "admin@example.invalid"]]);

        await ok("POST", `/api/admin-extended/technicians/${technician.id}/admin-note`, { note: "Closed on Sundays" });
        const [note] = (await ok("GET", `/api/admin-extended/technicians/${technician.id}/admin-notes`)).notes;
        assert.deepEqual([note.by, note.adminId, note.note], ["Kavya R", adminId, "Closed on Sundays"]);
        await ok("POST", `/api/admin/portal/customers/${customer.id}/notes`, { note: "Prefers a call" });
        assert.deepEqual((await ok("GET", `/api/admin/portal/customers/${customer.id}`)).notes.map((row) => row.by), ["Kavya R"]);

        const job = await addJob(customer, { technician_id: technician.id });
        await ok("POST", `/api/admin/monitor/requests/${job}/notes`, { note: "Customer called back" });
        const told = (await ok("GET", `/api/admin/monitor/requests/${job}`)).timeline.find((item) => item.kind === "admin_note");
        assert.deepEqual([told.by, told.actorId, told.description], ["Kavya R", adminId, "Customer called back"]);

        const payment = await add("payments", { user_id: customer.id, service_request_id: job, status: "completed", amount: 420 });
        await add("payment_refunds", { refund_reference: "R-NAME", payment_id: payment, service_request_id: job, technician_id: technician.id, amount: 1, requested_by: adminId });
        assert.deepEqual((await ok("GET", `/api/admin/finance/refunds/${payment}`)).refunds.map((row) => row.requestedBy), ["Kavya R"]);
        const wallet = await add("technician_wallets", { technician_id: technician.id });
        await add("payouts", { technician_id: technician.id, wallet_id: wallet, payout_reference: "P-NAME", amount: 100, processed_by: adminId });
        assert.equal((await ok("GET", "/api/admin/finance/payouts?limit=50")).data.find((row) => row.payoutReference === "P-NAME").processedBy, "Kavya R");

        const log = (await ok("GET", "/api/admin/portal/audit?limit=100")).rows;
        assert.ok(log.length >= 2, "the edit and the note are in the log");
        assert.deepEqual([...new Set(log.map((row) => row.by))], ["Kavya R"]);
      });

      await t.test("a service that exists is refused with a clear answer", async () => {
        const [first, second] = await Promise.all([1, 2].map(() => asAdmin("POST", "/api/admin/services", { service_name: "Key Making" })));
        assert.deepEqual([first.status, second.status].sort(), [200, 409]);
        assert.equal((first.status === 409 ? first : second).body.error, "This service already exists.");
      });

      await t.test("the public app status says nothing about the server's folders", async () => {
        const { status, body } = await server.call("GET", "/api/public/android-app/status");
        assert.equal(status, 200);
        assert.doesNotMatch(JSON.stringify(body), /apkPath|releaseDir|resqnowbackend|[A-Za-z]:\\\\|\/app\/|public\/downloads/);
      });
    } finally {
      await server.stop();
    }
  });

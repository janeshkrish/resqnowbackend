import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { redisUrl, startLiveServer } from "./helpers/liveServer.mjs";

// Batches 3, 4 and 5 on the real server and a real database: deleting accounts, closing jobs, messages to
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

      await t.test("a technician who opens the app again gets the offers that are still open, and no others", async () => {
        const customer = await server.addCustomer();
        const technician = await server.addTechnician();
        const other = await server.addTechnician();
        const token = await server.login("/api/technicians/login", { email: technician.email });
        const offered = async (seconds, { to = technician, status = "pending", priced = true, job = {} } = {}) => {
          const request = await addJob(customer, { status: "pending", payment_status: "pending", dispatch_exhausted_at: new Date(), ...job });
          const offer = await add("dispatch_offers", { service_request_id: request, technician_id: to.id, status, ...(priced ? { pricing_snapshot: JSON.stringify({ technician_earning: 300 }) } : {}) });
          await pool.query("UPDATE dispatch_offers SET expires_at = DATE_ADD(NOW(), INTERVAL ? SECOND) WHERE id = ?", [seconds, offer]);
          return { request, offer };
        };
        const open = await offered(600);
        await offered(-5);
        await offered(600, { to: other });
        await offered(600, { status: "rejected" });
        await offered(600, { priced: false });
        await offered(600, { job: { status: "cancelled" } });
        await offered(600, { job: { status: "accepted", technician_id: other.id } });

        const { status, body } = await server.call("GET", "/api/technicians/me/offers", { token });
        assert.equal(status, 200, server.log().slice(-1500));
        assert.deepEqual(body.offers.map((row) => [row.requestId, row.offerId, row.serviceType]), [[open.request, open.offer, "car-flat-tire"]]);
        assert.ok(body.offers[0].expiresIn > 500 && body.offers[0].expiresIn <= 600, String(body.offers[0].expiresIn));
        const told = (await server.call("GET", "/api/technicians/me/notifications", { token })).body.filter((row) => row.type === "job_offer");
        assert.deepEqual(told.map((row) => row.request_id), [open.request]);
        assert.equal((await server.call("GET", "/api/technicians/me/offers")).status, 401);
      });

      await t.test("the shares still to pay are only real ones, and each is paid once", async () => {
        const customer = await server.addCustomer({ full_name: "Share Payer" });
        const technician = await server.addTechnician({ upi_id: "arun@upi" });
        const wallet = await add("technician_wallets", { technician_id: technician.id, total_earned: 969.5, total_paid_out: 100, withdrawable_balance: 869.5 });
        const entry = (fields) => add("wallet_transactions", { wallet_id: wallet, technician_id: technician.id, ...fields });
        const paid = async (fields, credit, paidOut = 0) => {
          const job = await addJob(customer, { technician_id: technician.id });
          const payment = await add("payments", { user_id: customer.id, service_request_id: job, payment_method: "razorpay", status: "completed", amount: 552, technician_amount: 470, ...fields });
          if (credit) await entry({ service_request_id: job, payment_id: payment, entry_type: "payment_credit", direction: "credit", amount: credit, allocated_amount: paidOut });
          return { job, payment };
        };
        const whole = await paid({}, 470);
        const part = await paid({ status: "partially_refunded", refunded_amount: 82.8 }, 470);
        for (const [reference, amount, status] of [["R-1", 70.5, "processed"], ["R-2", 100, "failed"]]) {
          await add("payment_refunds", { refund_reference: reference, payment_id: part.payment, service_request_id: part.job, technician_id: technician.id, amount, technician_adjustment_amount: amount, status });
        }
        await entry({ payment_id: part.payment, entry_type: "adjustment_debit", direction: "debit", amount: 70.5 });
        const neverPaid = await paid({ status: "pending" });
        await paid({ payment_method: "cash" });
        await paid({ status: "duplicate" });
        await paid({ amount: 118, technician_amount: 100 }, 100, 100);
        await entry({ entry_type: "payout_debit", direction: "debit", amount: 100 });

        const due = async () => {
          const { status, body } = await asAdmin("GET", "/api/admin/finance/transactions?status=payment_pending&search=share%20payer");
          assert.equal(status, 200, server.log().slice(-1500));
          assert.equal(body.pagination.total, body.data.length);
          return Object.fromEntries(body.data.map((row) => [row.transactionId, row.technicianAmount]));
        };
        const pay = (payment, utr) => asAdmin("POST", `/api/admin/pay-technician/${payment}`, { externalReference: utr, idempotencyKey: `portal-settle-${payment}` });
        assert.deepEqual(await due(), { [whole.payment]: 470, [part.payment]: 399.5 });

        const first = await pay(whole.payment, "429115306712");
        assert.deepEqual([first.status, first.body.alreadyCompleted], [200, false], `${JSON.stringify(first.body)} ${server.log().slice(-1500)}`);
        assert.equal((await pay(whole.payment, "429115306712")).body.alreadyCompleted, true);
        assert.deepEqual([(await pay(whole.payment, "900000000001")).status, (await pay(whole.payment, "900000000001")).body.code], [409, "ALREADY_PAID_OUT"]);
        assert.deepEqual([(await pay(neverPaid.payment, "900000000002")).status, (await pay(neverPaid.payment, "900000000002")).body.code], [409, "NOTHING_TO_PAY"]);
        assert.deepEqual(await due(), { [part.payment]: 399.5 });

        const asked = await add("withdrawal_requests", { withdrawal_reference: "W-SHARE", technician_id: technician.id, wallet_id: wallet, amount: 300, status: "pending" });
        await pool.query("UPDATE technician_wallets SET withdrawable_balance = 99.5, on_hold_balance = 300 WHERE id = ?", [wallet]);
        assert.deepEqual(await due(), {}, "money they asked to withdraw is paid under Requests");
        const held = await pay(part.payment, "900000000003");
        assert.deepEqual([held.status, held.body.code], [409, "MONEY_ALREADY_REQUESTED"]);
        await pool.query("UPDATE withdrawal_requests SET status = 'rejected' WHERE id = ?", [asked]);
        await pool.query("UPDATE technician_wallets SET withdrawable_balance = 399.5, on_hold_balance = 0 WHERE id = ?", [wallet]);
        assert.equal((await pay(part.payment, "900000000004")).status, 200);

        assert.deepEqual(await due(), {});
        const [payouts] = await pool.query("SELECT amount, external_reference FROM payouts WHERE technician_id = ? ORDER BY amount", [technician.id]);
        assert.deepEqual(payouts.map((row) => [Number(row.amount), row.external_reference]), [[399.5, "900000000004"], [470, "429115306712"]]);
        const left = await one("SELECT withdrawable_balance, total_paid_out FROM technician_wallets WHERE id = ?", [wallet]);
        assert.deepEqual([Number(left.withdrawable_balance), Number(left.total_paid_out)], [0, 969.5]);
      });

      await t.test("the admin sees that a search ended with nobody", async () => {
        const customer = await server.addCustomer({ full_name: "Nobody Came" });
        const ended = new Date(Math.floor(Date.now() / 1000) * 1000 - 60_000);
        const job = await addJob(customer, { status: "pending", payment_status: "pending", no_technician_at: ended, dispatch_exhausted_at: ended });
        const detail = (await asAdmin("GET", `/api/admin/monitor/requests/${job}`)).body;
        assert.equal(detail.search?.endedAt, ended.toISOString(), JSON.stringify(detail).slice(0, 800));
        assert.deepEqual(detail.timeline.filter((item) => item.kind === "no_technician").map((item) => item.at), [ended.toISOString()]);
        const listed = (await asAdmin("GET", "/api/admin/portal/requests?days=7&limit=100")).body.rows.find((row) => row.id === job);
        assert.equal(listed.searchEndedAt, ended.toISOString());
        const profile = (await asAdmin("GET", `/api/admin/portal/customers/${customer.id}`)).body;
        assert.deepEqual([profile.live.searchEndedAt, profile.requests[0].searchEndedAt], [ended.toISOString(), ended.toISOString()]);
        const found = (await asAdmin("GET", "/api/admin/portal/search?q=Nobody%20Came")).body.requests.find((row) => row.id === job);
        assert.equal(found?.searchEndedAt, ended.toISOString());
      });

      await t.test("a customer the admin adds keeps their phone number", async () => {
        const body = (phone) => ({ name: "Caller", email: `${randomUUID()}@example.invalid`, password: "Test-password-1", phone });
        const added = await asAdmin("POST", "/api/admin/users", body("+91 98431 22760"));
        assert.equal(added.status, 201, server.log().slice(-1500));
        const row = await one("SELECT phone, phone_e164 FROM users WHERE id = ?", [added.body.id]);
        assert.deepEqual([row.phone, row.phone_e164], ["9843122760", null]);
        const again = await asAdmin("POST", "/api/admin/users", body("9843122760"));
        assert.deepEqual([again.status, again.body.code, again.body.customerId], [409, "phone_taken", added.body.id]);
        assert.equal((await asAdmin("POST", "/api/admin/users", body("12345"))).status, 400);
        assert.equal((await asAdmin("POST", "/api/admin/users", body(undefined))).status, 201);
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

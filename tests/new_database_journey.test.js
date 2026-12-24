import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { PASSWORD, redisUrl, startLiveServer, until } from "./helpers/liveServer.mjs";

// The whole booking journey on a database the server has just made itself. Accepting a job failed
// there: service_requests.price existed only in the live database, not in the schema.

const PLACE = { lat: 11.0168, lng: 76.9558 };

test("a new, empty database can take a booking from request to payment and review",
  { skip: !redisUrl && "needs DISPATCH_TEST_REDIS_URL", timeout: 120_000 }, async (t) => {
    const server = await startLiveServer({ redisDb: 14 });
    try {
      const customer = await server.addCustomer();
      const technician = await server.addTechnician();
      const customerToken = await server.login("/api/users/login", { email: customer.email });
      const technicianToken = await server.login("/api/technicians/login", { email: technician.email });
      const adminToken = await server.login("/api/admin/login", { email: "admin@example.invalid" });
      const asCustomer = (method, route, body, headers) => server.call(method, route, { token: customerToken, body, headers });
      const asTechnician = (method, route, body) => server.call(method, route, { token: technicianToken, body });
      const asAdmin = (method, route, body) => server.call(method, route, { token: adminToken, body });
      const ok = (answer) => { assert.ok(answer.status < 300, `${answer.status} ${JSON.stringify(answer.body)}`); return answer.body; };
      let bookingId;

      await t.test("the technician is found nearby, as a new one without a rating", async () => {
        const [found, ...others] = ok(await server.call("GET", `/api/technicians/nearby?lat=${PLACE.lat}&lng=${PLACE.lng}&service_type=car-flat-tire&vehicle_type=car`));
        assert.equal(others.length, 0);
        assert.equal(found.id, technician.id);
        assert.equal(found.price, 300);
        assert.deepEqual([found.rating, found.reviews_count], [0, 0]);
      });

      await t.test("technicians far away, or without a saved location, are not shown", async () => {
        await server.addTechnician({ name: "No location", latitude: null, longitude: null });
        await server.addTechnician({ name: "In Chennai", latitude: 13.0827, longitude: 80.2707, service_area_range: 200 });
        await server.addTechnician({ name: "Just out of range", latitude: 11.2, longitude: 76.9558, service_area_range: 15 });
        await server.addTechnician({ name: "Hidden by admin", admin_hidden: 1 });
        const names = async (place) => ok(await server.call("GET", `/api/technicians/nearby?${place}&service_type=car-flat-tire&vehicle_type=car`)).map((item) => item.name);
        assert.deepEqual(await names("lat=11.02&lng=76.96"), ["Test Technician"]);
        assert.deepEqual(await names("lat=26.9124&lng=75.7873"), [], "nobody is near Jaipur");
        assert.deepEqual(await names("lat=&lng="), []);
      });

      await t.test("the database goes straight to the technicians in the area", async () => {
        const { nearbyTechnicianSql } = await import("../services/technicianSearch.js");
        const near = nearbyTechnicianSql(PLACE);
        const [plan] = await server.pool.query(`EXPLAIN SELECT id FROM technicians WHERE ${near.where}`, near.values);
        assert.match(String(plan[0].possible_keys), /idx_technicians_nearby/);
      });

      await t.test("booking, offer and acceptance", async () => {
        bookingId = ok(await asCustomer("POST", "/api/service-requests", { service_type: "car-flat-tire", vehicle_type: "car", vehicle_model: "Swift",
          address: "Gandhipuram, Coimbatore", location_lat: PLACE.lat, location_lng: PLACE.lng, contact_name: "Test Customer", contact_phone: "9000000001" },
          { "Idempotency-Key": randomUUID() })).id;
        const offer = await until(async () => (await server.pool.query("SELECT id FROM dispatch_offers WHERE service_request_id = ? AND technician_id = ? AND status = 'pending'", [bookingId, technician.id]))[0][0], "the technician has an offer");
        ok(await asTechnician("POST", `/api/service-requests/${bookingId}/accept`, { offerId: offer.id }));
        const [[row]] = await server.pool.query("SELECT status, technician_id, price FROM service_requests WHERE id = ?", [bookingId]);
        assert.equal(row.status, "accepted");
        assert.equal(row.technician_id, technician.id);
        assert.ok(Number(row.price) > 0, "the agreed price is kept");
      });

      await t.test("a customer with an open booking cannot be deleted", async () => {
        const answer = await asAdmin("DELETE", `/api/admin/users/${customer.id}`);
        assert.equal(answer.status, 409, JSON.stringify(answer.body));
        assert.match(answer.body.message, /still open/);
        const [[{ n }]] = await server.pool.query("SELECT COUNT(*) AS n FROM service_requests WHERE id = ?", [bookingId]);
        assert.equal(n, 1);
      });

      await t.test("the work, the cash payment and the review", async () => {
        for (const status of ["en-route", "arrived", "in-progress", "completed"]) ok(await asTechnician("PATCH", `/api/service-requests/${bookingId}/technician-status`, { status }));
        const chosen = ok(await asCustomer("POST", "/api/payments/cash", { requestId: bookingId }));
        const { intentId, amountPaise, currency } = chosen.cash_intent;
        ok(await asTechnician("POST", "/api/payments/cash/confirm", { requestId: bookingId, received: true, intentId, amountPaise, currency }));
        const [[row]] = await server.pool.query("SELECT status, payment_status FROM service_requests WHERE id = ?", [bookingId]);
        assert.match(`${row.status} ${row.payment_status}`, /paid|completed/);
        const { total } = ok(await asTechnician("GET", "/api/technicians/me/dues"));
        assert.ok(total > 0, "the cash job leaves a platform fee to pay");
        const owed = ok(await asAdmin("GET", "/api/admin/portal/cash-dues"));
        assert.deepEqual(owed.map((item) => [item.technicianId, item.amount, item.jobs]), [[technician.id, total, 1]], "the admin sees the same fee (T-19)");
        const [[paid]] = await server.pool.query("SELECT technician_amount FROM payments WHERE service_request_id = ? AND status = 'completed'", [bookingId]);
        const share = Number(paid.technician_amount);
        assert.ok(share > 0);
        const earned = ok(await asTechnician("GET", "/api/technicians/dashboard-stats"));
        assert.deepEqual([earned.todayEarnings, earned.todayCash, earned.todayOnline, earned.totalEarnings, earned.completedJobs], [share, share, 0, share, 1], "a cash job counts as earned (T-49)");
        const history = ok(await asTechnician("GET", "/api/technicians/earnings-history"));
        assert.deepEqual([history.length, history.at(-1).amount], [7, share]);
        ok(await asCustomer("POST", "/api/users/reviews", { technician_id: technician.id, request_id: bookingId, rating: 4, comment: "Good work" }));
        const [[{ rating }]] = await server.pool.query("SELECT rating FROM technicians WHERE id = ?", [technician.id]);
        assert.equal(Number(rating), 4);
      });

      await t.test("the admin lists work", async () => {
        const users = ok(await asAdmin("GET", "/api/admin/users"));
        assert.equal(users.find((user) => user.id === customer.id).email_confirmed, true);
        for (const route of ["/api/admin/dashboard", "/api/admin/analytics", "/api/admin-extended/analytics/pilot", "/api/admin-extended/complaints", "/api/technicians/list?status=approved"]) {
          const answer = await asAdmin("GET", route);
          assert.equal(answer.status, 200, `${route}: ${JSON.stringify(answer.body).slice(0, 300)}`);
        }
      });

      await t.test("a complaint can be taken by email address or id; an unknown admin is refused clearly", async () => {
        const { complaintId } = ok(await asAdmin("POST", "/api/admin-extended/complaints", { title: "Late", severity: "low" }));
        const taken = ok(await asAdmin("POST", `/api/admin-extended/complaints/${complaintId}/assign`, { assignedAdminId: "Admin@example.invalid" }));
        const [[admin]] = await server.pool.query("SELECT id FROM users WHERE role = 'admin'");
        assert.equal(taken.assignedAdminId, admin.id);
        ok(await asAdmin("POST", `/api/admin-extended/complaints/${complaintId}/assign`, { assignedAdminId: admin.id }));
        assert.equal(ok(await asAdmin("GET", `/api/admin-extended/complaints/${complaintId}`)).complaint.assigned_admin_email, "admin@example.invalid");
        const unknown = await asAdmin("POST", `/api/admin-extended/complaints/${complaintId}/assign`, { assignedAdminId: "nobody@example.invalid" });
        assert.equal(unknown.status, 400);
        assert.match(unknown.body.error, /no admin/i);
      });

      await t.test("a customer the admin adds can confirm the address and log in; the link is not a login", async () => {
        const email = `${randomUUID()}@example.invalid`;
        const { id } = ok(await asAdmin("POST", "/api/admin/users", { name: "Added", email, password: PASSWORD }));
        const refused = await server.call("POST", "/api/users/login", { body: { email, password: PASSWORD } });
        assert.equal(refused.status, 403);
        process.env.JWT_SECRET = "live-test-secret-live-test-secret";
        const { signConfirmEmailToken } = await import("../services/loginToken.js");
        const link = signConfirmEmailToken({ userId: id, email });
        assert.equal((await server.call("GET", "/api/users/me/settings", { token: link })).status, 401);
        assert.equal((await server.call("GET", "/api/auth/verify", { token: link })).status, 401);
        assert.equal((await server.call("GET", `/api/users/confirm-email?token=${customerToken}`)).status, 400);
        ok(await server.call("GET", `/api/users/confirm-email?token=${link}`));
        await server.login("/api/users/login", { email });
      });

      await t.test("a towing owner sends a driver on a job; the driver and the truck can be removed after it, not during it", async () => {
        const owner = await server.addTechnician({ name: "Tow owner", service_type: "towing", specialties: JSON.stringify(["towing"]), fleet_dispatch: 1 }, []);
        const ownerToken = await server.login("/api/technicians/login", { email: owner.email });
        const asOwner = (method, route, body) => server.call(method, route, { token: ownerToken, body });
        const truck = ok(await asOwner("POST", "/api/technicians/vehicles", { vehicle_type: "flatbed", vehicle_number: "TN 37 AB 1234" }));
        const driver = ok(await asOwner("POST", "/api/technicians/employees", { name: "Test Driver", phone: "9000000002", assigned_vehicle: truck.id }));
        const requestId = randomUUID();
        await server.pool.query("INSERT INTO service_requests SET ?", [{ id: requestId, user_id: customer.id, technician_id: owner.id, service_type: "towing",
          vehicle_type: "car", tow_truck_type: "flatbed", status: "accepted", location_lat: PLACE.lat, location_lng: PLACE.lng }]);

        const sent = ok(await asOwner("POST", `/api/technicians/fleet/jobs/${requestId}/trip`, { driverId: driver.id, vehicleId: truck.id }));
        const token = sent.link.split("/d/")[1];
        const card = await server.call("GET", "/api/public/fleet-trips/current", { headers: { authorization: `Bearer ${token}` } });
        assert.equal(card.status, 200, JSON.stringify(card.body));
        for (const route of [`/api/technicians/vehicles/${truck.id}`, `/api/technicians/employees/${driver.id}`]) {
          const refused = await asOwner("DELETE", route);
          assert.equal(refused.status, 409, JSON.stringify(refused.body));
          assert.match(refused.body.error, /is on a job/);
        }
        await server.pool.query("UPDATE service_requests SET status = 'closed' WHERE id = ?", [requestId]);
        ok(await asOwner("DELETE", `/api/technicians/employees/${driver.id}`));
        ok(await asOwner("DELETE", `/api/technicians/vehicles/${truck.id}`));
        const [[job]] = await server.pool.query("SELECT assigned_employee_id, assigned_vehicle_id FROM service_requests WHERE id = ?", [requestId]);
        assert.deepEqual([job.assigned_employee_id, job.assigned_vehicle_id], [null, null]);
      });

      await t.test("a technician on the way gives the job up with a reason, and another one gets it", async () => {
        const place = { latitude: 15.5, longitude: 78.5 };
        const [first, second] = [await server.addTechnician({ name: "First", ...place }), await server.addTechnician({ name: "Second", ...place })];
        const owner = await server.addCustomer();
        const token = await server.login("/api/users/login", { email: owner.email });
        const firstToken = await server.login("/api/technicians/login", { email: first.email });
        const job = ok(await server.call("POST", "/api/service-requests", { token, headers: { "Idempotency-Key": randomUUID() }, body: { service_type: "car-flat-tire", vehicle_type: "car", vehicle_model: "Swift",
          address: "Test Road", location_lat: place.latitude, location_lng: place.longitude, contact_name: "Test Customer", contact_phone: "9000000001" } })).id;
        const offerFor = (id, after = "") => until(async () => (await server.pool.query("SELECT id FROM dispatch_offers WHERE service_request_id = ? AND technician_id = ? AND status = 'pending' AND id <> ?", [job, id, after]))[0][0], "the offer");
        const offer = await offerFor(first.id);
        await offerFor(second.id);
        ok(await server.call("POST", `/api/service-requests/${job}/accept`, { token: firstToken, body: { offerId: offer.id } }));
        const step = (body) => server.call("PATCH", `/api/service-requests/${job}/technician-status`, { token: firstToken, body });
        ok(await step({ status: "en-route" }));
        const unexplained = await step({ status: "cancelled" });
        assert.deepEqual([unexplained.status, unexplained.body.code], [409, "reason_required"]);
        assert.equal(ok(await step({ status: "cancelled", reason: "My bike broke down" })).redispatched, true);
        await offerFor(second.id);
        const [[row]] = await server.pool.query("SELECT status, technician_id FROM service_requests WHERE id = ?", [job]);
        assert.deepEqual([row.status, row.technician_id], ["pending", null]);
        const [mine] = await server.pool.query("SELECT status FROM dispatch_offers WHERE service_request_id = ? AND technician_id = ?", [job, first.id]);
        assert.deepEqual(mine.map((item) => item.status), ["rejected"], "the one who gave it up is not asked again");
        const [[free]] = await server.pool.query("SELECT is_available, current_job_id FROM technicians WHERE id = ?", [first.id]);
        assert.deepEqual([Number(free.is_available), free.current_job_id], [1, null]);
        await until(async () => (await server.pool.query("SELECT id FROM request_timeline WHERE request_id = ? AND event_type = 'gave_up'", [job]))[0][0], "the entry in the job's history");
      });

      // Six jobs in six towns, so that each is offered to its own technician only.
      await t.test("many cash payments and many sign-ups at the same moment are all saved", async () => {
        const jobs = [];
        for (const i of [0, 1, 2, 3, 4, 5]) {
          const place = { latitude: 12 + i, longitude: 78 + (i % 2) };
          const [worker, owner] = await Promise.all([server.addTechnician({ name: `Crowd ${i}`, ...place }), server.addCustomer()]);
          const token = await server.login("/api/users/login", { email: owner.email });
          const workerToken = await server.login("/api/technicians/login", { email: worker.email });
          const id = ok(await server.call("POST", "/api/service-requests", { token, headers: { "Idempotency-Key": randomUUID() }, body: { service_type: "car-flat-tire", vehicle_type: "car", vehicle_model: "Swift",
            address: "Test Road", location_lat: place.latitude, location_lng: place.longitude, contact_name: "Test Customer", contact_phone: "9000000001" } })).id;
          const offer = await until(async () => (await server.pool.query("SELECT id FROM dispatch_offers WHERE service_request_id = ? AND technician_id = ? AND status = 'pending'", [id, worker.id]))[0][0], "the offer");
          ok(await server.call("POST", `/api/service-requests/${id}/accept`, { token: workerToken, body: { offerId: offer.id } }));
          for (const status of ["en-route", "arrived", "in-progress", "completed"]) ok(await server.call("PATCH", `/api/service-requests/${id}/technician-status`, { token: workerToken, body: { status } }));
          const { intentId, amountPaise, currency } = ok(await server.call("POST", "/api/payments/cash", { token, body: { requestId: id } })).cash_intent;
          jobs.push({ id, workerId: worker.id, workerToken, receipt: { requestId: id, received: true, intentId, amountPaise, currency } });
        }
        const answers = await Promise.all(jobs.map((job) => server.call("POST", "/api/payments/cash/confirm", { token: job.workerToken, body: job.receipt })));
        assert.deepEqual(answers.map((answer) => [answer.status, answer.body.success]), jobs.map(() => [200, true]), JSON.stringify(answers.map((answer) => answer.body)));
        const ids = jobs.map((job) => job.id);
        const [[saved]] = await server.pool.query("SELECT COUNT(*) AS payments, COUNT(DISTINCT service_request_id) AS jobs FROM payments WHERE status = 'completed' AND service_request_id IN (?)", [ids]);
        assert.deepEqual([Number(saved.payments), Number(saved.jobs)], [6, 6], "each job is paid once");
        const [[bills]] = await server.pool.query("SELECT COUNT(*) AS n FROM invoices WHERE service_request_id IN (?)", [ids]);
        assert.equal(Number(bills.n), 6);
        const owed = new Set(ok(await asAdmin("GET", "/api/admin/portal/cash-dues")).map((item) => item.technicianId));
        assert.ok(jobs.every((job) => owed.has(job.workerId)));

        const signups = await Promise.all([0, 1, 2, 3, 4].map((i) => server.call("POST", "/api/technicians/register", { body: { name: `Garage ${i}`, phone: `984311000${i}`, email: `crowd${i}@example.invalid`, password: PASSWORD,
          service_type: "flat-tire", specialties: ["flat-tire"], terms_accepted: true, partner_agreement_accepted: true, app_readiness: { agreements: { terms: true, partner: true } } } })));
        assert.deepEqual(signups.map((answer) => answer.status), [201, 201, 201, 201, 201], JSON.stringify(signups.map((answer) => answer.body)));
      });

      await t.test("when nothing is open any more, the customer can be deleted", async () => {
        ok(await asAdmin("DELETE", `/api/admin/users/${customer.id}`));
      });
    } catch (error) {
      t.diagnostic(server.log().split("\n").filter((line) => /error|failed/i.test(line)).slice(-15).join("\n"));
      throw error;
    } finally {
      await server.stop();
    }
  });

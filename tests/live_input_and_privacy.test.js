import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { PASSWORD, redisUrl, startLiveServer, until } from "./helpers/liveServer.mjs";

// What people can send, and what the answers give away, on the real server.

const PLACE = { location_lat: 11.0168, location_lng: 76.9558 };
const booking = (fields = {}) => ({ service_type: "car-flat-tire", vehicle_type: "car", vehicle_model: "Swift", address: "Gandhipuram, Coimbatore", contact_name: "Asha", contact_phone: "+91 98431 22760", ...PLACE, ...fields });

test("input checks, limits and private data on the real server", { skip: !redisUrl && "needs DISPATCH_TEST_REDIS_URL", timeout: 120_000 }, async (t) => {
  const server = await startLiveServer({ redisDb: 13 });
  try {
    const customer = await server.addCustomer({ phone: null });
    const token = await server.login("/api/users/login", { email: customer.email });
    const asCustomer = (method, route, body) => server.call(method, route, { token, body });
    const technician = await server.addTechnician({ latitude: 11.016812, longitude: 76.955834 });
    const techToken = await server.login("/api/technicians/login", { email: technician.email });

    const apply = (i) => server.call("POST", "/api/technicians/register", { body: { name: `Garage ${i}`, phone: `98431000${10 + i}`, email: `g${i}@example.invalid`, password: PASSWORD, terms_accepted: true, partner_agreement_accepted: true, app_readiness: { agreements: { terms: true, partner: true } } } });

    await t.test("a wrong profile field is refused with the field's name, and nothing is saved", async () => {
      for (const [body, field] of [[{ phone: "12345" }, "phone"], [{ phone: "9".repeat(80) }, "phone"], [{ birthday: "2090-01-01" }, "birthday"], [{ birthday: "31st of June" }, "birthday"], [{ name: "a".repeat(300) }, "name"], [{ gender: "x".repeat(60) }, "gender"]]) {
        const answer = await asCustomer("PUT", `/api/users/${customer.id}`, body);
        assert.equal(answer.status, 400, JSON.stringify(answer.body));
        assert.equal(answer.body.field, field);
      }
      const saved = await asCustomer("PUT", `/api/users/${customer.id}`, { name: "Asha", birthday: "1999-04-05", gender: "female" });
      assert.equal(saved.status, 200, JSON.stringify(saved.body));
      assert.equal(saved.body.user.name, "Asha");
    });

    await t.test("a booking without a usable number, with too much text or in the sea is refused", async () => {
      const refused = async (fields, code) => {
        const answer = await asCustomer("POST", "/api/service-requests", booking(fields));
        assert.equal(answer.status, 400, JSON.stringify(answer.body));
        assert.equal(answer.body.code, code);
      };
      await refused({ contact_phone: "" }, "invalid_contact_phone");
      await refused({ contact_phone: "abcd" }, "invalid_contact_phone");
      await refused({ address: "a".repeat(2000) }, "too_long");
      await refused({ vehicle_model: "a".repeat(2000) }, "too_long");
      await refused({ description: "a".repeat(80_000) }, "too_long");
      await refused({ location_lat: 15, location_lng: 70 }, "invalid_pickup_location");
      const [[{ n }]] = await server.pool.query("SELECT COUNT(*) AS n FROM service_requests");
      assert.equal(n, 0);
    });

    await t.test("the exact place comes back, and nothing internal", async () => {
      const point = { location_lat: 20.123456, location_lng: 78.987654 };
      const made = await asCustomer("POST", "/api/service-requests", booking({ ...point, service_type: "car-battery", idempotencyKey: randomUUID() }));
      assert.equal(made.status, 200, JSON.stringify(made.body));
      const { body } = await asCustomer("GET", `/api/service-requests/${made.body.id}`);
      assert.deepEqual([body.location_lat, body.location_lng, body.contact_phone], [20.123456, 78.987654, "9843122760"]);
      const text = JSON.stringify(body);
      for (const name of ["technician_documents", "technician_pricing", "technician_service_costs", "idempotency_key", "booking_payload_hash", "booking_dispatch_pending"]) assert.equal(text.includes(name), false, name);
    });

    await t.test("two bookings for one problem at the same moment make one", async () => {
      const send = (fields) => asCustomer("POST", "/api/service-requests", booking({ service_type: "car-lockout", ...fields }));
      const answers = await Promise.all([send(), send(), send()]);
      assert.deepEqual(answers.map((answer) => answer.status).sort(), [200, 409, 409], JSON.stringify(answers.map((answer) => answer.body)));
      const made = answers.find((answer) => answer.status === 200).body.id;
      for (const refused of answers.filter((answer) => answer.status === 409)) assert.deepEqual([refused.body.code, refused.body.id], ["live_request_exists", made]);
      // With the app's attempt key the same answer comes back instead of a refusal.
      const key = randomUUID();
      const again = await Promise.all([send({ service_type: "car-fuel", idempotencyKey: key }), send({ service_type: "car-fuel", idempotencyKey: key })]);
      assert.deepEqual(again.map((answer) => answer.status), [200, 200]);
      assert.equal(again[0].body.id, again[1].body.id);
      // A search that found nobody never stops the next one, and neither does another service.
      await server.pool.query("UPDATE service_requests SET dispatch_exhausted_at = NOW(3) WHERE id = ?", [made]);
      assert.equal((await send()).status, 200);
    });

    await t.test("anyone can see who is around, but not exactly where they are", async () => {
      const list = await server.call("GET", "/api/technicians/public-list");
      const [near] = (await server.call("GET", "/api/technicians/nearby?lat=11.0168&lng=76.9558&service_type=car-flat-tire&vehicle_type=car")).body;
      for (const shown of [list.body[0], near]) {
        assert.equal(shown.id, technician.id);
        assert.deepEqual([shown.latitude, shown.longitude], [11.02, 76.96]);
        assert.equal(JSON.stringify(shown).includes(technician.phone), false);
      }
    });

    await t.test("the customer's number is shown during the job and hidden after it", async () => {
      const { id } = (await asCustomer("POST", "/api/service-requests", booking())).body;
      const offer = await until(async () => (await server.pool.query("SELECT id FROM dispatch_offers WHERE service_request_id = ? AND status = 'pending'", [id]))[0][0], "an offer");
      assert.equal((await server.call("POST", `/api/service-requests/${id}/accept`, { token: techToken, body: { offerId: offer.id } })).status, 200);
      const phones = async () => {
        const one = async (route) => (await server.call("GET", route, { token: techToken })).body.find((job) => job.id === id).contact_phone;
        return [await one("/api/technicians/jobs/history"), await one("/api/technicians/requests")];
      };
      assert.deepEqual(await phones(), ["9843122760", "9843122760"]);
      await server.pool.query("UPDATE service_requests SET status = 'cancelled' WHERE id = ?", [id]);
      assert.deepEqual(await phones(), [null, null]);
    });

    await t.test("only an approved technician can go online", async () => {
      // Applying gives a sign-in for the registration steps; it must not put them on duty.
      const applied = await apply(0);
      assert.equal(applied.status, 201, JSON.stringify(applied.body));
      const waiting = applied.body, waitingToken = applied.body.token;
      for (const route of ["/api/technicians/me/status", "/api/technicians/status"]) {
        const answer = await server.call("PATCH", route, { token: waitingToken, body: { active: true } });
        assert.equal(answer.status, 403, JSON.stringify(answer.body));
        assert.equal((await server.call("PATCH", route, { token: waitingToken, body: { active: false } })).status, 200, "going offline always works");
        assert.equal((await server.call("PATCH", route, { token: techToken, body: { active: true } })).status, 200);
        assert.equal((await server.call("PATCH", route, { token: techToken, body: { active: true } })).status, 200, "again, with nothing to change");
      }
      const [[row]] = await server.pool.query("SELECT is_active FROM technicians WHERE id = ?", [waiting.id]);
      assert.equal(row.is_active, 0);
    });

    await t.test("changing only a technician's name keeps the prices", async () => {
      const adminToken = await server.login("/api/admin/login", { email: "admin@example.invalid" });
      await server.pool.query("UPDATE technicians SET service_costs = ? WHERE id = ?", [JSON.stringify([{ service_domain: "flat-tire", price_4w: 450 }]), technician.id]);
      const answer = await server.call("PUT", `/api/admin/update-technician/${technician.id}`, { token: adminToken, body: { name: "New name" } });
      assert.equal(answer.status, 200, JSON.stringify(answer.body));
      const [[row]] = await server.pool.query("SELECT name, service_costs FROM technicians WHERE id = ?", [technician.id]);
      assert.equal(row.name, "New name");
      assert.match(JSON.stringify(row.service_costs), /450/);

      const edit = (body) => server.call("PUT", `/api/admin/technicians/${technician.id}`, { token: adminToken, body });
      assert.equal((await edit({ name: "Second name", email: technician.email })).status, 200, "without phone or status");
      const wrong = await edit({ name: "Second name", email: technician.email, status: "banana" });
      assert.deepEqual([wrong.status, wrong.body.field], [400, "status"]);
      assert.equal((await edit({ name: { first: "x" } })).status, 400);
      const [[kept]] = await server.pool.query("SELECT name, phone, status, service_type FROM technicians WHERE id = ?", [technician.id]);
      assert.deepEqual({ ...kept }, { name: "Second name", phone: technician.phone, status: "approved", service_type: technician.service_type });
    });

    await t.test("wrong technician profiles and vehicles get a clear answer", async () => {
      const profile = (body) => server.call("PATCH", "/api/technicians/me/profile", { token: techToken, body });
      assert.deepEqual([(await profile({ name: { first: "x" } })).status, (await profile({ address: "a".repeat(600) })).status, (await profile({ experience: "many" })).status, (await profile({ address: "Gandhipuram" })).status], [400, 400, 400, 200]);
      const long = await asCustomer("POST", "/api/vehicles", { type: "car", make: "a".repeat(400), model: "Swift" });
      assert.deepEqual([long.status, long.body.field], [400, "make"]);
      const { id } = (await asCustomer("POST", "/api/vehicles", { type: "car", make: "Maruti", model: "Swift" })).body;
      assert.equal((await asCustomer("DELETE", `/api/vehicles/${randomUUID()}`)).status, 404);
      assert.equal((await asCustomer("DELETE", `/api/vehicles/${id}`)).status, 200);
      assert.equal((await asCustomer("DELETE", `/api/vehicles/${id}`)).status, 404);
    });

    await t.test("every answer has the protection headers, and an unknown website gets 403", async () => {
      const { headers } = await server.call("GET", "/health", { headers: { "x-forwarded-proto": "https" } });
      assert.equal(headers.get("x-content-type-options"), "nosniff");
      assert.equal(headers.get("x-frame-options"), "DENY");
      assert.match(headers.get("strict-transport-security"), /max-age=\d{7,}/);
      assert.equal(headers.get("x-powered-by"), null);
      const stranger = await server.call("GET", "/api/public/stats", { headers: { origin: "https://unknown.example" } });
      assert.equal(stranger.status, 403);
      assert.equal(stranger.headers.get("access-control-allow-origin"), null);
      assert.equal(server.log().includes("CORS policy violation"), false, "it is not an error of ours");
      assert.equal((await server.call("GET", "/api/public/stats", { headers: { origin: "http://127.0.0.1:5173" } })).status, 200);
    });

    await t.test("the chatbot stops answering one visitor who sends 60 messages", async () => {
      const statuses = await Promise.all(Array.from({ length: 60 }, async () => (await server.call("POST", "/api/chatbot/message", { body: { sessionId: "one", message: "hello" } })).status));
      assert.deepEqual([statuses.filter((status) => status === 200).length, statuses.filter((status) => status === 429).length], [20, 40]);
    });

    await t.test("the contact form and technician sign-up stop after a few", async () => {
      const message = { name: "Asha", email: "asha@example.invalid", subject: "Hello", message: "Hi" };
      const statuses = [];
      for (let i = 0; i < 8; i += 1) statuses.push((await server.call("POST", "/api/public/contact", { body: message })).status);
      assert.equal(statuses.filter((status) => status === 429).length, 3, String(statuses));

      const answers = [];
      for (let i = 1; i <= 7; i += 1) answers.push(await apply(i));
      assert.equal(answers.filter((answer) => answer.status === 201).length, 4, "and the one above makes 5");
      assert.equal(answers.filter((answer) => answer.status === 429).length, 3);
    });
  } catch (error) {
    t.diagnostic(server.log().split("\n").filter((line) => /error/i.test(line)).slice(-10).join("\n"));
    throw error;
  } finally {
    await server.stop();
  }
});

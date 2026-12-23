import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { after, before } from "node:test";
import { purgeOldLocations } from "../services/locationHistoryMaintenance.js";
import { PASSWORD, redisUrl, startLiveServer, until } from "./helpers/liveServer.mjs";

// How the server behaves with many people and long lists (the "Large user readiness" checklist).
const run = { skip: redisUrl ? false : "needs MySQL and Redis (DISPATCH_TEST_REDIS_URL)" };
const DAY = 86_400_000;
let server; let customer; let technician; let userToken; let technicianToken; let adminToken; let openId;

/** 235 bookings, one a day: 150 completed and paid, 60 cancelled, 24 done but unpaid, and the oldest still open. */
async function addBookings() {
  const rows = Array.from({ length: 235 }, (_, index) => {
    const oldest = index === 234;
    const status = oldest ? "accepted" : index % 9 < 2 && index < 270 ? "cancelled" : "completed";
    const at = new Date(Date.now() - (index + 1) * DAY);
    return [randomUUID(), customer.id, technician.id, "flat-tire", "car", `Street ${index}`, status, status === "completed" && index % 10 !== 5 ? "paid" : "pending", index % 2 ? "cash" : "razorpay", 300, at, at];
  });
  openId = rows.at(-1)[0];
  await server.pool.query("INSERT INTO service_requests (id, user_id, technician_id, service_type, vehicle_type, address, status, payment_status, payment_method, amount, created_at, updated_at) VALUES ?", [rows]);
  return rows.map(([id, , , , , , status, paid, method]) => ({ id, status, paid: paid === "paid", method }));
}
let bookings;
const isPast = (row) => row.status === "cancelled" || (row.status === "completed" && row.paid);

before(async () => {
  if (run.skip) return;
  server = await startLiveServer({ redisDb: 12 });
  [customer, technician] = [await server.addCustomer(), await server.addTechnician()];
  bookings = await addBookings();
  userToken = await server.login("/api/users/login", { email: customer.email });
  technicianToken = await server.login("/api/technicians/login", { email: technician.email });
  adminToken = await server.login("/api/admin/login", { email: "admin@example.invalid", password: PASSWORD });
});
after(async () => { await server?.stop(); });

/** Every page of a list, one after the other. */
async function walk(route, token) {
  const pages = [];
  for (let next = ""; next !== null;) {
    const { status, body } = await server.call("GET", `${route}${next && `&before=${next}`}`, { token });
    assert.equal(status, 200, JSON.stringify(body));
    pages.push(body);
    next = body.next;
    assert.ok(pages.length < 50, "the pages never end");
  }
  return pages;
}

test("eight people on one address can each ask for a sign-up code; one person asking again and again is stopped", run, async () => {
  const ask = async (email) => (await server.call("POST", "/api/users/send-otp", { body: { name: "Asha", email, password: PASSWORD } })).status;
  for (let person = 0; person < 8; person += 1) assert.notEqual(await ask(`person${person}@example.invalid`), 429, `person ${person + 1}`);
  const same = [];
  for (let time = 0; time < 7; time += 1) same.push(await ask("again@example.invalid"));
  assert.equal(same.at(-1), 429);
});

test("two signed-in people on one address each have their own limit for routes", run, async () => {
  const other = await server.login("/api/users/login", { email: (await server.addCustomer()).email });
  const ask = async (token) => (await server.call("GET", "/api/public/reverse-geocode", { token })).status;
  const mine = await Promise.all(Array.from({ length: 70 }, () => ask(userToken)));
  assert.equal(mine.filter((status) => status === 429).length, 10);
  assert.notEqual(await ask(other), 429);
  assert.notEqual(await ask(), 429);
});

test("My requests comes in pages, with open bookings always on the first one, and nothing is missed or sent twice", run, async () => {
  const pages = await walk("/api/service-requests?limit=30", userToken);
  const open = bookings.filter((row) => !isPast(row)).map((row) => row.id);
  const first = pages[0].items.map((row) => row.id);
  assert.ok(open.every((id) => first.includes(id)));
  assert.equal(first.at(-1), openId, "newest first");
  assert.deepEqual(pages[0].counts, { all: 235, past: bookings.filter(isPast).length, done: bookings.filter((row) => row.status === "completed").length, cancelled: bookings.filter((row) => row.status === "cancelled").length });
  assert.deepEqual(new Set(pages.flatMap((page) => page.items.map((row) => row.id))), new Set(bookings.map((row) => row.id)));
  const past = (await walk("/api/service-requests?limit=40&show=past", userToken)).flatMap((page) => page.items.map((row) => row.id));
  assert.deepEqual(past, bookings.filter(isPast).map((row) => row.id));
  const cancelled = (await walk("/api/service-requests?limit=40&show=cancelled", userToken)).flatMap((page) => page.items.map((row) => row.id));
  assert.deepEqual(cancelled, bookings.filter((row) => row.status === "cancelled").map((row) => row.id));
});

test("an app that knows nothing of pages still gets a list: the newest 200 and the open ones", run, async () => {
  const { body } = await server.call("GET", "/api/service-requests", { token: userToken });
  assert.ok(Array.isArray(body));
  assert.ok(body.length >= 200 && body.length < 235);
  assert.ok(body.some((row) => row.id === openId));
  const jobs = await server.call("GET", "/api/technicians/requests", { token: technicianToken });
  assert.ok(Array.isArray(jobs.body) && jobs.body.some((row) => row.id === openId));
  const few = await server.call("GET", "/api/technicians/requests?limit=20", { token: technicianToken });
  assert.ok(few.body.length < 60 && few.body.some((row) => row.id === openId));
  const nobody = await server.login("/api/users/login", { email: (await server.addCustomer()).email });
  assert.deepEqual((await server.call("GET", "/api/service-requests?limit=30", { token: nobody })).body, { items: [], next: null, counts: { all: 0, past: 0, done: 0, cancelled: 0 } });
});

test("a page after somebody else's booking tells nothing", run, async () => {
  const other = await server.login("/api/users/login", { email: (await server.addCustomer()).email });
  assert.deepEqual((await server.call("GET", `/api/service-requests?limit=30&before=${openId}`, { token: other })).body, { items: [], next: null });
});

test("job history comes in pages, each part of it too", run, async () => {
  const all = await walk("/api/technicians/jobs/history?limit=50", technicianToken);
  assert.deepEqual(new Set(all.flatMap((page) => page.items.map((row) => row.id))), new Set(bookings.map((row) => row.id)));
  const done = (await walk("/api/technicians/jobs/history?limit=50&show=done", technicianToken)).flatMap((page) => page.items.map((row) => row.id));
  assert.deepEqual(done, bookings.filter((row) => row.status === "completed").map((row) => row.id));

  // A job the technician turned down is under All, not under Cancelled. For the customer it is a cancelled request.
  const cancelled = bookings.filter((row) => row.status === "cancelled").map((row) => row.id);
  await server.pool.query("UPDATE service_requests SET status = 'rejected' WHERE id = ?", [cancelled[0]]);
  const mine = await walk("/api/technicians/jobs/history?limit=50&show=cancelled", technicianToken);
  assert.deepEqual(mine.flatMap((page) => page.items.map((row) => row.id)), cancelled.slice(1));
  assert.equal(mine[0].counts.cancelled, cancelled.length - 1);
  assert.equal((await server.call("GET", "/api/service-requests?limit=1", { token: userToken })).body.counts.cancelled, cancelled.length);
  await server.pool.query("UPDATE service_requests SET status = 'cancelled' WHERE id = ?", [cancelled[0]]);
});

test("replies are compressed", run, async () => {
  const response = await fetch(`${server.url}/api/service-requests`, { headers: { authorization: `Bearer ${userToken}`, "accept-encoding": "gzip" } });
  assert.equal(response.headers.get("content-encoding"), "gzip");
  assert.ok((await response.json()).length >= 200);
});

test("the admin's request list is filtered and paged by the database, old bookings included", run, async () => {
  const from = new Date(Date.now() - 400 * DAY).toISOString().slice(0, 10);
  const ask = async (more) => (await server.call("GET", `/api/admin/portal/requests?from=${from}&${more}`, { token: adminToken })).body;
  const all = await ask("limit=20&page=12");
  assert.equal(all.total, 235);
  assert.equal(all.totalPages, 12);
  assert.equal(all.rows.length, 15);
  assert.equal(all.rows.at(-1).id, openId);
  assert.equal(all.counts.live, 1);
  assert.equal(all.counts.cancelled, bookings.filter((row) => row.status === "cancelled").length);
  const cash = await ask("payment=cash&tab=completed&limit=100");
  const wanted = bookings.filter((row) => row.method === "cash" && row.status === "completed").map((row) => row.id);
  assert.equal(cash.total, wanted.length);
  assert.deepEqual(cash.rows.map((row) => row.id), wanted.slice(0, 100));
  assert.equal((await ask("payment=online")).total, bookings.filter((row) => row.method !== "cash").length);
  assert.equal((await ask("payment=unpaid")).total, 235);
  assert.equal((await ask("priority=high")).total, 0);
  const oldest = bookings[233].id;
  await server.pool.query("INSERT INTO admin_actions_log SET ?", [{ id: randomUUID(), admin_id: customer.id, action_type: "markHighPriority", target_type: "service_request", target_id: oldest, source: "action", metadata: "{}" }]);
  assert.deepEqual((await ask("priority=high")).rows.map((row) => [row.id, row.priority]), [[oldest, "high"]]);
  assert.equal((await ask("priority=normal")).total, 234);
  assert.equal((await ask(`search=${oldest}`)).total, 1);
});

test("applications come in pages, those who wait first, and an old portal still gets everyone who waits", run, async () => {
  const waiting = [];
  for (let index = 0; index < 5; index += 1) waiting.push((await server.addTechnician({ status: "pending", created_at: new Date(Date.now() - (10 - index) * DAY) }, [])).id);
  const ask = async (more) => (await server.call("GET", `/api/technicians/list${more}`, { token: adminToken })).body;
  const first = await ask("?status=pending&limit=3");
  assert.deepEqual(first.items.map((row) => row.id), waiting.slice(0, 3));
  assert.deepEqual([first.total, first.counts.pending, first.counts.rejected], [5, 5, 0]);
  assert.deepEqual((await ask("?status=pending&limit=3&page=2")).items.map((row) => row.id), waiting.slice(3));
  const old = await ask("");
  assert.ok(Array.isArray(old) && waiting.every((id) => old.some((row) => row.id === id)));
});

test("an invoice without a PDF gets one when it is opened, and keeps it", run, async () => {
  const request = bookings.find((row) => row.status === "completed" && row.paid);
  const id = randomUUID();
  await server.pool.query("INSERT INTO invoices SET ?", [{ id, user_id: customer.id, order_id: `cash_${request.id}`, service_request_id: request.id, technician_id: technician.id, amount: 330, platform_fee: 30, payment_fee: 0, total_amount: 330 }]);
  const invoice = await server.call("GET", `/api/service-requests/${request.id}/invoice`, { token: userToken });
  assert.equal(invoice.body.pdf_available, true);
  const response = await fetch(server.url + invoice.body.pdf_url, { headers: { authorization: `Bearer ${userToken}` } });
  assert.equal(response.status, 200);
  assert.equal(Buffer.from(await response.arrayBuffer()).subarray(0, 5).toString(), "%PDF-");
  const [[saved]] = await server.pool.query("SELECT LENGTH(invoice_pdf) AS size FROM invoices WHERE id = ?", [id]);
  assert.ok(saved.size > 500);
});

test("an offer that is being written does not hold up the offers of other bookings", run, async () => {
  const { createPricedDispatchOffer } = await import("../services/dispatchOfferService.js");
  const { withUuidPersistence } = await import("../models/persistence.js");
  const mysql = (await import("mysql2/promise")).default;
  const helper = await server.addTechnician();
  // Two bookings that are neighbours in the table: a lock on the place around one of them would reach the other.
  const [one, two] = ["00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000002"];
  await server.pool.query("INSERT INTO service_requests (id, user_id, service_type, vehicle_type, address, status, location_lat, location_lng) VALUES ?",
    [[one, two].map((id) => [id, customer.id, "flat-tire", "car", "Street", "pending", 11.0168, 76.9558])]);
  const pool = mysql.createPool({ ...server.pool.pool.config.connectionConfig, connectionLimit: 2 });
  const [first, second] = [await pool.getConnection(), await pool.getConnection()];
  const offer = (connection, id) => createPricedDispatchOffer(null, { id }, helper, { timeoutMs: 25_000, connection: withUuidPersistence(connection) });
  try {
    await second.query("SET SESSION innodb_lock_wait_timeout = 1");
    await first.beginTransaction();
    await offer(first, one);
    await second.beginTransaction();
    await offer(second, two); // "Lock wait timeout exceeded" when the first one holds more than its own booking
    await second.commit();
    await first.commit();
    // Offered again: the older offer ends, and only the new one is open.
    await offer(first, one);
    const [again] = await server.pool.query("SELECT status, COUNT(*) AS n FROM dispatch_offers WHERE service_request_id = ? GROUP BY status ORDER BY status", [one]);
    assert.deepEqual(again.map(({ status, n }) => [status, n]), [["pending", 1], ["expired", 1]]);
  } finally {
    for (const connection of [first, second]) { await connection.rollback(); connection.release(); }
    await pool.end();
    await server.pool.query("DELETE FROM dispatch_offers WHERE service_request_id IN (?)", [[one, two]]);
    await server.pool.query("DELETE FROM service_requests WHERE id IN (?)", [[one, two]]);
    await server.pool.query("UPDATE technicians SET is_active = 0 WHERE id = ?", [helper.id]);
  }
});

test("old location points are removed, newer ones stay", run, async () => {
  const point = (days) => [randomUUID(), technician.id, openId, 11.01, 76.95, new Date(Date.now() - days * DAY)];
  await server.pool.query("INSERT INTO technician_location_history (id, technician_id, service_request_id, latitude, longitude, captured_at) VALUES ?", [[point(120), point(91), point(89), point(1)]]);
  assert.equal(await purgeOldLocations({ poolLike: server.pool, days: 90 }), 2);
  const [[left]] = await server.pool.query("SELECT COUNT(*) AS n FROM technician_location_history");
  assert.equal(left.n, 2);
});

test("the home page's totals are kept for some minutes", run, async () => {
  const first = await server.call("GET", "/api/public/stats");
  await server.addCustomer();
  const again = await server.call("GET", "/api/public/stats");
  assert.deepEqual(again.body, first.body);
  assert.ok(first.body.incidents >= 235);
});

test("an announcement reaches the open admin portal at once, on its live connection and its event stream", run, async () => {
  const { io } = await import("socket.io-client");
  const socket = io(server.url, { transports: ["websocket"], auth: { token: adminToken }, reconnection: false });
  await new Promise((resolve, reject) => { socket.once("connect", resolve); socket.once("connect_error", reject); });
  const heard = new Promise((resolve) => socket.once("admin:notification", resolve));
  const answer = await server.call("POST", "/api/admin/notifications/system", { token: adminToken, body: { title: "Rain today", message: "Expect more calls." } });
  assert.ok(answer.status < 300, JSON.stringify(answer.body));
  assert.equal((await heard).title, "Rain today");
  socket.disconnect();
  const stop = new AbortController();
  const stream = await fetch(`${server.url}/api/admin/notifications/stream`, { headers: { authorization: `Bearer ${adminToken}`, "accept-encoding": "gzip" }, signal: stop.signal });
  assert.match(stream.headers.get("content-type"), /event-stream/);
  assert.equal(stream.headers.get("content-encoding"), null);
  stop.abort();
});

test("access that is taken away closes the open app at once, not at the next check", run, async () => {
  const { io } = await import("socket.io-client");
  const socket = io(server.url, { transports: ["websocket"], auth: { token: userToken }, reconnection: false });
  await new Promise((resolve, reject) => { socket.once("connect", resolve); socket.once("connect_error", reject); });
  const answer = await server.call("PUT", `/api/admin/users/${customer.id}`, { token: adminToken, body: { name: "Test Customer", password: "Another-password-1" } });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  await until(async () => !socket.connected, "the signed-out app is disconnected", 2000);
});

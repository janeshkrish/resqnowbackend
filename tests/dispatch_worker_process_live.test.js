import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import test, { after } from "node:test";
import { io } from "socket.io-client";
import { redisUrl, startLiveServer, until } from "./helpers/liveServer.mjs";

// LOAD-019: matching runs in a process of its own, which the API starts, watches and stops.
const run = { skip: redisUrl ? false : "needs MySQL and Redis (DISPATCH_TEST_REDIS_URL)", timeout: 120_000 };
const PLACE = { location_lat: 11.0168, location_lng: 76.9558 };
const servers = [];
after(async () => { for (const server of servers) await server.stop().catch(() => {}); });

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const workerPids = (server) => [...server.log().matchAll(/\[Dispatch Worker\] Running\. pid=(\d+)/g)].map(([, pid]) => Number(pid));
const dispatch = async (server) => (await server.call("GET", "/ready")).body.dispatch;

/** An open app or admin portal, and everything it hears. */
async function connect(server, token, room, id) {
  const socket = io(server.url, { transports: ["websocket"], auth: { token }, reconnection: false, forceNew: true });
  await new Promise((resolve, reject) => { socket.once("connect", resolve); socket.once("connect_error", reject); });
  if (room) assert.deepEqual(await socket.emitWithAck(room, id), { ok: true });
  const heard = [];
  socket.onAny((event, data) => heard.push({ event, data }));
  return { heard, close: () => socket.disconnect() };
}

/** A server, and a technician whose app is open. */
async function start(redisDb, env) {
  const server = await startLiveServer({ redisDb, env });
  servers.push(server);
  const technician = await server.addTechnician();
  const app = await connect(server, await server.login("/api/technicians/login", { email: technician.email }), "join_technician_room", technician.id);
  const newCustomer = async () => { const { id, email } = await server.addCustomer(); return { id, token: await server.login("/api/users/login", { email }) }; };
  const book = async ({ customer, place = PLACE } = {}) => {
    const { token } = customer || await newCustomer();
    const answer = await server.call("POST", "/api/service-requests", { token, headers: { "Idempotency-Key": randomUUID() },
      body: { service_type: "car-flat-tire", vehicle_type: "car", vehicle_model: "Swift", address: "Gandhipuram, Coimbatore", ...place,
        contact_name: "Asha", contact_phone: "9000000001" } });
    assert.ok(answer.status < 300, `${answer.status} ${JSON.stringify(answer.body)}`);
    return answer.body.id;
  };
  const offered = (id, timeoutMs) => until(() => app.heard.find(({ event, data }) => event === "job_offer" && data.requestId === id)?.data, "the open app shows the offer", timeoutMs);
  const cancel = (id) => server.pool.query("UPDATE service_requests SET status = 'cancelled' WHERE id = ?", [id]);
  return { server, technician, app, newCustomer, book, offered, cancel, close: app.close };
}

test("the worker process matches bookings, comes back when it is killed, and never outlives the API", run, async (t) => {
  const live = await start(11, { DISPATCH_WORKER_MODE: "process", DISPATCH_OFFER_TIMEOUT_MS: "9000",
    DISPATCH_RETRY_DELAY_MS: "500", DISPATCH_MAX_RETRIES: "4" });
  const { server, app } = live;
  const [first] = workerPids(server);

  await t.test("a booking is matched there, and the open app of the technician gets the offer", async () => {
    assert.ok(alive(first) && first !== server.pid);
    assert.deepEqual(Object.keys(await dispatch(server)), ["ok", "lastSweepAt", "worker", "failedJobs"]);
    assert.equal((await dispatch(server)).worker, "running");
    const id = await live.book();
    const offer = await live.offered(id);
    assert.equal(offer.dispatchSource, "redis_queue");
    assert.match(offer.expiresAt, /^\d{4}-\d\d-\d\dT[\d:.]+Z$/, "a date arrives as it did from inside the API");
    assert.ok(app.heard.some(({ event, data }) => event === "JOB_ALERT" && data.requestId === id));
    assert.ok(app.heard.some(({ event, data }) => event === "job:list_update" && data.requestId === id));
    // Nobody answers: the worker closes the offer, also on the open app.
    await until(() => app.heard.some(({ event, data }) => event === "job:revoked" && data.requestId === id), "the app hears that the offer ran out", 20_000);
    await live.cancel(id);
  });

  await t.test("nobody is near: the customer's app and the admin portal hear it from there", async () => {
    const customer = await live.newCustomer();
    const phone = await connect(server, customer.token, "join_user_room", customer.id);
    const portal = await connect(server, await server.login("/api/admin/login", { email: "admin@example.invalid" }));
    const id = await live.book({ customer, place: { location_lat: 26.9124, location_lng: 75.7873 } });
    await until(() => phone.heard.some(({ event, data }) => event === "job:status_update" && data.requestId === id && data.dispatchOutcome === "no_technician"), "the customer is told");
    await until(() => portal.heard.some(({ event, data }) => event === "admin:notification" && data.requestId === id), "the admins are told");
    phone.close();
    portal.close();
  });

  await t.test("it does none of the API's own jobs", async () => {
    const worker = await readFile(new URL("../workers/dispatchWorker.js", import.meta.url), "utf8");
    assert.doesNotMatch(worker, /Maintenance|bootstrap|ensure[A-Z]|startFuelPriceSync|appAnalytics/);
  });

  await t.test("somebody who goes on duty during the search is asked at once", async () => {
    await server.pool.query("UPDATE technicians SET is_active = 0 WHERE id = ?", [live.technician.id]);
    const other = await server.addTechnician();
    const id = await live.book();
    await until(async () => (await server.pool.query("SELECT id FROM dispatch_offers WHERE service_request_id = ? AND technician_id = ?", [id, other.id]))[0][0], "the other technician has the offer");
    const token = await server.login("/api/technicians/login", { email: live.technician.email });
    const answer = await server.call("PATCH", "/api/technicians/me/status", { token, body: { active: true } });
    assert.ok(answer.status < 300, JSON.stringify(answer.body));
    await live.offered(id, 3000);
    await live.cancel(id);
    await server.pool.query("UPDATE technicians SET is_active = 0 WHERE id = ?", [other.id]);
  });

  await t.test("killed: a new process takes over the bookings in hand and those made meanwhile; the API stays up", async () => {
    const before = await live.book(); // Its search is running, or about to.
    process.kill(first, "SIGKILL");
    await until(() => !alive(first), "the worker process is gone");
    assert.equal(workerPids(server).length, 1);
    const meanwhile = await live.book();
    assert.equal((await server.call("GET", "/health")).status, 200);
    await until(() => workerPids(server).length === 2, "a new worker process runs");
    await live.offered(meanwhile, 10_000);
    await live.offered(before, 30_000);
    const now = await until(async () => { const state = await dispatch(server); return state.worker === "running" && state; }, "/ready says so");
    assert.equal(now.ok, true);
    assert.equal(workerPids(server).filter(alive).length, 1);
    for (const id of [before, meanwhile]) await live.cancel(id);
  });

  await t.test("the API stops (SIGTERM): the worker process stops too, by itself", async () => {
    live.close();
    const pid = workerPids(server).at(-1);
    process.kill(server.pid, "SIGTERM");
    await until(() => !alive(pid), "the worker process has stopped", 9000);
    await until(() => !alive(server.pid), "the API has stopped", 11_000);
    assert.match(server.log(), /\[Dispatch Worker\] Stopping: the API stopped\./);
    assert.equal(workerPids(server).length, 2, "nothing was started again");
  });
});

test("the API dies suddenly: the worker process notices and ends", run, async () => {
  const server = await startLiveServer({ redisDb: 11, env: { DISPATCH_WORKER_MODE: "process" } });
  servers.push(server);
  const [pid] = workerPids(server);
  assert.ok(alive(pid));
  process.kill(server.pid, "SIGKILL");
  await until(() => !alive(pid), "no process is left behind", 9000);
});

test("a worker process that cannot start: after a few tries the API matches the bookings itself", run, async () => {
  const broken = new URL("./helpers/brokenWorker.mjs", import.meta.url).href;
  const live = await start(10, { DISPATCH_WORKER_MODE: "process", NODE_OPTIONS: `--import ${broken}` });
  assert.equal(live.server.log().match(/this worker process cannot start/g).length, 4);
  assert.match(live.server.log(), /Matching now runs INSIDE the API/);
  assert.equal((await dispatch(live.server)).worker, "running");
  await live.offered(await live.book());
  live.close();
});

test("DISPATCH_WORKER_EMBEDDED=false: this server starts no worker, whatever the mode says", run, async () => {
  const server = await startLiveServer({ redisDb: 11, env: { DISPATCH_WORKER_MODE: "process", DISPATCH_WORKER_EMBEDDED: "false" } });
  servers.push(server);
  const { ok, worker } = await dispatch(server);
  assert.deepEqual({ ok, worker }, { ok: true, worker: "not embedded" });
  assert.deepEqual(workerPids(server), []);
  assert.doesNotMatch(server.log(), /Starting worker\./);
});

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import bcrypt from "bcryptjs";
import mysql from "mysql2/promise";

// The real server (index.js) on a brand-new, empty database, for tests that need all the parts
// together. Needs the throwaway MySQL and Redis that CI starts (see .github/workflows).
//
// It must never reach a real service. The server runs in an empty folder, so no .env file is read,
// gets only the settings below (no working keys), and can connect to this computer only (noNetwork.mjs).

export const redisUrl = String(process.env.DISPATCH_TEST_REDIS_URL || "").trim();
export const PASSWORD = "Test-password-1";
const SERVER = fileURLToPath(new URL("../../index.js", import.meta.url));
const NO_NETWORK = new URL("./noNetwork.mjs", import.meta.url).href;
const NOWHERE = "http://127.0.0.1:9";
const DATABASE = { host: "127.0.0.1", port: Number(process.env.APP_ANALYTICS_TEST_PORT || 13307), user: "root",
  password: process.env.APP_ANALYTICS_TEST_PASSWORD || "analytics-test-only",
  // The first log-in to a new MySQL needs this when there is no TLS. Only ever this machine's own test server (host above).
  allowPublicKeyRetrieval: true };

const freePort = () => new Promise((resolve, reject) => {
  const server = net.createServer().once("error", reject);
  server.listen(0, "127.0.0.1", () => { const { port } = server.address(); server.close(() => resolve(port)); });
});

/** redisDb: a Redis database number no other test uses. */
export async function startLiveServer({ redisDb, env = {}, port: wantedPort } = {}) {
  const name = `resqnow_live_test_${process.pid}_${randomUUID().slice(0, 8)}`;
  const owner = await mysql.createConnection(DATABASE);
  await owner.query(`CREATE DATABASE \`${name}\``);
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), "resqnow-live-"));
  const port = wantedPort || await freePort();
  const redis = new URL(redisUrl);
  redis.pathname = `/${redisDb}`;
  const log = [];
  const child = spawn(process.execPath, ["--import", NO_NETWORK, SERVER], {
    cwd: folder,
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      // The server and the database must read the clock in the same time zone: both use the computer's.
      PATH: process.env.PATH, HOME: folder, ...(process.env.TZ ? { TZ: process.env.TZ } : {}), NODE_ENV: "test", PORT: String(port),
      DB_MIGRATION_MODE: "off", DB_HOST: DATABASE.host, DB_PORT: String(DATABASE.port), DB_USER: DATABASE.user, DB_PASSWORD: DATABASE.password, DB_NAME: name,
      REDIS_URL: redis.href, JWT_SECRET: "live-test-secret-live-test-secret", ADMIN_EMAIL: "admin@example.invalid",
      ADMIN_PASSWORD_HASH: await bcrypt.hash(PASSWORD, 10), ADMIN_SESSION_VERSION: "1",
      FRONTEND_URL: "http://127.0.0.1:5173", FRONTEND_PUBLIC_URL: "http://127.0.0.1:5173", BACKEND_PUBLIC_URL: `http://127.0.0.1:${port}`,
      GOOGLE_CLIENT_ID: "test", GOOGLE_CLIENT_SECRET: "test", GOOGLE_CALLBACK_URL: `http://127.0.0.1:${port}/auth/google/callback`,
      RAZORPAY_KEY_ID: "placeholder", RAZORPAY_KEY_SECRET: "placeholder", RAZORPAY_WEBHOOK_SECRET: "test", RESEND_API_KEY: "test", EMAIL_FROM: "test@example.invalid", TOMTOM_API_KEY: "",
      EMAIL_USER: "test@example.invalid", EMAIL_PASS: "test", SMTP_HOST: "127.0.0.1", SMTP_PORT: "9", SMTP_TLS_REJECT_UNAUTHORIZED: "true",
      OSRM_ROUTE_URL: NOWHERE, OSRM_URL: NOWHERE, NOMINATIM_BASE_URL: NOWHERE, PHOTON_BASE_URL: NOWHERE, OVERPASS_URL: NOWHERE,
      ROUTE_PROVIDER_RETRY_ATTEMPTS: "1", COVERAGE_JOBS_ENABLED: "false", APP_ANALYTICS_ENABLED: "false", TECHNICIAN_ACTIVITY_MONITOR_ENABLED: "false",
      ...env,
    },
  });
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => log.push(String(chunk)));
  const exited = new Promise((resolve) => child.once("exit", resolve));
  const pool = mysql.createPool({ ...DATABASE, database: name, connectionLimit: 4 });
  const url = `http://127.0.0.1:${port}`;

  const server = {
    url, pool, name, port, pid: child.pid,
    log: () => log.join(""),
    async stop() {
      child.kill("SIGTERM");
      const timer = setTimeout(() => child.kill("SIGKILL"), 8000);
      await exited;
      clearTimeout(timer);
      await pool.end();
      await owner.query(`DROP DATABASE \`${name}\``);
      await owner.end();
      await fs.rm(folder, { recursive: true, force: true });
    },
    /** One request to the server; the answer's status and JSON. */
    async call(method, route, { token, body, headers = {} } = {}) {
      const response = await fetch(url + route, {
        method,
        headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { "content-type": "application/json" } : {}), ...headers },
        body: body ? JSON.stringify(body) : undefined,
      });
      const text = await response.text();
      let json;
      try { json = JSON.parse(text); } catch { json = text; }
      return { status: response.status, body: json, headers: response.headers };
    },
    async addCustomer(fields = {}) {
      const id = randomUUID();
      const row = { id, full_name: "Test Customer", email: `${id}@example.invalid`, password_hash: await bcrypt.hash(PASSWORD, 4), is_verified: 1, role: "user", status: "approved", phone: "9000000001", ...fields };
      await pool.query("INSERT INTO users SET ?", [row]);
      return row;
    },
    /** An approved technician who is online in Coimbatore and mends flat tyres on cars. */
    async addTechnician(fields = {}, prices = [{ service_domain: "flat-tire", vehicle_type: "car", visit_charge: 100, service_charge: 200 }]) {
      const id = randomUUID();
      const phone = `9${String(Math.floor(Math.random() * 1e9)).padStart(9, "0")}`;
      const row = { id, name: "Test Technician", email: `${id}@example.invalid`, phone, password_hash: await bcrypt.hash(PASSWORD, 4), status: "approved",
        is_active: 1, is_available: 1, latitude: 11.0168, longitude: 76.9558, service_area_range: 15, service_type: "flat-tire",
        specialties: JSON.stringify(["flat-tire"]), vehicle_types: JSON.stringify({ car: true }), registration_payment_status: "completed", ...fields };
      await pool.query("INSERT INTO technicians SET ?", [row]);
      for (const price of prices) await pool.query("INSERT INTO technician_services SET ?", [{ id: randomUUID(), technician_id: id, ...price }]);
      return row;
    },
    async login(route, body) {
      const answer = await server.call("POST", route, { body: { password: PASSWORD, ...body } });
      if (!answer.body?.token) throw new Error(`Login failed: ${answer.status} ${JSON.stringify(answer.body)}`);
      return answer.body.token;
    },
  };

  const end = Date.now() + 60_000;
  for (;;) {
    const ready = await server.call("GET", "/ready").catch(() => null);
    if (ready?.body?.database?.ready && ready.body.ok) return server;
    if (child.exitCode !== null || Date.now() > end || ready?.body?.database?.lastError) {
      const tail = server.log().slice(-4000);
      await server.stop();
      throw new Error(`The server did not start: ${JSON.stringify(ready?.body)}\n${tail}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
}

export async function until(check, what, timeoutMs = 15_000) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`Timed out waiting until ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

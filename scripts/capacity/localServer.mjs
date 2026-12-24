import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import bcrypt from "bcryptjs";
import dotenv from "dotenv";
import Redis from "ioredis";
import mysql from "mysql2/promise";
import { MUST_BE_EMPTY, NOWHERE, TEST_EMAIL_DOMAIN } from "./safety.mjs";

// The real server (index.js) on this computer, with its own new database that is removed afterwards.
// It needs the throwaway MySQL and Redis of the test suite. It cannot send anything to anybody:
// noNetwork.mjs lets it talk to this computer only, and it gets no working keys.

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const NO_NETWORK = new URL("../../tests/helpers/noNetwork.mjs", import.meta.url).href;
const DATABASE = { host: "127.0.0.1", port: Number(process.env.APP_ANALYTICS_TEST_PORT || 13307), user: "root", password: process.env.APP_ANALYTICS_TEST_PASSWORD || "analytics-test-only" };

const freePort = () => new Promise((resolve, reject) => {
  const server = net.createServer().once("error", reject);
  server.listen(0, "127.0.0.1", () => { const { port } = server.address(); server.close(() => resolve(port)); });
});

/**
 * The server reads the .env file in this folder for everything it was not given, and on the owner's
 * computer that file holds the live keys. So each name in it is given as empty.
 */
export function blankedEnvFile(folder = ROOT) {
  try { return Object.fromEntries(Object.keys(dotenv.parse(fs.readFileSync(path.join(folder, ".env")))).map((name) => [name, ""])); }
  catch (error) { if (error.code === "ENOENT") return {}; throw error; }
}

function settings({ port, database, redis, jwtSecret, adminHash, poolSize }) {
  const url = `http://127.0.0.1:${port}`;
  return {
    ...blankedEnvFile(), ...blankedEnvFile(path.join(ROOT, "..")), ...Object.fromEntries(Object.keys(MUST_BE_EMPTY).map((name) => [name, ""])),
    NODE_ENV: "staging", PORT: String(port), DB_MIGRATION_MODE: "off", DB_HOST: DATABASE.host, DB_PORT: String(DATABASE.port), DB_USER: DATABASE.user, DB_PASSWORD: DATABASE.password,
    DB_NAME: database, DB_SSL: "false", ...(poolSize ? { DB_POOL_SIZE: String(poolSize) } : {}), REDIS_URL: redis, JWT_SECRET: jwtSecret,
    ADMIN_EMAIL: `office@${TEST_EMAIL_DOMAIN}`, ADMIN_PASSWORD_HASH: adminHash, ADMIN_SESSION_VERSION: "1",
    FRONTEND_URL: "http://127.0.0.1:5173", FRONTEND_PUBLIC_URL: "http://127.0.0.1:5173", BACKEND_PUBLIC_URL: url, GOOGLE_CLIENT_ID: "none", GOOGLE_CLIENT_SECRET: "none", GOOGLE_CALLBACK_URL: `${url}/auth/google/callback`,
    RAZORPAY_KEY_ID: "placeholder", RAZORPAY_KEY_SECRET: "placeholder", RAZORPAY_WEBHOOK_SECRET: "none", EMAIL_FROM: `test@${TEST_EMAIL_DOMAIN}`, EMAIL_USER: `test@${TEST_EMAIL_DOMAIN}`, EMAIL_PASS: "none",
    SMTP_HOST: "127.0.0.1", SMTP_PORT: "9", SMTP_TLS_REJECT_UNAUTHORIZED: "true", OSRM_ROUTE_URL: NOWHERE, OSRM_URL: NOWHERE, NOMINATIM_BASE_URL: NOWHERE, PHOTON_BASE_URL: NOWHERE, OVERPASS_URL: NOWHERE,
    ROUTE_PROVIDER_RETRY_ATTEMPTS: "1", COVERAGE_JOBS_ENABLED: "false", APP_ANALYTICS_ENABLED: "false",
  };
}

/** A Redis database number with nothing in it, so nobody else's queue is touched. */
async function emptyRedis() {
  const url = new URL(String(process.env.DISPATCH_TEST_REDIS_URL || "redis://127.0.0.1:16399").trim());
  if (!["127.0.0.1", "localhost"].includes(url.hostname)) throw new Error("DISPATCH_TEST_REDIS_URL must be a Redis on this computer.");
  for (let number = 11; number >= 0; number -= 1) {
    url.pathname = `/${number}`;
    const redis = new Redis(url.href, { maxRetriesPerRequest: 1, retryStrategy: () => null });
    redis.on("error", () => {});
    if (await redis.dbsize() === 0) return { url: url.href, redis };
    redis.disconnect();
  }
  throw new Error("The test Redis has no empty database number.");
}

/** Processor time used so far (all of it, and Node's main thread alone, in seconds) and memory in MB. */
function usage(pid) {
  const seconds = (file) => { const parts = fs.readFileSync(file, "utf8").split(") ")[1].split(" "); return (Number(parts[11]) + Number(parts[12])) / 100; };
  return { all: seconds(`/proc/${pid}/stat`), main: seconds(`/proc/${pid}/task/${pid}/stat`), memoryMb: Math.round(Number(/VmRSS:\s+(\d+)/.exec(fs.readFileSync(`/proc/${pid}/status`, "utf8"))[1]) / 1024) };
}

/** cpus: processor numbers the server may use, as "0" or "0,2" (Linux). copies: how many servers share the database. */
export async function startLocalServer({ cpus, copies = 1, memoryMb, logFile }) {
  const database = `resqnow_capacity_${process.pid}_${randomUUID().slice(0, 8)}`;
  const owner = await mysql.createConnection(DATABASE).catch(() => { throw new Error(`The test MySQL does not answer on 127.0.0.1:${DATABASE.port}. See docs/CAPACITY_TEST.md, "On your own computer".`); });
  const { url: redisUrl, redis } = await emptyRedis();
  await owner.query(`CREATE DATABASE \`${database}\``);
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "resqnow-capacity-"));
  const log = fs.openSync(logFile, "w");
  const jwtSecret = randomBytes(32).toString("hex");
  const adminHash = await bcrypt.hash(randomBytes(16).toString("hex"), 10);
  const running = [];

  const stop = async () => {
    for (const { child } of running) child.kill("SIGTERM");
    await Promise.race([Promise.all(running.map(({ exited }) => exited)), wait(8000)]);
    for (const { child } of running) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await Promise.all(running.map(({ exited }) => exited));
    await redis.flushdb().catch(() => {});
    redis.disconnect();
    await owner.query(`DROP DATABASE IF EXISTS \`${database}\``);
    await owner.end();
    fs.closeSync(log);
    fs.rmSync(folder, { recursive: true, force: true });
  };

  try {
    // One after the other: the first makes the tables.
    for (let copy = 0; copy < copies; copy += 1) {
      const port = await freePort();
      const command = [process.execPath, "--import", NO_NETWORK, path.join(ROOT, "index.js")];
      if (cpus) command.unshift("taskset", "-c", cpus);
      if (memoryMb) command.unshift("systemd-run", "--user", "--scope", "--quiet", "-p", `MemoryMax=${memoryMb}M`);
      const child = spawn(command[0], command.slice(1), { cwd: folder, stdio: ["ignore", log, log],
        env: { PATH: process.env.PATH, HOME: folder, ...(process.env.TZ ? { TZ: process.env.TZ } : {}),
          ...(memoryMb ? { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR, DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS } : {}),
          ...settings({ port, database, redis: redisUrl, jwtSecret, adminHash, poolSize: copies > 1 ? Math.floor(120 / copies) : null }) } });
      const exited = new Promise((resolve) => { child.once("exit", resolve); child.once("error", resolve); });
      const url = `http://127.0.0.1:${port}`;
      running.push({ child, exited, url });
      const end = Date.now() + 90_000;
      for (;;) {
        const ready = await fetch(`${url}/ready`).then((answer) => answer.json()).catch(() => null);
        if (ready?.ok) break;
        if (child.exitCode !== null || Date.now() > end || ready?.database?.lastError) throw new Error(`The server did not start (${ready?.database?.lastError || "see its log"}): ${logFile}`);
        await wait(250);
      }
    }
    await owner.query(`USE \`${database}\``);
  } catch (error) { await stop(); throw error; }

  return {
    urls: running.map(({ url }) => url), connection: owner, jwtSecret, stop,
    alive: () => running.every(({ child }) => child.exitCode === null && child.signalCode === null),
    usage: () => running.map(({ child }) => usage(child.pid)),
    databaseQuestions: async () => Number((await owner.query("SHOW GLOBAL STATUS LIKE 'Questions'"))[0][0].Value),
  };
}

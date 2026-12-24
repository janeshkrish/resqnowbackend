import express from "express";
import mysql from "mysql2/promise";
import { withUuidPersistence } from "../../models/persistence.js";
import { createUploadRouter } from "../../routes/upload.js";
import { createMemoryThrottleStore } from "../../services/loginThrottle.js";

// Only the upload route, in a process of its own, so a test can measure how much memory uploads take.
// The database's address comes from the test (file_storage.test.js).
const pool = withUuidPersistence(mysql.createPool(JSON.parse(process.env.UPLOAD_TEST_DATABASE)));
await pool.query("SELECT 1");

const app = express();
app.use("/api/upload", createUploadRouter({ getPool: async () => pool, throttleStore: createMemoryThrottleStore(), limits: { windowSeconds: 60, anonymousPerIp: 1000, perAccount: 1000 } }));
const server = app.listen(0, "127.0.0.1", () => process.send({ port: server.address().port }));

const used = () => process.memoryUsage().rss / 1024 / 1024;
let before = 0;
let peak = 0;
setInterval(() => { peak = Math.max(peak, used()); }, 5).unref();
process.on("message", (message) => {
  if (message === "start") { globalThis.gc(); before = used(); peak = before; process.send({ before }); }
  if (message === "stop") process.send({ before, peak: Math.max(peak, used()) });
});
process.on("disconnect", () => process.exit(0));

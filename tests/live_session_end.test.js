import assert from "node:assert/strict";
import { test } from "node:test";
import { EventEmitter } from "node:events";
import { createServer } from "node:http";
import jwt from "jsonwebtoken";
import { io } from "socket.io-client";
import { createAdapter } from "@socket.io/redis-adapter";
import { SocketService } from "../services/socket.js";

// The live server shares sockets between copies through Redis: ending a login must reach the
// phone whichever copy it is connected to, and at once, not at the next five-second check.
process.env.JWT_SECRET = "synthetic-session-end-secret";
const ID = "22222222-2222-4222-8222-222222222222";

/** Redis pub/sub as the adapter uses it through ioredis. */
const bus = new EventEmitter().setMaxListeners(0);
const publisher = Object.assign(new EventEmitter(), { publish: async (channel, message) => { setImmediate(() => bus.emit("say", String(channel), Buffer.from(message))); return 1; } });
function subscriber() {
  const client = new EventEmitter();
  const channels = new Set(); const patterns = new Set();
  client.subscribe = async (names) => { [names].flat().forEach((name) => channels.add(name)); };
  client.psubscribe = async (pattern) => { patterns.add(pattern); };
  client.unsubscribe = async () => {}; client.punsubscribe = async () => {};
  bus.on("say", (channel, message) => {
    if (channels.has(channel)) client.emit("messageBuffer", Buffer.from(channel), message);
    for (const pattern of patterns) if (channel.startsWith(pattern.slice(0, -1))) client.emit("pmessageBuffer", Buffer.from(pattern), Buffer.from(channel), message);
  });
  return client;
}

test("ending a technician's login closes their app's connection on another server copy at once", async (t) => {
  const copies = await Promise.all([0, 1].map(async () => {
    const server = createServer(); const service = new SocketService();
    service.init(server, { validateSession: async () => true, sessionCheckIntervalMs: 60000, socketAdapter: createAdapter(publisher, subscriber()) });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    return { server, service };
  }));
  const connect = (id) => new Promise((resolve, reject) => {
    const token = jwt.sign({ id, role: "technician", type: "technician" }, process.env.JWT_SECRET);
    const socket = io(`http://127.0.0.1:${copies[1].server.address().port}`, { reconnection: false, transports: ["websocket"], auth: { token } });
    socket.once("connect", () => resolve(socket)); socket.once("connect_error", reject);
  });
  const [ended, other] = await Promise.all([connect(ID), connect("33333333-3333-4333-8333-333333333333")]);
  t.after(async () => { ended.disconnect(); other.disconnect(); await Promise.all(copies.map(({ service }) => new Promise((resolve) => service.io.close(resolve)))); });
  const gone = new Promise((resolve, reject) => { ended.once("disconnect", resolve); setTimeout(() => reject(new Error("still connected after 2 seconds")), 2000).unref(); });
  copies[0].service.revokeSessions("technician", ID);
  assert.match(await gone, /disconnect|transport close/);
  assert.equal(other.connected, true);
});

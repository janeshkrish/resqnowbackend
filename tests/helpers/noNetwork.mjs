import net from "node:net";

// Loaded into the server that tests start (liveServer.mjs): it can talk to this computer only, so a
// test can never reach a payment, email, map or push service, whatever the code tries.
const LOCAL = /^(localhost|127\.\d+\.\d+\.\d+|::1|::ffff:127\.\d+\.\d+\.\d+)$/;
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  const host = typeof first === "object" && first !== null ? first.host : typeof first === "number" && typeof args[1] === "string" ? args[1] : undefined;
  const isPath = typeof first === "string" || first?.path;
  if (!isPath && host && !LOCAL.test(host)) {
    process.nextTick(() => this.destroy(Object.assign(new Error(`Blocked in tests: ${host}`), { code: "ECONNREFUSED" })));
    return this;
  }
  return connect.apply(this, args);
};

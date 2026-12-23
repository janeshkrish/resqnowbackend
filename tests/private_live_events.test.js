import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { readdirSync, readFileSync } from "node:fs";
import { ADMIN_ROOM, socketService } from "../services/socket.js";

// Withdrawals, payouts and technicians going on or off duty were sent to every connected app,
// customers included. Private events have an addressee: the admins, or the one technician.

const root = new URL("../", import.meta.url);
const sources = ["routes", "controllers", "services"].flatMap((dir) => readdirSync(new URL(dir, root))
  .filter((name) => name.endsWith(".js") && !name.endsWith(".test.js"))
  .map((name) => [`${dir}/${name}`, readFileSync(new URL(`${dir}/${name}`, root), "utf8")]));

test("no route or service sends an event to everyone", () => {
  const everyone = sources.filter(([name]) => name !== "services/socket.js" && name !== "services/uploadLinks.js")
    .flatMap(([name, text]) => (text.match(/\bio\??\.emit\b.*|socketService\.broadcast\(.*/g) || []).map((line) => `${name}: ${line}`));
  assert.deepEqual(everyone, []);
});

test("a technician's money event reaches only that technician, without a phone alert", () => {
  const sent = [];
  const io = { emit: () => sent.push("EVERYONE"), to: (room) => ({ emit: (event, data) => sent.push([room, event, data]) }) };
  const before = socketService.io;
  socketService.io = io;
  try {
    socketService.tellTechnician("t-1", "technician:financials_update", { technicianId: "t-1" });
    socketService.tellTechnician(null, "technician:financials_update", {});
    socketService.notifyAdmins("admin:payout_update", { amount: 5 });
  } finally { socketService.io = before; mock.restoreAll(); }
  assert.deepEqual(sent, [["technician_t-1", "technician:financials_update", { technicianId: "t-1" }], [ADMIN_ROOM, "admin:payout_update", { amount: 5 }]]);
});

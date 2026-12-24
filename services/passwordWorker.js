import { parentPort } from "node:worker_threads";
import bcrypt from "bcryptjs";

// One background thread of services/passwordHash.js. The sync calls block only this thread.
parentPort.on("message", ({ id, kind, value, against }) => {
  try {
    const result = kind === "hash" ? bcrypt.hashSync(value, against) : bcrypt.compareSync(value, against);
    parentPort.postMessage({ id, result });
  } catch (error) {
    parentPort.postMessage({ id, error: error?.message || "Password check failed." });
  }
});

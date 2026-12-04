import * as db from "../db.js";
import { ensurePasswordHelpSchema } from "../models/passwordHelpSchema.js";
import { createMysqlThrottleStore } from "./loginThrottle.js";
import { socketService } from "./socket.js";
import { createTechnicianPasswordHelp } from "./technicianPasswordHelp.js";

/** The one password-help service the technician and admin routes share. */
export const technicianPasswordHelp = createTechnicianPasswordHelp({
  getPool: db.getPool,
  ensureSchema: () => ensurePasswordHelpSchema({ getPool: db.getPool }),
  limiter: createMysqlThrottleStore({ getPool: db.getPool }),
  revokeSessions: (role, id) => socketService.revokeSessions(role, id),
  notifyAdmins: (event, data) => socketService.notifyAdmins(event, data),
  onError: (error) => console.error("[Password help]", error?.message || error),
});

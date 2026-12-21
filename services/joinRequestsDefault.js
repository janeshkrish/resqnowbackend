import * as db from "../db.js";
import { ensureJoinRequestSchema } from "../models/joinRequestSchema.js";
import { sendEventEmail } from "../utils/eventEmail.js";
import { ADMIN_NOTIFICATION_TYPES } from "./adminNotificationTypes.js";
import { createMysqlThrottleStore } from "./loginThrottle.js";
import { socketService } from "./socket.js";
import { createTechnicianJoinRequests } from "./technicianJoinRequests.js";

/** Tells the office the way a full application does: the bell in the admin portal, and the admin's email. */
export function createJoinNotifier({
  getPool = db.getPool,
  emit = (event, data) => socketService.notifyAdmins(event, data),
  sendEmail = sendEventEmail,
  adminEmail = () => String(process.env.ADMIN_EMAIL || "").trim().toLowerCase(),
} = {}) {
  return async ({ name, phone, area }) => {
    const title = "New Technician Application";
    const message = `${name}${area ? ` from ${area}` : ""} wants to join and asked for a call.`;
    const email = adminEmail();
    // The email is HTML and anyone can type on the sign-up page, so no markup goes in. It is not waited for.
    if (email) void Promise.resolve(sendEmail("ADMIN_NEW_TECHNICIAN_APPLICATION", { email, name: name.replace(/[<>&"]/g, " ").replace(/\s+/g, " ").trim(), applicantEmail: `not given, please call ${phone}` })).catch(() => {});
    await (await getPool()).execute("INSERT INTO notifications (type, title, message) VALUES (?, ?, ?)", [ADMIN_NOTIFICATION_TYPES.NEW_TECHNICIAN_APPLICATION, title, message]);
    emit("admin:notification", { title, message, created_at: new Date() });
  };
}

/** The one join-requests service the sign-up page and the admin routes share. */
export const technicianJoinRequests = createTechnicianJoinRequests({
  getPool: db.getPool,
  ensureSchema: () => ensureJoinRequestSchema({ getPool: db.getPool }),
  limiter: createMysqlThrottleStore({ getPool: db.getPool }),
  notify: createJoinNotifier(),
  onError: (error) => console.error("[Join request]", error?.message || error),
});

import { ADMIN_NOTIFICATION_TYPES } from "./adminNotificationTypes.js";
import { socketService } from "./socket.js";

/**
 * Rings the admin bell: one saved notification and a live message to admins who are online.
 * With `once`, a message that was saved before is not repeated. Never throws: the work that
 * raised the alert must not fail because of it.
 */
export async function raiseAdminAlert({ pool, sockets = socketService, title, message, requestId = null, once = false }) {
  try {
    if (once) {
      const [saved] = await pool.query("SELECT id FROM notifications WHERE type = ? AND message = ? LIMIT 1", [ADMIN_NOTIFICATION_TYPES.SYSTEM_ALERT, message]);
      if (saved?.length) return false;
    }
    await pool.execute("INSERT INTO notifications (type, title, message) VALUES (?, ?, ?)", [ADMIN_NOTIFICATION_TYPES.SYSTEM_ALERT, title, message]);
    sockets.notifyAdmins("admin:notification", { title, message, ...(requestId ? { requestId: String(requestId) } : {}), created_at: new Date() });
    return true;
  } catch (error) {
    console.error(`[Admin alert] "${title}" was not saved:`, error?.message || error);
    return false;
  }
}

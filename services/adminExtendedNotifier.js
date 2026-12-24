import { recordId, isRecordId } from "../models/identifiers.js";
import { socketService } from "./socket.js";
import { getPool } from "../db.js";
import { notificationService } from "./notificationService.js";
import { messageReceivers, removeOldTechnicianMessages, saveTechnicianMessage } from "./technicianMessages.js";

function adminExtendedBuildPayload({ type, adminId, title, message, metadata = null, technicianIds = null }) {
  const resolvedTechnicianIds = Array.isArray(technicianIds)
    ? Array.from(
      new Set(
        technicianIds
          .map((id) => recordId(id))
          .filter((id) => isRecordId(id))
      )
    )
    : [];

  const isEmergency = type === "emergencyMessage";
  return {
    type,
    adminId: adminId || null,
    title: String(title || "Admin Broadcast"),
    message: String(message || ""),
    technicianIds: resolvedTechnicianIds,
    channels: ["mobile_push", "browser_push"],
    priority: isEmergency ? "HIGH" : "NORMAL",
    sound: isEmergency,
    metadata: metadata || null,
    timestamp: new Date().toISOString(),
  };
}

const MESSAGE_KIND = { emergencyMessage: "emergency", technicianBroadcast: "message", systemAnnouncement: "announcement" };

function adminExtendedMapEventByType(type) {
  if (type === "emergencyMessage") return "admin:emergency_message";
  if (type === "technicianBroadcast") return "admin:technician_broadcast";
  return "admin:system_announcement";
}

async function adminExtendedEmitBroadcast(payload) {
  // Saved before it is sent: if saving fails nobody gets half a message, and the admin sees the error.
  const pool = await getPool();
  const targetTechnicianIds = await messageReceivers(pool, payload?.technicianIds);
  await saveTechnicianMessage(pool, targetTechnicianIds, { kind: MESSAGE_KIND[payload?.type], title: payload?.title, message: payload?.message });
  removeOldTechnicianMessages(pool).catch((error) => console.warn("[Technician messages] Old ones were not removed:", error?.message || error));
  const eventName = adminExtendedMapEventByType(payload?.type);

  if (socketService.io) {
    targetTechnicianIds.forEach((technicianId) => {
      socketService.io.to(`technician_${String(technicianId)}`).emit("admin:broadcast", payload);
      socketService.io.to(`technician_${String(technicianId)}`).emit(eventName, payload);
    });
  }

  await Promise.allSettled(
    targetTechnicianIds.map((technicianId) =>
      notificationService.sendPushNotification(
        technicianId,
        "technician",
        eventName,
        payload
      )
    )
  );

  return {
    ...payload,
    technicianIds: targetTechnicianIds,
    targetCount: targetTechnicianIds.length,
  };
}

export async function adminExtendedSystemAnnouncement({ adminId, title, message, metadata = null }) {
  return adminExtendedEmitBroadcast(
    adminExtendedBuildPayload({
      type: "systemAnnouncement",
      adminId,
      title,
      message,
      metadata,
    })
  );
}

export async function adminExtendedTechnicianBroadcast({
  adminId,
  title,
  message,
  metadata = null,
  technicianIds = null,
}) {
  return adminExtendedEmitBroadcast(
    adminExtendedBuildPayload({
      type: "technicianBroadcast",
      adminId,
      title,
      message,
      metadata,
      technicianIds,
    })
  );
}

export async function adminExtendedEmergencyMessage({ adminId, title, message, metadata = null }) {
  return adminExtendedEmitBroadcast(
    adminExtendedBuildPayload({
      type: "emergencyMessage",
      adminId,
      title: title || "Emergency",
      message,
      metadata,
    })
  );
}

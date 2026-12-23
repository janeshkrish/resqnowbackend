import { adminActorId } from "../models/userIdentity.js";
import { recordId, isRecordId } from "../models/identifiers.js";
import { Router } from "express";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import * as db from "../db.js";
import * as mail from "../services/mailer.js";
import { addClient } from "../sse.js";
import { signAdminToken, verifyAdmin } from "../middleware/auth.js";
import { adminEmail as configuredAdminEmail, checkAdminLogin } from "../services/adminCredentials.js";
import { loginThrottle, emailFromBody } from "../services/loginThrottle.js";
import { PHONE_TAKEN, isTechnicianPhoneTaken, loginPhone } from "../services/technicianLoginPhone.js";
import { waitingJoinRequests } from "../services/technicianJoinRequests.js";
import { sendConfirmEmail } from "../services/confirmEmail.js";
import { passwordProblem } from "../services/passwordRules.js";
import { canonicalizeServiceDomain, canonicalizeVehicleFamily } from "../services/serviceNormalization.js";
import { normalizeTechnicianPricingEntries } from "../models/technicianPricing.js";
import { replaceTechnicianPricingRows } from "../services/technicianPricingStore.js";
import { loadTechnicianFleetVehicles } from "../services/towTruckCapability.js";
import { isTowingServiceType } from "../services/towingServiceType.js";
import { hasOfferPrice } from "../services/dispatchPricingService.js";
import { normalizeTechnicianServiceConfiguration } from "../services/adminTechnicianServiceConfiguration.js";
import { runDispatchMatrixAudit } from "../services/dispatchMatrixAudit.js";
import { FuelPriceError, getFuelPriceService } from "../services/fuelPriceService.js";
import * as adminServicesController from "../controllers/adminServicesController.js";
import { getDashboard, getAdminAuditLogs } from "../controllers/adminController.js";
import {
  getRequests,
  assignRequest,
  escalateRequest,
  markHighPriority,
  closeRequest,
  overrideRequestPricing,
} from "../controllers/requestController.js";
import {
  getAdminRequestAssignmentCandidates,
  getAdminRequestDetails,
  getAdminTechnicianDetails,
} from "../controllers/adminDetailsController.js";
import {
  getTechnicians,
  getTechnicianLoginActivity,
  toggleTechnicianVisibility,
  addTechnicianNote,
  sendTechnicianLoginReminder,
} from "../controllers/technicianController.js";
import {
  getFinanceSummary,
  getFinanceTransactions,
  exportFinanceCsv,
  getFlaggedPayments,
  getPayoutHistory,
  getPayoutQueue,
  exportPayoutQueueCsv,
  markTechnicianPaymentCompleted,
  getWithdrawalRequests,
  startWithdrawalProcessing,
  rejectWithdrawal,
  markWithdrawalPaid,
  getRefundHistory,
  refundTransaction,
  getWalletBalances,
  triggerWalletPayout,
} from "../controllers/financeController.js";
import { getAnalytics } from "../controllers/analyticsController.js";
import { textProblem } from "../utils/textInput.js";
import {
  createComplaint,
  getComplaints,
  assignComplaint,
  resolveComplaint,
  addComplaintInternalNote,
} from "../controllers/complaintController.js";
import {
  adminExtendedEmergencyMessage,
  adminExtendedSystemAnnouncement,
  adminExtendedTechnicianBroadcast,
} from "../services/adminExtendedNotifier.js";
import {
  getTemplates as getEmailTemplates,
  updateTemplate as updateEmailTemplate,
} from "../controllers/emailTemplateController.js";
import {
  ADMIN_NOTIFICATION_TYPES,
  ADMIN_NOTIFICATION_TYPE_FILTER_VALUES,
  normalizeAdminNotificationType,
} from "../services/adminNotificationTypes.js";

const router = Router();
const JWT_SECRET = String(process.env.JWT_SECRET || "").trim();

router.post("/login", loginThrottle({ scope: "admin", account: emailFromBody }), async (req, res, next) => {
  const { email, password } = req.body || {};
  let outcome;
  try { outcome = await checkAdminLogin(email, password); } catch (error) { return next(error); }
  if (outcome === "not_configured") {
    return res.status(503).json({ error: "Admin login is not configured." });
  }
  if (outcome !== "ok") {
    return res.status(401).json({ error: "Invalid email or password." });
  }
  const adminEmail = configuredAdminEmail();
  let token;
  try { token = await signAdminToken(adminEmail); } catch (error) { return next(error); }
  return res.json({
    token,
    admin: { email: adminEmail, name: "Admin", role: "admin", id: jwt.decode(token).id },
  });
});

// Protect every admin endpoint except /login.
router.use((req, res, next) => {
  return verifyAdmin(req, res, next);
});

// --- Admin Extended SaaS API contract (/api/admin/*) ---
router.get("/dashboard", getDashboard);

router.get("/requests", getRequests);
router.get("/requests/:requestId", getAdminRequestDetails);
router.get("/requests/:requestId/candidates", getAdminRequestAssignmentCandidates);
router.post("/assign", assignRequest);
router.post("/requests/:requestId/assign", assignRequest);
router.post("/escalate", escalateRequest);
router.post("/requests/:requestId/escalate", escalateRequest);
router.post("/requests/high-priority", markHighPriority);
router.post("/requests/pricing-override", overrideRequestPricing);
router.post("/requests/:requestId/fare", overrideRequestPricing);
router.post("/close", closeRequest);
router.post("/requests/close", closeRequest);

router.get("/technicians", getTechnicians);
router.get("/technicians/:id", getAdminTechnicianDetails);
router.get("/technician/:technicianId/login-activity", getTechnicianLoginActivity);
router.post("/technician/toggle", toggleTechnicianVisibility);
router.post("/technician/note", addTechnicianNote);
router.post("/technician/send-login-reminder", sendTechnicianLoginReminder);

router.get("/finance/summary", getFinanceSummary);
router.get("/finance", getFinanceTransactions);
router.get("/finance/transactions", getFinanceTransactions);
router.get("/finance/export", exportFinanceCsv);
router.get("/finance/wallets", getWalletBalances);
router.get("/finance/withdrawal-requests", getWithdrawalRequests);
router.post("/finance/withdrawal-requests/:withdrawalRequestId/start", startWithdrawalProcessing);
router.post("/finance/withdrawal-requests/:withdrawalRequestId/reject", rejectWithdrawal);
router.post("/finance/withdrawal-requests/:withdrawalRequestId/mark-paid", markWithdrawalPaid);
router.get("/finance/payouts", getPayoutHistory);
router.post("/finance/payouts", triggerWalletPayout);
router.get("/finance/payout-queue", getPayoutQueue);
router.get("/finance/payout-queue/export", exportPayoutQueueCsv);
router.get("/finance/flagged", getFlaggedPayments);
router.get("/finance/audit-logs", getAdminAuditLogs);
router.post("/pay-technician/:transactionId", markTechnicianPaymentCompleted);
router.post("/finance/refund/:transactionId", refundTransaction);
router.get("/finance/refunds/:transactionId", getRefundHistory);

router.get("/analytics", getAnalytics);
router.get("/email-templates", getEmailTemplates);
router.put("/email-templates/:eventType", updateEmailTemplate);

router.post("/complaints", createComplaint);
router.get("/complaints", getComplaints);
router.post("/complaints/assign", assignComplaint);
router.post("/complaints/resolve", resolveComplaint);
router.post("/complaints/internal-note", addComplaintInternalNote);

// --- Service Configuration ---
router.get("/services", adminServicesController.getServices);
router.post("/services", adminServicesController.createService);
router.put("/services/:id", adminServicesController.updateService);
router.delete("/services/:id", adminServicesController.deleteService);

router.get("/vehicle-categories", adminServicesController.getVehicleCategories);
router.post("/vehicle-categories", adminServicesController.createVehicleCategory);
router.delete("/vehicle-categories/:id", adminServicesController.deleteVehicleCategory);

router.get("/vehicle-subcategories", adminServicesController.getVehicleSubcategories);
router.post("/vehicle-subcategories", adminServicesController.createVehicleSubcategory);
router.delete("/vehicle-subcategories/:id", adminServicesController.deleteVehicleSubcategory);

router.get("/pricing-fields", adminServicesController.getPricingFields);
router.post("/pricing-fields", adminServicesController.createPricingField);
router.delete("/pricing-fields/:id", adminServicesController.deletePricingField);

router.get("/fleets", adminServicesController.getFleets);
router.post("/fleets", adminServicesController.createFleet);
router.delete("/fleets/:id", adminServicesController.deleteFleet);


const ADMIN_NOTIFICATION_TYPE_PLACEHOLDERS = ADMIN_NOTIFICATION_TYPE_FILTER_VALUES
  .map(() => "?")
  .join(", ");

function resolveAdminId(req) {
  return adminActorId(req);
}

function emitAdminNotification(req, payload = {}) {
  const title = String(payload.title || "").trim();
  const message = String(payload.message || "").trim();
  if (!title || !message) return;

  socketService.notifyAdmins("admin:notification", {
    id: payload.id ?? null,
    type: payload.type || ADMIN_NOTIFICATION_TYPES.SYSTEM_ALERT,
    title,
    message,
    created_at: payload.created_at || new Date().toISOString(),
  });
}

function normalizeTechnicianIds(value) {
  if (!Array.isArray(value)) return [];
  return Array.from(
    new Set(
      value
        .map((id) => recordId(String(id || "").replace(/#/g, "").trim()))
      .filter((id) => isRecordId(id))
    )
  );
}

function normalizePositiveInteger(value) {
  return recordId(value);
}

function toPositiveIntegerList(rows, key = "id") {
  if (!Array.isArray(rows)) return [];
  return Array.from(
    new Set(
      rows
        .map((row) => recordId(row?.[key]))
        .filter(isRecordId)
    )
  );
}

function createTableInspector(connection) {
  const knownTables = new Map();

  return async function hasTable(tableName) {
    const normalizedTableName = String(tableName || "").trim();
    if (!normalizedTableName) return false;
    if (knownTables.has(normalizedTableName)) {
      return knownTables.get(normalizedTableName);
    }

    const [rows] = await connection.query(
      `SELECT 1
         FROM information_schema.tables
        WHERE table_schema = DATABASE()
          AND table_name = ?
        LIMIT 1`,
      [normalizedTableName]
    );
    const exists = Array.isArray(rows) && rows.length > 0;
    knownTables.set(normalizedTableName, exists);
    if (!exists) {
      console.warn(`[Admin delete] Skipping missing table: ${normalizedTableName}`);
    }
    return exists;
  };
}

async function queryRowsIfTableExists(connection, hasTable, tableName, sql, params = []) {
  if (!(await hasTable(tableName))) {
    return [];
  }

  const [rows] = await connection.query(sql, params);
  return Array.isArray(rows) ? rows : [];
}

async function executeIfTableExists(connection, hasTable, tableName, sql, params = []) {
  if (!(await hasTable(tableName))) {
    return null;
  }

  const [result] = await connection.execute(sql, params);
  return result;
}

async function deleteByIdsIfTableExists(connection, hasTable, tableName, columnName, ids = []) {
  if (!Array.isArray(ids) || ids.length === 0) return null;
  const placeholders = ids.map(() => "?").join(", ");
  return executeIfTableExists(
    connection,
    hasTable,
    tableName,
    `DELETE FROM ${tableName} WHERE ${columnName} IN (${placeholders})`,
    ids
  );
}

async function clearNullableReferenceByIdsIfTableExists(connection, hasTable, tableName, columnName, ids = []) {
  if (!Array.isArray(ids) || ids.length === 0) return null;
  const placeholders = ids.map(() => "?").join(", ");
  return executeIfTableExists(
    connection,
    hasTable,
    tableName,
    `UPDATE ${tableName} SET ${columnName} = NULL WHERE ${columnName} IN (${placeholders})`,
    ids
  );
}

async function persistAdminSystemAlert(title, message) {
  const pool = await db.getPool();
  const [insertResult] = await pool.execute(
    `INSERT INTO notifications (type, title, message, is_read)
     VALUES (?, ?, ?, 0)`,
    [ADMIN_NOTIFICATION_TYPES.SYSTEM_ALERT, title, message]
  );
  return recordId(insertResult.insertId);
}

async function sendAdminSystemAnnouncement(req, res) {
  const title = String(req.body?.title || "").trim();
  const message = String(req.body?.message || "").trim();
  if (!title || !message) {
    return res.status(400).json({ error: "title and message are required." });
  }

  const payload = await adminExtendedSystemAnnouncement({
    adminId: resolveAdminId(req),
    title,
    message,
    metadata: req.body?.metadata || null,
  });
  const notificationId = await persistAdminSystemAlert(title, message);
  emitAdminNotification(req, {
    id: notificationId,
    type: ADMIN_NOTIFICATION_TYPES.SYSTEM_ALERT,
    title,
    message,
  });
  return res.status(201).json({ success: true, notificationId, payload });
}

async function sendAdminTechnicianBroadcast(req, res) {
  const title = String(req.body?.title || "").trim();
  const message = String(req.body?.message || "").trim();
  const technicianIds = normalizeTechnicianIds(req.body?.technicianIds);

  if (!title || !message) {
    return res.status(400).json({ error: "title and message are required." });
  }
  if (technicianIds.length === 0) {
    return res.status(400).json({ error: "At least one technicianId is required." });
  }

  const payload = await adminExtendedTechnicianBroadcast({
    adminId: resolveAdminId(req),
    title,
    message,
    metadata: req.body?.metadata || null,
    technicianIds,
  });
  const notificationId = await persistAdminSystemAlert(title, message);
  emitAdminNotification(req, {
    id: notificationId,
    type: ADMIN_NOTIFICATION_TYPES.SYSTEM_ALERT,
    title,
    message,
  });
  return res.status(201).json({ success: true, notificationId, payload });
}

async function sendAdminEmergencyMessage(req, res) {
  const title = String(req.body?.title || "").trim();
  const message = String(req.body?.message || "").trim();
  if (!title || !message) {
    return res.status(400).json({ error: "title and message are required." });
  }

  const payload = await adminExtendedEmergencyMessage({
    adminId: resolveAdminId(req),
    title,
    message,
    metadata: {
      ...(req.body?.metadata || {}),
      priority: "HIGH",
      sound: true,
    },
  });
  const notificationId = await persistAdminSystemAlert(title, message);
  emitAdminNotification(req, {
    id: notificationId,
    type: ADMIN_NOTIFICATION_TYPES.SYSTEM_ALERT,
    title,
    message,
  });
  return res.status(201).json({ success: true, notificationId, payload });
}

router.post("/notifications/broadcast", async (req, res) => {
  try {
    const type = String(req.body?.type || "system").trim().toLowerCase();
    if (type === "technician") {
      return await sendAdminTechnicianBroadcast(req, res);
    }
    if (type === "emergency") {
      return await sendAdminEmergencyMessage(req, res);
    }
    return await sendAdminSystemAnnouncement(req, res);
  } catch (error) {
    console.error("[Admin notifications broadcast]", error);
    return res.status(500).json({ error: "Failed to broadcast notification." });
  }
});

router.post("/notifications/system", async (req, res) => {
  try {
    return await sendAdminSystemAnnouncement(req, res);
  } catch (error) {
    console.error("[Admin notifications system]", error);
    return res.status(500).json({ error: "Failed to send system announcement." });
  }
});

router.post("/notifications/technician", async (req, res) => {
  try {
    return await sendAdminTechnicianBroadcast(req, res);
  } catch (error) {
    console.error("[Admin notifications technician]", error);
    return res.status(500).json({ error: "Failed to send technician broadcast." });
  }
});

router.post("/notifications/emergency", async (req, res) => {
  try {
    return await sendAdminEmergencyMessage(req, res);
  } catch (error) {
    console.error("[Admin notifications emergency]", error);
    return res.status(500).json({ error: "Failed to send emergency message." });
  }
});

// --- Notifications ---

// 1. Get notifications stream (SSE)
router.get("/notifications/stream", (req, res) => {
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders();

  addClient(res);

  req.on("close", () => {
    // Client handling is done in sse.js, but we can log here if needed
  });
});

// 2. Get notification count (unread)
router.get("/notifications/count", async (_req, res) => {
  try {
    const pool = await db.getPool();
    const [rows] = await pool.query(
      `SELECT COUNT(*) as count
       FROM notifications
       WHERE is_read = 0
         AND LOWER(COALESCE(type, '')) IN (${ADMIN_NOTIFICATION_TYPE_PLACEHOLDERS})`,
      ADMIN_NOTIFICATION_TYPE_FILTER_VALUES
    );
    const unreadCount = Number(rows?.[0]?.count || 0);

    const [pendingRows] = await pool.query("SELECT COUNT(*) as count FROM technicians WHERE status = 'pending'");
    const pendingApplications = Number(pendingRows?.[0]?.count || 0) + (await waitingJoinRequests(pool)).count;

    return res.json({ count: unreadCount, pendingApplications });
  } catch (err) {
    console.error("[Admin notifications count]", err);
    return res.status(500).json({ error: "Failed to fetch notification count." });
  }
});

// 3. Get list of notifications (pagination)
router.get("/notifications", async (req, res) => {
  try {
    const limit = Math.min(Math.max(Number.parseInt(String(req.query.limit || "10"), 10) || 10, 1), 100);
    const offset = Math.max(Number.parseInt(String(req.query.offset || "0"), 10) || 0, 0);

    const pool = await db.getPool();
    const [rows] = await pool.query(
      `SELECT *
       FROM notifications
       WHERE LOWER(COALESCE(type, '')) IN (${ADMIN_NOTIFICATION_TYPE_PLACEHOLDERS})
       ORDER BY created_at DESC
       LIMIT ? OFFSET ?`,
      [...ADMIN_NOTIFICATION_TYPE_FILTER_VALUES, limit, offset]
    );

    const mappedRows = (rows || []).map((row) => ({
      ...row,
      type: normalizeAdminNotificationType(row.type) || row.type,
    }));

    return res.json(mappedRows);
  } catch (err) {
    console.error("[Admin notifications list]", err);
    return res.status(500).json({ error: "Failed to fetch notifications." });
  }
});

// 4. Mark as read
router.post("/notifications/:id/read", async (req, res) => {
  try {
    const id = recordId(req.params.id);
    if (!isRecordId(id)) {
      return res.status(400).json({ error: "Invalid notification id." });
    }

    const pool = await db.getPool();
    const [updateResult] = await pool.execute(
      `UPDATE notifications
       SET is_read = 1
       WHERE id = ?
         AND LOWER(COALESCE(type, '')) IN (${ADMIN_NOTIFICATION_TYPE_PLACEHOLDERS})`,
      [id, ...ADMIN_NOTIFICATION_TYPE_FILTER_VALUES]
    );
    if (Number(updateResult?.affectedRows || 0) === 0) {
      return res.status(404).json({ error: "Notification not found." });
    }
    return res.json({ success: true });
  } catch (err) {
    console.error("[Admin notification read]", err);
    return res.status(500).json({ error: "Failed to mark notification as read." });
  }
});

router.delete("/notifications/:id", async (req, res) => {
  try {
    const id = recordId(req.params.id);
    if (!isRecordId(id)) {
      return res.status(400).json({ error: "Invalid notification id." });
    }

    const pool = await db.getPool();
    const [deleteResult] = await pool.execute(
      `DELETE FROM notifications
       WHERE id = ?
         AND LOWER(COALESCE(type, '')) IN (${ADMIN_NOTIFICATION_TYPE_PLACEHOLDERS})`,
      [id, ...ADMIN_NOTIFICATION_TYPE_FILTER_VALUES]
    );
    if (Number(deleteResult?.affectedRows || 0) === 0) {
      return res.status(404).json({ error: "Notification not found." });
    }
    return res.json({ success: true, id });
  } catch (err) {
    console.error("[Admin notification delete]", err);
    return res.status(500).json({ error: "Failed to delete notification." });
  }
});

router.get("/dispatch-audit/:requestId", async (req, res) => {
  try {
    const requestId = recordId(req.params.requestId);
    if (!isRecordId(requestId)) {
      return res.status(400).json({ error: "Invalid request id." });
    }

    const pool = await db.getPool();
    const [reqRows] = await pool.query("SELECT * FROM service_requests WHERE id = ? LIMIT 1", [requestId]);
    const requestRow = reqRows?.[0];
    if (!requestRow) {
      return res.status(404).json({ error: "Service request not found." });
    }

    let [technicianRows] = await pool.query("SELECT * FROM technicians");
    if (isTowingServiceType(requestRow.service_type)) technicianRows = await loadTechnicianFleetVehicles(pool, technicianRows);
    const [offerRows] = await pool.query(
      "SELECT technician_id, status, sent_at, expires_at FROM dispatch_offers WHERE service_request_id = ?",
      [requestId]
    );
    const offerMap = new Map((offerRows || []).map((o) => [String(o.technician_id), o]));
    // A technician who turned this job down shows as declined, whatever offer came after.
    const declinedIds = new Set((offerRows || []).filter((o) => String(o.status) === "rejected").map((o) => String(o.technician_id)));

    const { jobDispatchService } = await import("../services/jobDispatchService.js");
    const { criteria, analysis, reasonCounts } = jobDispatchService.analyzeTechnicians(
      requestRow,
      technicianRows,
      null
    );
    // The last thing dispatch checks (#41): no price for this vehicle, no offer. Said here, so "Yes" means yes.
    for (const row of analysis.filter((entry) => entry.eligible)) {
      const technician = technicianRows.find((entry) => String(entry.id) === String(row.technicianId));
      if (await hasOfferPrice({ request: requestRow, technician, connection: pool })) continue;
      row.eligible = false;
      row.reasons.push("no_price");
      reasonCounts.no_price = (reasonCounts.no_price || 0) + 1;
    }

    // Turned it down: neither dispatch nor an admin gives it to them, so "Yes" would be wrong.
    for (const row of analysis.filter((entry) => entry.eligible && declinedIds.has(String(entry.technicianId)))) {
      row.eligible = false;
      row.reasons.push("declined_this_job");
      reasonCounts.declined_this_job = (reasonCounts.declined_this_job || 0) + 1;
    }

    const enriched = analysis
      .map((row) => {
        const offer = declinedIds.has(String(row.technicianId)) ? { ...offerMap.get(String(row.technicianId)), status: "rejected" } : offerMap.get(String(row.technicianId));
        return {
          technician_id: row.technicianId,
          name: row.name,
          status: row.status,
          is_active: row.is_active,
          is_available: row.is_available,
          service_type: row.service_type,
          vehicle_types: row.vehicle_types,
          service_area_range: row.service_area_range,
          distance_km: Number.isFinite(Number(row.distanceKm)) ? Number(Number(row.distanceKm).toFixed(2)) : null,
          eligible: row.eligible,
          reject_reasons: row.reasons,
          matched_domain: row.matchedDomain,
          matched_vehicle: row.matchedVehicle,
          technician_domains: row.technicianDomains,
          technician_vehicles: row.technicianVehicles,
          dispatch_offer_status: offer?.status || null,
          dispatch_offer_sent_at: offer?.sent_at || null,
          dispatch_offer_expires_at: offer?.expires_at || null
        };
      })
      .sort((a, b) => {
        if (a.eligible !== b.eligible) return a.eligible ? -1 : 1;
        const da = Number.isFinite(Number(a.distance_km)) ? Number(a.distance_km) : Number.POSITIVE_INFINITY;
        const dbv = Number.isFinite(Number(b.distance_km)) ? Number(b.distance_km) : Number.POSITIVE_INFINITY;
        return da - dbv;
      });

    const summary = {
      total_technicians: enriched.length,
      eligible_count: enriched.filter((r) => r.eligible).length,
      rejected_count: enriched.filter((r) => !r.eligible).length,
      rejection_reason_counts: reasonCounts
    };

    return res.json({
      request: {
        id: requestRow.id,
        status: requestRow.status,
        service_type: requestRow.service_type,
        vehicle_type: requestRow.vehicle_type,
        canonical_service_domain: canonicalizeServiceDomain(String(requestRow.service_type || "").replace(/^(car|bike|ev|commercial)-/i, "")),
        canonical_vehicle_type: canonicalizeVehicleFamily(requestRow.vehicle_type || String(requestRow.service_type || "").split("-")[0]),
        address: requestRow.address,
        location_lat: requestRow.location_lat,
        location_lng: requestRow.location_lng,
        created_at: requestRow.created_at
      },
      criteria,
      summary,
      technicians: enriched
    });
  } catch (err) {
    console.error("[Admin dispatch audit]", err);
    return res.status(500).json({ error: "Failed to generate dispatch audit." });
  }
});

router.get("/dispatch-matrix-audit", async (req, res) => {
  try {
    const parseList = (value) =>
      String(value || "")
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean);

    const parseBool = (value, fallback = false) => {
      if (value == null || value === "") return fallback;
      const normalized = String(value).trim().toLowerCase();
      return normalized === "1" || normalized === "true" || normalized === "yes";
    };

    const serviceDomains = parseList(req.query.service_domains);
    const vehicleTypes = parseList(req.query.vehicle_types);
    const simulateReady = parseBool(req.query.simulate_ready, false);
    const includePassing = parseBool(req.query.include_passing, true);

    const report = await runDispatchMatrixAudit({
      serviceDomains: serviceDomains.length > 0 ? serviceDomains : undefined,
      vehicleTypes: vehicleTypes.length > 0 ? vehicleTypes : undefined,
      simulateReady,
    });

    if (!includePassing) {
      return res.json({
        ...report,
        matrix: report.missing_coverage,
      });
    }

    return res.json(report);
  } catch (err) {
    console.error("[Admin dispatch matrix audit]", err);
    return res.status(500).json({ error: "Failed to generate dispatch matrix audit." });
  }
});

router.post("/dispatch-retry/:requestId", async (req, res) => {
  try {
    const requestId = recordId(req.params.requestId);
    if (!isRecordId(requestId)) {
      return res.status(400).json({ error: "Invalid request id." });
    }

    const pool = await db.getPool();
    const [reqRows] = await pool.query("SELECT * FROM service_requests WHERE id = ? LIMIT 1", [requestId]);
    const requestRow = reqRows?.[0];
    if (!requestRow) {
      return res.status(404).json({ error: "Service request not found." });
    }

    if (requestRow.technician_id) {
      return res.status(400).json({ error: "Request already assigned to a technician." });
    }
    if (String(requestRow.status || "").toLowerCase() !== "pending") {
      return res.status(400).json({ error: "Only pending requests can be re-dispatched." });
    }

    const [beforeOffers] = await pool.query(
      "SELECT id, technician_id, status, sent_at FROM dispatch_offers WHERE service_request_id = ?",
      [requestId]
    );
    const beforeOfferIds = new Set((beforeOffers || []).map((o) => recordId(o.id)));

    const { jobDispatchService } = await import("../services/jobDispatchService.js");
    const candidates = await jobDispatchService.findTopTechnicians(requestRow, null);
    await jobDispatchService.dispatchJob(requestRow, candidates);
    // The search goes on when these offers end (#45).
    const { followUpManualOffers } = await import("../services/dispatchQueueService.js");
    await followUpManualOffers(pool, requestId).catch((error) =>
      console.error(`[Admin] Search after re-dispatch not scheduled requestId=${requestId}:`, error?.message || error));

    const [afterOffers] = await pool.query(
      "SELECT id, technician_id, status, sent_at FROM dispatch_offers WHERE service_request_id = ? ORDER BY sent_at DESC, id DESC",
      [requestId]
    );
    const newlyCreatedOffers = (afterOffers || []).filter((o) => !beforeOfferIds.has(recordId(o.id)));

    return res.json({
      success: true,
      request: {
        id: requestRow.id,
        status: requestRow.status,
        service_type: requestRow.service_type,
        vehicle_type: requestRow.vehicle_type,
      },
      candidates_found: candidates.length,
      offers_before: (beforeOffers || []).length,
      offers_after: (afterOffers || []).length,
      new_offers_created: newlyCreatedOffers.length,
      new_offers: newlyCreatedOffers.map((o) => ({
        id: o.id,
        technician_id: o.technician_id,
        status: o.status,
        sent_at: o.sent_at,
      })),
    });
  } catch (err) {
    console.error("[Admin dispatch retry]", err);
    return res.status(500).json({ error: "Failed to retry dispatch." });
  }
});

// --- Technician management (admin only) ---

const safeJsonParse = (value, fallback) => {
  if (value == null) return fallback;
  if (typeof value === "string") {
    try {
      return JSON.parse(value);
    } catch {
      return fallback;
    }
  }
  return value;
};

const toNonNegativeMoney = (value) => {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric >= 0 ? numeric : null;
};

const normalizeStringArray = (value) => {
  if (Array.isArray(value)) {
    return value.map((item) => String(item || "").trim()).filter(Boolean);
  }
  if (typeof value === "string") {
    return value
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);
  }
  return [];
};

const normalizeServiceCostEntries = (value) => normalizeTechnicianPricingEntries(value);

async function replaceTechnicianServicePricingRows(conn, technicianId, entries) {
  return replaceTechnicianPricingRows(conn, technicianId, entries);
}

router.put("/technician/:id/pricing", async (req, res) => {
  const technicianId = recordId(req.params.id);
  if (!isRecordId(technicianId)) {
    return res.status(400).json({ error: "Invalid technician id." });
  }

  const serviceCostsInput = req.body?.service_costs ?? req.body?.services_pricing ?? req.body?.pricing_config;
  if (serviceCostsInput == null) {
    return res.status(400).json({ error: "service_costs is required." });
  }

  const pool = await db.getPool();
  const conn = await pool.getConnection();

  try {
    await conn.beginTransaction();
    const [existingRows] = await conn.query(
      "SELECT id, specialties, service_type FROM technicians WHERE id = ? LIMIT 1",
      [technicianId]
    );
    if (!Array.isArray(existingRows) || existingRows.length === 0) {
      await conn.rollback();
      return res.status(404).json({ error: "Technician not found." });
    }

    const existing = existingRows[0];
    const existingServices = normalizeStringArray(safeJsonParse(existing.specialties, []));
    const derivedServices = normalizeServiceCostEntries(serviceCostsInput)
      .map((entry) => entry.service_domain)
      .filter(Boolean);
    const servicesInput = req.body?.services != null
      ? req.body.services
      : existingServices.length > 0
        ? existingServices
        : derivedServices;
    const configuration = normalizeTechnicianServiceConfiguration({
      services: servicesInput,
      serviceCosts: serviceCostsInput,
      existingPrimaryService: existing.service_type,
    });

    await replaceTechnicianServicePricingRows(conn, technicianId, configuration.serviceCosts);
    await conn.execute(
      `UPDATE technicians
          SET specialties = ?, service_type = ?, service_costs = ?
        WHERE id = ?`,
      [
        JSON.stringify(configuration.services),
        configuration.primaryService,
        JSON.stringify(configuration.serviceCosts),
        technicianId,
      ]
    );

    await conn.commit();
    return res.json({
      success: true,
      message: "Technician pricing updated successfully.",
      technician_id: technicianId,
      services: configuration.services,
      service_type: configuration.primaryService,
      service_costs: configuration.serviceCosts,
    });
  } catch (err) {
    await conn.rollback();
    console.error("[Admin technician pricing update]", err);
    return res.status(500).json({ error: "Failed to update technician pricing." });
  } finally {
    conn.release();
  }
});

router.put("/update-technician/:id", async (req, res) => {
  const technicianId = recordId(req.params.id);
  if (!isRecordId(technicianId)) {
    return res.status(400).json({ error: "Invalid technician id." });
  }

  const pool = await db.getPool();
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [existingRows] = await conn.query("SELECT * FROM technicians WHERE id = ? LIMIT 1", [technicianId]);
    if (!Array.isArray(existingRows) || existingRows.length === 0) {
      await conn.rollback();
      return res.status(404).json({ error: "Technician not found." });
    }
    const existing = existingRows[0];

    const shopName = String(req.body?.shop_name ?? req.body?.name ?? existing.name ?? "").trim();
    if (!shopName) {
      await conn.rollback();
      return res.status(400).json({ error: "Shop name is required." });
    }

    const proprietorName = String(req.body?.proprietor_name ?? existing.proprietor_name ?? "").trim();
    const contactNumber = String(req.body?.contact ?? req.body?.phone ?? existing.phone ?? "").trim();
    const address = String(req.body?.address ?? existing.address ?? "").trim();
    if (loginPhone(contactNumber) !== loginPhone(existing.phone) && await isTechnicianPhoneTaken(conn, contactNumber, technicianId)) {
      await conn.rollback();
      return res.status(409).json({ error: PHONE_TAKEN });
    }

    const incomingServices = normalizeStringArray(req.body?.services ?? req.body?.specialties);
    const currentServices = normalizeStringArray(safeJsonParse(existing.specialties, []));
    const specialties = incomingServices.length > 0 ? incomingServices : currentServices;
    const primaryService =
      canonicalizeServiceDomain(req.body?.service_type || specialties[0] || existing.service_type || "other") ||
      canonicalizeServiceDomain(existing.service_type) ||
      "other";

    const serviceCostsInput = req.body?.service_costs ?? req.body?.services_pricing ?? req.body?.pricing_config;
    const serviceCostsNormalized =
      serviceCostsInput != null
        ? normalizeServiceCostEntries(serviceCostsInput)
        : safeJsonParse(existing.service_costs, []);

    const pricingInput = req.body?.pricing;
    const pricing = pricingInput != null ? safeJsonParse(pricingInput, {}) : safeJsonParse(existing.pricing, {});

    const documentsInput = req.body?.verification_images ?? req.body?.documents;
    const documents =
      documentsInput != null
        ? safeJsonParse(documentsInput, {})
        : safeJsonParse(existing.documents, {});

    await conn.execute(
      `UPDATE technicians
       SET name = ?,
           proprietor_name = ?,
           phone = ?,
           address = ?,
           service_type = ?,
           specialties = ?,
           pricing = ?,
           service_costs = ?,
           documents = ?
       WHERE id = ?`,
      [
        shopName,
        proprietorName || null,
        contactNumber || null,
        address || null,
        primaryService,
        JSON.stringify(specialties),
        JSON.stringify(pricing && typeof pricing === "object" ? pricing : {}),
        JSON.stringify(Array.isArray(serviceCostsInput) ? serviceCostsInput : serviceCostsNormalized ?? []),
        JSON.stringify(documents && typeof documents === "object" ? documents : {}),
        technicianId
      ]
    );

    if (serviceCostsInput != null) {
      await replaceTechnicianServicePricingRows(conn, technicianId, serviceCostsNormalized);
      // Inventory is managed through /technicians/vehicles. Profile/pricing edits preserve it.
    }

    await conn.commit();
    const [updatedRows] = await pool.query("SELECT * FROM technicians WHERE id = ? LIMIT 1", [technicianId]);
    return res.json({
      message: "Technician updated successfully.",
      technician: Array.isArray(updatedRows) && updatedRows.length > 0 ? updatedRows[0] : null
    });
  } catch (err) {
    await conn.rollback();
    console.error("[Admin update-technician]", err);
    return res.status(500).json({ error: "Failed to update technician." });
  } finally {
    conn.release();
  }
});

router.get("/technicians", async (req, res) => {
  try {
    const status = (req.query.status || "").toLowerCase();
    let rows;
    if (status === "pending" || status === "approved" || status === "rejected") {
      rows = await db.query("SELECT * FROM technicians WHERE status = ? ORDER BY created_at DESC", [status]);
    } else {
      rows = await db.query("SELECT * FROM technicians ORDER BY created_at DESC");
    }
    // Using simple mapping here to avoid dependency on rowToTechnician from technicians.js
    // Or we could duplicate the mapper or move it to a shared util.
    // For now, let's just return raw rows or minimal map, frontend expects specific fields.
    // Actually, let's replicate the mapper roughly or select specific fields.
    return res.json(rows);
  } catch (err) {
    console.error("[Admin technicians list]", err);
    return res.status(500).json({ error: "Failed to fetch technicians." });
  }
});

router.put("/technicians/:id", async (req, res) => {
  try {
    const id = req.params.id;
    const problem = textProblem(req.body, {
      name: { label: "The name", max: 255 }, email: { label: "The email address", max: 255 }, phone: { label: "The phone number", max: 32 },
      service_type: { label: "The service", max: 100 }, status: { label: "The status", max: 32 },
    });
    if (problem) return res.status(400).json(problem);

    const pool = await db.getPool();

    // Check if technician exists
    const [existing] = await pool.query("SELECT id, name, email, phone, service_type, status FROM technicians WHERE id = ?", [id]);
    if (existing.length === 0) {
      return res.status(404).json({ error: "Technician not found." });
    }
    // Only what was sent changes; everything else keeps its value.
    const sent = (field) => (typeof req.body?.[field] === "string" && req.body[field].trim() ? req.body[field].trim() : existing[0][field]);
    const trimmedName = sent("name");
    const normalizedEmail = sent("email")?.toLowerCase() ?? null;
    const phone = sent("phone");
    const service_type = sent("service_type");
    const status = sent("status");
    if (!["pending", "approved", "rejected"].includes(status)) {
      return res.status(400).json({ field: "status", error: "The status must be pending, approved or rejected." });
    }
    if (phone !== existing[0].phone && !loginPhone(phone)) {
      return res.status(400).json({ field: "phone", error: "A valid mobile number is required." });
    }
    if (loginPhone(phone) !== loginPhone(existing[0].phone) && await isTechnicianPhoneTaken(pool, phone, id)) {
      return res.status(409).json({ error: PHONE_TAKEN });
    }

    // Check unique email if changed
    const [emailCheck] = await pool.query("SELECT id FROM technicians WHERE email = ? AND id != ?", [normalizedEmail, id]);
    if (emailCheck.length > 0) {
      return res.status(409).json({ error: "Email already in use by another technician." });
    }

    await pool.execute(
      "UPDATE technicians SET name = ?, email = ?, phone = ?, service_type = ?, status = ? WHERE id = ?",
      [trimmedName, normalizedEmail, phone, service_type, status, id]
    );

    return res.json({ message: "Technician updated successfully.", id });
  } catch (err) {
    console.error("[Admin update technician]", err);
    return res.status(500).json({ error: "Failed to update technician." });
  }
});

router.delete("/technicians/:id", async (req, res) => {
  let conn;
  let technicianId = null;
  try {
    technicianId = normalizePositiveInteger(req.params.id);
    if (!technicianId) {
      return res.status(400).json({ message: "Invalid technician id." });
    }

    const pool = await db.getPool();
    conn = await pool.getConnection();
    await conn.beginTransaction();

    const hasTable = createTableInspector(conn);

    const [technicianRows] = await conn.query(
      "SELECT id FROM technicians WHERE id = ? LIMIT 1",
      [technicianId]
    );
    if (technicianRows.length === 0) {
      await conn.rollback();
      return res.status(404).json({ message: "Technician not found" });
    }

    const activeRequestRows = await queryRowsIfTableExists(
      conn,
      hasTable,
      "service_requests",
      `SELECT id
         FROM service_requests
        WHERE technician_id = ?
          AND LOWER(COALESCE(status, '')) NOT IN ('completed', 'cancelled', 'paid')
        LIMIT 5`,
      [technicianId]
    );
    if (activeRequestRows.length > 0) {
      await conn.rollback();
      return res.status(409).json({
        message: "Cannot delete technician with active service requests",
      });
    }

    const walletIds = toPositiveIntegerList(
      await queryRowsIfTableExists(
        conn,
        hasTable,
        "technician_wallets",
        "SELECT id FROM technician_wallets WHERE technician_id = ?",
        [technicianId]
      )
    );
    const walletTransactionIds = toPositiveIntegerList(
      await queryRowsIfTableExists(
        conn,
        hasTable,
        "wallet_transactions",
        "SELECT id FROM wallet_transactions WHERE technician_id = ?",
        [technicianId]
      )
    );
    const payoutIds = toPositiveIntegerList(
      await queryRowsIfTableExists(
        conn,
        hasTable,
        "payouts",
        "SELECT id FROM payouts WHERE technician_id = ?",
        [technicianId]
      )
    );
    const withdrawalRequestIds = toPositiveIntegerList(
      await queryRowsIfTableExists(
        conn,
        hasTable,
        "withdrawal_requests",
        "SELECT id FROM withdrawal_requests WHERE technician_id = ?",
        [technicianId]
      )
    );

    await executeIfTableExists(
      conn,
      hasTable,
      "device_tokens",
      "DELETE FROM device_tokens WHERE user_id = ? AND user_type = 'technician'",
      [technicianId]
    );
    await executeIfTableExists(
      conn,
      hasTable,
      "dispatch_offers",
      "DELETE FROM dispatch_offers WHERE technician_id = ?",
      [technicianId]
    );
    await executeIfTableExists(
      conn,
      hasTable,
      "technician_location_history",
      "DELETE FROM technician_location_history WHERE technician_id = ?",
      [technicianId]
    );
    await executeIfTableExists(
      conn,
      hasTable,
      "technician_login_sessions",
      "DELETE FROM technician_login_sessions WHERE technician_id = ?",
      [technicianId]
    );
    await executeIfTableExists(
      conn,
      hasTable,
      "technician_activity_alerts",
      "DELETE FROM technician_activity_alerts WHERE technician_id = ?",
      [technicianId]
    );
    await executeIfTableExists(
      conn,
      hasTable,
      "technician_dues",
      "DELETE FROM technician_dues WHERE technician_id = ?",
      [technicianId]
    );
    await executeIfTableExists(
      conn,
      hasTable,
      "reviews",
      "DELETE FROM reviews WHERE technician_id = ?",
      [technicianId]
    );
    await executeIfTableExists(
      conn,
      hasTable,
      "technician_services",
      "DELETE FROM technician_services WHERE technician_id = ?",
      [technicianId]
    );
    await executeIfTableExists(
      conn,
      hasTable,
      "admin_actions_log",
      "DELETE FROM admin_actions_log WHERE technician_id = ?",
      [technicianId]
    );
    await executeIfTableExists(
      conn,
      hasTable,
      "account_notes",
      "DELETE FROM account_notes WHERE technician_id = ?",
      [technicianId]
    );

    await executeIfTableExists(
      conn,
      hasTable,
      "payment_refunds",
      "UPDATE payment_refunds SET technician_id = NULL WHERE technician_id = ?",
      [technicianId]
    );
    await executeIfTableExists(
      conn,
      hasTable,
      "job_monitoring_alerts",
      "UPDATE job_monitoring_alerts SET technician_id = NULL WHERE technician_id = ?",
      [technicianId]
    );
    await executeIfTableExists(
      conn,
      hasTable,
      "invoices",
      "UPDATE invoices SET technician_id = NULL WHERE technician_id = ?",
      [technicianId]
    );
    await executeIfTableExists(
      conn,
      hasTable,
      "service_requests",
      "UPDATE service_requests SET technician_id = NULL, updated_at = NOW() WHERE technician_id = ?",
      [technicianId]
    );

    await clearNullableReferenceByIdsIfTableExists(
      conn,
      hasTable,
      "payments",
      "wallet_transaction_id",
      walletTransactionIds
    );
    await clearNullableReferenceByIdsIfTableExists(
      conn,
      hasTable,
      "payment_refunds",
      "wallet_transaction_id",
      walletTransactionIds
    );

    await deleteByIdsIfTableExists(
      conn,
      hasTable,
      "payout_allocations",
      "wallet_transaction_id",
      walletTransactionIds
    );
    await deleteByIdsIfTableExists(
      conn,
      hasTable,
      "payout_allocations",
      "payout_id",
      payoutIds
    );
    await deleteByIdsIfTableExists(
      conn,
      hasTable,
      "payouts",
      "id",
      payoutIds
    );
    await deleteByIdsIfTableExists(
      conn,
      hasTable,
      "withdrawal_requests",
      "id",
      withdrawalRequestIds
    );
    await deleteByIdsIfTableExists(
      conn,
      hasTable,
      "wallet_transactions",
      "id",
      walletTransactionIds
    );
    await deleteByIdsIfTableExists(
      conn,
      hasTable,
      "technician_wallets",
      "id",
      walletIds
    );

    await (await import('../services/appAnalyticsStore.js')).deleteInstallationAccountLinks({connection:conn,kind:'technician',accountId:technicianId});
    const [result] = await conn.execute("DELETE FROM technicians WHERE id = ?", [technicianId]);
    await conn.commit();

    if (result.affectedRows === 0) {
      return res.status(404).json({ message: "Technician not found" });
    }

    return res.status(200).json({ message: "Deleted successfully" });
  } catch (err) {
    if (conn) {
      try {
        await conn.rollback();
      } catch {
        // ignore rollback failures
      }
    }
    console.error("[Admin delete technician]", {
      technicianId,
      code: err?.code,
      errno: err?.errno,
      message: err?.message,
      stack: err?.stack,
    });
    return res.status(500).json({ message: "Failed to delete technician" });
  } finally {
    if (conn) {
      conn.release();
    }
  }
});

// --- User management (admin only) ---

router.get("/users", async (req, res) => {
  try {
    const rows = await db.query(
      "SELECT id, full_name, email, is_verified, created_at FROM users ORDER BY created_at DESC"
    );
    return res.json(rows.map((r) => ({
      id: r.id,
      full_name: r.full_name,
      email: r.email,
      email_confirmed: Boolean(r.is_verified),
      created_at: r.created_at,
    })));
  } catch (err) {
    console.error("[Admin users list]", err);
    return res.status(500).json({ error: "Failed to fetch users." });
  }
});

router.post("/users", async (req, res) => {
  try {
    const { name, email, password } = req.body;
    const normalizedEmail = (email || "").trim().toLowerCase();
    const trimmedName = (name || "").trim();
    if (!trimmedName || !normalizedEmail || !password) {
      return res.status(400).json({ error: "Name, email and password are required." });
    }
    const badPassword = passwordProblem(password);
    if (badPassword) return res.status(400).json({ error: badPassword });
    const existing = await db.query("SELECT id FROM users WHERE email = ? LIMIT 1", [normalizedEmail]);
    if (existing.length > 0) {
      return res.status(409).json({ error: "A user with this email already exists." });
    }
    const password_hash = await bcrypt.hash(password, 10);
    const pool = await db.getPool();
    const [insertResult] = await pool.execute(
      "INSERT INTO users (full_name, email, password_hash, status) VALUES (?, ?, ?, 'approved')",
      [trimmedName, normalizedEmail, password_hash]
    );
    const insertId = insertResult.insertId;
    let emailSent = false;
    if (insertId != null) {
      try {
        await sendConfirmEmail({ userId: insertId, email: normalizedEmail, name: trimmedName }, { sendMail: mail.sendMail });
        emailSent = true;
      } catch (mailErr) {
        console.error("[Admin add user confirmation email failed]", mailErr?.message || mailErr);
      }
    }
    return res.status(201).json({
      id: insertId,
      full_name: trimmedName,
      email: normalizedEmail,
      emailSent,
      message: emailSent
        ? "User created. A confirmation email has been sent."
        : "User created, but the confirmation email could not be sent. They get a new link when they try to log in.",
    });
  } catch (err) {
    console.error("[Admin add user]", err);
    return res.status(500).json({ error: "Failed to create user." });
  }
});

router.put("/users/:id", async (req, res) => {
  try {
    const id = req.params.id;
    const { name, password } = req.body;
    const trimmedName = (name || "").trim();

    if (!trimmedName) {
      return res.status(400).json({ error: "Name is required." });
    }

    const pool = await db.getPool();
    const [existing] = await pool.query("SELECT id FROM users WHERE id = ?", [id]);
    if (existing.length === 0) {
      return res.status(404).json({ error: "User not found." });
    }

    const badPassword = password ? passwordProblem(password) : null;
    if (badPassword) return res.status(400).json({ error: badPassword });

    if (password) {
      const password_hash = await bcrypt.hash(password, 10);
      await pool.execute(
        "UPDATE users SET full_name = ?, password_hash = ?, auth_version = auth_version + 1 WHERE id = ?",
        [trimmedName, password_hash, id]
      );
    } else {
      await pool.execute(
        "UPDATE users SET full_name = ? WHERE id = ?",
        [trimmedName, id]
      );
    }

    return res.json({ message: "User updated successfully.", id, full_name: trimmedName });
  } catch (err) {
    console.error("[Admin update user]", err);
    return res.status(500).json({ error: "Failed to update user." });
  }
});

router.delete("/users/:id", async (req, res) => {
  let conn;
  let userId = null;
  try {
    userId = normalizePositiveInteger(req.params.id);
    if (!userId) {
      return res.status(400).json({ message: "Invalid user id." });
    }

    const pool = await db.getPool();
    conn = await pool.getConnection();
    await conn.beginTransaction();
    const hasTable = createTableInspector(conn);

    const [userRows] = await conn.query("SELECT id, email FROM users WHERE id = ? LIMIT 1", [userId]);
    if (userRows.length === 0) {
      await conn.rollback();
      return res.status(404).json({ message: "User not found" });
    }
    const userEmail = String(userRows[0]?.email || "").trim().toLowerCase();

    // The same rule as for technicians: a job that is still running is never deleted under someone.
    const [liveBookings] = await conn.query(
      `SELECT id FROM service_requests
       WHERE user_id = ? AND LOWER(TRIM(COALESCE(status, ''))) NOT IN ('completed', 'cancelled', 'paid') FOR UPDATE`,
      [userId]
    );
    if (liveBookings.length > 0) {
      await conn.rollback();
      return res.status(409).json({
        message: "This customer has a booking that is still open. Finish or cancel it first, then delete the customer.",
        openBookings: liveBookings.length,
      });
    }

    const requestIds = toPositiveIntegerList(
      await queryRowsIfTableExists(
        conn,
        hasTable,
        "service_requests",
        "SELECT id FROM service_requests WHERE user_id = ?",
        [userId]
      )
    );
    const paymentIds = toPositiveIntegerList(
      await queryRowsIfTableExists(
        conn,
        hasTable,
        "payments",
        "SELECT id FROM payments WHERE user_id = ?",
        [userId]
      )
    );
    const paymentWalletTransactionIds =
      paymentIds.length > 0
        ? toPositiveIntegerList(
            await queryRowsIfTableExists(
              conn,
              hasTable,
              "wallet_transactions",
              `SELECT id FROM wallet_transactions WHERE payment_id IN (${paymentIds.map(() => "?").join(", ")})`,
              paymentIds
            )
          )
        : [];
    const requestWalletTransactionIds =
      requestIds.length > 0
        ? toPositiveIntegerList(
            await queryRowsIfTableExists(
              conn,
              hasTable,
              "wallet_transactions",
              `SELECT id FROM wallet_transactions WHERE service_request_id IN (${requestIds.map(() => "?").join(", ")})`,
              requestIds
            )
          )
        : [];
    const dependentWalletTransactionIds = Array.from(
      new Set([...paymentWalletTransactionIds, ...requestWalletTransactionIds])
    );

    await executeIfTableExists(
      conn,
      hasTable,
      "device_tokens",
      "DELETE FROM device_tokens WHERE user_id = ? AND user_type = 'user'",
      [userId]
    );
    await executeIfTableExists(
      conn,
      hasTable,
      "user_vehicles",
      "DELETE FROM user_vehicles WHERE user_id = ?",
      [userId]
    );
    await executeIfTableExists(
      conn,
      hasTable,
      "reviews",
      "DELETE FROM reviews WHERE user_id = ?",
      [userId]
    );
    await executeIfTableExists(
      conn,
      hasTable,
      "invoices",
      "DELETE FROM invoices WHERE user_id = ?",
      [userId]
    );
    await deleteByIdsIfTableExists(
      conn,
      hasTable,
      "payout_allocations",
      "wallet_transaction_id",
      dependentWalletTransactionIds
    );

    if (requestIds.length > 0) {
      await deleteByIdsIfTableExists(
        conn,
        hasTable,
        "reviews",
        "service_request_id",
        requestIds
      );
      await deleteByIdsIfTableExists(
        conn,
        hasTable,
        "dispatch_offers",
        "service_request_id",
        requestIds
      );
      await deleteByIdsIfTableExists(
        conn,
        hasTable,
        "technician_dues",
        "service_request_id",
        requestIds
      );
      await deleteByIdsIfTableExists(
        conn,
        hasTable,
        "technician_location_history",
        "service_request_id",
        requestIds
      );
      await deleteByIdsIfTableExists(
        conn,
        hasTable,
        "job_monitoring_alerts",
        "service_request_id",
        requestIds
      );
      await deleteByIdsIfTableExists(
        conn,
        hasTable,
        "invoices",
        "service_request_id",
        requestIds
      );

      if (paymentIds.length > 0) {
        await deleteByIdsIfTableExists(
          conn,
          hasTable,
          "payment_refunds",
          "payment_id",
          paymentIds
        );
        await deleteByIdsIfTableExists(
          conn,
          hasTable,
          "payout_allocations",
          "payment_id",
          paymentIds
        );
        await deleteByIdsIfTableExists(
          conn,
          hasTable,
          "wallet_transactions",
          "payment_id",
          paymentIds
        );
      }

      await deleteByIdsIfTableExists(
        conn,
        hasTable,
        "payment_refunds",
        "service_request_id",
        requestIds
      );
      await deleteByIdsIfTableExists(
        conn,
        hasTable,
        "payout_allocations",
        "service_request_id",
        requestIds
      );
      await deleteByIdsIfTableExists(
        conn,
        hasTable,
        "wallet_transactions",
        "service_request_id",
        requestIds
      );
      await deleteByIdsIfTableExists(
        conn,
        hasTable,
        "payments",
        "service_request_id",
        requestIds
      );
      await executeIfTableExists(
        conn,
        hasTable,
        "payments",
        "DELETE FROM payments WHERE user_id = ?",
        [userId]
      );
      await executeIfTableExists(
        conn,
        hasTable,
        "service_requests",
        "DELETE FROM service_requests WHERE user_id = ?",
        [userId]
      );
    } else if (paymentIds.length > 0) {
      await deleteByIdsIfTableExists(
        conn,
        hasTable,
        "payment_refunds",
        "payment_id",
        paymentIds
      );
      await deleteByIdsIfTableExists(
        conn,
        hasTable,
        "payout_allocations",
        "payment_id",
        paymentIds
      );
      await deleteByIdsIfTableExists(
        conn,
        hasTable,
        "wallet_transactions",
        "payment_id",
        paymentIds
      );
      await executeIfTableExists(
        conn,
        hasTable,
        "payments",
        "DELETE FROM payments WHERE user_id = ?",
        [userId]
      );
    }

    if (userEmail) {
      await executeIfTableExists(
        conn,
        hasTable,
        "otp_requests",
        "DELETE FROM otp_requests WHERE email = ?",
        [userEmail]
      );
      await executeIfTableExists(
        conn,
        hasTable,
        "otp_rate_limits",
        "DELETE FROM otp_rate_limits WHERE email = ?",
        [userEmail]
      );
    }

    for (const table of ["voice_learning_conversations", "voice_learning_consents"]) {
      await executeIfTableExists(conn, hasTable, table, `DELETE FROM ${table} WHERE user_id = ?`, [userId]);
    }
    await (await import('../services/appAnalyticsStore.js')).deleteInstallationAccountLinks({connection:conn,kind:'user',accountId:userId});
    const [result] = await conn.execute("DELETE FROM users WHERE id = ?", [userId]);
    await conn.commit();

    if (Number(result?.affectedRows || 0) === 0) {
      return res.status(404).json({ message: "User not found" });
    }

    return res.status(200).json({ message: "Deleted successfully" });
  } catch (err) {
    if (conn) {
      try {
        await conn.rollback();
      } catch {
        // ignore rollback failures
      }
    }
    console.error("[Admin delete user]", {
      userId,
      code: err?.code,
      errno: err?.errno,
      message: err?.message,
      stack: err?.stack,
    });
    return res.status(500).json({ message: "Failed to delete user" });
  } finally {
    if (conn) {
      conn.release();
    }
  }
});

// --- Fuel prices shown on the customer home screen ---
// GET /api/admin/fuel-prices?state=Tamil Nadu&area=Coimbatore&days=14
router.get("/fuel-prices", async (req, res) => {
  try {
    const rows = await getFuelPriceService().listPrices({ state: req.query.state, area: req.query.area, days: req.query.days });
    return res.json({ prices: rows });
  } catch (err) {
    console.error("[Admin fuel prices] list failed:", err?.message || err);
    return res.status(500).json({ message: "Failed to load fuel prices" });
  }
});

// PUT /api/admin/fuel-prices
// { state: "Tamil Nadu", area: "Coimbatore", effectiveDate?: "2026-09-26",
//   prices: { petrol: 100.9, diesel: 92.48, cng: 89.5, ev: 18 } }
// Leave `area` empty to set a state-wide price used where no area price exists.
router.put("/fuel-prices", async (req, res) => {
  try {
    const saved = await getFuelPriceService().saveManualPrices(req.body || {});
    return res.json({ message: "Fuel prices saved", ...saved });
  } catch (err) {
    if (err instanceof FuelPriceError) {
      return res.status(err.statusCode).json({ message: err.message, code: err.code });
    }
    console.error("[Admin fuel prices] save failed:", err?.message || err);
    return res.status(500).json({ message: "Failed to save fuel prices" });
  }
});

// POST /api/admin/fuel-prices/sync  — pull today's petrol/diesel prices from the provider now.
// Uses 2 requests of the provider quota; the daily automatic sync skips days already synced.
router.post("/fuel-prices/sync", async (req, res) => {
  try {
    const result = await getFuelPriceService().syncProviderPrices({ force: req.query.force === "true" });
    return res.json(result);
  } catch (err) {
    const status = err?.response?.status;
    console.error("[Admin fuel prices] sync failed:", status || "", err?.message || err);
    return res.status(502).json({
      message: status === 401 || status === 403 ? "Fuel price provider rejected the API key" : "Fuel price provider request failed",
    });
  }
});

export default router;



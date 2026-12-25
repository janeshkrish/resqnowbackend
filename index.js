import "./loadEnv.js";
import 'dotenv/config';
import express from "express";
import cors from "cors";
import compression from "compression";
import { createServer } from "http";
import path from "path";

import techniciansRouter from "./routes/technicians.js";
import adminRouter from "./routes/admin.js";
import adminMonitorRouter from "./routes/adminMonitor.js";
import adminPortalRouter from "./routes/adminPortal.js";
import adminCoverageRouter from "./routes/adminCoverage.js";
import { coverage } from "./services/coverage/index.js";
import { createAppAnalyticsRouter } from './routes/appAnalytics.js';
import { createPublicPageVisitsRouter, createAdminPageVisitsRouter } from './routes/pageVisits.js';
import { startPageVisitMaintenance } from './services/pageVisitService.js';
import { startRateLimitMaintenance } from './services/rateLimitMaintenance.js';
import { startLocationHistoryMaintenance } from './services/locationHistoryMaintenance.js';
import { startRefundFollowUp } from './services/marketplaceRefundService.js';
import { fileOwnershipGuard, startFileOwnerMaintenance } from './services/uploadOwnership.js';
import { appAnalyticsEnabled, appAnalyticsService, startAppAnalyticsMaintenance } from './services/appAnalyticsService.js';
import usersRouter from "./routes/users.js";
import authRouter from "./routes/auth.js";
import serviceRequestsRouter from "./routes/service_requests.js";
import publicRouter from "./routes/public.js";
import uploadRouter from "./routes/upload.js";
import vehiclesRouter from "./routes/vehicles.js";
import paymentsRouter, { razorpayWebhookHandler } from "./routes/payments.js";
import pricingRouter from "./routes/pricing.js";
import chatbotRouter from "./routes/chatbot.js";
import voiceRouter from "./routes/voice.js";
import adminExtendedDashboardRouter from "./routes/adminExtended.dashboard.js";
import adminExtendedRequestsRouter from "./routes/adminExtended.requests.js";
import adminExtendedTechniciansRouter from "./routes/adminExtended.technicians.js";
import adminExtendedFinanceRouter from "./routes/adminExtended.finance.js";
import adminExtendedAnalyticsRouter from "./routes/adminExtended.analytics.js";
import adminExtendedNotificationsRouter from "./routes/adminExtended.notifications.js";
import adminExtendedComplaintsRouter from "./routes/adminExtended.complaints.js";
import notificationsRouter from "./routes/notifications.js";
import adminCommandCenterRouter from "./routes/adminCommandCenter.js";
import jobsRouter from "./routes/jobs.js";

import {
  getApiBaseUrl,
  getBackendPublicUrl,
  getAllowedOriginsForLogs,
  buildCorsOptions,
  getFrontendUrl,
  getGoogleCallbackUrl,
  OriginNotAllowed,
} from "./config/network.js";
import { securityHeaders } from "./middleware/securityHeaders.js";
import { limiter } from "./middleware/limiter.js";
import { refuseWhenBusy } from "./middleware/busyDatabase.js";
import { validateEnvironmentOrThrow, logEnvironmentSummary } from "./config/envValidation.js";
import { socketService } from "./services/socket.js";
import { notificationService } from "./services/notificationService.js";
import { enableRequestEvents } from "./services/requestEvents.js";
import { trafficEtaReadiness } from "./services/trafficEtaService.js";
import { tomtomUsage } from "./services/tomtomBudget.js";
import { razorpayReadiness, startRazorpayCredentialCheck } from "./services/razorpayGateway.js";
import { getFileBucket } from "./services/fileStorage.js";
import {
  closeLiveTrackingRuntime,
  getLiveTrackingRuntime,
} from "./services/liveTrackingRuntime.js";
import { createLiveTrackingPublisher } from "./services/liveTrackingPublisher.js";
import { verifyMailerConnection } from "./services/mailer.js";
import { closePool, getPool } from "./db.js";
import { assertUuidSchema } from "./models/persistence.js";
import { ensureModelRelationships } from "./models/constraints.js";
import { databaseReadiness } from "./middleware/databaseReadiness.js";
import { requestLog } from "./middleware/requestLog.js";
import { createReadiness } from "./services/readiness.js";
import { signUploadLinksInJson } from "./services/uploadLinks.js";
import { mountCredentialSessions } from './middleware/credentialSessions.js';
import { createPasswordRecoveryRouter } from './routes/passwordRecovery.js';
import { ensurePasswordRecoverySchema } from './models/recoverySchema.js';
import { ensurePasswordHelpSchema } from './models/passwordHelpSchema.js';
import { ensureJoinRequestSchema } from './models/joinRequestSchema.js';
import { ensureWebsiteSchema } from './models/websiteSchema.js';
import { ensureVoiceLearningSchema } from './models/voiceLearningSchema.js';
import { startVoiceLearningMaintenance } from './services/voiceLearning.js';
import { createTechnicianJoinRouter } from './routes/technicianJoin.js';
import { ensureFleetTripsSchema } from './models/fleetTripsSchema.js';
import { createFleetDriverRouter, createFleetOwnerRouter } from './routes/fleetTrips.js';
import { sweepFleetTrips } from './services/fleetTrips.js';
import { ensureGoogleLoginSchema } from './services/googleLogin.js';
import { reconcileTechnicianAvailability } from "./services/technicianStateService.js";
import {
  startOperationsCommandCenterMonitor,
  stopOperationsCommandCenterMonitor,
} from "./services/operationsCommandCenterService.js";
import {
  dispatchReadiness,
  startBookingDispatchRecovery,
  stopDispatchQueueWorker,
} from "./services/dispatchQueueService.js";
import { createDispatchWorkerProcess, dispatchWorkerMode, startInlineDispatchWorker } from "./services/dispatchWorkerProcess.js";
import {
  startTechnicianActivityMonitor,
  stopTechnicianActivityMonitor,
} from "./services/technicianActivityService.js";
import { startFuelPriceSync, stopFuelPriceSync } from "./services/fuelPriceService.js";

const PORT = Number(process.env.PORT || 5000);
const HOST = "0.0.0.0";

// Where matching runs: in its own process, inside this one, or in a separate service (LOAD-019).
const workerMode = dispatchWorkerMode();
const dispatchWorkerProcess = createDispatchWorkerProcess();

const dbState = {
  ready: false,
  lastCheckedAt: null,
  lastError: null,
};

async function bootstrapDatabase() {
  await assertUuidSchema(await getPool());
  const {
    ensureTechniciansTable,
    ensureUsersTable,
    ensureOtpRequestsTable,
    ensureServiceRequestsTable,
    ensureRequestTimelineTable,
    ensureRequestAttachmentsTable,
    ensureNotificationsTable,
    ensureEmailTemplatesTable,
    ensureReviewsTable,
    ensureFilesTable,
    ensureDeviceTokensTable,
    ensurePaymentsTable,
    ensureAccountPaymentOrdersTable,
    ensureInvoicesTable,
    ensureTechnicianWalletsTable,
    ensureWalletTransactionsTable,
    ensureWithdrawalRequestsTable,
    ensurePayoutsTable,
    ensurePayoutAllocationsTable,
    ensurePaymentRefundsTable,
    ensureTechnicianApprovalAuditTable,
    ensureUserVehiclesTable,
    ensureTechnicianFleetVehiclesTable,
    ensureTechnicianTeamMembersTable,
    ensureTechnicianDuesTable,
    ensureDispatchOffersTable,
    ensureTechnicianServicesTable,
    ensurePlatformPricingConfigTable,
    ensureTechnicianLocationHistoryTable,
    ensureTechnicianLoginSessionsTable,
    ensureTechnicianActivityAlertsTable,
    ensureTechnicianMessagesTable,
    ensureJobMonitoringAlertsTable,
    updateTechniciansTableSchema,
    updateServiceRequestsTableSchema,
    updatePaymentsTableSchema,
    updateUsersTableSchema,
    ensureServiceMasterTable,
    ensureVehicleCategoryMasterTable,
    ensureVehicleSubcategoryMasterTable,
    ensureServiceVehicleMappingTable,
    ensureServicePricingFieldMasterTable,
    ensureTowingFleetMasterTable,
    ensureTechnicianServicePricingTable,
    ensurePageVisitTable,
    seedInitialServiceConfig,
  } = await import("./db.js");

  const ensureSteps = [
    ensureTechniciansTable,
    ensureUsersTable,
    ensureOtpRequestsTable,
    ensureServiceRequestsTable,
    ensureRequestTimelineTable,
    ensureRequestAttachmentsTable,
    ensureNotificationsTable,
    ensureEmailTemplatesTable,
    ensureReviewsTable,
    ensureFilesTable,
    ensureDeviceTokensTable,
    ensurePaymentsTable,
    ensureAccountPaymentOrdersTable,
    ensureInvoicesTable,
    ensureTechnicianWalletsTable,
    ensureWalletTransactionsTable,
    ensureWithdrawalRequestsTable,
    ensurePayoutsTable,
    ensurePayoutAllocationsTable,
    ensurePaymentRefundsTable,
    ensureTechnicianApprovalAuditTable,
    ensureUserVehiclesTable,
    ensureTechnicianFleetVehiclesTable,
    ensureTechnicianTeamMembersTable,
    ensureTechnicianDuesTable,
    ensureDispatchOffersTable,
    ensureTechnicianServicesTable,
    ensurePlatformPricingConfigTable,
    ensureTechnicianLocationHistoryTable,
    ensureTechnicianLoginSessionsTable,
    ensureTechnicianActivityAlertsTable,
    ensureTechnicianMessagesTable,
    ensureJobMonitoringAlertsTable,
    ensureServiceMasterTable,
    ensureVehicleCategoryMasterTable,
    ensureVehicleSubcategoryMasterTable,
    ensureServiceVehicleMappingTable,
    ensureServicePricingFieldMasterTable,
    ensureTowingFleetMasterTable,
    ensureTechnicianServicePricingTable,
    ensurePageVisitTable,
  ];

  for (const ensureStep of ensureSteps) {
    await ensureStep();
  }

  const updateSteps = [
    updateTechniciansTableSchema,
    updateServiceRequestsTableSchema,
    updatePaymentsTableSchema,
    updateUsersTableSchema,
  ];

  for (const updateStep of updateSteps) {
    await updateStep();
  }

  await ensurePasswordRecoverySchema(await getPool());
  await ensurePasswordHelpSchema({ getPool });
  await ensureJoinRequestSchema({ getPool });
  await ensureWebsiteSchema({ getPool });
  await ensureVoiceLearningSchema({ getPool });
  // Before availability is reconciled: it reads the fleet switch.
  await ensureFleetTripsSchema({ getPool });
  await ensureGoogleLoginSchema(await getPool());
  await seedInitialServiceConfig();

  const { backfillMarketplaceWalletCredits } = await import("./services/marketplaceWalletService.js");
  const pool = await getPool();
  const { ensureAdminExtendedSchema } = await import("./models/adminSchema.js");
  await ensureAdminExtendedSchema();
  await ensureModelRelationships(pool);
  await backfillMarketplaceWalletCredits(pool);
  await reconcileTechnicianAvailability(pool);
}

function createApp() {
  const app = express();
  app.set("trust proxy", 1);
  app.disable("x-powered-by");
  app.use(securityHeaders);

  const corsOptions = buildCorsOptions();
  app.use(cors(corsOptions));
  app.options("*", cors(corsOptions));

  // Replies are sent compressed (LOAD-016). Not the admin's live events: compressing would hold them back.
  app.use(compression({ filter: (req, res) => !/event-stream/i.test(String(res.getHeader("Content-Type"))) && compression.filter(req, res) }));

  // Uploaded files open only through signed links; every JSON response signs the
  // links it carries (services/uploadLinks.js, launch checklist #4).
  app.use(signUploadLinksInJson());

  // No route (including webhooks and uploads) may run against a partial transfer.
  app.use(databaseReadiness(dbState));
  app.use(refuseWhenBusy());
  mountCredentialSessions(app);

  // Razorpay webhook must receive the untouched raw body for signature verification.
  app.post("/api/payments/razorpay/webhook", express.raw({ type: "application/json" }), razorpayWebhookHandler);

  app.use('/api/app-analytics', createAppAnalyticsRouter());
  startAppAnalyticsMaintenance();
  app.use('/api/page-visits', createPublicPageVisitsRouter());
  startPageVisitMaintenance();
  startRateLimitMaintenance();
  startLocationHistoryMaintenance();
  startVoiceLearningMaintenance();
  app.use(express.json({ limit: "2mb" }));
  app.use(express.urlencoded({ extended: true }));
  // Requests may only send in uploaded files they own (#36).
  app.use(fileOwnershipGuard());
  startFileOwnerMaintenance();
  // Logs, and shows in /ready, whether Razorpay accepts the payment keys (live or test).
  startRazorpayCredentialCheck();

  // Each person has their own limit (LOAD-006). A mobile company gives many customers one internet
  // address, so the limit for an address is much higher and only stops a flood.
  const tooManyCodes = { success: false, message: "Too many OTP requests. Try again later", error: "Too many OTP requests. Try again later" };
  const otpLimiters = [
    limiter({ name: "otp-address", windowMs: 5 * 60 * 1000, max: Number(process.env.OTP_LIMIT_PER_ADDRESS || 100), message: tooManyCodes }),
    limiter({
      name: "otp-email", windowMs: 5 * 60 * 1000, max: 5, message: tooManyCodes,
      keyGenerator: (req) => String(req.body?.email || "").trim().toLowerCase() || `address:${req.ip}`,
    }),
  ];

  app.use(["/api/users/send-otp", "/api/users/send-otp-debug"], otpLimiters);

  app.use((err, _req, res, next) => {
    if (err && err.type === "entity.parse.failed") {
      return res.status(400).json({ error: "Invalid JSON payload." });
    }
    return next(err);
  });

  // One line per finished request; LOG_LEVEL chooses which (#28, middleware/requestLog.js).
  app.use(requestLog());

  app.use("/uploads", express.static(path.join(process.cwd(), "server", "uploads")));
  app.use("/api/upload", uploadRouter);

  app.use((req, _res, next) => {
    req.io = socketService.io;
    next();
  });

  // Route mounts
  // Before the technicians router: its admin "/:id" routes would otherwise take "/fleet".
  app.use("/api/technicians/fleet", createFleetOwnerRouter());
  app.use("/api/technicians/join", createTechnicianJoinRouter());
  app.use("/api/public/fleet-trips", createFleetDriverRouter());
  app.use("/api/technicians", techniciansRouter);
  app.use("/api/technician", techniciansRouter);
  app.use("/api/admin/page-visits", createAdminPageVisitsRouter());
  app.use("/api/admin/monitor", adminMonitorRouter);
  app.use("/api/admin/portal", adminPortalRouter);
  app.use("/api/admin/coverage", adminCoverageRouter);
  app.use("/api/admin", adminRouter);
  app.use("/api/users", usersRouter);
  app.use('/api/password-recovery', createPasswordRecoveryRouter());
  app.use("/api/auth", authRouter);
  app.use("/auth", authRouter); // Needed for Google callback URI compatibility
  app.use("/api/service-requests", serviceRequestsRouter);
  app.use("/api/requests", serviceRequestsRouter);
  app.use("/api/pricing", pricingRouter);
  app.use("/api/public", publicRouter);
  // Compatibility alias for public proxy endpoints such as /api/location-search.
  // The router is still the single backend OSM/provider abstraction used by /api/public/*.
  app.use("/api", publicRouter);
  app.use("/api/payments", paymentsRouter);
  app.use("/api/vehicles", vehiclesRouter);
  app.use("/api/chatbot", chatbotRouter);
  app.use("/api/voice", voiceRouter);
  app.use("/api/admin-extended", adminExtendedDashboardRouter);
  app.use("/api/admin-extended", adminExtendedRequestsRouter);
  app.use("/api/admin-extended", adminExtendedTechniciansRouter);
  app.use("/api/admin-extended", adminExtendedFinanceRouter);
  app.use("/api/admin-extended", adminExtendedAnalyticsRouter);
  app.use("/api/admin-extended", adminExtendedNotificationsRouter);
  app.use("/api/admin-extended", adminExtendedComplaintsRouter);
  app.use("/api/notifications", notificationsRouter);
  app.use("/api/jobs", jobsRouter);
  app.use("/api/admin/command-center", adminCommandCenterRouter);

  app.get("/health", (_req, res) => {
    return res.status(200).send("OK");
  });

  // Fix #29: live checks, each limited to 1 s, the result reused for 5 s. Railway checks /ready
  // during a deploy, so a version that cannot reach the database or Redis never takes over.
  const readiness = createReadiness({
    startup: () => dbState,
    checks: {
      database: async () => { await (await getPool()).query("SELECT 1"); },
      redis: async () => { await getLiveTrackingRuntime().ping(); },
      dispatch: () => dispatchReadiness({ expectWorker: workerMode !== "off" }),
    },
  });

  app.get("/ready", async (_req, res) => {
    const live = await readiness();
    const payload = {
      ok: live.ok,
      timestamp: new Date().toISOString(),
      checkedAt: live.checkedAt,
      // database.ready (startup done and the database answering now) is what
      // scripts/production-login-check.mjs reads; lastCheckedAt is when startup finished.
      database: {
        ready: live.startup.ready && live.checks.database.ok,
        lastCheckedAt: dbState.lastCheckedAt,
        lastError: dbState.lastError || live.checks.database.error || null,
      },
      redis: live.checks.redis,
      dispatch: live.checks.dispatch,
      // Whether job alerts can reach phones with the app closed (Firebase Admin credentials).
      push: { configured: notificationService.isInitialized },
      // Whether ETAs are served to the tracking screens, and whether they include live traffic.
      trafficEta: trafficEtaReadiness(),
      // How much of TomTom's monthly requests is used (services/tomtomBudget.js).
      tomtom: await tomtomUsage(),
      // Which Razorpay keys are in use (live or test) and whether Razorpay accepts them. Never the keys.
      // Informational: online payment being down does not take the server out of service.
      payments: razorpayReadiness(),
      // Where new uploads go.
      files: getFileBucket() ? "bucket" : "database",
    };
    res.set("Cache-Control", "no-store");
    return res.status(live.ok ? 200 : 503).json(payload);
  });

  app.use((err, _req, res, _next) => {
    if (err instanceof OriginNotAllowed) return res.status(403).json({ error: "This website may not use the ResQNow API." });
    // The body was larger than allowed, or cut off: the sender's mistake, not ours.
    if (err?.expose && err.status >= 400 && err.status < 500) return res.status(err.status).json({ error: "The request could not be read." });
    console.error("[UNHANDLED ROUTE ERROR]", err?.stack || err);
    if (res.headersSent) return;
    res.status(500).json({ error: "Internal server error" });
  });

  return app;
}

const app = createApp();
const httpServer = createServer(app);
const liveTrackingRuntime = getLiveTrackingRuntime();
const liveTrackingPublisher = createLiveTrackingPublisher({
  store: liveTrackingRuntime.store,
  publishLocation: (location) => socketService.publishTrackingLocation(location),
  trafficEta: liveTrackingRuntime.trafficEta,
});
enableRequestEvents();
socketService.init(httpServer, {
  isReady: () => dbState.ready,
  trackingIngestion: liveTrackingRuntime.ingestion,
  socketAdapter: liveTrackingRuntime.socketAdapter,
  onTrackingAccepted: (result) => liveTrackingPublisher.publishAccepted(result),
});

httpServer.on("error", (err) => {
  console.error("HTTP server error:", err?.stack || err);
  if (err?.code === "EADDRINUSE") {
    console.error(`Port ${PORT} is already in use.`);
  }
  process.exit(1);
});

let shuttingDown = false;
let bookingRecoveryTimer;
async function shutdown(signal) {
  clearInterval(bookingRecoveryTimer);
  if (shuttingDown) return;
  shuttingDown = true;

  console.log(`[SHUTDOWN] Received ${signal}. Closing HTTP server...`);
  const forceExitTimer = setTimeout(() => {
    console.error("[SHUTDOWN] Force exit after timeout.");
    process.exit(1);
  }, 10000);
  forceExitTimer.unref();
  // At once, not after the last connection closes: the worker process needs time to finish its bookings.
  const workerStopped = dispatchWorkerProcess.stop();

  httpServer.close(async (err) => {
    if (err) {
      console.error("[SHUTDOWN] Error while closing HTTP server:", err?.message || err);
    }
    stopTechnicianActivityMonitor();
    stopFuelPriceSync();
    stopOperationsCommandCenterMonitor();
    await workerStopped;
    await stopDispatchQueueWorker();
    await closeLiveTrackingRuntime();
    await closePool();
    clearTimeout(forceExitTimer);
    process.exit(err ? 1 : 0);
  });
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
process.on("unhandledRejection", (reason) => {
  console.error("[UNHANDLED REJECTION]", reason);
});
process.on("uncaughtException", (err) => {
  console.error("[UNCAUGHT EXCEPTION]", err?.stack || err);
});

async function startServer() {
  await new Promise((resolve) => {
    // After a restart every open app connects again within seconds. Node lets 511 wait by default and turns
    // the others away, who then lose up to 15 seconds; the system allows more (somaxconn, usually 4096).
    httpServer.listen({ port: PORT, host: HOST, backlog: 4096 }, resolve);
  });

  console.log(`Server running on port ${PORT}`);
  console.log("\n========================================");
  console.log("SERVER STARTED");
  console.log(`Bind: ${HOST}:${PORT}`);
  console.log("========================================\n");

  try {
    validateEnvironmentOrThrow();
    logEnvironmentSummary();

    try {
      await bootstrapDatabase();
      dbState.lastError = null;
      dbState.lastCheckedAt = new Date().toISOString();

      if (workerMode === "process") {
        // Not waited for. /ready answers 503 until it runs, and new bookings wait for it in the queue.
        dispatchWorkerProcess.start();
      } else if (workerMode === "inline") {
        if (!(await startInlineDispatchWorker())) throw new Error("Dispatch queue worker failed to start.");
      } else {
        console.log("[Dispatch Queue] No worker here (DISPATCH_WORKER_EMBEDDED=false): a separate service must run it.");
      }
      startOperationsCommandCenterMonitor();
      bookingRecoveryTimer = startBookingDispatchRecovery();
      // Once a minute: old driver links stop working, and owners hear when a driver's phone goes quiet.
      setInterval(() => {
        void getPool()
          .then((pool) => sweepFleetTrips(pool, {
            notifyOwner: (technicianId, data) => socketService.notifyTechnician(technicianId, "fleet:driver_quiet", data),
          }))
          .catch((error) => console.error("[Fleet] trip sweep failed:", error?.message || error));
      }, 60 * 1000).unref();
      startTechnicianActivityMonitor();
      // Refunds Razorpay has not confirmed yet are checked every minute until they are done or undone (BUG-031).
      startRefundFollowUp({
        onChange: ({ paymentId, status }) => socketService.notifyAdmins("admin:payment_update", { transactionId: paymentId, refund: status, at: new Date().toISOString() }),
      });
      startFuelPriceSync();
      coverage.start();
      // Not waited for: if it fails, only analytics is affected, and it tries again by itself.
      if (appAnalyticsEnabled()) void appAnalyticsService.prepare();
      dbState.ready = true;
    } catch (error) {
      dbState.ready = false;
      dbState.lastCheckedAt = new Date().toISOString();
      dbState.lastError = error?.message || String(error);
      console.error("[STARTUP] Application bootstrap failed. Server will continue running with readiness=false.", error?.stack || error);
    }
  } catch (error) {
    dbState.ready = false;
    dbState.lastCheckedAt = new Date().toISOString();
    dbState.lastError = error?.message || String(error);
    console.error("[STARTUP] Environment validation failed. Server will continue running with readiness=false.", error?.stack || error);
  }

  console.log(`API Base URL: ${getApiBaseUrl()}`);
  console.log(`Frontend URL: ${getFrontendUrl()}`);
  console.log(`Backend Public URL: ${getBackendPublicUrl()}`);
  console.log(`Google Callback URL: ${getGoogleCallbackUrl()}`);
  console.log(`Allowed Origins: ${getAllowedOriginsForLogs().join(", ")}`);

  // Email configuration should not block API startup; log and continue if the provider is unavailable.
  void verifyMailerConnection().then((mailerReady) => {
    if (!mailerReady) {
      console.error("[Mailer] Connectivity check failed after startup. API is running, but email sending may fail.");
    }
  });
}

startServer().catch((err) => {
  dbState.ready = false;
  dbState.lastCheckedAt = new Date().toISOString();
  dbState.lastError = err?.message || String(err);
  console.error("Fatal startup error:", err?.stack || err);
  process.exit(1);
});


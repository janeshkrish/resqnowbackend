// Fleet owners send a driver and a truck on a job; the driver works from a link with no login.
import { Router } from "express";
import { limiter } from "../middleware/limiter.js";

import { getPool } from "../db.js";
import { verifyTechnician } from "../middleware/auth.js";
import { ensureFleetTripsSchema } from "../models/fleetTripsSchema.js";
import {
  FleetTripError,
  assignFleetTrip,
  cancelFleetTrip,
  driverTripView,
  fleetBoard,
  hashTripToken,
  markTripOpened,
  nextDriverStep,
  readTripToken,
  resolveFleetTrip,
  setFleetDispatch,
} from "../services/fleetTrips.js";
import { getLiveTrackingRuntime } from "../services/liveTrackingRuntime.js";
import { socketService } from "../services/socket.js";
import { handleTechnicianStatusUpdate } from "./service_requests.js";

const SITE_URL = () => String(process.env.FRONTEND_PUBLIC_URL || process.env.FRONTEND_URL || "https://www.resqnow.org")
  .trim()
  .replace(/\/+$/, "");

export function driverLink(token) {
  return `${SITE_URL()}/d/${token}`;
}

function sendError(res, error, fallback) {
  if (error instanceof FleetTripError) return res.status(error.statusCode).json({ code: error.code, error: error.message });
  console.error(`[Fleet] ${fallback}:`, error?.message || error);
  return res.status(500).json({ error: fallback });
}

// The customer's page reloads the job when its driver changes; no push, only the page that is open.
function tellCustomerPage(requestId) {
  socketService.io?.to(`request_${String(requestId)}`).emit("job:driver_changed", { requestId: String(requestId) });
}

/** The owner's side, behind technician login. Mounted at /api/technicians/fleet. */
export function createFleetOwnerRouter({ getPool: pool = getPool, getRuntime = getLiveTrackingRuntime } = {}) {
  const router = Router();
  router.use(verifyTechnician);
  router.use(async (_req, _res, next) => {
    try { await ensureFleetTripsSchema({ getPool: pool }); next(); } catch (error) { next(error); }
  });

  router.get("/board", async (req, res) => {
    try {
      let store = null;
      try { store = getRuntime()?.store ?? null; } catch { store = null; }
      return res.json(await fleetBoard(await pool(), { technicianId: req.technicianId, store }));
    } catch (error) {
      return sendError(res, error, "Could not load your fleet.");
    }
  });

  router.put("/mode", async (req, res) => {
    try {
      return res.json(await setFleetDispatch(await pool(), { technicianId: req.technicianId, enabled: req.body?.enabled === true }));
    } catch (error) {
      return sendError(res, error, "Could not change fleet mode.");
    }
  });

  router.post("/jobs/:requestId/trip", async (req, res) => {
    try {
      const result = await assignFleetTrip(await pool(), {
        technicianId: req.technicianId,
        requestId: req.params.requestId,
        memberId: req.body?.driverId,
        vehicleId: req.body?.vehicleId,
      });
      tellCustomerPage(result.job.id);
      // The link is shown once, here. Sending it again makes a new one.
      return res.status(201).json({
        link: driverLink(result.token),
        trip: result.trip,
        driver: result.driver,
        vehicle: result.vehicle,
      });
    } catch (error) {
      return sendError(res, error, "Could not send the job to the driver.");
    }
  });

  router.delete("/jobs/:requestId/trip", async (req, res) => {
    try {
      const result = await cancelFleetTrip(await pool(), { technicianId: req.technicianId, requestId: req.params.requestId });
      tellCustomerPage(req.params.requestId);
      return res.json({ cancelled: result.cancelled });
    } catch (error) {
      return sendError(res, error, "Could not take the job back.");
    }
  });

  return router;
}

// Runs the technician app's own status change as the owner, so every rule and message stays the same.
function runOwnerStatusUpdate({ ownerId, requestId, status, update = handleTechnicianStatusUpdate }) {
  return new Promise((resolve, reject) => {
    const req = { technicianId: ownerId, params: { id: String(requestId) }, body: { status }, headers: {}, get: () => undefined };
    const res = {
      statusCode: 200,
      status(code) { this.statusCode = code; return this; },
      json(body) { resolve({ statusCode: this.statusCode, body }); return this; },
    };
    Promise.resolve(update(req, res)).catch(reject);
  });
}

function trackingStatus(code) {
  if (code === "NO_ACTIVE_JOB") return 409;
  if (code === "STORE_UNAVAILABLE") return 503;
  return 400;
}

/** The driver's side: only the link's token, no login. Mounted at /api/public/fleet-trips. */
export function createFleetDriverRouter({
  getPool: pool = getPool,
  getRuntime = getLiveTrackingRuntime,
  publishAcceptedTracking = (result) => socketService.publishAcceptedTracking(result),
  updateStatus = handleTechnicianStatusUpdate,
  limits = true,
} = {}) {
  const router = Router();
  // Limited per link, not per address: many drivers share one mobile network address.
  const perLink = (what, max) => (limits ? limiter({
    name: `fleet-trip-${what}`,
    windowMs: 60 * 1000,
    max,
    keyGenerator: (req) => {
      const token = readTripToken(req);
      return token ? `trip:${hashTripToken(token)}` : `ip:${req.ip}`;
    },
    message: { error: "Too many requests. Please wait a moment." },
  }) : (_req, _res, next) => next());

  router.use(async (_req, _res, next) => {
    try { await ensureFleetTripsSchema({ getPool: pool }); next(); } catch (error) { next(error); }
  });

  // 401 for a link that never existed, 409 once it is over: the app's tracking stops on both.
  async function withTrip(req, res) {
    const token = readTripToken(req);
    if (!token) {
      res.status(401).json({ code: "link_invalid", error: "This link is not valid." });
      return null;
    }
    const found = await resolveFleetTrip(await pool(), token);
    if (!found) {
      res.status(401).json({ code: "link_invalid", error: "This link is not valid." });
      return null;
    }
    if (found.ended) {
      res.status(409).json({ code: "trip_over", reason: found.reason, error: "This job is over. Thank you." });
      return null;
    }
    return found.trip;
  }

  router.get("/current", perLink("current", 60), async (req, res) => {
    try {
      const trip = await withTrip(req, res);
      if (!trip) return undefined;
      const connection = await pool();
      await markTripOpened(connection, trip.id);
      const view = await driverTripView(connection, trip);
      if (!view) return res.status(409).json({ code: "trip_over", error: "This job is over. Thank you." });
      return res.json(view);
    } catch (error) {
      console.error("[Fleet driver] job card failed:", error?.message || error);
      return res.status(500).json({ error: "Could not load the job." });
    }
  });

  const receiveLocation = async (req, res) => {
    try {
      const trip = await withTrip(req, res);
      if (!trip) return undefined;
      const body = req.body || {};
      const result = await getRuntime().ingestion.ingestFleetTrip({
        trip,
        payload: {
          version: 1,
          lat: body.lat ?? body.latitude,
          lng: body.lng ?? body.longitude,
          speed: body.speed ?? null,
          heading: body.heading ?? null,
          accuracy: body.accuracy ?? null,
          recordedAt: body.recordedAt || new Date().toISOString(),
          sequenceId: body.sequenceId,
        },
        source: req.get?.("x-client-platform") === "android-background" ? "fleet_driver_app" : "fleet_driver_web",
      });
      if (!result.ok) return res.status(trackingStatus(result.code)).json({ code: result.code, error: "Location not used." });
      await publishAcceptedTracking(result);
      return res.json({ success: true });
    } catch (error) {
      console.error("[Fleet driver] location failed:", error?.message || error);
      return res.status(503).json({ code: "STORE_UNAVAILABLE", error: "Live tracking is busy. Trying again." });
    }
  };
  // The app's background service sends PATCH, the same as a technician's phone; the web page sends POST.
  router.patch("/location", perLink("location", 240), receiveLocation);
  router.post("/location", perLink("location", 240), receiveLocation);

  router.post("/step", perLink("step", 30), async (req, res) => {
    try {
      const trip = await withTrip(req, res);
      if (!trip) return undefined;
      const connection = await pool();
      const [rows] = await connection.query(
        "SELECT status, service_type, payment_status FROM service_requests WHERE id = ? LIMIT 1",
        [trip.request_id]
      );
      const job = rows[0];
      const next = job ? nextDriverStep(job.status, job.service_type, job.payment_status) : null;
      const wanted = String(req.body?.status || "").trim().toLowerCase();
      if (!next || wanted !== next.status) {
        return res.status(409).json({ code: "step_changed", error: "This job has moved on. Showing the latest step." });
      }
      const result = await runOwnerStatusUpdate({ ownerId: String(trip.technician_id), requestId: trip.request_id, status: next.status, update: updateStatus });
      if (result.statusCode >= 400) return res.status(result.statusCode).json(result.body);
      const view = await driverTripView(connection, trip);
      return res.json(view || { job: { status: next.status } });
    } catch (error) {
      console.error("[Fleet driver] step failed:", error?.message || error);
      return res.status(500).json({ error: "Could not save this step. Try again." });
    }
  });

  return router;
}

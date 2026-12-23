import { recordId, isRecordId, shortId } from "../models/identifiers.js";
import { findCompletedServiceSettlement, settlementConflict } from "../services/servicePaymentSettlement.js";

import express from "express";
import { getPool } from "../db.js";
import crypto from 'crypto';
import { verifyUser, verifyTechnician } from "../middleware/auth.js";
import { socketService } from "../services/socket.js";
import { getLiveTrackingRuntime } from "../services/liveTrackingRuntime.js";
import * as mail from "../services/mailer.js";
import Razorpay from "razorpay";
import { invoicePdf } from "../services/invoicePdf.js";
import { bookingAnswer, bookingPage } from "../services/bookingList.js";
import {
    canonicalizeServiceDomain,
    canonicalizeVehicleFamily,
    parseVehicleTypes,
    serviceDomainsFromCosts
} from "../services/serviceNormalization.js";
import { estimateRequestAmount, estimateRequestAmountAsync, estimateTechnicianPayoutAsync } from "../services/pricingEstimator.js";
import { getPlatformPricingConfig } from "../services/platformPricing.js";
import { CONTACT_PHONE_ERROR, bookingContactPhone, bookingTextProblem } from "../services/bookingInput.js";
import { customerBookingFields } from "../services/customerBookingFields.js";
import { LiveBookingExists, refuseSecondLiveBooking } from "../services/liveBooking.js";
import { buildMarketplacePricingSnapshot } from "../services/marketplacePaymentService.js";
import { buildServiceRequestPaymentDetails } from "../services/serviceRequestPaymentService.js";
import { buildTowingQuote, normalizeTowingQuoteError } from "../services/towingQuoteService.js";
import { isTowingServiceType } from "../services/towingServiceType.js";
import { buildTowingRouteResponseFields } from "../services/towingRouteResponse.js";
import { acceptedPricingSnapshot, hasAcceptedRequestPricing, customerPricingView, readDispatchPricingSnapshot, buildDispatchPricingSnapshot } from "../services/dispatchPricingService.js";
import { createPricedDispatchOffer, dispatchOfferPricingFields, closePendingOffers, tellOffersClosed } from "../services/dispatchOfferService.js";
import { estimateTechnicianEarningForRequest } from "../services/technicianEarningsService.js";
import { answerValue, describeRequestDetails, sanitizeRequestDetails } from "../services/requestDetails.js";
import { defaultTowTruckType, normalizeTowTruckType, normalizeVehicleSubtype } from "../services/vehicleClasses.js";
import { buildTechnicianJobDetails } from "../services/technicianJobDetails.js";
import { canonicalUploadPath } from "../services/uploadLinks.js";
import { technicianRangeKm } from "../services/technicianRange.js";
import {
    canCustomerCancelRequest,
    getTowingRealtimeEvent,
    mapRequestedTechnicianStatus,
    normalizeRequestStatus,
    normalizeStatusForWorkflow,
    validateTechnicianStatusTransition,
} from "../services/requestStatusWorkflow.js";
import {
    PAYMENT_LEDGER_STATUS,
    PAYMENT_TO_TECHNICIAN_STATUS,
} from "../models/marketplaceConstants.js";
import { askNextTechnicianNow, deliverBookingDispatch, enqueueDispatchJob, retryExhaustedDispatch } from "../services/dispatchQueueService.js";
import {
    isActiveJobStatus,
    isTerminalJobStatus,
    markTechnicianReserved,
    createRequestWithReservation,
    releaseTechnicianAvailability,
    JobOwnershipError
} from "../services/technicianStateService.js";
import { sendEventEmail } from "../utils/eventEmail.js";
import { recordRequestEvent, recordStatusChange } from "../services/requestEvents.js";
import { getVehicleServicePolicy, chargingCompatibility } from '../services/vehicleServiceCompatibility.js';
import { DROP_LOCATION_ERROR, PICKUP_LOCATION_ERROR, parseServicePoint } from '../utils/coordinates.js';

// A technician who cancels within this many seconds of accepting gives the job back to dispatch (#43).
const TECHNICIAN_CANCEL_REDISPATCH_SECONDS = Math.max(0, Number(process.env.TECHNICIAN_CANCEL_REDISPATCH_SECONDS || 60));

const RAZORPAY_KEY_ID = String(process.env.RAZORPAY_KEY_ID || "").trim();
const RAZORPAY_KEY_SECRET = String(process.env.RAZORPAY_KEY_SECRET || "").trim();
const hasRazorpayConfig = Boolean(
    RAZORPAY_KEY_ID &&
    RAZORPAY_KEY_SECRET &&
    !RAZORPAY_KEY_ID.includes("placeholder") &&
    !RAZORPAY_KEY_SECRET.includes("placeholder")
);

const safeParse = (value) => {
    try { return typeof value === "string" ? JSON.parse(value) : value; } catch { return []; }
};

const normalizeUploadResourcePath = (rawValue) => {
    const raw = String(rawValue || "").trim();
    if (!raw) return "";

    // Plain path for any stored or signed upload link (apps send back signed links).
    const uploadPath = canonicalUploadPath(raw);
    if (uploadPath) return uploadPath;

    if (/^https?:\/\//i.test(raw)) {
        try {
            const parsed = new URL(raw);
            const pathname = String(parsed.pathname || "").trim();
            if (pathname.startsWith("/api/upload/files/")) {
                return pathname;
            }
            return raw;
        } catch {
            return raw;
        }
    }

    if (/^api\/upload\/files\//i.test(raw)) {
        return `/${raw.replace(/^\/+/, "")}`;
    }

    return raw;
};

const parseTechnicianDocuments = (rawValue) => {
    if (!rawValue) return {};
    if (typeof rawValue === "string") {
        try {
            const parsed = JSON.parse(rawValue);
            return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
        } catch {
            return {};
        }
    }
    return rawValue && typeof rawValue === "object" && !Array.isArray(rawValue) ? rawValue : {};
};

const resolveTechnicianAvatar = (rawDocuments) => {
    const documents = parseTechnicianDocuments(rawDocuments);
    return normalizeUploadResourcePath(documents.profile_photo || "");
};

const toPositiveMoney = (value) => {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
};

const toOptionalString = (value) => {
    const trimmed = String(value || "").trim();
    return trimmed || null;
};

const safeParseObject = (value) => {
    if (!value) return null;
    try {
        const parsed = typeof value === "string" ? JSON.parse(value) : value;
        return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
    } catch {
        return null;
    }
};

const hasTowingRouteData = (row) =>
    isTowingServiceType(row?.service_type);

export async function resolveRequestBaseAmount(requestRow) {
    if (!hasAcceptedRequestPricing(requestRow)) return null;
    const snapshot = acceptedPricingSnapshot(requestRow);
    if (snapshot) return snapshot.customer_base_amount;
    // Historical accepted jobs retain their recorded fare; never consult current rates.
    return toPositiveMoney(requestRow?.amount) ?? toPositiveMoney(requestRow?.service_charge) ?? toPositiveMoney(requestRow?.price);
}

function getDistanceFromLatLonInKm(lat1, lon1, lat2, lon2) {
    const R = 6371;
    const dLat = (lat2 - lat1) * (Math.PI / 180);
    const dLon = (lon2 - lon1) * (Math.PI / 180);
    const a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
        Math.cos(lat1 * (Math.PI / 180)) * Math.cos(lat2 * (Math.PI / 180)) *
        Math.sin(dLon / 2) * Math.sin(dLon / 2);
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    return R * c;
}

const razorpay = hasRazorpayConfig
    ? new Razorpay({
        key_id: RAZORPAY_KEY_ID,
        key_secret: RAZORPAY_KEY_SECRET,
    })
    : null;

const router = express.Router();

// A new technician has a starting value of 5.0 stored that nobody gave, so without reviews the rating is 0 ("New").
const TECHNICIAN_REVIEW_COUNT = "(SELECT COUNT(*) FROM reviews rated WHERE rated.technician_id = sr.technician_id) as technician_reviews_count";
const shownRating = (row) => (Number(row.technician_reviews_count) > 0 && Number.isFinite(Number(row.technician_rating)) ? Number(row.technician_rating) : 0);

const ensureRazorpayConfigured = (res) => {
    if (hasRazorpayConfig) return true;
    res.status(503).json({
        error: "Payment gateway is not configured. Please contact support."
    });
    return false;
};

function sendDeprecatedServiceRequestPaymentRoute(res, replacementPath, details) {
    res.setHeader("Deprecation", "true");
    res.setHeader("Sunset", "Wed, 31 Dec 2026 23:59:59 GMT");
    return res.status(410).json({
        error: "This legacy service-request payment endpoint has been deprecated. Use the canonical /api/payments/* endpoints instead.",
        deprecated: true,
        replacement: replacementPath,
        details,
    });
}

function normalizeStatus(status) {
    return normalizeRequestStatus(status);
}

/**
 * GET /api/service-requests
 * Fetch all service requests for the logged-in user.
 */
router.get("/", verifyUser, async (req, res) => {
    try {
        const userId = req.user.userId;
        const pool = await getPool();
        const page = await bookingPage(pool, { column: "user_id", owner: userId, query: req.query });
        if (!page.ids.length) return res.json(bookingAnswer(page, []));

        const [rows] = await pool.query(`
      SELECT
        sr.*,
        t.name as technician_name,
        t.phone as technician_phone,
        t.rating as technician_rating,
        t.jobs_completed as technician_jobs_completed,
        t.latitude as technician_lat,
        t.longitude as technician_lng,
        t.documents as technician_documents,
        ${TECHNICIAN_REVIEW_COUNT},
        EXISTS(
          SELECT 1 FROM reviews r
          WHERE r.service_request_id = sr.id AND r.user_id = ?
        ) as has_review
      FROM service_requests sr
      LEFT JOIN technicians t ON sr.technician_id = t.id
      WHERE sr.user_id = ? AND sr.id IN (${page.ids.map(() => "?").join(", ")})
      ORDER BY sr.created_at DESC, sr.id DESC
    `, [userId, userId, ...page.ids]);

        const requests = rows.map(row => customerPricingView({
            _id: String(row.id),
            id: row.id,
            accepted_time: row.accepted_time,
            amount: row.amount, service_charge: row.service_charge,
            pricing_snapshot: row.pricing_snapshot,
            final_price: row.final_price, technician_estimated_earning: row.technician_estimated_earning,
            service_type: row.service_type,
            vehicle_type: row.vehicle_type,
            vehicle_model: row.vehicle_model,
            address: row.address,
            status: row.status,
            serviceStatus: row.status,
            payment_status: row.payment_status,
            paymentStatus: ["completed", "paid"].includes(String(row.payment_status || "").toLowerCase()) ? "paid" : (row.payment_status || null),
            created_at: row.created_at,
            updated_at: row.updated_at,
            technician_id: row.technician_id,
            contact_phone: row.contact_phone,
            description: row.description,
            location_lat: row.location_lat,
            location_lng: row.location_lng,
            ...buildTowingRouteResponseFields(row),
            technician: row.technician_id ? {
                id: row.technician_id,
                name: row.technician_name,
                phone: row.technician_phone,
                rating: shownRating(row),
                avatar_url: resolveTechnicianAvatar(row.technician_documents) || null,
                completedJobs: Number.isFinite(Number(row.technician_jobs_completed)) ? Number(row.technician_jobs_completed) : 0,
                location: {
                    lat: Number.isFinite(Number(row.technician_lat)) ? Number(row.technician_lat) : null,
                    lng: Number.isFinite(Number(row.technician_lng)) ? Number(row.technician_lng) : null
                }
            } : null,
            has_review: !!row.has_review
        }));

        res.json(bookingAnswer(page, requests));
    } catch (err) {
        console.error("[Service Requests] Error fetching requests:", err);
        res.status(500).json({ error: "Failed to fetch service requests." });
    }
});

/**
 * POST /api/service-requests
 * Create a new service request.
 */
// POST /api/service-requests
router.post("/", verifyUser, async (req, res) => {
    try {
        const userId = req.user.userId;
        const { idempotencyKey = null, ...bookingPayload } = req.body;
        if (idempotencyKey !== null && (typeof idempotencyKey !== "string" || !/^[A-Za-z0-9_-]{1,96}$/.test(idempotencyKey))) {
            return res.status(400).json({ error: "Invalid booking idempotency key." });
        }
        const payloadHash = idempotencyKey ? crypto.createHash("sha256").update(JSON.stringify(bookingPayload, (_key, value) =>
            value && typeof value === "object" && !Array.isArray(value)
                ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value)).digest("hex") : null;
        const respondToReplay = async (pool) => {
            if (!idempotencyKey) return false;
            const [[existing]] = await pool.query(
                "SELECT id, status, booking_payload_hash, booking_dispatch_pending FROM service_requests WHERE user_id = ? AND idempotency_key = ?",
                [userId, idempotencyKey]
            );
            if (!existing) return false;
            if (existing.booking_payload_hash !== payloadHash) {
                res.status(409).json({ code: "idempotency_conflict", error: "This booking key was already used for different request details." });
            } else {
                if (Number(existing.booking_dispatch_pending)) await deliverBookingDispatch(pool, existing.id);
                res.json({ id: existing.id, status: existing.status, idempotencyReused: true });
            }
            return true;
        };
        if (idempotencyKey && await respondToReplay(await getPool())) return;
        const {
            service_type,
            vehicle_type,
            vehicle_model,
            address,
            contact_phone,
            description,
            location_lat,
            location_lng,
            dropLocation,
            dropAddress,
            drop_address,
            dropLat,
            dropLatitude,
            drop_latitude,
            dropLng,
            dropLongitude,
            drop_longitude,
            technician_id,
            vehicle_brand,
            vehicle_subtype,
            tow_truck_type,
            details
        } = req.body;

        console.log(`[Create Request] User: ${userId}, Service: ${service_type}, Lat: ${location_lat}, Lng: ${location_lng}`);

        if (!service_type || !address) {
            return res.status(400).json({ error: "Service type and address are required." });
        }
        const textProblem = bookingTextProblem(req.body);
        if (textProblem) return res.status(400).json(textProblem);
        // Checklist #17: a booking needs a real pickup point inside the service area. A missing
        // one used to become 0,0 and search for technicians in the ocean.
        const pickupPoint = parseServicePoint(location_lat, location_lng);
        if (!pickupPoint) {
            return res.status(400).json({ code: "invalid_pickup_location", error: PICKUP_LOCATION_ERROR });
        }

        const rawService = String(service_type || "").trim();
        const rawVehicle = String(vehicle_type || "").trim();
        const requestDetails = sanitizeRequestDetails(details ?? req.body.request_details);
        const vehicleBrand = String(vehicle_brand || "").trim().slice(0, 100) || null;
        const policyRequest = { service_type: rawService, vehicle_type: rawVehicle || rawService.split('-')[0],
            vehicle_subtype, vehicle_brand: vehicleBrand, request_details_json: requestDetails };
        const vehiclePolicy = getVehicleServicePolicy(policyRequest);
        const inferredVehicle = vehiclePolicy.family;
        const inferredDomain = canonicalizeServiceDomain(rawService.replace(/^(car|bike|ev|commercial)-/i, ""));
        if (!inferredVehicle || !inferredDomain) {
            return res.status(400).json({ error: "Invalid service_type or vehicle_type for dispatch." });
        }
        if (vehiclePolicy.invalidCode) return res.status(400).json({ code: vehiclePolicy.invalidCode,
            error: vehiclePolicy.invalidCode === 'ev_fuel_not_supported' ? 'Electric vehicles need charging or towing instead of fuel delivery.' : 'EV charging is available only for electric vehicles.' });
        const charging = chargingCompatibility(policyRequest);
        if (!charging.eligible) return res.status(400).json({ code: charging.code,
            error: 'Choose the charging connector and vehicle brand, or request towing to a charging station.' });
        const canonicalServiceType = `${inferredVehicle}-${inferredDomain}`;
        const vehicleSubtype = vehiclePolicy.subtype || normalizeVehicleSubtype(inferredVehicle, vehicle_subtype);
        const towTruckType = inferredDomain === "towing"
            ? normalizeTowTruckType(tow_truck_type) ||
                defaultTowTruckType({ family: inferredVehicle, subtype: vehicleSubtype, canRoll: answerValue(requestDetails, "roll") })
            : null;
        const storedDescription = String(description || "").trim() || describeRequestDetails(requestDetails) || null;

        const pool = await getPool();

        const contactPhone = await bookingContactPhone(contact_phone, async () =>
            (await pool.query("SELECT phone, phone_e164 FROM users WHERE id = ? LIMIT 1", [userId]))[0]?.[0]);
        if (!contactPhone) return res.status(400).json({ code: "invalid_contact_phone", field: "contact_phone", error: CONTACT_PHONE_ERROR });

        // Validate selection + resolve server-side amount. A second live booking for the same
        // service is refused inside the transaction that saves this one (services/liveBooking.js).
        const incomingAmount = Number(req.body.amount ?? req.body.price);
        const hasDirectTechnician = technician_id !== undefined && technician_id !== null && String(technician_id).trim() !== "";
        let directTechnicianId = hasDirectTechnician ? recordId(technician_id) : null;
        let selectedTechnician = null;
        let directDistanceKm = null;
        let towingQuote = null;

        if (hasDirectTechnician) {
            if (!isRecordId(directTechnicianId)) {
                return res.status(400).json({ error: "Invalid technician_id." });
            }

            const [techRows] = await pool.query(
                "SELECT id, name, email, status, is_active, is_available, current_job_id, latitude, longitude, service_area_range, service_type, specialties, pricing, service_costs, vehicle_types FROM technicians WHERE id = ? LIMIT 1",
                [directTechnicianId]
            );
            const tech = techRows?.[0];
            if (!tech) {
                return res.status(404).json({ error: "Selected technician not found." });
            }
            selectedTechnician = tech;
            if (String(tech.status || "").toLowerCase() !== "approved") {
                return res.status(400).json({ error: "Selected technician is not approved." });
            }
            if (!tech.is_active || !tech.is_available) {
                if (await respondToReplay(pool)) return;
                return res.status(400).json({ error: "Selected technician is not currently available." });
            }
            if (tech.current_job_id != null) {
                if (await respondToReplay(pool)) return;
                return res.status(400).json({ error: "Selected technician is currently on another active job." });
            }
            const serviceDomains = [
                canonicalizeServiceDomain(tech.service_type),
                ...(Array.isArray(safeParse(tech.specialties)) ? safeParse(tech.specialties).map((s) => canonicalizeServiceDomain(s)) : []),
                ...serviceDomainsFromCosts(tech.service_costs)
            ].filter(Boolean);
            if (!serviceDomains.includes(inferredDomain)) {
                return res.status(400).json({ error: "Selected technician does not support this service domain." });
            }
            const techVehicles = parseVehicleTypes(tech.vehicle_types);
            if (!techVehicles.includes(inferredVehicle)) {
                return res.status(400).json({ error: "Selected technician does not support this vehicle type." });
            }
            const tLat = Number(tech.latitude);
            const tLng = Number(tech.longitude);
            const uLat = pickupPoint.lat;
            const uLng = pickupPoint.lng;
            if (Number.isFinite(tLat) && Number.isFinite(tLng) && Number.isFinite(uLat) && Number.isFinite(uLng)) {
                const dist = getDistanceFromLatLonInKm(uLat, uLng, tLat, tLng);
                directDistanceKm = dist;
                if (dist > technicianRangeKm(tech)) {
                    return res.status(400).json({ error: "Selected technician is out of service range for this location." });
                }
            }
        }

        let initialAmount = null;
        if (inferredDomain === "towing") {
            const incomingDropAddress = dropAddress || dropLocation || drop_address;
            const incomingDropLat = dropLat ?? dropLatitude ?? drop_latitude;
            const incomingDropLng = dropLng ?? dropLongitude ?? drop_longitude;
            if (!parseServicePoint(incomingDropLat, incomingDropLng)) {
                return res.status(400).json({ code: "invalid_drop_location", error: DROP_LOCATION_ERROR });
            }
            try {
                towingQuote = await buildTowingQuote({
                    pool,
                    serviceType: canonicalServiceType,
                    vehicleType: inferredVehicle,
                    vehicleModel: vehicle_model,
                    vehicleBrand,
                    vehicleSubtype,
                    towTruckType,
                    pickupAddress: address,
                    pickupLat: pickupPoint.lat,
                    pickupLng: pickupPoint.lng,
                    dropAddress: incomingDropAddress,
                    dropLat: incomingDropLat,
                    dropLng: incomingDropLng,
                    clientDistanceKm: req.body.distanceKm ?? req.body.distance_km ?? req.body.route_distance_km,
                    technicianId: directTechnicianId,
                    paymentMode: req.body.paymentMode || req.body.payment_mode || "upi",
                    emergency: req.body.emergency || req.body.isEmergency,
                    timeOfDay: req.body.timeOfDay ?? req.body.time_of_day ?? req.body.scheduledTime ?? req.body.scheduled_time,
                });
                initialAmount = towingQuote.base_amount;
            } catch (quoteErr) {
                const normalized = normalizeTowingQuoteError(quoteErr);
                return res.status(normalized.statusCode).json(normalized.payload);
            }
        }

        if (initialAmount == null && hasDirectTechnician && selectedTechnician) {
            initialAmount = await estimateRequestAmountAsync(
                { service_type: canonicalServiceType, vehicle_type: inferredVehicle },
                selectedTechnician
            );
        }

        if (initialAmount == null) {
            initialAmount = Number.isFinite(incomingAmount) && incomingAmount > 0
                ? incomingAmount
                : await estimateRequestAmountAsync({ service_type: canonicalServiceType, vehicle_type: inferredVehicle });
        }

        const initialStatus = hasDirectTechnician ? "assigned" : "pending";
        const pickupAddressForDb = towingQuote?.pickup?.address || address;
        const routeDistanceKm = towingQuote?.distance_km ?? null;
        const estimatedDuration = towingQuote?.estimated_duration ?? null;
        const pickupPlaceId = toOptionalString(
            req.body.pickupPlaceId ??
            req.body.locationPlaceId ??
            req.body.pickup_place_id ??
            req.body.location_place_id
        );
        const dropPlaceId = toOptionalString(req.body.dropPlaceId ?? req.body.drop_place_id);
        const routeMetadata = towingQuote ? { ...(towingQuote.route_metadata || {}) } : null;
        if (routeMetadata && (pickupPlaceId || dropPlaceId)) {
            routeMetadata.googlePlaceIds = {
                pickup: pickupPlaceId,
                drop: dropPlaceId,
            };
            routeMetadata.pickupPlaceId = pickupPlaceId;
            routeMetadata.dropPlaceId = dropPlaceId;
        }
        const routeMetadataJson = routeMetadata ? JSON.stringify(routeMetadata) : null;
        const pricingBreakdownJson = towingQuote ? JSON.stringify(towingQuote.pricing_breakdown || {}) : null;
        const estimatedPrice = towingQuote?.final_estimated_price ?? null;
        const finalPrice = towingQuote?.final_estimated_price ?? null;
        let technicianEstimatedEarning = null;
        if (inferredDomain === "towing" && directTechnicianId && selectedTechnician) {
            const earningEstimate = await estimateTechnicianEarningForRequest({
                request: {
                    service_type: canonicalServiceType,
                    vehicle_type: inferredVehicle,
                    route_distance_km: routeDistanceKm,
                    amount: initialAmount,
                    vehicle_subtype: vehicleSubtype,
                    tow_truck_type: towTruckType,
                    request_details_json: requestDetails,
                    technician_id: directTechnicianId,
                    scheduled_time: req.body.scheduled_time ?? req.body.scheduledTime ?? new Date(),
                },
                technician: selectedTechnician,
                technicianId: directTechnicianId,
                connection: pool,
            });
            technicianEstimatedEarning = toPositiveMoney(earningEstimate?.amount);
        }

        let result;
        try {
            result = await createRequestWithReservation(pool,
            `INSERT INTO service_requests
      (user_id, idempotency_key, booking_payload_hash, booking_dispatch_pending, service_type, vehicle_type, vehicle_model, address, contact_name, contact_email, contact_phone, description, location_lat, location_lng, customer_location_lat, customer_location_lng, drop_address, drop_latitude, drop_longitude, route_distance_km, estimated_duration, route_metadata_json, pricing_breakdown_json, estimated_price, final_price, technician_estimated_earning, technician_id, status, amount, vehicle_brand, vehicle_subtype, tow_truck_type, request_details_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                userId,
                idempotencyKey,
                payloadHash,
                Boolean(idempotencyKey && !directTechnicianId),
                canonicalServiceType,
                inferredVehicle || null,
                vehicle_model || null,
                pickupAddressForDb,
                req.body.contact_name || null,
                req.body.contact_email || null,
                contactPhone,
                storedDescription,
                pickupPoint.lat,
                pickupPoint.lng,
                pickupPoint.lat,
                pickupPoint.lng,
                towingQuote?.drop?.address || null,
                towingQuote?.drop?.lat ?? null,
                towingQuote?.drop?.lng ?? null,
                routeDistanceKm,
                estimatedDuration,
                routeMetadataJson,
                pricingBreakdownJson,
                estimatedPrice,
                finalPrice,
                technicianEstimatedEarning,
                directTechnicianId,
                initialStatus,
                initialAmount,
                vehicleBrand,
                vehicleSubtype,
                towTruckType,
                requestDetails ? JSON.stringify(requestDetails) : null
            ],
            directTechnicianId,
            { beforeInsert: (conn) => refuseSecondLiveBooking(conn, userId, canonicalServiceType),
              afterReserve: async (conn, inserted) => {
                if (!directTechnicianId) return;
                inserted.dispatchOffer = await createPricedDispatchOffer(conn, { id: inserted.insertId }, selectedTechnician,
                    { connection: conn, expiresAt: null });
            } }
            );
        } catch (error) {
            // The unique key serializes competing INSERTs across server instances. The winning
            // transaction owns technician reservation, offer creation and the dispatch below.
            if ((error.code === "ER_DUP_ENTRY" || error instanceof JobOwnershipError || error instanceof LiveBookingExists) && await respondToReplay(pool)) return;
            if (error instanceof LiveBookingExists) return res.status(409).json({ code: "live_request_exists", error: error.message, id: error.id });
            if (error instanceof JobOwnershipError || error.code === "pricing_unavailable") return res.status(409).json({ code: error.code, error: error.message });
            throw error;
        }
        const newRequestId = result.insertId;
        void recordRequestEvent({ requestId: newRequestId, eventType: "created", status: initialStatus, actorType: "user", actorId: userId, metadata: { serviceType: canonicalServiceType, directTechnicianId: directTechnicianId || null } });
        const directOffer = result.dispatchOffer;
        console.log(`[Create Job] Created Request #${newRequestId}`);

        const [userRows] = await pool.query(
            "SELECT full_name, email FROM users WHERE id = ? LIMIT 1",
            [userId]
        );
        const requestUser = userRows?.[0] || {};
        const requestUserName = String(
            req.body.contact_name ||
            requestUser.full_name ||
            `User #${shortId(userId)}`
        ).trim();
        const adminNotificationEmail = String(process.env.ADMIN_EMAIL || "").trim().toLowerCase();
        const dispatchTowingFields = towingQuote
            ? {
                dropLocation: {
                    lat: towingQuote.drop.lat,
                    lng: towingQuote.drop.lng,
                    address: towingQuote.drop.address,
                },
                dropAddress: towingQuote.drop.address,
                routeDistanceKm: towingQuote.distance_km,
                estimatedDuration: towingQuote.estimated_duration,
                routeMetadata,
                pricingBreakdown: towingQuote.pricing_breakdown,
                finalEstimatedPrice: towingQuote.final_estimated_price,
                technicianEstimatedEarning,
                estimatedEarnings: technicianEstimatedEarning,
            }
            : {};
        const technicianOfferAmount = directOffer?.pricing_snapshot?.technician_earning ?? 0;

        if (adminNotificationEmail) {
            void sendEventEmail("ADMIN_NEW_USER_REQUEST", {
                email: adminNotificationEmail,
                requestId: shortId(newRequestId),
                serviceType: canonicalServiceType,
                name: requestUserName,
                userEmail: String(req.body.contact_email || requestUser.email || "").trim(),
            });
        }

        if (hasDirectTechnician && directTechnicianId) {
            console.log(`[Create Job] Reserved technician ${directTechnicianId} for direct request #${newRequestId}.`);
            if (adminNotificationEmail) {
                void sendEventEmail("ADMIN_TECHNICIAN_ASSIGNED", {
                    email: adminNotificationEmail,
                    requestId: shortId(newRequestId),
                    name: requestUserName,
                    technicianName: selectedTechnician?.name || `Technician #${shortId(directTechnicianId)}`,
                });
            }
        }

        // 3. Persist the dispatch handoff before confirming request creation.
        // This prevents a process restart/suspension from leaving a committed
        // service request without a queued job or direct fallback offer.
        await (async () => {
            const runDirectFallbackDispatch = async (fallbackReason) => {
                console.warn(
                    `[Dispatch Trace] requestId=${newRequestId} fallback=direct reason=${fallbackReason}`
                );
                const { jobDispatchService } = await import("../services/jobDispatchService.js");
                const fallbackJobRequest = {
                    id: newRequestId,
                    location_lat: pickupPoint.lat,
                    location_lng: pickupPoint.lng,
                    service_type: canonicalServiceType,
                    vehicle_type: inferredVehicle,
                    address: pickupAddressForDb,
                    amount: initialAmount,
                    technician_estimated_earning: technicianEstimatedEarning,
                    contact_name: req.body.contact_name || null,
                    drop_address: towingQuote?.drop?.address || null,
                    drop_latitude: towingQuote?.drop?.lat ?? null,
                    drop_longitude: towingQuote?.drop?.lng ?? null,
                    route_distance_km: routeDistanceKm,
                    estimated_duration: estimatedDuration,
                    pricing_breakdown_json: pricingBreakdownJson,
                    vehicle_model: vehicle_model || null,
                    vehicle_brand: vehicleBrand,
                    vehicle_subtype: vehicleSubtype,
                    tow_truck_type: towTruckType,
                    request_details_json: requestDetails,
                    description: storedDescription,
                    ...dispatchTowingFields
                };

                const candidates = await jobDispatchService.findTopTechnicians(fallbackJobRequest);
                console.log(
                    `[Dispatch Trace] requestId=${newRequestId} technicians_found=${candidates.length}`
                );

                if (candidates.length > 0) {
                    await jobDispatchService.dispatchJob(fallbackJobRequest, candidates);
                    console.log(
                        `[Dispatch Trace] requestId=${newRequestId} alerts_sent=${candidates.length} source=fallback`
                    );
                    return;
                }

                console.warn(`[Dispatch Trace] requestId=${newRequestId} no_matching_technicians`);
            };

            if (idempotencyKey && !directTechnicianId) {
                await deliverBookingDispatch(pool, newRequestId);
                return;
            }
            try {
                if (hasDirectTechnician && directTechnicianId) {
                    const directAssignedPayload = {
                        id: String(newRequestId),
                        jobId: String(newRequestId),
                        requestId: String(newRequestId),
                        isTowing: isTowingServiceType(canonicalServiceType),
                        customerName: req.body.contact_name || "Customer",
                        serviceType: canonicalServiceType,
                        locationDistance: Number.isFinite(directDistanceKm) ? `${directDistanceKm.toFixed(1)} km` : "Nearby",
                        vehicleType: inferredVehicle,
                        location: {
                            lat: pickupPoint.lat,
                            lng: pickupPoint.lng,
                            address: pickupAddressForDb
                        },
                        address: pickupAddressForDb,
                        ...dispatchTowingFields,
                        ...buildTechnicianJobDetails({
                            vehicle_brand: vehicleBrand,
                            vehicle_model,
                            vehicle_subtype: vehicleSubtype,
                            tow_truck_type: towTruckType,
                            request_details_json: requestDetails,
                        }),
                        description: storedDescription,
                        amount: technicianOfferAmount,
                        priceAmount: technicianOfferAmount,
                        technicianEstimatedEarning,
                        estimatedEarnings: technicianEstimatedEarning,
                        ...dispatchOfferPricingFields(directOffer),
                    };
                    if (socketService.io) {
                        socketService.io.to(`technician_${directTechnicianId}`).emit("JOB_ALERT", directAssignedPayload);
                    }
                    socketService.notifyTechnician(directTechnicianId, "job:assigned", directAssignedPayload);
                    socketService.notifyTechnician(directTechnicianId, "job:list_update", {
                        requestId: String(newRequestId),
                        action: "created"
                    });
                    return;
                }

                console.log(`[Dispatch Trace] requestId=${newRequestId} action=enqueue_attempt`);
                const queued = await enqueueDispatchJob({
                    jobId: newRequestId,
                    userId,
                    retryCount: 0,
                    attemptedTechnicianIds: [],
                    source: "service_request_create",
                });

                if (queued?.queued) {
                    console.log(
                        `[Dispatch Trace] requestId=${newRequestId} action=enqueued queueJobId=${queued.id || "n/a"}`
                    );
                    return;
                }

                await runDirectFallbackDispatch(queued?.reason || "queue_unavailable");
            } catch (dispatchErr) {
                console.error(`[Dispatch Error] requestId=${newRequestId}`, dispatchErr);
                try {
                    await runDirectFallbackDispatch("dispatch_exception");
                } catch (fallbackErr) {
                    console.error(
                        `[Dispatch Error] requestId=${newRequestId} fallback_failed`,
                        fallbackErr
                    );
                }
            }
        })();

        res.json(customerPricingView({
            id: newRequestId,
            user_id: userId,
            isTowing: isTowingServiceType(canonicalServiceType),
            service_type: canonicalServiceType,
            canonical_service_type: canonicalServiceType,
            status: initialStatus,
            technician_id: directTechnicianId,
            amount: initialAmount,
            technicianEstimatedEarning,
            estimatedEarnings: technicianEstimatedEarning,
            ...dispatchTowingFields,
            towingQuote,
            message: hasDirectTechnician
                ? "Request created and assigned. Technician has been notified."
                : "Request created. Dispatch queued for nearby technicians...",
            created_at: new Date()
        }));

    } catch (err) {
        console.error("[Service Requests] Error creating request:", err);
        res.status(500).json({ error: "Failed to create service request." });
    }
});


// ... (GET and other routes remain same)

/**
 * POST /api/service-requests/:id/accept
 * Technician Accepts a Broadcast Job
 */
router.post("/:id/accept", verifyTechnician, async (req, res) => {
    try {
        const technicianId = req.technicianId;
        const requestId = req.params.id;

        console.log(`[Accept Job] Tech ${technicianId} attempting to accept Request ${requestId}`);

        const { jobDispatchService } = await import("../services/jobDispatchService.js");
        const result = await jobDispatchService.acceptJob(technicianId, requestId, { offerId: req.body?.offerId ?? req.body?.offer_id ?? null });

        if (!result.success) {
            if (result.code === "not_found") {
                return res.status(404).json({ error: result.reason || "Job not found." });
            }
            if (result.code === "technician_not_found") {
                return res.status(404).json({ error: result.reason || "Technician not found." });
            }
            return res.status(409).json({ success: false, code: result.code, error: result.reason || "Job already taken." });
        }

        const responseJob =
            result?.job && typeof result.job === "object"
                ? result.job
                : {
                    id: String(requestId),
                    technician_id: technicianId,
                    status: "accepted",
                };

        if (!result?.idempotent) {
            const adminNotificationEmail = String(process.env.ADMIN_EMAIL || "").trim().toLowerCase();
            if (adminNotificationEmail) {
                let assignedUserName = String(result?.job?.contact_name || "").trim();
                if (!assignedUserName && result?.job?.user_id) {
                    const pool = await getPool();
                    const [userRows] = await pool.query(
                        "SELECT full_name FROM users WHERE id = ? LIMIT 1",
                        [result.job.user_id]
                    );
                    assignedUserName = String(userRows?.[0]?.full_name || "Customer").trim();
                }

                void sendEventEmail("ADMIN_TECHNICIAN_ASSIGNED", {
                    email: adminNotificationEmail,
                    requestId: shortId(responseJob.id || requestId),
                    name: assignedUserName || "Customer",
                    technicianName: result?.technician?.name || `Technician #${shortId(technicianId)}`,
                });
            }
        }

        res.json({
            success: true,
            idempotent: !!result.idempotent,
            request: responseJob,
            job: responseJob
        });

    } catch (err) {
        console.error("[Accept Job] Error:", err);
        res.status(500).json({ error: "Failed to accept job." });
    }
});

/**
 * GET /api/service-requests/:id/technician-offer
 * Resolve the latest offer snapshot for a technician deep link alert.
 */
router.get("/:id/technician-offer", verifyTechnician, async (req, res) => {
    try {
        const technicianId = req.technicianId;
        const requestId = req.params.id;
        const pool = await getPool();

        const [rows] = await pool.query(
            `SELECT
                sr.id,
                sr.service_type,
                sr.vehicle_type,
                sr.vehicle_model,
                sr.vehicle_brand,
                sr.vehicle_subtype,
                sr.tow_truck_type,
                sr.request_details_json,
                sr.description,
                sr.address,
                sr.drop_address,
                sr.drop_latitude,
                sr.drop_longitude,
                sr.route_distance_km,
                sr.estimated_duration,
                sr.route_metadata_json,
                sr.pricing_breakdown_json,
                sr.estimated_price,
                sr.final_price,
                sr.technician_estimated_earning,
                sr.contact_name,
                sr.location_lat,
                sr.location_lng,
                sr.status,
                sr.technician_id,
                COALESCE(sr.amount, sr.service_charge, 0) AS amount,
                sr.pricing_snapshot,
                d.id AS offer_id,
                d.pricing_snapshot AS offer_pricing_snapshot,
                d.status AS offer_status,
                d.expires_at AS offer_expires_at,
                d.expires_at IS NOT NULL AND d.expires_at <= NOW() AS offer_expired,
                TIMESTAMPDIFF(SECOND, NOW(), d.expires_at) AS offer_seconds_left,
                t.latitude AS technician_lat,
                t.longitude AS technician_lng,
                t.pricing AS technician_pricing,
                t.service_costs AS technician_service_costs
            FROM service_requests sr
            LEFT JOIN dispatch_offers d
                ON d.service_request_id = sr.id
                AND d.technician_id = ?
            LEFT JOIN technicians t
                ON t.id = ?
            WHERE sr.id = ?
            ORDER BY d.sent_at DESC, d.id DESC
            LIMIT 1`,
            [technicianId, technicianId, requestId]
        );

        if (rows.length === 0) {
            return res.status(404).json({ error: "Service request not found.", available: false });
        }

        const row = rows[0];
        let savedPricing = acceptedPricingSnapshot(row) || readDispatchPricingSnapshot(row.offer_pricing_snapshot, { requestId, technicianId });
        const normalizedStatus = normalizeStatus(row?.status) || String(row?.status || "").trim().toLowerCase();
        const offerStatus = String(row?.offer_status || "").trim().toLowerCase();
        const assignedTechnicianId = row?.technician_id == null ? null : String(row.technician_id);
        const isAssignedToCurrentTechnician = assignedTechnicianId === String(technicianId);
        const hasPendingOffer = offerStatus === "pending" && !Number(row.offer_expired);
        const terminalStatuses = new Set(["cancelled", "completed", "rejected", "paid", "closed"]);

        if (terminalStatuses.has(normalizedStatus)) {
            return res.status(409).json({
                available: false,
                reason: "closed",
                message: `Job is already ${normalizedStatus}.`,
            });
        }

        if (assignedTechnicianId && !isAssignedToCurrentTechnician) {
            return res.status(409).json({
                available: false,
                reason: "taken",
                message: "This job has already been taken by another technician.",
            });
        }

        if (!isAssignedToCurrentTechnician && !hasPendingOffer) {
            return res.status(409).json({
                available: false,
                reason: Number(row.offer_expired) || offerStatus === "expired" ? "expired" : "unavailable",
                message: Number(row.offer_expired) || offerStatus === "expired" ? "This job offer has expired." : "This job offer is no longer available.",
            });
        }

        // Installed clients can reopen an older direct assignment and receive a new,
        // explicitly identified priced offer, instead of accepting an unsaved amount.
        if (isAssignedToCurrentTechnician && normalizedStatus === "assigned" && (!savedPricing || !hasPendingOffer)) {
            try {
                const refreshed = await createPricedDispatchOffer(pool, { id: recordId(requestId) }, { id: recordId(technicianId) }, { expiresAt: null });
                savedPricing = refreshed.pricing_snapshot;
                row.offer_id = refreshed.id;
                row.offer_status = "pending";
                row.offer_seconds_left = null;
            } catch (error) {
                if (!["pricing_unavailable", "offer_unavailable"].includes(error.code)) throw error;
                return res.status(409).json({ available: false, reason: "offer_price_unavailable", message: "This job offer needs valid registered pricing." });
            }
        }
        if (!savedPricing) return res.status(409).json({ available: false, reason: "offer_price_unavailable", message: "This job offer needs a refreshed price." });
        const resolvedOfferAmount = savedPricing.technician_earning;

        const customerLat = Number(row.location_lat);
        const customerLng = Number(row.location_lng);
        const technicianLat = Number(row.technician_lat);
        const technicianLng = Number(row.technician_lng);
        const distanceKm =
            Number.isFinite(customerLat) &&
                Number.isFinite(customerLng) &&
                Number.isFinite(technicianLat) &&
                Number.isFinite(technicianLng)
                ? Number(getDistanceFromLatLonInKm(technicianLat, technicianLng, customerLat, customerLng).toFixed(1))
                : null;

        return res.json({
            available: true,
            request: {
                id: String(row.id),
                requestId: String(row.id),
                serviceType: row.service_type,
                service_type: row.service_type,
                vehicleType: row.vehicle_type,
                vehicle_type: row.vehicle_type,
                vehicleModel: row.vehicle_model,
                vehicle_model: row.vehicle_model,
                vehicleCategory: safeParseObject(row.pricing_breakdown_json)?.vehicle_category || row.vehicle_type || null,
                customerName: row.contact_name || "Customer",
                address: row.address || "",
                status: normalizedStatus,
                offer_status: row.offer_status || null,
                offerId: recordId(row.offer_id),
                offer_id: recordId(row.offer_id),
                expiresIn: row.offer_seconds_left == null ? null : Math.max(0, Number(row.offer_seconds_left)),
                location: {
                    lat: Number.isFinite(customerLat) ? customerLat : null,
                    lng: Number.isFinite(customerLng) ? customerLng : null,
                    address: row.address || "",
                },
                location_lat: Number.isFinite(customerLat) ? customerLat : null,
                location_lng: Number.isFinite(customerLng) ? customerLng : null,
                ...buildTowingRouteResponseFields(row),
                distance: distanceKm,
                locationDistance: distanceKm != null ? `${distanceKm.toFixed(1)} km` : "Nearby",
                amount: resolvedOfferAmount,
                priceAmount: resolvedOfferAmount,
                technicianEstimatedEarning: resolvedOfferAmount,
                technician_estimated_earning: resolvedOfferAmount,
                estimatedEarnings: resolvedOfferAmount,
                earningsSource: savedPricing.earnings_source,
                earningsBreakdown: savedPricing.pricing_breakdown,
                pricingBreakdown: savedPricing.pricing_breakdown,
                finalEstimatedPrice: savedPricing.customer_total_amount,
                description: row.description || null,
                ...buildTechnicianJobDetails(row),
            },
        });
    } catch (err) {
        console.error("[Technician Offer] Error fetching offer snapshot:", err);
        return res.status(500).json({ error: "Failed to resolve technician offer.", available: false });
    }
});


/**
 * PATCH /api/service-requests/:id/technician-status
 * Update request status (For Technician)
 */
export async function handleTechnicianStatusUpdate(req, res, { getPool: resolvePool = getPool } = {}) {
    let conn;
    let committed = false;
    const afterCommit = [];
    try {
        const technicianId = req.technicianId;
        const requestId = req.params.id;
        const { status } = req.body;

        const pool = await resolvePool();
        const normalized = normalizeStatus(status);
        if (!normalized) {
            return res.status(400).json({ error: "Invalid status value." });
        }

        // Route accepted updates through atomic accept logic so competing technicians
        // cannot both claim the same request.
        if (normalized === "accepted") {
            const { jobDispatchService } = await import("../services/jobDispatchService.js");
            const acceptResult = await jobDispatchService.acceptJob(technicianId, requestId, { offerId: req.body?.offerId ?? req.body?.offer_id ?? null });
            if (!acceptResult.success) {
                if (acceptResult.code === "not_found" || acceptResult.code === "technician_not_found") {
                    return res.status(404).json({ error: acceptResult.reason || "Request not found." });
                }
                return res.status(409).json({ success: false, code: acceptResult.code, error: acceptResult.reason || "Job already accepted by another technician." });
            }
            return res.json({
                success: true,
                status: "accepted",
                request: acceptResult.job,
                idempotent: !!acceptResult.idempotent,
            });
        }

        conn = await pool.getConnection();
        await conn.beginTransaction();

        // Check assignment
        console.log(`[Tech Status Update] RequestID: ${requestId}, TechID: ${technicianId}, Status: ${status}`);
        const [requests] = await conn.query("SELECT * FROM service_requests WHERE id = ? AND technician_id = ? FOR UPDATE", [requestId, technicianId]);
        if (requests.length === 0 && normalized === 'rejected') {
            // Reject on an offer: the request isn't theirs yet. Free the offer for the next technician now.
            const { jobDispatchService } = await import("../services/jobDispatchService.js");
            if (await jobDispatchService.declinePendingOffer(conn, requestId, technicianId)) {
                await conn.commit();
                committed = true;
                void recordRequestEvent({ requestId, eventType: 'declined', status: 'pending', actorType: 'technician', actorId: technicianId, metadata: { technicianId: String(technicianId), nextTechnicianId: null } });
                await askNextTechnicianNow(requestId, technicianId, { pool });
                return res.json({ success: true, status: 'rejected' });
            }
        }
        if (requests.length === 0) {
            console.error(`[Tech Status Update] Fail: Request ${requestId} not assigned to technician ${technicianId}`);
            return res.status(404).json({ error: "Request not found or not assigned to you." });
        }
        const request = requests[0];
        const currentRequestStatus = normalizeStatus(request.status);
        if (["pending", "assigned", "technician_assigned"].includes(currentRequestStatus) && normalized !== "rejected") {
            await conn.rollback();
            return res.status(409).json({ code: "acceptance_required", error: "Accept the priced job offer before starting this service." });
        }
        const rejectableOfferStatuses = new Set(["pending", "assigned", "technician_assigned"]);
        if (normalized === "rejected" && !rejectableOfferStatuses.has(currentRequestStatus)) {
            return res.status(409).json({
                error: `Cannot reject request when status is '${request.status || currentRequestStatus || "unknown"}'.`
            });
        }
        const requestedStatus = mapRequestedTechnicianStatus({
            requestedStatus: normalized,
            currentStatus: request.status,
            serviceType: request.service_type,
        });
        if (!requestedStatus) {
            return res.status(400).json({ error: "Invalid status value." });
        }
        if (normalized !== "rejected") {
            const transition = validateTechnicianStatusTransition({
                currentStatus: request.status,
                nextStatus: requestedStatus,
                serviceType: request.service_type,
                paymentStatus: request.payment_status,
            });
            if (!transition.ok) {
                return res.status(409).json({ error: transition.reason || "Invalid status transition." });
            }
            if (isTowingServiceType(request.service_type) && requestedStatus === "closed") {
                // The request lock precedes this current payment read, using the
                // same lock order as cash and gateway settlement transactions.
                const settlement = await findCompletedServiceSettlement(conn, requestId);
                if (!settlement || recordId(settlement.user_id) !== recordId(request.user_id)) {
                    throw settlementConflict("PAYMENT_RECONCILIATION_REQUIRED", "A matching confirmed payment is required before closing this job. Please reconcile the payment record.");
                }
                // Payments belong to requests/customers. Technician ownership is
                // recorded on the invoice, not as a column on payments.
                const cashSettlement = String(settlement.payment_method).toLowerCase() === "cash";
                const [invoices] = await conn.query(`SELECT user_id, technician_id, order_id, razorpay_payment_id FROM invoices
                    WHERE service_request_id = ? AND ${cashSettlement
                        ? "razorpay_payment_id IS NULL AND LEFT(order_id, 5) = 'cash_'"
                        : "(order_id = ? OR razorpay_payment_id = ?)"}
                    ORDER BY created_at DESC, id DESC LIMIT 2 FOR UPDATE`, cashSettlement
                    ? [requestId] : [requestId, settlement.razorpay_order_id, settlement.razorpay_payment_id]);
                const invoice = invoices[0];
                if (invoices.length !== 1 || recordId(invoice.user_id) !== recordId(request.user_id) ||
                    recordId(invoice.technician_id) !== recordId(request.technician_id) || (!cashSettlement && (
                        !settlement.razorpay_order_id || !settlement.razorpay_payment_id ||
                        invoice.order_id !== settlement.razorpay_order_id || invoice.razorpay_payment_id !== settlement.razorpay_payment_id))) {
                    throw settlementConflict("PAYMENT_RECONCILIATION_REQUIRED", "A matching payment invoice is required before closing this job. Please reconcile the payment record.");
                }
                if (transition.idempotent) {
                    await conn.commit();
                    committed = true;
                    return res.json({ success: true, status: requestedStatus, idempotent: true });
                }
            }
        }

        // A technician who cancels soon after accepting gives the job back: everyone else is
        // asked again. Later, the request is dropped (#43).
        if (normalized === "cancelled") {
            const [[timing]] = await conn.query(
                "SELECT accepted_time IS NULL OR accepted_time > NOW() - INTERVAL ? SECOND AS recent FROM service_requests WHERE id = ?",
                [TECHNICIAN_CANCEL_REDISPATCH_SECONDS, requestId]
            );
            if (Number(timing?.recent)) {
                await releaseTechnicianAvailability(conn, technicianId, requestId);
                await conn.query(
                    "UPDATE dispatch_offers SET status = 'rejected' WHERE service_request_id = ? AND technician_id = ?",
                    [requestId, technicianId]
                );
                // dispatch_restarted_at: technicians whose offer closed when this one accepted are asked again.
                await conn.execute(
                    `UPDATE service_requests SET status = 'pending', technician_id = NULL, pricing_snapshot = NULL, accepted_time = NULL,
                        technician_estimated_earning = NULL, booking_dispatch_pending = 1, dispatch_exhausted_at = NULL,
                        dispatch_restarted_at = NOW(), updated_at = NOW() WHERE id = ?`,
                    [requestId]
                );
                await conn.commit();
                committed = true;
                void recordRequestEvent({ requestId, eventType: 'declined', status: 'pending', actorType: 'technician', actorId: technicianId,
                    metadata: { technicianId: String(technicianId), nextTechnicianId: null, cancelledAfterAccepting: true } });
                socketService.notifyUser(request.user_id, 'job:status_update', { requestId: String(requestId), id: String(requestId),
                    status: 'pending', technicianId: null, dispatchOutcome: 'searching', reason: 'technician_cancelled' });
                try { await deliverBookingDispatch(pool, requestId); }
                catch (error) { console.error(`[Tech Status Update] Search again deferred to recovery requestId=${requestId}:`, error?.message || error); }
                return res.json({ success: true, status: 'cancelled', redispatched: true });
            }
        }

        // Fetch user and tech info upfront
        const [users] = await conn.query("SELECT email, full_name FROM users WHERE id = ?", [request.user_id]);
        const userEmail = users[0]?.email;
        const userName = users[0]?.full_name;

        const [techs] = await conn.query("SELECT name FROM technicians WHERE id = ?", [technicianId]);
        const techName = techs[0]?.name || "Your Technician";

        let newStatus = requestedStatus;
        let newTechId = technicianId;
        let reassignedAmount = null;

        if (normalized === 'rejected') {
            await releaseTechnicianAvailability(conn, technicianId, requestId);
            // ... (keep reassignment logic)
            const { jobMatcher } = await import("../services/jobMatcher.js");
            let nextMatch = await jobMatcher.findBestMatch(request, [technicianId]);
            let replacementPricing = null;
            if (nextMatch) {
                try { replacementPricing = await buildDispatchPricingSnapshot({ request, technician: nextMatch,
                    technicianId: nextMatch.id, connection: conn }); }
                catch (error) { if (error.code !== "pricing_unavailable") throw error; nextMatch = null; }
            }

            if (nextMatch) {
                newTechId = nextMatch.id;
                newStatus = 'assigned';
                await markTechnicianReserved(conn, newTechId, requestId);
                await conn.query("UPDATE dispatch_offers SET status = 'rejected' WHERE service_request_id = ? AND technician_id = ?", [requestId, technicianId]);
                await conn.execute("UPDATE service_requests SET technician_id = ?, status = 'assigned', pricing_snapshot = NULL, accepted_time = NULL, technician_estimated_earning = NULL WHERE id = ?", [newTechId, requestId]);
                const replacementOffer = await createPricedDispatchOffer(conn, { id: recordId(requestId) }, nextMatch,
                    { connection: conn, pricingSnapshot: replacementPricing, expiresAt: null });
                afterCommit.push(() => {
                    // Notify new technician
                    const reassignedPayload = {
                        id: String(requestId),
                        jobId: String(requestId),
                        requestId: String(requestId),
                        customerName: userName || "Customer",
                        serviceType: request.service_type,
                        vehicleType: request.vehicle_type,
                        location: {
                            lat: request.location_lat,
                            lng: request.location_lng,
                            address: request.address
                        },
                        ...buildTowingRouteResponseFields(request),
                        locationDistance: Number.isFinite(Number(nextMatch.distance))
                            ? `${Number(nextMatch.distance).toFixed(1)} km`
                            : (nextMatch.distanceText || "Nearby"),
                        distance: Number(nextMatch.distance) || 0,
                        ...dispatchOfferPricingFields(replacementOffer),
                    };
                    if (socketService.io) {
                        socketService.io.to(`technician_${newTechId}`).emit("JOB_ALERT", reassignedPayload);
                    }
                    socketService.notifyTechnician(newTechId, 'job:assigned', reassignedPayload);
                    socketService.notifyTechnician(newTechId, "job:list_update", {
                        requestId: String(requestId),
                        action: "updated"
                });

                if (nextMatch.email) {
                    mail.sendMail({
                        to: nextMatch.email,
                        subject: "New Job Assigned (Re-assigned) - ResQNow",
                        html: `<p>A job has been re-assigned to you.</p>
                               <p>Type: ${request.service_type}</p>
                               <p>Location: ${request.address}</p>`
                    }).catch(console.error);
                }
                });
            } else {
                newTechId = null;
                newStatus = 'pending';
                await conn.query(
                    "UPDATE dispatch_offers SET status = 'rejected' WHERE service_request_id = ? AND technician_id = ?",
                    [requestId, technicianId]
                );
                // Nobody to hand it to right now: the 15-second booking sweep starts a new search (#38).
                await conn.query(
                    "UPDATE service_requests SET booking_dispatch_pending = 1, dispatch_exhausted_at = NULL, dispatch_restarted_at = NOW() WHERE id = ?",
                    [requestId]
                );
            }
        }

        // Timestamp logic
        let timestampUpdate = "";
        if (newStatus === 'accepted') {
            timestampUpdate = ", accepted_time = COALESCE(accepted_time, NOW())";
        } else if (
            newStatus === 'service_started' ||
            newStatus === 'en-route' ||
            newStatus === 'en_route_pickup' ||
            newStatus === 'enroute_drop' ||
            newStatus === 'in-progress' ||
            newStatus === 'in_progress' ||
            newStatus === 'on-the-way'
        ) {
            timestampUpdate = ", started_at = COALESCE(started_at, NOW()), start_time = COALESCE(start_time, NOW())";
        } else if (newStatus === 'vehicle_loaded') {
            timestampUpdate = ", vehicle_loaded_time = COALESCE(vehicle_loaded_time, NOW()), started_at = COALESCE(started_at, NOW()), start_time = COALESCE(start_time, NOW())";
        } else if (newStatus === 'cancelled') {
            // More than TECHNICIAN_CANCEL_REDISPATCH_SECONDS after accepting: the request is dropped (#43).
            timestampUpdate = ", cancelled_at = COALESCE(cancelled_at, NOW()), cancellation_reason = COALESCE(cancellation_reason, 'Cancelled by technician')";
        } else if (newStatus === 'arrived_drop') {
            timestampUpdate = ", drop_arrival_time = COALESCE(drop_arrival_time, NOW())";
        } else if (newStatus === 'service_completed' || normalized === 'completed' || newStatus === 'awaiting_payment' || newStatus === 'payment_pending' || newStatus === 'paid' || newStatus === 'completed' || newStatus === 'closed') {
            // mark completed_at
            timestampUpdate = ", completed_at = COALESCE(completed_at, NOW())";
            if (newStatus === 'paid' || newStatus === 'completed' || newStatus === 'closed') {
                await releaseTechnicianAvailability(conn, technicianId, requestId);
            }
        }

        const shouldUpdateAmount = toPositiveMoney(reassignedAmount) != null;
        const amountUpdateClause = normalized === "rejected" ? ", pricing_snapshot = NULL, accepted_time = NULL, technician_estimated_earning = NULL" : (shouldUpdateAmount ? ", amount = ?" : "");
        const updateParams = shouldUpdateAmount
            ? [newStatus, newTechId, reassignedAmount, requestId]
            : [newStatus, newTechId, requestId];

        await conn.execute(
            `UPDATE service_requests SET status = ?, technician_id = ? ${amountUpdateClause} ${timestampUpdate}, updated_at = NOW() WHERE id = ?`,
            updateParams
        );

        if (newTechId && isActiveJobStatus(newStatus)) {
            await markTechnicianReserved(conn, newTechId, requestId, { alreadyOwned: recordId(newTechId) === recordId(technicianId) });
        } else if (!isActiveJobStatus(newStatus) && isTerminalJobStatus(newStatus)) {
            await releaseTechnicianAvailability(conn, technicianId, requestId);
        }

        await conn.commit();
        committed = true;
        afterCommit.forEach(notify => notify());
        if (normalized === 'rejected') {
            void recordRequestEvent({ requestId, eventType: 'declined', status: newStatus, actorType: 'technician', actorId: technicianId, metadata: { technicianId: String(technicianId), nextTechnicianId: newTechId ? String(newTechId) : null } });
        } else {
            void recordStatusChange({ requestId, status: newStatus, previousStatus: request.status, actorType: 'technician', actorId: technicianId, metadata: { technicianId: String(technicianId) } });
        }

        // Notify Customer via Socket
        if (request.user_id) {
            const statusPayload = {
                requestId,
                status: newStatus,
                technicianId: newTechId,
                started_at: (
                    newStatus === 'service_started' ||
                    newStatus === 'en-route' ||
                    newStatus === 'en_route_pickup' ||
                    newStatus === 'enroute_drop' ||
                    newStatus === 'in-progress' ||
                    newStatus === 'in_progress'
                ) ? new Date().toISOString() : undefined,
                completed_at: (normalized === 'completed' || newStatus === 'service_completed' || newStatus === 'awaiting_payment' || newStatus === 'payment_pending' || newStatus === 'closed') ? new Date().toISOString() : undefined
            };
            socketService.notifyUser(request.user_id, 'job:status_update', statusPayload);
            socketService.notifyTechnician(newTechId, 'job:status_update', statusPayload);
            const towingEvent = getTowingRealtimeEvent(newStatus);
            if (towingEvent) {
                socketService.notifyUser(request.user_id, towingEvent, statusPayload);
                socketService.notifyTechnician(newTechId, towingEvent, statusPayload);
                socketService.notifyAdmins(`admin:${towingEvent}`, statusPayload);
            }
        }

        // Email Notifications for Customer based on status transitions
        if (userEmail) {
            let emailSubject = "";
            let emailHtml = "";

            if (newStatus === 'accepted') {
                emailSubject = "Technician Accepted Your Request - ResQNow";
                emailHtml = `<p>Hello ${userName || 'there'},</p>
                             <p><b>${techName}</b> has accepted your request for ${request.service_type}.</p>
                             <p>They will begin moving towards your location shortly.</p>`;
            } else if (newStatus === 'on-the-way') {
                emailSubject = "Technician is On The Way - ResQNow";
                emailHtml = `<p><b>${techName}</b> is now on the way to your location (${request.address}).</p>
                             <p>Stay where you are, help is coming!</p>`;
            } else if (newStatus === 'arrived') {
                emailSubject = "Technician Has Arrived - ResQNow";
                emailHtml = `<p><b>${techName}</b> has arrived at your location.</p>
                             <p>Please look for them and meet at the specified address.</p>`;
            } else if (newStatus === 'awaiting_payment' || newStatus === 'payment_pending') {
                emailSubject = "Service Completed – Payment Pending - ResQNow";
                emailHtml = `<p>Your ${request.service_type} service has been completed by <b>${techName}</b>.</p>
                             <p>Please complete the payment to finalize the request. You can pay via the app.</p>`;
            }

            if (emailSubject) {
                mail.sendMail({
                    to: userEmail,
                    subject: emailSubject,
                    html: emailHtml
                }).catch(console.error);
            }
        }

        res.json({ success: true, status: newStatus });

    } catch (err) {
        if (err instanceof JobOwnershipError) return res.status(409).json({ code: err.code, error: err.message });
        if (err.statusCode === 409) return res.status(409).json({ code: err.code, error: err.message });
        console.error("[Service Requests] Tech Update status error:", err);
        res.status(500).json({ error: "Failed to update status." });
    } finally {
        if (conn) {
            if (!committed) { try { await conn.rollback(); } catch { /* connection failure */ } }
            conn.release();
        }
    }
}

router.patch("/:id/technician-status", verifyTechnician, handleTechnicianStatusUpdate);

/**
 * Why a customer's cancellation is turned down, or null when it may go ahead.
 * Cancelling closes once the technician sets off.
 */
function customerCancelRefusal(status) {
    if (String(status || '').trim().toLowerCase() === 'cancelled') {
        return { code: 400, body: { error: 'Request is already cancelled.' } };
    }
    if (canCustomerCancelRequest(status)) return null;
    return {
        code: 409,
        body: {
            error: 'This request can no longer be cancelled. Cancelling closes once your technician is on the way.',
            code: 'CANCEL_NOT_ALLOWED',
            status,
        },
    };
}

/**
 * PATCH /api/service-requests/:id/status
 * Update request status (For User - e.g. cancel)
 */
export async function handleCustomerStatusUpdate(req, res, deps = {}) {
    // Customers may cancel; dispatch and payment transitions belong to their
    // authenticated handlers. Reuse the locked cancellation path for both URLs.
    if (normalizeStatus(req.body?.status) !== 'cancelled') {
        return res.status(400).json({
            code: 'CUSTOMER_STATUS_NOT_ALLOWED',
            error: 'Customers can only cancel a request through this endpoint.',
        });
    }
    return handleCustomerCancel(req, res, deps);
}
router.patch("/:id/status", verifyUser, (req, res) => handleCustomerStatusUpdate(req, res));


/**
 * PATCH /api/service-requests/:id/cancel
 * Cancel request (User) - explicit route per spec
 */
export async function handleCustomerCancel(req, res, deps = {}) {
    const { getPool: resolvePool = getPool, release = releaseTechnicianAvailability, sockets = socketService } = deps;
    try {
        const userId = req.user.userId;
        const requestId = req.params.id;
        const pool = await resolvePool();
        const { reason } = req.body || {};

        const conn = await pool.getConnection();
        try {
            await conn.beginTransaction();
            // The row is locked while the rule is checked, so a technician who accepts
            // or sets off at this very moment is seen here rather than missed.
            const [rows] = await conn.query(
                "SELECT id, status, technician_id FROM service_requests WHERE id = ? AND user_id = ? FOR UPDATE",
                [requestId, userId]
            );
            if (rows.length === 0) {
                await conn.rollback();
                return res.status(404).json({ error: 'Request not found or unauthorized' });
            }

            const current = rows[0];
            const refusal = customerCancelRefusal(current.status);
            if (refusal) {
                await conn.rollback();
                return res.status(refusal.code).json(refusal.body);
            }

            // Status becomes cancelled, the technician is detached and cancelled_at is stamped.
            await conn.execute(
                'UPDATE service_requests SET status = ?, technician_id = NULL, cancelled_at = NOW(), cancellation_reason = ? WHERE id = ?',
                ['cancelled', reason || null, requestId]
            );
            const offeredTo = await closePendingOffers(conn, requestId);

            // Release Technician
            if (current.technician_id) {
                await release(conn, current.technician_id, requestId);
            }

            await conn.commit();

            console.log('REQUEST STATUS UPDATED:', { requestId, status: 'cancelled' });
            void recordRequestEvent({ requestId, eventType: 'cancelled', status: 'cancelled', actorType: 'user', actorId: userId, description: reason || null, metadata: { previousStatus: current.status, technicianId: current.technician_id ? String(current.technician_id) : null } });

            if (current.technician_id) {
                sockets.notifyTechnician(current.technician_id, 'job:status_update', { requestId, status: 'cancelled', reason: reason || "User cancelled" });
            }
            tellOffersClosed(sockets, offeredTo, requestId, 'The customer cancelled this request.');
            sockets.notifyUser(userId, 'job:status_update', { requestId, status: 'cancelled' });

            const [updatedRows] = await pool.query('SELECT * FROM service_requests WHERE id = ?', [requestId]);
            return res.json({
                success: true,
                request: updatedRows[0]
                    ? customerPricingView({
                        ...updatedRows[0],
                        ...buildTowingRouteResponseFields(updatedRows[0]),
                    })
                    : null,
            });
        } catch (txErr) {
            await conn.rollback();
            console.error('Cancel transaction error:', txErr);
            return res.status(500).json({ error: 'Failed to cancel request' });
        } finally {
            conn.release();
        }
    } catch (err) {
        console.error('[Service Requests] Cancel error:', err);
        res.status(500).json({ error: 'Failed to cancel request' });
    }
}
router.patch("/:id/cancel", verifyUser, (req, res) => handleCustomerCancel(req, res));

// "Try again" after dispatch found no technician (checklist #10). Owner only, and only
// while the request is still waiting with no technician.
router.post("/:id/retry-dispatch", verifyUser, async (req, res) => {
    try {
        const requestId = recordId(req.params.id);
        if (!requestId) return res.status(400).json({ error: "Invalid request id." });
        const result = await retryExhaustedDispatch({ pool: await getPool(), requestId, userId: req.user.userId });
        if (!result.ok) return res.status(result.statusCode).json({ error: result.error });
        return res.json({ success: true });
    } catch (error) {
        console.error("[Retry Dispatch] Failed:", error?.message || error);
        return res.status(500).json({ error: "Could not restart the search. Please try again." });
    }
});

/**
 * GET /api/service-requests/:id
 * Fetch single request (for tracking)
 */
router.get("/:id", verifyUser, async (req, res) => {
    try {
        const userId = req.user.userId;
        const requestId = req.params.id;
        const pool = await getPool();

        const [rows] = await pool.query(`
      SELECT
        sr.*,
        t.name as technician_name,
        t.phone as technician_phone,
        t.rating as technician_rating,
        t.jobs_completed as technician_jobs_completed,
        t.documents as technician_documents,
        ${TECHNICIAN_REVIEW_COUNT},
        t.latitude as technician_lat,
        t.longitude as technician_lng,
        t.fleet_dispatch as technician_fleet_dispatch
      FROM service_requests sr
      LEFT JOIN technicians t ON sr.technician_id = t.id
      WHERE sr.id = ? AND sr.user_id = ?
    `, [requestId, userId]);

        if (rows.length === 0) {
            return res.status(404).json({ error: "Request not found." });
        }

        const row = rows[0];
        const pricingConfig = await getPlatformPricingConfig();
        const resolvedAmount = await resolveRequestBaseAmount(row, pricingConfig);
        const [paymentRows] = await pool.query(
            `SELECT payment_method, amount, base_amount, platform_fee, payment_fee, is_settled, status, currency
             FROM payments
             WHERE service_request_id = ?
             ORDER BY created_at DESC, id DESC
             LIMIT 1`,
            [requestId]
        );
        const paymentDetails = buildServiceRequestPaymentDetails({
            requestRow: row,
            paymentRow: paymentRows[0] || null,
            baseAmount: resolvedAmount,
            currency: pricingConfig?.currency || "INR",
        });
        const request = {
            ...customerBookingFields(row),
            _id: String(row.id),
            serviceStatus: row.status,
            paymentStatus: ["completed", "paid"].includes(String(row.payment_status || "").toLowerCase()) ? "paid" : (row.payment_status || null),
            technician: row.technician_id ? {
                id: row.technician_id,
                name: row.technician_name,
                phone: row.technician_phone,
                rating: shownRating(row),
                avatar_url: resolveTechnicianAvatar(row.technician_documents) || null,
                completedJobs: Number.isFinite(Number(row.technician_jobs_completed)) ? Number(row.technician_jobs_completed) : 0,
                location: {
                    lat: Number.isFinite(Number(row.technician_lat)) ? Number(row.technician_lat) : null,
                    lng: Number.isFinite(Number(row.technician_lng)) ? Number(row.technician_lng) : null
                }
            } : null,
            amount: paymentDetails.baseAmount,
            ...buildTowingRouteResponseFields(row),
            ...paymentDetails,
        };

        if (request.technician && Number(row.technician_fleet_dispatch) === 1) {
            // A fleet owner's driver does this job: the customer sees and calls the driver, not the office.
            // The owner's own position is their yard, never the truck, so it is not shown.
            request.technician.location = { lat: null, lng: null };
            const [driven] = await pool.query(
                `SELECT m.name AS driver_name, m.phone AS driver_phone, v.vehicle_number, v.vehicle_type
                 FROM fleet_trips ft
                 JOIN technician_team_members m ON m.id = ft.member_id
                 JOIN technician_fleet_vehicles v ON v.id = ft.vehicle_id
                 WHERE ft.request_id = ? AND ft.technician_id = ? AND ft.status = 'active'
                 ORDER BY ft.created_at DESC
                 LIMIT 1`,
                [requestId, row.technician_id]
            );
            const trip = driven[0];
            request.technician.fleet = {
                company: row.technician_name || null,
                driverAssigned: Boolean(trip),
                vehicleNumber: trip?.vehicle_number || null,
                vehicleType: trip?.vehicle_type || null,
            };
            if (trip) {
                request.technician.name = trip.driver_name || request.technician.name;
                request.technician.phone = trip.driver_phone || request.technician.phone;
                request.technician.avatar_url = null;
            }
        }

        if (request.technician && hasAcceptedRequestPricing(row)) {
            const liveLocation = await getLiveTrackingRuntime().ingestion.getRecoverySnapshot({
                technicianId: row.technician_id,
                requestId,
            });
            if (liveLocation) {
                request.technician.location = {
                    lat: liveLocation.lat,
                    lng: liveLocation.lng,
                    recordedAt: liveLocation.recordedAt,
                    sequenceId: liveLocation.sequenceId,
                    speed: liveLocation.speed,
                    heading: liveLocation.heading,
                    accuracy: liveLocation.accuracy,
                };
                request.technician.recordedAt = liveLocation.recordedAt;
                request.technician.sequenceId = liveLocation.sequenceId;
                request.technician.speed = liveLocation.speed;
                request.technician.heading = liveLocation.heading;
                request.technician.accuracy = liveLocation.accuracy;
            }
        }

        res.json(customerPricingView(request));
    } catch (err) {
        console.error("[Service Requests] Error fetching request:", err);
        res.status(500).json({ error: "Failed to fetch request." });
    }
});


/**
 * POST /api/service-requests/:id/payment-order
 * Create Razorpay order for service payment
 */
router.post("/:id/payment-order", verifyUser, async (req, res) => {
    return sendDeprecatedServiceRequestPaymentRoute(
        res,
        "/api/payments/create-order",
        `Call POST /api/payments/create-order with { requestId: ${req.params.id} }.`
    );
});

/**
 * POST /api/service-requests/:id/verify-payment
 * Verify online payment and record commission
 */
router.post("/:id/verify-payment", verifyUser, async (req, res) => {
    return sendDeprecatedServiceRequestPaymentRoute(
        res,
        "/api/payments/confirm",
        `Call POST /api/payments/confirm with { requestId: ${req.params.id}, razorpay_order_id, razorpay_payment_id, razorpay_signature }.`
    );
});


/**
 * POST /api/service-requests/:id/payment-cash
 * Handle cash payment selection
 */
router.post("/:id/payment-cash", verifyUser, async (req, res) => {
    return sendDeprecatedServiceRequestPaymentRoute(
        res,
        "/api/payments/cash",
        `Call POST /api/payments/cash with { requestId: ${req.params.id}, couponCode? }.`
    );
});


/**
 * GET /api/service-requests/:id/invoice
 * Fetch invoice metadata for a request (user or admin)
 */
router.get("/:id/invoice", verifyUser, async (req, res) => {
    try {
        const requestId = req.params.id;
        const userId = req.user.userId;
        const pool = await getPool();

        const [rows] = await pool.query(
            `SELECT
                id, service_request_id, user_id, order_id, razorpay_payment_id,
                amount, platform_fee, technician_amount, gst, total_amount, status,
                created_at
             FROM invoices
             WHERE service_request_id = ? AND user_id = ?
             ORDER BY created_at DESC
             LIMIT 1`,
            [requestId, userId]
        );
        if (rows.length === 0) return res.status(404).json({ error: 'Invoice not found' });

        const inv = rows[0];
        res.json({
            id: inv.id,
            service_request_id: inv.service_request_id,
            order_id: inv.order_id || null,
            razorpay_payment_id: inv.razorpay_payment_id || null,
            amount: parseFloat(inv.amount || 0),
            platform_fee: parseFloat(inv.platform_fee || 0),
            technician_amount: parseFloat(inv.technician_amount || 0),
            gst: parseFloat(inv.gst || 0),
            total_amount: parseFloat(inv.total_amount || 0),
            status: inv.status || "GENERATED",
            // A PDF that is not made yet is made when it is opened.
            pdf_available: true,
            pdf_url: `/api/service-requests/${requestId}/invoice/pdf`,
            created_at: inv.created_at
        });
    } catch (err) {
        console.error('[Invoices] Error fetching invoice:', err);
        res.status(500).json({ error: 'Failed to fetch invoice' });
    }
});

router.get("/:id/invoice/pdf", verifyUser, async (req, res) => {
    try {
        const requestId = req.params.id;
        const userId = req.user.userId;
        const pool = await getPool();

        const [rows] = await pool.query(
            `SELECT id
             FROM invoices
             WHERE service_request_id = ? AND user_id = ?
             ORDER BY created_at DESC
             LIMIT 1`,
            [requestId, userId]
        );
        if (rows.length === 0) {
            return res.status(404).json({ error: "Invoice not found" });
        }

        const pdf = await invoicePdf(pool, rows[0].id);
        if (!pdf) return res.status(404).json({ error: "Invoice PDF not available" });

        const fileName = `invoice_${shortId(requestId)}.pdf`;
        res.setHeader("Content-Type", "application/pdf");
        res.setHeader("Content-Disposition", `inline; filename=\"${fileName}\"`);
        return res.send(pdf);
    } catch (err) {
        console.error("[Invoices] Error fetching invoice PDF:", err);
        return res.status(500).json({ error: "Failed to fetch invoice PDF" });
    }
});

export default router;

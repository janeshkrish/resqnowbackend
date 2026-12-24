import { Router } from "express";
import {appAnalyticsService} from '../services/appAnalyticsService.js';
import {recordAcceptedApkDownload} from '../services/appAnalyticsDownloads.js';
import {createAndroidUpdatesRouter} from './androidUpdates.js';
import {androidReleaseService} from '../services/androidReleaseService.js';
import {streamAndroidRelease} from '../services/androidReleaseStream.js';
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { limiter, personOrAddress, signedInAs } from "../middleware/limiter.js";
import { keepFor } from "../utils/keepFor.js";
import * as db from "../db.js";
import { sendMail } from "../services/mailer.js";
import {
    normalizeLocationProviderError,
    reverseGeocode,
    searchLocations,
} from "../services/locationProviderService.js";
import { getRoute, normalizeRouteServiceError } from "../services/routeService.js";
import { FuelPriceError, getFuelPriceService } from "../services/fuelPriceService.js";
import { getServicePrices } from "../services/servicePrices.js";
import { website } from "../services/website.js";
import { EvChargingError, getEvChargingService, getFuelStationService } from "../services/evChargingService.js";
import { getVehiclePhotoService } from "../services/vehiclePhotoService.js";
import { getMapTileService, MapTileError } from "../services/mapTiles.js";
import { EvTripError, getEvTripService } from "../services/evTripService.js";
import { EvModelError, getEvModelService } from "../services/evModels.js";

import { escapeHtml } from "../utils/escapeHtml.js";
import { readContactMessage } from "../services/contactMessage.js";

// The home page's totals are counted at most once every five minutes (LOAD-027).
const publicTotals = keepFor(5 * 60 * 1000, async () => {
    const pool = await db.getPool();
    const [[userRows], [techRows], [incidentRows], [serviceRows]] = await Promise.all([
        pool.query("SELECT COUNT(*) AS count FROM users WHERE COALESCE(status, '') <> 'deleted'"),
        pool.query("SELECT COUNT(*) AS count FROM technicians WHERE LOWER(COALESCE(status, '')) = 'approved'"),
        pool.query("SELECT COUNT(*) AS count FROM service_requests"),
        pool.query(
            "SELECT COUNT(*) AS count FROM service_requests WHERE LOWER(COALESCE(status, '')) IN ('completed', 'paid', 'closed')"
        ),
    ]);
    return {
        users: Number(userRows[0]?.count || 0),
        technicians: Number(techRows[0]?.count || 0),
        incidents: Number(incidentRows[0]?.count || 0),
        completedServices: Number(serviceRows[0]?.count || 0),
        generatedAt: new Date().toISOString(),
    };
});

const router = Router();
router.use(createAndroidUpdatesRouter());

const ROUTES_DIR = path.dirname(fileURLToPath(import.meta.url));
const BACKEND_ROOT = path.resolve(ROUTES_DIR, "..");
const DEFAULT_ANDROID_APK_FILE_NAME = "resqnow.apk";
const DEFAULT_ANDROID_APK_RELATIVE_PATH = path.join("public", "downloads", DEFAULT_ANDROID_APK_FILE_NAME);

const locationSearchLimiter = limiter({
    name: "location-search",
    keyGenerator: personOrAddress,
    windowMs: 60 * 1000,
    max: Number(process.env.LOCATION_SEARCH_RATE_LIMIT_PER_MINUTE || 45),
    message: { error: "Too many location searches. Please try again shortly." },
});

const contactLimiter = limiter({
    name: "contact-form",
    windowMs: 60 * 60 * 1000,
    max: Number(process.env.CONTACT_FORM_LIMIT_PER_HOUR || 5),
    message: { error: "You have sent several messages already. Please try again in an hour, or call us." },
});

const reverseGeocodeLimiter = limiter({
    name: "reverse-geocode",
    keyGenerator: personOrAddress,
    windowMs: 60 * 1000,
    max: Number(process.env.REVERSE_GEOCODE_RATE_LIMIT_PER_MINUTE || 60),
    message: { error: "Too many reverse geocode requests. Please try again shortly." },
});

const fuelPriceLimiter = limiter({
    name: "fuel-prices",
    keyGenerator: personOrAddress,
    windowMs: 60 * 1000,
    max: Number(process.env.FUEL_PRICE_RATE_LIMIT_PER_MINUTE || 30),
    message: { error: "Too many fuel price requests. Please try again shortly." },
});

const evStationsLimiter = limiter({
    name: "ev-stations",
    keyGenerator: personOrAddress,
    windowMs: 60 * 1000,
    max: Number(process.env.EV_SEARCH_RATE_LIMIT_PER_MINUTE || 30),
    message: { error: "Too many EV charging searches. Please try again shortly." },
});
const evTripLimiter = limiter({
    name: "ev-trip",
    keyGenerator: personOrAddress,
    windowMs: 60 * 1000,
    max: Number(process.env.EV_TRIP_RATE_LIMIT_PER_MINUTE || 10),
    message: { error: "Too many trip checks. Please try again shortly." },
});

const vehiclePhotoLimiter = limiter({
    name: "vehicle-photo",
    keyGenerator: personOrAddress,
    windowMs: 60 * 1000,
    max: Number(process.env.VEHICLE_PHOTO_RATE_LIMIT_PER_MINUTE || 60),
    message: { error: "Too many vehicle photo requests. Please try again shortly." },
});

const routeLimiter = limiter({
    name: "routes",
    keyGenerator: personOrAddress,
    windowMs: 60 * 1000,
    max: Number(process.env.ROUTE_RATE_LIMIT_PER_MINUTE || 60),
    message: { error: "Too many route requests. Please try again shortly." },
});

function extractEmailAddress(value) {
    const raw = String(value || "").trim();
    if (!raw) return "";
    const match = raw.match(/<([^>]+)>/);
    const candidate = String(match?.[1] || raw).trim();
    return candidate.includes("@") ? candidate : "";
}

function getContactReceiverEmail() {
    return (
        String(process.env.CONTACT_RECEIVER_EMAIL || "").trim() ||
        String(process.env.ADMIN_EMAIL || "").trim() ||
        extractEmailAddress(process.env.EMAIL_FROM) ||
        String(process.env.EMAIL_USER || "").trim()
    );
}

function getFileStatSafe(filePath) {
    try {
        if (!filePath || !fs.existsSync(filePath)) return null;
        const stat = fs.statSync(filePath);
        return stat.isFile() ? stat : null;
    } catch {
        return null;
    }
}

function normalizeAbsolutePath(value, relativeBase = BACKEND_ROOT) {
    const raw = String(value || "").trim();
    if (!raw) return "";
    if (path.isAbsolute(raw)) {
        return path.resolve(raw);
    }
    return path.resolve(relativeBase, raw);
}

function buildAndroidApkCandidates() {
    const envFilePath = normalizeAbsolutePath(process.env.ANDROID_APK_PATH || process.env.APK_PATH, BACKEND_ROOT);
    const envDirectory = normalizeAbsolutePath(process.env.ANDROID_APK_RELEASE_DIR || process.env.APK_RELEASE_DIR, BACKEND_ROOT);
    const envFileName = String(
        process.env.ANDROID_APK_FILE_NAME || process.env.APK_FILE_NAME || DEFAULT_ANDROID_APK_FILE_NAME
    ).trim() || DEFAULT_ANDROID_APK_FILE_NAME;

    const candidates = [];

    if (envFilePath) {
        candidates.push({ source: "env_file", path: envFilePath });
    }

    if (envDirectory) {
        candidates.push({
            source: "env_directory",
            path: path.resolve(envDirectory, envFileName),
        });
    }

    // Production-safe default for Render deployments.
    candidates.push({
        source: "backend_public_downloads",
        path: path.resolve(BACKEND_ROOT, DEFAULT_ANDROID_APK_RELATIVE_PATH),
    });

    // Local legacy fallback to reduce friction during transition.
    candidates.push({
        source: "backend_public_downloads_legacy_name",
        path: path.resolve(BACKEND_ROOT, "public", "downloads", "app-release.apk"),
    });

    const seen = new Set();
    return candidates.filter((entry) => {
        const normalized = path.normalize(entry.path);
        if (seen.has(normalized)) return false;
        seen.add(normalized);
        entry.path = normalized;
        return true;
    });
}

function resolveAndroidApkPath() {
    const lookupCandidates = buildAndroidApkCandidates();
    const checks = [];

    for (const candidate of lookupCandidates) {
        const fileStat = getFileStatSafe(candidate.path);
        checks.push({
            source: candidate.source,
            path: candidate.path,
            exists: Boolean(fileStat),
        });

        if (fileStat) {
            return {
                apkPath: candidate.path,
                releaseDir: path.dirname(candidate.path),
                source: candidate.source,
                stat: fileStat,
                checks,
            };
        }
    }

    return {
        apkPath: null,
        releaseDir: null,
        source: null,
        stat: null,
        checks,
    };
}

function toIsoOrNull(value) {
    try {
        if (!value) return null;
        const date = value instanceof Date ? value : new Date(value);
        return Number.isNaN(date.getTime()) ? null : date.toISOString();
    } catch {
        return null;
    }
}

// Anyone can read these answers, so they never say where files are on the server (T-83). The log does.
const ANDROID_APK_MISSING = "The Android app is not available for download yet.";

function setAndroidApkHeaders(res, fileName, fileSize = null) {
    res.setHeader("Content-Type", "application/vnd.android.package-archive");
    res.setHeader("Content-Disposition", `attachment; filename=\"${fileName}\"`);
    if (Number.isFinite(Number(fileSize)) && Number(fileSize) >= 0) {
        res.setHeader("Content-Length", String(fileSize));
    }
    res.setHeader("Cache-Control", "public, max-age=300, must-revalidate");
}

/**
 * GET /api/public/stats
 * Returns live public statistics from the primary database.
 */
router.get("/stats", async (req, res) => {
    try {
        const totals = await publicTotals();
        res.set("Cache-Control", "no-store, no-cache, must-revalidate");
        res.json(totals);
    } catch (error) {
        console.error("[Public Stats] Error:", error);
        res.status(500).json({ error: "Failed to fetch stats" });
    }
});

/**
 * GET /api/public/site
 * What the company website shows besides counts and prices: the cities served now, the next ones, how to write
 * or visit, and the public pages (services/website.js).
 */
router.get("/site", async (_req, res) => {
    try {
        const site = await website.site();
        res.set("Cache-Control", "public, max-age=60");
        return res.json(site);
    } catch (error) {
        console.error("[Website] Error:", error?.message || error);
        return res.status(500).json({ error: "Could not load this. Try again.", code: "site_failed" });
    }
});

/**
 * POST /api/public/contact
 * Handles contact form submissions.
 */
router.post("/contact", contactLimiter, async (req, res) => {
    const { problem, name, email, subject, message } = readContactMessage(req.body);
    if (problem) return res.status(400).json(problem);

    try {
        const contactReceiver = getContactReceiverEmail();
        if (!contactReceiver) {
            return res.status(503).json({ error: "Contact email receiver is not configured." });
        }

        await sendMail({
            to: contactReceiver,
            subject: `ResQNow Contact: ${subject}`,
            text: `Name: ${name}\nEmail: ${email}\n\nMessage:\n${message}`,
            html: `
        <h3>New Contact Message</h3>
        <p><strong>Name:</strong> ${escapeHtml(name)}</p>
        <p><strong>Email:</strong> ${escapeHtml(email)}</p>
        <p><strong>Subject:</strong> ${escapeHtml(subject)}</p>
        <br/>
        <p><strong>Message:</strong></p>
        <p>${escapeHtml(message).replace(/\n/g, "<br>")}</p>
      `,
            replyTo: email
        });
        res.json({ success: true, message: "Message sent successfully" });

    } catch (error) {
        console.error("[Contact Form] Error:", error);
        res.status(500).json({ error: "Failed to send message" });
    }
});

/**
 * GET /api/public/location-search?q=..
 * Backend-driven OSM-compatible autocomplete endpoint.
 */
router.get("/location-search", locationSearchLimiter, async (req, res) => {
    try {
        const result = await searchLocations({
            query: req.query.q || req.query.query,
            lat: req.query.lat,
            lng: req.query.lng || req.query.lon,
            limit: req.query.limit,
            provider: req.query.provider,
            near: req.query.near,
        });
        return res.json(result);
    } catch (error) {
        const normalized = normalizeLocationProviderError(error);
        return res.status(normalized.statusCode).json(normalized.payload);
    }
});

// A screenful of map is about 20 tiles, and panning asks for more. The map cannot send who is signed in, and
// a mobile company gives many customers one address, so this leaves room for many people moving the map at once.
const mapTileLimiter = limiter({
    name: "map-tiles",
    keyGenerator: personOrAddress,
    windowMs: 60 * 1000,
    max: Number(process.env.MAP_TILE_RATE_LIMIT_PER_MINUTE || 3000),
    message: { error: "Too many map requests. Please try again shortly." },
});

/**
 * GET /api/public/map-tiles/:z/:x/:y.png
 * The live radar's map, from TomTom, with the key kept on the server (services/mapTiles.js).
 */
router.get("/map-tiles/:z/:x/:y.png", mapTileLimiter, async (req, res) => {
    try {
        const tile = await getMapTileService().tile(req.params);
        res.set("Content-Type", tile.contentType);
        res.set("Cache-Control", tile.cacheControl);
        return res.send(tile.body);
    } catch (error) {
        if (error instanceof MapTileError) {
            if (error.statusCode >= 500) console.warn(`[Map Tiles] ${error.code}`);
            return res.status(error.statusCode).json({ error: error.message, code: error.code });
        }
        console.error("[Map Tiles] Unexpected failure");
        return res.status(500).json({ error: "The map didn't load. Try again.", code: "map_tiles_failed" });
    }
});

/**
 * GET /api/public/reverse-geocode?lat=..&lng=..
 * Proxies reverse geocoding through the backend provider layer.
 */
router.get("/reverse-geocode", reverseGeocodeLimiter, async (req, res) => {
    try {
        const result = await reverseGeocode({
            lat: req.query.lat,
            lng: req.query.lng || req.query.lon,
            provider: req.query.provider,
            postcode: req.query.postcode,
        });
        return res.json(result);
    } catch (error) {
        const normalized = normalizeLocationProviderError(error);
        return res.status(normalized.statusCode).json(normalized.payload);
    }
});

/**
 * GET /api/public/fuel-prices?lat=..&lng=..  (or ?city=..&state=..)
 * Today's petrol, diesel, CNG and EV charging prices for the customer's area, with the
 * change since the previous day on record. `available: false` when no prices are loaded.
 */
router.get("/fuel-prices", fuelPriceLimiter, async (req, res) => {
    const hasCoordinates = req.query.lat != null && (req.query.lng ?? req.query.lon) != null;
    if (!hasCoordinates && !req.query.state) {
        return res.status(400).json({ error: "Pass lat and lng, or city and state.", code: "fuel_location_required" });
    }

    try {
        const result = await getFuelPriceService().getPrices({
            lat: hasCoordinates ? req.query.lat : undefined,
            lng: hasCoordinates ? (req.query.lng ?? req.query.lon) : undefined,
            city: req.query.city,
            district: req.query.district,
            state: req.query.state,
        });
        res.set("Cache-Control", "public, max-age=300");
        return res.json(result);
    } catch (error) {
        if (error instanceof FuelPriceError) {
            return res.status(error.statusCode).json({ error: error.message, code: error.code });
        }
        if (error?.name === "LocationProviderError") {
            const normalized = normalizeLocationProviderError(error);
            return res.status(normalized.statusCode).json(normalized.payload);
        }
        console.error("[Fuel Prices] Error:", error);
        return res.status(500).json({ error: "Failed to load fuel prices.", code: "fuel_prices_failed" });
    }
});

/**
 * GET /api/public/service-prices?vehicle=car
 * "Starts from" price per service: the cheapest approved technician's rate for that vehicle,
 * including checkout fees, plus the average and how many technicians offer it.
 */
router.get("/service-prices", async (req, res) => {
    try {
        const result = await getServicePrices({ vehicle: req.query.vehicle });
        res.set("Cache-Control", "public, max-age=300");
        return res.json(result);
    } catch (error) {
        if (error?.statusCode === 400) {
            return res.status(400).json({ error: error.message, code: "invalid_vehicle" });
        }
        console.error("[Service Prices] Error:", error);
        return res.status(500).json({ error: "Failed to load service prices.", code: "service_prices_failed" });
    }
});

/**
 * GET /api/public/ev-stations?lat=..&lng=..&radius=5000
 * Nearby EV charging stations from TomTom, nearest first. Only fields TomTom returns are
 * included; live charger availability is not known and is reported as "unknown".
 */
router.get("/ev-stations", evStationsLimiter, async (req, res) => {
    if (req.query.lat == null || (req.query.lng ?? req.query.lon) == null) {
        return res.status(400).json({ error: "Pass lat and lng.", code: "ev_location_required" });
    }

    try {
        const result = await getEvChargingService().findStations({
            lat: req.query.lat,
            lng: req.query.lng ?? req.query.lon,
            radiusMeters: req.query.radius,
        });
        res.set("Cache-Control", "private, max-age=120");
        return res.json(result);
    } catch (error) {
        if (error instanceof EvChargingError) {
            return res.status(error.statusCode).json({ error: error.message, code: error.code });
        }
        console.error("[EV Radar] Error:", error?.message || error);
        return res.status(500).json({ error: "EV charging stations are temporarily unavailable.", code: "ev_search_failed" });
    }
});

/**
 * GET /api/public/ev-models?q=nexon
 * Car models with battery size, plugs and charging speed, from Open EV Data, for the trip check.
 */
router.get("/ev-models", evStationsLimiter, async (req, res) => {
    try {
        const result = await getEvModelService().search(req.query.q, req.query.limit);
        res.set("Cache-Control", "public, max-age=3600");
        return res.json(result);
    } catch (error) {
        if (error instanceof EvModelError) return res.status(error.statusCode).json({ error: error.message, code: error.code });
        console.error("[EV Models] Error:", error?.message || error);
        return res.status(500).json({ error: "Car models are unavailable right now.", code: "ev_models_failed" });
    }
});

/**
 * POST /api/public/ev-trip
 * "Will I make it?": the route with live traffic, and charging stops on the way when the
 * battery won't last (services/evTripService.js). Body: from, to, chargePct, rangeKm,
 * reservePct, chargeToPct, vehicle { modelId | batteryKWh, plugs, maxDcKW, maxAcKW, kind }.
 */
router.post("/ev-trip", evTripLimiter, async (req, res) => {
    try {
        const result = await getEvTripService().checkTrip(req.body || {});
        // Traffic and free chargers change by the minute.
        res.set("Cache-Control", "no-store");
        return res.json(result);
    } catch (error) {
        if (error instanceof EvTripError) return res.status(error.statusCode).json({ error: error.message, code: error.code });
        console.error("[EV Trip] Error:", error?.message || error);
        return res.status(500).json({ error: "The trip check didn't work. Try again.", code: "ev_trip_failed" });
    }
});

/**
 * GET /api/public/fuel-stations?lat=..&lng=..&radius=5000
 * Nearby petrol pumps and CNG stations from TomTom, nearest first, with the brand when the
 * name shows it. Prices are city-wide; the client reads them from /fuel-prices.
 */
router.get("/fuel-stations", evStationsLimiter, async (req, res) => {
    if (req.query.lat == null || (req.query.lng ?? req.query.lon) == null) {
        return res.status(400).json({ error: "Pass lat and lng.", code: "fuel_location_required" });
    }

    try {
        const result = await getFuelStationService().findStations({
            lat: req.query.lat,
            lng: req.query.lng ?? req.query.lon,
            radiusMeters: req.query.radius,
        });
        res.set("Cache-Control", "private, max-age=120");
        return res.json(result);
    } catch (error) {
        if (error instanceof EvChargingError) {
            return res.status(error.statusCode).json({ error: error.message, code: error.code });
        }
        console.error("[Fuel Radar] Error:", error?.message || error);
        return res.status(500).json({ error: "Fuel stations are temporarily unavailable.", code: "fuel_search_failed" });
    }
});

/**
 * GET /api/public/vehicle-photo?make=Tata%20Motors&model=Nexon
 * A representative photo of the model from its Wikipedia article, with its credit,
 * or { photo: null } when there is no suitable free photo.
 */
router.get("/vehicle-photo", vehiclePhotoLimiter, async (req, res) => {
    const make = String(req.query.make || "").trim().slice(0, 80);
    const model = String(req.query.model || "").trim().slice(0, 80);
    if (!make || !model) {
        return res.status(400).json({ error: "Pass make and model.", code: "vehicle_photo_input_required" });
    }
    const photo = await getVehiclePhotoService().findPhoto({ make, model });
    res.set("Cache-Control", photo ? "public, max-age=86400" : "public, max-age=3600");
    return res.json({ photo });
});

function parseRoutePoints(query) {
    const rawPoints = String(query.points || "").trim();
    if (rawPoints) {
        return rawPoints
            .split(";")
            .map((pair) => {
                const [lat, lng] = pair.split(",").map((value) => Number(value.trim()));
                return { lat, lng };
            });
    }

    return [
        { lat: query.pickupLat ?? query.fromLat, lng: query.pickupLng ?? query.fromLng },
        { lat: query.dropLat ?? query.toLat, lng: query.dropLng ?? query.toLng },
    ];
}

/**
 * GET /api/public/route?points=lat,lng;lat,lng&vehicleMode=car
 * Returns road geometry (services/routeService.js says from whom).
 */
router.get("/route", routeLimiter, async (req, res) => {
    try {
        const route = await getRoute({
            points: parseRoutePoints(req.query),
            overview: req.query.overview || "full",
            vehicleMode: req.query.vehicleMode || req.query.vehicle_mode || "car",
            // Customers' and admins' maps ask again at every move of the technician. A technician's own map asks
            // only when they left the route or turned back, and then needs a new one.
            moving: !signedInAs(req)?.startsWith("technician:"),
        });
        return res.json(route);
    } catch (error) {
        const normalized = normalizeRouteServiceError(error);
        return res.status(normalized.statusCode).json(normalized.payload);
    }
});

/**
 * GET /api/public/android-app/status
 * Whether the Android app can be downloaded now.
 */
router.get("/android-app/status", async (_req, res) => {
    try {
        const resolution = resolveAndroidApkPath();
        const apkPath = resolution?.apkPath;
        const fileName = apkPath ? DEFAULT_ANDROID_APK_FILE_NAME : null;
        const fileSize = Number(resolution?.stat?.size || 0) || null;
        const modifiedAt = toIsoOrNull(resolution?.stat?.mtime || null);
        console.info("[Android APK Status] Path resolution summary.", {
            resolvedPath: apkPath || null,
            exists: Boolean(apkPath),
            source: resolution?.source || null,
            cwd: process.cwd(),
        });

        if (apkPath) {
            console.info("[Android APK Status] APK found.", {
                apkPath,
                source: resolution?.source || null,
                releaseDir: resolution?.releaseDir || null,
                cwd: process.cwd(),
            });
        } else {
            console.warn("[Android APK Status] APK not found.", {
                cwd: process.cwd(),
                backendRoot: BACKEND_ROOT,
                checks: resolution?.checks || [],
            });
        }

        return res.json({
            available: Boolean(apkPath),
            fileName,
            fileSize,
            modifiedAt,
            downloadUrl: "/api/public/android-app/download",
            error: apkPath ? null : ANDROID_APK_MISSING,
        });
    } catch (error) {
        console.error("[Android APK Status] Error:", error);
        return res.status(500).json({ error: "Failed to resolve Android app package status." });
    }
});

/** Whether the website's Download button would give someone the app right now, for the admin's App installs page. */
export async function getAndroidDownloadState({ env = process.env, releaseService = androidReleaseService, resolve = resolveAndroidApkPath } = {}) {
    if (env.ANDROID_RELEASE_DOWNLOADS_ENABLED === 'true') {
        const result = await releaseService.getRelease({ purpose: 'website' });
        return result.state === 'ready' ? { state: 'ready', version: result.release.versionName ?? null } : { state: 'unavailable', reason: 'no_release' };
    }
    return resolve()?.apkPath ? { state: 'ready', version: null } : { state: 'unavailable', reason: 'no_file' };
}

export async function handleAndroidApkDownload(req, res, { headOnly = false, analytics = appAnalyticsService, releaseService = androidReleaseService, releaseFetch = globalThis.fetch } = {}) {
    try {
        if (process.env.ANDROID_RELEASE_DOWNLOADS_ENABLED === 'true') {
            const result = await releaseService.getRelease({ purpose: 'website' });
            if (result.state !== 'ready') {
                res.set('Cache-Control', 'no-store');
                return headOnly ? res.status(503).end() : res.status(503).json({ error: 'Android app package temporarily unavailable' });
            }
            return await streamAndroidRelease(req, res, {
                release: result.release, headOnly, fetch: releaseFetch,
                onAccepted: () => recordAcceptedApkDownload({ req, res, releaseKey: `android-v${result.release.versionCode}:${result.release.sha256}`, enqueue: analytics.enqueueDownload }),
            });
        }
        const resolution = resolveAndroidApkPath();
        const apkPath = resolution?.apkPath;
        console.info("[Android APK Download] Path resolution summary.", {
            resolvedPath: apkPath || null,
            exists: Boolean(apkPath),
            source: resolution?.source || null,
            cwd: process.cwd(),
        });
        if (!apkPath) {
            console.warn("[Android APK Download] APK not found.", {
                cwd: process.cwd(),
                backendRoot: BACKEND_ROOT,
                checks: resolution?.checks || [],
            });
            if (headOnly) {
                return res.status(404).end();
            }
            return res.status(404).json({
                error: ANDROID_APK_MISSING,
            });
        }

        const fileName = DEFAULT_ANDROID_APK_FILE_NAME;
        setAndroidApkHeaders(res, fileName, resolution?.stat?.size);

        if (headOnly) {
            console.info("[Android APK Download] HEAD resolved.", {
                apkPath,
                source: resolution?.source || null,
                releaseDir: resolution?.releaseDir || null,
                cwd: process.cwd(),
            });
            return res.status(200).end();
        }

        console.info("[Android APK Download] Serving APK.", {
            apkPath,
            source: resolution?.source || null,
            releaseDir: resolution?.releaseDir || null,
            cwd: process.cwd(),
        });

        return res.download(apkPath, fileName, (error) => {
            if (!error) { recordAcceptedApkDownload({req,res,releaseKey:`${fileName}:${resolution.stat.size}:${Math.round(resolution.stat.mtimeMs)}`,enqueue:analytics.enqueueDownload}); return; }
            console.error("[Android APK Download] Stream error:", error);
            if (!res.headersSent) {
                res.status(500).json({ error: "Failed to download Android app package." });
            }
        });
    } catch (error) {
        console.error("[Android APK Download] Error:", error);
        return res.status(500).json({ error: "Failed to prepare Android app download." });
    }
}

/**
 * HEAD /api/public/android-app/download
 * Check whether Android APK is available for download.
 */
router.head("/android-app/download", async (req, res) => {
    return handleAndroidApkDownload(req, res, { headOnly: true });
});

/**
 * GET /api/public/android-app/download
 * Download latest Android APK from release output folder.
 */
router.get("/android-app/download", async (req, res) => {
    return handleAndroidApkDownload(req, res, { headOnly: false });
});

export default router;

import { recordId } from "../models/identifiers.js";
import { normalizeTechnicianPricingEntries } from "../models/technicianPricing.js";
import { createShortCache } from "../utils/shortCache.js";
import { getPlatformPricingConfig } from "./platformPricing.js";
import { roughly, toPublicNearbyTechnician } from "./publicTechnician.js";
import { canonicalizeServiceDomain, canonicalizeVehicleFamily, isEmergencyService, isOpenToAllService } from "./serviceNormalization.js";
import { indexTechnicianPricingRows, resolveTechnicianDisplayPrice } from "./technicianPriceDisplay.js";
import { technicianRangeKm } from "./technicianRange.js";
import { nearbyTechnicianSql } from "./technicianSearch.js";
import { evaluateVehicleServiceSupport, getVehicleServicePolicy } from "./vehicleServiceCompatibility.js";

// The technicians a customer sees around a place (GET /api/technicians/nearby).
//
// Every waiting customer's app asks this again and again, so the work is kept small: the database
// picks the technicians whose range reaches the place, prices and reviews are read only for the
// nearest that fit, and one answer serves everyone asking the same thing for a few seconds.

const READ_LIMIT = 400; // nearest technicians read before the service and vehicle are checked
const SHOW_LIMIT = 60; // nearest that fit: enough for the map and the list
const CACHE_MS = Math.max(0, Number(process.env.NEARBY_CACHE_MS ?? 10_000));
// Until there are reviews a technician is ranked as an average one, not as a perfect one.
const UNRATED_RANK = 4.5;

const COLUMNS = `id, name, status, service_type, specialties, vehicle_types, experience, rating, jobs_completed,
  latitude, longitude, service_area_range, service_costs, documents, is_active, is_available, admin_hidden`;
const PRICE_COLUMNS = `technician_id, service_domain, vehicle_type, visit_charge, service_charge, extra_km_charge,
  labour_min, labour_max, delivery_charge, price_2w_min, price_2w_max, price_4w_min, price_4w_max,
  base_price, free_km, per_km_price, night_charge, night_type, metadata`;

const cache = createShortCache({ ttlMs: CACHE_MS });

const json = (value, fallback) => {
  if (value == null) return fallback;
  try { return (typeof value === "string" ? JSON.parse(value) : value) ?? fallback; } catch { return fallback; }
};

export function distanceKm(a, b) {
  const rad = Math.PI / 180;
  const h = Math.sin(((b.lat - a.lat) * rad) / 2) ** 2 +
    Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(((b.lng - a.lng) * rad) / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
}

/** What the customer asked for, in the terms the rules use. */
export function nearbyRequest(query = {}) {
  const vehicleType = String(query.vehicle_type || query.vehicleType || "").toLowerCase();
  const serviceType = canonicalizeServiceDomain(String(query.service_type || "").toLowerCase().replace(/^(car|bike|ev|commercial)-/i, ""));
  const request = {
    service_type: serviceType,
    vehicle_type: vehicleType,
    vehicle_subtype: query.vehicle_subtype ?? query.vehicleSubtype,
    vehicle_brand: query.vehicle_brand ?? query.vehicleBrand,
    request_details_json: query.details ?? query.request_details_json,
  };
  const policy = getVehicleServicePolicy(request);
  request.vehicle_subtype = policy.subtype ?? request.vehicle_subtype;
  return { request, policy, serviceType, vehicleFamily: canonicalizeVehicleFamily(vehicleType) };
}

function offersService(technician, serviceType) {
  if (!serviceType || serviceType === "all" || isOpenToAllService(serviceType)) return true;
  const specialties = technician.specialties.map((item) => canonicalizeServiceDomain(String(item)));
  return specialties.some((item) => item.includes(serviceType) || serviceType.includes(item)) ||
    canonicalizeServiceDomain(technician.service_type || "").includes(serviceType);
}

function takesVehicle(technician, { vehicleFamily, policy, serviceType }) {
  if (!vehicleFamily || isEmergencyService(serviceType)) return true;
  const supported = Object.entries(technician.vehicle_types).filter(([, on]) => Boolean(on)).map(([key]) => canonicalizeVehicleFamily(key));
  return supported.length === 0 || supported.some((family) => policy.allowedFamilies.includes(family));
}

async function search(pool, point, wanted) {
  const near = nearbyTechnicianSql(point);
  const [rows] = await pool.query(
    `SELECT ${COLUMNS} FROM technicians WHERE ${near.where} ORDER BY ${near.nearestFirst} LIMIT ${READ_LIMIT}`,
    [...near.values, ...near.nearestValues]
  );
  const fitting = [];
  for (const row of rows) {
    if (row.admin_hidden != null && Boolean(Number(row.admin_hidden))) continue;
    // Without a location nobody knows how far away they are.
    if (row.latitude == null || row.longitude == null) continue;
    const position = { lat: Number(row.latitude), lng: Number(row.longitude) };
    const distance = distanceKm(point, position);
    if (!(distance <= technicianRangeKm(row))) continue;
    const specialties = json(row.specialties, []);
    const vehicleTypes = json(row.vehicle_types, {});
    const technician = {
      ...row,
      id: String(row.id),
      specialties: Array.isArray(specialties) ? specialties : [],
      vehicle_types: vehicleTypes && typeof vehicleTypes === "object" ? vehicleTypes : {},
      documents: json(row.documents, {}),
      verification_status: "verified",
      latitude: position.lat,
      longitude: position.lng,
      // Measured to the position people may see (about 1 km), so the distance, the order and the
      // score don't tell more about where the technician is than the position itself.
      distance: Number(distanceKm(point, { lat: roughly(position.lat), lng: roughly(position.lng) }).toFixed(2)),
    };
    if (offersService(technician, wanted.serviceType) && takesVehicle(technician, wanted)) fitting.push(technician);
  }
  const nearest = fitting.sort((a, b) => a.distance - b.distance).slice(0, SHOW_LIMIT);
  if (!nearest.length) return [];

  const ids = nearest.map((technician) => recordId(technician.id));
  const marks = ids.map(() => "?").join(", ");
  const [[priceRows], [reviewRows], { currency }] = await Promise.all([
    pool.query(`SELECT ${PRICE_COLUMNS} FROM technician_services WHERE technician_id IN (${marks})`, ids),
    pool.query(`SELECT technician_id, COUNT(*) AS reviews FROM reviews WHERE technician_id IN (${marks}) GROUP BY technician_id`, ids),
    getPlatformPricingConfig(),
  ]);
  const prices = indexTechnicianPricingRows(priceRows);
  const reviews = new Map(reviewRows.map((row) => [recordId(row.technician_id), Number(row.reviews)]));
  const { request, policy, serviceType, vehicleFamily } = wanted;
  const checkEv = !isOpenToAllService(serviceType) && (policy.family === "ev" || policy.invalidCode);

  return nearest
    .map((technician) => {
      const stored = prices.get(recordId(technician.id)) || [];
      const service_pricing_rows = stored.length
        ? stored
        : normalizeTechnicianPricingEntries(json(technician.service_costs, {}), { preserveInvalid: true });
      const price = resolveTechnicianDisplayPrice(service_pricing_rows, {
        serviceType,
        vehicleType: vehicleFamily,
        vehicleSubtype: request.vehicle_subtype,
        requestDetails: request.request_details_json,
        vehicleBrand: request.vehicle_brand,
      })?.price ?? null;
      const reviews_count = reviews.get(recordId(technician.id)) || 0;
      const rank = reviews_count > 0 ? Number(technician.rating) || UNRATED_RANK : UNRATED_RANK;
      return {
        ...technician, service_pricing_rows, price, base_price: price, currency: currency || "INR", reviews_count,
        score: rank * 20 - technician.distance * 2 + Number(technician.jobs_completed || 0) * 0.5,
      };
    })
    .filter((technician) => !checkEv || (technician.price != null && evaluateVehicleServiceSupport(request, technician).eligible))
    .sort((a, b) => b.score - a.score)
    .map((technician, index) => toPublicNearbyTechnician({ ...technician, aiRecommended: index < 2 }));
}

/** `query` is the request's query string; the point is a checked { lat, lng }. */
export function findNearbyTechnicians(pool, point, query) {
  const wanted = nearbyRequest(query);
  // About 100 m: close enough to share an answer.
  const key = JSON.stringify([point.lat.toFixed(3), point.lng.toFixed(3), wanted.request]).slice(0, 2000);
  return cache.get(key, () => search(pool, point, wanted));
}

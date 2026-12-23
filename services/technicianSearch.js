import { MAX_TECHNICIAN_RANGE_KM, DEFAULT_TECHNICIAN_RANGE_KM } from "./technicianRange.js";

// Which technicians are close enough to a place, asked of the database instead of reading every
// technician in India. The answer can hold a few just outside the range (the box is a little larger
// than the circle); the caller still checks the exact distance.
//
// idx_technicians_nearby (status, is_active, latitude, longitude) serves this.

const KM_PER_DEGREE = 110.5; // a little less than the shortest degree, so the box is never too small
const OWN_RANGE = `(CASE WHEN service_area_range > 0 THEN LEAST(service_area_range, ${MAX_TECHNICIAN_RANGE_KM}) ELSE ${DEFAULT_TECHNICIAN_RANGE_KM} END)`;

/** SQL conditions and values: approved, active, with a location, and within their own range of the point. */
export function nearbyTechnicianSql({ lat, lng }, { maxKm = MAX_TECHNICIAN_RANGE_KM, freeOnly = false } = {}) {
  const km = Math.min(MAX_TECHNICIAN_RANGE_KM, Number(maxKm) > 0 ? Number(maxKm) : MAX_TECHNICIAN_RANGE_KM);
  const latSpan = km / KM_PER_DEGREE;
  const lngKm = KM_PER_DEGREE * Math.cos((Math.min(89, Math.abs(lat) + latSpan) * Math.PI) / 180);
  const lngSpan = km / lngKm;
  return {
    where: `status = 'approved' AND is_active = TRUE${freeOnly ? " AND is_available = TRUE AND current_job_id IS NULL" : ""}
      AND latitude BETWEEN ? AND ? AND longitude BETWEEN ? AND ?
      AND ABS(latitude - ?) * ${KM_PER_DEGREE} <= ${OWN_RANGE} AND ABS(longitude - ?) * ${lngKm.toFixed(4)} <= ${OWN_RANGE}`,
    values: [lat - latSpan, lat + latSpan, lng - lngSpan, lng + lngSpan, lat, lng],
    nearestFirst: `POW((latitude - ?) * ${KM_PER_DEGREE}, 2) + POW((longitude - ?) * ${lngKm.toFixed(4)}, 2)`,
    nearestValues: [lat, lng],
  };
}

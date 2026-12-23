// How far a technician travels for a job. Sign-up and the coverage map use 10 km when none is set;
// dispatch used to treat a missing or 0 range as "no limit", so a cleared profile field brought
// offers from anywhere.
export const DEFAULT_TECHNICIAN_RANGE_KM = 10;
export const MIN_TECHNICIAN_RANGE_KM = 1;
export const MAX_TECHNICIAN_RANGE_KM = 200;

export function technicianRangeKm(technician) {
  const range = Number(technician?.service_area_range);
  return Number.isFinite(range) && range > 0 ? Math.min(range, MAX_TECHNICIAN_RANGE_KM) : DEFAULT_TECHNICIAN_RANGE_KM;
}

/** A range a technician may save: whole or decimal km within the limits, else null. */
export function parseTechnicianRangeKm(value) {
  if (value === null || value === "" || typeof value === "boolean") return null;
  const range = Number(value);
  return Number.isFinite(range) && range >= MIN_TECHNICIAN_RANGE_KM && range <= MAX_TECHNICIAN_RANGE_KM ? range : null;
}

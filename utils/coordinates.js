// One check for every map point a customer or technician sends (launch checklist #17).
//
// A point must be two real numbers inside the area ResQNow serves. Empty values, text,
// 0,0 (where Number(null) used to put a missing location) and impossible values are
// refused, so a booking never searches for technicians in the ocean.
//
// The service area is India's bounding box. Serving another country is a change here.
export const SERVICE_AREA = Object.freeze({ minLat: 6, maxLat: 37.5, minLng: 68, maxLng: 97.5 });

export const PICKUP_LOCATION_ERROR = "Please pick your location on the map.";
export const DROP_LOCATION_ERROR = "Please pick the drop location on the map.";

function toCoordinate(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string") return null; // null, undefined, booleans, arrays, objects
  const text = value.trim();
  if (!text || !/^[-+]?(\d+\.?\d*|\.\d+)$/.test(text)) return null;
  const parsed = Number(text);
  return Number.isFinite(parsed) ? parsed : null;
}

/** { lat, lng } for a point inside the service area, otherwise null. */
export function parseServicePoint(lat, lng, area = SERVICE_AREA) {
  const parsedLat = toCoordinate(lat);
  const parsedLng = toCoordinate(lng);
  if (parsedLat == null || parsedLng == null) return null;
  if (parsedLat < area.minLat || parsedLat > area.maxLat) return null;
  if (parsedLng < area.minLng || parsedLng > area.maxLng) return null;
  return { lat: parsedLat, lng: parsedLng };
}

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

// India's coast as [latitude, longitude] pairs from south to north. Between two pairs the coast is
// taken as a straight line, and COAST_MARGIN (about 25 km) on top keeps every beach, harbour and
// river mouth in. Points beyond that are in the sea, where no technician can go.
const COAST_MARGIN = 0.25;
const WEST_COAST = [[8, 77.5], [8.4, 76.95], [8.9, 76.55], [9.5, 76.3], [10.5, 76], [11.25, 75.75], [11.9, 75.35], [12.9, 74.8], [14, 74.5], [14.8, 74.1],
  [15.5, 73.75], [16.05, 73.45], [17, 73.25], [18, 72.95], [18.9, 72.78], [20, 72.7], [20.65, 72.7]];
// North of 20.65 the west coast is Gujarat's: Diu, Veraval, Porbandar, Dwarka, then Kutch.
const GUJARAT_COAST = [[20.65, 70.85], [20.9, 70.35], [21.65, 69.55], [22.25, 68.9], [23, 68.4], [23.7, 68]];
const EAST_COAST = [[8, 77.65], [8.5, 78.15], [8.8, 78.25], [9.15, 79.45], [9.4, 79.45], [10.3, 79.9], [11.9, 79.87], [13.1, 80.35], [14.5, 80.2], [15.5, 80.3], [15.7, 80.95],
  [16.2, 81.3], [16.35, 81.75], [16.7, 82.35], [17, 82.4], [17.7, 83.35], [18.35, 84.15], [19.25, 84.95], [19.8, 85.9], [20.25, 86.75], [20.8, 87.1], [21.4, 87.4], [21.5, 89.2]];
const ISLANDS = [
  { minLat: 8, maxLat: 12.6, minLng: 71.6, maxLng: 74.1 }, // Lakshadweep
  { minLat: 6.5, maxLat: 13.8, minLng: 92, maxLng: 94.2 }, // Andaman and Nicobar
];

function coastAt(coast, lat) {
  const next = coast.findIndex(([at]) => at >= lat);
  if (next === -1) return null;
  if (next === 0) return coast[0][1];
  const [lowLat, lowLng] = coast[next - 1];
  const [highLat, highLng] = coast[next];
  return lowLng + ((lat - lowLat) / (highLat - lowLat)) * (highLng - lowLng);
}

/** True for a point that is clearly in the sea around India (or in Sri Lanka). */
export function isInTheSea(lat, lng) {
  if (ISLANDS.some((box) => lat >= box.minLat && lat <= box.maxLat && lng >= box.minLng && lng <= box.maxLng)) return false;
  if (lat < 8 - COAST_MARGIN) return true;
  const west = coastAt(lat < 20.65 ? WEST_COAST : GUJARAT_COAST, lat);
  const east = coastAt(EAST_COAST, lat);
  return (west !== null && lng < west - COAST_MARGIN) || (east !== null && lng > east + COAST_MARGIN);
}

/** { lat, lng } for a point on land inside the service area, otherwise null. */
export function parseServicePoint(lat, lng, area = SERVICE_AREA) {
  const parsedLat = toCoordinate(lat);
  const parsedLng = toCoordinate(lng);
  if (parsedLat == null || parsedLng == null) return null;
  if (parsedLat < area.minLat || parsedLat > area.maxLat) return null;
  if (parsedLng < area.minLng || parsedLng > area.maxLng) return null;
  if (isInTheSea(parsedLat, parsedLng)) return null;
  return { lat: parsedLat, lng: parsedLng };
}

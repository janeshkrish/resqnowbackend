import axios from "axios";
import { englishOnly } from "./tomtomPlaces.js";
import { isPublicServer, mapSharing, userAgent } from "./mapSharing.js";
import { mayAskTomTom } from "./tomtomBudget.js";

const DEFAULT_PROVIDER = "nominatim";
const DEFAULT_COUNTRY_CODES = "in";
const DEFAULT_LIMIT = 6;
const MAX_LIMIT = 8;
// Streets and shops hardly change: an answer is kept for three days. Google allows no such keeping, and an
// answer without results, or without the pincode it should have, is soon asked for again.
const CACHE_TTL_MS = Math.max(30_000, Number(process.env.LOCATION_CACHE_TTL_MS || 3 * 24 * 60 * 60 * 1000));
const SHORT_TTL_MS = Math.min(CACHE_TTL_MS, 10 * 60 * 1000);
// From the server that stood in for a better one.
const STAND_IN_TTL_MS = Math.min(CACHE_TTL_MS, 60 * 60 * 1000);
const PROVIDER_TIMEOUT_MS = Math.max(1500, Number(process.env.LOCATION_PROVIDER_TIMEOUT_MS || 6500));
const PROVIDER_RETRY_ATTEMPTS = Math.max(1, Math.min(3, Number(process.env.LOCATION_PROVIDER_RETRY_ATTEMPTS || 2)));
const PROVIDER_RETRY_DELAY_MS = Math.max(100, Number(process.env.LOCATION_PROVIDER_RETRY_DELAY_MS || 250));
const USER_AGENT = userAgent();

class LocationProviderError extends Error {
  constructor(message, statusCode = 502, code = "location_provider_error") {
    super(message);
    this.name = "LocationProviderError";
    this.statusCode = statusCode;
    this.code = code;
  }
}

const tomtomKey = () => String(process.env.TOMTOM_API_KEY || "").trim();

function normalizeProviderName(value) {
  const provider = String(value || process.env.LOCATION_SEARCH_PROVIDER || DEFAULT_PROVIDER).trim().toLowerCase();
  if (["nominatim", "photon", "pelias", "tomtom", "google"].includes(provider)) return provider;
  return DEFAULT_PROVIDER;
}

function toFiniteCoordinate(value, label, min, max) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) {
    throw new LocationProviderError(`${label} is invalid.`, 400, "invalid_coordinate");
  }
  return Number(parsed.toFixed(8));
}

function normalizeLimit(value) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) return DEFAULT_LIMIT;
  return Math.min(MAX_LIMIT, parsed);
}

function normalizeQuery(value) {
  const query = String(value || "").replace(/\s+/g, " ").trim();
  if (query.length < 2) {
    throw new LocationProviderError("Search query must be at least 2 characters.", 400, "invalid_query");
  }
  if (query.length > 160) {
    throw new LocationProviderError("Search query is too long.", 400, "invalid_query");
  }
  return query;
}

function roundBias(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Number(parsed.toFixed(3)) : null;
}

function parseCoordinatePair(rawLat, rawLng) {
  const lat = Number(rawLat);
  const lng = Number(rawLng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  return { lat: Number(lat.toFixed(8)), lng: Number(lng.toFixed(8)) };
}

function firstPresent(...values) {
  for (const value of values) {
    const normalized = String(value || "").trim();
    if (normalized) return normalized;
  }
  return "";
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRetryableProviderError(error) {
  const status = Number(error?.response?.status);
  return !status || status === 429 || status >= 500;
}

async function withProviderRetry(operation, label) {
  let lastError = null;
  for (let attempt = 1; attempt <= PROVIDER_RETRY_ATTEMPTS; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      lastError = error;
      if (attempt >= PROVIDER_RETRY_ATTEMPTS || !isRetryableProviderError(error)) break;
      await sleep(PROVIDER_RETRY_DELAY_MS * attempt);
    }
  }
  console.warn(`[Location Provider] ${label} failed after retry:`, lastError?.message || lastError);
  throw lastError;
}

function normalizeNominatimResult(entry) {
  const coordinate = parseCoordinatePair(entry?.lat, entry?.lon);
  if (!coordinate) return null;
  const address = entry?.address && typeof entry.address === "object" ? entry.address : {};
  const name = firstPresent(
    entry?.namedetails?.name,
    entry?.name,
    address.amenity,
    address.shop,
    address.mall,
    address.aeroway,
    address.road,
    address.suburb,
    address.city,
    address.town
  );
  const label = firstPresent(entry?.display_name, name);
  if (!label) return null;

  return {
    id: String(entry?.place_id ?? `${coordinate.lat},${coordinate.lng}`),
    label,
    name: name || label.split(",")[0],
    address: label,
    lat: coordinate.lat,
    lng: coordinate.lng,
    category: firstPresent(entry?.class, entry?.type),
    provider: "nominatim",
    importance: Number.isFinite(Number(entry?.importance)) ? Number(entry.importance) : null,
    raw: {
      place_id: entry?.place_id ?? null,
      osm_type: entry?.osm_type ?? null,
      osm_id: entry?.osm_id ?? null,
      type: entry?.type ?? null,
      class: entry?.class ?? null,
      address,
    },
  };
}

function normalizePhotonResult(feature) {
  const coordinates = feature?.geometry?.coordinates;
  if (!Array.isArray(coordinates) || coordinates.length < 2) return null;
  const coordinate = parseCoordinatePair(coordinates[1], coordinates[0]);
  if (!coordinate) return null;
  const props = feature?.properties || {};
  const locality = firstPresent(props.city, props.town, props.village, props.district, props.state, props.country);
  const name = firstPresent(props.name, props.street, props.osm_value);
  const label = [name, locality, props.country].filter(Boolean).join(", ");
  if (!label) return null;
  return {
    id: String(props.osm_id ?? props.gid ?? `${coordinate.lat},${coordinate.lng}`),
    label,
    name: name || label.split(",")[0],
    address: label,
    lat: coordinate.lat,
    lng: coordinate.lng,
    category: firstPresent(props.osm_key, props.osm_value),
    provider: "photon",
    importance: null,
    raw: props,
  };
}

function normalizePeliasResult(feature) {
  const coordinates = feature?.geometry?.coordinates;
  if (!Array.isArray(coordinates) || coordinates.length < 2) return null;
  const coordinate = parseCoordinatePair(coordinates[1], coordinates[0]);
  if (!coordinate) return null;
  const props = feature?.properties || {};
  const label = firstPresent(props.label, props.name);
  if (!label) return null;
  return {
    id: String(props.gid ?? `${coordinate.lat},${coordinate.lng}`),
    label,
    name: firstPresent(props.name, label.split(",")[0]),
    address: label,
    lat: coordinate.lat,
    lng: coordinate.lng,
    category: firstPresent(props.layer, props.source),
    provider: "pelias",
    importance: Number.isFinite(Number(props.confidence)) ? Number(props.confidence) : null,
    raw: props,
  };
}

/** One TomTom search answer as a place, with names and addresses kept in English. */
export function normalizeTomTomResult(entry) {
  const coordinate = parseCoordinatePair(entry?.position?.lat, entry?.position?.lon);
  if (!coordinate) return null;
  const address = englishOnly(entry?.address?.freeformAddress) || "";
  const name = firstPresent(englishOnly(entry?.poi?.name), address.split(",")[0]);
  if (!name) return null;
  const label = address && !address.toLowerCase().startsWith(name.toLowerCase()) ? `${name}, ${address}` : address || name;
  return {
    id: String(entry?.id ?? `${coordinate.lat},${coordinate.lng}`),
    label,
    name,
    address: address || label,
    lat: coordinate.lat,
    lng: coordinate.lng,
    category: firstPresent(entry?.poi?.categories?.[0], entry?.type) || null,
    provider: "tomtom",
    importance: Number.isFinite(Number(entry?.score)) ? Number(entry.score) : null,
    // TomTom says how far each place is from the point the search was made near.
    ...(entry?.dist != null && Number.isFinite(Number(entry.dist)) ? { distanceMeters: Math.round(Number(entry.dist)) } : {}),
  };
}

function getCountryCodes() {
  return String(process.env.LOCATION_SEARCH_COUNTRY_CODES || DEFAULT_COUNTRY_CODES).trim();
}

function getViewbox() {
  return String(process.env.LOCATION_SEARCH_VIEWBOX || "").trim();
}

/** One request to a server with OpenStreetMap's data. A public one gets one request a second from all of us, and is left alone when it refuses. */
async function askOpenServer({ name, label, url, params, maxWaitMs, alongside = () => null }) {
  const shared = isPublicServer(url);
  if (shared && !(await mapSharing().turn(name, { maxWaitMs }))) throw new Error(`${label} has to wait`);
  const ask = async () => {
    const reply = await axios.get(url, {
      timeout: PROVIDER_TIMEOUT_MS,
      params,
      headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
      validateStatus: () => true,
    });
    if (reply.status !== 200) throw Object.assign(new Error(`${label} failed (${reply.status})`), { response: { status: reply.status } });
    return reply;
  };
  const asking = !shared ? withProviderRetry(ask, label) : ask().catch(async (error) => {
    const status = error?.response?.status;
    if (status === 403 || isRetryableProviderError(error)) await mapSharing().rest(name, status || "no answer");
    throw error;
  });
  return Promise.all([asking, alongside()]);
}

async function searchWithNominatim({ query, limit, lat, lng, viewbox: areaViewbox, bounded }) {
  const baseUrl = String(process.env.NOMINATIM_BASE_URL || "https://nominatim.openstreetmap.org").replace(/\/+$/, "");
  // A caller can limit one search to an area; otherwise the configured viewbox applies.
  const viewbox = areaViewbox || getViewbox();
  const params = {
    q: query,
    format: "jsonv2",
    addressdetails: 1,
    namedetails: 1,
    dedupe: 1,
    limit,
    countrycodes: getCountryCodes(),
  };
  if (viewbox) {
    params.viewbox = viewbox;
    params.bounded = (areaViewbox ? bounded : Number(process.env.LOCATION_SEARCH_BOUNDED || 0)) ? 1 : 0;
  }
  if (lat != null && lng != null) {
    params.lat = lat;
    params.lon = lng;
  }

  const [response] = await askOpenServer({ name: "public Nominatim", label: "nominatim search", url: `${baseUrl}/search`, params });
  return (Array.isArray(response.data) ? response.data : [])
    .map(normalizeNominatimResult)
    .filter(Boolean);
}

async function searchWithPhoton({ query, limit, lat, lng }) {
  const baseUrl = String(process.env.PHOTON_BASE_URL || "https://photon.komoot.io").replace(/\/+$/, "");
  const params = { q: query, limit };
  if (lat != null && lng != null) {
    params.lat = lat;
    params.lon = lng;
  }
  const [response] = await askOpenServer({ name: "public Photon", label: "photon search", url: `${baseUrl}/api`, params });
  return (Array.isArray(response.data?.features) ? response.data.features : [])
    .map(normalizePhotonResult)
    .filter(Boolean);
}

async function searchWithPelias({ query, limit, lat, lng }) {
  const baseUrl = String(process.env.PELIAS_BASE_URL || "").replace(/\/+$/, "");
  if (!baseUrl) {
    throw new LocationProviderError("Pelias provider is not configured.", 503, "provider_not_configured");
  }
  const params = { text: query, size: limit };
  if (lat != null && lng != null) {
    params["focus.point.lat"] = lat;
    params["focus.point.lon"] = lng;
  }
  const response = await withProviderRetry(() => axios.get(`${baseUrl}/v1/search`, {
    timeout: PROVIDER_TIMEOUT_MS,
    params,
    headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
  }), "pelias search");
  return (Array.isArray(response.data?.features) ? response.data.features : [])
    .map(normalizePeliasResult)
    .filter(Boolean);
}

const GOOGLE_PLACES_URL = "https://places.googleapis.com/v1/places:searchText";
// One Text Search gives each shop's name, address and position together, so a search is one
// billed request, with no Place Details call after it. Only these fields are asked for.
const GOOGLE_PLACE_FIELDS = "places.id,places.displayName,places.formattedAddress,places.location,places.primaryTypeDisplayName";

function metresBetween(from, to) {
  const rad = (degrees) => (degrees * Math.PI) / 180;
  const dLat = rad(to.lat - from.lat);
  const dLng = rad(to.lng - from.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(from.lat)) * Math.cos(rad(to.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * 6371000 * Math.asin(Math.sqrt(h));
}

/** One Google Places answer as a place, with how far it is from where the search was made. */
export function normalizeGooglePlace(place, from = null) {
  const coordinate = parseCoordinatePair(place?.location?.latitude, place?.location?.longitude);
  if (!coordinate) return null;
  const name = String(place?.displayName?.text || "").trim();
  const address = String(place?.formattedAddress || "").replace(/,\s*India$/i, "").trim();
  if (!name && !address) return null;
  const shownName = name || address.split(",")[0];
  const label = address && !address.toLowerCase().startsWith(shownName.toLowerCase()) ? `${shownName}, ${address}` : address || shownName;
  return {
    id: String(place?.id || `${coordinate.lat},${coordinate.lng}`),
    label,
    name: shownName,
    address: address || label,
    lat: coordinate.lat,
    lng: coordinate.lng,
    category: String(place?.primaryTypeDisplayName?.text || "").trim() || null,
    provider: "google",
    importance: null,
    ...(from ? { distanceMeters: Math.round(metresBetween(from, coordinate)) } : {}),
  };
}

/** Shops and places by name, the way Google Maps finds them, near lat/lng when given. */
async function searchWithGoogle({ query, limit, lat, lng, nearKm }) {
  const apiKey = String(process.env.GOOGLE_PLACES_API_KEY || "").trim();
  if (!apiKey) {
    throw new LocationProviderError("Google place search is not configured.", 503, "provider_not_configured");
  }
  const from = lat != null && lng != null ? { lat, lng } : null;
  const body = { textQuery: query, regionCode: "IN", languageCode: "en", pageSize: Math.min(limit, 20) };
  if (from) {
    // Google allows a 50 km bias circle at most: nearby shops rank first, others still come.
    body.locationBias = { circle: { center: { latitude: from.lat, longitude: from.lng }, radius: Math.min((nearKm || 50) * 1000, 50000) } };
  }
  // Statuses are turned into plain errors here, so the key never reaches a log.
  const response = await withProviderRetry(async () => {
    let reply;
    try {
      reply = await axios.post(GOOGLE_PLACES_URL, body, {
        timeout: PROVIDER_TIMEOUT_MS,
        headers: { "Content-Type": "application/json", "X-Goog-Api-Key": apiKey, "X-Goog-FieldMask": GOOGLE_PLACE_FIELDS },
        validateStatus: () => true,
      });
    } catch (error) {
      throw new Error(error?.code === "ECONNABORTED" ? "Google place search timed out" : "Google place search could not be reached");
    }
    if (reply.status !== 200) throw Object.assign(new Error(`Google place search failed (${reply.status})`), { response: { status: reply.status } });
    return reply;
  }, "google search");
  return (Array.isArray(response.data?.places) ? response.data.places : [])
    .map((place) => normalizeGooglePlace(place, from))
    .filter(Boolean);
}

/** "near" in km: places within that distance of lat/lng are listed first, then the rest of India. */
function normalizeNearKm(value) {
  const km = Number(value);
  return Number.isFinite(km) && km > 0 ? Math.min(Math.round(km), 200) : undefined;
}

async function searchWithTomTom({ query, limit, lat, lng, nearKm }) {
  const apiKey = String(process.env.TOMTOM_API_KEY || "").trim();
  if (!apiKey) {
    throw new LocationProviderError("TomTom search is not configured.", 503, "provider_not_configured");
  }
  const baseUrl = String(process.env.TOMTOM_SEARCH_BASE_URL || "https://api.tomtom.com").replace(/\/+$/, "");
  const params = { key: apiKey, typeahead: true, limit, countrySet: "IN", language: "en-GB", view: "IN" };
  if (lat != null && lng != null) {
    params.lat = lat;
    params.lon = lng;
  }
  const near = nearKm && lat != null && lng != null;
  // A shop name is often matched by places far away first ("MS" reads as "Middle School"), so a
  // search made near a point also asks for matches within nearKm, and lists those first.
  const [nearby, anywhere] = await Promise.all([
    near ? askTomTom(baseUrl, query, { ...params, radius: nearKm * 1000 }) : [],
    askTomTom(baseUrl, query, params),
  ]);
  const seen = new Set();
  const places = [...nearby, ...anywhere].filter((place) => !seen.has(place.id) && seen.add(place.id));
  // TomTom also answers with loose look-alikes ("towing" finds "TNG Lodge" and "Tangy Cuisines"),
  // so a shop search keeps only places whose name or address has every word that was typed.
  return near ? places.filter((place) => hasEveryWord(place, query)) : places;
}

/** Every typed word starts a word in the place's name or address ("ms tow" matches "MS Towing"). */
export function hasEveryWord(place, query) {
  const words = (text) => String(text || "").toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const said = words(`${place?.name || ""} ${place?.address || ""}`);
  return words(query).every((typed) => said.some((word) => word.startsWith(typed)));
}

/**
 * An address from TomTom's Geocoding API. Its free amount is eight times that of the place search above, so
 * it answers the searches that did not ask for TomTom; it does not know shops and buildings by name.
 */
async function geocodeWithTomTom({ query, limit, lat, lng }) {
  const baseUrl = String(process.env.TOMTOM_SEARCH_BASE_URL || "https://api.tomtom.com").replace(/\/+$/, "");
  const params = { key: tomtomKey(), typeahead: true, limit, countrySet: "IN", language: "en-GB", view: "IN" };
  if (lat != null && lng != null) {
    params.lat = lat;
    params.lon = lng;
  }
  return askTomTom(baseUrl, query, params, "geocode");
}

async function askTomTom(baseUrl, query, params, api = "search") {
  // Statuses are turned into plain errors here, so the address with the key never reaches a log.
  const response = await withProviderRetry(async () => {
    if (!(await mayAskTomTom(api === "geocode" ? "geocoding" : "search"))) {
      throw Object.assign(new Error("TomTom search has used up its month"), { response: { status: 402 } });
    }
    let reply;
    try {
      reply = await axios.get(`${baseUrl}/search/2/${api}/${encodeURIComponent(query)}.json`, {
        timeout: PROVIDER_TIMEOUT_MS,
        params,
        headers: { Accept: "application/json" },
        validateStatus: () => true,
      });
    } catch (error) {
      throw new Error(error?.code === "ECONNABORTED" ? "TomTom search timed out" : "TomTom search could not be reached");
    }
    if (reply.status !== 200) throw Object.assign(new Error(`TomTom search failed (${reply.status})`), { response: { status: reply.status } });
    return reply;
  }, "tomtom search");
  return (Array.isArray(response.data?.results) ? response.data.results : [])
    .map(normalizeTomTomResult)
    .filter(Boolean);
}

const SEARCHES = {
  nominatim: searchWithNominatim,
  photon: searchWithPhoton,
  pelias: searchWithPelias,
  google: searchWithGoogle,
  tomtom: searchWithTomTom,
  tomtomAddress: geocodeWithTomTom,
};

/** Who is asked, in order: each public server and TomTom stand in for one another. */
function searchOrder(provider, viewbox) {
  const usual = normalizeProviderName("");
  if (provider === "tomtom") return tomtomKey() ? ["tomtom", ["photon", "pelias"].includes(usual) ? usual : "nominatim"] : ["tomtom"];
  // TomTom's address search cannot be kept to an area.
  if (!["nominatim", "photon"].includes(provider) || !tomtomKey() || viewbox) return [provider];
  const ownServer = String((provider === "photon" ? process.env.PHOTON_BASE_URL : process.env.NOMINATIM_BASE_URL) || "").trim();
  return ownServer && !isPublicServer(ownServer) ? [provider, "tomtomAddress"] : ["tomtomAddress", provider];
}

export async function searchLocations(input = {}) {
  const query = normalizeQuery(input.query ?? input.q);
  const limit = normalizeLimit(input.limit);
  const provider = normalizeProviderName(input.provider);
  const lat = roundBias(input.lat ?? input.latitude);
  const lng = roundBias(input.lng ?? input.lon ?? input.longitude);
  const viewbox = typeof input.viewbox === "string" && input.viewbox.trim() ? input.viewbox.trim() : undefined;
  const bounded = viewbox ? Boolean(input.bounded) : undefined;
  const nearKm = provider === "tomtom" || provider === "google" ? normalizeNearKm(input.near) : undefined;
  const payload = { query, limit, lat, lng, viewbox, bounded, nearKm };

  try {
    return await mapSharing().saved(`search:${JSON.stringify({ provider, ...payload, query: query.toLowerCase() })}`, async () => {
      let failure = null;
      let nothing = null;
      for (const [turn, source] of searchOrder(provider, viewbox).entries()) {
        try {
          const results = (await SEARCHES[source](payload)).slice(0, limit);
          const value = { provider: source === "tomtomAddress" ? "tomtom" : source, query, results, cached: false };
          if (results.length) return { value, ttlMs: source === "google" ? SHORT_TTL_MS : turn ? STAND_IN_TTL_MS : CACHE_TTL_MS };
          nothing ??= value;
          // Only the address search may miss a place that the next one knows.
          if (source !== "tomtomAddress") break;
        } catch (error) {
          failure ??= error;
        }
      }
      if (nothing) return { value: nothing, ttlMs: SHORT_TTL_MS };
      throw failure;
    });
  } catch (error) {
    if (error instanceof LocationProviderError) throw error;
    console.warn("[Location Search] provider failed:", error?.message || error);
    throw new LocationProviderError("Location search provider failed.", 502, "search_failed");
  }
}

/** TomTom's address of a point. Its errors say only what went wrong: a library error would carry the address with the key. */
async function askTomTomReverse(lat, lng) {
  if (!(await mayAskTomTom("geocoding"))) throw new Error("used up for this month");
  const baseUrl = String(process.env.TOMTOM_SEARCH_BASE_URL || "https://api.tomtom.com").replace(/\/+$/, "");
  let reply;
  try {
    reply = await axios.get(`${baseUrl}/search/2/reverseGeocode/${lat},${lng}.json`, {
      timeout: PROVIDER_TIMEOUT_MS,
      params: { key: tomtomKey(), language: "en-GB", view: "IN", radius: 200 },
      headers: { Accept: "application/json" },
      validateStatus: () => true,
    });
  } catch (error) {
    throw new Error(error?.code === "ECONNABORTED" ? "timed out" : "network error");
  }
  if (reply.status !== 200) throw new Error(String(reply.status));
  return reply.data?.addresses?.[0]?.address || {};
}

const englishName = (text) => englishOnly(String(text || "").trim()) || null;
const areaName = (text) => {
  const name = englishName(text);
  return name && !isWardName(name) ? name : null;
};
const indianPincode = (address) => {
  const code = String(address.postalCode || address.extendedPostalCode || "").replace(/\s+/g, "");
  return /^[1-9]\d{5}$/.test(code) ? code : null;
};

/**
 * The pincode, area and town TomTom gives for a point, or null. OpenStreetMap's Indian pincodes are
 * often wrong (Saravanampatti 641035 came back as 641001) and its area is often a city ward
 * ("Ward 24" for RS Puram), so TomTom's are used in the address where OpenStreetMap's fall short.
 * Answers are kept per ~100 m square, to stay well inside TomTom's monthly allowance.
 */
export async function tomtomAddress(lat, lng) {
  if (!tomtomKey()) return null;
  try {
    return await mapSharing().saved(`pincode:${lat.toFixed(3)},${lng.toFixed(3)}`, async () => {
      const address = await askTomTomReverse(lat, lng);
      if (address.countryCode && address.countryCode !== "IN") throw new Error("not in India");
      return { value: { pincode: indianPincode(address), area: areaName(address.municipalitySubdivision), town: areaName(address.municipality) }, ttlMs: CACHE_TTL_MS };
    });
  } catch (error) {
    console.warn(`[Reverse Geocode] TomTom pincode failed (${error.message})`);
    return null;
  }
}

/** TomTom's address in the shape of a Nominatim answer, which the app and the fuel prices read; null when it says nothing. */
export function nominatimFromTomTom(found = {}) {
  const district = areaName(found.countrySecondarySubdivision);
  const address = Object.fromEntries(Object.entries({
    house_number: String(found.streetNumber || "").trim(),
    road: englishName(found.streetName || found.street),
    suburb: areaName(found.municipalitySubdivision) || areaName(found.neighbourhood),
    city: areaName(found.municipality),
    county: district,
    state_district: district,
    state: englishName(found.countrySubdivisionName || found.countrySubdivision),
    postcode: indianPincode(found),
    country: englishName(found.country),
    country_code: String(found.countryCode || "").toLowerCase(),
  }).filter(([, value]) => value));
  if (!address.road && !address.suburb && !address.city && !address.county) return null;
  const line = [address.house_number, address.road, address.suburb, address.city, address.county, address.state, address.postcode, address.country].filter(Boolean);
  return {
    place_id: null,
    display_name: line.filter((part, i) => line.findIndex((other) => other.toLowerCase() === part.toLowerCase()) === i).join(", "),
    address,
    postcodeSource: address.postcode ? "tomtom" : null,
  };
}

/** A city's ward or zone label, not a place people know: "Ward 24", "West Zone", "Zone 10 Kodambakkam". */
export function isWardName(text) {
  const value = String(text || "").trim();
  return /^ward\b/i.test(value) || /^zone\b/i.test(value) || /^(north|south|east|west|central|north[- ]?east|north[- ]?west|south[- ]?east|south[- ]?west)\s+zone$/i.test(value);
}

const AREA_KEYS = ["suburb", "neighbourhood", "quarter", "city_district"];

/**
 * Puts TomTom's pincode into a Nominatim answer, and its area in place of ward and zone labels,
 * in the address details and the full address line. OpenStreetMap's real area names stay.
 */
export function withTomTomAddress(data, tomtom) {
  const address = data?.address && typeof data.address === "object" ? { ...data.address } : {};
  const result = { ...data };
  let display = String(data?.display_name || "")
    .split(",").map((part) => part.trim()).filter(Boolean);

  const before = String(address.postcode || "").trim();
  const pincode = tomtom?.pincode;
  if (pincode && pincode !== before) {
    address.postcode = pincode;
    display = before && display.includes(before) ? display.map((part) => (part === before ? pincode : part)) : display;
    result.postcodeSource = "tomtom";
    if (before) result.nominatimPostcode = before;
  } else {
    result.postcodeSource = before ? "nominatim" : null;
  }

  const wards = AREA_KEYS.filter((key) => isWardName(address[key]));
  if (wards.length) {
    result.nominatimArea = wards.map((key) => address[key]).join(", ");
    for (const key of wards) delete address[key];
    const area = tomtom?.area;
    const firstWard = display.findIndex((part) => isWardName(part));
    display = display.filter((part) => !isWardName(part));
    if (area && !AREA_KEYS.some((key) => address[key])) {
      address.suburb = area;
      result.areaSource = "tomtom";
      if (!display.some((part) => part.toLowerCase() === area.toLowerCase())) {
        display.splice(firstWard >= 0 ? Math.min(firstWard, display.length) : 0, 0, area);
      }
    }
    // A ward's "town" is often the nearby village OpenStreetMap filed it under (RS Puram in "Perur").
    if (tomtom?.town && !address.city) address.city = tomtom.town;
  }

  result.address = address;
  result.display_name = display.join(", ");
  return result;
}

export async function reverseGeocode(input = {}) {
  const lat = toFiniteCoordinate(input.lat ?? input.latitude, "Latitude", -90, 90);
  const lng = toFiniteCoordinate(input.lng ?? input.lon ?? input.longitude, "Longitude", -180, 180);
  const provider = normalizeProviderName(input.provider || "nominatim");
  // TomTom's pincode is used unless postcode=osm asks for OpenStreetMap's own. Checked on 19 known
  // places on 2026-12-11: TomTom 17 right, OpenStreetMap about 12 (5 of 10 wrong in Coimbatore).
  const tomtomPostcode = String(input.postcode || "").trim().toLowerCase() !== "osm";
  if (provider !== "nominatim") {
    throw new LocationProviderError("Reverse geocoding currently requires Nominatim.", 503, "provider_not_supported");
  }

  // Per ~11 m: a phone's position is no more exact than that.
  const place = await mapSharing().saved(`reverse:${lat.toFixed(4)},${lng.toFixed(4)}:${tomtomPostcode ? "tomtom" : "osm"}`, async () => {
    try {
      return await reverseWithNominatim(lat, lng, tomtomPostcode);
    } catch (error) {
      console.warn("[Reverse Geocode] provider failed:", error?.message || error);
    }
    const data = tomtomKey() ? await askTomTomReverse(lat, lng).then(nominatimFromTomTom).catch((error) => {
      console.warn(`[Reverse Geocode] TomTom failed (${error.message})`);
      return null;
    }) : null;
    if (!data) throw new LocationProviderError("Reverse geocoding provider failed.", 502, "reverse_failed");
    return { value: reverseAnswer(data, lat, lng, "tomtom"), ttlMs: STAND_IN_TTL_MS };
  });
  return { ...place, lat, lon: lng, normalized: { ...place.normalized, lat, lng } };
}

async function reverseWithNominatim(lat, lng, tomtomPostcode) {
  const baseUrl = String(process.env.NOMINATIM_BASE_URL || "https://nominatim.openstreetmap.org").replace(/\/+$/, "");
  const wantsTomTom = tomtomPostcode && Boolean(tomtomKey());
  const [response, tomtom] = await askOpenServer({
    name: "public Nominatim",
    label: "nominatim reverse",
    url: `${baseUrl}/reverse`,
    params: {
      format: "jsonv2",
      lat,
      lon: lng,
      addressdetails: 1,
    },
    // With TomTom to stand in there is no need to wait long.
    maxWaitMs: tomtomKey() ? 1_200 : undefined,
    alongside: () => (wantsTomTom ? tomtomAddress(lat, lng) : null),
  });
  const data = withTomTomAddress(response.data || {}, tomtom);
  const incomplete = Boolean(data.error) || (wantsTomTom && !tomtom);
  return { value: reverseAnswer(data, lat, lng, "nominatim"), ttlMs: incomplete ? SHORT_TTL_MS : CACHE_TTL_MS };
}

function reverseAnswer(data, lat, lng, provider) {
  const normalized = normalizeNominatimResult({ ...data, lat, lon: lng }) || {
    id: `${lat},${lng}`,
    label: `${lat.toFixed(5)}, ${lng.toFixed(5)}`,
    address: `${lat.toFixed(5)}, ${lng.toFixed(5)}`,
    lat,
    lng,
  };
  return {
    ...data,
    display_name: data.display_name || normalized.address,
    lat,
    lon: lng,
    provider,
    normalized: { ...normalized, provider },
    cached: false,
  };
}

export function normalizeLocationProviderError(error) {
  if (error instanceof LocationProviderError) {
    return {
      statusCode: error.statusCode,
      payload: { error: error.message, code: error.code },
    };
  }
  return {
    statusCode: 500,
    payload: { error: "Location provider failed.", code: "location_failed" },
  };
}

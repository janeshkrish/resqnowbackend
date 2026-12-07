// Nearby EV chargers and fuel pumps from TomTom's place search, for the customer radar.
// Called only from evChargingService.js with the server's key; the browser never sees it.
// Only what TomTom returns is shown: nothing about a place (plugs, power, hours) is guessed.

export const TOMTOM_SEARCH_URL = 'https://api.tomtom.com/search/2/nearbySearch/.json';

// TomTom place categories: "Electric Vehicle Station" and "Petrol Station".
export const TOMTOM_CATEGORIES = { ev: '7309', fuel: '7311' };

// TomTom's own plug names, in the words people use at Indian chargers.
const PLUGS = [
  [/^IEC62196Type2CCS$/, 'CCS2'],
  [/^IEC62196Type1CCS$/, 'CCS1'],
  [/^Chademo$/i, 'CHAdeMO'],
  [/^IEC62196Type2/, 'Type 2'],
  [/^IEC62196Type1$/, 'Type 1'],
  [/^IEC62196Type3/, 'Type 3'],
  [/^GBT20234/, 'GB/T'],
  [/^Tesla$/i, 'Tesla'],
  [/^StandardHousehold/, 'Home socket'],
  [/^IEC60309/, 'Industrial socket'],
];

export function plugFromTomTom(value) {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw) return undefined;
  const match = PLUGS.find(([pattern]) => pattern.test(raw));
  return match ? match[1] : raw;
}

const text = (value) => (typeof value === 'string' && value.trim() ? value.trim() : undefined);

// TomTom sometimes writes a town in Hindi script (Coimbatore in Devanagari) even when asked for English.
// Those words are dropped, so "Tatabad, <town in Hindi> 641002, Tamil Nadu" reads "Tatabad, 641002, Tamil Nadu".
const OTHER_SCRIPTS = /[^\u0000-\u024F\u1E00-\u1EFF\u2000-\u20CF\u2100-\u214F]+/gu;
export function englishOnly(value) {
  const raw = text(value);
  if (!raw) return undefined;
  const parts = raw.split(',')
    .map((part) => part.replace(OTHER_SCRIPTS, ' ').replace(/\s{2,}/g, ' ').trim())
    .filter((part) => /[A-Za-z0-9]/.test(part));
  return parts.length ? parts.join(', ') : undefined;
}

const unique = (values) => [...new Set(values.filter(Boolean))];
const two = (n) => String(n).padStart(2, '0');

/** A TomTom time ({ date: "2026-12-04", hour: 6, minute: 0 }), which is local (India) time, as an instant. */
function istInstant(point) {
  const [y, m, d] = String(point?.date || '').split('-').map(Number);
  if (![y, m, d].every(Number.isFinite)) return undefined;
  return Date.UTC(y, m - 1, d, Number(point.hour) || 0, Number(point.minute) || 0) - 5.5 * 60 * 60_000;
}

/** The opening times TomTom gives for the next seven days, as instants, and a line to show for them. */
export function openingFromTomTom(openingHours) {
  const ranges = (Array.isArray(openingHours?.timeRanges) ? openingHours.timeRanges : [])
    .map((range) => ({ from: istInstant(range.startTime), to: istInstant(range.endTime), start: range.startTime, end: range.endTime }))
    .filter((range) => range.from !== undefined && range.to !== undefined && range.to > range.from);
  if (!ranges.length) return {};
  // One unbroken range across the whole week, or ranges that never leave a gap, is round the clock.
  const span = ranges.reduce((sum, range) => sum + (range.to - range.from), 0);
  const first = Math.min(...ranges.map((range) => range.from));
  const last = Math.max(...ranges.map((range) => range.to));
  if (span >= last - first - 60_000 && last - first >= 6 * 24 * 60 * 60_000) {
    return { openingHours: ['Open 24 hours'], openRanges: ranges.map(({ from, to }) => [from, to]) };
  }
  const { start, end } = ranges[0];
  const line = `${two(start.hour ?? 0)}:${two(start.minute ?? 0)}-${two(end.hour ?? 0)}:${two(end.minute ?? 0)}`;
  return { openingHours: [line], openRanges: ranges.map(({ from, to }) => [from, to]) };
}

/** Whether a place is open at `nowMs`, from TomTom's times; unknown once they run out. */
export function openFromRanges(openRanges, nowMs) {
  if (!Array.isArray(openRanges) || !openRanges.length) return undefined;
  if (nowMs > Math.max(...openRanges.map(([, to]) => to))) return undefined;
  return openRanges.some(([from, to]) => nowMs >= from && nowMs < to);
}

const currentOf = (connector) => {
  const current = String(connector?.currentType || '').toUpperCase();
  return current.startsWith('AC') ? 'AC' : current === 'DC' ? 'DC' : undefined;
};
const powerOf = (connector) => {
  const power = Number(connector?.ratedPowerKW);
  return Number.isFinite(power) && power > 0 ? Math.round(power * 10) / 10 : undefined;
};

/**
 * EV details from a TomTom `chargingPark`: plug types, AC/DC, the highest power, and each kind
 * of plug with its own power and how many there are (fastest first), so a driver can see which
 * plug gives what. A plug TomTom gives no type for is left out of that list.
 */
export function chargingFromTomTom(chargingPark) {
  const list = Array.isArray(chargingPark?.connectors) ? chargingPark.connectors : [];
  const powers = list.map(powerOf).filter(Boolean);
  const types = unique(list.map(currentOf)).sort();
  const plugs = unique(list.map((connector) => plugFromTomTom(connector?.connectorType)));
  const groups = new Map();
  for (const connector of list) {
    const type = plugFromTomTom(connector?.connectorType);
    if (!type) continue;
    const kw = powerOf(connector);
    const current = currentOf(connector);
    const key = `${type}|${current ?? ''}|${kw ?? ''}`;
    const group = groups.get(key) ?? { type, current, kw, count: 0 };
    group.count += 1;
    groups.set(key, group);
  }
  const connectors = [...groups.values()]
    .map((group) => Object.fromEntries(Object.entries(group).filter(([, value]) => value !== undefined)))
    .sort((left, right) => (right.kw ?? 0) - (left.kw ?? 0));
  return {
    chargingTypes: types.length ? types : undefined,
    connectorTypes: plugs.length ? plugs : undefined,
    chargingPower: powers.length ? Math.max(...powers) : undefined,
    connectors: connectors.length ? connectors : undefined,
  };
}

/** One TomTom search result as a radar place, or null when it has no name or position. */
export function placeFromTomTom(result, kind, { detectBrand, fallbackName }) {
  const id = text(result?.id);
  const lat = Number(result?.position?.lat);
  const lng = Number(result?.position?.lon);
  if (!id || !Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
  const poi = result.poi || {};
  const name = englishOnly(poi.name) ?? fallbackName;
  const brandName = text(poi.brands?.[0]?.name);
  const opening = openingFromTomTom(poi.openingHours);
  return {
    id: `tomtom:${id}`,
    name,
    brand: detectBrand(`${brandName ?? ''} ${name}`, kind),
    stationTypes: kind === 'fuel' ? unique(['petrol', /\bcng\b/i.test(name) ? 'cng' : null]) : undefined,
    address: englishOnly(result.address?.freeformAddress),
    latitude: lat,
    longitude: lng,
    providerDistanceMeters: Number.isFinite(Number(result.dist)) ? Math.round(Number(result.dist)) : undefined,
    phone: text(poi.phone),
    ...opening,
    ...(kind === 'ev' ? chargingFromTomTom(result.chargingPark) : {}),
  };
}

/**
 * Asks TomTom for places of one kind around `center`. Statuses are handled here so no library
 * error (which carries the address with the key) leaves this module. Returns { status, places }.
 */
export async function searchTomTomPlaces({ http, apiKey, url = TOMTOM_SEARCH_URL, kind, center, radiusMeters, timeoutMs, detectBrand, fallbackName }) {
  let response;
  try {
    response = await http.get(url, {
      timeout: timeoutMs,
      params: {
        key: apiKey,
        lat: center.lat,
        lon: center.lng,
        radius: radiusMeters,
        categorySet: TOMTOM_CATEGORIES[kind],
        countrySet: 'IN',
        limit: 100,
        language: 'en-GB',
        view: 'IN',
        openingHours: 'nextSevenDays',
        relatedPois: 'off',
      },
      headers: { Accept: 'application/json' },
      validateStatus: () => true,
    });
  } catch (error) {
    return { status: error?.code === 'ECONNABORTED' ? 'timeout' : 'network', places: [] };
  }
  if (response.status !== 200) return { status: response.status, places: [] };
  const results = Array.isArray(response.data?.results) ? response.data.results : [];
  const places = results.map((result) => placeFromTomTom(result, kind, { detectBrand, fallbackName })).filter(Boolean);
  return { status: 200, places };
}

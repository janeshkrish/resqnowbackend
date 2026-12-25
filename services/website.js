import { getPool as defaultGetPool } from "../db.js";
import { ensureWebsiteSchema } from "../models/websiteSchema.js";
import { loadBases } from "./coverage/bases.js";
import { baseOf, loadPlaceBook, NOT_SET } from "./coverage/places.js";
import { getCoverageSettings } from "./coverage/settings.js";
import { parseJson, rows } from "./coverage/store.js";
import { capabilitiesOf, VEHICLE_FAMILIES } from "./coverage/supply.js";
import { HOME_SERVICES } from "./servicePrices.js";
import { loadTechnicianFleetVehicles } from "./towTruckCapability.js";

// Everything the company website shows that is not a count or a price. The cities it serves come from where approved
// technicians are based and what dispatch would offer them. The rest is what the office saved in the admin portal.
const CACHE_MS = 60_000;
const MAX_CITIES = 12;

const text = (value) => String(value ?? "").replace(/\s+/g, " ").trim();
const cityList = (value) => {
  if (!Array.isArray(value)) return undefined;
  const seen = new Map();
  for (const item of value) {
    const name = text(item);
    if (!name) continue;
    if (name.length > 60 || !/^[\p{L}\p{M}][\p{L}\p{M} .'-]*$/u.test(name)) return undefined;
    if (!seen.has(name.toLowerCase())) seen.set(name.toLowerCase(), name);
  }
  return seen.size > MAX_CITIES ? undefined : [...seen.values()];
};
/** A public page on one of these sites, over https. Empty means the website shows no link. */
const link = (...hosts) => (value) => {
  if (value === null || text(value) === "") return null;
  try {
    const url = new URL(text(value));
    const host = url.hostname.toLowerCase().replace(/^(www|m|in)\./, "");
    return url.protocol === "https:" && !url.username && hosts.includes(host) && url.pathname.length > 1 && url.href.length <= 300 ? url.href : undefined;
  } catch {
    return undefined;
  }
};
const RULES = {
  nextCities: { value: ["Madurai", "Trichy", "Chennai"], clean: cityList, wrong: `Next cities must be up to ${MAX_CITIES} city names.` },
  email: { value: "resqnow01@gmail.com", clean: (value) => (/^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]{2,}$/.test(text(value)) && text(value).length <= 160 ? text(value) : undefined), wrong: "Enter a valid email address." },
  address: { value: "KGISL Institute of Technology, KGISL Campus, Thudiyalur Road, Saravanampatti, Coimbatore 641 035", clean: (value) => (text(value) && text(value).length <= 240 ? text(value) : undefined), wrong: "The address must be 1 to 240 letters." },
  playStoreUrl: { value: null, clean: link("play.google.com"), wrong: "The Google Play link must start with https://play.google.com/." },
  instagram: { value: null, clean: link("instagram.com"), wrong: "Enter the full Instagram link." },
  linkedin: { value: null, clean: link("linkedin.com"), wrong: "Enter the full LinkedIn link." },
  youtube: { value: null, clean: link("youtube.com"), wrong: "Enter the full YouTube link." },
  facebook: { value: null, clean: link("facebook.com"), wrong: "Enter the full Facebook link." },
  x: { value: null, clean: link("x.com", "twitter.com"), wrong: "Enter the full X link." },
};
export const WEBSITE_KEYS = Object.keys(RULES);
const SOCIAL = ["instagram", "linkedin", "youtube", "facebook", "x"];

export async function getWebsiteSettings(pool) {
  const saved = new Map((await rows(pool, "SELECT setting_key, setting_value FROM website_settings")).map((row) => [row.setting_key, parseJson(row.setting_value)]));
  return Object.fromEntries(WEBSITE_KEYS.map((key) => [key, saved.has(key) ? saved.get(key) : RULES[key].value]));
}

/** Saves the settings that were sent, or answers with an error when one of them cannot be used. Nothing is saved then. */
export async function saveWebsiteSettings(pool, input = {}, by = null) {
  const changes = [];
  for (const [key, value] of Object.entries(input && typeof input === "object" ? input : {})) {
    if (!Object.hasOwn(RULES, key)) return { error: `Unknown setting: ${key}.` };
    const clean = RULES[key].clean(value);
    if (clean === undefined) return { error: RULES[key].wrong };
    changes.push([key, clean]);
  }
  for (const [key, value] of changes) {
    await pool.execute(
      "INSERT INTO website_settings (setting_key, setting_value, set_by) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value), set_by = VALUES(set_by)",
      [key, JSON.stringify(value), by]
    );
  }
  return getWebsiteSettings(pool);
}

/**
 * The cities we serve now: those with enough approved technicians based there to count as covered on the admin's
 * coverage map, with the help and the vehicles dispatch would really offer them. No technician is named or placed.
 */
export async function loadLiveCities(pool, { now = Date.now() } = {}) {
  const [technicians, bases, book, settings] = await Promise.all([
    rows(pool, "SELECT * FROM technicians WHERE LOWER(COALESCE(status, '')) = 'approved' AND COALESCE(admin_hidden, 0) = 0"),
    loadBases(pool), loadPlaceBook(pool, { now }), getCoverageSettings(pool),
  ]);
  const listed = technicians.length ? await loadTechnicianFleetVehicles(pool, technicians) : [];
  const cities = new Map();
  for (const row of listed) {
    const can = capabilitiesOf(row, HOME_SERVICES);
    if (!can.length) continue; // dispatch would offer them nothing, so they serve no one yet
    const { point } = baseOf(row, bases.get(String(row.id)));
    const { state, district } = book.resolve({ point, state: row.state, district: row.district, locality: row.locality, region: row.region });
    if (district === NOT_SET) continue;
    const key = `${state}|${district}`;
    if (!cities.has(key)) cities.set(key, { name: district, state: state === NOT_SET ? null : state, technicians: 0, can: new Set() });
    const city = cities.get(key);
    city.technicians += 1;
    can.forEach((item) => city.can.add(item.split("|").slice(0, 2).join("|")));
  }
  return [...cities.values()].filter((city) => city.technicians >= settings.enough).sort((a, b) => b.technicians - a.technicians || a.name.localeCompare(b.name))
    .map(({ name, state, can }) => {
      const pairs = [...can].map((item) => item.split("|"));
      return {
        name, state,
        services: HOME_SERVICES.filter((service) => pairs.some(([own]) => own === service)),
        vehicles: VEHICLE_FAMILIES.filter((vehicle) => pairs.some(([, own]) => own === vehicle)),
      };
    });
}

export function createWebsite({ getPool = defaultGetPool, ensureSchema = () => ensureWebsiteSchema({ getPool }), now = () => Date.now(), warn = console.warn } = {}) {
  let cached = null;

  async function build() {
    await ensureSchema();
    const pool = await getPool();
    // The page still opens when the cities cannot be worked out: it then claims none.
    const [settings, cities] = await Promise.all([getWebsiteSettings(pool), loadLiveCities(pool, { now: now() }).catch((error) => {
      warn(`[website] cities could not be read: ${error?.message || error}`);
      return null;
    })]);
    const live = new Set((cities || []).map((city) => city.name.toLowerCase()));
    return {
      cities: cities || [],
      citiesKnown: cities !== null,
      nextCities: settings.nextCities.filter((name) => !live.has(name.toLowerCase())),
      contact: { email: settings.email, address: settings.address },
      playStoreUrl: settings.playStoreUrl,
      social: Object.fromEntries(SOCIAL.filter((key) => settings[key]).map((key) => [key, settings[key]])),
      generatedAt: new Date(now()).toISOString(),
    };
  }

  return {
    /** For everyone who opens the website: worked out once a minute, however many people are looking. */
    async site() {
      if (!cached || now() - cached.at >= CACHE_MS) {
        const entry = { at: now(), value: build() };
        cached = entry;
        entry.value.catch(() => { if (cached === entry) cached = null; });
      }
      return cached.value;
    },
    async settings() {
      await ensureSchema();
      return getWebsiteSettings(await getPool());
    },
    async save(input, by = null) {
      await ensureSchema();
      const result = await saveWebsiteSettings(await getPool(), input, by);
      if (!result.error) cached = null;
      return result;
    },
  };
}

export const website = createWebsite();

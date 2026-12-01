import { PointIndex, insideRings, toPoint } from "./geo.js";
import { parseJson, rows } from "./store.js";

export const NOT_SET = "Not set";
// A point further than this from any named place is not called by that place's name.
const PLACE_KM = 12;
const CACHE_MS = 5 * 60_000;

const clean = (value) => String(value ?? "").replace(/\s+/g, " ").trim().replace(/\s+district$/i, "");
/** "COIMBATORE " and "coimbatore district" are one place in a list. */
const title = (value) => clean(value).toLowerCase().replace(/(^|[\s(-])(\p{L})/gu, (_, gap, letter) => gap + letter.toUpperCase());

// What people would use to say which one they mean, best first.
const KNOWN = ["city", "town", "suburb", "quarter"];
const ANCHOR_KM = 15;

/**
 * Two places in a district can have one name ("1st Block"). Each is told apart by the best-known place near it,
 * so a filter never takes both. The same place always gets the same name: it depends on nothing but the list.
 */
export function tellApart(list) {
  const key = (place, name = place.name) => `${place.districtRef}|${name.toLowerCase()}`;
  const groups = new Map();
  for (const place of list) { const id = key(place); if (!groups.has(id)) groups.set(id, []); groups.get(id).push(place); }
  const shared = [...groups.values()].filter((group) => group.length > 1);
  if (!shared.length) return list;
  const anchors = new PointIndex(list.filter((place) => KNOWN.includes(place.kind) && groups.get(key(place)).length === 1));
  const taken = new Set([...groups.keys()].filter((id) => groups.get(id).length === 1));
  const renamed = new Map();
  for (const group of shared) {
    for (const place of [...group].sort((a, b) => Number(a.ref) - Number(b.ref))) {
      const near = anchors.within(place, ANCHOR_KM).filter(({ item }) => item.districtRef === place.districtRef)
        .map(({ item, distance }) => ({ item, score: distance + KNOWN.indexOf(item.kind) * 0.5 })).sort((a, b) => a.score - b.score)[0]?.item;
      const base = near ? `${place.name} (near ${near.name})` : place.name;
      let name = base;
      for (let n = 2; taken.has(key(place, name)); n += 1) name = near ? `${place.name} ${n} (near ${near.name})` : `${place.name} ${n}`;
      taken.add(key(place, name));
      renamed.set(place.ref, name);
    }
  }
  return list.map((place) => (renamed.has(place.ref) ? { ...place, name: renamed.get(place.ref) } : place));
}

export function createPlaceBook({ districts, places }) {
  const ready = districts.map((row) => ({ ref: String(row.osm_ref), name: row.name, state: row.state, status: row.status, outline: parseJson(row.outline, []) || [] }));
  const byRef = new Map(ready.map((district) => [district.ref, district]));
  const list = tellApart(places.filter((row) => byRef.has(String(row.district_ref))).map((row) => {
    const district = byRef.get(String(row.district_ref));
    return { ref: String(row.osm_ref), name: row.name, kind: row.kind, lat: Number(row.latitude), lng: Number(row.longitude), district: district.name, state: district.state, districtRef: district.ref };
  }));
  const index = new PointIndex(list);
  const byPlace = new Map(list.map((place) => [place.ref, place]));
  const byName = new Map(ready.map((district) => [title(district.name), district]));
  const districtAt = (point) => (point ? ready.find((district) => insideRings(point, district.outline)) || null : null);
  /** The named place a point belongs to: the nearest one, in the district the point is really in. */
  const nearest = (point, km = PLACE_KM) => {
    if (!point) return null;
    const district = districtAt(point);
    return index.within(point, km).find(({ item }) => !district || item.districtRef === district.ref)?.item ?? null;
  };
  return {
    districts: ready,
    places: list,
    place: (ref) => byPlace.get(String(ref)) || null,
    districtAt,
    nearest,
    near: (point, km) => index.within(point, km),
    /** Where a technician belongs: the map when their shop is on it, otherwise what was typed at sign-up. */
    resolve({ point, state, district, locality, region }) {
      const place = nearest(point);
      if (place) return { state: place.state, district: place.district, area: place.name, placeRef: place.ref, source: "map" };
      const here = districtAt(point) || byName.get(title(district)) || null;
      const typed = { state: here?.state || title(state) || NOT_SET, district: here?.name || title(district) || NOT_SET, area: title(locality) || title(region) || NOT_SET };
      return { ...typed, placeRef: null, source: Object.values(typed).some((value) => value !== NOT_SET) ? "typed" : "none" };
    },
  };
}

const books = new WeakMap();
/** The place book, read once every few minutes: it only changes when a district is imported. */
export async function loadPlaceBook(pool, { now = Date.now(), fresh = false } = {}) {
  const cached = books.get(pool);
  if (!fresh && cached && now >= cached.at && now - cached.at < CACHE_MS) return cached.book;
  const districts = await rows(pool, "SELECT osm_ref, name, state, status, outline FROM coverage_districts");
  const places = districts.length ? await rows(pool, "SELECT osm_ref, district_ref, name, kind, latitude, longitude FROM coverage_places") : [];
  const book = createPlaceBook({ districts, places });
  books.set(pool, { at: now, book });
  return book;
}
export const forgetPlaceBook = (pool) => books.delete(pool);

/** Where a technician is based, and how sure we are: set by an admin, kept from sign-up, or only where they were last seen. */
export function baseOf(row, base) {
  const saved = base ? toPoint(base.latitude, base.longitude) : null;
  if (saved) return { point: saved, source: base.source };
  const point = toPoint(row.latitude, row.longitude);
  return { point, source: !point ? "none" : row.last_location_update ? "last_seen" : "signup" };
}

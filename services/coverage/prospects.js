import { SERVICE_DOMAINS } from "../serviceNormalization.js";
import { findTechniciansByPhone, loginPhone } from "../technicianLoginPhone.js";
import { TOW_TRUCK_TYPES } from "../vehicleClasses.js";
import { toPoint } from "./geo.js";
import { VEHICLE_FAMILIES } from "./supply.js";
import { iso, parseJson, rows, toMs } from "./store.js";

// People who might join. Their details are what they told us on a call; nothing is copied from Google except
// the place ID, which its terms allow. Someone who asks not to be called again keeps only enough to honour that.
export const STAGES = Object.freeze(["new", "called", "interested", "sent", "joined", "no", "dnc"]);
export const OUTCOMES = Object.freeze({ no_answer: "called", call_back: "called", interested: "interested", link_sent: "sent", not_interested: "no", do_not_call: "dnc", note: null });
const CLOSED = ["joined", "no", "dnc"];
const DAY = 86_400_000;

const text = (value, max) => String(value ?? "").replace(/\s+/g, " ").trim().slice(0, max) || null;
const list = (value, allowed) => [...new Set((Array.isArray(value) ? value : []).map((item) => String(item)).filter((item) => allowed(item)))];
const isService = (value) => SERVICE_DOMAINS.includes(value);

function readInput(body, { partial = false } = {}) {
  const fields = {};
  const has = (key) => Object.hasOwn(body, key);
  if (!partial || has("name")) {
    fields.name = text(body.name, 160);
    if (!fields.name) return { error: "Enter their name." };
  }
  if (!partial || has("phone")) {
    const key = loginPhone(body.phone);
    if (!key) return { error: "Enter a mobile number with 10 digits." };
    fields.phone = text(body.phone, 50);
    fields.phone_key = key;
  }
  if (has("shop")) fields.shop = text(body.shop, 160);
  if (has("services")) fields.services = JSON.stringify(list(body.services, isService));
  if (has("vehicles")) fields.vehicles = JSON.stringify(list(body.vehicles, (item) => VEHICLE_FAMILIES.includes(item)));
  if (has("towTrucks")) fields.tow_trucks = JSON.stringify(list(body.towTrucks, (item) => TOW_TRUCK_TYPES.includes(item)));
  if (has("radiusKm")) {
    const km = body.radiusKm === null || body.radiusKm === "" ? null : Number(body.radiusKm);
    if (km !== null && !(Number.isFinite(km) && km >= 1 && km <= 500)) return { error: "How far they go must be between 1 and 500 km." };
    fields.radius_km = km === null ? null : Math.round(km);
  }
  if (has("goesToCustomer")) fields.goes_to_customer = body.goesToCustomer === null ? null : body.goesToCustomer ? 1 : 0;
  if (has("nextCallAt")) {
    const at = body.nextCallAt === null ? null : toMs(body.nextCallAt);
    if (body.nextCallAt !== null && at === null) return { error: "Choose a date for the next call." };
    fields.next_call_at = at === null ? null : new Date(at);
  }
  return { fields };
}

const shape = (row, book, events = []) => {
  const place = row.place_ref != null ? book.place(row.place_ref) : null;
  const stopped = row.stage === "dnc";
  return {
    id: row.id, name: row.name, shop: row.shop || null, phone: stopped ? null : row.phone || null, stage: row.stage,
    googlePlaceId: row.google_place_ref || null, placeRef: row.place_ref == null ? null : String(row.place_ref),
    area: place?.name ?? null, district: place?.district ?? null, state: place?.state ?? null,
    services: parseJson(row.services, []) || [], vehicles: parseJson(row.vehicles, []) || [], towTrucks: parseJson(row.tow_trucks, []) || [],
    radiusKm: row.radius_km == null ? null : Number(row.radius_km), goesToCustomer: row.goes_to_customer == null ? null : Boolean(Number(row.goes_to_customer)),
    nextCallAt: stopped ? null : iso(row.next_call_at), source: row.source, owner: row.owner || null, joinedTechnicianId: row.joined_technician_id || null,
    createdAt: iso(row.created_at), updatedAt: iso(row.updated_at),
    events: events.map((event) => ({ id: event.id, outcome: event.outcome, note: event.note || null, by: event.by_name || null, at: iso(event.created_at) })),
  };
};

/** Whoever has signed up since moves to Joined by itself, matched by the number they log in with. */
export async function markJoined(pool, { now = Date.now() } = {}) {
  const open = await rows(pool, "SELECT id, phone, created_at FROM technician_prospects WHERE stage NOT IN ('joined', 'dnc') AND phone_key IS NOT NULL LIMIT 1000");
  let moved = 0;
  for (const row of open) {
    const [technician] = await findTechniciansByPhone(pool, row.phone, "id, phone, status, created_at");
    if (!technician || String(technician.status || "").toLowerCase() === "rejected") continue;
    const [result] = await pool.execute("UPDATE technician_prospects SET stage = 'joined', joined_technician_id = ?, next_call_at = NULL, closed_at = ? WHERE id = ? AND stage NOT IN ('joined', 'dnc')", [technician.id, new Date(now), row.id]);
    if (!result?.affectedRows) continue;
    await pool.execute("INSERT INTO technician_prospect_events (prospect_id, outcome, note, by_name) VALUES (?, 'joined', 'Signed up with this number', NULL)", [row.id]);
    moved += 1;
  }
  return moved;
}

/** Deletes people who were not interested, some time after. "Don't call" stays, without their name, so we never call by mistake. */
export async function forgetOldProspects(pool, { keepDays, now = Date.now() }) {
  const before = new Date(now - keepDays * DAY);
  const old = (await rows(pool, "SELECT id FROM technician_prospects WHERE stage = 'no' AND closed_at < ? LIMIT 500", [before])).map((row) => row.id);
  for (const id of old) {
    await pool.execute("DELETE FROM technician_prospect_events WHERE prospect_id = ?", [id]);
    await pool.execute("DELETE FROM technician_prospects WHERE id = ?", [id]);
  }
  return old.length;
}

export async function listProspects({ pool, book, now = Date.now() }) {
  const found = await rows(pool, "SELECT * FROM technician_prospects ORDER BY (next_call_at IS NULL), next_call_at ASC, updated_at DESC LIMIT 2000");
  return { now: new Date(now).toISOString(), rows: found.map((row) => shape(row, book)) };
}

export async function getProspect({ pool, book, id }) {
  const [row] = await rows(pool, "SELECT * FROM technician_prospects WHERE id = ? LIMIT 1", [id]);
  if (!row) return { notFound: true };
  return shape(row, book, await rows(pool, "SELECT id, outcome, note, by_name, created_at FROM technician_prospect_events WHERE prospect_id = ? ORDER BY created_at DESC LIMIT 200", [id]));
}

export async function addProspect({ pool, book, body = {}, by = null, now = Date.now() }) {
  const { fields, error } = readInput(body);
  if (error) return { error };
  const [known] = await rows(pool, "SELECT * FROM technician_prospects WHERE phone_key = ? LIMIT 1", [fields.phone_key]);
  if (known) return { error: known.stage === "dnc" ? "They asked us not to call again." : `${known.name} is already in Prospects with this number.` };
  const [technician] = await findTechniciansByPhone(pool, fields.phone, "id, name, phone, status");
  if (technician && String(technician.status || "").toLowerCase() !== "rejected") return { error: `${technician.name} has already joined with this number.` };
  const outcome = Object.hasOwn(OUTCOMES, body.outcome) && OUTCOMES[body.outcome] ? body.outcome : null;
  const stage = outcome ? OUTCOMES[outcome] : "new";
  const place = body.placeRef != null ? book.place(body.placeRef) : book.nearest(toPoint(body.lat, body.lng));
  const google = text(body.googlePlaceId, 255);
  const [result] = await pool.execute(
    `INSERT INTO technician_prospects (name, shop, phone, phone_key, google_place_ref, place_ref, services, vehicles, tow_trucks, radius_km, goes_to_customer, stage, next_call_at, source, owner, closed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [fields.name, fields.shop ?? null, fields.phone, fields.phone_key, google, place?.ref ?? null, fields.services ?? "[]", fields.vehicles ?? "[]", fields.tow_trucks ?? "[]",
      fields.radius_km ?? null, fields.goes_to_customer ?? null, stage, CLOSED.includes(stage) ? null : fields.next_call_at ?? null, google ? "google" : "admin", text(by, 160), CLOSED.includes(stage) ? new Date(now) : null]
  );
  await pool.execute("INSERT INTO technician_prospect_events (prospect_id, outcome, note, by_name) VALUES (?, ?, ?, ?)", [result.insertId, outcome || "added", text(body.note, 500), text(by, 160)]);
  return getProspect({ pool, book, id: result.insertId });
}

export async function updateProspect({ pool, book, id, body = {} }) {
  const [row] = await rows(pool, "SELECT * FROM technician_prospects WHERE id = ? LIMIT 1", [id]);
  if (!row) return { notFound: true };
  if (row.stage === "dnc") return { error: "They asked us not to call again." };
  const { fields, error } = readInput(body, { partial: true });
  if (error) return { error };
  if (fields.phone_key && fields.phone_key !== row.phone_key) {
    const [other] = await rows(pool, "SELECT id, name FROM technician_prospects WHERE phone_key = ? AND id <> ? LIMIT 1", [fields.phone_key, id]);
    if (other) return { error: `${other.name} is already in Prospects with this number.` };
  }
  if (body.placeRef !== undefined) fields.place_ref = body.placeRef === null ? null : book.place(body.placeRef)?.ref ?? null;
  const columns = Object.keys(fields);
  if (columns.length) await pool.execute(`UPDATE technician_prospects SET ${columns.map((column) => `${column} = ?`).join(", ")} WHERE id = ?`, [...columns.map((column) => fields[column]), id]);
  return getProspect({ pool, book, id });
}

/** One call, and what came of it. */
export async function logProspectCall({ pool, book, id, body = {}, by = null, now = Date.now() }) {
  const [row] = await rows(pool, "SELECT * FROM technician_prospects WHERE id = ? LIMIT 1", [id]);
  if (!row) return { notFound: true };
  if (row.stage === "dnc") return { error: "They asked us not to call again." };
  if (row.stage === "joined") return { error: "They have already joined." };
  if (!Object.hasOwn(OUTCOMES, body.outcome)) return { error: "Choose how the call went." };
  const stage = OUTCOMES[body.outcome] || row.stage, closed = CLOSED.includes(stage);
  const at = body.nextCallAt ? toMs(body.nextCallAt) : null;
  if (body.nextCallAt && at === null) return { error: "Choose a date for the next call." };
  const next = closed ? null : body.nextCallAt === undefined ? row.next_call_at : at === null ? null : new Date(at);
  if (stage === "dnc") {
    // Keep the number only as the key that stops the next call; the rest of what they told us goes.
    await pool.execute("UPDATE technician_prospects SET stage = 'dnc', name = 'Do not call', shop = NULL, phone = NULL, services = '[]', vehicles = '[]', tow_trucks = '[]', radius_km = NULL, goes_to_customer = NULL, next_call_at = NULL, closed_at = ? WHERE id = ?", [new Date(now), id]);
    await pool.execute("UPDATE technician_prospect_events SET note = NULL WHERE prospect_id = ?", [id]);
  } else {
    await pool.execute("UPDATE technician_prospects SET stage = ?, next_call_at = ?, closed_at = ?, owner = COALESCE(owner, ?) WHERE id = ?", [stage, next, closed ? new Date(now) : null, text(by, 160), id]);
  }
  await pool.execute("INSERT INTO technician_prospect_events (prospect_id, outcome, note, by_name) VALUES (?, ?, ?, ?)", [id, body.outcome, stage === "dnc" ? null : text(body.note, 500), text(by, 160)]);
  return getProspect({ pool, book, id });
}

/** Which of these Google places we have already spoken to. */
export async function prospectsByGooglePlace({ pool, book, ids }) {
  const wanted = [...new Set((Array.isArray(ids) ? ids : []).map((id) => text(id, 255)).filter(Boolean))].slice(0, 60);
  if (!wanted.length) return { rows: [] };
  const found = await rows(pool, `SELECT * FROM technician_prospects WHERE google_place_ref IN (${wanted.map(() => "?").join(", ")})`, wanted);
  return { rows: found.map((row) => shape(row, book)) };
}

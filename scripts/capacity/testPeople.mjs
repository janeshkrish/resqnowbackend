import { randomBytes, randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { TEST_EMAIL_DOMAIN } from "./safety.mjs";

// The test's own people and bookings. Every one has an address @capacity.invalid, so they can always be
// told apart from real people, and no email could ever arrive.

const CITIES = [
  [11.0168, 76.9558, "Coimbatore"], [13.0827, 80.2707, "Chennai"], [9.9252, 78.1198, "Madurai"], [10.7905, 78.7047, "Tiruchirappalli"],
  [11.6643, 78.146, "Salem"], [11.1085, 77.3411, "Tiruppur"], [11.341, 77.7172, "Erode"], [12.9165, 79.1325, "Vellore"],
  [8.7139, 77.7567, "Tirunelveli"], [12.9716, 77.5946, "Bengaluru"],
];
const ON_DUTY = 0.3;
const BATCH = 1000;
/** Tokens for this many are saved: enough for about 7,500 people at once. */
const SAVED = { technicians: 1500, customers: 6500 };

const around = (value) => value + (Math.random() - 0.5) * 0.3;
const mark = `%@${TEST_EMAIL_DOMAIN}`;

async function insert(connection, table, columns, rows) {
  for (let from = 0; from < rows.length; from += BATCH) {
    await connection.query(`INSERT INTO ${table} (${columns.join(", ")}) VALUES ?`, [rows.slice(from, from + BATCH)]);
  }
}

async function addPeople(connection, { technicians, customers, bookings, hash, say }) {
  say(`Adding ${technicians} technicians …`);
  const helpers = Array.from({ length: technicians }, (_, index) => {
    const [lat, lng, city] = CITIES[index % CITIES.length];
    const id = randomUUID();
    const onDuty = Math.random() < ON_DUTY ? 1 : 0;
    return [id, `Test Shop ${index + 1}`, `t-${id}@${TEST_EMAIL_DOMAIN}`, `90000${String(index).padStart(5, "0")}`, hash, "approved", onDuty, onDuty, around(lat), around(lng),
      15, "flat-tire", JSON.stringify(["flat-tire", "battery"]), JSON.stringify({ car: true, bike: true }), "completed", city];
  });
  await insert(connection, "technicians", ["id", "name", "email", "phone", "password_hash", "status", "is_active", "is_available", "latitude", "longitude",
    "service_area_range", "service_type", "specialties", "vehicle_types", "registration_payment_status", "location"], helpers);
  await insert(connection, "technician_services", ["id", "technician_id", "service_domain", "vehicle_type", "visit_charge", "service_charge"],
    helpers.flatMap(([id]) => ["flat-tire", "battery"].flatMap((service) => ["car", "bike"].map((vehicle) => [randomUUID(), id, service, vehicle, 100, 200 + Math.floor(Math.random() * 10) * 10]))));

  say(`Adding ${customers} customers …`);
  const people = Array.from({ length: customers }, (_, index) => { const id = randomUUID(); return [id, `Test Customer ${index + 1}`, `c-${id}@${TEST_EMAIL_DOMAIN}`, hash, 1, "user", "approved", "9000000001"]; });
  await insert(connection, "users", ["id", "full_name", "email", "password_hash", "is_verified", "role", "status", "phone"], people);

  say(`Adding ${bookings} finished bookings …`);
  const pick = (list) => list[Math.floor(Math.random() * list.length)][0];
  const old = Array.from({ length: bookings }, (_, index) => {
    const at = new Date(Date.now() - 86_400_000 - Math.random() * 90 * 86_400_000);
    const done = index % 5 !== 0;
    return [randomUUID(), people[index % people.length][0], pick(helpers), "car-flat-tire", "car", "Test Street", done ? "completed" : "cancelled", done ? "paid" : "pending", "cash", 300, at, at];
  });
  await insert(connection, "service_requests", ["id", "user_id", "technician_id", "service_type", "vehicle_type", "address", "status", "payment_status", "payment_method", "amount", "created_at", "updated_at"], old);
  await insert(connection, "payments", ["id", "user_id", "service_request_id", "payment_method", "status", "amount", "base_amount", "platform_fee", "technician_amount", "is_settled", "payment_to_technician_status", "ledger_status", "created_at"],
    old.filter((row) => row[6] === "completed").map((row) => [randomUUID(), row[1], row[0], "cash", "completed", 330, 300, 30, 300, 1, "not_applicable", "skipped", row[10]]));
  for (const table of ["technicians", "technician_services", "users", "service_requests", "payments"]) await connection.query(`ANALYZE TABLE ${table}`);
}

/** What an earlier test left open is closed. Only the test's own people and their bookings are touched. */
async function tidy(connection, hash) {
  await connection.query("UPDATE service_requests SET status = 'cancelled', booking_dispatch_pending = 0 WHERE status NOT IN ('completed', 'cancelled', 'paid', 'closed') AND user_id IN (SELECT id FROM users WHERE email LIKE ?)", [mark]);
  await connection.query("UPDATE technicians SET password_hash = ?, current_job_id = NULL, is_available = is_active WHERE email LIKE ?", [hash, mark]);
  await connection.query("UPDATE users SET password_hash = ? WHERE email LIKE ? AND role = 'user'", [hash, mark]);
}

/**
 * Fills the database and returns what the test needs to act as these people: tokens like the ones the server
 * gives at sign-in, and one password for all of them, new each time. Filling it again adds nobody.
 */
export async function fillDatabase(connection, { technicians = 5000, customers = 20_000, bookings = 10_000, jwtSecret, adminSessionVersion = 1, say = () => {} }) {
  const password = randomBytes(18).toString("base64url");
  const hash = await bcrypt.hash(password, 10);
  const [[{ n }]] = await connection.query("SELECT COUNT(*) AS n FROM technicians WHERE email LIKE ?", [mark]);
  if (Number(n) > 0) {
    say(`The ${n} test technicians are there already; making new sign-ins for them …`);
    await tidy(connection, hash);
  } else await addPeople(connection, { technicians, customers, bookings, hash, say });

  const token = (claims) => jwt.sign(claims, jwtSecret, { expiresIn: "1d" });
  const [helpers] = await connection.query("SELECT id, email, latitude, longitude, auth_version FROM technicians WHERE email LIKE ? ORDER BY is_active DESC, id LIMIT ?", [mark, SAVED.technicians]);
  const [people] = await connection.query("SELECT id, email, auth_version FROM users WHERE email LIKE ? AND role = 'user' ORDER BY id LIMIT ?", [mark, SAVED.customers]);
  const [old] = await connection.query("SELECT user_id, MIN(id) AS id FROM service_requests WHERE status = 'completed' GROUP BY user_id");
  const bookingOf = new Map(old.map((row) => [row.user_id, row.id]));
  const adminId = randomUUID();
  return {
    madeAt: new Date().toISOString(),
    password,
    technicians: helpers.map(({ id, email, latitude, longitude, auth_version }) => ({ id, lat: Number(latitude), lng: Number(longitude),
      token: token({ id, email, type: "technician", role: "technician", sv: Number(auth_version) }) })),
    customers: people.map(({ id, email, auth_version }) => ({ id, email, booking: bookingOf.get(id) || null,
      token: token({ userId: id, email, type: "user", role: "user", sv: Number(auth_version) }) })),
    office: { id: adminId, token: token({ id: adminId, userId: adminId, email: `office@${TEST_EMAIL_DOMAIN}`, type: "admin", role: "admin", sv: Number(adminSessionVersion) || 1 }) },
  };
}

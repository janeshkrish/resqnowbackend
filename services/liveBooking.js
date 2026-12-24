// One live booking per customer and service. An old app version, or a direct call, sends no attempt
// key, so two taps used to make two bookings and send two technicians.

/** Statuses where a technician has been given the booking and it is not over. */
const WITH_TECHNICIAN = ["assigned", "accepted", "processing", "service_started", "on-the-way", "en-route", "arrived", "in_progress", "in-progress",
  "en_route_pickup", "arrived_pickup", "vehicle_loaded", "enroute_drop", "arrived_drop"];
// A forgotten booking must never stop someone who needs help, so only a recent one counts.
const RECENT_HOURS = 3;

export class LiveBookingExists extends Error {
  constructor(id) {
    super("You already have a live request for this service. Open it to follow your technician, or cancel it first.");
    this.id = id;
  }
}

/** The account was deleted while this booking was on its way (accountDeletion.js holds the same row). */
export class AccountGone extends Error {
  constructor() { super("Please sign in again."); }
}

/** The customer's live booking for this service, or null. A search that found nobody is not live. */
export async function findLiveBooking(connection, userId, serviceType) {
  const [rows] = await connection.query(
    `SELECT id FROM service_requests
     WHERE user_id = ? AND service_type = ? AND created_at > DATE_SUB(NOW(), INTERVAL ${RECENT_HOURS} HOUR)
       AND ((status = 'pending' AND dispatch_exhausted_at IS NULL) OR status IN (${WITH_TECHNICIAN.map(() => "?").join(", ")}))
     ORDER BY created_at DESC LIMIT 1`,
    [userId, serviceType, ...WITH_TECHNICIAN]
  );
  return rows?.[0]?.id ?? null;
}

/**
 * Run inside the booking's transaction, before it is saved. Holding the customer's row makes a second
 * booking sent at the same moment wait, and then find the first one.
 */
export async function refuseSecondLiveBooking(connection, userId, serviceType) {
  const [customers] = await connection.query("SELECT id, status FROM users WHERE id = ? FOR UPDATE", [userId]);
  if (customers?.[0]?.status === "deleted") throw new AccountGone();
  const existing = await findLiveBooking(connection, userId, serviceType);
  if (existing) throw new LiveBookingExists(existing);
}

import passwords from "./passwordHash.js";
import * as mailer from "./mailer.js";
import { deleteInstallationAccountLinks } from "./appAnalyticsStore.js";
import { getFileBucket } from "./fileStorage.js";
import { readRequestDetails } from "./requestDetails.js";
import { retryOnDeadlock } from "./deadlockRetry.js";
import { socketService } from "./socket.js";
import { withTransaction } from "../repositories/marketplaceRepository.js";

// A customer deletes their own account (T-44). Everything that says who they are or where they live goes.
// Payments, invoices, refunds and the jobs themselves stay, without a name: the law asks a business to keep
// its bills, and technicians keep their earnings. The empty account row stays so those records still add up.

export const DELETED_NAME = "Deleted customer";
export const DELETED_STATUS = "deleted";

const OVER = "('completed', 'cancelled', 'canceled', 'rejected', 'expired', 'paid', 'closed')";
const NOTHING_TO_PAY = "('completed', 'paid', 'refunded', 'partially_refunded')";

export class AccountDeletionRefused extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** Some tables are made only when their feature is first used. */
async function ifTableExists(work) {
  try { return await work(); } catch (error) {
    if (error?.code !== "ER_NO_SUCH_TABLE" && Number(error?.errno) !== 1146) throw error;
    return null;
  }
}

/** Keeps what the bill was based on; drops the number plate, landmark, notes, photos and voice. */
function detailsWithoutPerson(value) {
  if (value == null) return null;
  const details = readRequestDetails(value);
  return JSON.stringify({ ...details, answers: details.answers || [], landmark: "", plate: "", note: "", attachments: [] });
}

async function refuseWhileSomethingIsOpen(conn, userId) {
  const [requests] = await conn.query(
    `SELECT LOWER(TRIM(COALESCE(status, ''))) IN ${OVER} AS is_over
     FROM service_requests
     WHERE user_id = ?
       AND (LOWER(TRIM(COALESCE(status, ''))) NOT IN ${OVER}
         OR (LOWER(TRIM(COALESCE(status, ''))) IN ('completed', 'closed') AND LOWER(TRIM(COALESCE(payment_status, ''))) NOT IN ${NOTHING_TO_PAY}))
     FOR UPDATE`,
    [userId]
  );
  if (requests.some((row) => !Number(row.is_over))) {
    throw new AccountDeletionRefused(409, "BOOKING_OPEN", "You have a request that is still open. Cancel it or wait until it is finished, then delete your account.");
  }
  if (requests.length) {
    throw new AccountDeletionRefused(409, "PAYMENT_OPEN", "One of your requests is not paid yet. Pay it first, then delete your account.");
  }
}

async function forgetRequests(conn, userId) {
  const [requests] = await conn.query("SELECT id, request_details_json FROM service_requests WHERE user_id = ?", [userId]);
  if (!requests.length) return;
  // The place is kept to about one kilometre: enough to know where help was needed, not whose home it was.
  await conn.query(
    `UPDATE service_requests
     SET contact_name = NULL, contact_email = NULL, contact_phone = NULL, address = NULL, drop_address = NULL, description = NULL,
         location_lat = ROUND(location_lat, 2), location_lng = ROUND(location_lng, 2),
         customer_location_lat = ROUND(customer_location_lat, 2), customer_location_lng = ROUND(customer_location_lng, 2),
         drop_latitude = ROUND(drop_latitude, 2), drop_longitude = ROUND(drop_longitude, 2),
         route_metadata_json = NULL, updated_at = updated_at
     WHERE user_id = ?`,
    [userId]
  );
  for (const request of requests) {
    if (request.request_details_json == null) continue;
    await conn.query("UPDATE service_requests SET request_details_json = ?, updated_at = updated_at WHERE id = ?", [detailsWithoutPerson(request.request_details_json), request.id]);
  }
  const mine = "(SELECT id FROM service_requests WHERE user_id = ?)";
  await conn.query(`DELETE FROM request_attachments WHERE request_id IN ${mine}`, [userId]);
  await conn.query(`DELETE FROM technician_location_history WHERE service_request_id IN ${mine}`, [userId]);
  await conn.query(`UPDATE job_monitoring_alerts SET customer_lat = NULL, customer_lng = NULL WHERE service_request_id IN ${mine}`, [userId]);
}

/** Removes the person from the database; returns the stored files that still have to be deleted from the bucket. */
async function forgetCustomer(conn, user) {
  const email = String(user.email || "").trim().toLowerCase();
  await forgetRequests(conn, user.id);

  const [files] = await conn.query("SELECT storage_key FROM files WHERE owner_type = 'user' AND owner_id = ?", [user.id]);
  await conn.query("DELETE FROM files WHERE owner_type = 'user' AND owner_id = ?", [user.id]);

  await conn.query("DELETE FROM device_tokens WHERE user_id = ? AND user_type = 'user'", [user.id]);
  await conn.query("DELETE FROM user_vehicles WHERE user_id = ?", [user.id]);
  await conn.query("DELETE FROM account_notes WHERE user_id = ?", [user.id]);
  await ifTableExists(() => conn.query("DELETE FROM google_login_codes WHERE user_id = ?", [user.id]));
  await ifTableExists(() => conn.query("DELETE FROM password_recovery_tokens WHERE account_id = ? AND account_role = 'user'", [user.id]));
  await ifTableExists(() => conn.query("DELETE FROM voice_learning_conversations WHERE user_id = ?", [user.id]));
  await ifTableExists(() => conn.query("DELETE FROM voice_learning_consents WHERE user_id = ?", [user.id]));
  if (email) {
    await ifTableExists(() => conn.query("DELETE FROM otp_requests WHERE email = ?", [email]));
    await ifTableExists(() => conn.query("UPDATE page_visit SET user_name = NULL, user_email = NULL, user_phone = NULL WHERE user_email = ?", [email]));
  }
  await deleteInstallationAccountLinks({ connection: conn, kind: "user", accountId: user.id });

  await conn.query(
    `UPDATE users
     SET full_name = ?, email = NULL, password_hash = NULL, recovery_email = NULL, recovery_email_verified_at = NULL, google_id = NULL,
         firebase_uid = NULL, phone = NULL, phone_e164 = NULL, birthday = NULL, gender = NULL, settings = NULL, subscription = 'free',
         is_verified = 0, status = ?, auth_version = auth_version + 1
     WHERE id = ?`,
    [DELETED_NAME, DELETED_STATUS, user.id]
  );
  return files.map((file) => file.storage_key).filter(Boolean);
}

async function sendGoodbye({ email, name, sendMail }) {
  if (!email) return;
  await sendMail({
    to: email,
    subject: "Your ResQNow account is deleted",
    text: `Hello ${name || "there"},\n\nYour ResQNow account is deleted. Your name, email, phone number, addresses, vehicles and photos are removed.\n\nWe keep the bills of finished jobs without your name on the account, because the law asks us to.\n\nIf you did not do this, write to support@resqnow.com at once.\n\nResQNow Team`,
  });
}

export function createAccountDeletion({
  getPool,
  compare = (password, hash) => passwords.compare(password, hash),
  sendMail = mailer.sendMail,
  bucket = getFileBucket,
  revokeSessions = (role, id) => socketService.revokeSessions(role, id),
  onError = (what, error) => console.error(`[Account deletion] ${what}:`, error?.message || error),
}) {
  /** Somebody who picks up an unlocked phone must not be able to delete the account by tapping twice. */
  async function confirmIdentity(user, { password, confirm }) {
    if (user.password_hash) {
      if (typeof password !== "string" || !password) throw new AccountDeletionRefused(400, "PASSWORD_REQUIRED", "Type your password to delete your account.");
      if (Buffer.byteLength(password) > 72 || !(await compare(password, user.password_hash))) {
        throw new AccountDeletionRefused(404, "WRONG_PASSWORD", "That password is not right.");
      }
      return;
    }
    if (String(confirm || "").trim().toUpperCase() !== "DELETE") {
      throw new AccountDeletionRefused(400, "CONFIRM_REQUIRED", "Type DELETE to delete your account.");
    }
  }

  return async function deleteAccount({ userId, password, confirm }) {
    const pool = await getPool();
    const [[known]] = await pool.query("SELECT id, password_hash, auth_version, role, status FROM users WHERE id = ? LIMIT 1", [userId]);
    if (!known || known.status === DELETED_STATUS) throw new AccountDeletionRefused(404, "NOT_FOUND", "This account no longer exists.");
    if (String(known.role || "user").toLowerCase() === "admin") throw new AccountDeletionRefused(403, "NOT_A_CUSTOMER", "Only a customer account can be deleted here.");
    await confirmIdentity(known, { password, confirm });

    const { user, files } = await retryOnDeadlock(() => withTransaction(pool, async (conn) => {
      // A new booking holds the customer's row too (liveBooking.js), so none can start in between.
      const [[row]] = await conn.query("SELECT id, full_name, email, auth_version FROM users WHERE id = ? FOR UPDATE", [userId]);
      if (!row || Number(row.auth_version) !== Number(known.auth_version)) {
        throw new AccountDeletionRefused(409, "ACCOUNT_CHANGED", "Your account changed a moment ago. Please sign in and try again.");
      }
      await refuseWhileSomethingIsOpen(conn, userId);
      return { user: row, files: await forgetCustomer(conn, row) };
    }));

    // The account is gone; nothing below may turn that into an error for the customer.
    try { await revokeSessions("user", userId); } catch (error) { onError("other devices were not signed out", error); }
    const store = files.length ? bucket() : null;
    const removed = await Promise.allSettled(store ? files.map((key) => store.remove(key)) : []);
    for (const one of removed) if (one.status === "rejected") onError("a file was not removed from storage", one.reason);
    void sendGoodbye({ email: user.email, name: user.full_name, sendMail }).catch((error) => onError("the email was not sent", error));
    return { deleted: true };
  };
}

import { getFrontendUrl } from "../config/network.js";
import { recordId, isRecordId } from "../models/identifiers.js";
import { escapeHtml } from "../utils/escapeHtml.js";
import * as mailer from "./mailer.js";
import { readConfirmEmailToken, signConfirmEmailToken } from "./loginToken.js";

// Confirming the email address of an account that an admin made (POST /api/admin/users).

export async function sendConfirmEmail({ userId, email, name }, { sendMail = mailer.sendMail } = {}) {
  const url = `${getFrontendUrl()}/confirm-email?token=${encodeURIComponent(signConfirmEmailToken({ userId, email }))}`;
  await sendMail({
    to: email,
    subject: "Confirm your email for ResQNow",
    html: `Hello ${escapeHtml(name)},<br><br>An account was made for you at ResQNow. Please confirm your email address:<br><br><a href="${escapeHtml(url)}">Confirm email</a><br><br>The link works for 24 hours. If it has expired, sign in and we will send you a new one.<br><br>Regards,<br>ResQNow Team`,
    text: `Hello ${name},\n\nAn account was made for you at ResQNow. Please confirm your email address:\n\n${url}\n\nThe link works for 24 hours. If it has expired, sign in and we will send you a new one.\n\nRegards,\nResQNow Team`,
  });
}

/** Confirms the address in the link. False when the link is wrong, too old, or for an address the account no longer has. */
export async function confirmEmail(pool, token) {
  let claims;
  try { claims = readConfirmEmailToken(token); } catch { return false; }
  const userId = recordId(claims.userId);
  if (!isRecordId(userId)) return false;
  const [rows] = await pool.query("SELECT id FROM users WHERE id = ? AND email = ? LIMIT 1", [userId, claims.email]);
  if (!rows.length) return false;
  // The person has shown the inbox is theirs, so it can also be used to recover the account.
  await pool.execute(
    `UPDATE users SET is_verified = 1,
       recovery_email_verified_at = IF(recovery_email IS NULL, UTC_TIMESTAMP(3), recovery_email_verified_at),
       recovery_email = COALESCE(recovery_email, email)
     WHERE id = ?`,
    [userId]
  );
  return true;
}

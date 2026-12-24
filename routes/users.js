import { enforceOtpRateLimit, OTP_COOLDOWN_SECONDS } from "../models/otp.js";
import { recordId, isRecordId } from "../models/identifiers.js";
import crypto from "node:crypto";
import { Router } from "express";
import * as db from "../db.js";
import * as mail from "../services/mailer.js";
import { socketService } from "../services/socket.js";
import passwords from "../services/passwordHash.js";
import { passwordMatches } from "../services/passwordCheck.js";
import jwt from "jsonwebtoken";
import { signAdminToken, verifyUser } from "../middleware/auth.js";
import { adminEmail as configuredAdminEmail, checkAdminLogin } from "../services/adminCredentials.js";
import { loginThrottle, emailFromBody } from "../services/loginThrottle.js";
import { sendEventEmail } from "../utils/eventEmail.js";
import { handlePhoneLogin } from "../services/phoneLogin.js";
import { parseSettingsValue } from "../utils/notificationSettings.js";
import { safeRequestId } from "../middleware/requestLog.js";
import { confirmEmail, sendConfirmEmail } from "../services/confirmEmail.js";
import { passwordProblem } from "../services/passwordRules.js";
import { readProfileChanges } from "../services/profileInput.js";
import { escapeHtml } from "../utils/escapeHtml.js";
import { textProblem } from "../utils/textInput.js";
import { getFrontendUrl } from "../config/network.js";
import { SharedLimitStore } from "../middleware/limiter.js";
import { AccountDeletionRefused, createAccountDeletion } from "../services/accountDeletion.js";

const router = Router();


const JWT_SECRET = String(process.env.JWT_SECRET || "").trim();

function signUserToken(userId, email, authVersion = 0) {
  if (!JWT_SECRET) {
    throw new Error("JWT is not configured.");
  }
  return jwt.sign({ userId, email, type: "user", role: "user", sv: Number(authVersion) }, JWT_SECRET, { expiresIn: "7d" });
}

const DEFAULT_USER_SETTINGS = Object.freeze({
  appearance: {
    theme: "system",
    force_dark_mode: false
  },
  notifications: {
    service_updates_email: true,
    marketing_email: true,
    // Kept only so older app versions still read a value; trip_alerts is the switch (#18).
    push_alerts: false,
    trip_alerts: true
  },
  navigation: {
    mobile_bottom_nav_enabled: true,
    auto_hide_bottom_nav: true
  },
  privacy: {
    email_visibility: "verified_only"
  }
});

const isPlainObject = (value) => !!value && typeof value === "object" && !Array.isArray(value);

const parseSettings = parseSettingsValue;

export const normalizeUserSettings = (existingValue, patchValue = null) => {
  const existing = parseSettings(existingValue);
  const patch = parseSettings(patchValue);

  const merged = {
    appearance: {
      ...DEFAULT_USER_SETTINGS.appearance,
      ...(isPlainObject(existing.appearance) ? existing.appearance : {}),
      ...(isPlainObject(patch.appearance) ? patch.appearance : {})
    },
    notifications: {
      ...DEFAULT_USER_SETTINGS.notifications,
      ...(isPlainObject(existing.notifications) ? existing.notifications : {}),
      ...(isPlainObject(patch.notifications) ? patch.notifications : {})
    },
    navigation: {
      ...DEFAULT_USER_SETTINGS.navigation,
      ...(isPlainObject(existing.navigation) ? existing.navigation : {}),
      ...(isPlainObject(patch.navigation) ? patch.navigation : {})
    },
    privacy: {
      ...DEFAULT_USER_SETTINGS.privacy,
      ...(isPlainObject(existing.privacy) ? existing.privacy : {}),
      ...(isPlainObject(patch.privacy) ? patch.privacy : {})
    }
  };

  if (!["light", "dark", "system"].includes(String(merged.appearance.theme || ""))) {
    merged.appearance.theme = "system";
  }
  merged.appearance.force_dark_mode = !!merged.appearance.force_dark_mode;
  merged.notifications.service_updates_email = !!merged.notifications.service_updates_email;
  merged.notifications.marketing_email = !!merged.notifications.marketing_email;
  // An older app version flips push_alerts; treat that flip as the trip alerts switch.
  const patchNotifications = isPlainObject(patch.notifications) ? patch.notifications : {};
  if (typeof patchNotifications.push_alerts === "boolean" && !("trip_alerts" in patchNotifications)) {
    merged.notifications.trip_alerts = patchNotifications.push_alerts;
  }
  merged.notifications.trip_alerts = merged.notifications.trip_alerts !== false;
  merged.notifications.push_alerts = merged.notifications.trip_alerts;
  merged.navigation.mobile_bottom_nav_enabled = merged.navigation.mobile_bottom_nav_enabled !== false;
  merged.navigation.auto_hide_bottom_nav = merged.navigation.auto_hide_bottom_nav !== false;

  return merged;
};

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function toPositiveInt(value, fallback) {
  const parsed = Number.parseInt(String(value ?? ""), 10);
  if (Number.isNaN(parsed) || parsed <= 0) return fallback;
  return parsed;
}

function buildRequestId(req) {
  // Same id as the request log line when it set one; otherwise only a safe client id (#28).
  return req.requestId || safeRequestId(req.get("x-request-id"), "otp");
}

function maskEmail(email) {
  const value = String(email || "").trim();
  if (!value || !value.includes("@")) return "";
  const [name, domain] = value.split("@");
  if (!name || !domain) return "";
  if (name.length < 3) return `${name[0] || "*"}***@${domain}`;
  return `${name.slice(0, 2)}***@${domain}`;
}

const OTP_TTL_MINUTES = toPositiveInt(process.env.OTP_TTL_MINUTES, 5);
const OTP_DEBUG_ROUTE_ENABLED = String(process.env.OTP_DEBUG_ROUTE_ENABLED || "").toLowerCase() === "true";
const OTP_DEBUG_TOKEN = String(process.env.OTP_DEBUG_TOKEN || "").trim();
// One new confirmation link a minute for each account, counted for all servers together.
const confirmEmails = new SharedLimitStore("confirm-email");
confirmEmails.init({ windowMs: OTP_COOLDOWN_SECONDS * 1000 });

async function handleSendOtp(req, res, { debug = false } = {}) {
  const requestId = buildRequestId(req);
  const startedAt = Date.now();
  const clientIp = req.ip || req.connection?.remoteAddress || "unknown";

  try {
    const { name, email, password } = req.body;
    const wrongText = textProblem(req.body, { name: { label: "The name", max: 120 }, email: { label: "The email address", max: 255 } });
    if (wrongText) return res.status(400).json(wrongText);
    const normalizedEmail = (email || "").trim().toLowerCase();
    const trimmedName = (name || "").trim();

    if (debug) {
      console.log("[OTP][DEBUG] Incoming request", {
        requestId,
        clientIp,
        hasName: !!trimmedName,
        hasEmail: !!normalizedEmail,
        hasPassword: !!password,
        email: maskEmail(normalizedEmail),
        headers: {
          origin: req.get("origin") || null,
          userAgent: req.get("user-agent") || null,
        },
      });
    } else {
      console.log("[OTP] Request received", {
        requestId,
        clientIp,
        email: maskEmail(normalizedEmail),
      });
    }

    if (!trimmedName || !normalizedEmail || !password) {
      return res.status(400).json({ error: "Name, email and password are required." });
    }
    const badPassword = passwordProblem(password);
    if (badPassword) return res.status(400).json({ error: badPassword });
    if (!EMAIL_REGEX.test(normalizedEmail)) {
      return res.status(400).json({ error: "Invalid email format." });
    }

    // The answer is the same for every address, so this can't be used to find out who has an account.
    // The owner of an existing account gets an email that says so, and no code.
    const hasAccount = (await db.query("SELECT id FROM users WHERE email = ? LIMIT 1", [normalizedEmail])).length > 0;

    const pool = await db.getPool();
    const rateLimit = await enforceOtpRateLimit(pool, normalizedEmail);
    if (!rateLimit.allowed) {
      if (rateLimit.retryAfterSeconds) {
        res.setHeader("Retry-After", String(rateLimit.retryAfterSeconds));
      }
      return res.status(429).json({
        success: false,
        error: rateLimit.error,
      });
    }

    const mailerCheck = await mail.verifyMailerConnectionDetailed({ requestId });
    if (!mailerCheck.ok) {
      console.error("[OTP] Mailer verification failed", {
        requestId,
        clientIp,
        email: maskEmail(normalizedEmail),
        reason: mailerCheck.reason,
        snapshot: mailerCheck.snapshot,
        error: mailerCheck.error || null,
      });
      return res.status(500).json({
        success: false,
        error: "Unable to send OTP email right now. Please try again shortly.",
        message: "Failed to send OTP",
      });
    }

    // Never logged: whoever reads the server logs could finish someone else's sign-up. For an existing
    // account a code is made and saved as well, but sent to nobody, so a wrong code also answers the same.
    const otp = String(crypto.randomInt(100000, 1000000));
    const otpHash = await passwords.hash(otp, 10);
    const expiresAt = new Date(Date.now() + OTP_TTL_MINUTES * 60 * 1000);

    await pool.execute(
      "UPDATE otp_requests SET otp_hash = ?, expires_at = ? WHERE email = ?",
      [otpHash, expiresAt, normalizedEmail]
    );
    const otpRequestId = rateLimit.otpRequestId;

    try {
      await mail.sendMail(hasAccount ? accountExistsMail(normalizedEmail) : {
        to: normalizedEmail,
        subject: "Your OTP for ResQNow",
        html: `Hello ${escapeHtml(trimmedName)},<br><br>Your OTP for verification is: <b>${otp}</b><br><br>It expires in ${OTP_TTL_MINUTES} minutes.<br><br>Regards,<br>ResQNow Team`,
        text: `Hello ${trimmedName},\n\nYour OTP for verification is: ${otp}\n\nIt expires in ${OTP_TTL_MINUTES} minutes.\n\nRegards,\nResQNow Team`,
      });
    } catch (sendError) {
      const emailError = mail.getEmailErrorDetails(sendError);
      console.error("[OTP] Email send failed", {
        requestId,
        clientIp,
        email: maskEmail(normalizedEmail),
        otpRequestId,
        emailError,
      });
      try {
        await pool.execute("UPDATE otp_requests SET otp_hash = NULL, expires_at = NULL WHERE email = ? AND otp_hash = ?", [normalizedEmail, otpHash]);
      } catch (cleanupError) {
        console.error("[OTP] Failed to cleanup OTP row after email failure", {
          requestId,
          otpRequestId,
          cleanupError: cleanupError?.stack || cleanupError?.message || cleanupError,
        });
      }
      return res.status(500).json({
        success: false,
        error: "Unable to deliver OTP email at the moment. Please try again.",
        message: "Failed to send OTP",
      });
    }

    const durationMs = Date.now() - startedAt;
    console.log("[OTP] Sent successfully", {
      requestId,
      clientIp,
      email: maskEmail(normalizedEmail),
      durationMs,
    });

    const responsePayload = {
      success: true,
      message: "OTP sent to your email.",
    };

    if (debug) {
      responsePayload.debug = {
        requestId,
        durationMs,
        mailer: mailerCheck.snapshot,
      };
    }

    return res.status(200).json(responsePayload);
  } catch (error) {
    console.error("[OTP] send-otp route failed", {
      requestId,
      clientIp,
      error: error?.stack || error?.message || error,
    });
    const responsePayload = {
      success: false,
      error: "Internal server error while processing OTP request.",
      message: "Failed to send OTP",
    };
    if (debug) {
      responsePayload.debug = {
        requestId,
        message: error?.message || String(error),
      };
    }
    return res.status(500).json(responsePayload);
  }
}

function accountExistsMail(email) {
  const login = `${getFrontendUrl()}/login`;
  return {
    to: email,
    subject: "You already have a ResQNow account",
    text: `Hello,\n\nSomeone, probably you, tried to sign up for ResQNow with this email address. You already have an account.\n\nLog in: ${login}\nIf you forgot your password, choose "Forgot password" on that page.\n\nIf this was not you, you can ignore this email.\n\nResQNow Team`,
    html: `Hello,<br><br>Someone, probably you, tried to sign up for ResQNow with this email address. You already have an account.<br><br><a href="${escapeHtml(login)}">Log in to ResQNow</a><br>If you forgot your password, choose "Forgot password" on that page.<br><br>If this was not you, you can ignore this email.<br><br>ResQNow Team`,
  };
}

// 1. Send OTP (Step 1 of Registration)
router.post("/send-otp", async (req, res) => {
  return handleSendOtp(req, res, { debug: false });
});

// Temporary production debug endpoint for OTP mail flow.
router.post("/send-otp-debug", async (req, res) => {
  if (!OTP_DEBUG_ROUTE_ENABLED) {
    return res.status(404).json({ error: "Not found." });
  }
  if (OTP_DEBUG_TOKEN && req.get("x-debug-token") !== OTP_DEBUG_TOKEN) {
    return res.status(403).json({ error: "Forbidden." });
  }
  return handleSendOtp(req, res, { debug: true });
});

// 2. Verify OTP and Create User (Step 2 of Registration)
router.post("/verify-otp", loginThrottle({ kind: "otp", scope: "otp", account: emailFromBody }), async (req, res) => {
  try {
    const { email, password } = req.body;
    const otp = String(req.body.otp ?? "").trim();
    const name = String(req.body.name ?? "").trim();
    const normalizedEmail = String(email || "").trim().toLowerCase();
    const clientIp = req.ip || req.connection.remoteAddress;

    console.log(`[AUTH OTP-VERIFY] Attempt from ${clientIp} for ${maskEmail(normalizedEmail)}`);

    if (!normalizedEmail || !otp || !name || !password) {
      console.warn(`[AUTH OTP-VERIFY] Missing fields from ${clientIp}`);
      return res.status(400).json({ error: "Missing required fields." });
    }
    const badPassword = passwordProblem(password);
    if (badPassword) return res.status(400).json({ error: badPassword });

    const pool = await db.getPool();

    // Verify OTP
    const [otps] = await pool.query(
      "SELECT id, otp_hash, expires_at FROM otp_requests WHERE email = ? AND expires_at > NOW() LIMIT 1",
      [normalizedEmail]
    );

    if (otps.length === 0) {
      console.warn(`[AUTH OTP-VERIFY] Invalid or expired OTP from ${clientIp} for ${maskEmail(normalizedEmail)}`);
      return res.status(400).json({ error: "Invalid or expired OTP." });
    }

    const validOtp = await passwords.compare(otp, otps[0].otp_hash);
    if (!validOtp) {
      console.warn(`[AUTH OTP-VERIFY] Wrong OTP from ${clientIp} for ${maskEmail(normalizedEmail)}`);
      return res.status(400).json({ error: "Invalid OTP." });
    }

    // Double check user existence
    const [existing] = await pool.query("SELECT id FROM users WHERE email = ? LIMIT 1", [normalizedEmail]);
    if (existing.length > 0) {
      console.warn(`[AUTH OTP-VERIFY] User already exists from ${clientIp} for ${maskEmail(normalizedEmail)}`);
      return res.status(409).json({ error: "User already registered." });
    }

    // Create User
    const passwordHash = await passwords.hash(password, 10);
    const [result] = await pool.execute(
      "INSERT INTO users (full_name, email, password_hash, recovery_email, recovery_email_verified_at, role, is_verified, status) VALUES (?, ?, ?, ?, UTC_TIMESTAMP(3), 'user', 1, 'approved')",
      [name, normalizedEmail, passwordHash, normalizedEmail]
    );

    const userId = result.insertId;
    const token = signUserToken(userId, normalizedEmail);

    // Cleanup OTPs
    await pool.execute("UPDATE otp_requests SET otp_hash = NULL, expires_at = NULL WHERE email = ?", [normalizedEmail]);

    void sendEventEmail("USER_REGISTER", {
      name,
      email: normalizedEmail,
    });

    console.log(`[AUTH OTP-VERIFY] ✅ Success - User created for ${maskEmail(normalizedEmail)} from ${clientIp}`);

    res.status(201).json({
      token,
      user: {
        id: userId,
        name: name,
        email: normalizedEmail,
        isVerified: true
      }
    });

  } catch (err) {
    console.error("[Verify OTP Error]", err);
    res.status(500).json({ error: "Verification failed." });
  }
});

// Accounts made by an admin: the link in their email opens /confirm-email, which calls this.
router.get("/confirm-email", async (req, res) => {
  try {
    if (!(await confirmEmail(await db.getPool(), req.query.token))) {
      return res.status(400).json({ error: "This link is not valid or has expired. Sign in and we will send you a new one." });
    }
    return res.json({ message: "Email confirmed. You can now log in." });
  } catch (err) {
    console.error("[Confirm email]", err);
    return res.status(500).json({ error: "We could not confirm your email. Please try again." });
  }
});

/** A new confirmation link for someone who knows the password; at most one a minute for each account. */
async function sendNewConfirmEmail(user) {
  const { totalHits } = await confirmEmails.increment(user.email);
  if (totalHits > 1) return true;
  try {
    await sendConfirmEmail({ userId: user.id, email: user.email, name: user.full_name });
    return true;
  } catch (error) {
    await confirmEmails.resetKey(user.email);
    console.error("[AUTH LOGIN] Confirmation email failed:", error?.message || error);
    return false;
  }
}

// 3. Login
const SIGN_IN_FAILED = "Invalid email or password. If you signed up with Google, use Continue with Google.";

router.post('/login', loginThrottle({ scope: "user", account: emailFromBody }), async (req, res) => {
  try {
    const { email, password } = req.body;
    const normalizedEmail = (email || "").trim().toLowerCase();
    const rawPassword = String(password || "");
    const clientIp = req.ip || req.connection.remoteAddress;

    console.log(`[AUTH LOGIN] Attempt from ${clientIp} for ${maskEmail(normalizedEmail)}`);

    if (!normalizedEmail || !rawPassword) {
      console.warn(`[AUTH LOGIN] Missing credentials from ${clientIp}`);
      return res.status(400).json({ error: "Email and password are required." });
    }

    // The admin can also sign in from this login page. Same rules as /api/admin/login:
    // password checked against ADMIN_PASSWORD_HASH (the plaintext ADMIN_PASSWORD is
    // never accepted), 8-hour token versioned by ADMIN_SESSION_VERSION, and this
    // route's login throttle. Any failure gets the same generic 401 as customers.
    if (normalizedEmail === configuredAdminEmail()) {
      const outcome = await checkAdminLogin(normalizedEmail, rawPassword);
      if (outcome !== "ok") {
        console.warn(`[AUTH LOGIN] Admin sign-in rejected (${outcome}) from ${clientIp}`);
        return res.status(401).json({ error: SIGN_IN_FAILED });
      }
      const token = await signAdminToken(normalizedEmail);
      console.log(`[AUTH LOGIN] Admin login success from ${clientIp}`);
      return res.json({
        token,
        role: "admin",
        user: {
          id: jwt.decode(token).id,
          name: "Admin",
          email: normalizedEmail,
          isVerified: true,
          role: "admin",
        },
      });
    }

    const [user] = await db.query("SELECT * FROM users WHERE email = ? LIMIT 1", [normalizedEmail]);

    // Password first, with one answer for every failure (and the same time, see passwordMatches),
    // so sign-in can't be used to learn which emails have an account (#39).
    if (!(await passwordMatches(rawPassword, user?.password_hash))) {
      const reason = !user ? "unknown email" : (user.password_hash ? "wrong password" : "no password (Google sign-in)");
      console.warn(`[AUTH LOGIN] Rejected (${reason}): ${maskEmail(normalizedEmail)} from ${clientIp}`);
      return res.status(401).json({ error: SIGN_IN_FAILED });
    }

    if (!user.is_verified) {
      console.warn(`[AUTH LOGIN] User not verified: ${maskEmail(normalizedEmail)} from ${clientIp}`);
      const sent = await sendNewConfirmEmail(user);
      return res.status(403).json({
        code: "EMAIL_NOT_CONFIRMED",
        error: sent
          ? "Confirm your email first. We sent a link to your inbox: open it, then log in here."
          : "Confirm your email first. We could not send the link right now. Please try again in a few minutes.",
      });
    }

    const token = signUserToken(user.id, user.email, user.auth_version || 0);
    console.log(`[AUTH LOGIN] ✅ Success for ${maskEmail(normalizedEmail)} from ${clientIp}`);

    res.json({
      token,
      role: "user",
      user: {
        id: user.id,
        name: user.full_name,
        email: user.email,
        isVerified: true,
        role: "user",
      },
    });

  } catch (err) {
    console.error("[User Login Error]", err);
    return res.status(500).json({ error: "Login failed." });
  }
});

// 3b. Login with a mobile number verified by Firebase
router.post('/phone-login', (req, res) => {
  return handlePhoneLogin(req, res, { getPool: db.getPool, signToken: signUserToken });
});


// 4. Update Profile
router.put('/:id', verifyUser, async (req, res) => {
  try {
    const userId = req.params.id;
    // Security check: Ensure token user matches param user (or is admin - omitted for now)
    if (String(req.user.userId || req.user.id) !== String(userId)) {
      return res.status(403).json({ error: "Forbidden: Cannot update other users." });
    }

    const { changes, problem } = readProfileChanges(req.body);
    if (problem) return res.status(400).json(problem);
    const updates = Object.keys(changes).map((column) => `${column} = ?`);
    const values = Object.values(changes);

    if (updates.length === 0) {
      return res.status(400).json({ error: "No fields to update." });
    }

    values.push(userId);

    const sql = `UPDATE users SET ${updates.join(", ")} WHERE id = ?`;

    // console.log("Executing Update:", sql, values); // Debug

    const pool = await db.getPool();
    await pool.execute(sql, values);

    // Fetch updated user to return
    const [rows] = await pool.query("SELECT id, full_name, email, phone, birthday, gender, is_verified, subscription, google_id FROM users WHERE id = ?", [userId]);
    const updatedUser = rows[0];

    res.json({
      message: "Profile updated successfully.",
      user: {
        id: updatedUser.id,
        name: updatedUser.full_name,
        email: updatedUser.email,
        phone: updatedUser.phone,
        birthday: updatedUser.birthday,
        gender: updatedUser.gender,
        isVerified: !!updatedUser.is_verified,
        subscription: updatedUser.subscription,
        googleId: updatedUser.google_id
      }
    });

  } catch (err) {
    console.error("[Update Profile Error]", err);
    res.status(500).json({ error: "Failed to update profile." });
  }
});

// 5. Delete my account. POST, because some networks drop the body of a DELETE.
const deleteAccount = createAccountDeletion({ getPool: db.getPool });
router.post('/me/delete', verifyUser, loginThrottle({ scope: "user-delete", account: (req) => req.user?.userId || req.user?.id }), async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const { password, confirm } = req.body || {};
    return res.json(await deleteAccount({ userId: req.user.userId || req.user.id, password, confirm }));
  } catch (err) {
    if (err instanceof AccountDeletionRefused) return res.status(err.status).json({ code: err.code, error: err.message });
    console.error("[Delete account]", err);
    return res.status(500).json({ error: "Your account could not be deleted. Nothing was changed. Please try again." });
  }
});

router.get('/me/settings', verifyUser, async (req, res) => {
  try {
    const userId = req.user.userId || req.user.id;
    const pool = await db.getPool();
    const [rows] = await pool.query("SELECT settings FROM users WHERE id = ? LIMIT 1", [userId]);
    if (rows.length === 0) {
      return res.status(404).json({ error: "User not found." });
    }
    return res.json(normalizeUserSettings(rows[0]?.settings));
  } catch (err) {
    console.error("[Get User Settings Error]", err);
    return res.status(500).json({ error: "Failed to fetch settings." });
  }
});

router.patch('/me/settings', verifyUser, async (req, res) => {
  try {
    const userId = req.user.userId || req.user.id;
    if (!isPlainObject(req.body)) {
      return res.status(400).json({ error: "Invalid settings payload." });
    }

    const pool = await db.getPool();
    const [rows] = await pool.query("SELECT settings FROM users WHERE id = ? LIMIT 1", [userId]);
    if (rows.length === 0) {
      return res.status(404).json({ error: "User not found." });
    }

    const settings = normalizeUserSettings(rows[0]?.settings, req.body);
    await pool.execute("UPDATE users SET settings = ? WHERE id = ?", [JSON.stringify(settings), userId]);

    socketService.notifyUser(userId, "user:settings_update", settings);

    return res.json({
      success: true,
      settings
    });
  } catch (err) {
    console.error("[Update User Settings Error]", err);
    return res.status(500).json({ error: "Failed to update settings." });
  }
});

router.post('/reviews', verifyUser, async (req, res) => {
  try {
    const authUserId = req.user.userId || req.user.id;
    const technician_id = req.body?.technician_id ?? req.body?.technicianId;
    const request_id = req.body?.request_id ?? req.body?.requestId ?? null;
    const rating = req.body?.rating;
    const comment = req.body?.comment;

    if (!authUserId) {
      return res.status(401).json({ error: "Unauthorized user context." });
    }

    const normalizedTechnicianId = recordId(technician_id);
    const normalizedRating = Number(rating);
    const normalizedRequestId =
      request_id === null || request_id === undefined || String(request_id).trim() === ""
        ? null
        : recordId(request_id);

    if (!technician_id || !rating) {
      return res.status(400).json({ error: "Missing required fields for review." });
    }
    if (!isRecordId(normalizedTechnicianId)) {
      return res.status(400).json({ error: "Invalid technician id." });
    }
    if (!Number.isFinite(normalizedRating) || normalizedRating < 1 || normalizedRating > 5) {
      return res.status(400).json({ error: "Rating must be between 1 and 5." });
    }
    if (normalizedRequestId === null) {
      return res.status(400).json({ error: "Choose the booking you want to review." });
    }
    if (!isRecordId(normalizedRequestId)) {
      return res.status(400).json({ error: "Invalid request id." });
    }

    const pool = await db.getPool();
    const [requestRows] = await pool.query(
      "SELECT id, user_id, technician_id, status FROM service_requests WHERE id = ? LIMIT 1",
      [normalizedRequestId]
    );
    if (requestRows.length === 0) {
      return res.status(404).json({ error: "Service request not found." });
    }
    const request = requestRows[0];
    if (String(request.user_id) !== String(authUserId)) {
      return res.status(403).json({ error: "You can only review your own request." });
    }
    if (String(request.technician_id) !== String(normalizedTechnicianId)) {
      return res.status(400).json({ error: "Technician mismatch for this request." });
    }
    if (!['completed', 'paid', 'closed'].includes(String(request.status || '').toLowerCase())) {
      return res.status(400).json({ error: "Review allowed only after completion/payment." });
    }

    const [existing] = await pool.query(
      "SELECT id FROM reviews WHERE user_id = ? AND technician_id = ? AND service_request_id = ? LIMIT 1",
      [authUserId, normalizedTechnicianId, normalizedRequestId]
    );
    if (existing.length > 0) {
      return res.status(409).json({ error: "Review already submitted for this request." });
    }

    const [userRows] = await pool.query("SELECT full_name FROM users WHERE id = ? LIMIT 1", [authUserId]);
    const reviewerName = userRows[0]?.full_name || "Customer";

    const [insertResult] = await pool.execute(
      "INSERT INTO reviews (user_id, technician_id, rating, comment, service_request_id) VALUES (?, ?, ?, ?, ?)",
      [authUserId, normalizedTechnicianId, normalizedRating, comment || '', normalizedRequestId]
    );

    // Update technician average rating. Old reviews that name no booking could come from anyone, so
    // they are left out. MySQL sends an average as text.
    const [rows] = await pool.query("SELECT AVG(rating) as avg_rating FROM reviews WHERE technician_id = ? AND service_request_id IS NOT NULL", [normalizedTechnicianId]);
    const avg = Number(rows[0]?.avg_rating) || 0;

    await pool.execute("UPDATE technicians SET rating = ? WHERE id = ?", [avg.toFixed(1), normalizedTechnicianId]);

    // Notify technician dynamically
    const newReview = {
      id: insertResult.insertId,
      user_id: authUserId,
      technician_id: normalizedTechnicianId,
      rating: normalizedRating,
      comment,
      created_at: new Date(),
      reviewer_name: reviewerName
    };
    socketService.notifyTechnician(normalizedTechnicianId, 'technician:new_review', newReview);

    res.json({
      success: true,
      message: "Review submitted successfully",
      data: {
        reviewId: insertResult.insertId,
        technicianId: normalizedTechnicianId,
        requestId: normalizedRequestId,
        rating: normalizedRating,
      }
    });

  } catch (err) {
    // Two taps at the same moment: both passed the check above, the database kept one.
    if (err?.code === "ER_DUP_ENTRY") {
      return res.status(409).json({ error: "Review already submitted for this request." });
    }
    console.error("Submit review error:", err);
    res.status(500).json({ error: "Failed to submit review" });
  }
});

export default router;


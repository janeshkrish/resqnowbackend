import crypto from "node:crypto";
import jwt from "jsonwebtoken";

// Which tokens count as a login. Every login token carries a role; a token without one was made for
// something else (the link in the "confirm your email" message used to open the account's settings).

const ROLES = new Set(["user", "technician", "admin"]);

export function loginRole(payload) {
  const role = String(payload?.role || payload?.type || "").trim().toLowerCase();
  return ROLES.has(role) ? role : null;
}

const jwtSecret = () => {
  const secret = String(process.env.JWT_SECRET || "").trim();
  if (!secret) throw new Error("JWT_SECRET is not configured.");
  return secret;
};

/** The claims of a valid login token, with its role. Throws for anything else. */
export function verifyLoginToken(token) {
  const payload = jwt.verify(token, jwtSecret());
  const role = loginRole(payload);
  if (!role) throw new jwt.JsonWebTokenError("not a login token");
  return { payload, role };
}

// The confirmation link has its own key, so no login check can ever accept it, and a login token
// can never confirm an email address.
const CONFIRM_EMAIL = "confirm-email";
const confirmEmailKey = () => crypto.createHmac("sha256", jwtSecret()).update(CONFIRM_EMAIL).digest("hex");

export function signConfirmEmailToken({ userId, email }) {
  return jwt.sign({ userId, email, purpose: CONFIRM_EMAIL }, confirmEmailKey(), { expiresIn: "1d" });
}

export function readConfirmEmailToken(token) {
  const payload = jwt.verify(String(token || ""), confirmEmailKey());
  if (payload.purpose !== CONFIRM_EMAIL) throw new jwt.JsonWebTokenError("wrong purpose");
  return { userId: payload.userId, email: payload.email };
}

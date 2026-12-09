import jwt from "jsonwebtoken";
import { ensureAdminIdentity } from "../models/userIdentity.js";
import { isUuid } from "../models/identifiers.js";
import { ADMIN_TOKEN_TTL, currentAdminSessionVersion, isCurrentAdminSession } from "../services/adminCredentials.js";
import { validateCredentialSession } from "../services/credentialSessions.js";
import { sessionAlreadyChecked } from "./credentialSessions.js";

function getJwtSecret() {
  const secret = String(process.env.JWT_SECRET || "").trim();
  if (!secret) {
    throw new Error("JWT_SECRET is not configured.");
  }
  return secret;
}

function resolveTokenRole(payload) {
  return String(payload?.role || payload?.type || "").trim().toLowerCase();
}

// Fix #14: the global guard (middleware/credentialSessions.js) refuses signed-out sessions on
// /api and /auth. A route mounted anywhere else must refuse them too, so the customer and
// technician checks repeat the session-version check unless the guard already did it.
async function requireCurrentSession(req, res, identity) {
  if (sessionAlreadyChecked(req)) return true;
  try {
    await validateCredentialSession(identity);
    return true;
  } catch (error) {
    res.set("Cache-Control", "no-store");
    if (error?.statusCode === 401) res.status(401).json({ error: "Please sign in again." });
    else res.status(503).json({ error: "Authentication is temporarily unavailable. Please retry." });
    return false;
  }
}

// A login with a temporary password can do one thing: choose the technician's own password.
export function verifyTechnician(req, res, next) {
  return checkTechnician(req, res, next, false);
}

export function verifyTechnicianChoosingPassword(req, res, next) {
  return checkTechnician(req, res, next, true);
}

async function checkTechnician(req, res, next, choosingPassword) {
  const auth = req.headers.authorization;
  if (!auth || !auth.startsWith("Bearer ")) {
    console.log("[Auth] No token provided");
    return res.status(401).json({ error: "Unauthorized" });
  }
  let payload;
  try {
    payload = jwt.verify(auth.slice(7), getJwtSecret());
    if (!isUuid(payload.id || payload.technicianId)) return res.status(401).json({ error: "Please sign in again." });
    const role = resolveTokenRole(payload);
    if (role !== "technician") {
      console.log(`[Auth] Forbidden: Expected technician, got ${role || "unknown"}`);
      return res.status(403).json({ error: "Forbidden" });
    }
    if (payload.pwc && !choosingPassword) {
      return res.status(403).json({ status: "password_change_required", error: "Choose your new password first." });
    }
  } catch (err) {
    console.log("[Auth] Token verification failed:", err.message);
    if (err.message === "JWT_SECRET is not configured.") {
      return res.status(500).json({ error: "Server auth is not configured." });
    }
    return res.status(401).json({ error: "Unauthorized" });
  }
  const technicianId = payload.id || payload.technicianId;
  if (!(await requireCurrentSession(req, res, { id: technicianId, role: "technician", sessionVersion: payload.sv ?? 0 }))) return;
  req.technicianId = technicianId;
  req.technicianMustChangePassword = Boolean(payload.pwc);
  req.technicianEmail = payload.email;
  next();
}

export async function verifyUser(req, res, next) {
  const auth = req.headers.authorization;
  if (!auth || !auth.startsWith("Bearer ")) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  let payload;
  let role;
  try {
    payload = jwt.verify(auth.slice(7), getJwtSecret());
    if (!isUuid(payload.userId || payload.id)) return res.status(401).json({ error: "Please sign in again." });
    role = resolveTokenRole(payload);
    if (role && role !== "user" && role !== "admin") {
      return res.status(403).json({ error: "Forbidden" });
    }
  } catch (err) {
    if (err.message === "JWT_SECRET is not configured.") {
      return res.status(500).json({ error: "Server auth is not configured." });
    }
    return res.status(401).json({ error: "Unauthorized" });
  }
  // Admin tokens are allowed here too; they are versioned by ADMIN_SESSION_VERSION and carry no default.
  const identity = role === "admin"
    ? { id: payload.userId || payload.id, role, sessionVersion: payload.sv }
    : { id: payload.userId || payload.id, role: "user", sessionVersion: payload.sv ?? 0 };
  if (!(await requireCurrentSession(req, res, identity))) return;
  req.user = payload;
  next();
}

export function verifyAdmin(req, res, next) {
  const auth = req.headers.authorization;
  if (!auth || !auth.startsWith("Bearer ")) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  try {
    const payload = jwt.verify(auth.slice(7), getJwtSecret());
    if (!isUuid(payload.userId || payload.id)) return res.status(401).json({ error: "Please sign in again." });
    const role = resolveTokenRole(payload);
    if (role !== "admin") {
      return res.status(403).json({ error: "Forbidden" });
    }
    // Checked here as well as in the global session guard, so an admin route
    // mounted without that guard still honours ADMIN_SESSION_VERSION revocation.
    if (!isCurrentAdminSession(payload.sv)) {
      return res.status(401).json({ error: "Please sign in again." });
    }
    req.admin = payload;
    req.adminEmail = payload.email;
    next();
  } catch (err) {
    if (err.message === "JWT_SECRET is not configured.") {
      return res.status(500).json({ error: "Server auth is not configured." });
    }
    return res.status(401).json({ error: "Unauthorized" });
  }
}

/** mustChangePassword: a login with a temporary password, good for 30 minutes and only to choose a new one. */
export function signTechnicianToken(id, email, authVersion = 0, { mustChangePassword = false } = {}) {
  const claims = { id, email, type: "technician", role: "technician", sv: Number(authVersion), ...(mustChangePassword ? { pwc: 1 } : {}) };
  return jwt.sign(claims, getJwtSecret(), { expiresIn: mustChangePassword ? "30m" : "7d" });
}

export async function signAdminToken(email) {
  const sv = currentAdminSessionVersion();
  if (sv === null) throw new Error("ADMIN_SESSION_VERSION is invalid.");
  const id = await ensureAdminIdentity(email);
  return jwt.sign({ id, userId: id, email, type: "admin", role: "admin", sv }, getJwtSecret(), { expiresIn: ADMIN_TOKEN_TTL });
}

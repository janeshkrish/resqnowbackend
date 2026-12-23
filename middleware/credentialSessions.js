import { validateCredentialSession } from '../services/credentialSessions.js';
import { verifyLoginToken } from '../services/loginToken.js';

// Fix #14: the role checks in middleware/auth.js skip their own session-version lookup
// only when this guard has already checked the very same Authorization header.
const CHECKED = Symbol('credentialSessionChecked');
export function sessionAlreadyChecked(req) {
  return typeof req?.[CHECKED] === 'string' && req[CHECKED] === req.headers?.authorization;
}

export function credentialSessions({ validateSession = validateCredentialSession } = {}) {
  return async (req, res, next) => {
    // A stale optional header must not prevent the ordinary login routes from
    // checking new credentials. Exempt exact public routes, never /me or /verify.
    const path = String(req.path || '').replace(/\/+$/, '').toLowerCase();
    const publicPost = /^\/(?:users\/(?:login|phone-login|send-otp|send-otp-debug|verify-otp)|technicians?\/(?:login|register|password-help))$/;
    const publicGet = /^\/(?:auth\/)?google\/(?:url|callback)$/;
    if ((req.method === 'POST' && publicPost.test(path)) || (req.method === 'GET' && publicGet.test(path))) return next();
    const authorization = req.headers.authorization;
    if (!authorization?.startsWith('Bearer ')) return next();
    let payload;
    let role;
    try { ({ payload, role } = verifyLoginToken(authorization.slice(7))); }
    catch { return next(); } // The role checks refuse malformed, expired and non-login tokens.
    // Admins are validated too (by ADMIN_SESSION_VERSION); their tokens must carry sv.
    const sessionVersion = role === 'admin' ? payload.sv : (payload.sv ?? 0);
    // A temporary-password login may only choose the new password (or log out). Covers every route,
    // including the few that read the token themselves.
    if (payload.pwc && !(req.method === 'POST' && /^\/technicians?\/(?:me\/password|logout)$/.test(path))) {
      res.set('Cache-Control', 'no-store');
      return res.status(403).json({ status: 'password_change_required', error: 'Choose your new password first.' });
    }
    try {
      await validateSession({ id: payload.userId || payload.id || payload.technicianId, role, sessionVersion });
      req[CHECKED] = authorization;
      return next();
    } catch (error) {
      res.set('Cache-Control', 'no-store');
      return res.status(error.statusCode === 401 ? 401 : 503).json({ error: error.statusCode === 401 ? 'Please sign in again.' : 'Authentication is temporarily unavailable. Please retry.' });
    }
  };
}

export function mountCredentialSessions(app, options) {
  const guard = credentialSessions(options);
  app.use('/api', guard);
  app.use('/auth', guard);
}

const HSTS_SECONDS = 180 * 24 * 60 * 60;

/**
 * Protection headers for every answer (BUG-038). Written out here instead of adding helmet: this is
 * an API, and two of helmet's defaults (its page policy and same-origin resources) would stop the
 * website from showing the map tiles and photos it loads from here.
 */
export function securityHeaders(req, res, next) {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  // Browsers follow this only when it arrives over https.
  if (req.secure) res.setHeader("Strict-Transport-Security", `max-age=${HSTS_SECONDS}`);
  next();
}

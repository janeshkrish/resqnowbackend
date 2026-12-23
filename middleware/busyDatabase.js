import { databaseIsBusy } from "../db.js";

/** While too much work waits for the database, new requests are refused at once instead of waiting too (LOAD-023). */
export function refuseWhenBusy({ busy = databaseIsBusy } = {}) {
  return (req, res, next) => {
    if (["/health", "/ready"].includes(req.path) || !busy()) return next();
    res.setHeader("Retry-After", "5");
    return res.status(503).json({ error: "ResQNow is very busy right now. Please try again in a few seconds.", code: "busy" });
  };
}

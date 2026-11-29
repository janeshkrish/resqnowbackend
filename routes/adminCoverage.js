import { Router } from "express";
import * as db from "../db.js";
import { verifyAdmin } from "../middleware/auth.js";
import { adminActorId } from "../models/userIdentity.js";
import { isRecordId, recordId } from "../models/identifiers.js";
import { coverage as defaultCoverage } from "../services/coverage/index.js";
import { setBase } from "../services/coverage/bases.js";
import { loadPlaceBook } from "../services/coverage/places.js";
import * as prospects from "../services/coverage/prospects.js";
import { saveCoverageSettings } from "../services/coverage/settings.js";

// Where technicians can reach, where they cannot, and the people we are asking to join. Admins only.
export function createAdminCoverageRouter({ getPool = db.getPool, guard = verifyAdmin, coverage = defaultCoverage, now = () => Date.now() } = {}) {
  const router = Router();
  router.use(guard);

  const answer = (name, fn) => async (req, res) => {
    try {
      await coverage.ensure();
      const result = await fn(await getPool(), req);
      if (result?.notFound) return res.status(404).json({ error: "Not found." });
      if (result?.error) return res.status(400).json({ error: result.error });
      res.set("Cache-Control", "no-store");
      return res.json(result);
    } catch (error) {
      console.error(`[admin.coverage.${name}] failed:`, error?.message || error);
      return res.status(500).json({ error: "Could not load this. Try again." });
    }
  };
  const by = (req) => req.adminEmail || adminActorId(req) || null;
  const withId = (fn) => (pool, req) => {
    const id = recordId(req.params.id);
    return isRecordId(id) ? fn(pool, req, id) : { notFound: true };
  };
  const book = (pool) => loadPlaceBook(pool, { now: now() });

  router.get("/map", answer("map", async (pool) => {
    const result = await coverage.map(pool);
    // The first visit on a new server finds nothing imported yet: start now instead of at the next tick.
    if (!result.places.length) void coverage.work();
    return { ...result, work: { ...result.work, running: coverage.working } };
  }));
  router.post("/refresh", answer("refresh", async () => { void coverage.work(); return { started: true }; }));
  router.get("/arrivals", answer("arrivals", (pool, req) => coverage.arrivals(pool, {
    lat: req.query.lat, lng: req.query.lng, from: req.query.from === "live" ? "live" : "base", technicianIds: String(req.query.ids || "").split(",").filter(Boolean).slice(0, 40),
  })));
  router.put("/settings", answer("settings", async (pool, req) => {
    const result = await saveCoverageSettings(pool, req.body, by(req));
    coverage.forget();
    return result;
  }));
  router.put("/technicians/:id/base", answer("base", withId(async (pool, req, id) => {
    const result = await setBase(pool, id, req.body?.lat, req.body?.lng, { by: by(req) });
    coverage.forget();
    return result;
  })));

  router.get("/prospects", answer("prospects", async (pool) => prospects.listProspects({ pool, book: await book(pool), now: now() })));
  router.post("/prospects", answer("addProspect", async (pool, req) => {
    const result = await prospects.addProspect({ pool, book: await book(pool), body: req.body || {}, by: by(req), now: now() });
    coverage.forget();
    return result;
  }));
  router.post("/prospects/known", answer("knownProspects", async (pool, req) => prospects.prospectsByGooglePlace({ pool, book: await book(pool), ids: req.body?.ids })));
  router.get("/prospects/:id", answer("prospect", withId(async (pool, req, id) => prospects.getProspect({ pool, book: await book(pool), id }))));
  router.patch("/prospects/:id", answer("updateProspect", withId(async (pool, req, id) => prospects.updateProspect({ pool, book: await book(pool), id, body: req.body || {} }))));
  router.post("/prospects/:id/calls", answer("prospectCall", withId(async (pool, req, id) => {
    const result = await prospects.logProspectCall({ pool, book: await book(pool), id, body: req.body || {}, by: by(req), now: now() });
    coverage.forget();
    return result;
  })));
  return router;
}

export default createAdminCoverageRouter();

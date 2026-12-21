import { Router } from "express";
import { technicianJoinRequests } from "../services/joinRequestsDefault.js";

// The technician sign-up page, before the full form. No login. The same answer, in the same time, for every number.
export function createTechnicianJoinRouter({ requests = technicianJoinRequests, minMs = 300 } = {}) {
  const router = Router();
  router.post("/", async (req, res) => {
    res.set("Cache-Control", "no-store");
    const ready = new Promise((resolve) => setTimeout(resolve, minMs));
    try {
      await requests.ask(req.body, { ip: req.ip });
      await ready;
      return res.status(202).json({ ok: true });
    } catch (error) {
      await ready;
      if (!error.statusCode) console.error("[Join request] failed:", error?.message || error);
      return res.status(error.statusCode || 503).json({ error: error.statusCode ? error.message : "Please try again in a moment." });
    }
  });
  return router;
}

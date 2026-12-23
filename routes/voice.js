import express from "express";
import rateLimit from "express-rate-limit";
import { verifyUser } from "../middleware/auth.js";
import { voiceLearning } from "../services/voiceLearning.js";
import { createVoiceSpeech, sanitizeSpeech, speechConfig } from "../services/voiceSpeech.js";
import { createVoiceUnderstanding, sanitizeVoiceContext, voiceConfig, voiceEnabledFor } from "../services/voiceUnderstanding.js";

/**
 * ResQNow-Thozhan: whether voice requests are on for this customer, the AI step for sentences the
 * app can't read alone, and its natural voice.
 */
export function createVoiceRouter({ config = voiceConfig(), understanding = createVoiceUnderstanding(config), speech = createVoiceSpeech(speechConfig()), learning = voiceLearning, auth = verifyUser } = {}) {
  const router = express.Router();

  router.get("/status", auth, (req, res) => {
    const enabled = voiceEnabledFor(config, req.user?.userId);
    res.set("Cache-Control", "private, no-store");
    res.json({ enabled, ai: enabled && understanding.enabled, voice: enabled && speech.enabled,
      ...(config.wake === false && { wake: false }), ...(config.recognition === false && { recognition: false }) });
  });

  const limiter = rateLimit({
    windowMs: 60 * 1000,
    max: 20,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => `voice:${req.user?.userId ?? "anon"}`,
    handler: (_req, res) => res.status(429).json({ error: "Too many voice requests. Try again in a minute." }),
  });

  router.post("/understand", auth, limiter, async (req, res) => {
    if (!voiceEnabledFor(config, req.user?.userId)) return res.status(403).json({ error: "Voice requests are not on for this account." });
    if (!understanding.enabled) return res.status(503).json({ error: "The AI step is not set up.", ai: false });
    let ctx;
    try {
      ctx = sanitizeVoiceContext(req.body);
    } catch (error) {
      return res.status(error.status || 400).json({ error: error.message });
    }
    const controller = new AbortController();
    const disconnected = () => controller.abort();
    res.once("close", disconnected);
    try {
      const result = await understanding.understand(ctx, controller.signal);
      if (res.destroyed) return;
      return res.json({ result });
    } catch (error) {
      if (res.destroyed) return;
      // The words themselves are never logged.
      if (error.status !== 503) console.warn("[voice] AI step failed:", error.message);
      return res.status(error.status || 502).json({ error: "The AI step is unavailable." });
    } finally {
      res.off("close", disconnected);
    }
  });

  // A conversation says about twenty lines; this leaves room for a few conversations a minute.
  const speakLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 90,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => `voice-speak:${req.user?.userId ?? "anon"}`,
    handler: (_req, res) => res.status(429).json({ error: "Too many voice requests. Try again in a minute." }),
  });

  router.post("/speak", auth, speakLimiter, async (req, res) => {
    if (!voiceEnabledFor(config, req.user?.userId)) return res.status(403).json({ error: "Voice requests are not on for this account." });
    if (!speech.enabled) return res.status(503).json({ error: "The natural voice is not set up.", voice: false });
    let line;
    try {
      line = sanitizeSpeech(req.body);
    } catch (error) {
      return res.status(error.status || 400).json({ error: error.message });
    }
    try {
      const { audio, contentType } = await speech.speak(line);
      res.set("Content-Type", contentType);
      res.set("Cache-Control", "private, max-age=86400");
      return res.send(audio);
    } catch (error) {
      if (error.status !== 503) console.warn("[voice] natural voice failed:", error.message);
      return res.status(error.status || 502).json({ error: "The natural voice is unavailable." });
    }
  });

  // "Help Thozhan learn": the customer's choice, and what they agreed to share.
  const learningLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 30,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => `voice-learning:${req.user?.userId ?? "anon"}`,
    handler: (_req, res) => res.status(429).json({ error: "Too many requests. Try again in a minute." }),
  });
  const learn = (work) => async (req, res) => {
    res.set("Cache-Control", "private, no-store");
    try {
      return res.json(await work(req.user?.userId ?? req.user?.id, req));
    } catch (error) {
      if (error.status) return res.status(error.status).json({ error: error.message });
      // Never the words, only what went wrong.
      console.error("[voice] learning failed:", error?.code || error?.name || "error");
      return res.status(500).json({ error: "That didn’t work. Please try again." });
    }
  };
  router.get("/learning", auth, learningLimiter, learn((user, req) => learning.status(user, String(req.query.policy ?? ""))));
  router.put("/learning", auth, learningLimiter, learn((user, req) => learning.choose(user, req.body?.on, req.body?.policyVersion)));
  router.delete("/learning/conversations", auth, learningLimiter, learn((user, req) => learning.forget(user, String(req.query.policy ?? ""))));
  router.post("/learning/conversations", auth, learningLimiter, learn((user, req) => learning.save(user, req.body)));
  router.post("/learning/conversations/:key/sent", auth, learningLimiter, learn((user, req) => learning.confirm(user, req.params.key, req.body)));

  return router;
}

export default createVoiceRouter();

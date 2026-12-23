import express from "express";
import { limiter, personOrAddress } from "../middleware/limiter.js";
import { textProblem } from "../utils/textInput.js";
import { chatbotService } from "../services/ChatbotService.js";

const router = express.Router();

const messageLimiter = limiter({
    name: "chatbot",
    keyGenerator: personOrAddress,
    windowMs: 60 * 1000,
    max: Number(process.env.CHATBOT_LIMIT_PER_MINUTE || 20),
    message: { error: "You are sending messages very quickly. Please wait a minute and try again." },
});

router.post("/message", messageLimiter, async (req, res) => {
    try {
        const { sessionId, message } = req.body;

        if (!sessionId || !message) {
            return res.status(400).json({ error: "sessionId and message are required" });
        }
        const problem = textProblem(req.body, { sessionId: { label: "sessionId", max: 200 }, message: { label: "The message", max: 2000 } });
        if (problem) return res.status(400).json(problem);

        const response = await chatbotService.processMessage(sessionId, message);

        // Simulate thinking delay for realism
        setTimeout(() => {
            res.json(response);
        }, 600);

    } catch (error) {
        console.error("Chatbot API Error:", error);
        res.status(500).json({ error: "Internal server error" });
    }
});

export default router;

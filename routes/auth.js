import express from "express";
import { OAuth2Client } from "google-auth-library";
import jwt from "jsonwebtoken";
import * as db from "../db.js";
import { verifyUser } from "../middleware/auth.js";
import { verifyLoginToken } from "../services/loginToken.js";
import { getFrontendUrl, getGoogleCallbackUrl } from "../config/network.js";
import { sendEventEmail } from "../utils/eventEmail.js";
import {
    createDatabaseCodeStore,
    createGoogleLoginCodes,
    createState,
    isChallenge,
    isLegacyApp,
    readState,
} from "../services/googleLogin.js";


const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID;
const GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET;
const JWT_SECRET = String(process.env.JWT_SECRET || "").trim();

if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET) {
    console.error("Missing GOOGLE_CLIENT_ID or GOOGLE_CLIENT_SECRET environment variables.");
}

// Always use normalized callback URL to avoid redirect_uri mismatches caused by trailing slashes.
const getRedirectUri = () => {
    return getGoogleCallbackUrl();
};

function ensureGoogleAuthConfigured(res) {
    if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET) {
        res.status(503).json({ error: "Google OAuth is not configured." });
        return false;
    }
    if (!JWT_SECRET) {
        res.status(503).json({ error: "JWT is not configured." });
        return false;
    }
    const redirect = getRedirectUri();
    if (!redirect) {
        res.status(503).json({ error: "Google callback URI is not configured." });
        return false;
    }
    return true;
}

const GOOGLE_USERINFO_URL = "https://www.googleapis.com/oauth2/v2/userinfo";

function signUserToken(user) {
    return jwt.sign(
        { userId: user.id, email: user.email, role: "user", sv: Number(user.auth_version || 0) },
        JWT_SECRET,
        { expiresIn: "30d" } // Session-like
    );
}

function realGoogle() {
    const client = () => new OAuth2Client(GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, getRedirectUri());
    return {
        authUrl({ state }) {
            return client().generateAuthUrl({
                access_type: "offline",
                scope: ["openid", "email", "profile"],
                include_granted_scopes: true,
                prompt: "select_account",
                state,
            });
        },
        async profile(code) {
            const oAuth2Client = client();
            const { tokens } = await oAuth2Client.getToken(code);
            oAuth2Client.setCredentials(tokens);
            const response = await oAuth2Client.request({ url: GOOGLE_USERINFO_URL });
            return response.data;
        },
    };
}

function databaseUsers() {
    return {
        /** Finds the account for this Google email (linking the Google id) or creates it. Returns its id. */
        async findOrCreate({ googleId, email, name }) {
            const pool = await db.getPool();
            const [rows] = await pool.query("SELECT id FROM users WHERE email = ?", [email]);
            if (rows.length > 0) {
                const userId = rows[0].id;
                await pool.query("UPDATE users SET google_id = ?, full_name = ? WHERE id = ?", [googleId, name, userId]);
                return userId;
            }
            const [result] = await pool.execute(
                "INSERT INTO users (full_name, email, google_id, is_verified, status) VALUES (?, ?, ?, TRUE, 'approved')",
                [name, email, googleId]
            );
            void sendEventEmail("USER_REGISTER", { name, email });
            return result.insertId;
        },
        async load(id) {
            const pool = await db.getPool();
            const [rows] = await pool.query("SELECT id, email, auth_version FROM users WHERE id = ? LIMIT 1", [id]);
            return rows[0] || null;
        },
    };
}

/**
 * Google sign-in routes (launch checklist #11 and #13; see services/googleLogin.js).
 * `google`, `users` and `codes` can be replaced in tests.
 */
export function createAuthRouter({
    google = realGoogle(),
    users = databaseUsers(),
    codes = createGoogleLoginCodes({ store: createDatabaseCodeStore(db.getPool) }),
    now = () => Date.now(),
} = {}) {
    const router = express.Router();

    const failed = (platform) => {
        if (platform === "capacitor") {
            const deepLink = new URL("resqnow://auth/failed");
            deepLink.searchParams.set("error", "google_auth_failed");
            return deepLink.toString();
        }
        const target = new URL("/login", `${getFrontendUrl()}/`);
        target.searchParams.set("error", "google_auth_failed");
        return target.toString();
    };

    /**
     * GET /api/auth/google/url?platform=web|capacitor&challenge=<base64url SHA-256 of the client's secret>
     * Returns the Google link to open.
     */
    router.get("/google/url", (req, res) => {
        if (!ensureGoogleAuthConfigured(res)) return;
        const platform = req.query.platform === "capacitor" ? "capacitor" : "web";
        const challenge = typeof req.query.challenge === "string" ? req.query.challenge : "";
        if (challenge && !isChallenge(challenge)) {
            return res.status(400).json({ error: "Google sign-in could not start. Please try again." });
        }
        // The website always uses the safe way. A copy of the page saved before that (a phone
        // tab, the home-screen app) sends no challenge: instead of a Google link it gets our
        // login page, so following the link loads the latest website, which then asks the
        // person to tap Continue with Google again. No sign-in is started for it.
        if (!challenge && !isLegacyApp(platform, challenge)) {
            const target = new URL("/login", `${getFrontendUrl()}/`);
            target.searchParams.set("error", "google_page_updated");
            return res.json({ url: target.toString(), reloadRequired: true });
        }
        const state = createState({ platform, challenge, now: now() });
        res.json({ url: google.authUrl({ state }), redirectUri: getRedirectUri() });
    });

    /**
     * GET /api/auth/google/callback
     * Google sends the person here. They go on to the website or app with a one-time code.
     */
    router.get("/google/callback", async (req, res) => {
        if (!ensureGoogleAuthConfigured(res)) return;

        const code = typeof req.query.code === "string" ? req.query.code : "";
        const login = readState(req.query.state, { now: now() });
        if (!login) {
            console.warn("[Auth] Google callback refused: missing, altered or expired state.");
            return res.redirect(failed("web"));
        }
        if (!code) return res.redirect(failed(login.platform));

        try {
            const profile = await google.profile(code);
            const { id: googleId, email, name } = profile || {};
            if (!email) return res.status(400).send("Google account has no email.");
            if (profile.verified_email === false) {
                console.warn("[Auth] Google callback refused: the Google email is not verified.");
                return res.redirect(failed(login.platform));
            }

            const userId = await users.findOrCreate({ googleId, email, name });

            if (isLegacyApp(login.platform, login.challenge)) {
                // Old installed apps only understand a token in the address. Removed after the next APK.
                const user = await users.load(userId);
                if (!user) return res.redirect(failed(login.platform));
                console.info("[Auth] Google sign-in finished for an old app version (token in the address).");
                return res.redirect(`resqnow://auth/callback?token=${signUserToken(user)}`);
            }

            const oneTimeCode = await codes.issue({ userId, challenge: login.challenge });
            if (login.platform === "capacitor") {
                return res.redirect(`resqnow://auth/callback?code=${oneTimeCode}`);
            }
            const target = new URL("/auth/success", `${getFrontendUrl()}/`);
            target.searchParams.set("code", oneTimeCode);
            return res.redirect(target.toString());
        } catch (err) {
            // Only the message: Google's error objects carry the request, including our client secret.
            console.error("[Auth] Google callback error:", err?.message || "unknown error");
            return res.redirect(failed(login.platform));
        }
    });

    /**
     * POST /api/auth/google/exchange { code, verifier }
     * Swaps the one-time code for a login token. Works once, within 60 seconds, and only
     * with the secret that started this sign-in.
     */
    router.post("/google/exchange", async (req, res) => {
        if (!JWT_SECRET) return res.status(503).json({ error: "JWT is not configured." });
        const expired = () => res.status(400).json({ error: "This Google sign-in has expired. Please try again." });
        try {
            const userId = await codes.redeem({ code: req.body?.code, verifier: req.body?.verifier });
            if (!userId) return expired();
            const user = await users.load(userId);
            if (!user) return expired();
            return res.json({ token: signUserToken(user) });
        } catch (err) {
            console.error("[Auth] Google code exchange error:", err?.message || "unknown error");
            return res.status(500).json({ error: "Google sign-in failed. Please try again." });
        }
    });

    router.use(sessionRoutes);
    return router;
}

// Session routes shared by every sign-in method.
const sessionRoutes = express.Router();

/**
 * POST /api/auth/verify
 * Check if token is valid (for frontend guard).
 */
sessionRoutes.get("/verify", async (req, res) => {
    const authHeader = req.headers.authorization;
    if (!authHeader) return res.status(401).json({ error: "No token" });

    const token = authHeader.split(" ")[1];
    try {
        if (!JWT_SECRET) {
            return res.status(503).json({ error: "JWT is not configured." });
        }
        const { payload: decoded } = verifyLoginToken(token);

        const pool = await db.getPool();
        const [rows] = await pool.query("SELECT id, full_name, email, phone FROM users WHERE id = ?", [decoded.userId]);

        if (rows.length === 0) return res.status(401).json({ error: "User not found" });

        res.json({ user: rows[0], valid: true });
    } catch {
        res.status(401).json({ error: "Invalid token" });
    }
});

sessionRoutes.get("/me", verifyUser, async (req, res) => {
    try {
        const userId = req.user.userId || req.user.id;
        const pool = await db.getPool();
        const [rows] = await pool.query(
            "SELECT id, full_name, email, phone, birthday, gender, is_verified, subscription, google_id FROM users WHERE id = ? LIMIT 1",
            [userId]
        );

        if (rows.length === 0) {
            return res.status(404).json({ error: "User not found" });
        }

        const user = rows[0];
        return res.json({
            id: user.id,
            name: user.full_name,
            email: user.email,
            phone: user.phone || "",
            birthday: user.birthday || null,
            gender: user.gender || "",
            isVerified: !!user.is_verified,
            subscription: user.subscription || "free",
            googleId: user.google_id || null
        });
    } catch (err) {
        console.error("[Auth] me endpoint error:", err);
        return res.status(500).json({ error: "Failed to fetch current user." });
    }
});

sessionRoutes.post("/logout", (_req, res) => {
    return res.json({ success: true });
});

export default createAuthRouter();

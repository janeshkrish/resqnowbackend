import crypto from "node:crypto";
import fs from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { Router } from "express";
import multer from "multer";
import { getPool as defaultGetPool } from "../db.js";
import { getFileBucket, newFileKey } from "../services/fileStorage.js";
import { createMysqlThrottleStore } from "../services/loginThrottle.js";
import { makeUploadFolder, removeLeftoverUploads, UPLOAD_FOLDER } from "../services/uploadFolder.js";
import { secondsLeft, UPLOAD_PREFIX, verifyUploadLink } from "../services/uploadLinks.js";
import { requestIdentity } from "../services/uploadOwnership.js";
import { normalizeIp } from "../utils/clientIp.js";
import { createTurns, TooManyAtOnce } from "../utils/turns.js";

// Uploaded files (launch checklist #4, QA-009).
// - Download: only with a signed link (services/uploadLinks.js). Plain
//   /api/upload/files/<name> addresses are refused. Responses are privately cached
//   and never type-sniffed.
// - Upload: contents must match the declared type, and uploads are rate limited:
//   per account when signed in, per IP otherwise (technician signup uploads happen
//   before an account exists, and installed app versions upload without a token).
// - Storage: a file arrives in a temporary folder on disk, then goes to the bucket, or to the
//   database when no bucket is set or the bucket does not take it (LOAD-021).

const MAX_UPLOAD_BYTES = 10 * 1024 * 1024; // 10MB
const ALLOWED_MIME_TYPES = new Set([
    "application/pdf",
    "application/msword",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "image/jpeg",
    "image/png",
    "image/webp",
    // Voice notes recorded in the request form.
    "audio/webm",
    "audio/ogg",
    "audio/mp4",
    "audio/mpeg",
    "audio/aac",
    "audio/x-m4a",
]);

export const UPLOAD_LIMITS = Object.freeze({
    windowSeconds: 60 * 60,
    anonymousPerIp: 30,
    perAccount: 120,
});

// A file for the database has to be read into memory first, so only a few are saved together.
export const DATABASE_SAVES = Object.freeze({ atOnce: 4, waiting: 16, waitMs: 15_000 });

// Browsers send recordings as e.g. "audio/webm;codecs=opus"; the parameters don't matter here.
const baseMimeType = (value) => String(value || "").split(";")[0].trim().toLowerCase();
const SAFE_FILENAME_PATTERN = /^[a-zA-Z0-9._-]+$/;

const startsWith = (buffer, bytes, offset = 0) =>
    buffer.length >= offset + bytes.length && bytes.every((byte, i) => buffer[offset + i] === byte);
const ascii = (text) => [...Buffer.from(text, "latin1")];

// The first bytes of each document/image type. Voice notes are not sniffed: phones
// record several container formats, and audio is served with nosniff anyway.
const SIGNATURES = {
    "image/jpeg": (b) => startsWith(b, [0xff, 0xd8, 0xff]),
    "image/png": (b) => startsWith(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    "image/webp": (b) => startsWith(b, ascii("RIFF")) && startsWith(b, ascii("WEBP"), 8),
    "application/pdf": (b) => startsWith(b, ascii("%PDF-")),
    "application/msword": (b) => startsWith(b, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]),
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document": (b) => startsWith(b, [0x50, 0x4b, 0x03, 0x04]),
};

export function contentMatchesType(mimeType, buffer) {
    const check = SIGNATURES[baseMimeType(mimeType)];
    return check ? check(Buffer.isBuffer(buffer) ? buffer : Buffer.alloc(0)) : true;
}

function sanitizeFilename(name) {
    const raw = String(name || "upload").trim();
    const normalized = raw.replace(/\s+/g, "_").replace(/[^a-zA-Z0-9._-]/g, "_");
    return normalized || "upload";
}

// Signed out (or an invalid token) is limited per IP.
const uploaderIdentity = requestIdentity;

async function firstBytes(filePath) {
    const file = await fs.open(filePath);
    try {
        const { buffer, bytesRead } = await file.read(Buffer.alloc(16), 0, 16, 0);
        return buffer.subarray(0, bytesRead);
    } finally {
        await file.close();
    }
}

const bucket = (key) => crypto.createHash("sha256").update(`upload:${key}`).digest("hex");

export function createUploadRouter({
    getPool = defaultGetPool,
    throttleStore = createMysqlThrottleStore({ getPool }),
    limits = UPLOAD_LIMITS,
    linkOptions,
    getFileStore = getFileBucket,
    databaseSaves = DATABASE_SAVES,
} = {}) {
    const router = Router();
    const databaseTurn = createTurns(databaseSaves);

    const upload = multer({
        storage: multer.diskStorage({
            destination: (_req, _file, cb) => makeUploadFolder().then(() => cb(null, UPLOAD_FOLDER), cb),
        }),
        // Text fields stay in memory, so they are few and short. The apps send none.
        limits: { fileSize: MAX_UPLOAD_BYTES, fields: 20, fieldSize: 64 * 1024 },
        fileFilter: (req, file, cb) => {
            if (ALLOWED_MIME_TYPES.has(baseMimeType(file.mimetype))) {
                return cb(null, true);
            }
            const error = new Error("Unsupported file type. Allowed: PDF, DOC, DOCX, JPG, PNG, WEBP and voice notes.");
            error.status = 400;
            cb(error);
        },
    });

    async function rateLimit(req, res, next) {
        const identity = uploaderIdentity(req);
        const key = identity
            ? bucket(`account:${identity.role}:${identity.id}`)
            : bucket(`ip:${normalizeIp(String(req.ip || ""))}`);
        const max = identity ? limits.perAccount : limits.anonymousPerIp;
        let allowed;
        try {
            allowed = await throttleStore.take(key, max, limits.windowSeconds);
        } catch (error) {
            console.error("[Upload] Rate limiter unavailable:", error?.message || error);
            return res.status(503).json({ error: "Uploads are temporarily unavailable. Please retry." });
        }
        if (!allowed) {
            res.set("Retry-After", String(limits.windowSeconds));
            return res.status(429).json({ error: "Too many uploads. Please wait a while and try again." });
        }
        return next();
    }

    function receiveFile(req, res, next) {
        upload.single("file")(req, res, (error) => {
            if (!error) return next();
            // The disk's own errors (full, not writable) carry a number; the sender can't help those.
            if (typeof error.errno === "number") {
                console.error("[Upload] Could not write the temporary file:", error.message);
                return res.status(503).json({ error: "Uploads are temporarily unavailable. Please retry." });
            }
            const status = error.code === "LIMIT_FILE_SIZE" ? 413 : 400;
            const message = error.code === "LIMIT_FILE_SIZE" ? "The file is larger than 10 MB." : error.message;
            return res.status(status).json({ error: message });
        });
    }

    async function saveInBucket(store, file, filename, owner) {
        const key = newFileKey();
        try {
            await store.put(key, file.path, { size: file.size, type: file.mimetype });
        } catch (error) {
            console.warn(`[Uploads] The bucket did not take a file (${error.message}); saving it in the database instead.`);
            // It may have arrived all the same.
            void store.remove(key).catch(() => {});
            return false;
        }
        try {
            const pool = await getPool();
            await pool.execute(
                "INSERT INTO files (filename, storage_key, mimetype, size, owner_type, owner_id) VALUES (?, ?, ?, ?, ?, ?)",
                [filename, key, file.mimetype, file.size, owner?.role ?? null, owner?.id ?? null]
            );
        } catch (error) {
            void store.remove(key).catch(() => {});
            throw error;
        }
        return true;
    }

    const saveInDatabase = (file, filename, owner) => databaseTurn(async () => {
        const pool = await getPool();
        await pool.execute(
            "INSERT INTO files (filename, content, mimetype, size, owner_type, owner_id) VALUES (?, ?, ?, ?, ?, ?)",
            [filename, await fs.readFile(file.path), file.mimetype, file.size, owner?.role ?? null, owner?.id ?? null]
        );
    });

    // Single file upload. The JSON response's url is signed on the way out, so the
    // uploader can show it immediately; requests store only the plain path.
    router.post("/", rateLimit, receiveFile, async (req, res) => {
        if (!req.file) {
            return res.status(400).json({ error: "No file uploaded." });
        }

        try {
            if (!contentMatchesType(req.file.mimetype, await firstBytes(req.file.path))) {
                return res.status(400).json({ error: "The file's contents do not match its type." });
            }

            const uniqueSuffix = `${Date.now()}-${crypto.randomInt(1e9)}`;
            const sanitizedOriginal = sanitizeFilename(req.file.originalname);
            const filename = `${uniqueSuffix}-${sanitizedOriginal}`;

            // The uploader owns the file (#36). Signed-out uploads are claimed when first used.
            const owner = uploaderIdentity(req);
            const store = getFileStore();
            const inBucket = store ? await saveInBucket(store, req.file, filename, owner) : false;
            if (!inBucket) await saveInDatabase(req.file, filename, owner);

            res.json({ url: `${UPLOAD_PREFIX}${filename}`, filename });
        } catch (err) {
            if (err instanceof TooManyAtOnce) {
                res.set("Retry-After", "10");
                return res.status(503).json({ error: "Many files are being uploaded right now. Please try again in a few seconds." });
            }
            console.error("Upload Error:", err?.message || err);
            res.status(500).json({ error: "Failed to store file in database." });
        } finally {
            await fs.rm(req.file.path, { force: true }).catch((error) => console.warn("[Uploads] A temporary file was not removed:", error.message));
        }
    });

    /** Passes the file on piece by piece, and stops reading when the person leaves. */
    async function sendFromBucket(file, req, res, cacheControl) {
        const left = new AbortController();
        const personLeft = () => left.abort();
        res.once("close", personLeft);
        let content;
        try {
            const store = getFileStore();
            if (!store) throw new Error("no bucket is set");
            content = await store.open(file.storage_key, { signal: left.signal });
        } catch (error) {
            if (left.signal.aborted) return;
            console.error("[Uploads] A file could not be read from the bucket:", error.message);
            res.set({ "Cache-Control": "no-store", "Retry-After": "10" });
            return res.status(503).json({ error: "This file can't be opened right now. Please try again in a moment." });
        }
        res.off("close", personLeft); // From here pipeline() notices it.
        if (!content) return res.status(404).send("File not found");

        // The same name always has the same contents, so a browser that has it need not load it again.
        res.set("ETag", `W/"${crypto.createHash("sha256").update(file.filename).digest("base64url")}"`);
        res.set("Cache-Control", cacheControl);
        if (req.fresh) {
            content.destroy();
            return res.status(304).end();
        }
        res.set("Content-Type", file.mimetype || "application/octet-stream");
        res.set("Content-Disposition", `inline; filename="${file.filename}"`);
        if (content.headers["content-length"]) res.set("Content-Length", content.headers["content-length"]);
        await pipeline(content, res).catch((error) => {
            if (error.code !== "ERR_STREAM_PREMATURE_CLOSE") console.error("[Uploads] A download from the bucket stopped:", error.message);
        });
    }

    // Serve a file only for a valid, unexpired signed link.
    router.get("/files/:filename", async (req, res) => {
        res.set("X-Content-Type-Options", "nosniff");
        const requestedFilename = String(req.params.filename || "").trim();
        if (!SAFE_FILENAME_PATTERN.test(requestedFilename) || /^\.+$/.test(requestedFilename)) {
            return res.status(400).json({ error: "Invalid filename." });
        }

        const exp = String(req.query.exp || "");
        const verdict = verifyUploadLink({ filename: requestedFilename, exp, sig: String(req.query.sig || "") }, linkOptions);
        if (verdict !== "ok") {
            res.set("Cache-Control", "no-store");
            return res.status(403).json({
                error: verdict === "expired"
                    ? "This file link has expired. Refresh the page to get a new one."
                    : "This file link is not valid.",
            });
        }

        try {
            const pool = await getPool();
            const [rows] = await pool.execute(
                "SELECT filename, content, storage_key, mimetype, size FROM files WHERE filename = ?",
                [requestedFilename]
            );

            if (rows.length === 0) {
                return res.status(404).send("File not found");
            }

            const file = rows[0];
            const cacheControl = `private, max-age=${secondsLeft(exp, linkOptions)}`;
            if (file.storage_key) return await sendFromBucket(file, req, res, cacheControl);
            res.set("Content-Type", file.mimetype || "application/octet-stream");
            res.set("Content-Disposition", `inline; filename="${file.filename}"`);
            if (Number.isFinite(Number(file.size)) && Number(file.size) > 0) {
                res.set("Content-Length", String(Number(file.size)));
            }
            res.set("Cache-Control", cacheControl);
            res.send(file.content);
        } catch (err) {
            console.error("File Fetch Error:", err?.message || err);
            res.status(500).send("Internal Server Error");
        }
    });

    return router;
}

void removeLeftoverUploads();

export default createUploadRouter();

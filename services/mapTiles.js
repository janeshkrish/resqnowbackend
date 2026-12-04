import axios from "axios";

/**
 * TomTom's map pictures for the customer's live radar, fetched here so the key never reaches a browser.
 * India's own borders (view=IN) and English names. Only the radar uses these; every other map stays on Mappls.
 */
export class MapTileError extends Error {
    constructor(statusCode, code, message) {
        super(message);
        this.statusCode = statusCode;
        this.code = code;
    }
}

const MAX_ZOOM = 22;

/** z, x and y of a real tile, or null. */
export function tileAddress({ z, x, y }) {
    const [zoom, column, row] = [z, x, y].map((value) => (/^\d{1,8}$/.test(String(value)) ? Number(value) : NaN));
    if (!Number.isInteger(zoom) || zoom > MAX_ZOOM) return null;
    const size = 2 ** zoom;
    if (!Number.isInteger(column) || !Number.isInteger(row) || column >= size || row >= size) return null;
    return { z: zoom, x: column, y: row };
}

export function createMapTileService({ apiKey, http = axios, baseUrl = "https://api.tomtom.com", timeoutMs = 8_000 } = {}) {
    const key = String(apiKey || "").trim();
    return {
        available: Boolean(key),
        async tile(input) {
            const at = tileAddress(input);
            if (!at) throw new MapTileError(400, "invalid_tile", "That map tile doesn't exist.");
            if (!key) throw new MapTileError(503, "map_tiles_unavailable", "The map isn't switched on yet.");
            let reply;
            try {
                reply = await http.get(`${baseUrl}/map/1/tile/basic/main/${at.z}/${at.x}/${at.y}.png`, {
                    params: { key, tileSize: 512, view: "IN", language: "en-GB" },
                    responseType: "arraybuffer",
                    timeout: timeoutMs,
                    validateStatus: () => true,
                });
            } catch {
                // The error holds the address with the key in it, so it is not passed on or logged.
                throw new MapTileError(502, "map_tiles_failed", "The map didn't load. Try again.");
            }
            if (reply.status === 403 || reply.status === 401) throw new MapTileError(502, "map_tiles_refused", "The map provider refused our key.");
            if (reply.status === 429) throw new MapTileError(503, "map_tiles_quota", "The map is busy. Try again shortly.");
            if (reply.status !== 200) throw new MapTileError(502, "map_tiles_failed", "The map didn't load. Try again.");
            return {
                body: Buffer.from(reply.data),
                contentType: String(reply.headers?.["content-type"] || "image/png"),
                // TomTom's own caching rule when it sends one; otherwise a day, as the streets rarely change.
                cacheControl: String(reply.headers?.["cache-control"] || "public, max-age=86400"),
            };
        },
    };
}

let shared;
export function getMapTileService() {
    shared ??= createMapTileService({ apiKey: process.env.TOMTOM_API_KEY });
    return shared;
}

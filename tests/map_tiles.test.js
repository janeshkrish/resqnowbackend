import test from "node:test";
import assert from "node:assert/strict";

import { createMapTileService, tileAddress } from "../services/mapTiles.js";

const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
const fakeHttp = (reply) => {
    const calls = [];
    return { calls, get: async (url, options) => { calls.push({ url, options }); if (reply instanceof Error) throw reply; return reply; } };
};

test("only real tiles are asked for", () => {
    assert.deepEqual(tileAddress({ z: "14", x: "11700", y: "7700" }), { z: 14, x: 11700, y: 7700 });
    assert.equal(tileAddress({ z: "2", x: "4", y: "0" }), null);
    assert.equal(tileAddress({ z: "23", x: "0", y: "0" }), null);
    assert.equal(tileAddress({ z: "1", x: "-1", y: "0" }), null);
    assert.equal(tileAddress({ z: "1", x: "0.5", y: "0" }), null);
    assert.equal(tileAddress({ z: "abc", x: "0", y: "0" }), null);
});

test("a tile comes from TomTom with India's borders, and the key stays on the server", async () => {
    const http = fakeHttp({ status: 200, data: png, headers: { "content-type": "image/png", "cache-control": "max-age=3600" } });
    const tiles = createMapTileService({ apiKey: "secret-key", http });
    const tile = await tiles.tile({ z: "12", x: "2925", y: "1925" });
    assert.deepEqual(tile.body, png);
    assert.equal(tile.contentType, "image/png");
    assert.equal(tile.cacheControl, "max-age=3600");
    assert.equal(http.calls[0].url, "https://api.tomtom.com/map/1/tile/basic/main/12/2925/1925.png");
    assert.equal(http.calls[0].options.params.view, "IN");
    assert.equal(http.calls[0].options.params.key, "secret-key");
    assert.ok(!JSON.stringify(tile).includes("secret-key"));
});

test("without a key the map says it isn't switched on, and asks TomTom nothing", async () => {
    const http = fakeHttp({ status: 200, data: png, headers: {} });
    const tiles = createMapTileService({ apiKey: "  ", http });
    assert.equal(tiles.available, false);
    await assert.rejects(tiles.tile({ z: "1", x: "0", y: "0" }), { statusCode: 503, code: "map_tiles_unavailable" });
    assert.equal(http.calls.length, 0);
});

test("TomTom's refusals and failures become plain answers without the key", async () => {
    const cases = [
        [{ status: 403, data: Buffer.alloc(0), headers: {} }, 502, "map_tiles_refused"],
        [{ status: 429, data: Buffer.alloc(0), headers: {} }, 503, "map_tiles_quota"],
        [{ status: 500, data: Buffer.alloc(0), headers: {} }, 502, "map_tiles_failed"],
        [new Error("connect ECONNREFUSED https://api.tomtom.com/...?key=secret-key"), 502, "map_tiles_failed"],
    ];
    for (const [reply, statusCode, code] of cases) {
        const tiles = createMapTileService({ apiKey: "secret-key", http: fakeHttp(reply) });
        await assert.rejects(tiles.tile({ z: "3", x: "1", y: "1" }), (error) => {
            assert.equal(error.statusCode, statusCode);
            assert.equal(error.code, code);
            assert.ok(!error.message.includes("secret-key"));
            return true;
        });
    }
    await assert.rejects(createMapTileService({ apiKey: "k", http: fakeHttp({}) }).tile({ z: "3", x: "9", y: "1" }), { statusCode: 400, code: "invalid_tile" });
});

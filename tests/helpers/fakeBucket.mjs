import { createHash, createHmac } from "node:crypto";
import http from "node:http";

// A pretend S3 server for tests, on this computer only. It checks each request's signature by its own
// calculation, and refuses the extra headers that Railway's buckets do not support.

const REGION = "auto";
const hmac = (key, text) => createHmac("sha256", key).update(text).digest();
const sha256 = (data) => createHash("sha256").update(data).digest("hex");

function signedCorrectly(req, { accessKeyId, secretAccessKey }) {
  const parts = /^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/([^/]+)\/s3\/aws4_request, SignedHeaders=([^,]+), Signature=([0-9a-f]{64})$/
    .exec(req.headers.authorization || "");
  if (!parts) return false;
  const [, id, day, region, names, signature] = parts;
  const headers = names.split(";").map((name) => `${name}:${req.headers[name]}\n`).join("");
  const request = [req.method, req.url, "", headers, names, req.headers["x-amz-content-sha256"]].join("\n");
  const text = ["AWS4-HMAC-SHA256", req.headers["x-amz-date"], `${day}/${region}/s3/aws4_request`, sha256(request)].join("\n");
  const key = ["aws4_request", "s3", region, day].reduceRight(hmac, `AWS4${secretAccessKey}`);
  return id === accessKeyId && region === REGION && names.split(";").includes("host") && hmac(key, text).toString("hex") === signature;
}

/** keepBodies: false remembers only the size, for tests that measure memory. */
export async function startFakeBucket({ keepBodies = true } = {}) {
  const keys = { accessKeyId: "test-key-id", secretAccessKey: "test-secret" };
  const objects = new Map();
  const bucket = {
    name: "files", objects, requests: [], closedEarly: 0,
    /** ok | hang (never answers) | broken (500) | stall (sends half a file, then nothing) | corrupt (gives back other bytes) */
    mode: "ok",
  };
  const refuse = (res, status, code) => res.writeHead(status, { "content-type": "application/xml" }).end(`<Error><Code>${code}</Code></Error>`);

  const server = http.createServer(async (req, res) => {
    bucket.requests.push({ method: req.method, url: req.url, host: req.headers.host });
    res.on("close", () => { if (!res.writableFinished) bucket.closedEarly += 1; });
    const hash = createHash("sha256");
    const chunks = [];
    let size = 0;
    try {
      for await (const chunk of req) { hash.update(chunk); size += chunk.length; if (keepBodies) chunks.push(chunk); }
    } catch { return; }
    if (bucket.mode === "hang") return;
    if (bucket.mode === "broken") return refuse(res, 500, "InternalError");
    if (Object.keys(req.headers).some((name) => /^x-amz-(checksum|sdk|server-side|trailer)/.test(name))) return refuse(res, 501, "NotImplemented");
    if (!signedCorrectly(req, keys)) return refuse(res, 403, "SignatureDoesNotMatch");
    if (req.method === "PUT") {
      if (req.headers["content-length"] === undefined) return refuse(res, 411, "MissingContentLength");
      if (hash.digest("hex") !== req.headers["x-amz-content-sha256"]) return refuse(res, 400, "XAmzContentSHA256Mismatch");
      objects.set(req.url, { body: Buffer.concat(chunks), size, type: req.headers["content-type"] });
      return res.writeHead(200).end();
    }
    if (req.method === "DELETE") { objects.delete(req.url); return res.writeHead(204).end(); }
    const object = objects.get(req.url);
    if (!object) return refuse(res, 404, "NoSuchKey");
    res.writeHead(200, { "content-length": object.body.length, "content-type": object.type });
    if (bucket.mode === "stall") return res.write(object.body.subarray(0, object.body.length / 2));
    return res.end(bucket.mode === "corrupt" ? Buffer.alloc(object.body.length) : object.body);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return Object.assign(bucket, {
    port,
    settings: { bucket: bucket.name, endpoint: `http://127.0.0.1:${port}`, region: REGION, ...keys, pathStyle: true },
    env: {
      FILE_STORAGE_BUCKET: bucket.name, FILE_STORAGE_ENDPOINT: `http://127.0.0.1:${port}`, FILE_STORAGE_PATH_STYLE: "true",
      FILE_STORAGE_ACCESS_KEY_ID: keys.accessKeyId, FILE_STORAGE_SECRET_ACCESS_KEY: keys.secretAccessKey,
    },
    async close() {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  });
}

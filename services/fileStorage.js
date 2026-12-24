import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import http from "node:http";
import https from "node:https";
import { pipeline } from "node:stream/promises";
import aws4 from "aws4";

// Uploaded files go to a private S3-compatible bucket (Railway Storage Bucket, Cloudflare R2, S3)
// when one is set, and to the database when none is (LOAD-021). The settings are in README.md.

const NEEDED = ["BUCKET", "ENDPOINT", "ACCESS_KEY_ID", "SECRET_ACCESS_KEY"];
const EMPTY_SHA256 = createHash("sha256").digest("hex");
const LIMITS = Object.freeze({
  answerMs: 10_000, // the bucket says nothing at all
  uploadMs: 60_000, // one whole upload
  downloadIdleMs: 60_000, // longer, because a slow phone makes the bucket wait
});

/** The bucket's settings, or null when files belong in the database. */
export function fileStorageSettings(env = process.env) {
  const read = (name) => String(env[name] ?? "").trim();
  // Railway's own names count only when none of ours is set, so a half-filled setting is noticed.
  const prefix = NEEDED.some((name) => read(`FILE_STORAGE_${name}`)) ? "FILE_STORAGE_" : "";
  const missing = NEEDED.filter((name) => !read(prefix + name));
  if (missing.length) {
    if (prefix) console.warn(`[Files] No bucket is used, because these are empty: ${missing.map((name) => prefix + name).join(", ")}.`);
    return null;
  }
  const endpoint = read(`${prefix}ENDPOINT`);
  const address = /^https?:\/\//i.test(endpoint) ? endpoint : `https://${endpoint}`;
  if (!URL.canParse(address)) {
    console.warn(`[Files] No bucket is used, because ${prefix}ENDPOINT is not an address.`);
    return null;
  }
  return {
    bucket: read(`${prefix}BUCKET`),
    endpoint: address,
    region: read(`${prefix}REGION`) || "auto",
    accessKeyId: read(`${prefix}ACCESS_KEY_ID`),
    secretAccessKey: read(`${prefix}SECRET_ACCESS_KEY`),
    pathStyle: /^(1|true|yes|on)$/i.test(read("FILE_STORAGE_PATH_STYLE")),
  };
}

/** A new name in the bucket: nobody can guess it, and it says nothing about the file or its owner. */
export const newFileKey = () => `uploads/${randomUUID()}`;

/** SHA-256 of a Buffer, or of the file at a path. */
export async function sha256Of(file) {
  const hash = createHash("sha256");
  if (Buffer.isBuffer(file)) hash.update(file);
  else await pipeline(createReadStream(file), hash);
  return hash.digest("hex");
}

/** Why the bucket refused, for the log: its short code only ("AccessDenied"), never the whole answer. */
async function refusal(response) {
  let text = "";
  for await (const chunk of response) {
    text += chunk;
    if (text.length > 4096) break;
  }
  response.destroy(); // It may still be receiving a file it does not want.
  const code = /<Code>(\w+)<\/Code>/.exec(text)?.[1];
  return Object.assign(new Error(`it answered ${response.statusCode}${code ? ` ${code}` : ""}`), { status: response.statusCode, code });
}

export function createBucket(settings, limits = {}) {
  const { answerMs, uploadMs, downloadIdleMs } = { ...LIMITS, ...limits };
  const base = new URL(settings.endpoint);
  const client = base.protocol === "http:" ? http : https;
  const inHost = settings.pathStyle ? "" : `${settings.bucket}.`;
  const folder = base.pathname.replace(/\/+$/, "") + (settings.pathStyle ? `/${settings.bucket}` : "");

  function send(method, key, { headers, body, signal } = {}) {
    const { path, headers: signed } = aws4.sign({
      service: "s3", region: settings.region, method, path: `${folder}/${key}`,
      headers: { host: inHost + base.host, "x-amz-content-sha256": EMPTY_SHA256, ...headers },
    }, settings);
    return new Promise((resolve, reject) => {
      const request = client.request({
        method, path, headers: signed, signal, hostname: inHost + base.hostname, port: base.port, agent: false, timeout: answerMs,
      }, resolve);
      request.on("error", reject);
      request.on("timeout", () => request.destroy(new Error("it does not answer")));
      if (typeof body === "string") pipeline(createReadStream(body), request).catch(reject);
      else request.end(body);
    });
  }

  return {
    /** Stores a Buffer or the file at a path. The bucket checks the content against the signed hash. */
    async put(key, file, { size, type }) {
      const response = await send("PUT", key, {
        body: file,
        signal: AbortSignal.timeout(uploadMs),
        headers: { "content-length": size, "content-type": type || "application/octet-stream", "x-amz-content-sha256": await sha256Of(file) },
      });
      if (response.statusCode !== 200) throw await refusal(response);
      response.resume();
    },

    /** A stream of the file; null when the bucket does not have it. */
    async open(key, { signal } = {}) {
      const response = await send("GET", key, { signal });
      if (response.statusCode === 200) {
        response.setTimeout(downloadIdleMs);
        return response;
      }
      const error = await refusal(response);
      if (error.status === 404 && error.code !== "NoSuchBucket") return null;
      throw error;
    },

    async remove(key) {
      const response = await send("DELETE", key);
      if (![200, 204, 404].includes(response.statusCode)) throw await refusal(response);
      response.resume();
    },
  };
}

let current;

/** The bucket this server uses, or null when files go to the database. */
export function getFileBucket() {
  if (current === undefined) {
    const settings = fileStorageSettings();
    current = settings && createBucket(settings);
  }
  return current;
}

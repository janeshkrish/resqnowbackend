import http from "node:http";
import https from "node:https";
import { gunzip } from "node:zlib";
import { percentile } from "./verdict.mjs";

// Asks the server something, and writes down how long it took and what went wrong.

const TIMEOUT_MS = 15_000;
/** A live message that has not arrived after this long is lost: it counts as an error and as this slow. */
export const LOST_MS = 5000;

const agents = { "http:": new http.Agent({ keepAlive: true, maxSockets: 4000 }), "https:": new https.Agent({ keepAlive: true, maxSockets: 4000 }) };
export const closeConnections = () => Object.values(agents).forEach((agent) => agent.destroy());

/** One request. Never fails: a lost connection is status 0. Redirects are not followed, so it stays on this server. */
export function send(server, method, route, { token, body, read = false } = {}) {
  const url = new URL(route, server);
  const payload = body === undefined ? null : JSON.stringify(body);
  return new Promise((resolve) => {
    const request = (url.protocol === "https:" ? https : http).request(url, {
      method, agent: agents[url.protocol], timeout: TIMEOUT_MS,
      headers: { "accept-encoding": "gzip", ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(payload ? { "content-type": "application/json", "content-length": Buffer.byteLength(payload) } : {}) },
    }, (response) => {
      const parts = [];
      response.on("data", (part) => { if (read) parts.push(part); });
      response.on("error", () => resolve({ status: 0 }));
      response.on("end", () => {
        const done = (bytes) => { let json = null; try { json = JSON.parse(bytes.toString()); } catch { /* not JSON */ } resolve({ status: response.statusCode, body: json }); };
        if (!read) resolve({ status: response.statusCode });
        else if (response.headers["content-encoding"] === "gzip") gunzip(Buffer.concat(parts), (error, bytes) => (error ? resolve({ status: 0 }) : done(bytes)));
        else done(Buffer.concat(parts));
      });
    });
    request.on("timeout", () => request.destroy(new Error("no answer")));
    request.on("error", () => resolve({ status: 0 }));
    request.end(payload);
  });
}

const nameOf = (method, route) => `${method} ${route.split("?")[0].replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, ":id")}`;

export class Meter {
  constructor() { this.waiting = new Set(); this.measuring = false; this.reset(); }

  reset() {
    this.times = { answers: [], bookings: [], live: [] };
    this.offers = [];
    this.calls = new Map();
    this.problems = new Map();
    this.errors = 0;
    this.total = 0;
  }

  start() { this.reset(); this.measuring = true; this.since = performance.now(); }

  /** Asks and measures. `fine`: refusals that are part of normal use, such as "another technician was faster". */
  async ask(server, method, route, { kind = "answers", fine = [], ...options } = {}) {
    const item = { kind, name: nameOf(method, route), from: performance.now() };
    this.waiting.add(item);
    const answer = await send(server, method, route, options);
    this.waiting.delete(item);
    const ok = (answer.status >= 200 && answer.status < 300) || fine.includes(answer.status);
    this.took(item, performance.now() - item.from);
    if (this.measuring) this.total += 1;
    if (!ok) this.problem(`${item.name}: ${answer.status || "no answer"}`);
    return { ...answer, ok };
  }

  took({ kind, name }, ms) {
    if (!this.measuring) return;
    this.times[kind].push(ms);
    if (!this.calls.has(name)) this.calls.set(name, []);
    this.calls.get(name).push(ms);
  }

  live(ms) {
    if (!this.measuring) return;
    this.times.live.push(ms);
    this.total += 1;
    if (ms >= LOST_MS) this.problem("a live message did not arrive");
  }

  problem(what) {
    if (!this.measuring) return;
    this.errors += 1;
    this.problems.set(what, (this.problems.get(what) || 0) + 1);
  }

  /** The numbers of this step. Requests still waiting count with the time they have waited so far. */
  stop() {
    const now = performance.now();
    for (const item of this.waiting) if (now - item.from > 1000) this.took(item, now - item.from);
    this.measuring = false;
    const seconds = (now - this.since) / 1000;
    const slowest = [...this.calls].map(([name, times]) => ({ name, count: times.length, half: Math.round(percentile(times, 0.5)), p95: Math.round(percentile(times)) }));
    return {
      ...this.times, errors: this.errors, total: this.total,
      perSecond: Math.round(this.total / seconds),
      bookingsPerMinute: Math.round((this.times.bookings.length / seconds) * 60),
      firstOfferMs: percentile(this.offers),
      slowest: slowest.sort((a, b) => b.p95 - a.p95).slice(0, 8),
      most: slowest.sort((a, b) => b.count - a.count).slice(0, 8),
      problems: Object.fromEntries([...this.problems].sort((a, b) => b[1] - a[1]).slice(0, 8)),
    };
  }
}

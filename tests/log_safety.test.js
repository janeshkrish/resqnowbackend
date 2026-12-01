import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// Launch checklist #11: secrets and personal data stay out of server logs.
// A source check, so a new log line can't quietly bring them back.

const source = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const logCalls = (text) => text.split(/\r?\n/).filter((line) => /console\.(log|info|warn|error|debug)\(/.test(line));

test("payment checks never log the expected or supplied signature", () => {
  for (const line of logCalls(source("routes/payments.js"))) {
    assert.doesNotMatch(line, /\bexpected\b|razorpay_signature|generated_signature|signature:/, line.trim());
  }
});

test("customer sign-in logs show masked emails only", () => {
  for (const line of logCalls(source("routes/users.js"))) {
    assert.doesNotMatch(line, /\$\{(normalizedEmail|email)\}/, line.trim());
  }
});

test("request logs leave out query strings (they can carry one-time codes)", () => {
  for (const line of source("index.js").split(/\r?\n/)) {
    if (/req\.originalUrl|req\.url\b/.test(line) && /console\.|`\[/.test(line)) {
      assert.match(line, /originalUrl\.split\("\?"\)\[0\]/, line.trim());
    }
  }
});

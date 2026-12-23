import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { checkRazorpayCredentials, gatewayErrorResponse, isGatewayError, razorpayEnv, razorpayKeyMode,
  razorpayReadiness, resetRazorpayCredentialState } from "../services/razorpayGateway.js";

const refusal = (statusCode, description, code = "BAD_REQUEST_ERROR") => ({ statusCode, error: { code, description } });
const env = (over = {}) => ({ RAZORPAY_KEY_ID: "rzp_live_Abc123", RAZORPAY_KEY_SECRET: "secret", ...over });

test("a key or secret pasted with spaces or a line break is used without them", () => {
  assert.equal(razorpayEnv("RAZORPAY_KEY_SECRET", { RAZORPAY_KEY_SECRET: "  s3cret\n" }), "s3cret");
  const ready = razorpayReadiness({ env: env({ RAZORPAY_KEY_SECRET: "secret \r\n" }) });
  assert.deepEqual(ready.trimmed, ["RAZORPAY_KEY_SECRET"], "/ready says which one had them, never the value");
  assert.ok(!JSON.stringify(ready).includes("secret"));
});

test("key mode comes from the key id prefix", () => {
  assert.equal(razorpayKeyMode("rzp_live_x"), "live");
  assert.equal(razorpayKeyMode("rzp_test_x"), "test");
  assert.equal(razorpayKeyMode(""), "missing");
  assert.equal(razorpayKeyMode("abc"), "unknown");
});

test("only Razorpay's plain-object refusals count as gateway errors", () => {
  assert.equal(isGatewayError(refusal(401, "Authentication failed")), true);
  const ours = Object.assign(new Error("Request changed"), { statusCode: 409 });
  assert.equal(isGatewayError(ours), false, "our own 409s keep their message and status");
  assert.equal(isGatewayError(null), false);
});

test("a refusal becomes a 502 with a message a person can act on", () => {
  const keys = gatewayErrorResponse(refusal(401, "Authentication failed"));
  assert.equal(keys.status, 502);
  assert.equal(keys.body.code, "PAYMENT_GATEWAY_AUTH");
  const other = gatewayErrorResponse(refusal(400, "Order amount less than minimum amount allowed"), { action: "start the dues payment" });
  assert.equal(other.body.error, "The payment provider could not start the dues payment: Order amount less than minimum amount allowed. Please try again later.");
});

test("the startup check says whether Razorpay accepts the keys, without creating anything", async () => {
  resetRazorpayCredentialState();
  const calls = [];
  const accepts = { orders: { all: async (query) => { calls.push(query); return { items: [] }; } } };
  assert.equal((await checkRazorpayCredentials({ env: env(), client: accepts })).credentials, "ok");
  assert.deepEqual(calls, [{ count: 1 }]);
  const refuses = { orders: { all: async () => { throw refusal(401, "Authentication failed"); } } };
  const state = await checkRazorpayCredentials({ env: env(), client: refuses });
  assert.equal(state.credentials, "rejected");
  assert.equal(state.mode, "live");
  assert.equal(state.reason, "Authentication failed");
  const offline = { orders: { all: async () => { throw new Error("getaddrinfo ENOTFOUND api.razorpay.com"); } } };
  assert.equal((await checkRazorpayCredentials({ env: env(), client: offline })).credentials, "unreachable");
  assert.equal((await checkRazorpayCredentials({ env: {} })).credentials, "missing");
  resetRazorpayCredentialState();
});

test("every place that reads the Razorpay keys trims them, and /ready reports payments", () => {
  for (const file of ["routes/payments.js", "routes/technicians.js", "routes/service_requests.js", "services/marketplaceRefundService.js"]) {
    const source = readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
    for (const match of source.matchAll(/String\(process\.env\.RAZORPAY_[A-Z_]+[^)]*\)(\.trim\(\))?/g)) {
      assert.ok(match[1], `${file}: ${match[0]} is trimmed`);
    }
  }
  const index = readFileSync(new URL("../index.js", import.meta.url), "utf8");
  assert.match(index, /payments: razorpayReadiness\(\)/);
  assert.match(index, /startRazorpayCredentialCheck\(\)/);
});

test("technician dues orders: under ₹1 is refused before Razorpay, and the order carries the server's key id", () => {
  const source = readFileSync(new URL("../routes/technicians.js", import.meta.url), "utf8");
  assert.match(source, /RAZORPAY_MIN_ORDER_PAISE = 100/);
  assert.match(source, /res\.json\(\{ \.\.\.order, key_id: RAZORPAY_KEY_ID \}\)/);
  assert.equal((source.match(/router\.post\(["'][^"']+["'], verifyTechnician, sendDuesOrder\)/g) || []).length, 2, "both dues routes use it");
});

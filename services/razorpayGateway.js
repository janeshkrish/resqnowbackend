import Razorpay from "razorpay";
import { toPaise } from "../utils/money.js";

// Razorpay keys, how a refusal from Razorpay is told to the app, and whether Razorpay accepts our keys.
//
// The Razorpay SDK reports a refused call as a plain object { statusCode, error: { code, description } },
// not an Error. Passed on as it was, Razorpay's 401 ("Authentication failed": the key id and secret don't
// match, or a stray space came in with a pasted secret) reached the customer's app as if their own login had
// failed, with no message. Every Razorpay refusal is now a 502 with Razorpay's reason.

const RAZORPAY_ENV = ["RAZORPAY_KEY_ID", "RAZORPAY_KEY_SECRET"];

/** A Razorpay key or secret from the environment, without the spaces or line break a paste can bring. */
export function razorpayEnv(name, env = process.env) {
  return String(env[name] || "").trim();
}

export function razorpayKeyMode(keyId) {
  const id = String(keyId || "").trim();
  if (id.startsWith("rzp_live_")) return "live";
  if (id.startsWith("rzp_test_")) return "test";
  return id ? "unknown" : "missing";
}

export function isRazorpayConfigured(env = process.env) {
  return RAZORPAY_ENV.every((name) => {
    const value = razorpayEnv(name, env);
    return value && !value.includes("placeholder");
  });
}

/** A refusal from Razorpay (as opposed to our own errors, which are Errors). */
export function isGatewayError(error) {
  return Boolean(error) && typeof error === "object" && !(error instanceof Error) &&
    Number.isInteger(Number(error.statusCode)) && Number(error.statusCode) > 0 &&
    Boolean(error.error) && typeof error.error === "object";
}

export function gatewayErrorDetails(error) {
  const status = Number(error?.statusCode) || null;
  const reason = String(error?.error?.description || "").replace(/\s+/g, " ").trim().slice(0, 200) || null;
  const code = String(error?.error?.code || "").trim().slice(0, 64) || null;
  return { status, reason, code };
}

/**
 * What the app is told when Razorpay refuses: 502 (Razorpay's problem, not the caller's sign-in),
 * a message a person can act on, and Razorpay's own reason for support.
 */
export function gatewayErrorResponse(error, { action = "start the online payment" } = {}) {
  const { status, reason, code } = gatewayErrorDetails(error);
  const keysRefused = status === 401;
  return {
    status: 502,
    body: {
      code: keysRefused ? "PAYMENT_GATEWAY_AUTH" : "PAYMENT_GATEWAY_REJECTED",
      error: keysRefused
        ? "Online payment is unavailable right now: the payment provider did not accept ResQNow's payment keys. Please try again later."
        : `The payment provider could not ${action}${reason ? `: ${reason}` : "."}${reason && !/[.!?]$/.test(reason) ? "." : ""} Please try again later.`,
      gatewayStatus: status,
      gatewayCode: code,
      gatewayReason: reason,
    },
  };
}

/** One line for the server log: what Razorpay said, never the keys. */
export function describeGatewayError(error) {
  if (!isGatewayError(error)) return String(error?.message || error);
  const { status, reason, code } = gatewayErrorDetails(error);
  return `Razorpay refused (HTTP ${status}${code ? `, ${code}` : ""})${reason ? `: ${reason}` : ""}`;
}

const RAZORPAY_API = "https://api.razorpay.com/v1";

/**
 * One call to Razorpay. The SDK (2.9) cannot send the refund key header and has no time limit, so refunds
 * use this. A refusal is thrown as the SDK throws it ({ statusCode, error }); a time-out, a lost connection
 * or an unreadable answer as an Error: then nobody knows what Razorpay did.
 */
async function razorpayRequest(path, { method = "GET", headers = {}, body, env = process.env, timeoutMs = 20_000 } = {}) {
  const credentials = Buffer.from(`${razorpayEnv("RAZORPAY_KEY_ID", env)}:${razorpayEnv("RAZORPAY_KEY_SECRET", env)}`).toString("base64");
  const response = await fetch(`${RAZORPAY_API}${path}`, {
    method,
    headers: { Authorization: `Basic ${credentials}`, ...(body ? { "Content-Type": "application/json" } : {}), ...headers },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const answer = await response.json().catch(() => null);
  if (!response.ok) {
    const error = answer?.error && typeof answer.error === "object" ? answer.error : { description: answer?.message || null };
    throw { statusCode: response.status, error };
  }
  if (!answer || typeof answer !== "object") throw new Error("Razorpay's answer could not be read.");
  return answer;
}

/** Sends a refund. `reference` is ours: Razorpay answers a second request with the same one with the first refund. */
export async function createRazorpayRefund({ razorpayPaymentId, reference, amount, notes }) {
  const refund = await razorpayRequest(`/payments/${encodeURIComponent(razorpayPaymentId)}/refund`, {
    method: "POST",
    headers: { "X-Refund-Idempotency": reference },
    body: { amount: toPaise(amount), speed: "normal", receipt: reference, notes },
  });
  if (!refund.id) throw new Error("Razorpay's answer has no refund number.");
  return refund;
}

/** The refund we sent under `reference`, or null if Razorpay has none. Sends nothing. */
export async function findRazorpayRefund({ razorpayPaymentId, reference }) {
  let items;
  try {
    ({ items } = await razorpayRequest(`/payments/${encodeURIComponent(razorpayPaymentId)}/refunds?count=100`));
  } catch (error) {
    // Razorpay does not know the payment (for example a test payment with live keys): it has no refund either.
    if (isGatewayError(error) && /does not exist/i.test(String(error.error.description))) return null;
    throw error;
  }
  if (!Array.isArray(items)) throw new Error("Razorpay's list of refunds could not be read.");
  return items.find((item) => item?.receipt === reference || item?.notes?.refund_reference === reference) || null;
}

let credentialState = { credentials: "unchecked", checkedAt: null, reason: null };

/**
 * Asks Razorpay whether it accepts our keys (a read of at most one order; nothing is created).
 * "ok", "rejected" (wrong key id or secret, or the pair is from different modes), "error"
 * (Razorpay answered with another refusal), "unreachable", or "missing".
 */
export async function checkRazorpayCredentials({ env = process.env, client, now = () => new Date() } = {}) {
  const configured = isRazorpayConfigured(env);
  if (!configured) {
    credentialState = { credentials: "missing", checkedAt: now().toISOString(), reason: "RAZORPAY_KEY_ID or RAZORPAY_KEY_SECRET is not set." };
    return razorpayReadiness({ env });
  }
  const gateway = client || new Razorpay({ key_id: razorpayEnv("RAZORPAY_KEY_ID", env), key_secret: razorpayEnv("RAZORPAY_KEY_SECRET", env) });
  try {
    await gateway.orders.all({ count: 1 });
    credentialState = { credentials: "ok", checkedAt: now().toISOString(), reason: null };
  } catch (error) {
    const details = isGatewayError(error) ? gatewayErrorDetails(error) : null;
    credentialState = {
      credentials: details ? (details.status === 401 ? "rejected" : "error") : "unreachable",
      checkedAt: now().toISOString(),
      reason: details ? details.reason : String(error?.message || error).slice(0, 200),
    };
  }
  return razorpayReadiness({ env });
}

/** For /ready: which keys are in use and whether Razorpay accepts them. Never the keys themselves. */
export function razorpayReadiness({ env = process.env } = {}) {
  const padded = RAZORPAY_ENV.filter((name) => {
    const raw = String(env[name] || "");
    return raw && raw !== raw.trim();
  });
  return {
    configured: isRazorpayConfigured(env),
    mode: razorpayKeyMode(razorpayEnv("RAZORPAY_KEY_ID", env)),
    ...credentialState,
    ...(padded.length ? { trimmed: padded } : {}),
  };
}

let credentialTimer = null;

/** Checks at startup, and again every 10 minutes until Razorpay accepts the keys. */
export function startRazorpayCredentialCheck({ intervalMs = 10 * 60_000 } = {}) {
  if (credentialTimer) return;
  const run = async () => {
    const state = await checkRazorpayCredentials().catch(() => razorpayReadiness());
    if (state.credentials === "ok") {
      console.log(`[Payments] Razorpay accepts the ${state.mode} keys.`);
      if (credentialTimer) { clearInterval(credentialTimer); credentialTimer = null; }
    } else {
      console.error(`[Payments] Razorpay keys not usable (${state.mode} key, ${state.credentials})${state.reason ? `: ${state.reason}` : ""}`);
    }
    if (state.trimmed?.length) console.warn(`[Payments] ${state.trimmed.join(" and ")} had spaces or a line break around it; they are ignored.`);
    return state;
  };
  credentialTimer = setInterval(() => { void run(); }, intervalMs);
  credentialTimer.unref?.();
  void run();
}

export function resetRazorpayCredentialState() {
  credentialState = { credentials: "unchecked", checkedAt: null, reason: null };
  if (credentialTimer) { clearInterval(credentialTimer); credentialTimer = null; }
}

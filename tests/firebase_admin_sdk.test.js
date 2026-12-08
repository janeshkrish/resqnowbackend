import assert from "node:assert/strict";
import test from "node:test";
import { generateKeyPairSync } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

// Push notifications and phone login run on the real Firebase Admin SDK. The other tests fake
// its answers, so a breaking SDK upgrade (14.0 removed admin.apps, admin.credential,
// admin.messaging() and admin.auth()) would only show on Railway. Here the real SDK runs
// with a throwaway key that never leaves this process; nothing is sent over the network.

const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});
process.env.FIREBASE_SERVICE_ACCOUNT_JSON = JSON.stringify({
  type: "service_account",
  project_id: "resqnow-sdk-test",
  client_email: "sdk-test@resqnow-sdk-test.iam.gserviceaccount.com",
  private_key: privateKey,
});

const { getApps } = await import("firebase-admin/app");
const { getMessaging } = await import("firebase-admin/messaging");
const { notificationService } = await import("../services/notificationService.js");
const { verifyFirebaseIdToken } = await import("../services/phoneLogin.js");

test("the notification service starts Firebase Admin from the service account settings", () => {
  assert.equal(notificationService.isInitialized, true);
  assert.equal(getApps().length, 1);
  assert.equal(getApps()[0].options.credential !== undefined, true);
  assert.equal(typeof getMessaging().sendEachForMulticast, "function");
});

test("phone login hands the token to Firebase's own check", async () => {
  // A broken SDK call fails with a TypeError; Firebase itself refuses a token that isn't one.
  await assert.rejects(verifyFirebaseIdToken("not-a-firebase-token"), (error) => {
    assert.match(String(error?.code), /^auth\//);
    return true;
  });
});

test("no code uses the firebase-admin namespace that 14.0 removed", async () => {
  const offenders = [];
  for (const directory of ["services", "routes", "utils", "workers", "scripts", "."]) {
    let names = [];
    try { names = await fs.readdir(directory); } catch { continue; }
    for (const name of names.filter((n) => /\.(c|m)?js$/.test(n))) {
      const source = await fs.readFile(path.join(directory, name), "utf8");
      if (/from\s+["']firebase-admin["']|require\(\s*["']firebase-admin["']\s*\)/.test(source)) offenders.push(path.join(directory, name));
    }
  }
  assert.deepEqual(offenders, [], "import from firebase-admin/app, /messaging or /auth instead");
});

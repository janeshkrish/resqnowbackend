import passwords from "./passwordHash.js";
import crypto from "node:crypto";

// Sign-in must take as long for an unknown account, or one without a password, as for a wrong
// password, so the time can't tell which emails or numbers are registered (launch checklist #39).
let standIn;
const standInHash = () => (standIn ||= passwords.hash(crypto.randomBytes(24).toString("hex"), 10));

/** True only when `hash` is a stored bcrypt hash and the password matches it. */
export async function passwordMatches(password, hash) {
  const stored = typeof hash === "string" && hash.startsWith("$2");
  const matches = await passwords.compare(String(password ?? ""), stored ? hash : await standInHash());
  return stored && matches;
}

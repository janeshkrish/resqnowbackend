import { indianMobile } from "../utils/phone.js";

// The longest text each part of a booking may have; the database columns are at least this long.
const LONGEST = [
  { names: ["address"], label: "The address", max: 512 },
  { names: ["dropAddress", "dropLocation", "drop_address"], label: "The drop address", max: 512 },
  { names: ["vehicle_model"], label: "The vehicle model", max: 100 },
  { names: ["vehicle_brand"], label: "The vehicle brand", max: 100 },
  { names: ["description"], label: "The description", max: 2000 },
  { names: ["contact_name"], label: "The name", max: 120 },
  { names: ["contact_email"], label: "The email address", max: 255 },
];

export const CONTACT_PHONE_ERROR = "Enter a 10-digit mobile number, so your technician can call you.";

/** What is wrong with the text in a booking, as { code, field, error }, or null. */
export function bookingTextProblem(body = {}) {
  for (const { names, label, max } of LONGEST) {
    for (const name of names) {
      const value = body[name];
      if (value === undefined || value === null) continue;
      // Older apps send a number as a model, or the drop point as an object, so only text and lists are judged.
      if (Array.isArray(value)) return { code: "invalid_text", field: name, error: `${label} must be text.` };
      if (typeof value === "string" && value.length > max) {
        return { code: "too_long", field: name, error: `${label} is too long. Use at most ${max} characters.` };
      }
    }
  }
  return null;
}

/**
 * The number the technician will call: the one typed for this booking, or the account's own when
 * none was typed. "" when there is no number that can be called.
 */
export async function bookingContactPhone(typed, loadAccount) {
  if (typed !== undefined && typed !== null && String(typed).trim() !== "") return indianMobile(typed);
  const account = await loadAccount();
  return indianMobile(account?.phone) || indianMobile(account?.phone_e164);
}

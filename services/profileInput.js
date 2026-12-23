import { indianMobile } from "../utils/phone.js";
import { istDayKey } from "./istTime.js";

const GENDERS = new Set(["male", "female", "other"]);
const problem = (field, error) => ({ field, error });

function birthdayProblem(value, today) {
  const day = /^(\d{4})-(\d{2})-(\d{2})(T.*)?$/.exec(String(value).trim());
  if (!day) return "Enter your birthday as day, month and year.";
  const [, year, month, date] = day.map(Number);
  const real = new Date(Date.UTC(year, month - 1, date));
  if (real.getUTCFullYear() !== year || real.getUTCMonth() !== month - 1 || real.getUTCDate() !== date) return "That day does not exist. Check your birthday.";
  if (`${day[1]}-${day[2]}-${day[3]}` > today) return "Your birthday can't be in the future.";
  if (year < 1900) return "Check the year of your birthday.";
  return null;
}

/**
 * Checks the profile fields a customer sends. Returns { changes } with clean values for the
 * columns to update, or { problem: { field, error } } naming the wrong field.
 * An empty phone, birthday or gender removes it.
 */
export function readProfileChanges(body = {}, { today = istDayKey(Date.now()) } = {}) {
  const changes = {};
  const { name, phone, birthday, gender } = body;
  const empty = (value) => value === null || (typeof value === "string" && value.trim() === "");

  if (name !== undefined && !empty(name)) {
    if (typeof name !== "string") return { problem: problem("name", "Enter your name.") };
    if (name.trim().length > 120) return { problem: problem("name", "That name is too long. Use at most 120 characters.") };
    changes.full_name = name.trim();
  }
  if (phone !== undefined) {
    const digits = empty(phone) ? null : indianMobile(phone);
    if (digits === "") return { problem: problem("phone", "Enter a valid 10-digit mobile number.") };
    changes.phone = digits;
  }
  if (birthday !== undefined) {
    const wrong = empty(birthday) ? null : birthdayProblem(birthday, today);
    if (wrong) return { problem: problem("birthday", wrong) };
    changes.birthday = empty(birthday) ? null : String(birthday).trim().slice(0, 10);
  }
  if (gender !== undefined) {
    const choice = empty(gender) ? null : String(gender).trim().toLowerCase();
    if (choice !== null && !GENDERS.has(choice)) return { problem: problem("gender", "Choose male, female or other.") };
    changes.gender = choice;
  }
  return { changes };
}

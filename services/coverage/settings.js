import { parseJson, rows } from "./store.js";

// Every number the coverage pages judge by can be changed by an admin. These are only what applies until then.
const RULES = {
  targetMinutes: { value: 25, min: 5, max: 120 }, // dispatch to arrival
  readyMinutes: { value: null, min: 0, max: 30 }, // null: measured from our own jobs
  goalPercent: { value: 90, min: 50, max: 99 },
  enough: { value: 2, min: 1, max: 20 },
  defaultRadiusKm: { value: 10, min: 1, max: 200 }, // when a technician has not set one
  usualRadiusKm: { value: 40, min: 5, max: 500 }, // further than this is pointed out: it makes everywhere look served
  readyMinJobs: { value: 10, min: 1, max: 200 }, // fewer jobs than this say nothing about how long setting off takes
  placeReachKm: { value: 4, min: 1, max: 20 }, // how far around a place counts as somewhere people need help
  prospectKeepDays: { value: 180, min: 30, max: 1095 },
};
export const SETTING_KEYS = Object.keys(RULES);

export async function getCoverageSettings(pool) {
  const saved = new Map((await rows(pool, "SELECT setting_key, setting_value FROM coverage_settings")).map((row) => [row.setting_key, parseJson(row.setting_value)]));
  return Object.fromEntries(SETTING_KEYS.map((key) => [key, saved.has(key) ? saved.get(key) : RULES[key].value]));
}

/** Saves the settings that were sent, or answers with an error when one of them is not usable. */
export async function saveCoverageSettings(pool, input = {}, by = null) {
  const changes = [];
  for (const [key, value] of Object.entries(input || {})) {
    const rule = Object.hasOwn(RULES, key) ? RULES[key] : null;
    if (!rule) return { error: `Unknown setting: ${key}.` };
    if (value === null && rule.value === null) { changes.push([key, null]); continue; }
    const number = Number(value);
    if (value === null || value === "" || typeof value === "boolean" || !Number.isFinite(number) || number < rule.min || number > rule.max) {
      return { error: `${key} must be between ${rule.min} and ${rule.max}.` };
    }
    changes.push([key, Math.round(number)]);
  }
  for (const [key, value] of changes) {
    await pool.execute(
      "INSERT INTO coverage_settings (setting_key, setting_value, set_by) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value), set_by = VALUES(set_by)",
      [key, JSON.stringify(value), by]
    );
  }
  return getCoverageSettings(pool);
}

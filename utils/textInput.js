/**
 * Checks text fields that came from outside. `rules` maps a field to { label, max, required }.
 * Returns { field, error } for the first wrong one, or null. Missing fields are fine unless required.
 */
export function textProblem(body, rules) {
  for (const [field, { label, max, required = false }] of Object.entries(rules)) {
    const value = body?.[field];
    if (value === undefined || value === null || value === "") {
      if (required) return { field, error: `${label} is required.` };
      continue;
    }
    if (typeof value !== "string") return { field, error: `${label} must be text.` };
    if (value.trim().length > max) return { field, error: `${label} is too long. Use at most ${max} characters.` };
    if (required && !value.trim()) return { field, error: `${label} is required.` };
  }
  return null;
}

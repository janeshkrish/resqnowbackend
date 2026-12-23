const LIMITS = { name: 120, email: 255, subject: 200, message: 5000 };
const LABELS = { name: "your name", email: "your email address", subject: "a subject", message: "your message" };

/** The contact form's fields as clean text, or { problem: { field, error } } naming the wrong one. */
export function readContactMessage(body) {
  const fields = {};
  for (const [field, max] of Object.entries(LIMITS)) {
    const value = body?.[field];
    if (typeof value !== "string" || !value.trim()) return { problem: { field, error: `Enter ${LABELS[field]}.` } };
    if (value.trim().length > max) return { problem: { field, error: `That is too long. Use at most ${max} characters.` } };
    fields[field] = value.trim();
  }
  // One line each: a line break in these could add headers to the email.
  for (const field of ["name", "email", "subject"]) fields[field] = fields[field].replace(/\s+/g, " ");
  if (!/^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/.test(fields.email)) return { problem: { field: "email", error: "Enter a valid email address." } };
  return fields;
}

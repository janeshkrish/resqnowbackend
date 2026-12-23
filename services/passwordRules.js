// One rule for every place a password is chosen: sign-up, the code check after it, and accounts an
// admin makes. bcrypt reads only the first 72 bytes, so a longer password is refused, not cut.
export const MIN_PASSWORD_LENGTH = 8;

/** What is wrong with a new password, in words for the person choosing it; null when it is fine. */
export function passwordProblem(password) {
  if (typeof password !== "string" || password.length < MIN_PASSWORD_LENGTH) return `Password must be at least ${MIN_PASSWORD_LENGTH} characters.`;
  if (Buffer.byteLength(password, "utf8") > 72) return "Password is too long. Use 72 characters or fewer.";
  return null;
}

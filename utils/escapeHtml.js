const ENTITIES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

/** Text someone typed, made safe to place in the HTML of an email. */
export const escapeHtml = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => ENTITIES[char]);

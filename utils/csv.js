const NUMBER = /^[-+]?\d+(\.\d+)?$/;

/**
 * One cell of a CSV file. Excel and Google Sheets run text that starts with = + - or @ as a formula,
 * so such text gets a single quote in front and is shown as it was typed. Plain numbers stay numbers.
 */
export function csvCell(value) {
  if (value == null) return "";
  let text = String(value);
  if (/^\s*[=+\-@]/.test(text) && !NUMBER.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

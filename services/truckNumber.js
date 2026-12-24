// A truck type ticked at sign-up is saved as "TBD-FLATBED" until its owner types the number plate.
// Nobody should see that code (T-51).

/** Shown to the owner in place of a number plate that is still missing. */
export const NO_TRUCK_NUMBER = "Number not added";

/** The number plate, or "" while it is missing. */
export function truckNumber(value) {
  const text = String(value ?? "").trim();
  return !text || /^TBD-/i.test(text) || text.toLowerCase() === NO_TRUCK_NUMBER.toLowerCase() ? "" : text;
}

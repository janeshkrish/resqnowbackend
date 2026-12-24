// When is the server "good", and how many people can it take? Only calculation, nothing is sent from here.

export const LIMITS = Object.freeze({ share: 0.95, answerMs: 1000, bookingMs: 2000, liveMs: 2000, errorShare: 0.01 });

/** The time within which `share` of the list was done, or null for an empty list. */
export function percentile(times, share = LIMITS.share) {
  if (!times.length) return null;
  const sorted = [...times].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(sorted.length * share) - 1)];
}

/**
 * One step: { answers, bookings, live } are times in ms, `errors` how many of `total` went wrong.
 * A step in which something was not measured is never good: nothing is known about it.
 */
export function judge({ answers = [], bookings = [], live = [], errors = 0, total = 0 }, limits = LIMITS) {
  const result = {
    answerMs: percentile(answers, limits.share),
    bookingMs: percentile(bookings, limits.share),
    liveMs: percentile(live, limits.share),
    errorShare: total > 0 ? errors / total : null,
    reasons: [],
  };
  const check = (value, limit, what) => {
    if (value === null) result.reasons.push(`no ${what} measured`);
    else if (value > limit) result.reasons.push(`${what}: ${(value / 1000).toFixed(1)} s, more than ${limit / 1000} s`);
  };
  check(result.answerMs, limits.answerMs, "answers");
  check(result.bookingMs, limits.bookingMs, "bookings");
  check(result.liveMs, limits.liveMs, "live messages");
  if (result.errorShare === null) result.reasons.push("nothing measured");
  else if (result.errorShare >= limits.errorShare) result.reasons.push(`errors: ${(result.errorShare * 100).toFixed(1)}%, not under ${limits.errorShare * 100}%`);
  result.good = result.reasons.length === 0;
  return result;
}

/**
 * What to do after the steps so far (`history`: [{ people, good }]): { people } to test next, or { done }.
 * It climbs until the first bad step, tries the middle between that and the last good one, and then tests
 * the best number once more. `sure` is false when that repeat was bad: the next lower good number counts.
 */
export function nextStep(history, steps) {
  const firstBad = history.findIndex((step) => !step.good);
  if (firstBad === -1) {
    return history.length < steps.length ? { people: steps[history.length] }
      : { done: { people: steps.at(-1), atLeast: true, sure: true } };
  }
  const after = history.slice(firstBad + 1);
  const bad = history[firstBad].people;
  const good = firstBad ? history[firstBad - 1].people : 0;
  if (!good) {
    if (!after.length) return { people: bad };
    return { done: { people: after[0].good ? bad : 0, atLeast: false, sure: !after[0].good } };
  }
  if (!after.length) return { people: Math.round((good + bad) / 2) };
  const [middle, repeat] = after;
  const best = middle.good ? middle.people : good;
  if (!repeat) return { people: best };
  if (repeat.good) return { done: { people: best, atLeast: false, sure: true } };
  return { done: { people: middle.good ? good : history[firstBad - 2]?.people ?? 0, atLeast: false, sure: false } };
}

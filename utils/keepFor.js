/** Runs `load` at most once every `ms`; everyone asking meanwhile shares the answer. A failure is not kept. */
export function keepFor(ms, load, now = Date.now) {
  let kept = null;
  return () => {
    if (kept && now() < kept.until) return kept.answer;
    const mine = { until: now() + ms, answer: Promise.resolve().then(load) };
    kept = mine;
    mine.answer.catch(() => { if (kept === mine) kept = null; });
    return mine.answer;
  };
}

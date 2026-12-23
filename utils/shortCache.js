/**
 * Keeps results for a few seconds, and lets people who ask for the same thing at the same moment
 * share one answer instead of each starting the work again. Failures are not kept.
 */
export function createShortCache({ ttlMs, max = 500, now = Date.now }) {
  const entries = new Map();
  return {
    async get(key, load) {
      if (!(ttlMs > 0)) return load();
      const kept = entries.get(key);
      if (kept && kept.until > now()) return kept.value;
      const entry = { value: Promise.resolve().then(load), until: Infinity };
      entries.delete(key);
      entries.set(key, entry);
      if (entries.size > max) entries.delete(entries.keys().next().value);
      try {
        const value = await entry.value;
        entry.until = now() + ttlMs;
        return value;
      } catch (error) {
        if (entries.get(key) === entry) entries.delete(key);
        throw error;
      }
    },
    clear: () => entries.clear(),
  };
}

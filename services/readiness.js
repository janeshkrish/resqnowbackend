// Fix #29 (QA-020): /ready checks the things a booking needs now, not just whether startup
// worked. Each check gets a time limit; the whole result is reused for a few seconds, so
// frequent probes don't load the database. /health stays "the process is up".

const DEFAULT_CACHE_MS = 5000;
const DEFAULT_TIMEOUT_MS = 1000;

async function runCheck(check, timeoutMs) {
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ ok: false, error: `no answer within ${timeoutMs} ms` }), timeoutMs);
  });
  const attempt = (async () => {
    try {
      const result = await check();
      return result && typeof result === "object" && "ok" in result ? result : { ok: true };
    } catch (error) {
      return { ok: false, error: String(error?.message || error).slice(0, 200) };
    }
  })();
  try {
    return await Promise.race([attempt, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * checks: { name: () => result | Promise<result> }. A check passes by returning (or resolving
 * to) anything but an object with ok: false; throwing or taking longer than timeoutMs fails it.
 * startup: () => ({ ready, lastCheckedAt, lastError }) from the boot sequence.
 */
export function createReadiness({ startup, checks, now = Date.now, cacheMs = DEFAULT_CACHE_MS, timeoutMs = DEFAULT_TIMEOUT_MS }) {
  let cached = null;
  let running = null;

  async function evaluate() {
    const names = Object.keys(checks);
    const results = await Promise.all(names.map((name) => runCheck(checks[name], timeoutMs)));
    const state = startup();
    const live = Object.fromEntries(names.map((name, index) => [name, results[index]]));
    return {
      ok: Boolean(state.ready) && results.every((result) => result.ok),
      checkedAt: new Date(now()).toISOString(),
      startup: { ready: Boolean(state.ready), at: state.lastCheckedAt ?? null, error: state.lastError ?? null },
      checks: live,
    };
  }

  return function readiness() {
    if (cached && now() - cached.at < cacheMs) return Promise.resolve(cached.value);
    if (!running) {
      running = evaluate()
        .then((value) => {
          cached = { at: now(), value };
          return value;
        })
        .finally(() => {
          running = null;
        });
    }
    return running;
  };
}

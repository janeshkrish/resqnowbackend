// When two transactions wait for each other, MySQL ends one of them ("deadlock"). Nothing of it was saved,
// so running it again is safe. Without that, people who acted at the same moment saw an error (T-25, T-26).

// 1213: deadlock. 9007: TiDB's own code for two transactions that wrote the same row.
export const isDeadlock = (error) => error?.code === "ER_LOCK_DEADLOCK" || [1213, 9007].includes(Number(error?.errno));

// Longer after each try, and never the same for two people, so they do not meet again.
const pause = (attempt) => new Promise((resolve) => setTimeout(resolve, 20 * 2 ** (attempt - 1) * (0.5 + Math.random())));

/**
 * Runs `work` again while the database reports a deadlock. `work` must open and roll back its own
 * transaction, and must not have answered or notified anyone before that transaction is saved.
 */
export async function retryOnDeadlock(work, { tries = 6, wait = pause } = {}) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await work(attempt);
    } catch (error) {
      if (!isDeadlock(error) || attempt >= tries) throw error;
      await wait(attempt);
    }
  }
}

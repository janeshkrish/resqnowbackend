/** Every place is taken and so is every place in the queue, or the wait took too long. */
export class TooManyAtOnce extends Error {}

/**
 * Lets only `atOnce` jobs run together. `waiting` more may wait for a turn, each at most `waitMs`;
 * any other job is refused with TooManyAtOnce.
 */
export function createTurns({ atOnce, waiting, waitMs }) {
  let running = 0;
  const queue = [];

  const waitForTurn = () => new Promise((resolve, reject) => {
    const start = () => { clearTimeout(timer); resolve(); };
    const timer = setTimeout(() => {
      queue.splice(queue.indexOf(start), 1);
      reject(new TooManyAtOnce("Waited too long for a turn."));
    }, waitMs);
    queue.push(start);
  });

  return async function takeTurn(job) {
    if (running < atOnce) running += 1;
    else if (queue.length < waiting) await waitForTurn(); // The job before hands its place over.
    else throw new TooManyAtOnce("The queue is full.");
    try {
      return await job();
    } finally {
      const next = queue.shift();
      if (next) next();
      else running -= 1;
    }
  };
}

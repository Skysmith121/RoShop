// Runs jobs one at a time per key (here: per server), in the order they arrived. Ticket creation goes through it, so
// when many customers submit at once each order is handled in turn and the "one open order per customer" check
// cannot be raced. A failing job never blocks the ones behind it.
export function createKeyedQueue() {
  const tails = new Map(); // key -> promise of the last job
  const depth = new Map();
  return {
    /** Jobs ahead of a new job for this key (0 = it would start immediately). */
    waiting: (key) => depth.get(key) ?? 0,
    run(key, job) {
      depth.set(key, (depth.get(key) ?? 0) + 1);
      const previous = tails.get(key) ?? Promise.resolve();
      const result = previous.catch(() => {}).then(job);
      const tail = result.catch(() => {}).finally(() => {
        const left = (depth.get(key) ?? 1) - 1;
        if (left <= 0) { depth.delete(key); if (tails.get(key) === tail) tails.delete(key); } else depth.set(key, left);
      });
      tails.set(key, tail);
      return result;
    },
  };
}

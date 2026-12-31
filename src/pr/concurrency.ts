/**
 * How many GitHub requests one publication keeps in flight. Each request is its own `gh api` process
 * and HTTPS handshake (about 0.3–1.4 s on the operator's machine), so a serial walk over the 785
 * objects of a large branch did not fit the 900 s ceiling (31/12). Eight keeps the load on GitHub's
 * secondary rate limit modest while dividing the wall time by roughly the same factor.
 */
export const PUBLICATION_CONCURRENCY = 8;

/** Run at most `max` tasks at once; the rest wait in arrival order. */
export function concurrencyLimit(max: number) {
  if (!Number.isInteger(max) || max < 1) throw new RangeError("concurrency must be a positive integer");
  let active = 0;
  const waiting: (() => void)[] = [];
  return async function run<T>(task: () => Promise<T> | T): Promise<T> {
    if (active >= max) await new Promise<void>((resolve) => waiting.push(resolve));
    else active++;
    try {
      return await task();
    } finally {
      const next = waiting.shift();
      // The slot passes straight to the next waiter, so `active` never drops below the work in flight.
      if (next) next();
      else active--;
    }
  };
}

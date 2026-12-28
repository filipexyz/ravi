/**
 * Removes every leading and trailing `char` in linear time.
 *
 * Replaces patterns like `/^-+|-+$/` and `/\/+$/`. Those patterns backtrack quadratically on long runs of `char` that are not
 * at the edge of the input (CodeQL js/polynomial-redos).
 */
export function trimRuns(value: string, char: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && value[start] === char) start += 1;
  while (end > start && value[end - 1] === char) end -= 1;
  return value.slice(start, end);
}

/** Removes every trailing `char` in linear time. */
export function trimTrailingRuns(value: string, char: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === char) end -= 1;
  return value.slice(0, end);
}

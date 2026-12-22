/**
 * Bound on the work of the expressions that find a `ravi` call in a shell line.
 *
 * Those expressions (src/bash/hook.ts) are kept exactly as they are: they decide
 * which `ravi` command and which session the hook checks, and every rewrite of
 * them read some line differently. They backtrack, though: on crafted lines their
 * time is exponential in the number of words with several `=` (about 1 s on 127
 * characters) and quadratic in runs of blanks, of assignment words and of `;`/`&&`
 * inside one word. So the hook refuses a line before running them when this
 * estimate of their work is too large, and never reads such a line differently.
 *
 * - A line without the literal `ravi` cannot match them; it is never refused here
 *   and the expressions are not run on it (they would return no match).
 * - The estimate (raviMatchCost) follows how the expressions are searched and is
 *   linear in the line length. Measured on this machine, the slowest shapes cost
 *   about 50 ns of matching per unit of estimate, so a line at the budget takes
 *   about 50 ms for the three expressions together; exponential shapes are
 *   overestimated by orders of magnitude, so they are refused early.
 * - The limits sit above every line agents actually ran: over 16,514 distinct
 *   Bash lines containing `ravi` (local sessions of 2026-12-04 to 2026-12-08), the
 *   largest estimate was 348,290 (a 2,383-character line the expressions read in
 *   0.2 ms) and the longest line 21,513 characters; none is refused.
 */

/** Estimate above which a line is refused. Keep in sync with the timing test. */
export const RAVI_MATCH_COST_BUDGET = 1_000_000;

/** Longest line the expressions are run on, in UTF-16 code units. */
export const RAVI_MATCH_MAX_LENGTH = 65_536;

const UNICODE_BLANK = /\s/;

/** Exactly the code units JavaScript's `\s` matches (no `u` flag, as in the hook). */
function isBlank(line: string, index: number): boolean {
  const code = line.charCodeAt(index);
  if (code < 128) return code === 32 || (code >= 9 && code <= 13);
  return UNICODE_BLANK.test(line[index]);
}

/** Each character of an `x=y` word costs several backtracking steps; blanks and other words, about one. */
const ASSIGNMENT_WEIGHT = 4;

/**
 * Estimate of the steps the hook's `ravi` expressions take on `line`: for every
 * start of a search, the characters read from it (blanks, the `x=y` words after
 * them, one more word and, when that word ends in `ravi`, the command, subcommand
 * and `-option value` pairs read after it), times the ways the `x=y` words can be
 * split at their `=`. Linear in the line length; saturates instead of overflowing.
 */
export function raviMatchCost(line: string): number {
  const length = line.length;
  // equalsBefore[i] = number of `=` in line[0..i)
  const equalsBefore = new Int32Array(length + 1);
  for (let index = 0; index < length; index++) {
    equalsBefore[index + 1] = equalsBefore[index] + (line.charCodeAt(index) === 61 ? 1 : 0);
  }
  // `\S+=\S+` read from `from` to `end`, the end of its word: one way per `=`
  // with a character on each side.
  const splits = (from: number, end: number): number =>
    end - 1 > from + 1 ? equalsBefore[end - 1] - equalsBefore[from + 1] : 0;

  const wordStart: number[] = [];
  const wordEnd: number[] = [];
  for (let index = 0; index < length; ) {
    while (index < length && isBlank(line, index)) index++;
    if (index >= length) break;
    wordStart.push(index);
    while (index < length && !isBlank(line, index)) index++;
    wordEnd.push(index);
  }
  const words = wordStart.length;
  const endsWithRavi = (start: number, end: number): boolean => end - start >= 4 && line.startsWith("ravi", end - 4);
  const blanksAfter = (word: number): number => (word + 1 < words ? wordStart[word + 1] : length) - wordEnd[word];

  // After `ravi`: command, subcommand, then `-option value` pairs and one more word.
  const optionsEnd = new Float64Array(words + 2);
  optionsEnd[words] = length;
  optionsEnd[words + 1] = length;
  for (let word = words - 1; word >= 0; word--) {
    optionsEnd[word] =
      line.charCodeAt(wordStart[word]) === 45 && word + 1 < words
        ? optionsEnd[Math.min(word + 2, words)]
        : wordEnd[word];
  }
  const afterRavi = (word: number): number => (word + 3 <= words ? optionsEnd[word + 3] : length) - wordEnd[word];

  // From the start of word k: weighted characters read, and log2 of the ways.
  const read = new Float64Array(words + 1);
  const log2Ways = new Float64Array(words + 1);
  for (let word = words - 1; word >= 0; word--) {
    const ways = splits(wordStart[word], wordEnd[word]);
    if (ways > 0) {
      read[word] = ASSIGNMENT_WEIGHT * (wordEnd[word] - wordStart[word] + blanksAfter(word)) + read[word + 1];
      log2Ways[word] = Math.log2(ways) + log2Ways[word + 1];
    } else {
      read[word] =
        wordEnd[word] - wordStart[word] + (endsWithRavi(wordStart[word], wordEnd[word]) ? afterRavi(word) : 0);
      log2Ways[word] = 0;
    }
  }

  let cost = length;
  const attempt = (chars: number, log2: number): void => {
    cost += (chars + 1) * 2 ** Math.min(log2, 64);
  };

  // Searches starting at the line start and at every blank.
  let nextWord = 0;
  for (let position = 0; position < length; position++) {
    if (position !== 0 && !isBlank(line, position)) continue;
    while (nextWord < words && wordStart[nextWord] < position) nextWord++;
    attempt((nextWord < words ? wordStart[nextWord] : length) - position + read[nextWord], log2Ways[nextWord]);
  }

  // Searches starting at `;`, `&&` and `||` inside a word: they read the rest of
  // the word, and the next words when that rest is itself `x=y`.
  for (let word = 0; word < words; word++) {
    const start = wordStart[word];
    const end = wordEnd[word];
    for (let position = start; position < end; position++) {
      const code = line.charCodeAt(position);
      let anchor = 0;
      if (code === 59) anchor = 1;
      else if ((code === 38 || code === 124) && position + 1 < end && line.charCodeAt(position + 1) === code)
        anchor = 2;
      if (anchor === 0) continue;
      const rest = position + anchor;
      if (rest >= end) {
        attempt(anchor + blanksAfter(word) + read[word + 1], log2Ways[word + 1]);
        continue;
      }
      const ways = splits(rest, end);
      if (ways > 0) {
        attempt(
          ASSIGNMENT_WEIGHT * (end - position + blanksAfter(word)) + read[word + 1],
          Math.log2(ways) + log2Ways[word + 1],
        );
      } else {
        attempt(end - position + (endsWithRavi(rest, end) ? afterRavi(word) : 0), 0);
      }
    }
  }

  return cost;
}

/**
 * Why the hook's `ravi` expressions must not run on `line`, or null when they may.
 * Null for every line without `ravi`: the expressions cannot match it.
 */
export function raviMatchRefusal(line: string): string | null {
  if (!line.includes("ravi")) return null;
  if (line.length > RAVI_MATCH_MAX_LENGTH) {
    return `the line is ${line.length} characters long; the ravi call is only read in lines up to ${RAVI_MATCH_MAX_LENGTH}`;
  }
  const cost = raviMatchCost(line);
  if (cost > RAVI_MATCH_COST_BUDGET) {
    return "the line has too many blanks, `x=y` words or `;`/`&&` around its ravi call to read it in bounded time; split the command, or write long file content with the Write tool instead of a here-document";
  }
  return null;
}

/** Thrown when an expression would run on a line raviMatchRefusal rejects. */
export class RaviMatchRefusedError extends Error {
  constructor(reason: string) {
    super(`ravi call not read: ${reason}`);
    this.name = "RaviMatchRefusedError";
  }
}

/**
 * Whether the hook may run its `ravi` expressions on `line`: false without `ravi`
 * (they cannot match it, and are not run), true when the line is within the
 * bound, and a throw (which the hook turns into a refusal) when it is refused.
 * The hook calls it right before each expression, which stays as it was.
 */
export function mayReadRaviCall(line: string): boolean {
  if (!line.includes("ravi")) return false;
  const refusal = raviMatchRefusal(line);
  if (refusal) throw new RaviMatchRefusedError(refusal);
  return true;
}

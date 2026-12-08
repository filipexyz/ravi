/**
 * Where a `ravi` invocation starts inside a shell line, and the words after it.
 *
 * A `ravi` word counts when it starts the line, follows whitespace, `&&`,
 * `||` or `;`, or ends a path (`/usr/bin/ravi`, `x;/opt/bin/ravi`) whose
 * leading `/` follows one of those. These are the invocations the earlier
 * regular expression found (`(?:^|\s|&&|\|\||;)\s*(?:\S+=\S+\s+)*(?:\/\S+\/)?ravi`
 * before the words), and a differential test pins that both read the same
 * words from the same lines.
 *
 * The scan is linear on any input: the hook reads lines an agent writes, the
 * earlier expression backtracked exponentially on crafted lines, and any
 * regular expression that searches for the start position again from every
 * `;` or `&&` inside a long path is quadratic. Here each whitespace-separated
 * word is read once, and only a word that ends in `ravi` is checked; the
 * words after it are read with a sticky expression from that point.
 */

const WORD = /\S+/g;

/** True when a `ravi` or a path may start at `at`: the word start, or right after `;`, `&&` or `||`. */
function startsInvocation(line: string, wordStart: number, at: number): boolean {
  if (at === wordStart) return true;
  if (line[at - 1] === ";") return true;
  if (at - 2 < wordStart) return false;
  const two = line.slice(at - 2, at);
  return two === "&&" || two === "||";
}

/**
 * Whether the `ravi` that ends the word `[start, end)` is an invocation. The
 * path form needs a `/` that may start an invocation and at least one
 * character between it and the `/` before `ravi` (so `//ravi` is not one).
 */
function endsWithInvocation(line: string, start: number, end: number): boolean {
  const ravi = end - 4;
  if (ravi < start || line.slice(ravi, end) !== "ravi") return false;
  if (startsInvocation(line, start, ravi)) return true;
  if (line[ravi - 1] !== "/") return false;
  for (let at = start; at <= ravi - 3; at++) {
    if (line[at] === "/" && startsInvocation(line, start, at)) return true;
  }
  return false;
}

/**
 * The first invocation whose following words match `after` (a sticky
 * expression that starts with whitespace), in line order.
 */
function matchAfterInvocation(line: string, after: RegExp): RegExpExecArray | null {
  WORD.lastIndex = 0;
  for (let word = WORD.exec(line); word; word = WORD.exec(line)) {
    const end = word.index + word[0].length;
    if (!endsWithInvocation(line, word.index, end)) continue;
    after.lastIndex = end;
    const match = after.exec(line);
    if (match) return match;
  }
  return null;
}

const TOOL_NAME_AFTER = /\s+([\w-]+)\s+([\w-]+)/y;
const TARGET_AFTER = /\s+[\w-]+\s+[\w-]+\s+(?:(?:-\w+\s+\S+\s+)*)["']?([^"'\s]+)/y;
const SESSIONS_ANSWER_AFTER = /\s+sessions\s+answer\b(.*)$/sy;

/**
 * Extract ravi CLI tool name from a bash command.
 * e.g. "ravi sessions send ..." → "sessions_send"
 *      "ravi daemon restart ..." → "daemon_restart"
 *      "ravi agents list" → "agents_list"
 *
 * Returns null if not a ravi command or can't parse.
 */
export function extractRaviToolName(command: string): string | null {
  const match = matchAfterInvocation(command, TOOL_NAME_AFTER);
  return match ? `${match[1]}_${match[2]}` : null;
}

/**
 * Extract the first positional argument from a ravi CLI command.
 * e.g. "ravi sessions send main 'msg'" → "main"
 *      "ravi sessions list" → null
 *      "ravi sessions read my-session" → "my-session"
 */
export function extractRaviTarget(command: string): string | null {
  return matchAfterInvocation(command, TARGET_AFTER)?.[1] ?? null;
}

/** Everything after `ravi sessions answer`, or null when the line has no such call. */
export function sessionsAnswerArguments(command: string): string | null {
  return matchAfterInvocation(command, SESSIONS_ANSWER_AFTER)?.[1] ?? null;
}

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
 * `;` or `&&` inside a long path is quadratic (and the engine may give up and
 * report no match). Here each whitespace-separated word is read once, only a
 * word that ends in `ravi` is checked, and the words after it are read by hand
 * from that point: no regular expression with backtracking is involved.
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

// Character classes of the words read after `ravi`, as JavaScript regular
// expressions define them without the `u` flag (`\s`, `\w`).
const isSpace = (ch: string | undefined): boolean => ch !== undefined && /\s/.test(ch);
const isWordChar = (ch: string | undefined): boolean => ch !== undefined && /\w/.test(ch);
const isNameChar = (ch: string | undefined): boolean => isWordChar(ch) || ch === "-";
const isTargetChar = (ch: string | undefined): boolean => ch !== undefined && ch !== '"' && ch !== "'" && !isSpace(ch);

/** End of the run of characters accepted by `accept` from `at` (at itself when none). */
function runEnd(line: string, at: number, accept: (ch: string | undefined) => boolean): number {
  let end = at;
  while (end < line.length && accept(line[end])) end++;
  return end;
}

/** `\s+([\w-]+)`: the name after whitespace, or null. */
function readName(line: string, at: number): { name: string; end: number } | null {
  const nameStart = runEnd(line, at, isSpace);
  if (nameStart === at) return null;
  const end = runEnd(line, nameStart, isNameChar);
  return end === nameStart ? null : { name: line.slice(nameStart, end), end };
}

/** `["']?([^"'\s]+)` at `at`: the positional argument, or null. */
function readTarget(line: string, at: number): string | null {
  const start = line[at] === '"' || line[at] === "'" ? at + 1 : at;
  const end = runEnd(line, start, isTargetChar);
  return end === start ? null : line.slice(start, end);
}

/** The group and command names after the `ravi` that ends at `at`. */
function readToolName(line: string, at: number): { group: string; command: string; end: number } | null {
  const group = readName(line, at);
  const command = group && readName(line, group.end);
  return group && command ? { group: group.name, command: command.name, end: command.end } : null;
}

/**
 * The first positional argument after `ravi <group> <command>`, skipping
 * `-flag value` pairs: the reading of
 * `\s+[\w-]+\s+[\w-]+\s+(?:-\w+\s+\S+\s+)*["']?([^"'\s]+)`, where the
 * last pair is taken as the argument when nothing follows it.
 */
function readTargetAfter(line: string, at: number): string | null {
  const tool = readToolName(line, at);
  if (!tool) return null;
  let position = runEnd(line, tool.end, isSpace);
  if (position === tool.end) return null;
  const pairStarts: number[] = [];
  for (;;) {
    if (line[position] !== "-") break;
    const flagEnd = runEnd(line, position + 1, isWordChar);
    if (flagEnd === position + 1) break;
    const valueStart = runEnd(line, flagEnd, isSpace);
    if (valueStart === flagEnd) break;
    const valueEnd = runEnd(line, valueStart, (ch) => ch !== undefined && !isSpace(ch));
    if (valueEnd === valueStart) break;
    const next = runEnd(line, valueEnd, isSpace);
    if (next === valueEnd) break;
    pairStarts.push(position);
    position = next;
  }
  for (let index = pairStarts.length; index >= 0; index--) {
    const target = readTarget(line, index === pairStarts.length ? position : pairStarts[index]);
    if (target !== null) return target;
  }
  return null;
}

/** Everything after `ravi sessions answer` (`\s+sessions\s+answer\b(.*)$`), or null. */
function readSessionsAnswer(line: string, at: number): string | null {
  const group = runEnd(line, at, isSpace);
  if (group === at || !line.startsWith("sessions", group)) return null;
  const command = runEnd(line, group + 8, isSpace);
  if (command === group + 8 || !line.startsWith("answer", command)) return null;
  const rest = command + 6;
  return isWordChar(line[rest]) ? null : line.slice(rest);
}

/** The first invocation, in line order, for which `read` finds its words. */
function readAfterInvocation<T>(line: string, read: (line: string, at: number) => T | null): T | null {
  WORD.lastIndex = 0;
  for (let word = WORD.exec(line); word; word = WORD.exec(line)) {
    const end = word.index + word[0].length;
    if (!endsWithInvocation(line, word.index, end)) continue;
    const found = read(line, end);
    if (found !== null) return found;
  }
  return null;
}

/**
 * Extract ravi CLI tool name from a bash command.
 * e.g. "ravi sessions send ..." → "sessions_send"
 *      "ravi daemon restart ..." → "daemon_restart"
 *      "ravi agents list" → "agents_list"
 *
 * Returns null if not a ravi command or can't parse.
 */
export function extractRaviToolName(command: string): string | null {
  const tool = readAfterInvocation(command, readToolName);
  return tool ? `${tool.group}_${tool.command}` : null;
}

/**
 * Extract the first positional argument from a ravi CLI command.
 * e.g. "ravi sessions send main 'msg'" → "main"
 *      "ravi sessions list" → null
 *      "ravi sessions read my-session" → "my-session"
 */
export function extractRaviTarget(command: string): string | null {
  return readAfterInvocation(command, readTargetAfter);
}

/** Everything after `ravi sessions answer`, or null when the line has no such call. */
export function sessionsAnswerArguments(command: string): string | null {
  return readAfterInvocation(command, readSessionsAnswer);
}

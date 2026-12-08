/**
 * Where a `ravi` invocation starts inside a shell line: at the start, after
 * whitespace, `&&`, `||` or `;`, optionally through a path (`/usr/bin/ravi`).
 *
 * Kept linear on any input: the hook reads lines an agent writes, and the
 * earlier form (`\s*(?:\S+=\S+\s+)*(?:\/\S+\/)?` before `ravi`) backtracked
 * exponentially on crafted lines. Both forms find the same `ravi` invocation
 * and capture the same words (a differential test pins that).
 */
const RAVI_INVOCATION = String.raw`(?:^|\s|&&|\|\||;)(?:\/(?!\/ravi)(?:[^\s\/]*\/)+)?ravi`;

const TOOL_NAME_PATTERN = new RegExp(`${RAVI_INVOCATION}\\s+([\\w-]+)\\s+([\\w-]+)`);
const TARGET_PATTERN = new RegExp(
  `${RAVI_INVOCATION}\\s+[\\w-]+\\s+[\\w-]+\\s+(?:(?:-\\w+\\s+\\S+\\s+)*)["']?([^"'\\s]+)`,
);
const SESSIONS_ANSWER_PATTERN = new RegExp(`${RAVI_INVOCATION}\\s+sessions\\s+answer\\b(.*)$`, "s");

/**
 * Extract ravi CLI tool name from a bash command.
 * e.g. "ravi sessions send ..." → "sessions_send"
 *      "ravi daemon restart ..." → "daemon_restart"
 *      "ravi agents list" → "agents_list"
 *
 * Returns null if not a ravi command or can't parse.
 */
export function extractRaviToolName(command: string): string | null {
  const match = command.match(TOOL_NAME_PATTERN);
  return match ? `${match[1]}_${match[2]}` : null;
}

/**
 * Extract the first positional argument from a ravi CLI command.
 * e.g. "ravi sessions send main 'msg'" → "main"
 *      "ravi sessions list" → null
 *      "ravi sessions read my-session" → "my-session"
 */
export function extractRaviTarget(command: string): string | null {
  return command.match(TARGET_PATTERN)?.[1] ?? null;
}

/** Everything after `ravi sessions answer`, or null when the line has no such call. */
export function sessionsAnswerArguments(command: string): string | null {
  return command.match(SESSIONS_ANSWER_PATTERN)?.[1] ?? null;
}

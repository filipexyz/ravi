/**
 * Event text on one line, for prompts.
 *
 * Event data (a comment, a PR title, an email subject) must never start a line
 * of its own in a prompt, where it could pass for a header such as
 * `[System] ...`. Every line break becomes ` ⏎ `, other control characters are
 * dropped and the value is cut at `max` characters.
 */

/**
 * Every line break a reader could take for a new line (`\n`, `\r`, vertical tab,
 * form feed, NEL, U+2028, U+2029), with the blanks around it.
 */
const LINE_BREAKS = /\s*[\n\r\v\f\u0085\u2028\u2029]+\s*/g;
/** Other control characters: they carry nothing a reader needs and can redraw a terminal. */
const OTHER_CONTROLS = /[\u0000-\u0008\u000e-\u001f\u007f]/g;

export const ONE_LINE_VALUE_MAX = 500;

export function oneLineValue(value: unknown, max: number = ONE_LINE_VALUE_MAX): string {
  const text = typeof value === "string" ? value : (JSON.stringify(value) ?? String(value));
  const oneLine = text.replace(LINE_BREAKS, " ⏎ ").replace(OTHER_CONTROLS, "");
  return oneLine.length > max ? `${oneLine.slice(0, max)}…` : oneLine;
}

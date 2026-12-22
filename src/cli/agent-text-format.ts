/**
 * Shared pieces of the agent-turn text renderers (`agent-text.ts`, `agent-text-reads.ts`). A renderer only picks and
 * words fields of the JSON the caller already received; these helpers keep every value on one bounded line and free
 * of control characters, so a value never breaks the "fact on the first line" shape.
 */

import { redactSecretsInText } from "./redaction.js";

export type Rec = Record<string, unknown>;
/**
 * Lines to print, null to print the JSON as before, or `incomplete`: the answer lacks what the fact needs, so the
 * text says so and what to check, and the JSON follows it unchanged (no claim from a partial answer, no fact lost).
 */
export type RenderResult = string[] | null | { incomplete: string[] };
export type Renderer = (payload: Rec, input: Rec) => RenderResult;

export function isRec(value: unknown): value is Rec {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/**
 * One line, no control characters, bounded. Line breaks and tabs (also NEL, U+2028 and U+2029) become a space; the
 * other C0 and C1 controls are dropped, so no consumer that splits on NEL sees a new line (security review of
 * #1383, N1).
 */
export function one(value: unknown, max = 240): string {
  const raw = typeof value === "string" ? value : value === null || value === undefined ? "" : String(value);
  return cut(flatten(raw), max);
}

/** The first character after a CSI that starts at `from` (params, intermediates, final), or -1 when it does not end. */
function csiEnd(raw: string, from: number): number {
  let i = from;
  while (i < raw.length && inRange(raw.charCodeAt(i), 0x30, 0x3f)) i++;
  while (i < raw.length && inRange(raw.charCodeAt(i), 0x20, 0x2f)) i++;
  return i < raw.length && inRange(raw.charCodeAt(i), 0x40, 0x7e) ? i + 1 : -1;
}

/**
 * The first character after a two-character escape or an nF escape (`ESC ( B`) that starts at `from`, or -1. The single
 * finals are those `stripVTControlCharacters` drops (digits, `A-P`, `R-T`, `Z`, `c`, `f-n`, `q-u`, `y`,
 * `=`, `>`, `<`, `~`), so a lone ESC before ordinary text never eats a letter of it.
 */
function escapeEnd(raw: string, from: number): number {
  let i = from;
  while (i < raw.length && inRange(raw.charCodeAt(i), 0x20, 0x2f)) i++;
  if (i >= raw.length) return -1;
  const final = raw.charCodeAt(i);
  if (i > from) return inRange(final, 0x30, 0x7e) ? i + 1 : -1;
  return /[\dA-PR-TZcf-nq-uy=><~]/.test(raw[i] as string) ? i + 1 : -1;
}

function inRange(code: number, low: number, high: number): boolean {
  return code >= low && code <= high;
}

/**
 * Terminal controls out of a value, never the text between them, in one pass over the value (security review of
 * #1383, B1: the previous 8-bit OSC regex backtracked over every U+009D, so 40 thousand of them in a contact's
 * message took seconds per message). A complete CSI (`ESC [` or `U+009B`, params, intermediates, final) or OSC
 * (`ESC ]` or `U+009D`, body, then BEL, `U+009C` or `ESC \`) goes whole, so the `31m` of `U+009B 31m` never stays as
 * text (review of #1383, B12). An incomplete one loses only its introducer. A lone C1 control goes alone (`a\u009fc`
 * keeps the `c`); U+0085 (NEL) is the callers' line break and stays. Every character is read a bounded number of
 * times: a scan that stops at a CSI or escape introducer never passes another introducer, and an OSC with no
 * terminator records where its body ends, so no later OSC inside that body scans it again.
 */
export function stripControlSequences(raw: string): string {
  const kept: string[] = [];
  let plainFrom = 0;
  // Every OSC that starts before this index ends without a terminator (same stop as the last failed scan).
  let oscFailsBefore = -1;
  const oscEnd = (from: number): number => {
    if (from < oscFailsBefore) return -1;
    let i = from;
    while (i < raw.length) {
      const code = raw.charCodeAt(i);
      if (code === 0x07 || code === 0x9c) return i + 1;
      if (code === 0x1b) {
        if (raw.charCodeAt(i + 1) === 0x5c) return i + 2;
        break;
      }
      i++;
    }
    oscFailsBefore = i;
    return -1;
  };
  let i = 0;
  while (i < raw.length) {
    const code = raw.charCodeAt(i);
    let end = -1;
    if (code === 0x1b) {
      const next = raw.charCodeAt(i + 1);
      end = next === 0x5b ? csiEnd(raw, i + 2) : next === 0x5d ? oscEnd(i + 2) : escapeEnd(raw, i + 1);
      if (end < 0) end = i + 1;
    } else if (code === 0x9b) {
      end = csiEnd(raw, i + 1);
      if (end < 0) end = i + 1;
    } else if (code === 0x9d) {
      end = oscEnd(i + 1);
      if (end < 0) end = i + 1;
    } else if (inRange(code, 0x80, 0x9f) && code !== 0x85) {
      end = i + 1;
    }
    if (end < 0) {
      i++;
      continue;
    }
    if (i > plainFrom) kept.push(raw.slice(plainFrom, i));
    i = end;
    plainFrom = end;
  }
  if (plainFrom === 0) return raw;
  if (plainFrom < raw.length) kept.push(raw.slice(plainFrom));
  return kept.join("");
}

function flatten(raw: string): string {
  return stripControlSequences(raw.replace(/[\u0085]/g, " "))
    .replace(/[\t\n\u000b\u000c\r\u2028\u2029]/g, " ")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function cut(flat: string, max: number): string {
  // Cut on a code point, never inside a surrogate pair (review of #1383, N4).
  const points = Array.from(flat);
  return points.length > max ? `${points.slice(0, max - 1).join("")}…` : flat;
}

/**
 * A value someone else wrote (a display name, a thread title, a cron name, a trace preview), on one line between
 * JSON quotes: a `"` inside it is escaped, so it can never close the quotes and write a field of the frame on the
 * same line (security review of #1383, N1).
 */
export function q(value: unknown, max = 240): string {
  return JSON.stringify(free(value, max));
}

/**
 * A value that is usually a token (a session name, a request id, an enum the producer validates, a model): printed bare
 * when, after redaction, it holds only letters, digits and `_ . : / # @ + -`; anything else (a space, a bracket, an
 * `=`, a quote, a redaction marker) goes between JSON quotes like `q()`, so a field value can never write a second
 * field of the frame on the same line (Codex review of e0ddb10, B4).
 */
export function tok(value: unknown, max = 80): string {
  const flat = free(value, max);
  return /^[\p{L}\p{N}_.:/#@+-]+$/u.test(flat) ? flat : JSON.stringify(flat);
}

/**
 * Free text on one line (an error, a reason, a preview): flattened first, then context keys, context ids, bearer
 * tokens and API tokens are redacted, so a control character inside a token cannot split it past the redactor
 * (security review of #1383, N2).
 */
export function free(value: unknown, max = 240): string {
  const raw = typeof value === "string" ? value : value === null || value === undefined ? "" : String(value);
  // Redacted while its lines are still lines, then flattened: an `Authorization` field ends at its line break, so an
  // empty header never takes the next line as its value (Codex review of d02e65e, B13).
  return cut(flatten(redactSecretsInText(normalizeLines(raw))), max);
}

/**
 * Terminal control sequences and C0 controls dropped, every line break (CR, VT, FF, NEL, U+2028, U+2029) turned into
 * a newline: what the redactor reads, for quoted content and one-line previews alike.
 */
function normalizeLines(value: string): string {
  return stripControlSequences(value.replace(/\u0085/g, "\n"))
    .replace(/\r\n?|[\u000b\u000c\u2028\u2029]/g, "\n")
    .replace(/[\u0000-\u0008\u000e-\u001f\u007f]/g, "");
}
/** A present string field, already flattened to one bounded line (ids, names, urls, shas). */
export function str(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? one(value, 400) : null;
}

export function sessionLabel(ref: unknown): string | null {
  if (!isRec(ref)) return null;
  return str(ref.sessionName) ?? str(ref.sessionKey);
}

/** The mark that opens every line of quoted content. A frame line (a header, a label, the footer) never starts with it. */
export const QUOTE_MARK = "│ ";

/**
 * Content written by someone else (a message, a log line, a skill, an app's stdout and stderr, a cron message):
 * kept multi-line as written, but every line opens with `QUOTE_MARK`, so no line of it can pass for a line of the
 * frame (review of #1383, B1: a contact's message carrying `--- assistant · …` read as a real assistant message).
 * Terminal control sequences and the other C0 controls are dropped; every line break (CR, VT, FF, NEL, U+2028,
 * U+2029) becomes a newline first, so it is marked too. Empty content prints the `empty` placeholder, also marked.
 * Context keys, context ids, bearer tokens and API tokens inside it are redacted (review of #1383, N1), each one
 * replaced by a visible `[REDACTED…]` marker; `--json` keeps the bytes.
 */
export function quoted(value: string, empty = "(vazio)"): string {
  // Controls go before the redactor runs, so `rctx_AB\x1b[0mCD` is one token when it is redacted (review N2).
  const text = trimTrailingNewlines(redactSecretsInText(normalizeLines(value)));
  return (text.length > 0 ? text : empty)
    .split("\n")
    .map((line) => `${QUOTE_MARK}${line}`)
    .join("\n");
}

/** Trailing line breaks off, by a loop: `/\n+$/` rescans every run of line breaks from each of its characters (B1). */
function trimTrailingNewlines(text: string): string {
  let end = text.length;
  while (end > 0 && text.charCodeAt(end - 1) === 0x0a) end--;
  return end === text.length ? text : text.slice(0, end);
}

/** `HH:MM:SSZ` of an epoch in milliseconds, or null when it is not a usable instant. */
export function utcTime(ms: unknown): string | null {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) return null;
  return `${new Date(ms).toISOString().slice(11, 19)}Z`;
}

/** `YYYY-MM-DD HH:MMZ` of an epoch in milliseconds, or null. */
export function utcDateTime(ms: unknown): string | null {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) return null;
  const iso = new Date(ms).toISOString();
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)}Z`;
}

export function count(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null;
}

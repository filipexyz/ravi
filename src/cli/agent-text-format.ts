/**
 * Shared pieces of the agent-turn text renderers (`agent-text.ts`, `agent-text-reads.ts`). A renderer only picks and
 * words fields of the JSON the caller already received; these helpers keep every value on one bounded line and free
 * of control characters, so a value never breaks the "fact on the first line" shape.
 */

import { stripVTControlCharacters } from "node:util";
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

/** A complete 8-bit CSI (`U+009B` params intermediates final) or 8-bit OSC (`U+009D` … BEL/ST): dropped whole. */
const C1_SEQUENCE =
  /\u009b[\u0030-\u003f]*[\u0020-\u002f]*[\u0040-\u007e]|\u009d[^\u0007\u009c\u001b]*(?:\u0007|\u009c|\u001b\\)/g;

/**
 * Terminal controls out of a value, never the text between them. A well-formed 8-bit sequence (`U+009B 31m`) goes
 * whole, so the `31m` never stays as text (review of #1383, B12: "versão 2.4.1" printed as "versão 31m2.4.10m");
 * a lone C1 control goes alone before the VT stripper, which reads U+009F as an introducer and would eat the next
 * character (`a\u009fc` keeps the `c`).
 */
export function stripControlSequences(raw: string): string {
  return stripVTControlCharacters(raw.replace(C1_SEQUENCE, "").replace(/[\u0080-\u0084\u0086-\u009f]/g, ""));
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
 * Free text on one line (an error, a reason, a preview): flattened first, then context keys, context ids, bearer
 * tokens and API tokens are redacted, so a control character inside a token cannot split it past the redactor
 * (security review of #1383, N2).
 */
export function free(value: unknown, max = 240): string {
  const raw = typeof value === "string" ? value : value === null || value === undefined ? "" : String(value);
  return cut(redactSecretsInText(flatten(raw)), max);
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
  const text = redactSecretsInText(
    stripControlSequences(value.replace(/\u0085/g, "\n"))
      .replace(/\r\n?|[\u000b\u000c\u2028\u2029]/g, "\n")
      .replace(/[\u0000-\u0008\u000e-\u001f\u007f]/g, ""),
  ).replace(/\n+$/, "");
  return (text.length > 0 ? text : empty)
    .split("\n")
    .map((line) => `${QUOTE_MARK}${line}`)
    .join("\n");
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

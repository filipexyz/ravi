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

/** One line, no control characters, bounded. */
export function one(value: unknown, max = 240): string {
  const raw = typeof value === "string" ? value : value === null || value === undefined ? "" : String(value);
  const flat = stripVTControlCharacters(raw)
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  // Cut on a code point, never inside a surrogate pair (review of #1383, N4).
  const points = Array.from(flat);
  return points.length > max ? `${points.slice(0, max - 1).join("")}…` : flat;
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
 * Context keys, bearer tokens and API tokens inside it are redacted (review of #1383, N1); `--json` keeps the bytes.
 */
export function quoted(value: string, empty = "(vazio)"): string {
  const text = stripVTControlCharacters(redactSecretsInText(value))
    .replace(/\r\n?|[\u000b\u000c\u0085\u2028\u2029]/g, "\n")
    .replace(/[\u0000-\u0008\u000e-\u001f\u007f]/g, "")
    .replace(/\n+$/, "");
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

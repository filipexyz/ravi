/**
 * Shared pieces of the agent-turn text renderers (`agent-text.ts`, `agent-text-reads.ts`). A renderer only picks and
 * words fields of the JSON the caller already received; these helpers keep every value on one bounded line and free
 * of control characters, so a value never breaks the "fact on the first line" shape.
 */

import { stripVTControlCharacters } from "node:util";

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
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** A present string field, already flattened to one bounded line (ids, names, urls, shas). */
export function str(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? one(value, 400) : null;
}

export function sessionLabel(ref: unknown): string | null {
  if (!isRec(ref)) return null;
  return str(ref.sessionName) ?? str(ref.sessionKey);
}

/**
 * A block of the command's own output (a log, a message, a skill, an app's stdout): kept multi-line as the source
 * wrote it, without terminal control sequences and without the other C0 controls (tabs and newlines stay).
 */
export function block(value: string): string {
  return stripVTControlCharacters(value)
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "")
    .replace(/\n+$/, "");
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

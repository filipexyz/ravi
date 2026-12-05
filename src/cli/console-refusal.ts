/**
 * The reason a Console refusal carries, projected for the agent.
 *
 * The Console is our own server, not a third-party provider: when it refuses a
 * request (validation, authorization) it can say which rule said no. That
 * reason used to be replaced by `[redacted:provider.body]`, so an agent could
 * not correct itself or tell the person what to do (a reserved project slug, a
 * default host name that falls on a reserved prefix, a domain refused by a
 * rule). Only a CLOSED set of short, shape-checked fields crosses this
 * boundary; the free-form body never does.
 *
 * Wire shape (the Console's `error.details`, already used by library slugs):
 *   { reason: "slug_reserved", field?: "slug", rule?: "...", example?: "luis-blog", requiredRole?: "admin" }
 */

import { redactDiagnosticText } from "../utils/error-diagnostic.js";
import { looksLikeProviderDump } from "./payload-error-message.js";

export interface ConsoleRefusal {
  /** Stable machine reason, such as `slug_reserved`. */
  readonly reason: string;
  /** The input the rule refused: a flag or field name, such as `slug`. */
  readonly field?: string;
  /** One short sentence saying which rule refused. */
  readonly rule?: string;
  /** A value that would have passed. */
  readonly example?: string;
  /** The role the Console requires, such as `admin`. */
  readonly requiredRole?: string;
}

const REASON = /^[a-z][a-z0-9_]{1,63}$/;
const FIELD = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
const EXAMPLE = /^[a-z0-9][a-z0-9._-]{0,62}$/;
const ROLE = /^[a-z][a-z0-9_-]{1,31}$/;
/** A rule is prose for a person: letters, digits and light punctuation, never a URL, a path or a body dump. */
const RULE = /^[\p{L}\p{N} ,.;:'"()/_*-]{1,200}$/u;

function text(value: unknown): string | undefined {
  return typeof value === "string" ? value.trim() : undefined;
}

/** Project `error.details` from the Console into the closed refusal shape, or `undefined` when it carries no usable reason. */
export function projectConsoleRefusal(details: unknown): ConsoleRefusal | undefined {
  if (!details || typeof details !== "object" || Array.isArray(details)) return undefined;
  const source = details as Record<string, unknown>;
  const reason = text(source.reason);
  if (!reason || !REASON.test(reason)) return undefined;

  const field = text(source.field);
  const rule = text(source.rule);
  const example = text(source.example);
  const requiredRole = text(source.requiredRole);

  const safeRule =
    rule && RULE.test(rule) && !looksLikeProviderDump(rule) && !/https?:\/\//i.test(rule)
      ? redactDiagnosticText(rule)
      : undefined;

  return {
    reason,
    ...(field && FIELD.test(field) ? { field } : {}),
    ...(safeRule ? { rule: safeRule } : {}),
    ...(example && EXAMPLE.test(example) && !looksLikeProviderDump(example) ? { example } : {}),
    ...(requiredRole && ROLE.test(requiredRole) ? { requiredRole } : {}),
  };
}

/** The sentence the agent reads: which rule refused, on which input, what would pass. */
export function describeConsoleRefusal(refusal: ConsoleRefusal): string {
  const parts = [`Console refused it: ${refusal.reason}`];
  if (refusal.field) parts[0] += ` (input: ${refusal.field})`;
  if (refusal.rule) parts.push(refusal.rule.replace(/[.\s]+$/, ""));
  if (refusal.requiredRole) parts.push(`requires the ${refusal.requiredRole} role on this project`);
  if (refusal.example) parts.push(`a value that passes: ${refusal.example}`);
  return `${parts.join(". ")}.`;
}

/** The next step the refusal implies, or `undefined` to keep the code's generic one. */
export function consoleRefusalNextStep(refusal: ConsoleRefusal): string | undefined {
  if (refusal.example && refusal.field) return `use a ${refusal.field} such as ${refusal.example}, then retry`;
  if (refusal.requiredRole) return `ask a project ${refusal.requiredRole} to run it or to grant the role, then retry`;
  if (refusal.field) return `change ${refusal.field} so it passes the rule above, then retry`;
  return undefined;
}

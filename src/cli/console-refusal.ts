/**
 * The reason a Console refusal carries, projected for the agent.
 *
 * The Console is our own server, not a third-party provider, and when it
 * refuses a request it can say which rule said no. That used to be replaced
 * by `[redacted:provider.body]`, so an agent could not correct itself or tell
 * the person what to do (a reserved project slug, a role the action needs).
 *
 * Nothing the Console writes as prose crosses. Only fields with a CLOSED SHAPE
 * do, each checked here, and the sentence the agent reads is Ravi's own copy:
 *
 *   reason        stable lower snake_case name of the refusal (`slug_unavailable`)
 *   field         the input that was refused (`slug`)
 *   example       a short slug-shaped value that would pass (`luis-blog`)
 *   requiredRole  one of a closed list of roles
 *
 * A field outside its shape is omitted and the others stay. A `rule` sentence
 * from the Console is ignored: free text from a server is where a token, a
 * path or a person's data would travel, and no filter can promise it did not.
 */

import { looksLikeProviderDump } from "./payload-error-message.js";

export interface ConsoleRefusal {
  /** Stable machine reason, such as `slug_unavailable`. */
  readonly reason: string;
  /** The input the rule refused: a flag or field name, such as `slug`. */
  readonly field?: string;
  /** A short slug-shaped value that would have passed. */
  readonly example?: string;
  /** The role the action needs. */
  readonly requiredRole?: ConsoleRefusalRole;
}

/** Roles a refusal may name. Anything else is omitted. */
export const CONSOLE_REFUSAL_ROLES = ["owner", "admin", "member", "editor", "viewer", "operator"] as const;
export type ConsoleRefusalRole = (typeof CONSOLE_REFUSAL_ROLES)[number];

const REASON = /^[a-z][a-z0-9_]{1,47}$/;
const FIELD = /^[A-Za-z][A-Za-z0-9_.-]{0,31}$/;
const EXAMPLE = /^[a-z0-9][a-z0-9-]{1,39}$/;
/** A long hex run or a long unbroken alphanumeric run is a key, not a name. */
const HEX_KEY = /^[0-9a-f]{24,}$/;
const LONG_RUN = /^[a-z0-9]{28,}$/;

/**
 * Ravi's own sentence for the reasons the Console sends today. A reason that
 * is not here reads as the bare reason; the sentence never comes from the Console.
 */
const REASON_COPY: Readonly<Record<string, string>> = {
  slug_unavailable: "that slug is not available in this organization",
  pages_host_slug_unavailable: "the default Pages host name for this project is not available",
  forbidden: "your role does not allow this action",
  project_forbidden: "you do not have access to this project",
  project_unavailable: "the project does not exist or you do not have access to it",
  domain_unavailable: "that domain is not available",
  domain_binding_conflict: "that domain is already bound to another site in your organization",
  domain_binding_product_unavailable: "custom domains are not available for this project",
  domain_binding_target_required: "the domain needs a target site",
  domain_binding_target_unavailable: "the target site is not available for this domain",
  domain_claim_not_verified: "the domain ownership has not been verified yet",
  project_not_found: "the project was not found in this organization",
  site_not_found: "the Pages host was not found in this project",
  missing_scope: "the access this call needs was not granted",
  public_only: "this link is only readable as a public page",
  validation_failed: "an input did not pass validation",
  invalid_request: "the request was not understood",
  role_required: "the action needs a role you do not have",
};

function text(value: unknown): string | undefined {
  return typeof value === "string" ? value.trim() : undefined;
}

/** Project `error.details` from the Console into the closed refusal shape, or `undefined` when it carries no usable reason. */
export function projectConsoleRefusal(details: unknown): ConsoleRefusal | undefined {
  if (!details || typeof details !== "object" || Array.isArray(details)) return undefined;
  const source = details as Record<string, unknown>;
  const reason = text(source.reason);
  if (!reason || !REASON.test(reason) || HEX_KEY.test(reason) || looksLikeProviderDump(reason)) return undefined;

  const field = text(source.field);
  const example = text(source.example);
  const role = text(source.requiredRole);

  return {
    reason,
    ...(field && FIELD.test(field) && !looksLikeProviderDump(field) ? { field } : {}),
    ...(example &&
    EXAMPLE.test(example) &&
    !HEX_KEY.test(example) &&
    !LONG_RUN.test(example) &&
    !looksLikeProviderDump(example)
      ? { example }
      : {}),
    ...(role && (CONSOLE_REFUSAL_ROLES as readonly string[]).includes(role)
      ? { requiredRole: role as ConsoleRefusalRole }
      : {}),
  };
}

/** The sentence the agent reads: which refusal, on which input, what would pass. */
export function describeConsoleRefusal(refusal: ConsoleRefusal): string {
  const parts = [`Console refused it: ${refusal.reason}`];
  if (refusal.field) parts[0] += ` (input: ${refusal.field})`;
  const copy = REASON_COPY[refusal.reason];
  if (copy) parts.push(copy);
  if (refusal.requiredRole) parts.push(`requires the ${refusal.requiredRole} role`);
  if (refusal.example) parts.push(`a value that passes: ${refusal.example}`);
  return `${parts.join(". ")}.`;
}

/** The next step the refusal implies, or `undefined` to keep the code's generic one. */
export function consoleRefusalNextStep(refusal: ConsoleRefusal): string | undefined {
  if (refusal.example && refusal.field) return `use a ${refusal.field} such as ${refusal.example}, then retry`;
  if (refusal.requiredRole)
    return `ask someone with the ${refusal.requiredRole} role to run it or to grant the role, then retry`;
  if (refusal.field) return `change ${refusal.field} so it passes the rule above, then retry`;
  return undefined;
}

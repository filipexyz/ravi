/**
 * The reason a Console refusal carries, projected for the agent.
 *
 * The Console is our own server, not a third-party provider, and when it
 * refuses a request it can say which rule said no. That used to be replaced
 * by `[redacted:provider.body]`, so an agent could not correct itself or tell
 * the person what to do (a reserved project slug, a role the action needs).
 *
 * Nothing the Console writes crosses as text. What crosses is a CHOICE among
 * values Ravi already owns, so no string the server (or anything that reached
 * it) composed can travel:
 *
 *   reason        a key of `REASON_COPY`; anything else drops the whole refusal
 *   field         one of `CONSOLE_REFUSAL_FIELDS` (the inputs a refusal may name)
 *   requiredRole  one of `CONSOLE_REFUSAL_ROLES`
 *   example       never taken from the Console: Ravi's own `REASON_EXAMPLE`
 *
 * A field or role outside its list is omitted and the reason stays. A `rule`
 * sentence or an `example` from the Console is ignored. A reason Ravi does not
 * know yet (a newer Console) is still a refusal: it reads as `UNKNOWN_REASON_TITLE`
 * (or the catalog copy of its code), with no issue made from the response message
 * and the discarded body marked. A Console that names no reason keeps the copy it
 * always had.
 */

export interface ConsoleRefusal {
  /** A key of `REASON_COPY`, such as `slug_unavailable`. */
  readonly reason: string;
  /** The input the rule refused: one of `CONSOLE_REFUSAL_FIELDS`. */
  readonly field?: string;
  /** A slug-shaped value that would pass, written by Ravi for the reason. */
  readonly example?: string;
  /** The role the action needs. */
  readonly requiredRole?: ConsoleRefusalRole;
}

/** Roles a refusal may name. Anything else is omitted. */
export const CONSOLE_REFUSAL_ROLES = ["owner", "admin", "member", "editor", "viewer", "operator"] as const;
export type ConsoleRefusalRole = (typeof CONSOLE_REFUSAL_ROLES)[number];

/** The inputs a refusal may name. A name outside this list is omitted; the reason stays. */
export const CONSOLE_REFUSAL_FIELDS: readonly string[] = [
  "slug",
  "project",
  "projectRef",
  "name",
  "domain",
  "hostname",
  "hostnames",
  "site",
  "siteRef",
  "target",
  "path",
  "visibility",
];

/**
 * Ravi's own sentence for each reason the Console may send. A reason that is
 * not here is not shown at all; the sentence never comes from the Console.
 * A project that is missing, one that is not allowed and one that is hidden
 * read the same here, as they do on the Console side.
 */
const REASON_COPY: Readonly<Record<string, string>> = {
  slug_unavailable: "that slug is not available in this organization",
  pages_host_slug_unavailable: "the default Pages host name for this project is not available",
  forbidden: "your role does not allow this action",
  project_forbidden: "the project does not exist or you do not have access to it",
  project_not_found: "the project does not exist or you do not have access to it",
  project_unavailable: "the project does not exist or you do not have access to it",
  site_not_found: "the Pages host was not found in this project",
  missing_scope: "the access this call needs was not granted",
  public_only: "this link is only readable as a public page",
  validation_failed: "an input did not pass validation",
  invalid_request: "the request was not understood",
  role_required: "the action needs a role you do not have",
  operation_unavailable: "this operation is not available for this project",
  domain_unavailable: "that domain is not available",
  domain_binding_unavailable: "that domain is not available",
  domain_binding_conflict: "that domain is already bound to another site in your organization",
  domain_binding_product_unavailable: "custom domains are not available for this project",
  domain_binding_target_required: "the domain needs a target site",
  domain_binding_target_unavailable: "the target site is not available for this domain",
  domain_claim_not_verified: "the domain ownership has not been verified yet",
};

/** A value that passes, per reason, for the reasons about a name the caller chose. Never from the Console. */
const REASON_EXAMPLE: Readonly<Record<string, string>> = {
  slug_unavailable: "my-project",
  pages_host_slug_unavailable: "my-site",
};

function text(value: unknown): string | undefined {
  return typeof value === "string" ? value.trim() : undefined;
}

/** Project `error.details` from the Console into the closed refusal shape, or `undefined` when it names no reason Ravi knows. */
export function projectConsoleRefusal(details: unknown): ConsoleRefusal | undefined {
  if (!details || typeof details !== "object" || Array.isArray(details)) return undefined;
  const source = details as Record<string, unknown>;
  const reason = text(source.reason);
  if (!reason || !Object.hasOwn(REASON_COPY, reason)) return undefined;

  const field = text(source.field);
  const role = text(source.requiredRole);
  const example = REASON_EXAMPLE[reason];

  return {
    reason,
    ...(field && CONSOLE_REFUSAL_FIELDS.includes(field) ? { field } : {}),
    ...(example && field && CONSOLE_REFUSAL_FIELDS.includes(field) ? { example } : {}),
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

/** The title of a refusal whose reason this CLI does not know (a newer Console). It never repeats the reason. */
export const UNKNOWN_REASON_TITLE = "Console refused the request for a reason this CLI version does not know.";

/**
 * True when a message was written by `describeConsoleRefusal` for a reason of the catalog, or is the unknown-reason
 * title. A reader of a contract envelope (the remote gateway) uses it to keep that title instead of replacing it with
 * the first structured issue.
 */
export function isConsoleRefusalMessage(message: unknown): boolean {
  if (typeof message !== "string") return false;
  if (message.includes(UNKNOWN_REASON_TITLE)) return true;
  const match = /Console refused it: ([a-z][a-z0-9_]*)/.exec(message);
  return match !== null && Object.hasOwn(REASON_COPY, match[1]!);
}

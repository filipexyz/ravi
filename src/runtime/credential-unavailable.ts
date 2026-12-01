/**
 * A runtime that cannot start because its credential pool has nothing usable.
 *
 * Leaf module: no store or daemon imports, so the error crosses the launcher,
 * the public-failure mapper and the doctor without pulling the request builder.
 *
 * The operator text (logs, traces) keeps the credential labels and the pool's
 * reasons. The chat text says what kind of outage it is and how long it has
 * lasted, never which credential (labels are internal).
 */

import type { RuntimeCredentialSelectionRequest } from "./credential-types.js";

export type RuntimeCredentialOutageKind =
  | "usage_limit"
  | "cooldown"
  | "needs_reauth"
  | "invalid"
  | "disabled"
  | "not_allowed"
  | "unavailable";

export interface RuntimeCredentialOutage {
  kind: RuntimeCredentialOutageKind;
  /** Credentials the pool considered for this request (rejected ones). */
  credentialCount: number;
  /** When the most recent of those credentials failed: the pool has been empty since then. */
  since?: number;
  /** Earliest time a rejected credential's usage window or cooldown ends. */
  nextRecheckAt?: number;
}

export interface RejectedRuntimeCredential {
  credentialId: string;
  label: string;
  reason: string;
}

export interface RuntimeCredentialHealthView {
  lastFailureAt?: number;
  cooldownUntil?: number;
  resetAt?: number;
}

/** The selection fields needed to ask the pool again later for the same request. */
export type RuntimeCredentialWaitSelection = Pick<
  RuntimeCredentialSelectionRequest,
  "runtimeProvider" | "upstreamProvider" | "model" | "agentId" | "taskProfile"
>;

const TIME_BOUND_KINDS = new Set<RuntimeCredentialOutageKind>(["usage_limit", "cooldown"]);
const FAILED_KINDS = new Set<RuntimeCredentialOutageKind>(["usage_limit", "cooldown", "needs_reauth", "invalid"]);

export function classifyRejectedCredentialReason(reason: string): RuntimeCredentialOutageKind {
  switch (reason) {
    case "status:exhausted":
      return "usage_limit";
    case "status:cooldown":
    case "cooldown":
      return "cooldown";
    case "status:needs_reauth":
      return "needs_reauth";
    case "status:invalid":
      return "invalid";
    case "disabled":
    case "status:disabled":
      return "disabled";
    case "upstream_mismatch":
    case "model_not_allowed":
    case "model_denied":
    case "agent_not_allowed":
    case "task_profile_not_allowed":
    case "model_broker_requires_route_lease":
      return "not_allowed";
    default:
      return "unavailable";
  }
}

/**
 * Describe why a pool is empty. Credentials that this request may not use
 * (allowlists) only explain the outage when nothing else was rejected; a
 * credential that the request could use and that failed is the reason.
 */
export function describeRuntimeCredentialOutage(
  rejected: readonly RejectedRuntimeCredential[],
  healthOf: (credentialId: string) => RuntimeCredentialHealthView | null | undefined,
  now: number,
): RuntimeCredentialOutage {
  const classified = rejected.map((item) => ({ item, kind: classifyRejectedCredentialReason(item.reason) }));
  const relevant = classified.some((entry) => entry.kind !== "not_allowed")
    ? classified.filter((entry) => entry.kind !== "not_allowed")
    : classified;
  const kinds = new Set(relevant.map((entry) => entry.kind));
  const kind: RuntimeCredentialOutageKind = kinds.size === 1 ? [...kinds][0]! : "unavailable";

  let since: number | undefined;
  let nextRecheckAt: number | undefined;
  for (const entry of relevant) {
    const health = healthOf(entry.item.credentialId);
    if (!health) continue;
    if (FAILED_KINDS.has(entry.kind) && health.lastFailureAt !== undefined) {
      since = since === undefined ? health.lastFailureAt : Math.max(since, health.lastFailureAt);
    }
    if (TIME_BOUND_KINDS.has(entry.kind)) {
      const readyAt = health.cooldownUntil ?? health.resetAt;
      if (readyAt !== undefined && readyAt > now) {
        nextRecheckAt = nextRecheckAt === undefined ? readyAt : Math.min(nextRecheckAt, readyAt);
      }
    }
  }

  return {
    kind,
    credentialCount: relevant.length,
    ...(since !== undefined ? { since } : {}),
    ...(nextRecheckAt !== undefined ? { nextRecheckAt } : {}),
  };
}

const OUTAGE_PHRASE: Record<RuntimeCredentialOutageKind, string> = {
  usage_limit: "every model credential it can use has reached its usage limit",
  cooldown: "every model credential it can use is rate limited",
  needs_reauth: "every model credential it can use needs to be signed in again",
  invalid: "every model credential it can use was rejected by the provider",
  disabled: "every model credential it can use is disabled",
  not_allowed: "no model credential is allowed for this agent or model",
  unavailable: "no model credential is available for it",
};

/** Chat text: the kind of outage and how long, never a credential label. */
export function formatRuntimeCredentialOutageMessage(outage: RuntimeCredentialOutage, now: number): string {
  const timing: string[] = [];
  if (outage.since !== undefined && outage.since <= now) {
    timing.push(`for ${formatDuration(now - outage.since)}`);
  }
  if (outage.nextRecheckAt !== undefined && outage.nextRecheckAt > now) {
    timing.push(`the next one frees up in ${formatDuration(outage.nextRecheckAt - now)}`);
  }
  const suffix = timing.length > 0 ? ` (${timing.join("; ")})` : "";
  return `The agent could not start because ${OUTAGE_PHRASE[outage.kind]}${suffix}. Please contact the operator.`;
}

/** Appended when the held message will run by itself once a credential is usable again. */
export const RUNTIME_CREDENTIAL_WAIT_USER_NOTICE =
  "Your message is kept and will run as soon as a credential is available.";

export function formatDuration(ms: number): string {
  const minutes = Math.floor(Math.max(0, ms) / 60_000);
  if (minutes < 1) return "less than 1 min";
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) {
    const rest = minutes % 60;
    return rest > 0 ? `${hours} h ${rest} min` : `${hours} h`;
  }
  const days = Math.floor(hours / 24);
  const restHours = hours % 24;
  return restHours > 0 ? `${days} d ${restHours} h` : `${days} d`;
}

export class RuntimeCredentialUnavailableError extends Error {
  override readonly name = "RuntimeCredentialUnavailableError";
  readonly selection: RuntimeCredentialWaitSelection;
  readonly outage: RuntimeCredentialOutage;
  /** Safe for chat: see {@link formatRuntimeCredentialOutageMessage}. */
  readonly publicMessage: string;

  constructor(input: {
    message: string;
    selection: RuntimeCredentialWaitSelection;
    outage: RuntimeCredentialOutage;
    now: number;
  }) {
    super(input.message);
    this.selection = input.selection;
    this.outage = input.outage;
    this.publicMessage = formatRuntimeCredentialOutageMessage(input.outage, input.now);
  }
}

export function isRuntimeCredentialUnavailableError(error: unknown): error is RuntimeCredentialUnavailableError {
  if (error instanceof RuntimeCredentialUnavailableError) return true;
  // Bundles can carry two copies of this module; match the shape too.
  return (
    error instanceof Error &&
    error.name === "RuntimeCredentialUnavailableError" &&
    typeof (error as { publicMessage?: unknown }).publicMessage === "string" &&
    typeof (error as { selection?: unknown }).selection === "object"
  );
}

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
import {
  type PersonFailureReason,
  formatApproxDurationPt,
  PERSON_FAILURE_PREFIX,
  personCredentialWaitNotice,
  personFailureSentence,
} from "./person-failure-sentence.js";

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
  /** When the most recent of those credentials failed: the pool has been empty since then. */
  since?: number;
  /** Earliest time a rejected credential's usage window or cooldown ends. */
  nextRecheckAt?: number;
  /** Only provider evidence, never a synthetic recheck. */
  providerResetAt?: number;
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
  "runtimeProvider" | "upstreamProvider" | "model" | "agentId" | "taskProfile" | "recoveringQuota"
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
    ...(since !== undefined ? { since } : {}),
    ...(nextRecheckAt !== undefined ? { nextRecheckAt } : {}),
  };
}

// What a person reads for each outage kind (decision dec_51454dff79b149eda3ea514ba4483c12):
// Portuguese, a friendly reason and when it comes back, never which credential.
export const OUTAGE_REASON: Record<RuntimeCredentialOutageKind, PersonFailureReason> = {
  usage_limit: "usage_limit",
  cooldown: "rate_limited",
  needs_reauth: "access_blocked",
  invalid: "access_blocked",
  disabled: "access_blocked",
  not_allowed: "model_unavailable",
  unavailable: "access_unavailable",
};

/** Chat text: the kind of outage and, when the pool knows it, when a credential frees up. Never a label. */
export function formatRuntimeCredentialOutageMessage(outage: RuntimeCredentialOutage, now: number): string {
  const retryAt = "providerResetAt" in outage ? outage.providerResetAt : outage.nextRecheckAt;
  return personFailureSentence(
    {
      reason: OUTAGE_REASON[outage.kind],
      ...(retryAt !== undefined ? { retryAt } : {}),
    },
    now,
  );
}

/** Confirm only the queue disposition, even if the estimated reset falls beyond the deadline. */
export function formatRuntimeCredentialWaitNotice(
  ttlMs: number,
  outage: RuntimeCredentialOutage,
  now = Date.now(),
): string {
  const wait = personCredentialWaitNotice(ttlMs);
  // A quota episode has its own provider clock. A synthetic recheck does
  // not promise the account will actually be available at that time.
  if ("providerResetAt" in outage) outage = { ...outage, nextRecheckAt: outage.providerResetAt };
  const reason = OUTAGE_REASON[outage.kind];
  const detail =
    reason === "usage_limit" && !outage.nextRecheckAt
      ? "Atingi o limite de uso do serviço de IA."
      : reason === "rate_limited"
        ? outage.nextRecheckAt && outage.nextRecheckAt > now
          ? `O limite deve ser liberado em cerca de ${formatApproxDurationPt(outage.nextRecheckAt - now)}.`
          : "O serviço de IA está limitando os pedidos agora."
        : formatRuntimeCredentialOutageMessage(outage, now);
  return PERSON_FAILURE_PREFIX + wait + " " + detail;
}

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
  /** Independent facts. A mixed pool has no single outage kind. Never retain labels or account identifiers here. */
  readonly agentRestricted: boolean;
  readonly quotaExhausted: boolean;
  /** Safe for chat: see {@link formatRuntimeCredentialOutageMessage}. */
  readonly publicMessage: string;

  constructor(input: {
    message: string;
    selection: RuntimeCredentialWaitSelection;
    outage: RuntimeCredentialOutage;
    rejected?: readonly Pick<RejectedRuntimeCredential, "reason">[];
    now: number;
  }) {
    super(input.message);
    this.selection = input.selection;
    this.outage = input.outage;
    this.agentRestricted = input.rejected?.some(({ reason }) => reason === "agent_not_allowed") ?? false;
    this.quotaExhausted =
      input.outage.kind === "usage_limit" || !!input.rejected?.some(({ reason }) => reason === "status:exhausted");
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

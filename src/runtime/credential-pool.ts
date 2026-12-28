import {
  getRuntimeCredentialActiveAttemptCount,
  listRuntimeCredentials,
  getRuntimeCredentialHealth,
} from "./credential-store.js";
import {
  classifyRejectedCredentialReason,
  describeRuntimeCredentialOutage,
  type RuntimeCredentialOutage,
} from "./credential-unavailable.js";
import type {
  RuntimeCredentialRecord,
  RuntimeCredentialSelectionRequest,
  RuntimeCredentialStatus,
} from "./credential-types.js";

/** Statuses the selector never picks; everything else (including `unknown`) is eligible. */
export const INELIGIBLE_STATUSES = new Set<RuntimeCredentialStatus>([
  "cooldown",
  "exhausted",
  "invalid",
  "needs_reauth",
  "disabled",
]);

export interface RuntimeCredentialSelectionResult {
  credential: RuntimeCredentialRecord | null;
  candidates: RuntimeCredentialRecord[];
  rejected: Array<{
    credentialId: string;
    label: string;
    reason: string;
    /** Why, in one line naming the credential's configured value and what the request asked (never a secret). */
    detail?: string;
  }>;
}

/**
 * Everything the selector's ordering reads about a credential, captured once. The comparator below is the
 * only place the order is defined; the label-only rename reuses it to prove a rename cannot reorder anything.
 */
export interface RuntimeCredentialSelectionKey {
  id: string;
  priority: number;
  activeAttempts: number;
  requestCount: number;
  lastSuccessAt: number;
}

/** The mutable ordering inputs of one credential (attempts in flight and health counters). */
export interface RuntimeCredentialSelectionStats {
  activeAttempts: number;
  requestCount: number;
  lastSuccessAt: number;
}

export function readRuntimeCredentialSelectionStats(credentialId: string): RuntimeCredentialSelectionStats {
  const health = getRuntimeCredentialHealth(credentialId);
  return {
    activeAttempts: getRuntimeCredentialActiveAttemptCount(credentialId),
    requestCount: health?.requestCount ?? 0,
    lastSuccessAt: health?.lastSuccessAt ?? 0,
  };
}

export function buildRuntimeCredentialSelectionKey(
  credential: RuntimeCredentialRecord,
  stats: RuntimeCredentialSelectionStats,
): RuntimeCredentialSelectionKey {
  return { id: credential.id, priority: credential.priority, ...stats };
}

export function runtimeCredentialSelectionKey(credential: RuntimeCredentialRecord): RuntimeCredentialSelectionKey {
  return buildRuntimeCredentialSelectionKey(credential, readRuntimeCredentialSelectionStats(credential.id));
}

export function compareRuntimeCredentialSelectionKeys(
  a: RuntimeCredentialSelectionKey,
  b: RuntimeCredentialSelectionKey,
): number {
  const priority = b.priority - a.priority;
  if (priority !== 0) return priority;
  const activeAttempts = a.activeAttempts - b.activeAttempts;
  if (activeAttempts !== 0) return activeAttempts;
  const requestCount = a.requestCount - b.requestCount;
  if (requestCount !== 0) return requestCount;
  const lastUsed = a.lastSuccessAt - b.lastSuccessAt;
  if (lastUsed !== 0) return lastUsed;
  return a.id.localeCompare(b.id);
}

export function selectRuntimeCredential(request: RuntimeCredentialSelectionRequest): RuntimeCredentialSelectionResult {
  const now = request.now ?? Date.now();
  const page = listRuntimeCredentials({
    runtimeProvider: request.runtimeProvider,
    includeDisabled: true,
    limit: 500,
  });
  const candidates: RuntimeCredentialRecord[] = [];
  const rejected: RuntimeCredentialSelectionResult["rejected"] = [];

  for (const credential of page.items) {
    const reason = getIneligibilityReason(credential, request, now);
    if (reason) {
      const detail = describeIneligibility(reason, credential, request);
      rejected.push({ credentialId: credential.id, label: credential.label, reason, ...(detail ? { detail } : {}) });
      continue;
    }
    candidates.push(credential);
  }

  const keys = new Map(candidates.map((candidate) => [candidate.id, runtimeCredentialSelectionKey(candidate)]));
  const keyOf = (credential: RuntimeCredentialRecord) =>
    keys.get(credential.id) ?? runtimeCredentialSelectionKey(credential);
  candidates.sort((a, b) => compareRuntimeCredentialSelectionKeys(keyOf(a), keyOf(b)));

  return {
    credential: candidates[0] ?? null,
    candidates,
    rejected,
  };
}

function getIneligibilityReason(
  credential: RuntimeCredentialRecord,
  request: RuntimeCredentialSelectionRequest,
  now: number,
): string | null {
  if (!credential.enabled) return "disabled";
  if (credential.authMethod === "model-broker") return "model_broker_requires_route_lease";
  if (request.recoveringQuota) {
    const denied = policyDenial(credential, request);
    if (denied) return denied;
  }
  if (request.recoveringQuota && credential.status !== "healthy" && !INELIGIBLE_STATUSES.has(credential.status))
    return "health_unconfirmed";
  if (INELIGIBLE_STATUSES.has(credential.status)) return `status:${credential.status}`;
  const health = getRuntimeCredentialHealth(credential.id);
  if (health?.cooldownUntil && health.cooldownUntil > now) return "cooldown";
  return policyDenial(credential, request);
}

function policyDenial(credential: RuntimeCredentialRecord, request: RuntimeCredentialSelectionRequest) {
  if (!matchesOptional(credential.upstreamProvider, request.upstreamProvider)) return "upstream_mismatch";
  if (!matchesAllowlist(credential.modelAllowlist, request.model)) return "model_not_allowed";
  if (matchesDenylist(credential.modelDenylist, request.model)) return "model_denied";
  if (!matchesAllowlist(credential.agentAllowlist, request.agentId)) return "agent_not_allowed";
  if (!matchesAllowlist(credential.taskProfileAllowlist, request.taskProfile)) return "task_profile_not_allowed";
  return null;
}

/**
 * One line naming what the credential is configured for and what the request
 * asked, so a refusal is explained instead of reduced to a code. Values come
 * from the credential's own policy fields and the request; never a secret.
 */
export function describeIneligibility(
  reason: string,
  credential: Pick<
    RuntimeCredentialRecord,
    "upstreamProvider" | "modelAllowlist" | "modelDenylist" | "agentAllowlist" | "taskProfileAllowlist"
  >,
  request: Pick<RuntimeCredentialSelectionRequest, "upstreamProvider" | "model" | "agentId" | "taskProfile">,
): string | undefined {
  const asked = (value: string | undefined) => (value ? `"${value}"` : "none");
  const list = (values: string[]) => values.map((value) => `"${value}"`).join(", ");
  switch (reason) {
    case "upstream_mismatch":
      return `credential is pinned to upstream "${credential.upstreamProvider}"; the request asked for upstream ${asked(request.upstreamProvider)}`;
    case "model_not_allowed":
      return `credential only serves model ${list(credential.modelAllowlist)}; the request asked for model ${asked(request.model)}`;
    case "model_denied":
      return `credential denies model ${asked(request.model)}`;
    case "agent_not_allowed":
      return `credential only serves agent ${list(credential.agentAllowlist)}; the request came from agent ${asked(request.agentId)}`;
    case "task_profile_not_allowed":
      return `credential only serves task profile ${list(credential.taskProfileAllowlist)}; the request asked for ${asked(request.taskProfile)}`;
    case "disabled":
      return "credential is disabled";
    case "cooldown":
      return "credential is in cooldown after recent failures";
    default:
      return reason.startsWith("status:") ? `credential health is ${reason.slice("status:".length)}` : undefined;
  }
}

function matchesOptional(configured: string | undefined, requested: string | undefined): boolean {
  if (!configured) return true;
  return configured === requested;
}

function matchesAllowlist(allowlist: string[], value: string | undefined): boolean {
  if (!allowlist.length) return true;
  if (!value) return false;
  return allowlist.includes(value);
}

function matchesDenylist(denylist: string[], value: string | undefined): boolean {
  if (!denylist.length || !value) return false;
  return denylist.includes(value);
}

export interface RuntimeCredentialPoolInspection {
  runtimeProvider: RuntimeCredentialRecord["runtimeProvider"];
  total: number;
  usable: number;
  /** Set when nothing in the pool is usable. */
  outage?: RuntimeCredentialOutage;
  rejected: Array<{ label: string; reason: string; readyAt?: number; lastFailureAt?: number }>;
}

/**
 * Read-only view of each provider's managed pool for `ravi doctor`. It does not
 * run the pre-selection refresh (that writes), so a usage window that already
 * ended still shows here until the next start refreshes it; `readyAt` says so.
 */
export function inspectRuntimeCredentialPools(now = Date.now()): RuntimeCredentialPoolInspection[] {
  const page = listRuntimeCredentials({ includeDisabled: true, limit: 500 });
  const providers = [
    ...new Set(page.items.filter((item) => item.authMethod !== "model-broker").map((item) => item.runtimeProvider)),
  ].sort();
  return providers.map((runtimeProvider) => {
    const selection = selectRuntimeCredential({ runtimeProvider, now });
    const inspected = selection.rejected.filter((item) => item.reason !== "model_broker_requires_route_lease");
    // This probe has no agent, model or task profile: a credential refused only
    // for its allowlists is usable by the requests it allows, not an outage.
    const restricted = inspected.filter((item) => classifyRejectedCredentialReason(item.reason) === "not_allowed");
    const total = selection.candidates.length + inspected.length;
    const usable = selection.candidates.length + restricted.length;
    const rejected = inspected
      .filter((item) => classifyRejectedCredentialReason(item.reason) !== "not_allowed")
      .map((item) => {
        const health = getRuntimeCredentialHealth(item.credentialId);
        const readyAt = health?.cooldownUntil ?? health?.resetAt;
        return {
          label: item.label,
          reason: item.reason,
          ...(readyAt !== undefined ? { readyAt } : {}),
          ...(health?.lastFailureAt !== undefined ? { lastFailureAt: health.lastFailureAt } : {}),
        };
      });
    return {
      runtimeProvider,
      total,
      usable,
      ...(usable === 0
        ? { outage: describeRuntimeCredentialOutage(inspected, (id) => getRuntimeCredentialHealth(id), now) }
        : {}),
      rejected,
    };
  });
}

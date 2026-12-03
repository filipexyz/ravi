import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { actorCanGrantRequestedPermission } from "../../approval/grantor.js";
import { logger } from "../../utils/logger.js";
import { applyPermissionGrant } from "../apply-grant.js";
import { canWithCapabilities } from "../capability-snapshot.js";
import { resolveContactChatOverlay } from "../contact-policy-permissions-provider.js";
import { emitPermissionGrantAudit } from "../denials.js";
import { materializeSubjectCapabilities } from "../provider-runtime.js";
import { findContactsByTag } from "../../contacts.js";
import {
  agentContactSandboxOf,
  agentRuntimeProfileOf,
  applyAgentContactSandboxPlan,
  applyAgentFullAccessPlan,
} from "./apply-agent.js";
import {
  appAllowHeld,
  appInstallHeld,
  applyAppAllowPlan,
  applyAppInstallPlan,
  applyAppTrustPlan,
  appTrustHeld,
} from "./apply-app.js";
import { ownerPlanCapability } from "./describe-app.js";
import { ownerCommandDefinition } from "./owner-commands.js";
import "./owner-command-definitions.js";
import {
  claimGrantRequest,
  createGrantRequest,
  expireGrantRequests,
  failGrantRequest,
  findOpenGrantRequest,
  findRecentlyRejectedGrantRequest,
  failInterruptedGrantRequests,
  getGrantRequest,
  markGrantRequestRunning,
  settleBackgroundGrantRequest,
  listGrantRequestDeliveries,
  recordGrantRequestDelivery,
  recordGrantRequestOutcome,
} from "./store.js";
import type {
  GrantApprovalChannelAdapter,
  GrantDecision,
  GrantDecisionResult,
  GrantRequestDelivery,
  GrantRequestPlan,
  GrantRequestRecord,
  GrantRequestRequester,
  ReachableContact,
  VerifiedActor,
} from "./types.js";
import {
  isAgentContactSandboxGrantPlan,
  isAppAllowGrantPlan,
  isAppGrantPlan,
  isAppInstallGrantPlan,
  isOwnerCommandGrantPlan,
  isOwnerDescribedPlan,
  isAppTrustGrantPlan,
  isContactChatGrantPlan,
  planNeedsOwner,
} from "./types.js";

const log = logger.child("permissions:grant-requests");

/** What full access is: everything the executor itself may do. */
export const FULL_ACCESS_CAPABILITY = { permission: "admin", objectType: "system", objectId: "*" } as const;

/** A request nobody answers in this long is gone; the asker has to ask again. */
export const GRANT_REQUEST_TTL_MS = 10 * 60 * 1000;

/**
 * After an approver says no, the same target cannot be asked again for this
 * long: a "no" is not an invitation to insist (the owner is not sent a new
 * prompt every window by an agent that keeps asking).
 */
export const GRANT_REQUEST_REJECTION_COOLDOWN_MS = 30 * 60 * 1000;

// ---------------------------------------------------------------------------
// Adapter registry. Channels register at boot; the core never imports one.
// ---------------------------------------------------------------------------

const adapters = new Map<string, GrantApprovalChannelAdapter>();

export function registerGrantApprovalAdapter(adapter: GrantApprovalChannelAdapter): void {
  adapters.set(adapter.channel, adapter);
}

export function unregisterGrantApprovalAdapter(channel: string): void {
  adapters.delete(channel);
}

export function listGrantApprovalAdapters(): GrantApprovalChannelAdapter[] {
  return [...adapters.values()];
}

export function resetGrantApprovalAdaptersForTest(): void {
  adapters.clear();
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export type GrantRequestErrorCode =
  | "already_held"
  | "no_adapter"
  | "no_eligible_grantor"
  | "undeliverable"
  | "recently_rejected";

export class GrantRequestError extends Error {
  constructor(
    readonly code: GrantRequestErrorCode,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "GrantRequestError";
  }
}

// ---------------------------------------------------------------------------
// Dependencies
// ---------------------------------------------------------------------------

export interface GrantRequestServiceDependencies {
  readonly now: () => number;
  readonly adapters: () => readonly GrantApprovalChannelAdapter[];
  readonly ttlMs: number;
  /** How long a rejected target stays closed to new requests. */
  readonly rejectionCooldownMs?: number;
  /** Best-effort notification of a decision, for whoever is watching. */
  readonly emit?: (topic: string, data: Record<string, unknown>) => Promise<unknown>;
}

const defaultDependencies: GrantRequestServiceDependencies = {
  now: Date.now,
  adapters: listGrantApprovalAdapters,
  ttlMs: GRANT_REQUEST_TTL_MS,
  rejectionCooldownMs: GRANT_REQUEST_REJECTION_COOLDOWN_MS,
};

// ---------------------------------------------------------------------------
// Grantors
// ---------------------------------------------------------------------------

/** The gate a contact must pass to approve full access, independent of channel. */
export function contactHoldsAdmin(contactId: string): boolean {
  return canWithCapabilities(
    materializeSubjectCapabilities("contact", contactId),
    FULL_ACCESS_CAPABILITY.permission,
    FULL_ACCESS_CAPABILITY.objectType,
    FULL_ACCESS_CAPABILITY.objectId,
  );
}

/**
 * Whether the contact's own turns in that chat already hold full access, so the
 * grant would change nothing there and nobody should be asked. It reads what a
 * turn of theirs gets: in a chat governed by contact grants, their overlay (chat
 * grants and global permission tags such as an admin tag); in a chat with no
 * grants, their own capabilities, which decide whether break-glass is withheld.
 *
 * The executor is not an input on purpose: a turn is the executor's ceiling
 * intersected with the contact's side, and a full-access grant only adds
 * `admin:system:*` to the contact's side. When that side already covers it, the
 * grant adds nothing whatever the executor holds (`permissions request` also
 * refuses an executor without admin first, `FULL_ACCESS_EXECUTOR_CEILING`).
 * "Nothing to add" is about capabilities only: in a governed chat their turn is
 * still narrowed to those grants, so automation from it (triggers, followups,
 * hooks, signals, tasks) stays refused; a cron job bound to that chat is allowed.
 */
export function contactHoldsFullAccessInChat(contactId: string, chatId: string): boolean {
  const overlay = resolveContactChatOverlay({ contactId, chatId });
  if (!overlay.active) return contactHoldsAdmin(contactId);
  return (
    overlay.eligible &&
    canWithCapabilities(
      overlay.capabilities,
      FULL_ACCESS_CAPABILITY.permission,
      FULL_ACCESS_CAPABILITY.objectType,
      FULL_ACCESS_CAPABILITY.objectId,
    )
  );
}

/** Contacts tagged `permission-owner`: the only approvers of a plan that widens an agent. */
function ownerContactIds(): Set<string> {
  // A pending or blocked contact holds no capability, so it is no owner either (checked here
  // too, not only through the admin gate, so the rule does not rest on another layer).
  return new Set(
    findContactsByTag("permission-owner")
      .filter((contact) => contact.status === "allowed")
      .map((contact) => contact.id),
  );
}

/** The plan would change nothing: the contact already holds it there, or the agent is already full-access. */
function planAlreadyHeld(plan: GrantRequestPlan): boolean {
  if (isContactChatGrantPlan(plan)) {
    if (!contactHoldsFullAccessInChat(plan.contactId, plan.chatId)) return false;
    // A plan that also raises the executor still has that to do.
    return plan.raiseExecutorCeiling !== true;
  }
  if (isAgentContactSandboxGrantPlan(plan)) return agentContactSandboxOf(plan.agentId) === "agent";
  if (isAppTrustGrantPlan(plan)) return appTrustHeld(plan);
  if (isAppInstallGrantPlan(plan)) return appInstallHeld(plan);
  if (isAppAllowGrantPlan(plan)) return appAllowHeld(plan);
  if (isOwnerCommandGrantPlan(plan)) return ownerCommandDefinition(plan.command).held(plan);
  return agentRuntimeProfileOf(plan.agentId) === "full-access";
}

interface GrantorTarget {
  readonly adapter: GrantApprovalChannelAdapter;
  readonly contact: ReachableContact;
}

/**
 * Contacts that hold admin and that at least one adapter can reach. The grantee
 * is never a candidate: nobody grants themselves access.
 */
function resolveGrantorTargets(plan: GrantRequestPlan, candidates: readonly GrantApprovalChannelAdapter[]) {
  const targets: GrantorTarget[] = [];
  const adminByContact = new Map<string, boolean>();
  // Widening an agent reaches every chat it serves: only the installation owner is asked.
  const owners = planNeedsOwner(plan) ? ownerContactIds() : null;
  for (const adapter of candidates) {
    for (const contact of adapter.listReachableContacts()) {
      if (isContactChatGrantPlan(plan) && contact.contactId === plan.contactId) continue;
      if (owners && !owners.has(contact.contactId)) continue;
      let holdsAdmin = adminByContact.get(contact.contactId);
      if (holdsAdmin === undefined) {
        holdsAdmin = contactHoldsAdmin(contact.contactId);
        adminByContact.set(contact.contactId, holdsAdmin);
      }
      if (holdsAdmin) targets.push({ adapter, contact });
    }
  }
  return targets;
}

// ---------------------------------------------------------------------------
// Request
// ---------------------------------------------------------------------------

/**
 * Who would be asked, without asking anyone. Throws the same errors a real
 * request would, so a plan never promises a request that cannot be sent.
 */
export function previewGrantRequest(
  plan: GrantRequestPlan,
  dependencies: GrantRequestServiceDependencies = defaultDependencies,
): { readonly grantors: ReadonlyArray<{ readonly contactId: string; readonly channel: string }> } {
  if (planAlreadyHeld(plan)) throw alreadyHeldError(plan);
  const channelAdapters = dependencies.adapters();
  if (channelAdapters.length === 0) throw noAdapterError();
  const targets = resolveGrantorTargets(plan, channelAdapters);
  if (targets.length === 0) throw noEligibleGrantorError(plan);
  return {
    grantors: targets.map((target) => ({ contactId: target.contact.contactId, channel: target.adapter.channel })),
  };
}

function alreadyHeldError(plan: GrantRequestPlan, closedOpenRequest = false): GrantRequestError {
  // Only a real request closes anything: the plan writes nothing, so it never says it closed a request.
  const closed = closedOpenRequest ? " An open identical request was closed." : "";
  if (isOwnerCommandGrantPlan(plan)) {
    return new GrantRequestError(
      "already_held",
      `${plan.command} for ${plan.target} is already in place: there is nothing to approve and nobody was asked.${closed}`,
    );
  }
  if (isAppTrustGrantPlan(plan)) {
    return new GrantRequestError(
      "already_held",
      `App ${plan.appId} is already trusted for restricted turns with this exact manifest: there is nothing to approve and nobody was asked.${closed}`,
    );
  }
  if (isAppInstallGrantPlan(plan)) {
    return new GrantRequestError(
      "already_held",
      `App ${plan.appId} ${plan.version} is already installed with this exact tree${plan.allowAgents.length ? `, visible to ${plan.allowAgents.join(", ")}` : ""}${plan.trust ? " and trusted" : ""}: there is nothing to approve and nobody was asked.${closed}`,
    );
  }
  if (isAppAllowGrantPlan(plan)) {
    return new GrantRequestError(
      "already_held",
      `Agent ${plan.agentId} already sees app ${plan.appId} ${plan.version}: there is nothing to approve and nobody was asked.${closed}`,
    );
  }
  if (isAgentContactSandboxGrantPlan(plan)) {
    return new GrantRequestError(
      "already_held",
      `Agent ${plan.agentId} already runs its contacts in its own sandbox: there is nothing to approve and nobody was asked.${closed}`,
    );
  }
  if (!isContactChatGrantPlan(plan)) {
    return new GrantRequestError(
      "already_held",
      `Agent ${plan.agentId} is already full-access: there is nothing to approve and nobody was asked.${closed}`,
    );
  }
  return new GrantRequestError(
    "already_held",
    `Contact ${plan.contactId} already holds full access in chat ${plan.chatId}: a full-access grant there would add nothing to what their own turns hold, so there is nothing to approve and nobody was asked.${closed}`,
  );
}

function noAdapterError(): GrantRequestError {
  return new GrantRequestError(
    "no_adapter",
    "No channel can reach an approver from this runtime: no approval adapter is registered.",
  );
}

function noEligibleGrantorError(plan?: GrantRequestPlan): GrantRequestError {
  if (plan && planNeedsOwner(plan)) {
    return new GrantRequestError(
      "no_eligible_grantor",
      plan && isOwnerCommandGrantPlan(plan)
        ? `Running ${plan.command} from a turn is for the installation owner (a contact tagged permission-owner that holds admin), and no owner can be reached on any channel. Nobody was asked.`
        : plan && isAppGrantPlan(plan)
          ? "Installing, updating, rolling back, trusting or showing an app to an agent is for the installation owner (a contact tagged permission-owner that holds admin), and no owner can be reached on any channel. Nobody was asked."
          : "This widens an agent, so only the installation owner (a contact tagged permission-owner that holds admin) may approve it, and no owner can be reached on any channel. Nobody was asked.",
    );
  }
  return new GrantRequestError(
    "no_eligible_grantor",
    "No contact that holds admin on this installation can be reached on any channel, so nobody could be asked.",
  );
}

export interface RequestGrantResult {
  readonly request: GrantRequestRecord;
  readonly deliveries: readonly GrantRequestDelivery[];
  /** True when an identical request was still open and nothing new was sent. */
  readonly reused: boolean;
}

/**
 * Record the ask and offer it to every eligible grantor on every channel that
 * can reach them. Returns as soon as the offers are out; the decision arrives
 * later through {@link decideGrantRequest}. Fails closed, with nothing left
 * pending, when nobody can be asked.
 */
export async function requestGrant(
  input: { readonly plan: GrantRequestPlan; readonly requester: GrantRequestRequester },
  dependencies: GrantRequestServiceDependencies = defaultDependencies,
): Promise<RequestGrantResult> {
  const now = dependencies.now();
  expireGrantRequests(now);
  if (planAlreadyHeld(input.plan)) {
    // An open identical request asks for access the contact now holds: close it, so its prompts
    // can no longer write a grant (approving it would turn the chat governed for nothing).
    const open = findOpenGrantRequest(input.plan, now);
    if (open) failGrantRequest(open.id, "what the plan asks for is already in place", now);
    throw alreadyHeldError(input.plan, open !== null);
  }

  const open = findOpenGrantRequest(input.plan, now);
  if (open) {
    // An open request nobody can decide any more (its approvers lost the owner tag) is closed, not reused.
    const owners = planNeedsOwner(open.plan) ? ownerContactIds() : null;
    if (!owners || open.grantorContactIds.some((contactId) => owners.has(contactId))) {
      return { request: open, deliveries: listGrantRequestDeliveries(open.id), reused: true };
    }
    failGrantRequest(open.id, "no approver it was offered to is still the owner", now);
  }

  const cooldownMs = dependencies.rejectionCooldownMs ?? GRANT_REQUEST_REJECTION_COOLDOWN_MS;
  const rejected = cooldownMs > 0 ? findRecentlyRejectedGrantRequest(input.plan, now - cooldownMs) : null;
  if (rejected?.decidedAt) {
    const minutes = Math.max(1, Math.ceil((rejected.decidedAt + cooldownMs - now) / 60_000));
    throw new GrantRequestError(
      "recently_rejected",
      `This was rejected ${Math.max(0, Math.round((now - rejected.decidedAt) / 60_000))} min ago (request ${rejected.id}). Nobody was asked; the same target can be asked again in ${minutes} min.`,
    );
  }

  const channelAdapters = dependencies.adapters();
  if (channelAdapters.length === 0) throw noAdapterError();
  const targets = resolveGrantorTargets(input.plan, channelAdapters);
  if (targets.length === 0) throw noEligibleGrantorError(input.plan);

  const grantorContactIds = [...new Set(targets.map((target) => target.contact.contactId))];
  const request = createGrantRequest({
    id: `pgr_${randomUUID()}`,
    plan: input.plan,
    requester: input.requester,
    grantorContactIds,
    createdAt: now,
    expiresAt: now + dependencies.ttlMs,
  });

  const failures: string[] = [];
  for (const target of targets) {
    try {
      const delivered = await target.adapter.deliver({
        request,
        contactId: target.contact.contactId,
        address: target.contact.address,
      });
      recordGrantRequestDelivery({
        requestId: request.id,
        contactId: target.contact.contactId,
        channel: target.adapter.channel,
        ref: delivered.ref,
        createdAt: dependencies.now(),
      });
    } catch (error) {
      log.warn("Grant request could not be delivered", {
        requestId: request.id,
        channel: target.adapter.channel,
        error: error instanceof Error ? error.message : String(error),
      });
      failures.push(`${target.adapter.channel}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  const deliveries = listGrantRequestDeliveries(request.id);
  if (deliveries.length === 0) {
    failGrantRequest(request.id, "no approver could be reached", dependencies.now());
    throw new GrantRequestError(
      "undeliverable",
      `Eligible approvers exist but none could be reached (${failures.join("; ") || "no detail"}).`,
    );
  }
  return { request, deliveries, reused: false };
}

// ---------------------------------------------------------------------------
// Decision
// ---------------------------------------------------------------------------

/**
 * The one decision path, for every channel. The adapter proves who answered
 * (a verified platform sender); this decides whether that person may. A request
 * that is applied, rejected, expired or failed can never be decided again, and
 * the grantee can never decide their own access.
 */
export function decideGrantRequest(
  input: {
    readonly requestId: string;
    readonly decision: GrantDecision;
    readonly actor: VerifiedActor;
    /**
     * The contact the answered prompt was delivered to, as the adapter recorded it. An answer
     * counts only when the verified approver is that very contact: a prompt sent to one person
     * is not answered by another, even another admin. Required: an adapter with no recorded
     * delivery for the answer passes an empty string, which matches nobody.
     */
    readonly deliveredTo: string;
  },
  dependencies: GrantRequestServiceDependencies = defaultDependencies,
): GrantDecisionResult {
  const now = dependencies.now();
  const record = getGrantRequest(input.requestId);
  if (!record) return { kind: "refused", reason: "not_found" };
  const gate = actorCanGrantRequestedPermission({
    channel: input.actor.channel,
    ...(input.actor.accountId ? { accountId: input.actor.accountId } : {}),
    ...(input.actor.instanceId ? { instanceId: input.actor.instanceId } : {}),
    senderId: input.actor.senderId,
    ...(input.actor.senderAliases?.length ? { senderAliases: input.actor.senderAliases } : {}),
    permission: FULL_ACCESS_CAPABILITY.permission,
    objectType: FULL_ACCESS_CAPABILITY.objectType,
    objectId: FULL_ACCESS_CAPABILITY.objectId,
  });
  if (gate.reason === "missing_actor" || gate.reason === "unresolved_identity") {
    return { kind: "refused", reason: "unknown_actor", request: record };
  }
  if (!gate.allowed || gate.subjectType !== "contact" || !gate.subjectId) {
    return { kind: "refused", reason: "not_grantor", request: record };
  }
  const approverContactId = gate.subjectId;
  if (isContactChatGrantPlan(record.plan) && approverContactId === record.plan.contactId) {
    return { kind: "refused", reason: "grantee_cannot_decide", request: record };
  }
  // Only people the request was offered to may answer it, and only through the prompt that was sent to them.
  if (!record.grantorContactIds.includes(approverContactId)) {
    return { kind: "refused", reason: "not_grantor", request: record };
  }
  if (input.deliveredTo !== approverContactId) {
    return { kind: "refused", reason: "not_grantor", request: record };
  }
  // A plan that widens an agent is decided by the owner as they are NOW: a contact who lost the
  // owner tag (or was blocked) since the request was offered no longer decides it.
  if (planNeedsOwner(record.plan) && !ownerContactIds().has(approverContactId)) {
    return { kind: "refused", reason: "not_grantor", request: record };
  }

  // Terminal states are only told to a verified, offered approver: a stranger who quotes an old
  // prompt learns nothing and triggers nothing.
  if (record.status === "expired" || (record.status === "pending" && record.expiresAt <= now)) {
    expireGrantRequests(now);
    return { kind: "refused", reason: "expired", request: getGrantRequest(record.id) ?? record };
  }
  if (record.status !== "pending") return { kind: "refused", reason: "already_decided", request: record };

  const claimed = claimGrantRequest({
    id: record.id,
    status: input.decision === "approve" ? "approved" : "rejected",
    decidedByContactId: approverContactId,
    decidedVia: input.actor.channel,
    ...(input.decision === "reject" ? { reason: "rejected" } : {}),
    now,
  });
  if (!claimed) {
    // Lost the single-use claim, or ran out of time between the read and the write.
    const current = getGrantRequest(record.id) ?? record;
    return {
      kind: "refused",
      reason: current.status === "expired" ? "expired" : "already_decided",
      request: current,
    };
  }

  const request = claimed.status === "approved" ? applyApproved(claimed, input.actor, approverContactId, now) : claimed;
  void dependencies
    .emit?.("ravi.permissions.grant_request.decided", {
      requestId: request.id,
      status: request.status,
      outcome: request.outcome,
      decidedByContactId: request.decidedByContactId,
      decidedVia: request.decidedVia,
    })
    ?.catch((error: unknown) => {
      log.warn("Grant request decision could not be announced", {
        requestId: request.id,
        error: error instanceof Error ? error.message : String(error),
      });
    });
  return { kind: "decided", request };
}

function applyApproved(
  request: GrantRequestRecord,
  actor: VerifiedActor,
  approverContactId: string,
  now: number,
): GrantRequestRecord {
  const plan = request.plan;
  if (isOwnerDescribedPlan(plan)) return applyApprovedAppPlan(request, plan, actor, approverContactId, now);
  if (isAgentContactSandboxGrantPlan(plan)) {
    return applyApprovedContactSandboxPlan(request, plan, actor, approverContactId, now);
  }
  if (!isContactChatGrantPlan(plan)) return applyApprovedAgentPlan(request, plan, actor, approverContactId, now);
  let applied: ReturnType<typeof applyPermissionGrant> | null = null;
  let errorText: string | undefined;
  try {
    // The owner approved raising the executor from the profile it had when asked; a changed
    // executor (for example now chat-only, where a ceiling capability does nothing) is a new plan.
    if (plan.raiseExecutorCeiling === true) {
      const current = agentRuntimeProfileOf(plan.executorAgentId);
      if (current !== (plan.executorBeforeProfile ?? current)) {
        throw new Error(
          `Executor ${plan.executorAgentId} changed from ${plan.executorBeforeProfile} to ${current ?? "removed"} after the request; nothing was applied. Ask again.`,
        );
      }
      if (current === null) throw new Error(`Executor ${plan.executorAgentId} no longer exists; nothing was applied.`);
    }
    applied = applyPermissionGrant({
      intent: "full-access",
      scope: { type: "chat", chatId: plan.chatId },
      capability: FULL_ACCESS_CAPABILITY,
      contactId: plan.contactId,
      // The executor's own ceiling changes only when the approved plan says so (the owner approved it).
      ...(plan.raiseExecutorCeiling === true ? { agentId: plan.executorAgentId } : {}),
      actor: { channel: actor.channel, userId: actor.senderId, contactId: approverContactId },
      requestId: request.id,
      idempotencyKey: `grant-request:${request.id}`,
      createdBy: "permissions.request",
      now,
    });
  } catch (error) {
    errorText = error instanceof Error ? error.message : String(error);
    log.warn("Approved grant request could not be applied", { requestId: request.id, error: errorText });
  }

  emitPermissionGrantAudit({
    agentId: request.requester.agentId ?? "unknown",
    requestId: request.id,
    capability: "admin:system:*",
    intent: "full-access",
    scope: "chat",
    clicker: { channel: actor.channel, userId: actor.senderId, actorId: approverContactId },
    profile: applied?.profile ?? null,
    capabilities: [],
    agentCeiling: {
      agentId: plan.raiseExecutorCeiling === true ? plan.executorAgentId : null,
      ...(plan.raiseExecutorCeiling === true ? { beforeProfile: plan.executorBeforeProfile ?? null } : {}),
      changed:
        applied?.operations.some((operation) => operation.kind === "agent-ceiling" && operation.status === "applied") ??
        false,
    },
    changed: applied?.changed ?? false,
    replay: applied?.replay ?? false,
    applied: Boolean(applied),
    resolvedDenials: 0,
    operations: applied?.operations ?? [],
    ...(errorText ? { error: errorText } : {}),
    timestamp: new Date(now).toISOString(),
  });

  return (
    recordGrantRequestOutcome(request.id, applied ? "applied" : "failed", applied ? undefined : "failed") ?? request
  );
}

function applyApprovedAgentPlan(
  request: GrantRequestRecord,
  plan: Extract<GrantRequestPlan, { profile: "agent-full-access" }>,
  actor: VerifiedActor,
  approverContactId: string,
  now: number,
): GrantRequestRecord {
  let applied: ReturnType<typeof applyAgentFullAccessPlan> | null = null;
  let errorText: string | undefined;
  try {
    applied = applyAgentFullAccessPlan(request.id, plan);
  } catch (error) {
    errorText = error instanceof Error ? error.message : String(error);
    log.warn("Approved agent full-access request could not be applied", { requestId: request.id, error: errorText });
  }
  emitPermissionGrantAudit({
    agentId: request.requester.agentId ?? "unknown",
    requestId: request.id,
    capability: "admin:system:*",
    intent: "full-access",
    scope: "agent",
    clicker: { channel: actor.channel, userId: actor.senderId, actorId: approverContactId },
    profile: "full-access",
    capabilities: [],
    agentCeiling: { agentId: plan.agentId, changed: applied?.changed ?? false, beforeProfile: plan.beforeProfile },
    changed: applied?.changed ?? false,
    replay: false,
    applied: Boolean(applied),
    resolvedDenials: 0,
    operations: [],
    ...(errorText ? { error: errorText } : {}),
    timestamp: new Date(now).toISOString(),
  });
  return (
    recordGrantRequestOutcome(request.id, applied ? "applied" : "failed", applied ? undefined : "failed") ?? request
  );
}

function applyApprovedContactSandboxPlan(
  request: GrantRequestRecord,
  plan: Extract<GrantRequestPlan, { profile: "agent-contact-sandbox" }>,
  actor: VerifiedActor,
  approverContactId: string,
  now: number,
): GrantRequestRecord {
  let applied: ReturnType<typeof applyAgentContactSandboxPlan> | null = null;
  let errorText: string | undefined;
  try {
    applied = applyAgentContactSandboxPlan(request.id, plan);
  } catch (error) {
    errorText = error instanceof Error ? error.message : String(error);
    log.warn("Approved agent contact-sandbox request could not be applied", {
      requestId: request.id,
      error: errorText,
    });
  }
  emitPermissionGrantAudit({
    agentId: request.requester.agentId ?? "unknown",
    requestId: request.id,
    capability: "contact-sandbox:agent",
    intent: "contact-sandbox",
    scope: "agent",
    clicker: { channel: actor.channel, userId: actor.senderId, actorId: approverContactId },
    profile: null,
    capabilities: [],
    agentCeiling: {
      agentId: plan.agentId,
      changed: applied?.changed ?? false,
      beforeProfile: plan.beforeContactSandbox,
    },
    changed: applied?.changed ?? false,
    replay: false,
    applied: Boolean(applied),
    resolvedDenials: 0,
    operations: [],
    ...(errorText ? { error: errorText } : {}),
    timestamp: new Date(now).toISOString(),
  });
  return (
    recordGrantRequestOutcome(request.id, applied ? "applied" : "failed", applied ? undefined : "failed") ?? request
  );
}

function emitOwnerRequestAudit(
  request: GrantRequestRecord,
  plan: Extract<GrantRequestPlan, { profile: "app-trust" | "app-install" | "app-allow" | "owner-command" }>,
  actor: VerifiedActor,
  approverContactId: string,
  changed: boolean,
  errorText: string | undefined,
  at: number,
): void {
  emitPermissionGrantAudit({
    agentId: request.requester.agentId ?? "unknown",
    requestId: request.id,
    capability: ownerPlanCapability(plan),
    intent: plan.profile,
    scope: isOwnerCommandGrantPlan(plan) ? "owner-command" : "app",
    clicker: { channel: actor.channel, userId: actor.senderId, actorId: approverContactId },
    profile: null,
    capabilities: [],
    changed,
    replay: false,
    applied: errorText === undefined,
    resolvedDenials: 0,
    operations: [],
    ...(errorText ? { error: errorText } : {}),
    timestamp: new Date(at).toISOString(),
  });
}

/** Record the outcome of an approved command that ran in the background. Never throws. */
async function settleBackgroundOwnerCommand(
  request: GrantRequestRecord,
  plan: Extract<GrantRequestPlan, { profile: "owner-command" }>,
  actor: VerifiedActor,
  approverContactId: string,
  work: Promise<{ readonly changed: boolean; readonly note?: string }>,
): Promise<void> {
  let changed = false;
  let note: string | undefined;
  let errorText: string | undefined;
  try {
    const done = await work;
    changed = done.changed;
    note = done.note;
  } catch (error) {
    errorText = error instanceof Error ? error.message : String(error);
    log.warn("Approved owner command failed in the background", { requestId: request.id, error: errorText });
  }
  try {
    emitOwnerRequestAudit(request, plan, actor, approverContactId, changed, errorText, Date.now());
    settleBackgroundGrantRequest(
      request.id,
      errorText === undefined ? "applied" : "failed",
      (errorText ?? note)?.slice(0, 500),
    );
  } catch (error) {
    log.error("Could not record the outcome of an approved owner command", {
      requestId: request.id,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

function applyApprovedAppPlan(
  request: GrantRequestRecord,
  plan: Extract<GrantRequestPlan, { profile: "app-trust" | "app-install" | "app-allow" | "owner-command" }>,
  actor: VerifiedActor,
  approverContactId: string,
  now: number,
): GrantRequestRecord {
  let changed = false;
  let errorText: string | undefined;
  try {
    if (isOwnerCommandGrantPlan(plan)) {
      const result = ownerCommandDefinition(plan.command).apply(plan);
      if (result instanceof Promise) {
        // Background work: the approval stands now, marked with the process that runs it;
        // the outcome is recorded when it settles (or as interrupted if this process goes away).
        markGrantRequestRunning(request.id, process.pid, now, thisProcessStartedAt());
        void settleBackgroundOwnerCommand(request, plan, actor, approverContactId, result);
        return getGrantRequest(request.id) ?? request;
      }
      changed = result.changed;
    } else
      changed = isAppTrustGrantPlan(plan)
        ? applyAppTrustPlan(plan).changed
        : isAppAllowGrantPlan(plan)
          ? applyAppAllowPlan(plan).changed
          : applyAppInstallPlan(plan).changed;
  } catch (error) {
    errorText = error instanceof Error ? error.message : String(error);
    log.warn("Approved owner request could not be applied", { requestId: request.id, error: errorText });
  }
  emitOwnerRequestAudit(request, plan, actor, approverContactId, changed, errorText, now);
  return (
    recordGrantRequestOutcome(
      request.id,
      errorText === undefined ? "applied" : "failed",
      errorText === undefined ? undefined : "failed",
      errorText === undefined ? undefined : errorText.slice(0, 500),
    ) ?? request
  );
}

// ---------------------------------------------------------------------------
// Status
// ---------------------------------------------------------------------------

/** When this process started (ms since epoch). */
export function thisProcessStartedAt(): number {
  return Math.round(Date.now() - process.uptime() * 1000);
}

/**
 * When the process with this pid started, from its elapsed time in `ps`
 * (`[[dd-]hh:]mm:ss`, independent of the time zone), or null if it cannot be read.
 */
export function processStartedAt(pid: number): number | null {
  let output: string;
  try {
    output = execFileSync("ps", ["-o", "etime=", "-p", String(pid)], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 2000,
    }).trim();
  } catch {
    // no-cause: ps missing or the pid gone; the caller falls back to the pid check alone.
    return null;
  }
  const match = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(output);
  if (!match) return null;
  const [, days, hours, minutes, seconds] = match;
  const elapsed = ((Number(days ?? 0) * 24 + Number(hours ?? 0)) * 60 + Number(minutes)) * 60 + Number(seconds);
  return Date.now() - elapsed * 1000;
}

/** How far a process's start may differ from the recorded one and still be the same process. */
const PROCESS_START_TOLERANCE_MS = 3000;

/**
 * Is the process that ran the work still running on this host? A live pid whose
 * start time differs from the recorded one is another process that reused it.
 */
export function processIsAlive(pid: number, startedAt: number | null = null): boolean {
  try {
    process.kill(pid, 0);
  } catch (error) {
    // EPERM: it exists but belongs to someone else. Only "no such process" means it is gone.
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
  }
  if (startedAt === null) return true;
  const actual = processStartedAt(pid);
  return actual === null || Math.abs(actual - startedAt) <= PROCESS_START_TOLERANCE_MS;
}

/** Background work whose process stopped is marked failed ("interrupted"); run on every sweep and status read. */
export function reconcileInterruptedGrantRequests(
  isAlive: (pid: number, startedAt: number | null) => boolean = processIsAlive,
): GrantRequestRecord[] {
  return failInterruptedGrantRequests(isAlive);
}

export function getGrantRequestStatus(
  requestId: string,
  dependencies: GrantRequestServiceDependencies = defaultDependencies,
): { readonly request: GrantRequestRecord; readonly deliveries: readonly GrantRequestDelivery[] } | null {
  expireGrantRequests(dependencies.now());
  reconcileInterruptedGrantRequests();
  const request = getGrantRequest(requestId);
  return request ? { request, deliveries: listGrantRequestDeliveries(requestId) } : null;
}

/** Sweep used by the daemon runner so an unanswered request does not stay `pending` forever. */
export function sweepExpiredGrantRequests(
  dependencies: GrantRequestServiceDependencies = defaultDependencies,
): GrantRequestRecord[] {
  reconcileInterruptedGrantRequests();
  return expireGrantRequests(dependencies.now());
}

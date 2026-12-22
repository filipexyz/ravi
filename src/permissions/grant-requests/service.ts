import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { actorCanGrantRequestedPermission } from "../../approval/grantor.js";
import { logger } from "../../utils/logger.js";
import { applyPermissionGrant } from "../apply-grant.js";
import { installationOwnerContactIds } from "../source/owner-contacts.js";
import { askSnapshotSource } from "../source/snapshot-ask.js";
import { resolveContactChatOverlay } from "../contact-policy-permissions-provider.js";
import { emitPermissionGrantAudit } from "../denials.js";
import { materializeSubjectCapabilities } from "../provider-runtime.js";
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
  | "recently_rejected"
  /** The request this call sent closed (expired, or nobody it went to can decide it) before the call answered. */
  | "closed";

/**
 * Why nobody could be offered a request (`no_eligible_grantor`): the
 * installation has no owner, the only owners are the contact who would get the
 * access, or owners exist but no connected channel reaches them.
 */
export type NoEligibleGrantorCause = "no_owner" | "owner_is_grantee" | "owner_unreachable";

/**
 * Requests whose prompts are going out now, with the contacts not yet reached.
 * Adapters are registered only in the process that delivers, so this is the
 * whole truth for "still being delivered"; a process that dies mid-delivery
 * leaves nothing here, and a repeat then closes the request and offers again.
 */
const deliveringRequests = new Map<string, Set<string>>();

/**
 * Which request replaced which: set when a repeat closes an open request and
 * offers the plan again. The call that was still delivering the closed request
 * follows this chain to the request that took its place, never a lookup by plan
 * (another, unrelated request for the same plan must not be taken for it).
 */
const replacedBy = new Map<string, string>();

/** The stored cause of a request closed because none of its deliveries was confirmed (a transport failure). */
const NO_DELIVERY_CONFIRMED = "no delivery was confirmed";

export class GrantRequestError extends Error {
  constructor(
    readonly code: GrantRequestErrorCode,
    message: string,
    options?: {
      cause?: unknown;
      /** What to do next, for this exact cause. */
      readonly nextStep?: string;
      readonly grantorCause?: NoEligibleGrantorCause;
    },
  ) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.name = "GrantRequestError";
    this.nextStep = options?.nextStep;
    this.grantorCause = options?.grantorCause;
  }
  readonly nextStep?: string;
  readonly grantorCause?: NoEligibleGrantorCause;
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

let grantRequestClock: () => number = Date.now;

/** Drive the request clock from a test, through the real command path. Reset with no argument. */
export function setGrantRequestClockForTest(clock?: () => number): void {
  grantRequestClock = clock ?? Date.now;
}

const defaultDependencies: GrantRequestServiceDependencies = {
  now: () => grantRequestClock(),
  adapters: listGrantApprovalAdapters,
  ttlMs: GRANT_REQUEST_TTL_MS,
  rejectionCooldownMs: GRANT_REQUEST_REJECTION_COOLDOWN_MS,
};

// ---------------------------------------------------------------------------
// Grantors
// ---------------------------------------------------------------------------

/** The gate a contact must pass to approve full access, independent of channel. */
export function contactHoldsAdmin(contactId: string): boolean {
  return askSnapshotSource(materializeSubjectCapabilities("contact", contactId), [FULL_ACCESS_CAPABILITY]);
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
  return overlay.eligible && askSnapshotSource(overlay.capabilities, [FULL_ACCESS_CAPABILITY]);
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

/** The owners who can decide a request now: tagged owner, allowed, holding admin. */
function decidingOwnerContactIds(): Set<string> {
  const owners = new Set<string>();
  for (const contactId of installationOwnerContactIds()) {
    if (contactHoldsAdmin(contactId)) owners.add(contactId);
  }
  return owners;
}

/**
 * A request for an owner's own access is asked of nobody, even when the
 * installation has another owner: only the person who asked or the verified
 * operator is involved (owner decision, 04/12/2026), never a second person.
 */
function grantsAccessToAnOwner(plan: GrantRequestPlan, owners: ReadonlySet<string>): boolean {
  return isContactChatGrantPlan(plan) && owners.has(plan.contactId);
}

/**
 * Whether this contact may decide this plan now: a deciding owner, on a plan
 * that does not give an owner access. The grantee needs no check of its own:
 * a grantee who could decide is an owner, and then nobody decides.
 */
function canDecideNow(plan: GrantRequestPlan, contactId: string, owners: ReadonlySet<string>): boolean {
  return owners.has(contactId) && !grantsAccessToAnOwner(plan, owners);
}

/**
 * The installation owners that hold admin and that at least one adapter can
 * reach. Only the owner is ever asked, whatever the plan (owner decision,
 * 04/12/2026: no authorization reaches another person); another admin is never
 * a candidate. The grantee is never a candidate, and a request for an owner's
 * own access has no candidate at all, even with a second owner.
 */
function resolveGrantorTargets(
  plan: GrantRequestPlan,
  candidates: readonly GrantApprovalChannelAdapter[],
  owners: ReadonlySet<string> = decidingOwnerContactIds(),
) {
  const targets: GrantorTarget[] = [];
  if (grantsAccessToAnOwner(plan, owners)) return targets;
  for (const adapter of candidates) {
    for (const contact of adapter.listReachableContacts()) {
      if (canDecideNow(plan, contact.contactId, owners)) targets.push({ adapter, contact });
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
  const owners = decidingOwnerContactIds();
  const targets = resolveGrantorTargets(plan, channelAdapters, owners);
  if (targets.length === 0) throw noEligibleGrantorError(plan, owners);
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

function planSubject(plan: GrantRequestPlan): string {
  if (isOwnerCommandGrantPlan(plan)) return `Running ${plan.command} from a turn`;
  if (isAppGrantPlan(plan)) return "Installing, updating, rolling back, trusting or showing an app to an agent";
  if (isContactChatGrantPlan(plan)) return "Giving a contact access";
  if (isAgentContactSandboxGrantPlan(plan)) return "Running an agent's contacts in its own sandbox";
  return "Widening an agent";
}

function noEligibleGrantorError(plan: GrantRequestPlan, owners: ReadonlySet<string>): GrantRequestError {
  const subject = planSubject(plan);
  if (owners.size === 0) {
    return new GrantRequestError(
      "no_eligible_grantor",
      `${subject} is approved only by the installation owner, and this installation has no owner (a contact tagged as owner, allowed, holding admin). No other admin is asked, so nobody was asked.`,
      {
        grantorCause: "no_owner",
        nextStep:
          "Nothing was requested. The operator makes the owner first, from a terminal on the host: `ravi owner claim --execute` (see the owner-claim runbook). Then ask again.",
      },
    );
  }
  if (grantsAccessToAnOwner(plan, owners)) {
    return new GrantRequestError(
      "no_eligible_grantor",
      `${subject} is approved only by the installation owner, and the contact who would get it is an owner: nobody approves an owner's own access, not even another owner. Nobody was asked.`,
      {
        grantorCause: "owner_is_grantee",
        nextStep:
          "Nothing was requested. The owner makes this change themself, from a terminal on the host; no chat approval exists for an owner's own access.",
      },
    );
  }
  return new GrantRequestError(
    "no_eligible_grantor",
    `${subject} is approved only by the installation owner, and no connected channel reaches an owner in a direct chat. No other admin is asked, so nobody was asked.`,
    {
      grantorCause: "owner_unreachable",
      nextStep:
        "Nothing was requested. Link a direct chat of the owner, on a channel connected to this runtime, to the owner's contact, then ask again.",
    },
  );
}

/**
 * The state a request call answers with: what is stored, never `pending` for a
 * request the owner already decided while its prompts went out. A closed
 * (failed or expired) request never reaches a caller as a result: the call
 * answers with its replacement or fails.
 */
export function grantRequestCallStatus(request: GrantRequestRecord): "pending" | "approved" | "rejected" {
  return request.status === "approved" || request.status === "rejected" ? request.status : "pending";
}

/** What the caller is told to do next, by that state. */
export function grantRequestCallHint(
  result: { readonly request: GrantRequestRecord; readonly deliveries: readonly unknown[] },
  pendingHint: string,
): string {
  const request = result.request;
  const status = grantRequestCallStatus(request);
  if (status === "pending" && result.deliveries.length === 0) {
    return `The request is still being sent to the owner; nothing is granted until they approve. Check with: ravi permissions request-status ${request.id}`;
  }
  if (status === "pending") return pendingHint;
  const via = request.decidedVia ? ` on ${request.decidedVia}` : "";
  return status === "approved"
    ? `The owner already approved it${via} while the prompts went out. Check what was applied with: ravi permissions request-status ${request.id}`
    : `The owner already rejected it${via} while the prompts went out. Nothing is granted. Check with: ravi permissions request-status ${request.id}`;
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

  const owners = decidingOwnerContactIds();
  let superseded: string | null = null;
  const open = findOpenGrantRequest(input.plan, now);
  if (open) {
    // Reused only while a prompt that went out is in the hands of someone who can decide it now.
    // Offered is not enough: an owner whose delivery failed has no prompt, and an approver who lost
    // the owner tag (or is now the grantee's fellow owner) can no longer answer it.
    const live = listGrantRequestDeliveries(open.id).filter((delivery) =>
      canDecideNow(open.plan, delivery.contactId, owners),
    );
    // A prompt still on its way to someone who can decide it now counts too: the same request, nothing
    // reported as delivered. A prompt on its way only to people who can no longer decide does not.
    const goingOut = [...(deliveringRequests.get(open.id) ?? [])].some((contactId) =>
      canDecideNow(open.plan, contactId, owners),
    );
    if (live.length > 0 || goingOut) return { request: open, deliveries: live, reused: true };
    if (failGrantRequest(open.id, "no prompt it sent is with someone who can still decide it", now)) {
      superseded = open.id;
    }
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
  const targets = resolveGrantorTargets(input.plan, channelAdapters, owners);
  if (targets.length === 0) throw noEligibleGrantorError(input.plan, owners);

  const grantorContactIds = [...new Set(targets.map((target) => target.contact.contactId))];
  const request = createGrantRequest({
    id: `pgr_${randomUUID()}`,
    plan: input.plan,
    requester: input.requester,
    grantorContactIds,
    createdAt: now,
    expiresAt: now + dependencies.ttlMs,
  });
  if (superseded) replacedBy.set(superseded, request.id);

  const failures: string[] = [];
  // A target skipped because its person can no longer decide is not a transport failure.
  let skippedForEligibility = false;
  const pendingContacts = new Set(grantorContactIds);
  deliveringRequests.set(request.id, pendingContacts);
  try {
    for (const [index, target] of targets.entries()) {
      // Only a request still pending, and not past its window, sends another prompt: a repeat may have
      // closed it, the owner may have decided it, or it may have expired while earlier prompts went out.
      expireGrantRequests(dependencies.now());
      if (getGrantRequest(request.id)?.status !== "pending") break;
      // Who may decide is read again before every prompt: an earlier send may have waited long
      // enough for this person to lose the owner tag (or for the grantee to become an owner).
      if (!canDecideNow(request.plan, target.contact.contactId, decidingOwnerContactIds())) {
        skippedForEligibility = true;
        failures.push(`${target.adapter.channel}: ${target.contact.contactId} can no longer decide this request`);
        if (!targets.slice(index + 1).some((next) => next.contact.contactId === target.contact.contactId)) {
          pendingContacts.delete(target.contact.contactId);
        }
        continue;
      }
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
      // This contact is settled once none of its remaining targets is still to be tried.
      const contactId = target.contact.contactId;
      if (!targets.slice(index + 1).some((next) => next.contact.contactId === contactId)) {
        pendingContacts.delete(contactId);
      }
    }
  } finally {
    deliveringRequests.delete(request.id);
  }

  return answerFromStore(request.id, input.plan, false, failures, dependencies, new Set(), skippedForEligibility);
}

/**
 * A request moves once, out of `pending`, by a compare-and-set in the store:
 * `pending → approved | rejected` (`claimGrantRequest`), `pending → expired`
 * (`expireGrantRequests`), `pending → failed` (`failGrantRequest`, a closed
 * request). Whatever a call did, it answers with the state stored after its
 * prompts went out:
 * - `approved` or `rejected`: that decision, whoever is owner now;
 * - `pending`: only while a prompt that went out, or one still going out, is
 *   with someone who can decide it now; otherwise it is closed here;
 * - closed (`failed` or `expired`): the request that replaced it, if that one
 *   holds by the same test, or an error that names the stored state and cause.
 */
function answerFromStore(
  requestId: string,
  plan: GrantRequestPlan,
  reused: boolean,
  failures: readonly string[],
  dependencies: GrantRequestServiceDependencies,
  followed: ReadonlySet<string> = new Set(),
  skippedForEligibility = false,
): RequestGrantResult {
  expireGrantRequests(dependencies.now());
  let current = getGrantRequest(requestId);
  if (!current) throw new GrantRequestError("closed", `Request ${requestId} is gone; nothing is pending.`);
  const recorded = listGrantRequestDeliveries(requestId);
  if (current.status === "pending") {
    const owners = decidingOwnerContactIds();
    const requestPlan = current.plan;
    const live = recorded.filter((delivery) => canDecideNow(requestPlan, delivery.contactId, owners));
    const goingOut = [...(deliveringRequests.get(requestId) ?? [])].some((contactId) =>
      canDecideNow(requestPlan, contactId, owners),
    );
    if (live.length > 0 || goingOut) return { request: current, deliveries: live, reused };
    // A transport failure only when nothing went out, nothing is still going out, and no target was
    // skipped because its person lost the right to decide; otherwise the people it went to cannot decide.
    const stillGoingOut = (deliveringRequests.get(requestId)?.size ?? 0) > 0;
    const cause =
      recorded.length === 0 && !stillGoingOut && !skippedForEligibility
        ? NO_DELIVERY_CONFIRMED
        : "nobody it was sent to can still decide it";
    failGrantRequest(requestId, cause, dependencies.now());
    // Lost to a concurrent decision, expiry or close: read what won.
    current = getGrantRequest(requestId) ?? current;
  }
  if (current.status === "approved" || current.status === "rejected") {
    return { request: current, deliveries: recorded, reused };
  }
  // Closed: the request that replaced it, followed to its own stored state, is the answer.
  const next = replacedBy.get(requestId);
  if (next && !followed.has(next)) {
    return answerFromStore(next, plan, true, [], dependencies, new Set([...followed, requestId]));
  }
  // The answer comes from the stored cause, whoever closed it: a transport failure is reported as one
  // (retryable), with this call's failures when they are the ones that closed it; any other close (a
  // repeat, a lost owner, an expiry, a failed apply) is reported as closed.
  throw closedRequestError(current, followed.size === 0 ? failures : []);
}

function closedRequestError(request: GrantRequestRecord, localFailures: readonly string[]): GrantRequestError {
  if (request.status === "failed" && !request.decidedByContactId && request.reason === NO_DELIVERY_CONFIRMED) {
    const detail = localFailures.length > 0 ? localFailures.join("; ") : "the channel did not confirm it";
    return new GrantRequestError(
      "undeliverable",
      `The owner exists but no delivery was confirmed (${detail}); request ${request.id} is closed.`,
      {
        nextStep:
          "The request is closed. Check the connection of the channel named in the error and the owner's direct chat on it, then ask again.",
      },
    );
  }
  if (request.status === "expired") {
    return new GrantRequestError(
      "closed",
      `Request ${request.id} expired before anyone decided it; nothing is pending and nothing was granted.`,
      { nextStep: "Ask again: the new request goes to the owner who can decide it now." },
    );
  }
  if (request.decidedByContactId) {
    // Approved by the owner, then the apply failed (the plan moved since it was asked).
    const via = request.decidedVia ? ` on ${request.decidedVia}` : "";
    return new GrantRequestError(
      "closed",
      `The owner approved request ${request.id}${via}, but applying it failed (${request.reason ?? "no detail"}); nothing was granted.`,
      { nextStep: "Read the reason: if what the plan changes moved since it was asked, ask again for what it is now." },
    );
  }
  return new GrantRequestError(
    "closed",
    `Request ${request.id} was closed (${request.reason ?? request.status}): whoever it went to can no longer decide it. Nothing is pending and nothing was granted.`,
    {
      nextStep:
        "Ask again: Ravi offers it to the owner who can decide it now, and says what to link if no owner can be reached.",
    },
  );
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
  // Every request is decided by the owner as they are NOW: a contact who lost the owner tag (or was
  // blocked) since the request was offered no longer decides it, and another admin never does.
  if (!canDecideNow(record.plan, approverContactId, decidingOwnerContactIds())) {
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

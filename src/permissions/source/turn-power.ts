// What a turn is issued, derived in the permission source (PR 1b-0c): the agent identity's capabilities in the
// compartment, the sender's chat grants as the actor branch (or the lifted overlay), the owner authority, the relay
// narrowing, the observation grants and the break-glass the person does not hold, together with the metadata the issuer
// records next to them, so the metadata can never disagree with the capabilities. Moved from the runtime without a
// change of logic: the runtime resolves what only it can (the prompt, the surface, the stored overlay, the relay caller)
// and hands it in; everything that decides is here. The relay caller is handed in as a thunk because it reads the store
// and a credential, and is read at the same point as before, after the agent identity is materialized.

import { getContactDetails } from "../../contacts.js";
import type { ContextCapability } from "../../router/router-db.js";
import {
  AGENT_IDENTITY_AUTHORITY_MODE,
  AGENT_IDENTITY_AUTHORITY_RESOLVER,
  AGENT_IDENTITY_SUBJECT_TYPE,
  buildAgentIdentitySubjectId,
  type AgentIdentityCompartment,
} from "../agent-identity-permissions-provider.js";
import { breakGlassDeniesForContact, dedupeBreakGlassDenies } from "../actor-break-glass.js";
import {
  formatContactGrantScope,
  materializeContactPolicyCapabilities,
  USER_OVERLAY_AUTHORIZATION_MODE,
  type ContactChatOverlay,
} from "../contact-policy-permissions-provider.js";
import {
  buildEffectiveCapabilities,
  capabilitySetCovers,
  hasAnyCapability,
  type AuthorityPrincipal,
} from "../delegation.js";
import { normalizePermissionTag } from "../permission-tags.js";
import { materializeSubjectCapabilities } from "../provider-runtime.js";
import { OWNER_PERMISSION_TAG } from "./block-policy.js";
import { contactPowerCoversAgent, type RelayCaller } from "./relay-caller.js";

/** What the runtime resolves of a turn before asking what it is issued. */
export interface TurnPowerInput {
  agentId: string;
  /** The executor's capabilities: the agent's snapshot and, in a task turn, its task-self grants. */
  capabilities: ContextCapability[];
  /** The grants an observation rule gave this turn, already parsed; empty when it is not an observation turn. */
  observationCapabilities: ContextCapability[];
  /** Where the agent identity is compartmentalized for this turn: the chat, the DM, the automation or the workspace. */
  compartment: AgentIdentityCompartment;
  actorPrincipal: AuthorityPrincipal | null;
  actorResolution: "resolved" | "missing_contact" | "not_applicable";
  /** Host-set, see `isDirectHumanTurn`; absent (the safe default) for every other caller. */
  directHumanTurn?: boolean;
  surfacePrincipal: AuthorityPrincipal | null;
  actorDisplayName?: string;
  surfaceDisplayName?: string;
  consoleBinding?: { consoleUserId?: string; consoleOrgId?: string };
  contactOverlay?: ContactChatOverlay | null;
  /** The caller a relayed turn borrows from; read once, at the point the derivation needs it. */
  relayCaller: () => RelayCaller;
}

export interface TurnPower {
  capabilities: ContextCapability[];
  metadata: Record<string, unknown>;
  /** The agent identity's own capabilities in this compartment: the ceiling a person's power is cut by. */
  agentIdentityCapabilities: ContextCapability[];
}

export function deriveTurnPower(options: TurnPowerInput): TurnPower {
  const observationCapabilities = options.observationCapabilities;
  const compartment = options.compartment;
  const agentIdentitySubjectId = buildAgentIdentitySubjectId(options.agentId, compartment);
  const agentIdentityPrincipal = {
    subjectType: AGENT_IDENTITY_SUBJECT_TYPE,
    subjectId: agentIdentitySubjectId,
  };
  const shouldMaterializeIdentity = options.actorResolution !== "missing_contact";
  const agentIdentityCapabilities = shouldMaterializeIdentity
    ? materializeSubjectCapabilities(AGENT_IDENTITY_SUBJECT_TYPE, agentIdentitySubjectId, {
        executorAgentId: options.agentId,
        executorCapabilities: options.capabilities,
        compartmentType: compartment.type,
        compartmentId: compartment.id,
        authorityModel: AGENT_IDENTITY_AUTHORITY_MODE,
      })
    : [];
  const taskSelfCapabilityCount = countTaskSelfCapabilities(options.capabilities);
  const taskSelfTaskId = resolveTaskSelfTaskId(options.capabilities);
  const taskSelfCapabilities = options.capabilities.filter(isTaskSelfCapability);
  // What the agent identity holds on this turn through an actor branch, before any relay or
  // observation narrowing; with no branch, the agent identity is its own actor. The relay stamp
  // compares against it.
  const authorityThrough = (actorCapabilities?: ContextCapability[]): ContextCapability[] =>
    buildEffectiveCapabilities({
      agentCapabilities: agentIdentityCapabilities,
      actorCapabilities: actorCapabilities ?? agentIdentityCapabilities,
      ...(actorCapabilities ? { actorOverrideCapabilities: taskSelfCapabilities } : {}),
    });
  // In a chat governed by contact grants the sender's chat caps replace the
  // agent identity as the actor branch: agent_ceiling ∩ contact_chat_caps,
  // unless the sender's own power holds full access (`contactPowerCoversAgent`).
  const governingOverlay = shouldMaterializeIdentity && options.contactOverlay?.active ? options.contactOverlay : null;
  const overlayLifted = governingOverlay !== null && contactPowerCoversAgent(governingOverlay);
  const userOverlay = overlayLifted ? null : governingOverlay;
  const relayCaller = options.relayCaller();
  const relayNarrowing = relayCaller.narrowing;
  const turnCapabilities =
    relayNarrowing ?? (hasAnyCapability(observationCapabilities) ? observationCapabilities : undefined);
  // Owner authority (`permissions/owner-authority`): the installation's verified owner acts with
  // their own power, not with the agent's ceiling. Same for a relay whose caller
  // was such a person acting unrestricted. Anyone else keeps the agent ∩ person rule.
  const ownerAuthorityContactId = resolveOwnerAuthorityContact({
    actorPrincipal: options.actorPrincipal,
    actorResolution: options.actorResolution,
    chatNarrowsActor: userOverlay !== null,
    relayCaller,
  });
  // The agent's own `deny_*` are part of its ceiling, which the owner is not under: kept, any of them
  // would drop the owner's admin from the snapshot (Devin on #1029). The owner's own denies stay.
  const ownerAuthority = ownerAuthorityContactId
    ? [
        ...materializeContactPolicyCapabilities(ownerAuthorityContactId),
        ...agentIdentityCapabilities.filter((capability) => !capability.permission.startsWith("deny_")),
      ]
    : null;
  const effectiveCapabilities = buildEffectiveCapabilities({
    agentCapabilities: ownerAuthority ?? agentIdentityCapabilities,
    actorCapabilities: ownerAuthority ?? (userOverlay ? userOverlay.capabilities : agentIdentityCapabilities),
    ...(userOverlay && !ownerAuthority ? { actorOverrideCapabilities: taskSelfCapabilities } : {}),
    turnCapabilities,
  });

  // The stamp says the relay narrows lineage, not power. A caller whose ceiling does not cover the
  // target agent's own authority (a plain contact relaying to a full-access agent) reduces it: held.
  const relayReducesAgent =
    Boolean(relayNarrowing) && !capabilitySetCovers(effectiveCapabilities, authorityThrough(userOverlay?.capabilities));

  // A person's turn in a chat with no contact grants (or with a lifted overlay):
  // everything of the agent except break-glass the person does not hold.
  // Autonomous turns are unchanged.
  const breakGlassDenies = dedupeBreakGlassDenies([
    ...(!userOverlay && options.actorPrincipal?.subjectType === "contact"
      ? breakGlassDeniesForContact(effectiveCapabilities, options.actorPrincipal.subjectId)
      : []),
    ...(relayCaller.breakGlassDenies ?? []),
  ]);
  const turnScopedCapabilities =
    breakGlassDenies.length > 0 ? [...effectiveCapabilities, ...breakGlassDenies] : effectiveCapabilities;

  return {
    capabilities: turnScopedCapabilities,
    agentIdentityCapabilities,
    metadata: {
      authorityMode: AGENT_IDENTITY_AUTHORITY_MODE,
      authorityResolver: AGENT_IDENTITY_AUTHORITY_RESOLVER,
      executorAgentId: options.agentId,
      actorPrincipal: options.actorPrincipal ? formatPrincipal(options.actorPrincipal) : "unknown",
      actorResolution: options.actorResolution,
      ...(options.directHumanTurn ? { directHumanTurn: true } : {}),
      actorAuthorizationMode: userOverlay
        ? USER_OVERLAY_AUTHORIZATION_MODE
        : options.actorResolution === "not_applicable"
          ? "not-applicable"
          : "invoke-only",
      ...(options.contactOverlay
        ? buildUserOverlayMetadata(
            options.contactOverlay,
            userOverlay ? "active" : overlayLifted ? "lifted" : "inactive",
          )
        : {}),
      ...(options.actorDisplayName ? { actorDisplayName: options.actorDisplayName } : {}),
      ...(options.surfacePrincipal ? { surfacePrincipal: formatPrincipal(options.surfacePrincipal) } : {}),
      ...(options.surfaceDisplayName ? { surfaceDisplayName: options.surfaceDisplayName } : {}),
      surfaceAuthorizationMode: "compartment",
      agentIdentityPrincipal: formatPrincipal(agentIdentityPrincipal),
      agentIdentityCompartment: `${compartment.type}:${compartment.id}`,
      agentIdentityCapabilityCount: agentIdentityCapabilities.length,
      ...(breakGlassDenies.length > 0
        ? {
            actorBreakGlassWithheld: breakGlassDenies.map(
              (deny) => `${deny.permission.slice("deny_".length)}:${deny.objectType}:${deny.objectId}`,
            ),
          }
        : {}),
      ...(taskSelfCapabilityCount > 0 ? { taskSelfCapabilityCount } : {}),
      ...(taskSelfTaskId ? { taskSelfTaskId } : {}),
      actorCapabilityCount: userOverlay ? userOverlay.capabilities.length : 0,
      surfaceCapabilityCount: 0,
      turnCapabilityCount: turnCapabilities?.length ?? 0,
      ...(turnCapabilities && turnCapabilities.length > 0 ? { turnCapabilities } : {}),
      ...(ownerAuthorityContactId ? { ownerAuthority: `contact:${ownerAuthorityContactId}` } : {}),
      ...(relayNarrowing ? { relayNarrowing: true } : {}),
      ...(relayNarrowing && relayCaller.unrestricted && !relayReducesAgent ? { relayCallerUnrestricted: true } : {}),
      ...(relayCaller.contactId ? { relayCallerContactId: relayCaller.contactId } : {}),
      effectiveCapabilityCount: effectiveCapabilities.length,
      ...(options.consoleBinding?.consoleUserId ? { consoleUserId: options.consoleBinding.consoleUserId } : {}),
      ...(options.consoleBinding?.consoleOrgId ? { consoleOrgId: options.consoleBinding.consoleOrgId } : {}),
    },
  };
}

/**
 * The contact whose own authority this turn carries, or null. A person holds owner authority when
 * their identity resolved, they carry the installation owner's global `permission-owner` tag (never
 * a chat grant, never `admin`/`superadmin`), and nothing in this chat narrows them (a chat `deny_*` keeps the overlay). A
 * relay carries it when its caller acted unrestricted for such a person. The owner's own power is
 * re-read now, so an untag or `permissions deny` takes effect on the next turn.
 */
function resolveOwnerAuthorityContact(input: {
  actorPrincipal: AuthorityPrincipal | null;
  actorResolution: "resolved" | "missing_contact" | "not_applicable";
  chatNarrowsActor: boolean;
  relayCaller: {
    contactId?: string;
    unrestricted?: boolean;
    narrowing?: ContextCapability[];
    ownerContactId?: string;
  };
}): string | null {
  // The installation's owner only: the global `permission-owner` tag. `admin`/`superadmin` are other
  // people's full access and keep the agent ∩ person rule.
  const holdsFullAccess = (contactId: string): boolean => {
    const policy = getContactDetails(contactId)?.policy;
    if (!policy || policy.status !== "allowed" || policy.optOut) return false;
    return policy.tags.some((tag) => normalizePermissionTag(tag) === OWNER_PERMISSION_TAG);
  };
  // A chat that narrows this turn's actor keeps its overlay, relayed or not.
  if (input.chatNarrowsActor) return null;
  if (input.relayCaller.narrowing !== undefined || input.relayCaller.contactId) {
    // A relay lends owner authority only when the producing turn carried it (never a person
    // credential: a paired device or a call), that turn was not held (not narrowed at all, or narrowed
    // only as a verified handoff of someone holding the agent's whole authority), and the owner still is.
    const caller = input.relayCaller.ownerContactId;
    const callerNotHeld = input.relayCaller.narrowing === undefined || input.relayCaller.unrestricted === true;
    return caller && callerNotHeld && holdsFullAccess(caller) ? caller : null;
  }
  if (input.actorPrincipal?.subjectType !== "contact" || input.actorResolution !== "resolved") return null;
  return holdsFullAccess(input.actorPrincipal.subjectId) ? input.actorPrincipal.subjectId : null;
}

function buildUserOverlayMetadata(
  overlay: ContactChatOverlay,
  state: "active" | "inactive" | "lifted",
): Record<string, unknown> {
  return {
    userOverlay: state,
    userOverlayChat: `chat:${overlay.scope.chatId}`,
    ...(overlay.scope.threadChatId ? { userOverlayThreadChat: `chat:${overlay.scope.threadChatId}` } : {}),
    ...(state === "active" && !overlay.eligible ? { userOverlayEligible: false } : {}),
    // A lifted overlay rests on the same grants: revoking one (`permissions deny`) or narrowing its
    // profile revokes the live turn, as it does an applied overlay. The grants' owner is recorded
    // too: a cron run acts as `automation:cron:<id>`, so revocation finds it by the owner.
    ...(state !== "inactive"
      ? {
          userOverlayContact: `contact:${overlay.contactId}`,
          userOverlayGrants: overlay.grants.map((grant) => `${grant.profile}@${formatContactGrantScope(grant.scope)}`),
        }
      : {}),
  };
}

function countTaskSelfCapabilities(capabilities: ContextCapability[]): number {
  return capabilities.filter(isTaskSelfCapability).length;
}

function resolveTaskSelfTaskId(capabilities: ContextCapability[]): string | undefined {
  return capabilities.find(isTaskSelfCapability)?.objectId;
}

function isTaskSelfCapability(capability: ContextCapability): boolean {
  return capability.source?.startsWith("task-runtime:self:") === true;
}

function formatPrincipal(principal: AuthorityPrincipal): string {
  return `${principal.subjectType}:${principal.subjectId}`;
}

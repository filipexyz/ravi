import { getAccountForAgent, type AgentConfig } from "../router/index.js";
import { getContactDetails } from "../contacts.js";
import { logger } from "../utils/logger.js";
import { approvalOrigin, readApprovalSourceHint } from "./context-source.js";
import { resolveBridgeInvocation } from "../bridge/authority.js";
import { assertBridgeProvider, isBridgeSessionRef } from "../bridge/isolation.js";
import {
  dbGetContext,
  dbGetAgent,
  dbGetSessionDefaultChatId,
  dbRenewActiveContext,
  dbUpdateContextCapabilities,
  dbUpdateContextRuntimeState,
  type ContextCapability,
  type ContextRecord,
  type ContextSource,
} from "../router/router-db.js";
import {
  buildEffectiveCapabilities,
  capabilitySetCovers,
  DENY_RELATION_PREFIX,
  hasAnyCapability,
  TURN_SCOPED_AUTHORITY_KIND,
  type AuthorityPrincipal,
} from "../permissions/delegation.js";
import {
  AGENT_IDENTITY_AUTHORITY_MODE,
  AGENT_IDENTITY_AUTHORITY_RESOLVER,
  AGENT_IDENTITY_SUBJECT_TYPE,
  buildAgentIdentitySubjectId,
  type AgentIdentityCompartment,
} from "../permissions/agent-identity-permissions-provider.js";
import {
  formatContactGrantScope,
  materializeContactPolicyCapabilities,
  resolveContactChatOverlay,
  USER_OVERLAY_AUTHORIZATION_MODE,
  type ContactChatOverlay,
} from "../permissions/contact-policy-permissions-provider.js";
import { canWithCapabilities } from "../permissions/capability-snapshot.js";
import { normalizePermissionTag } from "../permissions/permission-tags.js";

const OWNER_PERMISSION_TAG = "permission-owner";
import { materializeSubjectCapabilities } from "../permissions/provider-runtime.js";
import {
  isRelayHeldBelowAgent,
  isTurnHeldBelowAgent,
  RAVI_TURN_HELD_BELOW_AGENT_ENV,
  RAVI_TURN_OWNER_AUTHORITY_ENV,
} from "../permissions/actor-limit.js";
import {
  breakGlassDeniesForContact,
  dedupeBreakGlassDenies,
  isActorBreakGlassDeny,
} from "../permissions/actor-break-glass.js";
import { consoleIdentityFromBinding, readActorBindingForActiveLogin } from "../cloud-auth/actor-bindings.js";
import { dbResolveActiveTaskBindingForSession } from "../tasks/task-db.js";
import type { TaskRuntimeResolution } from "../tasks/types.js";
import { buildRuntimeEnv, buildTaskRuntimeEnv } from "./host-env.js";
import type { RuntimeMessageTarget } from "./host-session.js";
import type { MessageActorMetadata, RuntimeLaunchPrompt, RuntimeTurnOriginMetadata } from "./message-types.js";
import {
  createRuntimeContext,
  DEFAULT_DERIVED_CONTEXT_TTL_MS,
  revokeAgentRuntimeContextsForSession,
  revokeRuntimeContext,
  snapshotAgentCapabilities,
} from "./runtime-context-store.js";
import { revokeRuntimeContextDependents } from "./context-registry.js";
import { holdTurnContextForLiveJobs } from "../jobs/continuation.js";
import type { RuntimeCapabilities, RuntimeProviderId } from "./types.js";
import { classifyTurnProvenance } from "./turn-provenance.js";
import { resolveRuntimeTurnOrigin } from "./turn-origin.js";
import { readCronRunAuthority } from "../cron/authority.js";
import { readTriggerRunAuthority } from "../triggers/authority.js";
import { TURN_REPLY_TARGET_METADATA_KEY, type TurnReplyTarget } from "./turn-reply-target.js";
import { isRuntimeContextLive } from "./context-liveness.js";
import { isWorkHandoff, resolveHumanRequestCaller } from "./human-request.js";
import { resolvePersonCredentialCaller } from "./person-credential.js";
import { MCP_CALL_ID_PATTERN } from "../mcp/calls-db.js";
import { getLocalPermissionSource } from "../permissions/source/local-default.js";

export interface RuntimeRequestContextOptions {
  dbSessionKey: string;
  sessionName: string;
  sessionCwd: string;
  agent: AgentConfig;
  prompt: RuntimeLaunchPrompt;
  runtimeProviderId: RuntimeProviderId;
  model: string;
  runtimeResolution: TaskRuntimeResolution;
  resolvedSource?: RuntimeMessageTarget;
  approvalSource?: RuntimeMessageTarget;
}

/** Host-owned lease: token use alone must never extend an invocation's authority. */
export function startActiveRuntimeRequestContextLease(
  options: RuntimeRequestContextOptions & {
    runtimeContext: ContextRecord;
    isActive: () => boolean;
    signal: AbortSignal;
    /**
     * Whether the abort is a newer message superseding this turn (not an
     * explicit stop). Only then is the revocation recorded as superseded.
     */
    abortedBySuccessor?: () => boolean;
  },
): () => void {
  const issued = structuredClone(options.runtimeContext);
  // Bridge credentials and delegated children have independent lifetimes.
  if (
    issued.kind !== TURN_SCOPED_AUTHORITY_KIND ||
    issued.metadata?.authorityMode !== AGENT_IDENTITY_AUTHORITY_MODE ||
    issued.metadata?.parentContextId ||
    issued.metadata?.bridgeTurnId
  )
    return () => {};
  const prompt = structuredClone(options.prompt);
  const resolvedSource = options.resolvedSource ? structuredClone(options.resolvedSource) : undefined;
  let stopped = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  const stop = (cascade = false, reason = "turn_context_completed") => {
    if (stopped) return;
    stopped = true;
    if (timer) clearInterval(timer);
    options.signal.removeEventListener("abort", onAbort);
    // Cached host services must stop authorizing even if persistence fails.
    if (options.runtimeContext.contextId === issued.contextId) options.runtimeContext.revokedAt = Date.now();
    try {
      const stored = dbGetContext(issued.contextId);
      if (!stored) return;
      // A detached job this turn registered is still running: the context is
      // held for it, an allowlist of reads and the job itself only (`jobs/continuation.ts`),
      // instead of revoked. What borrowed the turn's authority still ends here.
      if (holdTurnContextForLiveJobs(issued.contextId, reason)) {
        revokeRuntimeContextDependents(issued.contextId, { cascade, reason });
        return;
      }
      const revoked = revokeRuntimeContext(issued.contextId, { cascade, reason }).context;
      if (options.runtimeContext.contextId === issued.contextId)
        replaceRuntimeContextSnapshot(options.runtimeContext, revoked);
    } catch (error) {
      logger.child("runtime:context-lease").error("Failed to persist turn context revocation", {
        contextId: issued.contextId,
        error,
      });
    }
  };
  const onAbort = () =>
    stop(true, options.abortedBySuccessor?.() === true ? "turn_context_superseded" : "turn_context_aborted");
  const renew = () => {
    if (stopped) return;
    if (!options.isActive() || options.runtimeContext.contextId !== issued.contextId) {
      stop();
      return;
    }
    try {
      const stored = dbGetContext(issued.contextId);
      // Never revive an expired/revoked/deleted credential, including a revoke
      // racing the previous heartbeat. Rotation revokes only the captured id.
      if (!stored || !isRuntimeContextLive(stored) || !dbGetAgent(options.agent.id)) {
        stop(true, "turn_context_not_live");
        return;
      }
      const actor = issued.metadata?.actorPrincipal;
      const actorId = typeof actor === "string" && actor.startsWith("contact:") ? actor.slice(8) : undefined;
      const relayContact = issued.metadata?.relayCallerContactId;
      const contacts = [actorId, typeof relayContact === "string" ? relayContact : undefined];
      for (const contactId of contacts) {
        if (!contactId) continue;
        const contact = getContactDetails(contactId, { includeDuplicateCandidates: false });
        if (!contact || contact.policy?.status === "blocked" || contact.policy?.optOut) {
          stop(true, "turn_actor_no_longer_eligible");
          return;
        }
      }
      if (typeof actor === "string" && actor.startsWith("agent:") && !dbGetAgent(actor.slice(6))) {
        stop(true, "turn_actor_no_longer_eligible");
        return;
      }
      const current = deriveRuntimeContextForPrompt({
        agentId: options.agent.id,
        sessionKey: options.dbSessionKey,
        sessionName: options.sessionName,
        prompt,
        resolvedSource,
        capabilities: buildRuntimeContextCapabilities(options.agent.id, options.sessionName, prompt),
        metadata: issued.metadata ?? {},
      });
      const identityFields = ["actorPrincipal", "actorResolution", "actorAuthorizationMode", "agentIdentityPrincipal"];
      // An overlay turn whose overlay is lifted now (the contact gained full access mid-turn) gained
      // authority and lost none: it keeps its issued overlay snapshot, mode and holds until it ends,
      // and the lift applies from the next turn. The reverse (lifted, then the power is withdrawn)
      // still changes the mode and revokes.
      const liftedSinceIssued =
        issued.metadata?.actorAuthorizationMode === USER_OVERLAY_AUTHORIZATION_MODE &&
        current.metadata.userOverlay === "lifted";
      const sameIdentity = identityFields.every(
        (field) =>
          current.metadata[field] === issued.metadata?.[field] ||
          (field === "actorAuthorizationMode" && liftedSinceIssued),
      );
      // `deny_*` (a person held below break-glass) is never fed to the
      // intersection: a deny of the admin shortcut would erase every key.
      const positive = (capabilities: ContextCapability[]) =>
        capabilities.filter((capability) => !isActorBreakGlassDeny(capability));
      const retained = buildEffectiveCapabilities({
        agentCapabilities: positive(issued.capabilities),
        actorCapabilities: positive(current.capabilities),
      });
      const capabilityKeys = (capabilities: ContextCapability[]) =>
        [
          ...new Set(
            capabilities.map(({ permission, objectType, objectId }) => `${permission}:${objectType}:${objectId}`),
          ),
        ].sort();
      const retainedKeys = new Set(capabilityKeys(retained));
      // `deny_*` entries (a person held below break-glass) are not positive
      // authority: compare positive keys only. A deny the current authority
      // has and the issued one lacks is a reduction, so it revokes.
      const issuedPositive = positive(issued.capabilities);
      const issuedDenyKeys = new Set(capabilityKeys(issued.capabilities.filter(isActorBreakGlassDeny)));
      // A break-glass deny present now but absent from the issued context
      // revokes only if the issued positive capabilities allowed its target
      // (e.g. an owner losing the owner tag mid-turn). A new deny over a
      // target the issued turn could not reach (e.g. the agent promoted to
      // full-access mid-turn) is not a reduction and does not revoke; the
      // stored capabilities are never widened by renewal either way.
      const newDeny = current.capabilities.filter(isActorBreakGlassDeny).some((deny) => {
        const [key] = capabilityKeys([deny]);
        if (!key || issuedDenyKeys.has(key)) return false;
        const target = deny.permission.slice("deny_".length);
        return canWithCapabilities(issuedPositive, target, deny.objectType, deny.objectId);
      });
      if (!sameIdentity || newDeny || !capabilityKeys(issuedPositive).every((key) => retainedKeys.has(key))) {
        stop(true, "turn_authority_reduced");
        return;
      }
      // Atomic update checks liveness again. Capabilities, source and provenance
      // are unchanged; grants added mid-turn only apply on the next turn.
      const renewed = dbRenewActiveContext(issued.contextId, stored.expiresAt, DEFAULT_DERIVED_CONTEXT_TTL_MS);
      if (!renewed) {
        stop(true, "turn_context_not_live");
        return;
      }
      replaceRuntimeContextSnapshot(options.runtimeContext, renewed);
    } catch (error) {
      logger.child("runtime:context-lease").warn("Active turn authority revalidation failed", {
        contextId: issued.contextId,
        error,
      });
      stop(true, "turn_authority_revalidation_failed");
    }
  };
  options.signal.addEventListener("abort", onAbort, { once: true });
  if (options.signal.aborted) onAbort();
  // Relay narrowing carries historical caller snapshots. Their individual
  // grant revocation is not fully represented in relay lineage, so preserve
  // the original bounded lifetime until that authority can be revalidated.
  else if (issued.metadata?.relayNarrowing !== true) {
    timer = setInterval(renew, 60_000);
    timer.unref();
  }
  return () => stop();
}

export function buildRuntimeRequestContext(options: RuntimeRequestContextOptions) {
  const {
    dbSessionKey,
    sessionName,
    sessionCwd,
    agent,
    prompt,
    runtimeProviderId,
    model,
    runtimeResolution,
    resolvedSource,
    approvalSource,
  } = options;

  if (prompt._bridgeTurnId || isBridgeSessionRef(dbSessionKey)) assertBridgeProvider(runtimeProviderId);
  const capabilities = buildRuntimeContextCapabilities(agent.id, sessionName, prompt);
  // A fresh runtime launch owns the session's authority slot. Any turn-scoped
  // context still live here belongs to a runtime that is already gone: idle
  // eviction, model/settings restart, crash or daemon shutdown all tear the
  // session down without necessarily rotating its last context. Reclaiming it on
  // launch keeps the slot singleton instead of leaving the row to rot until TTL.
  // Children keep their own derived TTL, matching turn rotation's blast radius.
  revokeAgentRuntimeContextsForSession(dbSessionKey, {
    cascade: false,
    reason: "stale_turn_context_reclaimed",
  });
  const runtimeContext = createRuntimeContextForPrompt({
    agentId: agent.id,
    sessionKey: dbSessionKey,
    sessionName,
    prompt,
    resolvedSource,
    capabilities,
    metadata: buildRuntimeContextMetadata({
      sessionKey: dbSessionKey,
      prompt,
      resolvedSource,
      runtimeProviderId,
      model,
      runtimeResolution,
      approvalSource,
    }),
  });

  const toolContext = {
    contextId: runtimeContext.contextId,
    context: runtimeContext,
    sessionKey: dbSessionKey,
    sessionName,
    agentId: agent.id,
    source: resolvedSource,
  };

  return {
    runtimeContext,
    toolContext,
    raviEnv: buildRaviRuntimeEnv({
      runtimeContext,
      dbSessionKey,
      sessionName,
      sessionCwd,
      agent,
      prompt,
      resolvedSource,
    }),
  };
}

export function refreshRuntimeRequestContextForTurn(options: {
  runtimeContext: ContextRecord;
  toolContext: Record<string, unknown>;
  runtimeEnv?: Record<string, string>;
  raviEnv?: Record<string, string>;
  /**
   * Subsequent turns mint a fresh turn-runtime snapshot and revoke the previous
   * key. The first activation of a request-build context must keep the already
   * published `RAVI_CONTEXT_KEY` live — tools/shell often copy env at session
   * start, before this refresh runs.
   */
  rotateContext?: boolean;
  dbSessionKey: string;
  sessionName: string;
  sessionCwd: string;
  agent: AgentConfig;
  prompt: RuntimeLaunchPrompt;
  runtimeProviderId: RuntimeProviderId;
  model: string;
  runtimeResolution: TaskRuntimeResolution;
  resolvedSource?: RuntimeMessageTarget;
  approvalSource?: RuntimeMessageTarget;
  /** Where this turn's answer goes, as the runtime bound it for the turn. */
  replyTarget?: TurnReplyTarget;
}): ContextRecord {
  if (options.prompt._bridgeTurnId || isBridgeSessionRef(options.dbSessionKey))
    assertBridgeProvider(options.runtimeProviderId);
  const derived = deriveRuntimeContextForPrompt({
    agentId: options.agent.id,
    sessionKey: options.dbSessionKey,
    sessionName: options.sessionName,
    prompt: options.prompt,
    resolvedSource: options.resolvedSource,
    capabilities: buildRuntimeContextCapabilities(options.agent.id, options.sessionName, options.prompt),
    metadata: buildRuntimeContextMetadata({
      sessionKey: options.dbSessionKey,
      prompt: options.prompt,
      resolvedSource: options.resolvedSource,
      runtimeProviderId: options.runtimeProviderId,
      model: options.model,
      runtimeResolution: options.runtimeResolution,
      approvalSource: options.prompt._approvalSource,
      replyTarget: options.replyTarget,
    }),
  });

  const persistedInPlace =
    options.rotateContext === false &&
    persistRuntimeContextInPlace(options.runtimeContext, {
      ...derived,
      sessionName: options.sessionName,
    });
  if (!persistedInPlace) {
    const nextContext = createRuntimeContext({
      kind: TURN_SCOPED_AUTHORITY_KIND,
      agentId: options.agent.id,
      sessionKey: options.dbSessionKey,
      sessionName: options.sessionName,
      source: derived.source,
      capabilities: derived.capabilities,
      metadata: derived.metadata,
      ttlMs: DEFAULT_DERIVED_CONTEXT_TTL_MS,
    });
    const previousContextId = options.runtimeContext.contextId;
    if (previousContextId !== nextContext.contextId && dbGetContext(previousContextId)) {
      revokeRuntimeContext(previousContextId, {
        cascade: false,
        reason: "turn_context_rotated",
      });
    }
    replaceRuntimeContextSnapshot(options.runtimeContext, nextContext);
  }

  options.toolContext.contextId = options.runtimeContext.contextId;
  options.toolContext.context = options.runtimeContext;
  options.toolContext.sessionKey = options.dbSessionKey;
  options.toolContext.sessionName = options.sessionName;
  options.toolContext.agentId = options.agent.id;
  options.toolContext.source = options.resolvedSource;
  const nextRaviEnv = buildRaviRuntimeEnv({
    runtimeContext: options.runtimeContext,
    dbSessionKey: options.dbSessionKey,
    sessionName: options.sessionName,
    sessionCwd: options.sessionCwd,
    agent: options.agent,
    prompt: options.prompt,
    resolvedSource: options.resolvedSource,
  });
  if (options.runtimeEnv) {
    refreshManagedRaviRuntimeEnv(options.runtimeEnv, nextRaviEnv);
  }
  if (options.raviEnv) {
    refreshManagedRaviRuntimeEnv(options.raviEnv, nextRaviEnv);
  }
  return options.runtimeContext;
}

function buildRuntimeContextCapabilities(
  agentId: string,
  sessionName?: string,
  prompt?: RuntimeLaunchPrompt,
): ContextCapability[] {
  return dedupeContextCapabilities([
    ...snapshotAgentCapabilities(agentId),
    ...buildTaskSelfCapabilities(sessionName, prompt),
  ]);
}

function buildTaskSelfCapabilities(sessionName?: string, prompt?: RuntimeLaunchPrompt): ContextCapability[] {
  const taskId = cleanStringValue(prompt?.taskBarrierTaskId);
  if (!sessionName || !taskId) return [];
  const binding = dbResolveActiveTaskBindingForSession(sessionName, taskId);
  if (!binding) return [];
  const source = `task-runtime:self:${binding.task.id}`;
  return [
    {
      permission: "read",
      objectType: "task",
      objectId: binding.task.id,
      source,
    },
    {
      permission: "mutate",
      objectType: "task",
      objectId: binding.task.id,
      source,
    },
  ];
}

function createRuntimeContextForPrompt(options: {
  agentId: string;
  sessionKey: string;
  sessionName: string;
  prompt: RuntimeLaunchPrompt;
  resolvedSource?: RuntimeMessageTarget;
  capabilities: ContextCapability[];
  metadata: Record<string, unknown>;
}): ContextRecord {
  const derived = deriveRuntimeContextForPrompt(options);
  return createRuntimeContext({
    kind: TURN_SCOPED_AUTHORITY_KIND,
    agentId: options.agentId,
    sessionKey: options.sessionKey,
    sessionName: options.sessionName,
    source: derived.source,
    capabilities: derived.capabilities,
    metadata: derived.metadata,
    ttlMs: DEFAULT_DERIVED_CONTEXT_TTL_MS,
  });
}

function deriveRuntimeContextForPrompt(options: {
  agentId: string;
  sessionKey: string;
  sessionName: string;
  prompt: RuntimeLaunchPrompt;
  resolvedSource?: RuntimeMessageTarget;
  capabilities: ContextCapability[];
  metadata: Record<string, unknown>;
}): {
  capabilities: ContextCapability[];
  metadata: Record<string, unknown>;
  source: ContextSource | undefined;
} {
  if (options.prompt._bridgeTurnId || /^agent:[^:]+:console:[0-9a-f-]{36}$/.test(options.sessionKey)) {
    if (!options.prompt._bridgeTurnId) throw new Error("Console turns require a fresh human delegation");
    const bridge = resolveBridgeInvocation(options.prompt._bridgeTurnId, options.sessionKey, options.agentId);
    return { ...bridge, metadata: { ...options.metadata, ...bridge.metadata } };
  }
  const identity = deriveAgentIdentityForTurn(options);
  const turnOrigin = resolveRuntimeTurnOrigin(options.prompt._turnOrigin);
  const callerContextId = turnOrigin?.callerContextId;
  // A relay that is not the caller's own conversation (an answer through an Ask) narrows the turn
  // through the caller context but never borrows its chat for approval cards.
  const borrowsApprovalOrigin = turnOrigin?.borrowApprovalOrigin !== false;
  // Older hints carry an empty account id; read them with the same tolerance as a stored hint.
  const suppliedSource = readApprovalSourceHint(options.metadata.approvalSource);
  // An exact caller with no origin must not fall back to a historical hint.
  const caller = callerContextId ? dbGetContext(callerContextId) : undefined;
  const approvalSource = !borrowsApprovalOrigin
    ? undefined
    : callerContextId
      ? caller
        ? approvalOrigin(caller)
        : undefined
      : suppliedSource;
  // `source` is this turn's own origin only. A borrowed origin lives in `metadata.approvalSource`, which only the
  // approval path reads, so no command, follow or delivery can take it as an implicit destination.
  const source = buildContextSource(options.resolvedSource);
  const metadata = { ...options.metadata, ...identity.metadata };
  delete metadata.approvalSource;
  delete metadata.approvalSourceOnly;
  const borrowedSource = buildContextSource(approvalSource);
  if (borrowedSource) metadata.approvalSource = borrowedSource;
  if (!source && borrowedSource) metadata.approvalSourceOnly = true;
  return { capabilities: identity.capabilities, metadata, source };
}

function persistRuntimeContextInPlace(
  runtimeContext: ContextRecord,
  derived: {
    capabilities: ContextCapability[];
    metadata: Record<string, unknown>;
    source: ContextSource | undefined;
    sessionName: string;
  },
): boolean {
  if (!dbGetContext(runtimeContext.contextId)) {
    return false;
  }
  try {
    dbUpdateContextCapabilities(runtimeContext.contextId, derived.capabilities);
    const persisted = dbUpdateContextRuntimeState(runtimeContext.contextId, {
      sessionName: derived.sessionName,
      source: derived.source,
      metadata: derived.metadata,
    });
    replaceRuntimeContextSnapshot(runtimeContext, persisted);
    return true;
  } catch {
    return false;
  }
}

/** Keep host service references, but never inherit omitted fields from the previous turn. */
function replaceRuntimeContextSnapshot(target: ContextRecord, snapshot: ContextRecord): void {
  // The registry stores only key hashes: a snapshot read back for the same
  // context carries no key, so the key already held in memory is kept.
  const keptKey = !snapshot.contextKey && snapshot.contextId === target.contextId ? target.contextKey : undefined;
  for (const key of Object.keys(target)) {
    if (!Object.hasOwn(snapshot, key)) Reflect.deleteProperty(target, key);
  }
  Object.assign(target, snapshot);
  if (keptKey) target.contextKey = keptKey;
}

function buildAgentIdentityRuntimeContextInputForPrompt(options: AgentIdentityTurnInput): {
  capabilities: ContextCapability[];
  metadata: Record<string, unknown>;
  agentIdentityCapabilities: ContextCapability[];
} {
  const facts = resolveTurnActorFacts(options);
  const { actorMetadata, actorPrincipal, surfacePrincipal, actorResolution } = facts;
  const consoleBinding = resolveConsoleBindingMetadata(actorPrincipal);
  const actorDisplayName = cleanStringValue(actorMetadata?.senderName);
  const surfaceDisplayName = cleanStringValue(actorMetadata?.groupName);
  const userOverlay =
    resolveStoredAutomationCreatorOverlay(options.prompt) ??
    resolveUserOverlay(actorPrincipal, surfacePrincipal, actorMetadata);

  return buildAgentIdentityRuntimeContextInput({
    agentId: options.agentId,
    prompt: options.prompt,
    capabilities: options.capabilities,
    actorPrincipal,
    actorResolution,
    directHumanTurn: facts.directHumanTurn,
    surfacePrincipal,
    actorDisplayName,
    surfaceDisplayName,
    consoleBinding,
    userOverlay,
  });
}

/** Who acted and where, as the issuer reads it from the prompt, and whether the host stamped it a direct human turn. */
function resolveTurnActorFacts(options: AgentIdentityTurnInput) {
  const actorMetadata = resolveAuthorityActorMetadata(options.prompt, options.resolvedSource, options.sessionKey);
  const actorPrincipal = resolveActorPrincipal(actorMetadata);
  const surfacePrincipal = resolveSurfacePrincipal(actorMetadata);
  const actorResolution = resolveActorResolution(
    actorMetadata,
    actorPrincipal,
    hasPromptExternalAuthoritySurface(options.prompt),
  );
  return {
    actorMetadata,
    actorPrincipal,
    surfacePrincipal,
    actorResolution,
    directHumanTurn: isDirectHumanTurn(options.prompt, actorPrincipal, actorResolution, options.resolvedSource),
  };
}

/**
 * The person and chat of a direct human turn (the host-stamped kind: no relay, job, observation or bridge), or null.
 * Only such a turn is a person's turn the permission source can be asked about with ids alone.
 */
function directHumanTurnRef(
  options: AgentIdentityTurnInput,
): { contactId: string; chatId: string; channel?: string; accountId?: string } | null {
  const facts = resolveTurnActorFacts(options);
  if (!facts.directHumanTurn || facts.actorPrincipal?.subjectType !== "contact") return null;
  if (facts.surfacePrincipal?.subjectType !== "chat") return null;
  const channel = cleanStringValue(facts.actorMetadata?.channel);
  const accountId = cleanStringValue(facts.actorMetadata?.accountId);
  return {
    contactId: facts.actorPrincipal.subjectId,
    chatId: facts.surfacePrincipal.subjectId,
    ...(channel ? { channel } : {}),
    ...(accountId ? { accountId } : {}),
  };
}

/**
 * The identity derivation of a turn. A direct human turn is a question to the permission source (the one place that
 * decides what a person's turn may do), asked with the turn itself; every other kind of turn (job, relay, cron, trigger,
 * observation, task, bridge) is still derived here and moves behind the source one kind at a time.
 */
function deriveAgentIdentityForTurn(options: AgentIdentityTurnInput): {
  capabilities: ContextCapability[];
  metadata: Record<string, unknown>;
  agentIdentityCapabilities: ContextCapability[];
} {
  const ref = directHumanTurnRef(options);
  if (!ref) return buildAgentIdentityRuntimeContextInputForPrompt(options);
  const decision = getLocalPermissionSource().decide({
    kind: "person-turn",
    agentId: options.agentId,
    ...ref,
    turn: options,
  });
  if (!decision.issuance) {
    throw new Error("The permission source answered a person's turn without the metadata its context is issued with.");
  }
  return {
    capabilities: [...decision.capabilities],
    metadata: { ...decision.issuance.metadata },
    agentIdentityCapabilities: [...decision.ceiling],
  };
}

/**
 * How long the authority an app hook borrows for one turn may live. It outlives the hook's key (the longest hook
 * timeout, `APP_PROMPT_HOOK_MAX_TIMEOUT_MS`, plus 5 s): the key is its child and dies with it.
 */
export const APP_HOOK_TURN_AUTHORITY_TTL_MS = 30_000;

/**
 * The authority this turn will run with, issued for an app hook (spec apps/hooks, PR 6): the same derivation as the
 * turn's own context (`createRuntimeContextForPrompt`: agent snapshot, task self, contact overlay, relay caller,
 * cron and trigger authority), so the hook can never hold more than the turn. It is short-lived and the caller
 * revokes it, with its children, as soon as the hook ends. Console bridge turns are refused: their delegation is
 * consumed by the turn itself.
 */
export function issueTurnAuthorityForAppHook(options: {
  agentId: string;
  sessionKey: string;
  sessionName: string;
  prompt: RuntimeLaunchPrompt;
  resolvedSource?: RuntimeMessageTarget;
  appId: string;
}): ContextRecord {
  if (options.prompt._bridgeTurnId || isBridgeSessionRef(options.sessionKey)) {
    throw new Error("a Console bridge turn does not lend its authority to app hooks");
  }
  const derived = deriveRuntimeContextForPrompt({
    agentId: options.agentId,
    sessionKey: options.sessionKey,
    sessionName: options.sessionName,
    prompt: options.prompt,
    resolvedSource: options.resolvedSource,
    capabilities: buildRuntimeContextCapabilities(options.agentId, options.sessionName, options.prompt),
    metadata: {
      ...buildTurnAuthorityMetadata(options.prompt, options.resolvedSource, options.sessionKey),
      appHookAuthority: { appId: options.appId },
    },
  });
  return createRuntimeContext({
    kind: TURN_SCOPED_AUTHORITY_KIND,
    agentId: options.agentId,
    sessionKey: options.sessionKey,
    sessionName: options.sessionName,
    source: derived.source,
    capabilities: derived.capabilities,
    metadata: derived.metadata,
    ttlMs: APP_HOOK_TURN_AUTHORITY_TTL_MS,
  });
}

/** What the identity derivation reads of a turn: the prompt as it is, with the session and the agent's capabilities. */
interface AgentIdentityTurnInput {
  agentId: string;
  sessionKey?: string;
  prompt: RuntimeLaunchPrompt;
  resolvedSource?: RuntimeMessageTarget;
  capabilities: ContextCapability[];
}

function isAgentIdentityTurnInput(value: unknown): value is AgentIdentityTurnInput {
  if (!value || typeof value !== "object") return false;
  const turn = value as Partial<AgentIdentityTurnInput>;
  return typeof turn.agentId === "string" && Boolean(turn.prompt) && Array.isArray(turn.capabilities);
}

/**
 * The authority the permission source answers for a person's turn: what a turn of `contactId` in the Ravi chat `chatId`
 * is issued by `agentId` (agent identity, their chat grants, owner authority, break-glass) and the agent identity's own
 * capabilities there, the ceiling any person's power is cut by, with the metadata the issuer records in the same pass.
 *
 * When the turn itself asks (`turn`), this is the derivation of that real prompt: the same call that issues its
 * context. Without `turn` (the authority parity report, `permissions show`, the replay) it is the derivation of a
 * direct turn of that person, built from the ids alone: no relay, automation, observation or task.
 */
export function deriveTurnAuthority(input: {
  agentId: string;
  contactId: string;
  chatId: string;
  channel?: string;
  accountId?: string;
  turn?: unknown;
}): { today: ContextCapability[]; ceiling: ContextCapability[]; metadata: Record<string, unknown> } {
  if (input.turn !== undefined) {
    if (!isAgentIdentityTurnInput(input.turn) || input.turn.agentId !== input.agentId) {
      throw new Error("The turn handed to the permission source is not the turn of the agent that asks.");
    }
    const result = buildAgentIdentityRuntimeContextInputForPrompt(input.turn);
    return { today: result.capabilities, ceiling: result.agentIdentityCapabilities, metadata: result.metadata };
  }
  const prompt: RuntimeLaunchPrompt = {
    prompt: "",
    source: {
      channel: input.channel ?? "",
      accountId: input.accountId ?? "",
      chatId: input.chatId,
      canonicalChatId: input.chatId,
      actorType: "contact",
      contactId: input.contactId,
    },
  };
  const result = buildAgentIdentityRuntimeContextInputForPrompt({
    agentId: input.agentId,
    prompt,
    capabilities: buildRuntimeContextCapabilities(input.agentId),
  });
  return { today: result.capabilities, ceiling: result.agentIdentityCapabilities, metadata: result.metadata };
}

/**
 * A job a contact wrote from a turn narrowed to their chat grants runs every
 * turn under those grants as they are now: none left means no capabilities.
 * The runner captured owner/chat with the prompt; queued work must not adopt
 * a new owner or lose its overlay after an edit or one-shot deletion.
 */
function resolveStoredAutomationCreatorOverlay(prompt: RuntimeLaunchPrompt): ContactChatOverlay | null {
  if (!prompt._cron || !prompt._jobId) return null;
  const job = readCronRunAuthority(prompt._cronAuthority, prompt._jobId);
  const owner = job?.ownerPrincipal ?? "";
  if (!job?.creatorChat || !owner.startsWith("contact:")) return null;
  const overlay = resolveContactChatOverlay({ contactId: owner.slice("contact:".length), chatId: job.creatorChat });
  return { ...overlay, active: true };
}

function resolveUserOverlay(
  actorPrincipal: AuthorityPrincipal | null,
  surfacePrincipal: AuthorityPrincipal | null,
  actorMetadata: (MessageActorMetadata & { channel?: string; instanceId?: string }) | undefined,
): ContactChatOverlay | null {
  if (actorPrincipal?.subjectType !== "contact" || surfacePrincipal?.subjectType !== "chat") return null;
  return resolveContactChatOverlay({
    contactId: actorPrincipal.subjectId,
    chatId: surfacePrincipal.subjectId,
    channel: cleanStringValue(actorMetadata?.channel),
    instanceId: cleanStringValue(actorMetadata?.instanceId),
  });
}

function buildAgentIdentityRuntimeContextInput(options: {
  agentId: string;
  prompt: RuntimeLaunchPrompt;
  capabilities: ContextCapability[];
  actorPrincipal: AuthorityPrincipal | null;
  actorResolution: "resolved" | "missing_contact" | "not_applicable";
  /** Host-set, see `isDirectHumanTurn`; absent (the safe default) for every other caller. */
  directHumanTurn?: boolean;
  surfacePrincipal: AuthorityPrincipal | null;
  actorDisplayName?: string;
  surfaceDisplayName?: string;
  consoleBinding?: { consoleUserId?: string; consoleOrgId?: string };
  userOverlay?: ContactChatOverlay | null;
}): {
  capabilities: ContextCapability[];
  metadata: Record<string, unknown>;
  /** The agent identity's own capabilities in this compartment: the ceiling a person's power is cut by. */
  agentIdentityCapabilities: ContextCapability[];
} {
  const observationCapabilities = parseObservationPermissionGrants(options.prompt._observation?.permissionGrants);
  const compartment = resolveAgentIdentityCompartment(options.prompt, options.actorPrincipal, options.surfacePrincipal);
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
  const governingOverlay = shouldMaterializeIdentity && options.userOverlay?.active ? options.userOverlay : null;
  const overlayLifted = governingOverlay !== null && contactPowerCoversAgent(governingOverlay);
  const userOverlay = overlayLifted ? null : governingOverlay;
  const relayCaller = resolveRelayCaller(options.prompt);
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
      ...(options.userOverlay
        ? buildUserOverlayMetadata(options.userOverlay, userOverlay ? "active" : overlayLifted ? "lifted" : "inactive")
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
 * A turn another turn produced (a session relay, a Slack thread bootstrap,
 * report or return) never holds more than that turn when it was narrowed to a
 * contact's chat grants. The caller context is looked up in ravi.db; one that
 * no longer exists or whose profile authority was reduced narrows to nothing.
 */
function resolveRelayCaller(prompt: RuntimeLaunchPrompt): {
  narrowing?: ContextCapability[];
  /** The producing turn's withheld break-glass (`deny_*`), carried as-is to the relayed turn. */
  breakGlassDenies?: ContextCapability[];
  /** The contact the producing turn acted for, so Console calls stay attributed to them. */
  contactId?: string;
  /** The producing turn held the agent's whole authority: the relay narrows its lineage, not its power. */
  unrestricted?: boolean;
  /**
   * The owner whose authority the producing turn carried (`permissions/owner-authority`), still valid now:
   * that turn's chat does not narrow them today. Never set for a person credential (a paired device or
   * a call lends a person's turn, not the owner's authority: a guest can speak on it).
   */
  ownerContactId?: string;
} {
  const origin = resolveRuntimeTurnOrigin(prompt._turnOrigin);
  const callerContextId = origin?.callerContextId;
  if (!callerContextId) return {};
  const caller = dbGetContext(callerContextId);
  if (!caller) return { narrowing: [] };
  // A person's credential lends nothing of its own: the relay is that person's
  // turn (resolveAuthorityActorMetadata), built from their grants and with the
  // break-glass they do not hold withheld. A dead credential lends nothing.
  const person = resolvePersonCredentialCaller(prompt);
  if (person) return person.usable ? { contactId: person.contactId } : { narrowing: [], contactId: person.contactId };
  const metadata = caller.metadata ?? {};
  const human = resolveHumanRequestCaller(prompt);
  // A lost/revoked human handoff must not fall back to the agent's ambient
  // ceiling. The requester is explicit even when its proof no longer passes.
  const humanHandoffRefused = Boolean(
    origin &&
      isWorkHandoff(origin) &&
      (String(metadata.actorPrincipal).startsWith("contact:") || metadata.humanRequest) &&
      !human,
  );
  // Ordinary turn rotation revokes the key but intentionally keeps queued relays
  // usable. A profile reduction invalidates the authority snapshot as well.
  const profileRevoked = typeof metadata.permissionProfileRevokedAt === "number";
  // A lifted caller lent the agent's authority because its contact's own full access lifted the
  // chat overlay. A relay built later (an inform, answer or return queued after that turn, or any
  // handoff) re-validates the lift as the grants and tags stand now: once the full access is
  // withdrawn (an untag or `permissions deny`) or a grant in the chat narrows the contact, the
  // caller lends nothing, as a profile withdrawal does (review of #990, N2).
  const liftWithdrawn = metadata.userOverlay === "lifted" && !callerLiftStillHolds(metadata);
  const narrowed =
    metadata.actorAuthorizationMode === USER_OVERLAY_AUTHORIZATION_MODE ||
    metadata.relayNarrowing === true ||
    human !== null;
  const actorPrincipal = typeof metadata.actorPrincipal === "string" ? metadata.actorPrincipal : "";
  const contactId = actorPrincipal.startsWith("contact:")
    ? actorPrincipal.slice("contact:".length)
    : typeof metadata.relayCallerContactId === "string"
      ? metadata.relayCallerContactId
      : undefined;
  // A person's turn in an ungoverned chat carries `deny_*` for withheld
  // break-glass. They are never a positive narrowing (a deny of the admin
  // shortcut would erase everything): the relayed turn gets the caller's
  // positive capabilities and re-applies the same denies, whether or not the
  // relay is a narrowed work handoff.
  const breakGlassDenies = caller.capabilities.filter(isActorBreakGlassDeny);
  const positiveCapabilities = caller.capabilities.filter((capability) => !isActorBreakGlassDeny(capability));
  // `narrowed` also covers a verified human handoff whose person (the operator) holds the agent's
  // whole authority: that relay carries its caller's capabilities as a ceiling, nothing less.
  // Held means the caller was narrowed to a contact's grants, held below break-glass, revoked or
  // itself a held relay; automation guards refuse only those (`isRelayHeldBelowAgent`).
  const callerHeld =
    profileRevoked ||
    humanHandoffRefused ||
    liftWithdrawn ||
    metadata.actorAuthorizationMode === USER_OVERLAY_AUTHORIZATION_MODE ||
    breakGlassDenies.length > 0 ||
    isRelayHeldBelowAgent(metadata);
  // A caller held below break-glass also caps the relay at its own positive
  // authority (even for inform/answer), so the target agent's own admin does
  // not reopen what the caller's denies withheld.
  const narrowedByCaller = narrowed || breakGlassDenies.length > 0;
  const lendsNothing = profileRevoked || humanHandoffRefused || liftWithdrawn;
  // Owner authority travels only from a turn that carried it, for the same contact, and only while the
  // chat that turn ran in still does not narrow the owner: a `deny_*` added there after a queued inform
  // was produced withdraws it (Devin on #1029).
  const callerOwner =
    typeof metadata.ownerAuthority === "string" && metadata.ownerAuthority.startsWith("contact:")
      ? metadata.ownerAuthority.slice("contact:".length)
      : undefined;
  const callerChat =
    typeof metadata.surfacePrincipal === "string" && metadata.surfacePrincipal.startsWith("chat:")
      ? metadata.surfacePrincipal.slice("chat:".length)
      : undefined;
  const ownerStillHolds = callerOwner !== undefined && !ownerNarrowedInChat(callerOwner, callerChat);
  const ownerContactId = callerOwner === contactId && !lendsNothing && ownerStillHolds ? callerOwner : undefined;
  return {
    ...(lendsNothing || narrowedByCaller ? { narrowing: lendsNothing ? [] : positiveCapabilities } : {}),
    ...(narrowed && !callerHeld ? { unrestricted: true } : {}),
    ...(ownerContactId ? { ownerContactId } : {}),
    ...(breakGlassDenies.length > 0 ? { breakGlassDenies } : {}),
    ...(contactId ? { contactId } : {}),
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

/**
 * Lifted overlay (`permissions/user-overlay`). A governed chat narrows each sender to their chat
 * grants, but a contact whose own power covers the agent loses nothing to that: like the operator
 * relaying a thread, the turn takes the ungoverned path (agent identity, nothing withheld), so
 * automation it writes and the threads it opens are not held. Both must hold:
 *
 * - The contact's own power, held wherever it acts (global permission tags), holds full access
 *   (`admin:system:*`, the capability `permissions request full-access` grants). Admin on system
 *   short-circuits every check of the core matcher, in the issued snapshot and in the Bash hook's
 *   live executor ceiling alike, so it covers this agent, every agent a relay or a job of this turn
 *   can reach, and this agent raised later. Covering the agent's current effective set is not
 *   enough: an agent `deny_*` drops admin from that set while the live ceiling keeps the admin
 *   shortcut, and an inform relay or a job reaches a stronger agent (Devin on #990). A chat grant
 *   never counts, full access included: automation written under it would outlive the grant.
 * - Nothing in the overlay narrows the contact: no `deny_*` in a grant covering this chat, nor in
 *   the contact's own tags. With admin of its own, positive grants reduce nothing, so a deny is the
 *   only way the chat can hold the contact below the agent, and it keeps the overlay. Comparing
 *   effective sets cannot see it: an agent `deny_*` drops admin from both sides, while the live
 *   ceiling would hand back what the chat denied (CodeRabbit on #990).
 */
function contactPowerCoversAgent(overlay: ContactChatOverlay): boolean {
  if (!canWithCapabilities(overlay.globalCapabilities, "admin", "system", "*")) return false;
  return !overlay.capabilities.some((capability) => capability.permission.startsWith(DENY_RELATION_PREFIX));
}

/**
 * Whether a lifted caller's lift still holds: the same rule, read from the owner and chat its
 * context recorded, against the grants and tags as they are now. A lifted context without both
 * fails closed.
 */
/** The chat (if any) holds this owner below the agent now: a governing overlay with a `deny_*` that keeps it. */
function ownerNarrowedInChat(contactId: string, chatId: string | undefined): boolean {
  if (!chatId) return false;
  const overlay = resolveContactChatOverlay({ contactId, chatId });
  return overlay.active && !contactPowerCoversAgent(overlay);
}

function callerLiftStillHolds(metadata: Record<string, unknown>): boolean {
  const owner = typeof metadata.userOverlayContact === "string" ? metadata.userOverlayContact : "";
  const chat = typeof metadata.userOverlayChat === "string" ? metadata.userOverlayChat : "";
  if (!owner.startsWith("contact:") || !chat.startsWith("chat:")) return false;
  return contactPowerCoversAgent(
    resolveContactChatOverlay({ contactId: owner.slice("contact:".length), chatId: chat.slice("chat:".length) }),
  );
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

function resolveConsoleBindingMetadata(actorPrincipal: AuthorityPrincipal | null): {
  consoleUserId?: string;
  consoleOrgId?: string;
} {
  if (actorPrincipal?.subjectType !== "contact") return {};
  try {
    return consoleIdentityFromBinding(readActorBindingForActiveLogin(actorPrincipal.subjectId));
  } catch {
    return {};
  }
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

function resolveAgentIdentityCompartment(
  prompt: RuntimeLaunchPrompt,
  actorPrincipal: AuthorityPrincipal | null,
  surfacePrincipal: AuthorityPrincipal | null,
): AgentIdentityCompartment {
  if (surfacePrincipal) {
    return {
      type: prompt.context?.isGroup === false ? "dm" : "chat",
      id: surfacePrincipal.subjectId,
    };
  }
  if (actorPrincipal?.subjectType === "automation" && !resolveRuntimeTurnOrigin(prompt._turnOrigin)) {
    return {
      type: "automation",
      id: actorPrincipal.subjectId,
    };
  }
  return {
    type: "workspace",
    id: "default",
  };
}

export function shouldUseTurnScopedAuthorityForPrompt(
  prompt: RuntimeLaunchPrompt,
  resolvedSource?: RuntimeMessageTarget,
): boolean {
  void prompt;
  void resolvedSource;
  return true;
}

function resolveAuthorityActorMetadata(
  prompt: RuntimeLaunchPrompt,
  resolvedSource?: RuntimeMessageTarget,
  sessionKey?: string,
):
  | (MessageActorMetadata & {
      channel?: string;
      channelId?: string;
      accountId?: string;
      chatId?: string;
      threadId?: string;
      sourceMessageId?: string;
      automationId?: string;
      senderName?: string;
      groupName?: string;
    })
  | undefined {
  const source = resolvedSource ?? prompt.source;
  const context = prompt.context;
  const turnOrigin = resolveRuntimeTurnOrigin(prompt._turnOrigin);
  const human = resolveHumanRequestCaller(prompt);
  const humanActor = human?.caller.metadata?.actor as MessageActorMetadata | undefined;
  // A relay produced with a person's credential is that person's turn, never
  // the operator's or the producer's: the actor is the contact, and the surface
  // is the session's chat, so their grants there apply as if they had typed.
  const person = human ? null : resolvePersonCredentialCaller(prompt);
  const personChatId = person && sessionKey ? (dbGetSessionDefaultChatId(sessionKey) ?? undefined) : undefined;
  const asContact = Boolean(human || person);
  const promptPrincipal =
    resolveTurnOriginPrincipal(turnOrigin) ?? resolveAutomationPromptPrincipal(prompt, source, context);
  const promptIdentityProvenance = turnOrigin
    ? buildTurnOriginIdentityProvenance(turnOrigin)
    : buildAutomationIdentityProvenance(prompt);
  if (!source && !context && !promptPrincipal) return undefined;
  return {
    ...(source ?? {}),
    ...(context ?? {}),
    canonicalChatId: context?.canonicalChatId ?? source?.canonicalChatId ?? personChatId,
    actorType: asContact
      ? "contact"
      : promptPrincipal
        ? promptPrincipal.subjectType === "agent"
          ? "agent"
          : "automation"
        : (context?.actorType ?? source?.actorType),
    contactId:
      human?.contactId ??
      person?.contactId ??
      (promptPrincipal ? undefined : (context?.contactId ?? source?.contactId)),
    actorAgentId: asContact
      ? undefined
      : promptPrincipal?.subjectType === "agent"
        ? promptPrincipal.subjectId
        : promptPrincipal
          ? undefined
          : (context?.actorAgentId ?? source?.actorAgentId),
    automationId: person
      ? undefined
      : promptPrincipal?.subjectType === "automation"
        ? promptPrincipal.subjectId
        : promptPrincipal
          ? undefined
          : (context?.automationId ?? source?.automationId),
    identityProvenance: promptIdentityProvenance ?? context?.identityProvenance ?? source?.identityProvenance,
    platformIdentityId:
      humanActor?.platformIdentityId ??
      (promptPrincipal ? undefined : (context?.platformIdentityId ?? source?.platformIdentityId)),
    rawSenderId:
      humanActor?.rawSenderId ?? (promptPrincipal ? undefined : (context?.rawSenderId ?? source?.rawSenderId)),
    normalizedSenderId:
      humanActor?.normalizedSenderId ??
      (promptPrincipal ? undefined : (context?.normalizedSenderId ?? source?.normalizedSenderId)),
    identityConfidence:
      humanActor?.identityConfidence ??
      (promptPrincipal ? undefined : (context?.identityConfidence ?? source?.identityConfidence)),
    accountId: context?.accountId ?? source?.accountId,
    chatId: context?.chatId ?? source?.chatId,
    threadId: source?.threadId,
    sourceMessageId: source?.sourceMessageId,
    senderName: human
      ? cleanStringValue(human.caller.metadata?.actorDisplayName)
      : person
        ? person.displayName
        : turnOrigin
          ? turnOrigin.producer === "session-relay"
            ? (turnOrigin.session?.name ?? turnOrigin.principal.id)
            : turnOrigin.principal.id
          : context?.senderName,
    groupName: context?.groupName,
  };
}

function isExternalAuthoritySurface(
  actorMetadata:
    | (MessageActorMetadata & {
        channel?: string;
        channelId?: string;
        accountId?: string;
        chatId?: string;
        threadId?: string;
        sourceMessageId?: string;
      })
    | undefined,
): boolean {
  // TUI is a local outbound-suppression sentinel, not an external actor surface.
  if (actorMetadata?.channel === "tui" || actorMetadata?.channelId === "tui") {
    return false;
  }
  return Boolean(
    actorMetadata?.channel ||
      actorMetadata?.channelId ||
      actorMetadata?.accountId ||
      actorMetadata?.chatId ||
      actorMetadata?.canonicalChatId,
  );
}

function resolveActorResolution(
  actorMetadata: MessageActorMetadata | undefined,
  actorPrincipal: AuthorityPrincipal | null,
  promptHasExternalAuthoritySurface: boolean,
): "resolved" | "missing_contact" | "not_applicable" {
  if (actorPrincipal) return "resolved";
  if (promptHasExternalAuthoritySurface && isExternalAuthoritySurface(actorMetadata)) return "missing_contact";
  return "not_applicable";
}

function hasPromptExternalAuthoritySurface(prompt: RuntimeLaunchPrompt): boolean {
  // A resolved source may be only the session's persisted reply target. Missing
  // actor identity is fail-closed only when the producer supplied the surface.
  return isExternalAuthoritySurface(prompt.source) || isExternalAuthoritySurface(prompt.context);
}

/**
 * The host's own stamp that this turn is a person typing on a verified platform surface (spec permissions/block, "the
 * owner"): the sender was resolved to a contact from the channel's inbound identity, and nothing produced the turn but
 * that message. A relay, a handoff, a thread bootstrap, a cron, a trigger, a follow-up, an observer, a person credential,
 * a Console bridge turn or a turn that continues another one never gets it. Written here only, from fields the host sets.
 */
function isDirectHumanTurn(
  prompt: RuntimeLaunchPrompt,
  actorPrincipal: AuthorityPrincipal | null,
  actorResolution: "resolved" | "missing_contact" | "not_applicable",
  resolvedSource?: RuntimeMessageTarget,
): boolean {
  if (actorResolution !== "resolved" || actorPrincipal?.subjectType !== "contact") return false;
  if (resolveRuntimeTurnOrigin(prompt._turnOrigin)) return false;
  if (prompt._bridgeTurnId) return false;
  if (resolveAutomationPromptPrincipal(prompt, resolvedSource ?? prompt.source, prompt.context)) return false;
  if (resolveHumanRequestCaller(prompt) || resolvePersonCredentialCaller(prompt)) return false;
  const relay = resolveRelayCaller(prompt);
  if (relay.narrowing !== undefined || relay.contactId || relay.ownerContactId) return false;
  return hasPromptExternalAuthoritySurface(prompt);
}

function resolveActorPrincipal(actorMetadata: MessageActorMetadata | undefined): AuthorityPrincipal | null {
  if (actorMetadata?.actorType === "contact" && actorMetadata.contactId) {
    return { subjectType: "contact", subjectId: actorMetadata.contactId };
  }
  if (actorMetadata?.actorType === "agent" && actorMetadata.actorAgentId) {
    return { subjectType: "agent", subjectId: actorMetadata.actorAgentId };
  }
  if (actorMetadata?.actorType === "automation" && actorMetadata.automationId) {
    return { subjectType: "automation", subjectId: actorMetadata.automationId };
  }
  return null;
}

function resolveSurfacePrincipal(actorMetadata: MessageActorMetadata | undefined): AuthorityPrincipal | null {
  const rawChatId = (actorMetadata as (MessageActorMetadata & { chatId?: unknown }) | undefined)?.chatId;
  const chatId = actorMetadata?.canonicalChatId ?? (typeof rawChatId === "string" ? rawChatId : undefined);
  if (!chatId) return null;
  return { subjectType: "chat", subjectId: chatId };
}

function formatPrincipal(principal: AuthorityPrincipal): string {
  return `${principal.subjectType}:${principal.subjectId}`;
}

function buildRuntimeContextMetadata(options: {
  sessionKey: string;
  prompt: RuntimeLaunchPrompt;
  resolvedSource?: RuntimeMessageTarget;
  runtimeProviderId: RuntimeProviderId;
  model: string;
  runtimeResolution: TaskRuntimeResolution;
  approvalSource?: RuntimeMessageTarget;
  replyTarget?: TurnReplyTarget;
}): Record<string, unknown> {
  return {
    runtimeProvider: options.runtimeProviderId,
    runtimeModel: options.model,
    ...(options.runtimeResolution.options.effort ? { runtimeEffort: options.runtimeResolution.options.effort } : {}),
    ...(options.runtimeResolution.options.thinking
      ? { runtimeThinking: options.runtimeResolution.options.thinking }
      : {}),
    runtimeModelSource: options.runtimeResolution.sources.model,
    turnProvenance: classifyTurnProvenance({ prompt: options.prompt, source: options.resolvedSource }),
    ...(options.runtimeResolution.modelPresetId
      ? { runtimeModelPresetId: options.runtimeResolution.modelPresetId }
      : {}),
    ...(options.runtimeResolution.modelPresetVersion !== undefined
      ? { runtimeModelPresetVersion: options.runtimeResolution.modelPresetVersion }
      : {}),
    runtimeEffortSource: options.runtimeResolution.sources.effort,
    runtimeThinkingSource: options.runtimeResolution.sources.thinking,
    ...(options.approvalSource ? { approvalSource: options.approvalSource } : {}),
    ...(options.replyTarget ? { [TURN_REPLY_TARGET_METADATA_KEY]: options.replyTarget } : {}),
    ...buildTurnAuthorityMetadata(options.prompt, options.resolvedSource, options.sessionKey),
  };
}

/**
 * The part of a turn context's metadata that decides authority: who acts (actor), how the turn came in (origin,
 * human request, cron or trigger run, observation, thread). Shared by the turn's own context and by the context an
 * app hook gets for the same turn (spec apps/hooks, PR 6), so the two can never be derived differently.
 */
function buildTurnAuthorityMetadata(
  prompt: RuntimeLaunchPrompt,
  resolvedSource: RuntimeMessageTarget | undefined,
  sessionKey: string,
): Record<string, unknown> {
  const options = { prompt, resolvedSource, sessionKey };
  const actorMetadata = buildRuntimeContextActorMetadata(options.prompt, options.resolvedSource, options.sessionKey);
  const turnOrigin = resolveRuntimeTurnOrigin(options.prompt._turnOrigin);
  const human = resolveHumanRequestCaller(options.prompt);
  return {
    ...(actorMetadata ? { actor: actorMetadata, actorMetadata } : {}),
    ...(turnOrigin ? { turnOrigin } : {}),
    ...(human
      ? { humanRequest: { callerContextId: human.caller.contextId, originContextId: human.originContextId } }
      : {}),
    ...(options.prompt._cron && options.prompt._jobId
      ? { cronRunAuthority: readCronRunAuthority(options.prompt._cronAuthority, options.prompt._jobId) }
      : {}),
    ...(options.prompt._trigger && options.prompt._triggerId
      ? {
          triggerRunAuthority: readTriggerRunAuthority(options.prompt._triggerAuthority, options.prompt._triggerId),
        }
      : {}),
    ...(options.prompt._observation ? { observation: { ...options.prompt._observation } } : {}),
    ...(options.prompt._thread ? { raviThread: options.prompt._thread } : {}),
  };
}

function buildRuntimeContextActorMetadata(
  prompt: RuntimeLaunchPrompt,
  resolvedSource?: RuntimeMessageTarget,
  sessionKey?: string,
): Record<string, unknown> | null {
  const actor = resolveAuthorityActorMetadata(prompt, resolvedSource, sessionKey);
  const context = prompt.context;
  const turnOrigin = resolveRuntimeTurnOrigin(prompt._turnOrigin);
  const metadata: Record<string, unknown> = {};
  copyStringField(metadata, "canonicalChatId", actor?.canonicalChatId);
  copyStringField(metadata, "channel", actor?.channel);
  copyStringField(metadata, "channelId", actor?.channelId);
  copyStringField(metadata, "accountId", actor?.accountId);
  copyStringField(metadata, "chatId", actor?.chatId);
  copyStringField(metadata, "threadId", actor?.threadId);
  copyStringField(metadata, "sourceMessageId", actor?.sourceMessageId);
  copyStringField(metadata, "actorType", actor?.actorType);
  copyStringField(metadata, "contactId", actor?.contactId);
  copyStringField(metadata, "actorAgentId", actor?.actorAgentId);
  copyStringField(metadata, "automationId", actor?.automationId);
  copyStringField(metadata, "platformIdentityId", actor?.platformIdentityId);
  copyStringField(metadata, "rawSenderId", actor?.rawSenderId);
  copyStringField(metadata, "normalizedSenderId", actor?.normalizedSenderId);
  if (!turnOrigin) {
    copyStringField(metadata, "senderId", context?.senderId);
    copyStringField(metadata, "senderPhone", context?.senderPhone);
  }
  copyStringField(metadata, "senderName", actor?.senderName);
  copyStringField(metadata, "groupName", context?.groupName);
  if (typeof actor?.identityConfidence === "number") metadata.identityConfidence = actor.identityConfidence;
  if (actor?.identityProvenance) metadata.identityProvenance = actor.identityProvenance;
  return Object.keys(metadata).length > 0 ? metadata : null;
}

function resolveTurnOriginPrincipal(turnOrigin: RuntimeTurnOriginMetadata | null): AuthorityPrincipal | null {
  if (!turnOrigin) return null;
  return {
    subjectType: turnOrigin.principal.type,
    subjectId: turnOrigin.principal.id,
  };
}

function resolveAutomationPromptPrincipal(
  prompt: RuntimeLaunchPrompt,
  source?: RuntimeMessageTarget,
  context?: RuntimeLaunchPrompt["context"],
): AuthorityPrincipal | null {
  if (prompt._observation) {
    return {
      subjectType: "automation",
      subjectId: `observer:${prompt._observation.bindingId}`,
    };
  }
  if (prompt._cron && prompt._jobId) {
    return { subjectType: "automation", subjectId: `cron:${prompt._jobId}` };
  }
  if (prompt._trigger && prompt._triggerId) {
    return {
      subjectType: "automation",
      subjectId: `trigger:${prompt._triggerId}`,
    };
  }
  if (prompt._sessionFollowup) {
    return {
      subjectType: "automation",
      subjectId: "session-followup",
    };
  }
  if (prompt._mcpCall) {
    // A background MCP call's outcome: its own automation principal, never the
    // operator or the person who started the call. A malformed id fails closed.
    const callId = typeof prompt._mcpCall.id === "string" ? prompt._mcpCall.id : "";
    return {
      subjectType: "automation",
      subjectId: MCP_CALL_ID_PATTERN.test(callId) ? `mcp-call:${callId}` : "mcp-call:invalid",
    };
  }
  if (prompt._heartbeat) {
    return { subjectType: "automation", subjectId: "heartbeat" };
  }
  if (prompt._daemonRestartResume) {
    if (hasResolvedExternalActor(source) || hasResolvedExternalActor(context)) {
      return null;
    }
    // An interrupted turn from a sender Ravi could not resolve stays unresolved:
    // the restart must not lift it to the daemon's own authority.
    if (hasRecordedExternalSender(source) || hasRecordedExternalSender(context)) {
      return null;
    }
    return { subjectType: "automation", subjectId: "daemon-restart" };
  }
  return null;
}

function buildTurnOriginIdentityProvenance(turnOrigin: RuntimeTurnOriginMetadata): Record<string, unknown> {
  return {
    source: turnOrigin.producer,
    protocol: turnOrigin.protocol,
    schemaVersion: turnOrigin.schemaVersion,
    action: turnOrigin.action,
    ...(turnOrigin.producer === "session-relay" && turnOrigin.session ? { session: turnOrigin.session } : {}),
  };
}

function hasResolvedExternalActor(
  metadata: { actorType?: string; contactId?: string; actorAgentId?: string } | undefined,
): boolean {
  return Boolean(
    (metadata?.actorType === "contact" && cleanStringValue(metadata.contactId)) ||
      (metadata?.actorType === "agent" && cleanStringValue(metadata.actorAgentId)),
  );
}

function hasRecordedExternalSender(
  metadata:
    | {
        actorType?: string;
        rawSenderId?: string;
        normalizedSenderId?: string;
        platformIdentityId?: string;
        senderId?: string;
      }
    | undefined,
): boolean {
  return Boolean(
    metadata &&
      (metadata.actorType === "unknown" ||
        cleanStringValue(metadata.rawSenderId) ||
        cleanStringValue(metadata.normalizedSenderId) ||
        cleanStringValue(metadata.platformIdentityId) ||
        cleanStringValue(metadata.senderId)),
  );
}

function buildAutomationIdentityProvenance(prompt: RuntimeLaunchPrompt): Record<string, unknown> | undefined {
  if (prompt._observation) {
    return {
      source: "observer",
      bindingId: prompt._observation.bindingId,
      ruleId: prompt._observation.ruleId,
    };
  }
  if (prompt._cron && prompt._jobId) {
    return { source: "cron", jobId: prompt._jobId };
  }
  if (prompt._trigger) {
    return { source: "trigger", ...(prompt._triggerId ? { triggerId: prompt._triggerId } : {}) };
  }
  if (prompt._sessionFollowup) {
    return {
      source: "session-followup",
      ...(prompt._sessionFollowupCadenceId ? { cadenceId: prompt._sessionFollowupCadenceId } : {}),
      ...(prompt._sessionFollowupRunId ? { runId: prompt._sessionFollowupRunId } : {}),
    };
  }
  if (prompt._mcpCall) {
    return {
      source: "mcp-call",
      ...(typeof prompt._mcpCall.id === "string" && MCP_CALL_ID_PATTERN.test(prompt._mcpCall.id)
        ? { callId: prompt._mcpCall.id }
        : {}),
    };
  }
  if (prompt._heartbeat) return { source: "heartbeat" };
  if (prompt.taskBarrierTaskId) return { source: "task", taskId: prompt.taskBarrierTaskId };
  if (prompt._daemonRestartResume) return { source: "daemon-restart" };
  return undefined;
}

function copyStringField(target: Record<string, unknown>, key: string, value: unknown): void {
  const trimmed = cleanStringValue(value);
  if (trimmed) target[key] = trimmed;
}

function cleanStringValue(value: unknown): string | undefined {
  if (typeof value !== "string") return;
  const trimmed = value.trim();
  return trimmed || undefined;
}

function buildContextSource(resolvedSource?: RuntimeMessageTarget) {
  return resolvedSource
    ? {
        channel: resolvedSource.channel,
        accountId: resolvedSource.accountId,
        chatId: resolvedSource.chatId,
        ...(resolvedSource.threadId ? { threadId: resolvedSource.threadId } : {}),
        ...(resolvedSource.instanceId ? { instanceId: resolvedSource.instanceId } : {}),
        ...(resolvedSource.canonicalChatId ? { canonicalChatId: resolvedSource.canonicalChatId } : {}),
      }
    : undefined;
}

const MANAGED_RAVI_RUNTIME_ENV_KEYS = [
  "RAVI_CONTEXT_KEY",
  RAVI_TURN_HELD_BELOW_AGENT_ENV,
  RAVI_TURN_OWNER_AUTHORITY_ENV,
  "RAVI_SESSION_KEY",
  "RAVI_SESSION_NAME",
  "RAVI_AGENT_ID",
  "RAVI_CHANNEL",
  "RAVI_ACCOUNT_ID",
  "RAVI_CHAT_ID",
  "RAVI_INSTANCE_ID",
  "RAVI_CANONICAL_CHAT_ID",
  "RAVI_ACTOR_TYPE",
  "RAVI_CONTACT_ID",
  "RAVI_ACTOR_AGENT_ID",
  "RAVI_PLATFORM_IDENTITY_ID",
  "RAVI_RAW_SENDER_ID",
  "RAVI_NORMALIZED_SENDER_ID",
  "RAVI_SENDER_ID",
  "RAVI_SENDER_NAME",
  "RAVI_SENDER_PHONE",
  "RAVI_GROUP_ID",
  "RAVI_GROUP_NAME",
  "RAVI_THREAD_ID",
  "RAVI_THREAD_HANDOFF_ID",
  "RAVI_THREAD_SLUG",
  "RAVI_TASK_ID",
  "RAVI_TASK_PROFILE_ID",
  "RAVI_PARENT_TASK_ID",
  "RAVI_TASK_SESSION",
  "RAVI_TASK_WORKSPACE",
] as const;

function refreshManagedRaviRuntimeEnv(runtimeEnv: Record<string, string>, raviEnv: Record<string, string>): void {
  for (const key of MANAGED_RAVI_RUNTIME_ENV_KEYS) {
    delete runtimeEnv[key];
  }
  Object.assign(runtimeEnv, raviEnv);
}

export const OBSERVER_NO_TOOLS_GRANT = "none";
export const OBSERVER_NO_TOOLS_OBJECT_ID = "observer:none";

function parseObservationPermissionGrants(values?: string[]): ContextCapability[] {
  return (values ?? []).flatMap((value) => parseObservationPermissionGrant(value));
}

function parseObservationPermissionGrant(value: string): ContextCapability[] {
  const grant = value.trim();
  if (!grant) return [];

  // `none` keeps the turn constrained to a capability nothing matches, so the observer
  // gets no tools. An empty grant list would instead leave the agent's own ceiling.
  if (grant === OBSERVER_NO_TOOLS_GRANT) {
    return [{ permission: "use", objectType: "tool", objectId: OBSERVER_NO_TOOLS_OBJECT_ID, source: "observer-rule" }];
  }

  const direct = /^([^:\s]+):([^:\s]+):(.+)$/.exec(grant);
  if (direct) {
    return [
      {
        permission: direct[1]!,
        objectType: direct[2]!,
        objectId: direct[3]!.trim(),
        source: "observer-rule",
      },
    ];
  }

  const shortcut = /^([a-zA-Z0-9_-]+)\.([a-zA-Z0-9_.*-]+)$/.exec(grant);
  if (!shortcut) return [];

  const group = normalizeCliToolNamePart(shortcut[1]!);
  const command = shortcut[2]!;
  if (command === "*") {
    return [
      {
        permission: "use",
        objectType: "tool",
        objectId: `${group}_*`,
        source: "observer-rule",
      },
      {
        permission: "execute",
        objectType: "group",
        objectId: group,
        source: "observer-rule",
      },
    ];
  }

  const normalizedCommand = normalizeCliToolNamePart(command);
  return [
    {
      permission: "use",
      objectType: "tool",
      objectId: `${group}_${normalizedCommand}`,
      source: "observer-rule",
    },
    {
      permission: "execute",
      objectType: "group",
      objectId: `${group}_${normalizedCommand}`,
      source: "observer-rule",
    },
  ];
}

function normalizeCliToolNamePart(value: string): string {
  return value
    .trim()
    .replace(/[^a-zA-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

function dedupeContextCapabilities(capabilities: ContextCapability[]): ContextCapability[] {
  const seen = new Set<string>();
  const result: ContextCapability[] = [];
  for (const capability of capabilities) {
    const key = `${capability.permission}:${capability.objectType}:${capability.objectId}:${capability.source ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(capability);
  }
  return result;
}

export function buildRuntimeRequestEnv(options: {
  raviEnv: Record<string, string>;
  providerEnv?: Record<string, string>;
  runtimeCapabilities: RuntimeCapabilities;
  forceSanitizeSecrets?: boolean;
  /** Provider being started; selects the provider config and login variables it may inherit from the daemon env. */
  runtimeProviderId?: string;
}): Record<string, string> {
  const baseRuntimeEnv = Object.fromEntries(
    Object.entries(process.env).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
  );
  return buildRuntimeEnv(
    baseRuntimeEnv,
    options.raviEnv,
    options.providerEnv,
    options.runtimeCapabilities,
    options.forceSanitizeSecrets,
    { runtimeProviderId: options.runtimeProviderId },
  );
}

/**
 * A turn that must not get the provider's own execution power: a person held
 * below the agent's break-glass, a held relay, or a contact narrowed to the
 * chat's grants (an active overlay) whose grants do not run every executable.
 * The overlay case carries no break-glass deny, so it is checked by what the
 * turn may execute, not by the deny marker. Only `execute:executable:*` (or
 * break-glass) keeps the agent's sandbox: a grant for named executables
 * (`execute:executable:ravi`) is still held, because the provider's own tools
 * are not limited to those names. This fails closed.
 */
export function turnRunsBelowAgentExecution(context: {
  metadata?: Record<string, unknown> | null;
  capabilities?: ContextCapability[] | null;
}): boolean {
  if (isTurnHeldBelowAgent(context)) return true;
  return (
    context.metadata?.userOverlay === "active" &&
    !canWithCapabilities(context.capabilities ?? [], "execute", "executable", "*")
  );
}

function buildRaviRuntimeEnv(options: {
  runtimeContext: ReturnType<typeof createRuntimeContext>;
  dbSessionKey: string;
  sessionName: string;
  sessionCwd: string;
  agent: AgentConfig;
  prompt: RuntimeLaunchPrompt;
  resolvedSource?: RuntimeMessageTarget;
}): Record<string, string> {
  const { runtimeContext, dbSessionKey, sessionName, sessionCwd, agent, prompt, resolvedSource } = options;
  const raviEnv: Record<string, string> = {
    RAVI_CONTEXT_KEY: runtimeContext.contextKey,
    RAVI_SESSION_KEY: dbSessionKey,
    RAVI_SESSION_NAME: sessionName,
    RAVI_AGENT_ID: agent.id,
  };

  if (resolvedSource) {
    raviEnv.RAVI_CHANNEL = resolvedSource.channel;
    raviEnv.RAVI_ACCOUNT_ID = resolvedSource.accountId;
    raviEnv.RAVI_CHAT_ID = resolvedSource.chatId;
    if (resolvedSource.instanceId) raviEnv.RAVI_INSTANCE_ID = resolvedSource.instanceId;
  } else if (prompt.context?.accountId) {
    raviEnv.RAVI_ACCOUNT_ID = prompt.context.accountId;
    if (prompt.context.channelId) raviEnv.RAVI_CHANNEL = prompt.context.channelId;
    if (prompt.context.instanceId) raviEnv.RAVI_INSTANCE_ID = prompt.context.instanceId;
    if (prompt.context.chatId) raviEnv.RAVI_CHAT_ID = prompt.context.chatId;
  } else if (agent.mode === "sentinel") {
    const accountId = getAccountForAgent(agent.id);
    if (accountId) raviEnv.RAVI_ACCOUNT_ID = accountId;
  }

  const actorMetadata = resolvedSource ?? prompt.context;
  if (actorMetadata) {
    if (actorMetadata.canonicalChatId) raviEnv.RAVI_CANONICAL_CHAT_ID = actorMetadata.canonicalChatId;
    if (actorMetadata.actorType) raviEnv.RAVI_ACTOR_TYPE = actorMetadata.actorType;
    if (actorMetadata.contactId) raviEnv.RAVI_CONTACT_ID = actorMetadata.contactId;
    if (actorMetadata.actorAgentId) raviEnv.RAVI_ACTOR_AGENT_ID = actorMetadata.actorAgentId;
    if (actorMetadata.platformIdentityId) raviEnv.RAVI_PLATFORM_IDENTITY_ID = actorMetadata.platformIdentityId;
    if (actorMetadata.rawSenderId) raviEnv.RAVI_RAW_SENDER_ID = actorMetadata.rawSenderId;
    if (actorMetadata.normalizedSenderId) raviEnv.RAVI_NORMALIZED_SENDER_ID = actorMetadata.normalizedSenderId;
  }

  if (prompt.context) {
    raviEnv.RAVI_SENDER_ID = prompt.context.senderId;
    if (prompt.context.senderName) raviEnv.RAVI_SENDER_NAME = prompt.context.senderName;
    if (prompt.context.senderPhone) raviEnv.RAVI_SENDER_PHONE = prompt.context.senderPhone;
    if (prompt.context.isGroup) {
      if (prompt.context.groupId) raviEnv.RAVI_GROUP_ID = prompt.context.groupId;
      if (prompt.context.groupName) raviEnv.RAVI_GROUP_NAME = prompt.context.groupName;
    }
  }

  if (prompt._thread) {
    raviEnv.RAVI_THREAD_ID = prompt._thread.id;
    raviEnv.RAVI_THREAD_HANDOFF_ID = prompt._thread.handoffId;
    if (prompt._thread.slug) raviEnv.RAVI_THREAD_SLUG = prompt._thread.slug;
  }

  // Read by the provider in the daemon (never from the agent's process): a turn of a
  // person held below the agent runs without execution power the provider would grant.
  if (turnRunsBelowAgentExecution(runtimeContext)) raviEnv[RAVI_TURN_HELD_BELOW_AGENT_ENV] = "1";
  // The owner acts with their own power, so the provider does not apply the agent profile's sandbox.
  else if (typeof runtimeContext.metadata?.ownerAuthority === "string") {
    raviEnv[RAVI_TURN_OWNER_AUTHORITY_ENV] = "1";
  }

  Object.assign(raviEnv, buildTaskRuntimeEnv(sessionName, sessionCwd, prompt.taskBarrierTaskId));
  return raviEnv;
}

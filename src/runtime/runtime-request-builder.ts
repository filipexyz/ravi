import { isDeepStrictEqual } from "node:util";
import { activeQuotaWindow, beginQuotaEpisode, quotaEpisode } from "./credential-episode.js";
import { RUNTIME_TREE_ENV } from "./runtime-tree.js";
import {
  recordTurnPermissionDecisionTrace,
  summarizeTurnPermissionDecision,
  type TurnPermissionDecisionSummary,
} from "../permissions/source/turn-decision-trace.js";
import { getRecentHistory, type Message } from "../db.js";
import { captureRestartTurnAuthority, RESTART_TURN_AUTHORITY_METADATA_KEY } from "./daemon-restart-resume.js";
import { RESTART_RESUME_ATTEMPT_METADATA_KEY } from "./restart-turn-recovery.js";
import { reopenThreadsForDeliveredInstructions } from "../channels/slack/thread-instruction-delivery.js";
import { DEFAULT_DELIVERY_BARRIER } from "../delivery-barriers.js";
import { getSessionByName, type AgentConfig, type SessionEntry } from "../router/index.js";
import { type ContextRecord, dbGetChat, dbGetSessionDefaultChatId, dbGetSetting } from "../router/router-db.js";
import { markSessionTriggerOwnerLent, sessionHoldsTriggerOwnerHistory } from "../router/sessions.js";
import { configStore } from "../config-store.js";
import { applyProviderModelRule } from "./model-catalog.js";
import { validateRuntimeModelSelector } from "./model-validation.js";
import {
  buildRuntimeTracePromptSectionMetadata,
  createSessionTraceTurnId,
  recordAdapterRequestTrace,
  recordRuntimeMcpNameOverlap,
  recordRuntimeMcpServersReport,
  recordTerminalTurnTrace,
  recordRuntimeTraceEvent,
  summarizeRuntimeCapabilities,
  type RuntimeTraceAdapterRequestInput,
} from "../session-trace/runtime-trace.js";
import { describeTurnActingFor } from "./turn-acting-for.js";
import type { TaskRuntimeResolution } from "../tasks/types.js";
import { failureNoticeSource } from "./failure-notice.js";
import { classifyTurnProvenance } from "./turn-provenance.js";
import { isSessionRelayTurn } from "./turn-origin.js";
import { buildTurnReplyTarget } from "./turn-reply-target.js";
import { triggerAuthorityLendsOwner } from "../triggers/authority.js";
import { resolveAgentSkills } from "./allowed-skills.js";
import { terminalizePendingChannelMessages } from "./pending-channel-turns.js";
import type { RuntimeCrashRecoveryCoordinator } from "./crash-recovery.js";
import {
  createRuntimeMessageGenerator,
  pickRuntimeTurnAuthorityEnvelope,
  type RuntimeMessageGeneratorOptions,
  type RuntimeTurnPromptTransform,
  withoutSharedTriggerAuthority,
  withoutTriggerAuthority,
} from "./delivery-queue.js";
import type { RuntimeRestartNotices } from "./restart-notice.js";
import { commitRenderedSignals, releaseRenderedSignals, renderSignalsForTurn } from "../signals/render.js";
import {
  INBOX_DRAIN_ON_HEARTBEAT_SETTING,
  type InboxTurnBlock,
  type InboxTurnMessage,
  type InboxTurnOutcome,
  prepareInboxTurnBlock,
} from "../session-inbox/turn.js";
import {
  type InboxOwnerDeps,
  type InboxOwnerPrompt,
  isInboxOwnerSession,
  isInboxOwnerTurn,
} from "../session-inbox/owner.js";
import { normalizePromptTaskBarrierTaskId } from "./host-env.js";
import { markRuntimeTaskAcceptedForPrompt, resolveRuntimeForPrompt } from "./task-runtime-context.js";
import { getRuntimeToolAccessMode, toolPermissionFromApproval } from "./host-services.js";
import {
  isExplicitLocalRuntimeAbort,
  resolveRuntimeToolEffectFence,
  type RuntimeHostStreamingSession,
  type RuntimeMessageTarget,
  type RuntimeUserMessage,
} from "./host-session.js";
import { bootstrapBinding, type RuntimeLaunchPrompt } from "./message-types.js";
import { runtimeChannelsMatch, runtimeChatIdsOverlap, sourceMatchesChat } from "./session-chat-identity.js";
import { bindIsolatedReply } from "../cron/isolated-reply.js";
import { admittedIsolatedReply } from "../cron/run-db.js";
import { resolveSessionOutputTargetPreserving } from "./session-output-target.js";
import { isObserverRuntimeSessionName } from "./session-pool.js";
import {
  readRuntimeCredentialSessionMetadata,
  isRuntimeCredentialSessionCompatible,
  resolveRuntimeCredentialAttemptBinding,
  runtimeCredentialLocalOnlyTargets,
  serializeRuntimeCredentialAttemptBinding,
} from "./credential-resolver.js";
import {
  bindRuntimeCredentialAttemptTurn,
  completeRuntimeCredentialAttempt,
  getRuntimeCredentialHealth,
  markRuntimeCredentialAttemptStarted,
  reserveRuntimeCredentialAttempt,
} from "./credential-store.js";
import { describeRuntimeCredentialOutage, RuntimeCredentialUnavailableError } from "./credential-unavailable.js";
import { attachesRemoteSpawn, buildRuntimeHostAttachments } from "./runtime-host-attachments.js";
import { resolveObservationAllowedTools } from "./observation-plane.js";
import { resolveRuntimeContext } from "./context-registry.js";
import { guardNativeToolCalls, readInitialNativeDynamicTools } from "./native-tools.js";
import { prepareRuntimeProviderBootstrap } from "./runtime-provider-bootstrap.js";
import {
  buildRuntimeRequestContext,
  buildRuntimeRequestEnv,
  refreshRuntimeRequestContextForTurn,
  startActiveRuntimeRequestContextLease,
} from "./runtime-request-context.js";
import { resolveRuntimeSessionContinuity } from "./runtime-session-continuity.js";
import { isSkillAuthorizedForAgent } from "./skill-authorization.js";
import { isStoredSkillVisibilityCompatible } from "./skill-visibility.js";
import { nativeTaskTurnAuthority } from "../permissions/source/hold.js";
import { buildRuntimeContextRecoveryPrompt } from "./context-window-recovery.js";
import { resolvePersistedUserText } from "./session-surface-hint.js";
import { validateRuntimeSessionState } from "./session-state.js";
import type { RuntimeResumeDecision } from "./session-resolver.js";
import { buildRuntimeSystemPrompt } from "./runtime-system-prompt.js";
import { providerWorkspaceInstructions, resolveSessionWorkspaceInstructions } from "./workspace-instructions-mode.js";
import { DECISIONS_SECTION_ID, refreshDecisionsForTurn } from "../decisions/prompt.js";
import { closedHandoffsBlock } from "../handoffs/freshness.js";
import {
  MODEL_BROKER_REQUIRED_SETTING,
  MODEL_BROKER_MIN_LEASE_REMAINING_MS,
  assertRuntimeModelBrokerCapability,
  buildRuntimeModelBrokerAttemptBinding,
  buildRuntimeModelBrokerBinding,
  isRuntimeModelBrokerPhysicalBindingCompatible,
  resolveRequiredRuntimeModelBrokerSelection,
  reportRuntimeModelBrokerAttempt,
  serializeRuntimeModelBrokerBinding,
  type RuntimeModelBrokerBinding,
} from "./model-broker.js";
import { createModelBroker } from "./model-broker-registry.js";
import { reportAbandonedPlan } from "./model-broker-abandonment.js";
import {
  buildRuntimeModelBrokerPlanIdentity,
  claimRuntimeModelBrokerPlan,
  type ClaimedRuntimeModelBrokerPlan,
} from "./model-broker-planning.js";
import type { RuntimeCredentialAttemptBinding } from "./credential-types.js";
import { isolateSelectedClaudeAuthEnv } from "./credential-secret-shape.js";
import {
  buildRuntimeCredentialProfileEnv,
  formatRuntimeCredentialResolutionFailure,
} from "./credential-profile-env.js";
import { resolveRuntimeCredentialUpstreamProvider } from "./credential-upstream.js";
export { buildRuntimeCredentialProfileEnv, formatRuntimeCredentialResolutionFailure };
export { resolveRuntimeCredentialUpstreamProvider };
import { logger } from "../utils/logger.js";
import { RAVI_TURN_HELD_BELOW_AGENT_ENV } from "../permissions/source/hold.js";
import type {
  RuntimeAppHookCallOptions,
  RuntimeApprovalResult,
  RuntimeCapabilities,
  RuntimeHostServices,
  RuntimeMcpServerDetail,
  RuntimeProviderId,
  RuntimeDynamicToolCallRequest,
  RuntimeStartRequest,
  SessionRuntimeProvider,
} from "./types.js";

const CRASH_RECOVERY_APPROVAL_OWNERSHIP_CHANGED_REASON =
  "Runtime action approval denied because durable turn ownership changed before authorization completed.";
const runtimeRequestLog = logger.child("runtime-request");

/** Signals render failures since start; each one also logs a warning (runtime/signals CLI contract). */
let signalRenderFailures = 0;
export function getSignalRenderFailureCount(): number {
  return signalRenderFailures;
}

/** Session inbox render failures since start; each one also logs a warning (runtime/session-inbox). */
let inboxRenderFailures = 0;
export function getInboxRenderFailureCount(): number {
  return inboxRenderFailures;
}

/**
 * Reserves and renders the deferred notices for a draining turn. A failure keeps the turn going
 * without the block, and the items stay `pending`.
 */
export function prepareInboxForTurn(
  sessionName: string,
  deliverableMessages: readonly InboxTurnMessage[],
  sessionKey: string | null = null,
  ownerDeps: InboxOwnerDeps = {},
): InboxTurnBlock | null {
  try {
    return prepareInboxTurnBlock({
      sessionName,
      messages: deliverableMessages,
      drainOnHeartbeat: dbGetSetting(INBOX_DRAIN_ON_HEARTBEAT_SETTING) === "true",
      isOwnerTurn: (prompt) => isInboxOwnerTurn(prompt as InboxOwnerPrompt | undefined, ownerDeps),
      isOwnerSession: () => isInboxOwnerSession(sessionKey, ownerDeps),
    });
  } catch (error) {
    inboxRenderFailures += 1;
    runtimeRequestLog.warn("Session inbox render failed; turn continues without the block", {
      sessionName,
      failures: inboxRenderFailures,
      error,
    });
    return null;
  }
}

/**
 * Settles the inbox reservation together with the rest of the turn prompt: committed when the
 * prompt reaches the provider, released when the turn never starts.
 */
export function composeInboxWithTurnPrompt(
  inbox: Pick<InboxTurnBlock, "commit" | "release"> | null,
  rest: string | RuntimeTurnPromptTransform,
): string | RuntimeTurnPromptTransform {
  if (!inbox) return rest;
  if (typeof rest === "string") return { prompt: rest, commit: inbox.commit, release: inbox.release };
  return {
    prompt: rest.prompt,
    // The inbox settles even when the other settlement throws: its error still propagates.
    commit: () => {
      try {
        rest.commit?.();
      } finally {
        inbox.commit();
      }
    },
    release: (reason: string) => {
      try {
        rest.release?.(reason);
      } finally {
        inbox.release(reason);
      }
    },
  };
}

export interface InboxTurnEndState {
  interrupted: boolean;
  aborted: boolean;
  /** The first terminal status recorded for this physical turn, if any (crash recovery latch). */
  terminalStatus?: string | null;
}

/**
 * How a turn that carried an inbox block ended. Only an explicit `complete` terminal of the same
 * turn delivers the items: a failed, timed out, interrupted or unrecorded end returns them, so a
 * notice is repeated rather than lost.
 */
export function inboxTurnOutcome(state: InboxTurnEndState): InboxTurnOutcome {
  if (state.interrupted || state.aborted) return "aborted";
  return state.terminalStatus === "complete" ? "completed" : "aborted";
}

/** Settles an inbox block at the end of its turn. Never throws: a failure is logged and counted. */
export function settleInboxTurn(inbox: Pick<InboxTurnBlock, "finish">, state: InboxTurnEndState): void {
  try {
    inbox.finish(inboxTurnOutcome(state));
  } catch (error) {
    inboxRenderFailures += 1;
    runtimeRequestLog.warn("Session inbox settlement failed; a stale reservation returns the items later", {
      failures: inboxRenderFailures,
      error,
    });
  }
}

/** What the inbox wiring reads from the streaming session when a turn ends. */
export type InboxTurnSessionState = Pick<RuntimeHostStreamingSession, "interrupted" | "abortController"> & {
  currentCrashRecoveryTerminal?: { status: string } | null;
};

/**
 * The inbox wiring of one runtime session (runtime/session-inbox): `beginTurn` reserves and renders
 * the block for the turn being yielded, `endTurn` settles it from the session's terminal state. A
 * release before the turn starts settles the block once, so `endTurn` never settles it again.
 */
export function createInboxTurnWiring(input: {
  sessionName: string;
  sessionKey: string | null;
  session: InboxTurnSessionState;
  ownerDeps?: InboxOwnerDeps;
}): {
  beginTurn: (
    combinedPrompt: string,
    deliverableMessages: readonly InboxTurnMessage[],
  ) => {
    prompt: string;
    inbox: Pick<InboxTurnBlock, "commit" | "release"> | null;
  };
  endTurn: () => void;
} {
  let current: InboxTurnBlock | null = null;
  return {
    beginTurn: (combinedPrompt, deliverableMessages) => {
      const inbox = prepareInboxForTurn(input.sessionName, deliverableMessages, input.sessionKey, input.ownerDeps);
      if (!inbox) {
        current = null;
        return { prompt: combinedPrompt, inbox: null };
      }
      const turn: InboxTurnBlock = {
        ...inbox,
        release: (reason: string) => {
          if (current === turn) current = null;
          inbox.release(reason);
        },
      };
      current = turn;
      return { prompt: `${inbox.block}\n\n${combinedPrompt}`, inbox: turn };
    },
    endTurn: () => {
      // The inbox block is confirmed only by a turn that completed (runtime/session-inbox).
      const turn = current;
      current = null;
      if (!turn) return;
      settleInboxTurn(turn, {
        interrupted: input.session.interrupted === true,
        aborted: input.session.abortController.signal.aborted,
        terminalStatus: input.session.currentCrashRecoveryTerminal?.status ?? null,
      });
    },
  };
}

class RuntimeCrashRecoveryApprovalOwnershipChangedError extends Error {
  constructor() {
    super(CRASH_RECOVERY_APPROVAL_OWNERSHIP_CHANGED_REASON);
    this.name = "RuntimeCrashRecoveryApprovalOwnershipChangedError";
  }
}

export interface RuntimeStartRequestBuildOptions {
  runId: string;
  sessionName: string;
  prompt: RuntimeLaunchPrompt;
  session: SessionEntry;
  agent: AgentConfig;
  runtimeProviderId: RuntimeProviderId;
  runtimeProvider: SessionRuntimeProvider;
  runtimeCapabilities: RuntimeCapabilities;
  sessionCwd: string;
  dbSessionKey: string;
  model: string;
  /** Global default model, the fallback when no layer sets one for a turn. */
  configModel?: string;
  runtimeResolution: TaskRuntimeResolution;
  storedRuntimeSessionParams: Record<string, unknown> | undefined;
  storedProviderSessionId?: string;
  canResumeStoredSession: boolean;
  resumeDecision?: RuntimeResumeDecision;
  resolvedSource?: RuntimeMessageTarget;
  approvalSource?: RuntimeMessageTarget;
  streamingSession: RuntimeHostStreamingSession;
  stashedMessages: Map<string, RuntimeUserMessage[]>;
  beforeStashPull?: (pending?: RuntimeUserMessage[]) => undefined | (() => void);
  judgeFirstPull?: (messages: RuntimeUserMessage[]) => RuntimeUserMessage[];
  restartNotices?: RuntimeRestartNotices;
  defaultRuntimeProviderId: RuntimeProviderId;
  crashRecovery: RuntimeCrashRecoveryCoordinator;
  modelBrokerPlanClaim?: ClaimedRuntimeModelBrokerPlan;
  /**
   * Runtime tree token (`runtime-tree.ts`): exported to the runtime process so the
   * jobs wrapper can end the tool calls of this runtime when it ends.
   */
  runtimeTreeToken?: string;
  onCapacityRetryExhausted?: RuntimeMessageGeneratorOptions["onCapacityRetryExhausted"];
  onCapacityRetryCancelled?: RuntimeMessageGeneratorOptions["onCapacityRetryCancelled"];
}

export interface RuntimeStartRequestBuildResult {
  runtimeRequest: RuntimeStartRequest;
  toolContext: Record<string, unknown>;
  runtimeCredentialAttempt?: RuntimeCredentialAttemptBinding;
}

export function installCrashRecoveryApprovalFences(options: {
  hostServices: RuntimeHostServices;
  streamingSession: Pick<
    RuntimeHostStreamingSession,
    "currentCrashRecoveryAttemptId" | "currentTurnToolStarted" | "externalApprovalWait"
  >;
  crashRecovery: Pick<RuntimeCrashRecoveryCoordinator, "markTurnAttemptSafety">;
}): void {
  const { hostServices, streamingSession, crashRecovery } = options;
  const authorizeCapability = hostServices.authorizeCapability.bind(hostServices);
  const authorizeCommandExecution = hostServices.authorizeCommandExecution.bind(hostServices);
  const authorizeToolUse = hostServices.authorizeToolUse.bind(hostServices);
  const requestUserInput = hostServices.requestUserInput.bind(hostServices);

  const denyOwnershipChanged = (): RuntimeApprovalResult => ({
    approved: false,
    reason: CRASH_RECOVERY_APPROVAL_OWNERSHIP_CHANGED_REASON,
  });

  const denyCapabilityOwnershipChanged = () => ({
    allowed: false,
    inherited: false,
    reason: CRASH_RECOVERY_APPROVAL_OWNERSHIP_CHANGED_REASON,
  });

  /**
   * One authorization call can ask for several approvals (tool, then
   * executable). The wait is announced once per call and closed when it returns.
   */
  const trackExternalApprovalWait = () => {
    let waiting = false;
    return {
      begin: () => {
        if (waiting) return;
        waiting = true;
        streamingSession.externalApprovalWait?.begin();
      },
      end: () => {
        if (!waiting) return;
        waiting = false;
        streamingSession.externalApprovalWait?.end();
      },
    };
  };

  const createBeforeExternalApprovalFence = (attemptId: string, onWait?: () => void) => () => {
    if (streamingSession.currentCrashRecoveryAttemptId !== attemptId) {
      throw new RuntimeCrashRecoveryApprovalOwnershipChangedError();
    }
    crashRecovery.markTurnAttemptSafety({ attemptId, materializedOutput: true });
    if (streamingSession.currentCrashRecoveryAttemptId !== attemptId) {
      throw new RuntimeCrashRecoveryApprovalOwnershipChangedError();
    }
    onWait?.();
  };

  const authorizeWithFence = async (
    authorize: (beforeExternalApproval: () => void) => Promise<RuntimeApprovalResult>,
  ): Promise<RuntimeApprovalResult> => {
    const attemptId = streamingSession.currentCrashRecoveryAttemptId;
    if (!attemptId) {
      return denyOwnershipChanged();
    }
    let result: RuntimeApprovalResult;
    const wait = trackExternalApprovalWait();
    try {
      result = await authorize(createBeforeExternalApprovalFence(attemptId, wait.begin));
    } catch (error) {
      if (error instanceof RuntimeCrashRecoveryApprovalOwnershipChangedError) {
        return denyOwnershipChanged();
      }
      throw error;
    } finally {
      wait.end();
    }

    if (streamingSession.currentCrashRecoveryAttemptId !== attemptId) {
      return denyOwnershipChanged();
    }
    if (!result.approved) return result;

    // This is the last host-owned boundary before an approved command or tool
    // can produce an external effect. The marker must be durable before allow.
    crashRecovery.markTurnAttemptSafety({ attemptId, startedTool: true });
    if (streamingSession.currentCrashRecoveryAttemptId !== attemptId) {
      return denyOwnershipChanged();
    }
    // Approval is itself the final host boundary before a side effect. Keep the
    // volatile retry guard aligned with the durable safety marker even when an
    // adapter never emits a later tool.started event.
    streamingSession.currentTurnToolStarted = true;
    return result;
  };

  const authorizeCapabilityWithFence: RuntimeHostServices["authorizeCapability"] = async (request) => {
    const attemptId = streamingSession.currentCrashRecoveryAttemptId;
    if (!attemptId) {
      return denyCapabilityOwnershipChanged();
    }

    let result: Awaited<ReturnType<RuntimeHostServices["authorizeCapability"]>>;
    const wait = trackExternalApprovalWait();
    try {
      result = await authorizeCapability({
        ...request,
        beforeExternalApproval: createBeforeExternalApprovalFence(attemptId, wait.begin),
      });
    } catch (error) {
      if (error instanceof RuntimeCrashRecoveryApprovalOwnershipChangedError) {
        return denyCapabilityOwnershipChanged();
      }
      throw error;
    } finally {
      wait.end();
    }
    if (streamingSession.currentCrashRecoveryAttemptId !== attemptId) {
      return denyCapabilityOwnershipChanged();
    }
    return result;
  };

  const requestUserInputWithFence: RuntimeHostServices["requestUserInput"] = async (request) => {
    const attemptId = streamingSession.currentCrashRecoveryAttemptId;
    if (!attemptId) {
      return denyOwnershipChanged();
    }

    let result: RuntimeApprovalResult;
    try {
      result = await requestUserInput({
        ...request,
        beforeExternalApproval: createBeforeExternalApprovalFence(attemptId),
      });
    } catch (error) {
      if (error instanceof RuntimeCrashRecoveryApprovalOwnershipChangedError) {
        return denyOwnershipChanged();
      }
      throw error;
    }
    if (streamingSession.currentCrashRecoveryAttemptId !== attemptId) {
      return denyOwnershipChanged();
    }
    return result;
  };

  // Provider bootstrap closures (notably Codex approveRuntimeRequest) capture
  // this object by reference. Mutating the same object keeps adapters unaware
  // of the ledger while fencing capability, tool, command, and user-input boundaries.
  hostServices.authorizeCapability = authorizeCapabilityWithFence;
  hostServices.authorizeCommandExecution = (request) =>
    authorizeWithFence((beforeExternalApproval) => authorizeCommandExecution({ ...request, beforeExternalApproval }));
  hostServices.authorizeToolUse = (request) =>
    authorizeWithFence((beforeExternalApproval) => authorizeToolUse({ ...request, beforeExternalApproval }));
  hostServices.requestUserInput = requestUserInputWithFence;
}

export function resolveRuntimePromptSource(
  prompt: RuntimeLaunchPrompt,
  session: SessionEntry,
): RuntimeMessageTarget | undefined {
  if (prompt._cronReplyMissing) return undefined;
  if (isSessionRelayTurn(prompt)) {
    // Session-relay operator/HTTP/app send is a session destination.
    // Leftover lastChannel/lastTo and the origin chat binding are not inbound.
    const explicit = prompt.source;
    if (!explicit || isLeftoverLastChannelSource(explicit, session)) {
      return undefined;
    }
    const resolved = enrichSourceFromSessionChatBinding(explicit, session);
    return resolved.channel === "tui" ? undefined : resolved;
  }

  let resolvedSource = prompt.source;
  if (resolvedSource) {
    resolvedSource = enrichSourceFromSessionChatBinding(resolvedSource, session);
  }
  if (!resolvedSource) {
    resolvedSource = resolveSourceFromSessionChatBinding(session);
  }
  if (!resolvedSource && session.lastChannel && session.lastTo) {
    resolvedSource = {
      channel: session.lastChannel,
      accountId: session.lastAccountId ?? "",
      chatId: session.lastTo,
    };
  }

  return resolvedSource?.channel === "tui" ? undefined : resolvedSource;
}

function isLeftoverLastChannelSource(
  source: Pick<RuntimeMessageTarget, "channel" | "chatId">,
  session: SessionEntry,
): boolean {
  const channel = source.channel?.trim();
  const chatId = source.chatId?.trim();
  const lastChannel = session.lastChannel?.trim();
  const lastTo = session.lastTo?.trim();
  if (!channel || !chatId || !lastChannel || !lastTo) return false;
  return runtimeChannelsMatch(channel, lastChannel) && runtimeChatIdsOverlap(chatId, lastTo);
}

function splitCanonicalPlatformChat(platformChatId: string): { chatId: string; threadId?: string } {
  const separator = platformChatId.indexOf("#");
  if (separator === -1) return { chatId: platformChatId };
  const chatId = platformChatId.slice(0, separator);
  const threadId = platformChatId.slice(separator + 1);
  return threadId ? { chatId, threadId } : { chatId };
}

function resolveSourceFromSessionChatBinding(session: SessionEntry): RuntimeMessageTarget | undefined {
  const chatId = dbGetSessionDefaultChatId(session.sessionKey);
  if (!chatId) return undefined;
  const chat = dbGetChat(chatId);
  if (!chat) return undefined;
  const accountId = configStore.resolveAccountName(chat.instanceId) ?? session.lastAccountId ?? chat.instanceId;
  if (!accountId) return undefined;
  const target = splitCanonicalPlatformChat(chat.platformChatId);
  return {
    channel: chat.channel,
    accountId,
    instanceId: chat.instanceId,
    canonicalChatId: chat.id,
    ...target,
  };
}

function enrichSourceFromSessionChatBinding(source: RuntimeMessageTarget, session: SessionEntry): RuntimeMessageTarget {
  if (source.canonicalChatId) return source;
  const chatId = dbGetSessionDefaultChatId(session.sessionKey);
  if (!chatId) return source;
  const chat = dbGetChat(chatId);
  if (!chat || !isSourceForChat(source, chat)) return source;
  return {
    ...source,
    instanceId: source.instanceId ?? chat.instanceId,
    canonicalChatId: chat.id,
  };
}

function isSourceForChat(source: RuntimeMessageTarget, chat: NonNullable<ReturnType<typeof dbGetChat>>): boolean {
  return sourceMatchesChat(source, chat);
}

export async function buildRuntimeStartRequest(
  options: RuntimeStartRequestBuildOptions,
): Promise<RuntimeStartRequestBuildResult> {
  const lifecycle: { pendingModelBroker?: PendingModelBrokerAttempt } = {};
  try {
    return await buildRuntimeStartRequestInternal(options, lifecycle);
  } catch (error) {
    if (options.modelBrokerPlanClaim) {
      await reportAbandonedPlan(options.modelBrokerPlanClaim, "runtime_request_build_failed");
    } else if (lifecycle.pendingModelBroker) {
      await reportAbandonedModelBrokerBinding(lifecycle.pendingModelBroker, options.dbSessionKey);
    }
    throw error;
  }
}

async function buildRuntimeStartRequestInternal(
  options: RuntimeStartRequestBuildOptions,
  lifecycle: { pendingModelBroker?: PendingModelBrokerAttempt },
): Promise<RuntimeStartRequestBuildResult> {
  const {
    runId,
    sessionName,
    prompt,
    session,
    agent,
    runtimeProviderId,
    runtimeProvider,
    runtimeCapabilities,
    sessionCwd,
    dbSessionKey,
    model,
    runtimeResolution,
    storedRuntimeSessionParams,
    storedProviderSessionId,
    canResumeStoredSession,
    resolvedSource,
    approvalSource,
    streamingSession,
    stashedMessages,
    defaultRuntimeProviderId,
    crashRecovery,
  } = options;
  const toolEffectFence = resolveRuntimeToolEffectFence(runtimeProviderId, runtimeCapabilities.tools.permissionMode);
  streamingSession.toolEffectFence = toolEffectFence;
  const preflightModel = options.modelBrokerPlanClaim?.plan.lease.model ?? model;
  if (!options.modelBrokerPlanClaim) {
    const validation = validateRuntimeModelSelector(runtimeProviderId, preflightModel);
    if (!validation.ok) throw new Error(validation.error ?? "Invalid runtime model configuration");
  }

  const { runtimeContext, toolContext, raviEnv } = buildRuntimeRequestContext({
    dbSessionKey,
    sessionName,
    sessionCwd,
    agent,
    prompt,
    runtimeProviderId,
    model: preflightModel,
    runtimeResolution,
    resolvedSource,
    approvalSource,
  });
  // In raviEnv, not only in the first env: a credential rotation rebuilds the env from raviEnv.
  if (options.runtimeTreeToken) raviEnv[RUNTIME_TREE_ENV] = options.runtimeTreeToken;

  const modelBrokerSelection =
    options.modelBrokerPlanClaim?.plan.selection ??
    resolveRequiredRuntimeModelBrokerSelection(agent, dbGetSetting(MODEL_BROKER_REQUIRED_SETTING) ?? undefined);
  const initialModelBrokerTurnId =
    options.modelBrokerPlanClaim?.plan.lease.turnId ?? (modelBrokerSelection ? createSessionTraceTurnId() : undefined);
  const upstreamProvider = resolveRuntimeCredentialUpstreamProvider(runtimeProviderId, model);
  const modelBrokerLease =
    options.modelBrokerPlanClaim?.plan.lease ??
    (modelBrokerSelection
      ? await (async () => {
          assertRuntimeModelBrokerCapability(runtimeCapabilities, runtimeProviderId);
          const runtimeId = process.env.RAVI_RUNTIME_ID?.trim();
          if (!runtimeId) {
            throw new Error("The model broker requires a public RAVI_RUNTIME_ID binding.");
          }
          return createModelBroker(modelBrokerSelection.brokerId).resolveRoute({
            profileRef: modelBrokerSelection.profileRef,
            runtimeId,
            agentId: agent.id,
            sessionKey: dbSessionKey,
            turnId: initialModelBrokerTurnId!,
          });
        })()
      : undefined);
  if (modelBrokerLease) {
    lifecycle.pendingModelBroker = {
      brokerId: modelBrokerLease.brokerId,
      attemptId: modelBrokerLease.attemptId,
      turnId: modelBrokerLease.turnId,
      leaseId: modelBrokerLease.leaseId,
      runtimeId: modelBrokerLease.runtimeId,
      sessionKey: dbSessionKey,
    };
  }
  const modelBroker = modelBrokerSelection
    ? buildRuntimeModelBrokerBinding({
        selection: modelBrokerSelection,
        lease: modelBrokerLease!,
        runtimeCapabilities,
        expectedRuntimeProvider: runtimeProviderId,
      })
    : undefined;
  const effectiveModel = modelBroker?.model ?? model;
  const previousSlot = readRuntimeCredentialSessionMetadata(storedRuntimeSessionParams);
  const quotaOwner = { sessionKey: dbSessionKey, agentId: agent.id, runtimeProvider: runtimeProviderId, model };
  const episode = modelBroker
    ? null
    : (quotaEpisode(quotaOwner) ??
      (previousSlot?.runtimeProvider === runtimeProviderId &&
      !previousSlot.modelBrokerId &&
      activeQuotaWindow(previousSlot.credentialId)
        ? beginQuotaEpisode(quotaOwner, previousSlot.credentialId)
        : null));
  if (episode) streamingSession.quotaEpisodeId = episode.episode;
  const credentialResolution = modelBroker
    ? {
        attemptBinding: buildRuntimeModelBrokerAttemptBinding(modelBroker, dbSessionKey),
        selected: null,
        candidates: [],
        rejected: [],
        managedPoolConfigured: true,
      }
    : await resolveRuntimeCredentialAttemptBinding({
        ...(episode ? { recoveringQuota: true } : {}),
        runtimeProvider: runtimeProviderId,
        upstreamProvider,
        model,
        agentId: agent.id,
        sessionKey: dbSessionKey,
        sessionName,
        runId,
      });
  if (!credentialResolution.attemptBinding && (episode || credentialResolution.managedPoolConfigured)) {
    const now = Date.now();
    throw new RuntimeCredentialUnavailableError({
      message: formatRuntimeCredentialResolutionFailure(runtimeProviderId, model, credentialResolution.rejected, {
        ...(upstreamProvider ? { upstreamProvider } : {}),
        agentId: agent.id,
      }),
      selection: {
        ...(episode ? { recoveringQuota: true } : {}),
        runtimeProvider: runtimeProviderId,
        ...(upstreamProvider ? { upstreamProvider } : {}),
        ...(model ? { model } : {}),
        agentId: agent.id,
      },
      rejected: credentialResolution.rejected,
      outage: {
        ...describeRuntimeCredentialOutage(credentialResolution.rejected, getRuntimeCredentialHealth, now),
        ...(episode
          ? {
              providerResetAt: credentialResolution.rejected
                .flatMap(({ credentialId, reason }) => {
                  if (reason !== "status:exhausted" && reason !== "status:cooldown") return [];
                  const reset = activeQuotaWindow(credentialId, now)?.provider_reset;
                  return reset && reset > now ? [reset] : [];
                })
                .sort((a, b) => a - b)[0],
            }
          : {}),
      },
      now,
    });
  }
  // A secret Ravi keeps on this host only (remoteForward=false) never goes to a provider on another host: the start
  // is refused before anything is sent, and the reserved attempt is released.
  const localOnlyTargets = credentialResolution.attemptBinding
    ? runtimeCredentialLocalOnlyTargets(credentialResolution.attemptBinding.bindings)
    : [];
  if (localOnlyTargets.length > 0 && attachesRemoteSpawn(runtimeCapabilities, agent)) {
    const credential = credentialResolution.attemptBinding;
    if (credential?.attemptId) {
      completeRuntimeCredentialAttempt(credential.attemptId, {
        status: "abandoned",
        metadata: { reason: "local_only_secret_on_remote_agent" },
      });
      credential.attemptId = undefined;
    }
    throw new Error(
      `Agent ${agent.id} runs its provider on another host, and credential ${credential?.label ?? "selected"} ` +
        `keeps ${localOnlyTargets.join(", ")} on this host only. Give the agent a credential its remote host may ` +
        "receive, or run it locally.",
    );
  }
  if (credentialResolution.attemptBinding) {
    (toolContext as Record<string, unknown>).runtimeCredential = serializeRuntimeCredentialAttemptBinding(
      credentialResolution.attemptBinding,
    );
  }
  if (modelBroker) {
    assertModelBrokerAttemptBinding(credentialResolution.attemptBinding);
    (toolContext as Record<string, unknown>).modelBroker = serializeRuntimeModelBrokerBinding(modelBroker);
  }

  const preparedBootstrap = await prepareRuntimeProviderBootstrap({
    runtimeProvider,
    runtimeCapabilities,
    agent,
    sessionName,
    sessionCwd,
    resolvedSource,
    approvalSource,
    toolContext,
    context: runtimeContext,
    session,
    ...(modelBroker ? { modelBroker } : {}),
    // Resolved lazily: the event loop installs its listener after this request
    // is built, and the gate must observe whichever loop currently owns the stream.
    onSkillGatePersisted: (skillVisibility, info) => streamingSession.onSkillGatePersisted?.(skillVisibility, info),
  });
  const { hostServices, providerBootstrap, runtimePlugins } = preparedBootstrap;
  const hiddenSkills = preparedBootstrap.hiddenSkills ?? [];
  installCrashRecoveryApprovalFences({ hostServices, streamingSession, crashRecovery });
  const providerEnv = mergeProviderCredentialEnv(
    providerBootstrap?.env,
    buildRuntimeCredentialProfileEnv(runtimeProviderId, credentialResolution.attemptBinding ?? undefined),
    credentialResolution.attemptBinding?.resolvedEnv,
  );
  const baselineRuntimeEnv = buildRuntimeRequestEnv({
    raviEnv,
    runtimeCapabilities,
    forceSanitizeSecrets: Boolean(modelBroker),
    runtimeProviderId,
  });
  const runtimeEnv = buildRuntimeRequestEnv({
    raviEnv,
    ...(providerEnv ? { providerEnv } : {}),
    runtimeCapabilities,
    forceSanitizeSecrets: Boolean(modelBroker),
    runtimeProviderId,
  });
  const selectedCredential = credentialResolution.attemptBinding ?? undefined;
  const blockedProcessAuthEnvKeys = isolateSelectedClaudeAuthEnv({
    runtimeProviderId,
    binding: selectedCredential,
    runtimeEnv,
  });
  if (selectedCredential && blockedProcessAuthEnvKeys.length > 0) {
    selectedCredential.blockedProcessAuthEnvKeys = blockedProcessAuthEnvKeys;
    runtimeRequestLog.warn("Selected Claude credential blocks inherited process auth env", {
      credentialId: selectedCredential.credentialId,
      label: selectedCredential.label,
      authMethod: selectedCredential.authMethod ?? null,
      blockedEnvKeys: blockedProcessAuthEnvKeys,
    });
    (toolContext as Record<string, unknown>).runtimeCredential =
      serializeRuntimeCredentialAttemptBinding(selectedCredential);
  }
  let activeProviderEnvKeys = resolveRuntimeProviderEnvKeys(providerEnv, raviEnv, runtimeEnv);
  const canUseTool = async (toolName: string, input: Record<string, unknown>, options?: RuntimeAppHookCallOptions) => {
    const result = await hostServices.authorizeToolUse({ toolName, input, ...(options ?? {}) });
    return toolPermissionFromApproval(result, toolName, input);
  };

  const resolvedAllowedSkills = resolveAgentSkills(agent.id, {
    capabilitiesOverride: runtimeContext.capabilities.length > 0 ? runtimeContext.capabilities : undefined,
  });
  const allowedSkills =
    resolvedAllowedSkills.hasConfiguration && resolvedAllowedSkills.allowlist.length > 0
      ? resolvedAllowedSkills.allowlist
      : undefined;
  const hostDynamicToolsMode = runtimeCapabilities.dynamicTools.mode === "host";
  const nativeDynamicToolSet = hostDynamicToolsMode && runtimeCapabilities.dynamicTools.set === "native";
  // The lease can stop locally even if persistence fails. Conversely a stored
  // revocation or expiry can precede renewal (and narrowed relays never renew).
  // Resolve without extending the lease before both discovery and admission.
  const listTurnDynamicTools = nativeDynamicToolSet
    ? () => {
        if (runtimeContext.revokedAt !== undefined) return [];
        const current = resolveRuntimeContext(runtimeContext.contextKey, { touch: false });
        if (current?.contextId !== runtimeContext.contextId) return [];
        // The host uses the shared snapshot. Never advertise stale grants.
        if (!isDeepStrictEqual(current.capabilities, runtimeContext.capabilities)) return [];
        return hostServices.listNativeDynamicTools();
      }
    : () => hostServices.listDynamicTools();
  // A native list that cannot be read starts the turn with none, as every later read does; the
  // provider reads the list again for each turn.
  const hostDynamicTools = !hostDynamicToolsMode
    ? []
    : nativeDynamicToolSet
      ? readInitialNativeDynamicTools(listTurnDynamicTools)
      : listTurnDynamicTools();
  const observationAllowedTools = resolveObservationAllowedTools(prompt._observation?.permissionGrants);
  const canResumeSkillSession = isStoredSkillVisibilityCompatible(
    storedRuntimeSessionParams,
    allowedSkills,
    undefined,
    (skillId) => isSkillAuthorizedForAgent(agent.id, skillId, { capabilities: runtimeContext.capabilities }),
  );
  // Recovery never forks a parent or reuses a handle, even with matching compatibility keys.
  const credentialCompatible =
    !episode && isRuntimeCredentialSessionCompatible(storedRuntimeSessionParams, credentialResolution.attemptBinding);
  const canResumeCredentialSession = canResumeStoredSession && canResumeSkillSession && credentialCompatible;
  // Ordinary input is already in history. Bound input is saved only at yield,
  // so a matching earlier row belongs to a different delivery.
  // A stateless observer delivery starts with no earlier deliveries: no recovered history either.
  const statelessObservation = prompt._observation?.memory === "none";
  // A provider that never resumes the session's conversation on a held turn (a contact's turn) still gets the stored
  // session id, so the session's own thread is kept for later turns, but the held turn itself starts fresh: send it
  // the session's durable history, as on a cold start. Only this session's history is read.
  const heldTurnStartsFresh =
    raviEnv[RAVI_TURN_HELD_BELOW_AGENT_ENV] === "1" && runtimeCapabilities.resumesHeldTurns === false;
  const history =
    (canResumeCredentialSession && !heldTurnStartsFresh) || statelessObservation
      ? []
      : getRecentHistory(sessionName, 48).filter((message) => message.id > (session.historyResetAfterId ?? 0));
  const lastMessage = history.at(-1);
  if (
    !prompt[bootstrapBinding] &&
    lastMessage?.role === "user" &&
    lastMessage.content === resolvePersistedUserText(prompt)
  )
    history.pop();
  const { forkFromProviderSessionId, resumeProviderSessionId } = resolveRuntimeSessionContinuity({
    dbSessionKey,
    runtimeProviderId,
    supportsSessionFork: !episode && runtimeCapabilities.supportsSessionFork,
    supportsSessionResume: runtimeCapabilities.supportsSessionResume,
    storedProviderSessionId,
    canResumeStoredSession: canResumeCredentialSession,
    defaultRuntimeProviderId,
    hasSessionHistory: history.length > 0 || session.historyResetAfterId !== undefined,
    isParentSessionCompatible: (parent) =>
      validateRuntimeSessionState({
        capabilities: runtimeCapabilities,
        storedProviderSessionId: parent.runtimeSessionDisplayId ?? parent.providerSessionId ?? parent.sdkSessionId,
        storedRuntimeSessionParams: parent.runtimeSessionParams,
        sessionCwd,
      }).valid &&
      isRuntimeCredentialSessionCompatible(parent.runtimeSessionParams, credentialResolution.attemptBinding) &&
      isStoredSkillVisibilityCompatible(parent.runtimeSessionParams, allowedSkills, undefined, (skillId) =>
        isSkillAuthorizedForAgent(agent.id, skillId, { capabilities: runtimeContext.capabilities }),
      ),
  });
  // The launch recovery is the usual cold-start recovery and only reaches a turn that is not held. A held turn on a
  // provider that does not resume it builds its own history when it is delivered (applySignalsToTurnPrompt), from the
  // chat and the inputs of that turn, whichever input the queue delivers first.
  const recovery =
    !resumeProviderSessionId && history.length > 0
      ? buildRuntimeContextRecoveryPrompt({
          sessionName,
          history,
          recoveryKind: "cold_start",
          latestUserRequest: "Use the current request after the recovered context below.",
        })
      : undefined;
  let launchRecoveryUsedByTurn = false;
  let recoveryPending = Boolean(recovery);
  let recoveryPendingIds: Set<string> | undefined;
  recordRuntimeTraceEvent({
    sessionKey: dbSessionKey,
    sessionName,
    agentId: agent.id,
    runId,
    provider: runtimeProviderId,
    model,
    eventType: "runtime.continuity",
    eventGroup: "runtime",
    status: "ready",
    payloadJson: {
      strategy: forkFromProviderSessionId
        ? "parent_fork"
        : resumeProviderSessionId
          ? "resume"
          : recovery
            ? "durable_history"
            : "fresh",
      reason: !canResumeStoredSession
        ? (options.resumeDecision?.reason ?? "provider_state_unavailable")
        : !canResumeSkillSession
          ? "skill_visibility_changed"
          : !credentialCompatible
            ? "credential_changed"
            : "resuming",
      canResumeStoredSession,
      skillCompatible: canResumeSkillSession,
      credentialCompatible,
      historyMessages: recovery?.messageCount ?? 0,
      historyChars: recovery?.chars ?? 0,
      historyTruncated: recovery?.truncated ?? false,
    },
  });
  // The turn the runtime is running, for the trace of what it reported loading.
  let currentTraceTurnId: string | null = null;
  // The permission this turn runs with, summarized when its context is refreshed and traced once the turn has an id.
  let turnPermissionDecision: TurnPermissionDecisionSummary | null = null;
  const { mcpServers, gatewayMcpServers, hooks, remoteSpawn } = buildRuntimeHostAttachments({
    runtimeCapabilities,
    agent,
    sessionName,
    sessionCwd,
    resolvedSource,
    approvalSource,
    streamingSession,
    crashRecovery,
    // Refreshed in place before each turn (refreshRuntimeRequestContextForTurn).
    getTurnContext: () => (toolContext.context as ContextRecord | undefined) ?? runtimeContext,
    onRuntimeReportedMcpServers: (report) =>
      recordRuntimeMcpServersReport(
        {
          sessionKey: dbSessionKey,
          sessionName,
          agentId: agent.id,
          runId,
          turnId: currentTraceTurnId,
          provider: runtimeProviderId,
        },
        report,
      ),
    onMcpNameOverlap: (names) =>
      recordRuntimeMcpNameOverlap(
        {
          sessionKey: dbSessionKey,
          sessionName,
          agentId: agent.id,
          runId,
          turnId: currentTraceTurnId,
          provider: runtimeProviderId,
        },
        names,
      ),
  });
  // A thread asked for with `--clean-context` runs without the workspace's instruction files:
  // left out of the prompt here, and kept from the provider's own discovery below.
  // The session's working directory never changes here: it is also the file boundary of a limited person.
  const workspaceSource = resolveSessionWorkspaceInstructions(dbSessionKey);
  const workspaceInstructions = providerWorkspaceInstructions(workspaceSource);
  const settingSources = agent.settingSources ?? ["project"];
  const { text: systemPromptAppend, sections: systemPromptSections } = await buildRuntimeSystemPrompt({
    agent,
    ctx: prompt.context,
    sessionName,
    cwd: sessionCwd,
    sessionRuntimeParams: session.runtimeSessionParams,
    runtimeContext,
    allowedSkills,
    workspaceSource,
    // Ravi leaves its copy out only when it knows Claude Code reads the same file in this process: the runtime says so
    // for this request's environment (a variable in it can switch the reading off), setting source `project` alone
    // (with `user`, ~/.claude settings could exclude it), no model broker (it runs Claude Code with `user` settings)
    // and no remote spawn (Claude Code runs on another machine, without `--setting-sources`, in another directory).
    // Anything else keeps Ravi's copy: twice is allowed, zero is not.
    runtimeReadsProjectInstructions:
      runtimeCapabilities.systemPrompt.readsProjectInstructions?.(runtimeEnv) === true &&
      settingSources.length === 1 &&
      settingSources[0] === "project" &&
      !modelBroker &&
      !remoteSpawn,
  });
  const systemPromptSectionMetadata = buildRuntimeTracePromptSectionMetadata(systemPromptSections);
  // What this runtime last carried of the decisions in force; live turns refresh it when it changes.
  let decisionsCarried: string | null =
    systemPromptSections.find((section) => section.id === DECISIONS_SECTION_ID)?.content ?? null;
  const decisionsInput = { agentId: agent.id, sessionKey: runtimeContext.sessionKey ?? dbSessionKey };
  const pluginNames = runtimePlugins.map((plugin) => plugin.path);
  const hostMcpServerNames = Object.keys(mcpServers ?? {});
  const hostMcpServerDetail: RuntimeMcpServerDetail[] = hostMcpServerNames.map((name) => ({
    name,
    kind: "host",
    transport: "in-process",
    era: null,
    toolCount: null,
    status: "attached",
  }));
  const toolAccessMode = getRuntimeToolAccessMode(runtimeCapabilities, agent.id, runtimeContext);
  let initialModelBrokerAttemptAvailable = Boolean(modelBroker);
  let pendingModelBrokerTurnId = initialModelBrokerTurnId;
  let turnRuntimeContextActivated = false;
  // The resolution the current turn runs with, recorded on its adapter trace.
  let currentTurnRuntimeResolution = runtimeResolution;
  const reserveModelBrokerAttemptForTurn = async (
    turnId: string,
    planned?: ClaimedRuntimeModelBrokerPlan,
  ): Promise<void> => {
    if (!modelBroker || !modelBrokerSelection) return;
    if (
      initialModelBrokerAttemptAvailable &&
      pendingModelBrokerTurnId === turnId &&
      modelBroker.expiresAt - Date.now() >= MODEL_BROKER_MIN_LEASE_REMAINING_MS
    ) {
      initialModelBrokerAttemptAvailable = false;
      pendingModelBrokerTurnId = undefined;
      return;
    }

    const lease =
      planned?.plan.lease ??
      (await createModelBroker(modelBrokerSelection.brokerId).resolveRoute({
        profileRef: modelBrokerSelection.profileRef,
        runtimeId: modelBroker.runtimeId,
        agentId: agent.id,
        sessionKey: dbSessionKey,
        turnId,
      }));
    const candidate = buildRuntimeModelBrokerBinding({
      selection: modelBrokerSelection,
      lease,
      runtimeCapabilities,
      expectedRuntimeProvider: runtimeProviderId,
    });
    if (!isRuntimeModelBrokerPhysicalBindingCompatible(modelBroker, candidate)) {
      await reportAbandonedModelBrokerBinding(candidate, dbSessionKey);
      throw new Error("The model-broker route changed and requires a fresh physical runtime session.");
    }

    if (initialModelBrokerAttemptAvailable) {
      await reportRuntimeModelBrokerAttempt(createModelBroker(modelBroker.brokerId), {
        attemptId: modelBroker.attemptId,
        turnId: modelBroker.turnId,
        leaseId: modelBroker.leaseId,
        runtimeId: modelBroker.runtimeId,
        sessionKey: dbSessionKey,
        outcome: "abandoned",
        effectState: "none",
      });
    }
    const activeCredential = credentialResolution.attemptBinding;
    if (!activeCredential) {
      await reportAbandonedModelBrokerBinding(candidate, dbSessionKey);
      throw new Error("The model-broker turn has no reserved attempt binding.");
    }
    const candidateCredential = buildRuntimeModelBrokerAttemptBinding(candidate, dbSessionKey);
    let rotatedBootstrap;
    try {
      rotatedBootstrap = await runtimeProvider.prepareSession?.({
        agentId: agent.id,
        cwd: sessionCwd,
        ...(runtimePlugins.length > 0 ? { plugins: runtimePlugins } : {}),
        hostServices,
        modelBroker: candidate,
      });
    } catch (error) {
      if (planned) {
        await reportAbandonedPlan(planned, "provider_reconfiguration_failed");
      } else {
        await reportAbandonedModelBrokerBinding(candidate, dbSessionKey);
      }
      throw error;
    }
    const nextProviderEnv = mergeProviderCredentialEnv(
      rotatedBootstrap?.env,
      buildRuntimeCredentialProfileEnv(runtimeProviderId, candidateCredential),
      candidateCredential.resolvedEnv,
    );
    const nextResolvedRuntimeEnv = buildRuntimeRequestEnv({
      raviEnv,
      ...(nextProviderEnv ? { providerEnv: nextProviderEnv } : {}),
      runtimeCapabilities,
      forceSanitizeSecrets: true,
      runtimeProviderId,
    });
    activeProviderEnvKeys = rotateRuntimeProviderEnvironment({
      runtimeEnv,
      baselineRuntimeEnv,
      raviEnv,
      activeProviderEnvKeys,
      nextProviderEnv,
      nextResolvedRuntimeEnv,
    });
    Object.assign(modelBroker, candidate);
    Object.assign(activeCredential, candidateCredential, {
      modelBrokerAttemptTerminal: false,
    });
    (toolContext as Record<string, unknown>).runtimeCredential =
      serializeRuntimeCredentialAttemptBinding(activeCredential);
    (toolContext as Record<string, unknown>).modelBroker = serializeRuntimeModelBrokerBinding(modelBroker);
    initialModelBrokerAttemptAvailable = false;
    pendingModelBrokerTurnId = undefined;
  };
  // Set by transformTurnPrompt and read by the trace of the same turn.
  let turnSignals: RuntimeTraceAdapterRequestInput["signals"] = null;
  // The inbox block of the turn in flight, settled when the turn ends (runtime/session-inbox).
  const inboxWiring = createInboxTurnWiring({
    sessionName,
    sessionKey: dbSessionKey ?? null,
    session: streamingSession,
  });
  const traceTurnStart = async (input: { combinedPrompt: string; deliverableMessages: RuntimeUserMessage[] }) => {
    // A restored retry can expire before its first handoff. Its startup lease
    // is then abandoned by the host; a successor must reserve its own attempt.
    if (initialModelBrokerAttemptAvailable && credentialResolution.attemptBinding?.modelBrokerAttemptTerminal) {
      initialModelBrokerAttemptAvailable = false;
      pendingModelBrokerTurnId = undefined;
    }
    const turnPrompt = findRuntimeTurnPrompt(input.deliverableMessages);
    let planned: ClaimedRuntimeModelBrokerPlan | undefined;
    if (turnPrompt?._modelBrokerTurnId && modelBrokerSelection) {
      const runtimeId = process.env.RAVI_RUNTIME_ID?.trim();
      if (!runtimeId) throw new Error("The model broker requires a public RAVI_RUNTIME_ID binding.");
      planned = claimRuntimeModelBrokerPlan(
        buildRuntimeModelBrokerPlanIdentity({
          selection: modelBrokerSelection,
          runtimeId,
          agentId: agent.id,
          sessionKey: dbSessionKey,
          turnId: turnPrompt._modelBrokerTurnId,
        }),
      );
    }
    const turnId =
      pendingModelBrokerTurnId ??
      planned?.plan.lease.turnId ??
      turnPrompt?._modelBrokerTurnId ??
      createSessionTraceTurnId();
    await reserveModelBrokerAttemptForTurn(turnId, planned);
    const firstMessage = input.deliverableMessages[0];
    const currentModel = modelBroker?.model ?? streamingSession.currentModel;
    const runtimeCredential = credentialResolution.attemptBinding;
    if (runtimeCredential && runtimeCredential.authMethod !== "model-broker" && !runtimeCredential.attemptId) {
      runtimeCredential.attemptId = reserveRuntimeCredentialAttempt({
        credentialId: runtimeCredential.credentialId,
        sessionKey: dbSessionKey,
        sessionName,
        runId,
        turnId,
        runtimeProvider: runtimeCredential.runtimeProvider,
        upstreamProvider: runtimeCredential.upstreamProvider,
        model: modelBroker?.model ?? currentModel,
        metadata: { reason: "turn" },
      });
    }
    bindRuntimeCredentialAttemptTurn(runtimeCredential?.attemptId, turnId);
    markRuntimeCredentialAttemptStarted(runtimeCredential?.attemptId);
    // The gateway facades of this turn, built on the context record just refreshed for it.
    const gatewayMcpServerDetail = gatewayMcpServers?.prepareTurn() ?? [];
    const turnMcpServers = [...hostMcpServerDetail, ...gatewayMcpServerDetail];
    currentTraceTurnId = turnId;
    if (turnPermissionDecision) {
      recordTurnPermissionDecisionTrace({
        sessionKey: dbSessionKey,
        sessionName,
        agentId: agent.id,
        runId,
        turnId,
        provider: runtimeProviderId,
        model: currentModel,
        source: streamingSession.currentSource ?? null,
        summary: turnPermissionDecision,
      });
    }
    const traceTurn = recordAdapterRequestTrace({
      sessionKey: dbSessionKey,
      sessionName,
      agentId: agent.id,
      runId,
      turnId,
      provider: runtimeProviderId,
      model: currentModel,
      effort: currentTurnRuntimeResolution.options.effort ?? null,
      thinking: currentTurnRuntimeResolution.options.thinking ?? null,
      modelSource: currentTurnRuntimeResolution.sources.model,
      effortSource: currentTurnRuntimeResolution.sources.effort,
      thinkingSource: currentTurnRuntimeResolution.sources.thinking,
      prompt: input.combinedPrompt,
      // Bind the journal text before inbox, recovery and signals change the provider prompt.
      journalText:
        turnPrompt?.source?.sourceMessageId &&
        runtimeContext.metadata?.directHumanTurn === true &&
        input.deliverableMessages.length === 1 &&
        !firstMessage?.replay &&
        !firstMessage?.providerCapacityRetry &&
        !firstMessage?.retainsInputCohort &&
        !turnPrompt._resumeStashedMessages &&
        !turnPrompt._daemonRestartResume
          ? resolvePersistedUserText(turnPrompt)
          : undefined,
      systemPrompt: systemPromptAppend,
      systemPromptSectionMetadata,
      cwd: sessionCwd,
      resume: Boolean(resumeProviderSessionId || canResumeCredentialSession),
      fork: Boolean(forkFromProviderSessionId),
      providerSessionIdBefore:
        forkFromProviderSessionId ??
        resumeProviderSessionId ??
        (canResumeCredentialSession ? storedProviderSessionId : null) ??
        null,
      contextId: runtimeContext.contextId,
      source: streamingSession.currentSource ?? null,
      deliveryBarrier: firstMessage?.deliveryBarrier ?? null,
      deliveryBarrierSource: firstMessage?.deliveryBarrierSource ?? null,
      taskBarrierTaskId: firstMessage?.taskBarrierTaskId ?? null,
      settingSources,
      workspaceInstructions: workspaceSource.mode,
      ...(workspaceSource.mode === "skip" && workspaceSource.reason
        ? { workspaceInstructionsReason: workspaceSource.reason }
        : {}),
      hasHooks: Boolean(hooks && Object.keys(hooks).length > 0),
      pluginNames,
      mcpServerNames: turnMcpServers.map((server) => server.name),
      mcpServers: turnMcpServers,
      hasRemoteSpawn: Boolean(remoteSpawn),
      toolAccessMode,
      capabilitySummary: summarizeRuntimeCapabilities(runtimeCapabilities),
      queuedMessageCount: input.deliverableMessages.length,
      pendingIds: input.deliverableMessages.map((message) => message.pendingId).filter((id): id is string => !!id),
      commands: input.deliverableMessages.flatMap((message) => message.commands ?? []),
      runtimeCredential: runtimeCredential ? serializeRuntimeCredentialAttemptBinding(runtimeCredential) : null,
      turnProvenance: streamingSession.currentTurnProvenance ?? null,
      actingFor: describeTurnActingFor(runtimeContext.metadata),
      signals: turnSignals,
    });
    turnSignals = null;
    if (!traceTurn) {
      throw new Error(`Failed to persist the adapter request for runtime turn ${turnId}`);
    }

    const turnProvenance =
      streamingSession.currentTurnProvenance ?? classifyTurnProvenance({ source: streamingSession.currentSource });
    const pendingIds = input.deliverableMessages
      .map((message) => message.pendingId)
      .filter((id): id is string => Boolean(id));
    let attempt: ReturnType<RuntimeCrashRecoveryCoordinator["startTurnAttempt"]>;
    try {
      attempt = crashRecovery.startTurnAttempt(
        {
          turnId: traceTurn.turnId,
          runId,
          sessionKey: dbSessionKey,
          sessionName,
          agentId: agent.id,
          provider: runtimeProviderId,
          model: currentModel,
          startedAt: traceTurn.startedAt,
          requestBlobSha256: traceTurn.requestBlobSha256,
          userPromptSha256: traceTurn.userPromptSha256,
          systemPromptSha256: traceTurn.systemPromptSha256,
          originKind: turnProvenance.origin,
          source: streamingSession.currentSource ?? null,
          turnProvenance,
          taskBarrierTaskId: firstMessage?.taskBarrierTaskId ?? null,
          deliveryBarrier: firstMessage?.deliveryBarrier ?? DEFAULT_DELIVERY_BARRIER,
          pendingIds,
          metadata: {
            deliveryBarrierSource: firstMessage?.deliveryBarrierSource ?? null,
            queuedMessageCount: input.deliverableMessages.length,
            toolEffectFence,
            // Durable loop guard for restart recovery: a resume that carries a
            // task id is classified as a task turn, so the origin alone cannot
            // tell that this turn was itself a restart resume.
            ...(input.deliverableMessages.some((message) => message.launchPrompt?._daemonRestartResume)
              ? { [RESTART_RESUME_ATTEMPT_METADATA_KEY]: true }
              : {}),
            ...(input.deliverableMessages.length === 1 &&
            firstMessage?.launchPrompt?._daemonRestartResume?.updateContinuation === true &&
            !firstMessage.launchPrompt._daemonRestartResume.noticeOnly
              ? { updateContinuation: true }
              : {}),
            // The authority this turn acts with beyond its source (relay narrowing,
            // message context): a restart resume restores it and never more.
            [RESTART_TURN_AUTHORITY_METADATA_KEY]: captureRestartTurnAuthority(streamingSession.currentTurnAuthority),
          },
        },
        {
          onOwnershipLost: () => {
            // The coordinator already cleared ownership. Detach the stale
            // session binding before abort handlers inspect or terminalize it.
            streamingSession.currentCrashRecoveryAttemptId = undefined;
            streamingSession.internalAbortReason = "crash_recovery_ownership_lost";
            if (!streamingSession.abortController.signal.aborted) {
              streamingSession.abortController.abort();
            }
          },
        },
      );
    } catch (error) {
      const completedAt = Math.max(Date.now(), traceTurn.startedAt);
      recordTerminalTurnTrace({
        sessionKey: dbSessionKey,
        sessionName,
        agentId: agent.id,
        runId,
        turnId: traceTurn.turnId,
        provider: runtimeProviderId,
        model: currentModel,
        status: "failed",
        eventType: "turn.failed",
        abortReason: "durable_attempt_persistence_failed",
        error: error instanceof Error ? error.message : String(error),
        startedAt: traceTurn.startedAt,
        completedAt,
        payloadJson: {
          phase: "runtime.durable_attempt_preparation",
          providerDelivered: false,
        },
      });
      throw error;
    }
    return { ...traceTurn, crashRecoveryAttemptId: attempt.attemptId };
  };
  // Each turn resolves its runtime options from the current session row, so
  // session overrides changed while the session runs apply on the next turn.
  const resolveTurnRuntimeResolution = (turnPrompt: RuntimeLaunchPrompt): TaskRuntimeResolution => {
    try {
      return resolveRuntimeForPrompt({
        sessionName,
        prompt: turnPrompt,
        session: getSessionByName(sessionName) ?? session,
        agent,
        configModel: options.configModel,
      });
    } catch (error) {
      runtimeRequestLog.warn("Turn runtime options unavailable; keeping the session's", { sessionName, error });
      return runtimeResolution;
    }
  };
  let stopActiveContextLease: (() => void) | undefined;
  const messageGenerator = createRuntimeMessageGenerator({
    sessionName,
    session: streamingSession,
    stashedMessages,
    beforeStashPull: options.beforeStashPull,
    judgeFirstPull: options.judgeFirstPull,
    restartNotices: options.restartNotices,
    onCapacityRetryExhausted: options.onCapacityRetryExhausted,
    onCapacityRetryCancelled: options.onCapacityRetryCancelled,
    onBootstrapCancelled: async (attemptId, reason) => {
      const completedAt = Date.now();
      const attempt = crashRecovery.terminalizeTurnAttempt({
        attemptId,
        status: "aborted",
        completedAt,
        metadata: { terminalReason: reason, providerDelivered: false },
      });
      // Publish the durable terminal locally before yielding to broker feedback.
      streamingSession.currentCrashRecoveryAttemptId = undefined;
      streamingSession.currentCrashRecoveryTerminal = {
        status: "aborted",
        completedAt,
        startedTool: false,
        materializedOutput: false,
      };
      recordTerminalTurnTrace({
        sessionKey: dbSessionKey,
        sessionName,
        agentId: agent.id,
        runId,
        turnId: attempt.turnId,
        provider: runtimeProviderId,
        model: streamingSession.currentModel,
        status: "aborted",
        eventType: "turn.interrupted",
        abortReason: reason,
        startedAt: attempt.startedAt,
        completedAt,
        payloadJson: { providerDelivered: false },
      });
      streamingSession.currentTraceTurnTerminalRecorded = true;
      const credential = credentialResolution.attemptBinding;
      if (credential?.attemptId) {
        if (credential.authMethod === "model-broker" && modelBroker) {
          credential.modelBrokerAttemptTerminal = true;
          credential.attemptId = undefined;
          await reportAbandonedModelBrokerBinding(modelBroker, dbSessionKey);
        } else {
          completeRuntimeCredentialAttempt(credential.attemptId, { status: "abandoned", metadata: { reason } });
          credential.attemptId = undefined;
        }
      }
    },
    onSteeringFold: (older) => terminalizePendingChannelMessages(sessionName, older),
    beforeTurnStart: (input) => {
      stopActiveContextLease?.();
      stopActiveContextLease = undefined;
      // A parent's instruction that waited behind this thread's last turn starts work here: a thread that
      // closed itself in that turn is reopened, so the close that ends this work reaches the parent. A
      // message that comes back (a replay of an unfinished turn, a capacity retry) is not a new delivery.
      reopenThreadsForDeliveredInstructions(
        input.deliverableMessages
          .filter(
            (message) =>
              !message.retainsInputCohort && message.replay !== true && message.providerCapacityRetry === undefined,
          )
          .map((message) => message.launchPrompt),
      );
      const queuedTurnPrompt = findRuntimeTurnPrompt(input.deliverableMessages);
      // A trigger's owner goes only with the one fire it was published with.
      let turnPrompt = withoutSharedTriggerAuthority(queuedTurnPrompt ?? prompt, input.deliverableMessages.length);
      const cronJobId = turnPrompt._jobId;
      const isolatedReply =
        turnPrompt._cron &&
        turnPrompt._cronReplyExpected &&
        cronJobId &&
        dbSessionKey === `agent:${agent.id}:cron:${cronJobId}`;
      let replyTarget: RuntimeMessageTarget | null = null;
      if (isolatedReply) {
        const snapshot =
          turnPrompt._cronRunId && !turnPrompt._cronReplyMissing && !turnPrompt._cliDestination
            ? admittedIsolatedReply(turnPrompt._cronRunId, cronJobId, sessionName)
            : undefined;
        replyTarget = bindIsolatedReply(snapshot, agent.id, turnPrompt.source);
        // Do not let a failed bind fall through to a previous target at emit.
        if (!replyTarget) turnPrompt = { ...turnPrompt, source: undefined, _cronReplyMissing: true };
      }
      const turnSource =
        queuedTurnPrompt || turnPrompt._cronReplyMissing
          ? resolveRuntimePromptSource(turnPrompt, session)
          : resolvedSource;
      streamingSession.currentSource = turnSource ? { ...turnSource } : undefined;
      if (!isolatedReply) {
        replyTarget = resolveSessionOutputTargetPreserving({
          sessionKey: dbSessionKey,
          fallback: streamingSession.currentSource,
          // CLI-only turns stay on the waiting CLI. Other session-relay continues
          // rebind the existing primary/default output so replies reach the chat.
          allowDefaultOutput: !turnPrompt._cliDestination && !turnPrompt._cronReplyMissing,
          previous: streamingSession.lastBoundReplyTarget ?? streamingSession.currentReplyTarget,
        }).target;
      }
      // A turn that lends its trigger's owner's authority (in the session the
      // runner sent the fire to) is bound, from the start, to where it
      // answers: with no chat bound it posts nowhere, so a chat attached to
      // the session later never receives what it read.
      let pinsNoAnswer =
        triggerAuthorityLendsOwner(turnPrompt._triggerAuthority) &&
        turnPrompt._triggerAuthority?.ownSessionKey === dbSessionKey &&
        !replyTarget;
      // What that turn reads stays in the session's history, and a later turn
      // answers from it. So the audience is fixed for the history, not for one
      // turn: the session is marked before the turn starts, and a turn whose
      // mark cannot be written lends nothing.
      if (pinsNoAnswer && !recordTriggerOwnerLent(dbSessionKey)) {
        runtimeRequestLog.warn("Trigger fire lends nothing: its session could not be marked as holding owner reads", {
          sessionName,
          triggerId: turnPrompt._triggerAuthority?.triggerId,
        });
        turnPrompt = withoutTriggerAuthority(turnPrompt);
        pinsNoAnswer = false;
      }
      // Read for nobody but the owner, answered to nobody: a chat attached
      // after such a turn receives nothing from this session, this turn or
      // any later one, until a reset drops the history.
      const holdsOwnerHistory = pinsNoAnswer || holdsTriggerOwnerHistory(dbSessionKey);
      if (holdsOwnerHistory && replyTarget) {
        runtimeRequestLog.warn("Turn answers no chat: its session's history holds what a trigger read for its owner", {
          sessionName,
          channel: replyTarget.channel,
          hint: "attach the chat before the trigger's first fire, or reset the session",
        });
      }
      streamingSession.suppressChatEmit =
        Boolean(turnPrompt._cliDestination) ||
        Boolean(turnPrompt._observation) ||
        isObserverRuntimeSessionName(sessionName) ||
        holdsOwnerHistory;
      const turnReplyTarget = holdsOwnerHistory ? null : replyTarget;
      streamingSession.currentReplyTarget = turnReplyTarget ? { ...turnReplyTarget } : null;
      if (turnReplyTarget) {
        streamingSession.lastBoundReplyTarget = { ...turnReplyTarget };
      }
      streamingSession.currentChannelBackend = turnPrompt._channelBackend;
      streamingSession.currentTurnAuthority = pickRuntimeTurnAuthorityEnvelope(turnPrompt);
      streamingSession.currentObservation = turnPrompt._observation;
      streamingSession.failureNoticeSource = failureNoticeSource(turnPrompt) ?? null;
      streamingSession.currentTurnProvenance = classifyTurnProvenance({
        prompt: turnPrompt,
        source: turnSource,
      });
      // Task binding, effort and thinking belong to the turn, not to the runtime
      // process: each turn resolves its own and the provider applies them per
      // turn, so entering or leaving a task never relaunches the session.
      // A batched turn keeps the binding of its task atom when a task-less atom owns the envelope.
      const turnTaskBarrierTaskId =
        normalizePromptTaskBarrierTaskId(turnPrompt.taskBarrierTaskId) ??
        [...input.deliverableMessages]
          .reverse()
          .map((message) => normalizePromptTaskBarrierTaskId(message.taskBarrierTaskId))
          .find((taskId): taskId is string => Boolean(taskId));
      const boundTurnPrompt =
        turnTaskBarrierTaskId && !turnPrompt.taskBarrierTaskId
          ? { ...turnPrompt, taskBarrierTaskId: turnTaskBarrierTaskId }
          : turnPrompt;
      // The launch turn uses the resolution the launch just made.
      const turnRuntimeResolution =
        boundTurnPrompt === prompt ? runtimeResolution : resolveTurnRuntimeResolution(boundTurnPrompt);
      currentTurnRuntimeResolution = turnRuntimeResolution;
      // A model broker leases the model; otherwise the model follows the turn too.
      if (!modelBroker) {
        // A turn that resolves the launch's model keeps the launch model as given.
        const turnModel =
          turnRuntimeResolution.options.model === runtimeResolution.options.model
            ? model
            : (turnRuntimeResolution.options.model ?? options.configModel ?? model);
        streamingSession.currentModel = applyProviderModelRule(runtimeProviderId, turnModel) ?? turnModel;
      }
      streamingSession.currentTaskBarrierTaskId = turnTaskBarrierTaskId;
      streamingSession.currentEffort = turnRuntimeResolution.options.effort;
      streamingSession.currentThinking = turnRuntimeResolution.options.thinking;
      if (boundTurnPrompt !== prompt && turnTaskBarrierTaskId) {
        void markRuntimeTaskAcceptedForPrompt(sessionName, boundTurnPrompt).catch((error) => {
          runtimeRequestLog.warn("Failed to mark the task accepted for this turn", { sessionName, error });
        });
      }
      const turnContext = refreshRuntimeRequestContextForTurn({
        runtimeContext,
        toolContext,
        runtimeEnv,
        raviEnv,
        rotateContext: turnRuntimeContextActivated,
        dbSessionKey,
        sessionName,
        sessionCwd,
        agent,
        prompt: boundTurnPrompt,
        runtimeProviderId,
        model: streamingSession.currentModel || effectiveModel,
        runtimeResolution: turnRuntimeResolution,
        resolvedSource: turnSource,
        approvalSource: boundTurnPrompt._approvalSource,
        // Recorded so a connector call in this turn knows who reads the
        // answer: a relay has no chat of its own to say it.
        replyTarget: buildTurnReplyTarget({
          suppressed: Boolean(streamingSession.suppressChatEmit),
          target: streamingSession.currentReplyTarget,
        }),
      });
      // Every tool, the Codex hook included, is denied in such a turn; say why in the log.
      if (turnContext.capabilities.length === 0 && turnContext.metadata?.actorResolution === "missing_contact") {
        runtimeRequestLog.warn("Turn runs with no capabilities: its actor is not identified", {
          sessionName,
          provider: runtimeProviderId,
          origin: streamingSession.currentTurnProvenance?.origin,
          reason: streamingSession.currentTurnProvenance?.reason,
          channel: turnSource?.channel,
        });
      }
      try {
        turnPermissionDecision = summarizeTurnPermissionDecision(turnContext, {
          origin: streamingSession.currentTurnProvenance?.origin,
        });
      } catch (error) {
        turnPermissionDecision = null;
        runtimeRequestLog.warn("Could not summarize the permission of this turn for the trace", {
          sessionName,
          error: String(error),
        });
      }
      turnRuntimeContextActivated = true;
      streamingSession.currentRuntimeContextKey = runtimeEnv.RAVI_CONTEXT_KEY;
      streamingSession.nativeTaskAuthority = nativeTaskTurnAuthority(turnContext);
      const turnContextKey = runtimeEnv.RAVI_CONTEXT_KEY;
      streamingSession.currentBridgeTurnId = boundTurnPrompt._bridgeTurnId;
      stopActiveContextLease = startActiveRuntimeRequestContextLease({
        runtimeContext,
        dbSessionKey,
        sessionName,
        sessionCwd,
        agent,
        prompt: boundTurnPrompt,
        runtimeProviderId,
        model: streamingSession.currentModel || effectiveModel,
        runtimeResolution: turnRuntimeResolution,
        resolvedSource: turnSource,
        approvalSource: boundTurnPrompt._approvalSource,
        isActive: () => streamingSession.turnActive && !streamingSession.done,
        signal: streamingSession.abortController.signal,
        abortedBySuccessor: () =>
          Boolean(turnContextKey) &&
          streamingSession.supersededRuntimeContextKey === turnContextKey &&
          !streamingSession.pendingAbort &&
          !isExplicitLocalRuntimeAbort(streamingSession.internalAbortReason),
      });
    },
    afterTurnEnd: () => {
      stopActiveContextLease?.();
      stopActiveContextLease = undefined;
      inboxWiring.endTurn();
    },
    transformTurnPrompt: ({ combinedPrompt, deliverableMessages }) => {
      // Before the decisions block, so it sits right above the message it describes.
      // A queued reminder or report may cite waits that closed while it waited: say so, read now.
      try {
        const closed = closedHandoffsBlock(combinedPrompt, decisionsInput.sessionKey);
        if (closed) combinedPrompt = `${closed}\n\n${combinedPrompt}`;
      } catch (error) {
        runtimeRequestLog.warn("handoff freshness check failed for turn", { sessionName, error: String(error) });
      }
      // Deferred notices open the turn that may drain them (runtime/session-inbox). They become
      // part of the current request, so a recovered context still wraps them.
      if (agent.mode !== "sentinel") {
        try {
          const refreshed = refreshDecisionsForTurn(decisionsInput, decisionsCarried);
          decisionsCarried = refreshed.current;
          if (refreshed.block) combinedPrompt = `${refreshed.block}\n\n${combinedPrompt}`;
        } catch (error) {
          // The launch snapshot stays in force; a failed refresh must not fail the turn.
          runtimeRequestLog.warn("decisions refresh failed for turn", { sessionName, error: String(error) });
        }
      }
      const { prompt, inbox } = inboxWiring.beginTurn(combinedPrompt, deliverableMessages);
      const transformed = applySignalsToTurnPrompt(prompt, deliverableMessages);
      // A held turn builds its own history and leaves the launch recovery for the first turn that is not held.
      if (!recoveryPending || !launchRecoveryUsedByTurn) return composeInboxWithTurnPrompt(inbox, transformed);
      // Until handoff, cancellation must leave cold history for the first actual turn.
      const result = typeof transformed === "string" ? { prompt: transformed } : transformed;
      return composeInboxWithTurnPrompt(inbox, {
        ...result,
        commit: () => {
          recoveryPending = false;
          result.commit?.();
        },
      });
    },
    traceTurnStart,
  });

  function buildHeldTurnRecoveryPrompt(deliverableMessages: RuntimeUserMessage[]): string | undefined {
    return buildHeldTurnHistoryRecovery({
      resumesHeldTurns: runtimeCapabilities.resumesHeldTurns,
      heldTurn: runtimeEnv[RAVI_TURN_HELD_BELOW_AGENT_ENV] === "1",
      statelessObservation: prompt._observation?.memory === "none",
      sessionName,
      historyResetAfterId: session.historyResetAfterId,
      currentInputs: heldTurnCurrentInputs(deliverableMessages),
      chatId: streamingSession.currentSource?.chatId,
    });
  }

  function applySignalsToTurnPrompt(
    combinedPrompt: string,
    deliverableMessages: RuntimeUserMessage[],
  ): string | RuntimeTurnPromptTransform {
    const retriesRecoveredCapacityRequest =
      deliverableMessages.length > 0 &&
      deliverableMessages.every(
        (message) =>
          message.providerCapacityRetry !== undefined &&
          message.pendingId !== undefined &&
          recoveryPendingIds?.has(message.pendingId),
      );
    // Capacity rejection did not consume the recovered context. Keep it on
    // retries of that logical input, without adding it to a successor.
    // The held mark of the turn being delivered decides, not the launch input's: a contact's turn never receives the
    // launch recovery, which reads every chat of the session and the agent's commentary.
    const turnHeldStartsFresh =
      runtimeEnv[RAVI_TURN_HELD_BELOW_AGENT_ENV] === "1" && runtimeCapabilities.resumesHeldTurns === false;
    launchRecoveryUsedByTurn = false;
    if (!turnHeldStartsFresh && recovery && (recoveryPending || retriesRecoveredCapacityRequest)) {
      launchRecoveryUsedByTurn = true;
      if (recoveryPending) {
        recoveryPendingIds = new Set(
          deliverableMessages.flatMap((message) => (message.pendingId ? [message.pendingId] : [])),
        );
      }
      combinedPrompt = `${recovery.prompt}\n\n# Current Request\n${combinedPrompt}`;
    } else {
      const heldRecovery = buildHeldTurnRecoveryPrompt(deliverableMessages);
      if (heldRecovery) combinedPrompt = `${heldRecovery}\n\n# Current Request\n${combinedPrompt}`;
    }
    turnSignals = null;
    try {
      const rendered = renderSignalsForTurn({ sessionName, sessionKey: dbSessionKey });
      if (!rendered.suffix) {
        if (rendered.skipped.length > 0) {
          turnSignals = { surfaced: [], skipped: rendered.skipped, budget: rendered.budget };
        }
        return combinedPrompt;
      }
      const signals = { surfaced: rendered.surfacedIds, skipped: rendered.skipped, budget: rendered.budget };
      turnSignals = signals;
      return {
        prompt: `${combinedPrompt}${rendered.suffix}`,
        // The block reached the provider: the reservations are consumed.
        commit: () => {
          commitRenderedSignals(rendered.reservations);
        },
        // The turn never started: return the units, no cooldown starts.
        release: (reason: string) => {
          signals.budget.released = releaseRenderedSignals(rendered.reservations, reason);
        },
      };
    } catch (error) {
      // A render failure keeps the original prompt, warns and is counted.
      signalRenderFailures += 1;
      runtimeRequestLog.warn("Signals render failed; turn continues without the block", {
        sessionName,
        failures: signalRenderFailures,
        error,
      });
      turnSignals = { surfaced: [], skipped: [], budget: null, renderError: String(error) };
      return combinedPrompt;
    }
  }

  const result = {
    runtimeRequest: {
      prompt: messageGenerator,
      model: effectiveModel,
      ...(runtimeResolution.options.effort ? { effort: runtimeResolution.options.effort } : {}),
      ...(runtimeResolution.options.thinking ? { thinking: runtimeResolution.options.thinking } : {}),
      cwd: sessionCwd,
      ...(resumeProviderSessionId ? { resume: resumeProviderSessionId } : {}),
      ...(canResumeCredentialSession
        ? {
            resumeSession: {
              params: storedRuntimeSessionParams,
              displayId: session.runtimeSessionDisplayId ?? storedProviderSessionId,
            },
          }
        : {}),
      ...(forkFromProviderSessionId ? { forkSession: true } : {}),
      abortController: streamingSession.abortController,
      ...(nativeDynamicToolSet
        ? {
            // A later turn may be someone else's: the provider reads the list again per turn,
            // and a call to a tool outside the current turn's list is refused before the host.
            dynamicTools: hostDynamicTools,
            listDynamicTools: listTurnDynamicTools,
            handleRuntimeToolCall: guardNativeToolCalls(
              listTurnDynamicTools,
              (request: RuntimeDynamicToolCallRequest) => hostServices.executeDynamicTool(request),
            ),
          }
        : hostDynamicTools.length > 0
          ? {
              dynamicTools: hostDynamicTools,
              handleRuntimeToolCall: (request: RuntimeDynamicToolCallRequest) =>
                hostServices.executeDynamicTool(request),
            }
          : {}),
      permissionOptions: {
        permissionMode: "bypassPermissions",
      },
      canUseTool,
      ...(providerBootstrap?.startRequest ?? {}),
      env: runtimeEnv,
      // Registered as built: the tool gate exempts exactly these keys.
      ...(mcpServers ? { mcpServers } : {}),
      ...(gatewayMcpServers ? { gatewayMcpServers } : {}),
      systemPromptAppend,
      settingSources,
      ...(workspaceInstructions === "skip" ? { workspaceInstructions } : {}),
      ...(hooks ? { hooks } : {}),
      ...(runtimePlugins.length > 0 ? { plugins: runtimePlugins } : {}),
      agentId: agent.id,
      ...(allowedSkills ? { allowedSkills } : {}),
      ...(observationAllowedTools ? { allowedTools: observationAllowedTools } : {}),
      ...(hiddenSkills.length > 0 ? { hiddenSkills } : {}),
      ...(prompt._cliDestination ? { omitAdvertisedSkillCatalog: true } : {}),
      ...(remoteSpawn ? { remoteSpawn } : {}),
      ...(modelBroker ? { modelBroker } : {}),
    },
    toolContext,
    ...(credentialResolution.attemptBinding ? { runtimeCredentialAttempt: credentialResolution.attemptBinding } : {}),
  };
  lifecycle.pendingModelBroker = undefined;
  return result;
}

async function reportAbandonedModelBrokerBinding(
  binding: RuntimeModelBrokerBinding | PendingModelBrokerAttempt,
  sessionKey?: string,
): Promise<void> {
  const resolvedSessionKey = sessionKey ?? ("sessionKey" in binding ? binding.sessionKey : undefined);
  if (!resolvedSessionKey) return;
  await reportRuntimeModelBrokerAttempt(createModelBroker(binding.brokerId), {
    attemptId: binding.attemptId,
    turnId: binding.turnId,
    leaseId: binding.leaseId,
    runtimeId: binding.runtimeId,
    sessionKey: resolvedSessionKey,
    outcome: "abandoned",
    effectState: "none",
  }).catch(() => undefined);
}

interface PendingModelBrokerAttempt {
  brokerId: string;
  attemptId: string;
  turnId: string;
  leaseId: string;
  runtimeId: string;
  sessionKey: string;
}

/** Marks the session as holding its trigger's owner's reads; false when the mark is not on record. */
function recordTriggerOwnerLent(sessionKey: string): boolean {
  try {
    return markSessionTriggerOwnerLent(sessionKey);
  } catch (error) {
    runtimeRequestLog.warn("Failed to mark the session as holding trigger owner reads", { sessionKey, error });
    return false;
  }
}

/** Whether the session's history holds its trigger's owner's reads; a failed lookup counts as held. */
function holdsTriggerOwnerHistory(sessionKey: string): boolean {
  try {
    return sessionHoldsTriggerOwnerHistory(sessionKey);
  } catch (error) {
    runtimeRequestLog.warn("Failed to read whether the session holds trigger owner reads; answering no chat", {
      sessionKey,
      error,
    });
    return true;
  }
}

function findRuntimeTurnPrompt(deliverableMessages: RuntimeUserMessage[]): RuntimeLaunchPrompt | undefined {
  for (let index = deliverableMessages.length - 1; index >= 0; index--) {
    const launchPrompt = deliverableMessages[index]?.launchPrompt;
    if (launchPrompt) return launchPrompt;
  }
  return undefined;
}

function mergeProviderCredentialEnv(
  ...envs: Array<Record<string, string> | undefined>
): Record<string, string> | undefined {
  const present = envs.filter((env): env is Record<string, string> => Boolean(env));
  if (present.length === 0) return undefined;
  return {
    ...Object.assign({}, ...present),
  };
}

export function rotateRuntimeProviderEnvironment(options: {
  runtimeEnv: Record<string, string>;
  baselineRuntimeEnv: Record<string, string>;
  raviEnv: Record<string, string>;
  activeProviderEnvKeys: ReadonlySet<string>;
  nextProviderEnv: Record<string, string> | undefined;
  nextResolvedRuntimeEnv: Record<string, string>;
}): Set<string> {
  const nextProviderEnvKeys = resolveRuntimeProviderEnvKeys(
    options.nextProviderEnv,
    options.raviEnv,
    options.nextResolvedRuntimeEnv,
  );
  for (const key of options.activeProviderEnvKeys) {
    if (nextProviderEnvKeys.has(key)) continue;
    const baselineValue = options.baselineRuntimeEnv[key];
    if (baselineValue === undefined) delete options.runtimeEnv[key];
    else options.runtimeEnv[key] = baselineValue;
  }
  for (const key of nextProviderEnvKeys) {
    options.runtimeEnv[key] = options.nextResolvedRuntimeEnv[key]!;
  }
  return nextProviderEnvKeys;
}

function resolveRuntimeProviderEnvKeys(
  providerEnv: Record<string, string> | undefined,
  raviEnv: Record<string, string>,
  resolvedRuntimeEnv: Record<string, string>,
): Set<string> {
  return new Set(
    Object.keys(providerEnv ?? {}).filter(
      (key) => key !== "RAVI_BIN" && !(key in raviEnv) && resolvedRuntimeEnv[key] !== undefined,
    ),
  );
}

function assertModelBrokerAttemptBinding(binding: RuntimeCredentialAttemptBinding | null): void {
  if (
    !binding ||
    binding.authMethod !== "model-broker" ||
    binding.authProfileRef !== undefined ||
    Object.keys(binding.resolvedEnv).length > 0 ||
    binding.bindings.length > 0 ||
    binding.sensitiveEnvKeys.length > 0 ||
    binding.remoteForwardEnvKeys.length > 0
  ) {
    throw new Error("Refusing a model-broker attempt that contains local credential material.");
  }
}

/**
 * The history a held turn may see: only rows of its own chat (the platform chat id the rows were saved with), and of
 * the agent's rows only the final replies, never commentary. A session can have several chats attached; a contact
 * does not see what was said in another one. This is stricter than a resumed session on purpose. A turn with no chat,
 * or a legacy row with no chat id, gets nothing.
 */
export function heldTurnVisibleHistory(messages: readonly Message[], chatId: string | null | undefined): Message[] {
  if (!chatId) return [];
  return messages.filter(
    (message) =>
      message.chat_id === chatId && (message.role === "user" || (message.utterance_class ?? "final") === "final"),
  );
}

/** One input of a held turn as its history row may hold it: the platform message id, and the texts it may carry. */
export interface HeldTurnCurrentInput {
  id?: string;
  texts: readonly string[];
}

/**
 * Each input of a held turn, folded parts included, as its history row may hold it. The id follows the precedence
 * used when the row is saved (the source message id, then the context message id). History stores the persisted
 * text of the launch prompt, while the delivered content can carry a preamble (a Knowledge block, a surface hint), so
 * both texts are kept. An input bound to the bootstrap is not saved as a row and is left out.
 */
export function heldTurnCurrentInputs(messages: readonly HeldTurnInput[]): HeldTurnCurrentInput[] {
  return heldTurnInputParts(messages)
    .filter((message) => !message.launchPrompt?.[bootstrapBinding])
    .map((message) => {
      const launch = message.launchPrompt;
      const id = launch?.source?.sourceMessageId ?? launch?.context?.messageId;
      return {
        ...(id ? { id } : {}),
        texts: [message.message.content, ...(launch ? [resolvePersistedUserText(launch)] : [])],
      };
    });
}

type HeldTurnInput = Pick<RuntimeUserMessage, "message" | "launchPrompt" | "foldedFrom">;

/** Each input of the turn and every part folded into it: a folded part was saved as its own history row. */
function heldTurnInputParts(messages: readonly HeldTurnInput[]): HeldTurnInput[] {
  return messages.flatMap((message) => [message, ...(message.foldedFrom ?? [])]);
}

/**
 * A held turn on a provider that never resumes the session's conversation for it (Codex opens a fresh, confined thread
 * for every such turn) gets this session's durable history again on every held turn, not only the first; the launch
 * turn is covered by the builder's own recovery. Only this session's own messages of the turn's chat are read (see
 * `heldTurnVisibleHistory`), and the turn's own input is left out of the history: it is the current request.
 */
export function buildHeldTurnHistoryRecovery(input: {
  resumesHeldTurns: boolean | undefined;
  heldTurn: boolean;
  statelessObservation: boolean;
  sessionName: string;
  historyResetAfterId: number | undefined;
  currentInputs: readonly HeldTurnCurrentInput[];
  chatId: string | null | undefined;
}): string | undefined {
  if (input.resumesHeldTurns !== false || !input.heldTurn || input.statelessObservation) return undefined;
  const byId = new Set(input.currentInputs.flatMap((current) => (current.id ? [current.id] : [])));
  const matchedIds = new Set<string>();
  // A reply saved after a queued input leaves that input behind it, so the turn's own rows go by id first, wherever
  // they sit.
  const turnHistory = heldTurnVisibleHistory(
    getRecentHistory(input.sessionName, 48).filter((message) => message.id > (input.historyResetAfterId ?? 0)),
    input.chatId,
  ).filter((message) => {
    if (message.role !== "user" || !message.source_message_id || !byId.has(message.source_message_id)) return true;
    matchedIds.add(message.source_message_id);
    return false;
  });
  // The text match only covers trailing rows saved with no id, at most one row per input no id matched, so an older
  // row with the same text and its own id stays.
  const unmatched = input.currentInputs.filter((current) => !current.id || !matchedIds.has(current.id));
  for (let last = turnHistory.at(-1); last?.role === "user" && !last.source_message_id; last = turnHistory.at(-1)) {
    const text = last.content;
    const index = unmatched.findIndex((current) => current.texts.includes(text));
    if (index < 0) break;
    unmatched.splice(index, 1);
    turnHistory.pop();
  }
  if (turnHistory.length === 0) return undefined;
  return buildRuntimeContextRecoveryPrompt({
    sessionName: input.sessionName,
    history: turnHistory,
    recoveryKind: "held_turn",
    latestUserRequest: "Use the current request after the recovered context below.",
  }).prompt;
}

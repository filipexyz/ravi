import { getUnexpiredSession } from "../router/sessions.js";
import { getSessionByName } from "../router/index.js";
import { claimQuotaSwitch, markQuotaHeld } from "./credential-episode.js";
import { isCurrentTaskDispatch } from "../tasks/dispatch-validity.js";
import {
  PendingRestartTransfer,
  holdPausedAtom,
  holdPausedInput,
  scheduleWorkSuccessors,
  sessionKeyForWork,
  isReleasedContact,
  ReleasedContactRejected,
  retainReleasedInput,
} from "./work-pause.js";
import { runWithContext } from "../cli/context.js";
import { saveMessage } from "../db.js";
import { nats } from "../nats.js";
import { updateSessionContext, updateSessionDisplayName, updateSessionSource } from "../router/index.js";
import { dbGetSetting } from "../router/router-db.js";
import { createSessionTraceRunId, recordRuntimeTraceEvent } from "../session-trace/runtime-trace.js";
import { logRef } from "../channels/log-ref.js";
import { logger } from "../utils/logger.js";
import { DEFAULT_RUNTIME_PROVIDER_ID, assertRuntimeCompatibility } from "./provider-registry.js";
import { completeRuntimeCredentialAttempt, markRuntimeCredentialAttemptStarted } from "./credential-store.js";
import { createModelBroker } from "./model-broker-registry.js";
import { reportAbandonedPlan } from "./model-broker-abandonment.js";
import {
  buildRuntimeModelBrokerPlanIdentity,
  claimRuntimeModelBrokerPlan,
  planRuntimeModelBrokerRoute,
  type ClaimedRuntimeModelBrokerPlan,
} from "./model-broker-planning.js";
import {
  MODEL_BROKER_REQUIRED_SETTING,
  reportRuntimeModelBrokerAttempt,
  resolveRequiredRuntimeModelBrokerSelection,
} from "./model-broker.js";
import type { RuntimeCredentialAttemptBinding } from "./credential-types.js";
import type { RuntimeCrashRecoveryCoordinator } from "./crash-recovery.js";
import { createQueuedRuntimeUserMessage } from "./delivery-queue.js";
import type { RuntimeRestartNotices } from "./restart-notice.js";
import {
  createCapacityRetryCancellationHandler,
  createCapacityRetryExhaustionHandler,
} from "./capacity-retry-exhaustion.js";
import { resolvePersistedUserText } from "./session-surface-hint.js";
import { normalizePromptTaskBarrierTaskId } from "./host-env.js";
import { runRuntimeEventLoop, type RunRuntimeEventLoopOptions, type RuntimeSafeEmit } from "./host-event-loop.js";
import { getRuntimeToolAccessMode } from "./host-services.js";
import {
  matchesRestoredOwner,
  takeOwnedStash,
  type RuntimeQueueOwner,
  createPendingRuntimeHandle,
  bindQueueOwner,
  resolveRuntimeToolEffectFence,
  type RuntimeHostStreamingSession,
  type RuntimeUserMessage,
} from "./host-session.js";
import { acceptsRunInput } from "../automation/run-admission.js";
import {
  bootstrapBinding,
  isThreadAttentionPrompt,
  parentWakeReceipt,
  type RuntimeLaunchPrompt,
} from "./message-types.js";
import type { RuntimeSessionStartLane } from "./session-pool.js";
import { shouldUseTurnScopedAuthorityForPrompt } from "./runtime-request-context.js";
import { buildRuntimeStartRequest, resolveRuntimePromptSource } from "./runtime-request-builder.js";
import { RecoveryTargetChanged } from "./start-admission.js";
import { assertRecoveryTarget } from "./debounce-store.js";
import { restartDestinationMatches, resolveRuntimeSession, resolveRuntimeSessionIdentity } from "./session-resolver.js";
import { markRuntimeTaskAcceptedForPrompt, resolveRuntimeForPrompt } from "./task-runtime-context.js";
import { markRuntimeLiveIdle, updateRuntimeLiveState } from "./live-state.js";
import { applyProviderModelRule } from "./model-catalog.js";
import { ensureObserverBindingsForSession } from "./observation-plane.js";
import {
  appendOperatorFailureNote,
  formatUserFacingTurnFailure,
  operatorRuntimeFailureDetail,
} from "./public-failure.js";
import {
  formatRuntimeCredentialWaitNotice,
  isRuntimeCredentialUnavailableError,
  type RuntimeCredentialWaitSelection,
} from "./credential-unavailable.js";
import { RETAINED_REQUEST_TTL_MS } from "./retained-request-expiry.js";
import { reportRuntimePromptIntakeFailure } from "./intake-failure.js";
import { isSessionRelayTurn } from "./turn-origin.js";
import { createFailureNotice, failureNoticeSource, publishFailureNotice } from "./failure-notice.js";
import { classifyTurnProvenance } from "./turn-provenance.js";
import { mintRuntimeTree, type RuntimeTreeMark } from "./runtime-tree.js";

const log = logger.child("runtime:session-launcher");

export interface PendingRuntimeSessionStart {
  sessionName: string;
  prompt: RuntimeLaunchPrompt;
  resolve: () => void;
  reject: (error: Error) => void;
  cancelled?: boolean;
  queuedAt?: number;
  lane?: RuntimeSessionStartLane;
  timeout?: ReturnType<typeof setTimeout>;
}

export interface FailedSuccessorTransfer {
  key: string;
  createdAt: number;
  messages: RuntimeUserMessage[];
  attempted?: Set<string>;
}

export interface StartRuntimeSessionOptions {
  sessionName: string;
  prompt: RuntimeLaunchPrompt;
  configModel: string;
  instanceId: string;
  streamingSessions: Map<string, RuntimeHostStreamingSession>;
  stashedMessages: Map<string, RuntimeUserMessage[]>;
  beforeStashPull?: (pending?: RuntimeUserMessage[]) => undefined | (() => void);
  /** These atoms belong to this launch alone, never to a reusable session name. */
  restartMessages?: RuntimeUserMessage[];
  judgeFirstPull?: (messages: RuntimeUserMessage[]) => RuntimeUserMessage[];
  /** Notices of restarts that cut a turn; the new runtime's generator delivers and consumes them. */
  restartNotices?: RuntimeRestartNotices;
  safeEmit: RuntimeSafeEmit;
  /** From registration onward, even a later exception cannot prove no handoff occurred. */
  onRuntimeRegistered?(): void;
  /** Check the other queued notices after a route lookup, before committing its claim. */
  assertRestartNotices?(): void;
  /** Only the launcher can certify a binding refusal before invoking the provider. */
  onTargetRefusedBeforeProvider?(): void;
  deferAbandonment?(attemptId: string, reason: string): void;
  holdPausedRecovery?(key: string): boolean;
  drainPendingStarts(failedTransfer?: FailedSuccessorTransfer): void;
  /** Same predicate as the dispatcher's: a held session's idle eviction timer waits instead of evicting. */
  isRuntimeSessionHeld?: RunRuntimeEventLoopOptions["isRuntimeSessionHeld"];
  restartStashedSession?: RunRuntimeEventLoopOptions["restartStashedSession"];
  onToolBarrierReleased?(sessionName: string): void | Promise<void>;
  /**
   * Hold the session until its credential pool has a usable credential again.
   */
  holdForRuntimeCredential?(input: { sessionName: string; selection: RuntimeCredentialWaitSelection }): void;
  crashRecovery: RuntimeCrashRecoveryCoordinator;
}

/**
 * Automation turns (cron, trigger, heartbeat, follow-up, observer, MCP call)
 * report their own failure and are never replayed later by themselves, the
 * same rule a daemon restart applies to them.
 */
function isCredentialWaitReplayablePrompt(prompt: RuntimeLaunchPrompt): boolean {
  return !(
    prompt._cron ||
    prompt._trigger ||
    prompt._heartbeat ||
    prompt._sessionFollowup ||
    prompt._observation ||
    prompt._mcpCall
  );
}

export interface RuntimeCredentialStartHold {
  held: boolean;
}

/**
 * A start found the credential pool empty. Keep everything the start was
 * carrying: its own queue (the launch prompt, unless the start was rebuilt from
 * held messages, plus any message that arrived while it was starting, in order)
 * goes after the messages already held. Then arm the wait, so the session
 * resumes when a credential is usable, as a daemon restart would have done.
 */
export function holdStartForRuntimeCredential(
  options: Pick<StartRuntimeSessionOptions, "sessionName" | "prompt" | "stashedMessages" | "holdForRuntimeCredential">,
  queued: readonly RuntimeUserMessage[],
  selection: RuntimeCredentialWaitSelection,
  owner?: RuntimeQueueOwner,
): RuntimeCredentialStartHold {
  const { sessionName, stashedMessages } = options;
  if (!options.holdForRuntimeCredential) return { held: false };
  const held = stashedMessages.get(sessionName) ?? [];
  const eligible = (message: RuntimeUserMessage) => !owner || matchesRestoredOwner(message, owner);
  const carried = queued.filter(
    (message) => eligible(message) && (!message.launchPrompt || isCredentialWaitReplayablePrompt(message.launchPrompt)),
  );
  const ids = new Set(
    held
      .filter(eligible)
      .map((m) => m.pendingId)
      .filter(Boolean),
  );
  for (const message of carried) {
    if (message.pendingId && ids.has(message.pendingId)) continue;
    held.push(message);
    if (message.pendingId) ids.add(message.pendingId);
  }
  if (!held.some(eligible)) return { held: false };
  const now = Date.now();
  stashedMessages.set(
    sessionName,
    held.map((message) => {
      // A new credential wait is judged by the clock for every held atom, any owner (FU-8).
      const { credentialAdmittedAt: _admitted, ...unjudged } = message;
      // Nor may an atom rebuilt later from its prompt recover the earlier confirmation of the pause record (B25 of
      // c4f0ee1, Codex).
      if (message.launchPrompt?._workOriginal) delete message.launchPrompt._workOriginal.credentialAdmittedAt;
      if (!eligible(message)) return unjudged;
      // The credential deadline travels with the atom, so any later admission can enforce it.
      // A new wait never resets it: the original queued time stays.
      const marked =
        unjudged.credentialHeld && unjudged.queuedAt !== undefined
          ? unjudged
          : { ...unjudged, credentialHeld: true as const, queuedAt: unjudged.queuedAt ?? now };
      // An ordinary input a restart restored carries that restart only as `restartEpoch`, which the next delivery
      // overwrites. Held now, it keeps that restart as the one it was restored for, so its expiry can give that
      // restart's task report back (B26.3).
      const restored =
        marked.restartEpoch && !marked.restoredRestartEpoch
          ? { ...marked, restoredRestartEpoch: marked.restartEpoch }
          : marked;
      return owner && !restored.restoredFor ? { ...restored, restoredFor: owner } : restored;
    }),
  );
  options.holdForRuntimeCredential({ sessionName, selection });
  return { held: true };
}

export function updateRuntimeSessionMetadata(sessionKey: string, prompt: RuntimeLaunchPrompt): void {
  // A relay's source is where that one relay delivers, not a chat the session
  // talks to: saving it as last_* would let later cron, trigger and heartbeat
  // turns reply (and send approval cards) there under a real account.
  if (prompt.source && !isSessionRelayTurn(prompt) && !isThreadOriginReturn(prompt)) {
    updateSessionSource(sessionKey, prompt.source);
  }

  if (prompt.context?.senderId) {
    updateSessionContext(sessionKey, prompt.context);
    if (prompt.context.groupName) {
      updateSessionDisplayName(sessionKey, prompt.context.groupName);
    }
  }
}

/**
 * A thread's completion addressed to the chat that asked for it (a WhatsApp DM)
 * delivers there once. It is not the session's channel: saving it as last_*
 * would move the parent's cron, followups and heartbeat to that chat — the same
 * mechanism that once left Slack thread jobs on a WhatsApp account.
 */
function isThreadOriginReturn(prompt: RuntimeLaunchPrompt): boolean {
  const lifecycle = (prompt as { _slackThreadLifecycle?: unknown })._slackThreadLifecycle;
  return Boolean(lifecycle) && prompt.source?.channel.toLowerCase() !== "slack";
}

function intakeNoticeTargetKey(prompt: RuntimeLaunchPrompt): string | undefined {
  const source = failureNoticeSource(prompt);
  if (!source) return undefined;
  return JSON.stringify([source.channel, source.accountId, source.instanceId, source.chatId, source.threadId]);
}

/**
 * Terminalize every prompt this start was holding: the launch prompt plus any
 * prompts stashed while it waited for a pool slot or cold start. The stash is
 * cleared so those prompts are neither silently orphaned nor re-injected into
 * a later, unrelated start. A resume start's prompt is synthesized from the
 * stash, so only the stashed originals are reported in that case.
 */
function reportLaunchIntakeFailure(options: StartRuntimeSessionOptions): void {
  const held = takeOwnedStash(options.stashedMessages, options.sessionName, getSessionByName(options.sessionName));

  const prompts: RuntimeLaunchPrompt[] = [];
  if (!(options.prompt._resumeStashedMessages === true && held.length > 0)) {
    prompts.push(options.prompt);
  }
  for (const message of held) {
    prompts.push(message.launchPrompt ?? { prompt: message.message.content });
  }

  const notifiedTargets = new Set<string>();
  for (const prompt of prompts) {
    // Every held prompt gets its own durable trace; each chat gets one notice.
    const targetKey = intakeNoticeTargetKey(prompt);
    const notifyUser = targetKey === undefined || !notifiedTargets.has(targetKey);
    if (targetKey !== undefined) notifiedTargets.add(targetKey);
    const agentId = prompt._agentId ?? options.prompt._agentId;
    reportRuntimePromptIntakeFailure({
      sessionName: options.sessionName,
      prompt,
      reason: "no_agent",
      stage: "launch",
      instanceId: options.instanceId,
      safeEmit: options.safeEmit,
      notifyUser,
      details: {
        ...(agentId ? { agentId } : {}),
        ...(prompts.length > 1 ? { heldPrompts: prompts.length } : {}),
      },
    });
  }
}

export async function startRuntimeSession(options: StartRuntimeSessionOptions): Promise<void> {
  const {
    sessionName,
    prompt,
    configModel,
    instanceId,
    streamingSessions,
    stashedMessages,
    safeEmit,
    drainPendingStarts,
    restartStashedSession,
    onToolBarrierReleased,
    crashRecovery,
  } = options;
  const runId = createSessionTraceRunId();
  const resumeStashedMessages = prompt._resumeStashedMessages === true;

  if (retainReleasedInput(prompt)) return;
  const rejectReleasedContact = () => {
    if (isReleasedContact(prompt)) throw new ReleasedContactRejected("Contact admission refused during launch");
  };
  if (!acceptsRunInput(sessionKeyForWork(sessionName), prompt)) return rejectReleasedContact();
  const sessionIdentity = resolveRuntimeSessionIdentity({ sessionName, prompt });
  if (!sessionIdentity) {
    // The agent disappeared between dispatch and launch. Permanent, so record
    // and acknowledge instead of throwing into a JetStream redelivery loop.
    reportLaunchIntakeFailure(options);
    return;
  }
  if (
    resumeStashedMessages &&
    !options.restartMessages &&
    stashedMessages.get(sessionName)?.length &&
    !stashedMessages.get(sessionName)?.some((message) => matchesRestoredOwner(message, sessionIdentity.session))
  )
    throw new Error("Stashed restart destination changed before runtime launch");
  let modelBrokerPlanClaim: ClaimedRuntimeModelBrokerPlan | undefined;
  if (prompt._modelBrokerTurnId) {
    const selection = resolveRequiredRuntimeModelBrokerSelection(
      sessionIdentity.agent,
      dbGetSetting(MODEL_BROKER_REQUIRED_SETTING) ?? undefined,
    );
    const runtimeId = process.env.RAVI_RUNTIME_ID?.trim();
    if (!selection || !runtimeId) throw new Error("The model-broker preflight identity is no longer valid.");
    const planIdentity = buildRuntimeModelBrokerPlanIdentity({
      selection,
      runtimeId,
      agentId: sessionIdentity.agent.id,
      sessionKey: sessionIdentity.dbSessionKey,
      turnId: prompt._modelBrokerTurnId,
    });
    modelBrokerPlanClaim = claimRuntimeModelBrokerPlan(planIdentity);
    if (!modelBrokerPlanClaim) {
      await planRuntimeModelBrokerRoute({
        agent: sessionIdentity.agent,
        sessionKey: sessionIdentity.dbSessionKey,
        turnId: prompt._modelBrokerTurnId,
        globalRequiredSetting: dbGetSetting(MODEL_BROKER_REQUIRED_SETTING) ?? undefined,
      });
      modelBrokerPlanClaim = claimRuntimeModelBrokerPlan(planIdentity);
    }
    if (!modelBrokerPlanClaim) throw new Error("Could not claim the model-broker route plan.");
  }
  let resolvedSession;
  try {
    if (!acceptsRunInput(sessionIdentity.dbSessionKey, prompt)) {
      // A thrown refusal releases the plan in the catch below.
      rejectReleasedContact();
      if (modelBrokerPlanClaim) await reportAbandonedPlan(modelBrokerPlanClaim, "provider_resolution_failed");
      return;
    }
    // A broker cache miss can yield after identity resolution. An attention
    // receipt still belongs to the exact parent and executor captured upstream.
    assertRecoveryTarget(prompt, sessionName, sessionIdentity.dbSessionKey);
    if (modelBrokerPlanClaim) options.assertRestartNotices?.();
    if (isThreadAttentionPrompt(prompt) || prompt._daemonRestartResume)
      resolveRuntimeSessionIdentity({ sessionName, prompt });
    resolvedSession = resolveRuntimeSession({
      sessionName,
      prompt,
      defaultRuntimeProviderId: DEFAULT_RUNTIME_PROVIDER_ID,
      identity: sessionIdentity,
      ...(modelBrokerPlanClaim ? { runtimeProviderIdOverride: modelBrokerPlanClaim.plan.lease.runtimeProvider } : {}),
    });
  } catch (error) {
    if (modelBrokerPlanClaim) {
      await reportAbandonedPlan(modelBrokerPlanClaim, "provider_resolution_failed");
    }
    throw error;
  }
  if (!resolvedSession) {
    reportLaunchIntakeFailure(options);
    return;
  }

  const {
    agent,
    runtimeProviderId,
    runtimeProvider,
    runtimeCapabilities,
    session,
    sessionCwd,
    dbSessionKey,
    storedRuntimeSessionParams,
    storedProviderSessionId,
    canResumeStoredSession,
    resumeDecision,
  } = resolvedSession;

  log.info("startRuntimeSession", {
    sessionName,
    sessionRef: logRef(dbSessionKey),
    provider: runtimeProviderId,
    providerSessionId: canResumeStoredSession ? storedProviderSessionId : undefined,
    willResume: canResumeStoredSession,
    resumeDecision,
  });

  const resolvedSource = resolveRuntimePromptSource(prompt, session);
  const approvalSource = prompt._approvalSource;

  updateRuntimeSessionMetadata(dbSessionKey, prompt);
  if (!resumeStashedMessages && !prompt[bootstrapBinding] && !parentWakeReceipt(prompt)) {
    saveMessage(
      sessionName,
      "user",
      resolvePersistedUserText(prompt),
      canResumeStoredSession ? storedProviderSessionId : undefined,
      {
        agentId: agent.id,
        channel: resolvedSource?.channel ?? prompt.context?.channelId,
        accountId: resolvedSource?.accountId ?? prompt.context?.accountId,
        chatId: resolvedSource?.chatId ?? prompt.context?.chatId,
        sourceMessageId: resolvedSource?.sourceMessageId ?? prompt.context?.messageId,
        commands: prompt.commands,
      },
    );
  }

  const runtimeResolution = resolveRuntimeForPrompt({
    sessionName,
    prompt,
    session,
    agent,
    configModel,
  });
  const selectedModel = modelBrokerPlanClaim?.plan.lease.model ?? runtimeResolution.options.model ?? configModel;
  const model = applyProviderModelRule(runtimeProviderId, selectedModel) ?? selectedModel;
  if (model !== selectedModel) {
    log.info("Remapped runtime model to provider catalog", {
      sessionName,
      provider: runtimeProviderId,
      requestedModel: selectedModel,
      model,
      modelSource: runtimeResolution.sources.model,
    });
  }
  try {
    const observation = ensureObserverBindingsForSession({
      sessionName,
      session,
      agent,
      prompt,
    });
    if (observation.source && (observation.bindings.length > 0 || observation.created.length > 0)) {
      recordRuntimeTraceEvent({
        sessionKey: dbSessionKey,
        sessionName,
        agentId: agent.id,
        runId,
        provider: runtimeProviderId,
        model,
        eventType: "observation.bindings",
        eventGroup: "observation",
        status: "ready",
        source: resolvedSource,
        payloadJson: {
          bindingIds: observation.bindings.map((binding) => binding.id),
          createdBindingIds: observation.created.map((binding) => binding.id),
          skipped: observation.skipped.slice(0, 20),
        },
      });
    }
  } catch (error) {
    log.warn("Failed to ensure observer bindings", { sessionName, error });
  }
  const abortController = new AbortController();
  let runtimeCredentialAttempt: Awaited<ReturnType<typeof buildRuntimeStartRequest>>["runtimeCredentialAttempt"];
  const abandonOrDefer = async (errorMessage: string) => {
    try {
      await abandonRuntimeStartAttempt(runtimeCredentialAttempt, errorMessage);
    } catch (error) {
      // Accounting must never replace the launch refusal or strand the slot.
      const attemptId = runtimeCredentialAttempt?.attemptId;
      if (runtimeCredentialAttempt?.authMethod === "model-broker") {
        log.warn("Failed to abandon model-broker attempt after runtime start failure", { error });
        return;
      }
      if (attemptId) options.deferAbandonment?.(attemptId, errorMessage);
      log.error("Start attempt requires reconciliation", { attemptRef: attemptId && logRef(attemptId), error });
    }
  };
  let modelBrokerPlanHandedToBuilder = false;
  // Liveness mark for the commands this runtime's tools start (runtime-tree.ts):
  // released when the runtime ends, so the jobs wrapper ends its tool calls.
  let runtimeTree: RuntimeTreeMark | null = null;
  let providerInvoked = false;

  const launchAtom =
    resumeStashedMessages || options.restartMessages ? undefined : createQueuedRuntimeUserMessage(prompt);
  const streamingSession: RuntimeHostStreamingSession = {
    sessionKey: dbSessionKey,
    sessionCreatedAt: session.createdAt,
    sessionAgentId: session.agentId,
    agentId: agent.id,
    queryHandle: createPendingRuntimeHandle(runtimeProviderId),
    runtimeProviderConfigRevision: session.runtimeProviderConfigRevision ?? 0,
    starting: true,
    abortController,
    pushMessage: null,
    pendingWake: false,
    pendingMessages: options.restartMessages ?? (launchAtom ? [launchAtom] : []),
    currentSource: resolvedSource,
    failureNoticeSource: failureNoticeSource(prompt) ?? null,
    currentModel: model,
    currentEffort: runtimeResolution.options.effort,
    currentThinking: runtimeResolution.options.thinking,
    currentTaskBarrierTaskId: normalizePromptTaskBarrierTaskId(prompt.taskBarrierTaskId),
    toolRunning: false,
    toolResultDeliveryPending: false,
    lastActivity: Date.now(),
    done: false,
    interrupted: false,
    turnActive: false,
    compacting: false,
    onTurnComplete: null,
    currentToolSafety: null,
    pendingAbort: false,
    agentMode: agent.mode,
    traceRunId: runId,
    toolEffectFence: resolveRuntimeToolEffectFence(runtimeProviderId, runtimeCapabilities.tools.permissionMode),
  };
  bindQueueOwner(streamingSession, streamingSession.pendingMessages);
  const ownsDestination = () => {
    if (streamingSessions.get(sessionName) !== streamingSession) return false;
    const owner = getUnexpiredSession(dbSessionKey);
    if (!owner || owner.agentId !== session.agentId || (owner.name ?? owner.sessionKey) !== sessionName) return false;
    const named = getSessionByName(sessionName);
    return (
      (!named || named.sessionKey === dbSessionKey) &&
      (!prompt._daemonRestartResume || restartDestinationMatches(sessionName, prompt))
    );
  };
  streamingSessions.set(sessionName, streamingSession);
  try {
    options.onRuntimeRegistered?.();
  } catch (error) {
    // The restart report filter can fail before a consumer exists. Detach
    // this provisional handle before yielding and propagate the original failure.
    streamingSession.done = true;
    streamingSession.starting = false;
    if (streamingSessions.get(sessionName) === streamingSession) streamingSessions.delete(sessionName);
    abortController.abort();
    if (modelBrokerPlanClaim) await reportAbandonedPlan(modelBrokerPlanClaim, "runtime_registration_failed");
    throw error;
  }
  updateRuntimeLiveState(sessionName, {
    activity: "thinking",
    summary: "starting runtime",
    agentId: agent.id,
    runId,
    provider: runtimeProviderId,
    model,
    source: resolvedSource,
  });

  try {
    recordRuntimeTraceEvent({
      sessionKey: dbSessionKey,
      sessionName,
      agentId: agent.id,
      runId,
      provider: runtimeProviderId,
      model,
      eventType: "runtime.start",
      eventGroup: "runtime",
      status: "starting",
      source: resolvedSource,
      payloadJson: {
        provider: runtimeProviderId,
        model,
        effort: runtimeResolution.options.effort ?? null,
        thinking: runtimeResolution.options.thinking ?? null,
        modelSource: runtimeResolution.sources.model,
        effortSource: runtimeResolution.sources.effort,
        thinkingSource: runtimeResolution.sources.thinking,
        cwd: sessionCwd,
        canResumeStoredSession,
        storedProviderSessionId: canResumeStoredSession ? storedProviderSessionId : null,
        resumeDecision,
        taskBarrierTaskId: normalizePromptTaskBarrierTaskId(prompt.taskBarrierTaskId) ?? null,
      },
    });

    assertRuntimeCompatibility(runtimeProvider, {
      requiresMcpServers: !!agent.specMode,
      requiresRemoteSpawn: !!agent.remote,
      toolAccessMode: shouldUseTurnScopedAuthorityForPrompt(prompt, resolvedSource)
        ? "restricted"
        : getRuntimeToolAccessMode(runtimeCapabilities, agent.id),
    });

    const resumableProviderSessionId = canResumeStoredSession ? storedProviderSessionId : undefined;

    log.info("Starting streaming session", {
      runId,
      sessionName,
      agentId: agent.id,
      provider: runtimeProviderId,
      model,
      effort: runtimeResolution.options.effort ?? null,
      thinking: runtimeResolution.options.thinking ?? null,
      modelSource: runtimeResolution.sources.model,
      effortSource: runtimeResolution.sources.effort,
      thinkingSource: runtimeResolution.sources.thinking,
      providerSessionId: resumableProviderSessionId ?? null,
      resuming: !!resumableProviderSessionId,
    });

    modelBrokerPlanHandedToBuilder = true;
    const capacityRetryHandlers = {
      sessionName,
      session,
      agent,
      runId,
      runtimeProviderId,
      instanceId,
      streamingSession,
      crashRecovery,
      safeEmit,
    };
    runtimeTree = mintRuntimeTree({ sessionName, provider: runtimeProviderId });
    const builtRuntimeRequest = await buildRuntimeStartRequest({
      ...(runtimeTree ? { runtimeTreeToken: runtimeTree.token } : {}),
      runId,
      sessionName,
      prompt,
      session,
      agent,
      configModel,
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
      resumeDecision,
      resolvedSource,
      approvalSource,
      streamingSession,
      stashedMessages,
      beforeStashPull: options.beforeStashPull,
      judgeFirstPull: options.judgeFirstPull,
      restartNotices: options.restartNotices,
      defaultRuntimeProviderId: DEFAULT_RUNTIME_PROVIDER_ID,
      crashRecovery,
      modelBrokerPlanClaim,
      onCapacityRetryExhausted: createCapacityRetryExhaustionHandler(capacityRetryHandlers),
      onCapacityRetryCancelled: createCapacityRetryCancellationHandler(capacityRetryHandlers),
    });
    runtimeCredentialAttempt = builtRuntimeRequest.runtimeCredentialAttempt;
    const { runtimeRequest, toolContext } = builtRuntimeRequest;

    // Request preparation can outlive the name binding. Never transfer
    // a stale attempt to a pause or call the provider on its behalf.
    assertRecoveryTarget(prompt, sessionName, dbSessionKey);
    if ((prompt._daemonRestartResume || resumeStashedMessages) && !ownsDestination())
      throw new Error("Restart destination changed during runtime preparation");
    const staleTask = !isCurrentTaskDispatch(dbSessionKey, prompt);
    const staleRun = !acceptsRunInput(dbSessionKey, prompt);
    if (
      staleRun ||
      staleTask ||
      retainReleasedInput(prompt) ||
      (launchAtom
        ? holdPausedAtom(dbSessionKey, launchAtom)
        : options.holdPausedRecovery?.(dbSessionKey) || holdPausedInput(dbSessionKey, prompt, { admitted: true }))
    ) {
      const pending = streamingSession.pendingMessages.filter(
        (message) => message !== launchAtom && acceptsRunInput(dbSessionKey, message.launchPrompt),
      );
      scheduleWorkSuccessors(dbSessionKey, pending);
      streamingSession.pendingMessages = [];
      streamingSession.done = true;
      if (streamingSessions.get(sessionName) === streamingSession) {
        markRuntimeLiveIdle(sessionName);
        streamingSessions.delete(sessionName);
      }
      runtimeTree?.release("runtime_start_failed");
      await abandonOrDefer(
        staleRun
          ? "automation run closed before start"
          : staleTask
            ? "task assignment expired before start"
            : "work paused before start",
      );
      if (staleRun || staleTask) rejectReleasedContact();
      return;
    }
    prompt[bootstrapBinding]?.validate?.();
    const original = resumeStashedMessages ? stashedMessages.get(sessionName)?.[0]?.launchPrompt : prompt;
    assertRecoveryTarget(prompt, sessionName, dbSessionKey);
    providerInvoked = true;
    const runtimeSession = runtimeProvider.startSession(runtimeRequest);
    markRuntimeCredentialAttemptStarted(runtimeCredentialAttempt?.attemptId);
    streamingSession.currentRuntimeCredential = runtimeCredentialAttempt;
    const persistedRuntimeProviderSessionId =
      canResumeStoredSession && !streamingSession.quotaEpisodeId ? storedProviderSessionId : undefined;
    // Do not stamp last-used `runtimeProvider` until a successful authenticated
    // turn. A failed Claude `/login` stub used to overwrite Codex here.
    if (canResumeStoredSession && persistedRuntimeProviderSessionId) {
      session.runtimeSessionParams = storedRuntimeSessionParams;
      session.runtimeSessionDisplayId = session.runtimeSessionDisplayId ?? storedProviderSessionId;
      session.providerSessionId = session.runtimeSessionDisplayId ?? storedProviderSessionId;
      session.sdkSessionId = session.runtimeSessionDisplayId ?? storedProviderSessionId;
    }

    await markRuntimeTaskAcceptedForPrompt(sessionName, prompt);

    streamingSession.queryHandle = runtimeSession;
    streamingSession.starting = false;
    // Only an admitted human input can address this notice. Never use a session fallback.
    const target = original && failureNoticeSource(original);
    if (
      streamingSession.quotaEpisodeId &&
      runtimeCredentialAttempt &&
      target &&
      agent.mode !== "sentinel" &&
      streamingSessions.get(sessionName) === streamingSession &&
      !streamingSession.done
    ) {
      try {
        if (claimQuotaSwitch(streamingSession.quotaEpisodeId, runtimeCredentialAttempt.credentialId)) {
          void nats
            .emit(`ravi.session.${sessionName}.response`, {
              response: original?._operatorPrivateReader
                ? "Retomei seu pedido no mesmo modelo com outra conta autorizada após atingir o limite de uso."
                : "Retomei seu pedido no mesmo modelo após atingir o limite de uso.",
              target,
              _emitId: streamingSession.quotaEpisodeId,
              _instanceId: instanceId,
              _pid: process.pid,
              _v: 2,
            })
            .catch((error) => log.warn("Failed to publish credential recovery notice", { sessionName, error }));
        }
      } catch (error) {
        log.warn("Could not claim credential recovery notice", { sessionName, error });
      }
    }

    runWithContext(toolContext, () =>
      runRuntimeEventLoop({
        runId,
        sessionName,
        session,
        agent,
        streaming: streamingSession,
        runtimeSession,
        runtimeCapabilities,
        model,
        instanceId,
        defaultRuntimeProviderId: DEFAULT_RUNTIME_PROVIDER_ID,
        streamingSessions,
        stashedMessages,
        restartNotices: options.restartNotices,
        safeEmit,
        drainPendingStarts,
        isRuntimeSessionHeld: options.isRuntimeSessionHeld,
        restartStashedSession,
        onToolBarrierReleased,
        crashRecovery,
      }),
    )
      .catch((err) => {
        const isAbort = err instanceof Error && /abort/i.test(err.message);
        if (isAbort) {
          log.info("Streaming session aborted", { sessionName });
        } else {
          log.error("Streaming session failed", { sessionName, error: err });
        }
      })
      .finally(() => {
        // The loop clears this at the end of its cleanup; a loop that threw
        // before reaching it must not keep sweepers off a dead session.
        streamingSession.eventLoopActive = false;
        // The runtime is over: its tool calls still running are ended by their watchdogs.
        runtimeTree?.release("runtime_ended");
      });
  } catch (err) {
    // Stale starts have already released the runtime and attempt above.
    if (err instanceof ReleasedContactRejected) throw err;
    if (modelBrokerPlanClaim && !modelBrokerPlanHandedToBuilder) {
      await reportAbandonedPlan(modelBrokerPlanClaim, "runtime_preparation_failed");
    }
    runtimeTree?.release("runtime_start_failed");
    const errorMessage = err instanceof Error ? err.message : String(err);
    await abandonOrDefer(errorMessage);
    if (!providerInvoked && (err instanceof RecoveryTargetChanged || err instanceof PendingRestartTransfer)) {
      // The original receipt still owns launchAtom. Only separately queued
      // successors need to be released. Do not signal failure to the new owner.
      streamingSession.done = true;
      streamingSession.starting = false;
      streamingSession.abortController.abort();
      if (streamingSessions.get(sessionName) === streamingSession) streamingSessions.delete(sessionName);
      const successors = streamingSession.pendingMessages.filter((atom) => atom !== launchAtom);
      let failedTransfer: FailedSuccessorTransfer | undefined;
      try {
        scheduleWorkSuccessors(dbSessionKey, successors, undefined, session.createdAt);
      } catch (error) {
        // The transaction rolled back. Keep the batch outside the live slot
        // and preserve the original typed refusal for the admission owner.
        failedTransfer = { key: dbSessionKey, createdAt: session.createdAt, messages: successors };
        log.error("Could not persist accepted successors after a refused start", {
          sessionRef: logRef(dbSessionKey),
          count: successors.length,
          error,
        });
      }
      if (err instanceof RecoveryTargetChanged) options.onTargetRefusedBeforeProvider?.();
      drainPendingStarts(failedTransfer);
      throw err;
    }
    // Snapshot both queues before hold mutates the stash and drain can start another owner.
    const queuedAtFailure = streamingSession.pendingMessages.slice();
    const alreadyStashed = [...(stashedMessages.get(sessionName) ?? [])];
    // Abandonment may have yielded the name or handle to another start.
    // The stale builder owns only its own resources, never the new wait.
    const current = ownsDestination();
    const credentialHold =
      current && isRuntimeCredentialUnavailableError(err)
        ? holdStartForRuntimeCredential(options, streamingSession.pendingMessages.splice(0), err.selection, {
            sessionKey: dbSessionKey,
            agentId: session.agentId,
          })
        : undefined;

    if (credentialHold?.held && streamingSession.quotaEpisodeId && isRuntimeCredentialUnavailableError(err)) {
      try {
        markQuotaHeld(streamingSession.quotaEpisodeId, err.outage.providerResetAt);
      } catch (error) {
        log.warn("Could not record the quota notice for an existing hold", { sessionName, error });
      }
    }

    log.error("Failed to start streaming session", {
      sessionName,
      provider: runtimeProviderId,
      error: err,
    });

    streamingSession.done = true;
    streamingSession.starting = false;
    if (!streamingSession.abortController.signal.aborted) {
      streamingSession.abortController.abort();
    }
    const stillOwnsHandle = streamingSessions.get(sessionName) === streamingSession;
    if (stillOwnsHandle) streamingSessions.delete(sessionName);
    drainPendingStarts();
    if (!current || !stillOwnsHandle) return;
    updateRuntimeLiveState(sessionName, {
      activity: "blocked",
      // The live state is read by agents and the operator (`ravi sessions`): the cause, not the chat sentence.
      summary: operatorRuntimeFailureDetail(err),
      agentId: agent.id,
      runId,
      provider: runtimeProviderId,
      model,
      source: resolvedSource,
    });

    recordRuntimeTraceEvent({
      sessionKey: dbSessionKey,
      sessionName,
      agentId: agent.id,
      runId,
      provider: runtimeProviderId,
      model,
      eventType: "runtime.start",
      eventGroup: "runtime",
      status: "failed",
      source: resolvedSource,
      error: errorMessage,
      payloadJson: {
        provider: runtimeProviderId,
        recoverable: false,
        ...(credentialHold && isRuntimeCredentialUnavailableError(err)
          ? {
              credentialHold: credentialHold.held,
              credentialFailureKind: err.outage.kind,
              credentialAgentRestricted: err.agentRestricted,
              credentialQuotaExhausted: err.quotaExhausted,
              credentialRecheck: resumeStashedMessages,
            }
          : {}),
      },
    });

    await safeEmit(`ravi.session.${sessionName}.runtime`, {
      type: "turn.failed",
      ...(prompt._bridgeTurnId ? { _bridgeTurnId: prompt._bridgeTurnId } : {}),
      provider: runtimeProviderId,
      _turnProvenance: classifyTurnProvenance({ prompt }),
      error: errorMessage,
      recoverable: false,
      ...(credentialHold?.held ? { credentialHold: true } : {}),
      ...(resolvedSource ? { _source: resolvedSource } : {}),
    });

    if (agent.mode === "sentinel") return;
    // A start can carry several people and internal work. The session fallback is never a recipient.
    const candidates = queuedAtFailure.flatMap((message) => (message.launchPrompt ? [message.launchPrompt] : []));
    if (!candidates.length && !resumeStashedMessages) candidates.push(prompt);
    // Only the originals which this start actually holds can claim a queue notice.
    if (credentialHold?.held || resumeStashedMessages) {
      // Another owner's held atoms never claim this start's notice.
      const owner = { sessionKey: dbSessionKey, agentId: session.agentId };
      for (const message of alreadyStashed)
        if (message.launchPrompt && matchesRestoredOwner(message, owner)) candidates.push(message.launchPrompt);
    }
    for (const candidate of candidates) {
      const source = failureNoticeSource(candidate);
      if (!source) continue;
      const held = credentialHold?.held === true && isCredentialWaitReplayablePrompt(candidate);
      await publishFailureNotice(createFailureNotice(source, runtimeProviderId, err, held), async (emitId) => {
        const personNotice = formatUserFacingTurnFailure(err);
        const failureText = appendOperatorFailureNote(
          held && isRuntimeCredentialUnavailableError(err) && err.outage
            ? formatRuntimeCredentialWaitNotice(RETAINED_REQUEST_TTL_MS, err.outage)
            : personNotice,
          candidate._operatorPrivateReader ? { cause: operatorRuntimeFailureDetail(err) } : undefined,
        );
        await nats.emit(`ravi.session.${sessionName}.response`, {
          response: failureText,
          target: source,
          _emitId: emitId,
          _instanceId: instanceId,
          _pid: process.pid,
          _v: 2,
        });
      }).catch((error) => log.warn("Failed to publish start failure notice", { sessionName, error }));
    }
  }
}

async function abandonRuntimeStartAttempt(
  binding: RuntimeCredentialAttemptBinding | undefined,
  errorMessage: string,
): Promise<void> {
  if (binding?.authMethod !== "model-broker") {
    completeRuntimeCredentialAttempt(binding?.attemptId, {
      status: "abandoned",
      metadata: { phase: "runtime.start", error: errorMessage },
    });
    return;
  }
  if (
    !binding.attemptId ||
    !binding.modelBrokerId ||
    !binding.modelBrokerLeaseId ||
    !binding.modelBrokerRuntimeId ||
    !binding.modelBrokerSessionKey ||
    !binding.modelBrokerTurnId
  ) {
    return;
  }
  await reportRuntimeModelBrokerAttempt(createModelBroker(binding.modelBrokerId), {
    attemptId: binding.attemptId,
    turnId: binding.modelBrokerTurnId,
    leaseId: binding.modelBrokerLeaseId,
    runtimeId: binding.modelBrokerRuntimeId,
    sessionKey: binding.modelBrokerSessionKey,
    outcome: "abandoned",
    effectState: "none",
    failureKind: "runtime_start_failed",
  });
  binding.modelBrokerAttemptTerminal = true;
}

import {
  admittedWakeDestination,
  backgroundWakePreparationError,
  boundTaskPublisher,
} from "./background-task-target.js";
import { getUnexpiredSession } from "../router/sessions.js";
import { matchesRestoredOwner, queueAgentOf, restoredRestartEpochs, restartEpochsOwedBy } from "./host-session.js";
import { completeRuntimeCredentialAttempt } from "./credential-store.js";
import { logRef } from "../channels/log-ref.js";
import { manualNativeWakeValid, resolveRetainedStartTarget } from "./start-admission-resume.js";
import type { DeferredPromptDelivery } from "./prompt-subscription.js";
import { activeQuotaWindow, beginQuotaEpisode } from "./credential-episode.js";
import {
  isRuntimeSessionServing,
  RecoveryTargetChanged,
  RuntimePlanningFailure,
  RuntimeStartCapacityError,
  type RuntimeStartCapacitySnapshot,
} from "./start-admission.js";
import {
  BACKGROUND_TASK_LOST_REASON,
  buildBackgroundTaskLostPrompt,
  decideIdleEviction,
  deliverBackgroundWake,
  expiredNativeTaskGroups,
  hasProcessBoundBackgroundWork,
  nativeTaskWakeMeta,
  resolveRuntimeBackgroundTaskTtlMs,
  type BackgroundWakeMeta,
  type BackgroundWakePublisher,
} from "./background-work.js";
import { ensureLocalInboxSchema } from "../inbox/local-db.js";
import { registerRestartHandoff, wasRestartEpochConfirmed } from "./restart-handoff.js";
import {
  holdBootstrapNote,
  restartInputReceipt,
  restartLedgerDelivered,
  restartEpochTakenByProvider,
  isBootstrap,
  isHeldNoteAvailable,
  retainedBootstrap,
  transferBootstrapNotes,
  waitingBootstrapNotes,
  type BootstrapState,
} from "./start-admission-inbox.js";
import { configStore } from "../config-store.js";
import {
  acceptsRunInput,
  bindRestartContact,
  matchesReleasedContact,
  restartContactConsumed,
  hasClosedRunContacts,
  interruptedContactAtClose,
  humanInput,
  runAtKey,
  restartRunAllowed,
} from "../automation/run-admission.js";
import { interceptOwnerClaimPrompt } from "./owner-claim-intake.js";
import { DecisionDispatchRejectedError } from "../decisions/model.js";
import {
  restartContact,
  inheritedContact,
  bootstrapBinding,
  boundNotes,
  heldCommands,
  heldNoteId,
  recoveryTarget,
  parentWakeReceipt,
  resolveNativeWake,
  releasedInput,
  type BootstrapInput,
  CancelledBootstrapInput,
  retainedSupplement,
  isThreadAttentionPrompt,
  isThreadWaitBlockedEventPrompt,
  assertThreadAttentionSession,
} from "./message-types.js";
import {
  orderRecoveredInputs,
  mergeRuntimeSteeringCohort,
  owedRestartAtoms,
  restartInputIds,
  restartInputKeys,
  selectRestartSnapshotMessages,
} from "./delivery-queue.js";
import {
  recordReassignedInputs,
  retainChangedOwner,
  retainReassignedSnapshot,
  remainingQueueParts,
  reassignedInputAttempted,
  scheduleWorkSuccessors,
  isReleasedContact,
  ReleasedContactRejected,
  blockingPause,
  hasPausedWork,
  holdPausedInput,
  holdPausedAtom,
  snapshotAttempted,
  stashedAttempted,
  sessionKeyForWork,
  isWorkPaused,
  pausedRestartEpochsOwed,
  releasedRestartEpochsInFlight,
} from "./work-pause.js";
import { terminalizePendingChannelMessages } from "./pending-channel-turns.js";
import { saveMessage } from "../db.js";
import {
  DEFAULT_DELIVERY_BARRIER,
  chooseMoreUrgentBarrier,
  describeDeliveryBarrier,
  type DeliveryBarrier,
  type DeliveryBarrierSource,
} from "../delivery-barriers.js";
import { createHash, randomUUID } from "node:crypto";
import { nats } from "../nats.js";
import { restartDestinationMatches } from "./session-resolver.js";
import { getSession, getSessionByName, type SessionEntry } from "../router/index.js";
import { withOperatorPrivateReader } from "../knowledge/turn/audience.js";
import { withKnowledgePreamble } from "../knowledge/turn/preamble.js";
import {
  appPromptHooksOn,
  fenceRestoredTurnText,
  newAppTurnNonce,
  withAppPromptHooks,
} from "../apps/hooks/prompt-preamble.js";
import {
  RESTART_RESUME_WINDOW_MS,
  dbConfirmRestartPublication,
  dbTryClaimRestartHeldInput,
  dbRestartHeldInputClaimed,
  getDb,
  dbGetDaemonRestartSessionSnapshot,
  dbGetSetting,
  dbRecordDaemonRestartSessionSnapshot,
} from "../router/router-db.js";
import {
  createSessionTraceTurnId,
  recordRuntimeTraceEvent,
  recordTerminalTurnTrace,
} from "../session-trace/runtime-trace.js";
import {
  dbHasActiveAssignedTaskForSession,
  dbHasActiveTaskForSession,
  dbHasServingTaskForSession,
} from "../tasks/task-db.js";
import { logger } from "../utils/logger.js";
import { appHookContinuityOf } from "./compaction-epoch.js";
import { resolveRuntimeContext, revokeAgentRuntimeContextsForSession } from "./context-registry.js";
import type { RuntimeCrashRecoveryCoordinator } from "./crash-recovery.js";
import { selectRuntimeCredential } from "./credential-pool.js";
import {
  refreshForRuntimeStart,
  normalizeRuntimeCredentialSelectionRequest,
  previewRuntimeCredentialResolution,
} from "./credential-resolver.js";
import type { RuntimeCredentialWaitSelection } from "./credential-unavailable.js";
import {
  boundReview,
  sameReviewAttempt,
  reviewResumeDecision,
  type ReviewResumePorts,
  type HeldThreadStart,
} from "../handoffs/review-resume.js";
import { tryEnterReviewAttempt } from "../handoffs/review-attempt.js";
import { RuntimeCredentialWaiter } from "./credential-wait.js";
import { getReviewEndEvent } from "../session-trace/session-trace-db.js";
import {
  buildRestartLostBackgroundTasksPrompt,
  groupByOrigin as groupRestartTasksByOrigin,
  returnRestartTaskReport,
  takeRestartTaskReport,
} from "./restart-background-tasks.js";
import {
  CREDENTIAL_ADMISSION_GRACE_MS,
  RETAINED_REQUEST_TTL_MS,
  credentialHoldExpired,
  notifyExpiredRetainedMessages,
} from "./retained-request-expiry.js";
import {
  claimedRestartPendingIds,
  hasRuntimeTurnAttemptInputMutation,
  type RuntimeTurnAttemptTerminalStatus,
} from "./crash-recovery-store.js";
import {
  createQueuedRuntimeUserMessage,
  getRuntimePromptDeliveryBarrier,
  hasIsolatedRuntimeTurnEnvelope,
  withoutSharedTriggerAuthority,
  runtimeTurnActorKey,
  hasDeliverableRuntimeMessages,
  prepareRuntimeInterruptSuccessor,
  turnHasOpenApprovalRequest,
  pendingApprovalHoldNotice,
  pendingApprovalHoldNoticeTarget,
  isCurrentBootstrapInput,
  shouldInterruptRuntimeForIncoming,
  type RuntimeInterruptSuccessorPreparation,
  wakeRuntimeSessionIfDeliverable,
  markRestartReportWakesAdmitted,
} from "./delivery-queue.js";
import { resolveSessionOutputTargetPreserving } from "./session-output-target.js";
import { triggerAuthorityLendsOwner, triggerOwnSessionAdmitsPrompt } from "../triggers/authority.js";
import { normalizePromptTaskBarrierTaskId } from "./host-env.js";
import {
  CRASH_RECOVERY_RESTART_RESUME_MODE_METADATA_KEY,
  buildDaemonRestartResumePrompt,
  captureRestartTurnAuthority,
  readRestartPendingMessages,
  DAEMON_RESTART_INTERRUPTED_ATTEMPT_METADATA_KEY,
  RESTART_TURN_AUTHORITY_METADATA_KEY,
  resolveCrashRecoveryRestartResumeMode,
  resolveRestartSnapshotInterruptedAttemptId,
} from "./daemon-restart-resume.js";
import {
  bindQueueOwner,
  getCrashRecoveryReplayablePendingRuntimeMessages,
  getPendingRuntimeTurnSuccessors,
  getRuntimeTurnReplaySafety,
  isReleasableDoneRuntimeSession,
  markUnhandedAfterFailure,
  runtimeTurnAttemptTerminalEventType,
  shutdownRuntimeStreamingSession,
  stashPendingRuntimeMessages,
  type RuntimeHostStreamingSession,
  type RuntimeMessageTarget,
  type RuntimeUserMessage,
} from "./host-session.js";
import { applyDirectRuntimeModelSwitch, resolveRuntimeModelSwitchStrategy } from "./model-switch.js";
import { resolveRequestedRuntimeProvider, UnusableAgentModelPresetError } from "./runtime-selection.js";
import {
  MODEL_BROKER_REQUIRED_SETTING,
  buildRuntimeModelBrokerPhysicalFingerprint,
  buildRuntimeModelBrokerSelectionCompatibilityKey,
  resolveRequiredRuntimeModelBrokerSelection,
} from "./model-broker.js";
import { planRuntimeModelBrokerRoute, type RuntimeModelBrokerPlan } from "./model-broker-planning.js";
import type { RuntimeProviderId } from "./types.js";
import type { RuntimeSafeEmit } from "./host-event-loop.js";
import { ownsWaitingDebounce, assertRecoveryTarget } from "./debounce-store.js";
import { markRuntimeLiveIdle, updateRuntimeLiveState } from "./live-state.js";
import {
  PROVIDER_TRANSPORT_FAILURE_REASON,
  RUNTIME_RECOVERY_RESTART_LIMITS,
  STUCK_SESSION_RECLAIM_REASON,
} from "./recovery-classification.js";
import { createFailureNotice, failureNoticeSource, publishFailureNotice } from "./failure-notice.js";
import { formatUserFacingTurnFailure } from "./public-failure.js";
import { PERSON_FAILURE_SENTENCES } from "./person-failure-sentence.js";
import { isScheduledProviderCapacityRetry } from "./provider-capacity-retry.js";
import { reportRuntimePromptIntakeFailure } from "./intake-failure.js";
import {
  startRuntimeSession,
  updateRuntimeSessionMetadata,
  type PendingRuntimeSessionStart,
  type FailedSuccessorTransfer,
} from "./session-launcher.js";
import type { RuntimeLaunchPrompt } from "./message-types.js";
import {
  dropRuntimeRestartNotices,
  neutralizeForgedRuntimeNotice,
  pruneExpiredRuntimeRestartNotices,
  recordRuntimeRestartNotice,
  type RuntimeRestartNotices,
} from "./restart-notice.js";
import { abortDropsRestartNotices } from "./abort-reasons.js";
import { isSameRuntimeTurnSurface } from "./turn-surface.js";
import type { RuntimeRecoveryExhaustedAlertInput } from "./runtime-recovery-alert.js";
import {
  combineSessionSurfacePromptContents,
  resolvePersistedUserText,
  resolveRuntimePromptText,
  withSessionSurfaceHint,
} from "./session-surface-hint.js";
import { resolveInheritedTaskBindingTaskId, resolveRuntimeForPrompt } from "./task-runtime-context.js";
import {
  RUNTIME_SESSION_RECLAIM_INTERVAL_MS,
  buildRuntimeSessionPoolSnapshot,
  classifyRuntimeSessionStartLane,
  isObserverRuntimeSessionName,
  isObserverRuntimeStart,
  isTaskSessionName,
  resolveRuntimeIdleSessionTtlMs,
  resolveRuntimePendingStartTimeoutMs,
  resolveRuntimeStreamingSession,
  resolveRuntimeTurnInactivityMs,
  type RuntimeSessionPoolSnapshot,
  type RuntimeSessionStartLane,
  type RuntimeStreamingSessionIdentity,
} from "./session-pool.js";

const log = logger.child("runtime:session-dispatcher");

// Delivery provenance still carries the task binding. Only automation
// cleanup and capture need to distinguish a contact with an inherited task.
function activeContactTurn(session: RuntimeHostStreamingSession) {
  if (!session.turnActive) return false;
  if (session.currentTurnProvenance?.origin === "human") return true;
  return (
    session.currentTurnProvenance?.origin === "task" &&
    session.pendingMessages.some(
      (m) =>
        !!m.pendingId &&
        session.currentTurnPendingIds?.includes(m.pendingId) &&
        !!m.launchPrompt?._inheritedTaskBarrierTaskId &&
        humanInput(m.launchPrompt),
    )
  );
}

function narrowClosedRestart(key: string, prompt: RuntimeLaunchPrompt) {
  const wake = prompt._daemonRestartResume;
  if (
    !wake ||
    wake.sessionKey !== key ||
    wake.noticeOnly ||
    interruptedContactAtClose(key, wake.restartEpoch, prompt._automationChildRunId) ||
    (!prompt._automationChildRunId &&
      (wake.pendingOnly ||
        dbGetDaemonRestartSessionSnapshot(wake.restartEpoch, key)?.metadata?.humanContinuation === true)) ||
    !hasClosedRunContacts(key, wake.restartEpoch, prompt._automationChildRunId)
  )
    return prompt;
  const narrowed = buildDaemonRestartResumePrompt({
    restartEpoch: wake.restartEpoch,
    reason: "automation_child_run_closed",
    sessionKey: key,
    mode: "pending_only",
    runtimeProvider: wake.runtimeProvider,
  });
  narrowed._daemonRestartResume = { ...wake, ...narrowed._daemonRestartResume!, updateContinuation: undefined };
  if (prompt._agentId) narrowed._agentId = prompt._agentId;
  if (prompt[recoveryTarget]) narrowed[recoveryTarget] = prompt[recoveryTarget];
  return narrowed;
}

// Re-plan only the atoms that still belong to this deferred delivery.
// Reloading the whole epoch here could pick up a sibling's accepted inputs.
function refreshDeferredRestart(key: string, original: RuntimeLaunchPrompt, messages: RuntimeUserMessage[]) {
  const wake = narrowClosedRestart(key, original);
  if (!acceptsRunInput(key, wake)) return;
  const eligible = messages.filter(
    (message) =>
      isCurrentBootstrapInput(message) &&
      !restartContactConsumed(message, key) &&
      (wake !== original ? humanInput(message.launchPrompt) : acceptsRunInput(key, message.launchPrompt)),
  );
  for (const message of eligible) message.refreshBoundNotes?.(message);
  const refreshed = buildStashedRestartPrompt(eligible);
  if (!refreshed) return;
  const prompt = {
    ...refreshed,
    ...(wake[recoveryTarget] ? { [recoveryTarget]: wake[recoveryTarget] } : {}),
    _agentId: wake._agentId ?? refreshed._agentId,
    _daemonRestartResume: wake._daemonRestartResume,
    _automationChildRunId: wake._automationChildRunId ?? refreshed._automationChildRunId,
    _modelBrokerTurnId: wake._modelBrokerTurnId,
  };
  return { prompt, messages: eligible };
}

function admitAutomationInput(
  sessionKey: string,
  prompt: RuntimeLaunchPrompt | undefined,
  stage: "intake" | "immediate" | "restore" | "reservation",
) {
  if (acceptsRunInput(sessionKey, prompt)) return true;
  const run = runAtKey(sessionKey);
  log.info("automation_run_input_rejected", {
    sessionKey,
    stage,
    runId: run?.id,
    expectedRunId: prompt?._automationChildRunId,
    reason: !run ? "missing_or_reassigned" : run.status === "closed" ? "closed" : "identity_mismatch",
  });
  if (stage !== "restore" && isReleasedContact(prompt)) throw new ReleasedContactRejected("Contact admission refused");
  return false;
}

// Transport restarts escalate instead of hammering a provider that just dropped
// the connection. The budget stays at two restarts; the schedule only spaces
// them out (attempt 1 → 1s, attempt 2 → 5s, attempt 3 → 15s if the budget ever
// grows). Everything else restarts immediately, as before.
const TRANSPORT_RESTART_BACKOFF_MS: readonly number[] = [1_000, 5_000, 15_000];
// A stuck reclaim restarts once to deliver the prompts queued behind the stuck
// turn. A provider that hangs again is not hammered: the second reclaim stops.
const RUNTIME_RECOVERY_EXHAUSTED_USER_MESSAGE: string = PERSON_FAILURE_SENTENCES.recoveryExhausted;
const RUNTIME_RESTART_EXHAUSTED_ERROR =
  "Runtime provider stream closed repeatedly. Automatic recovery was stopped; send a new message to retry.";
const NATIVE_STEER_ACTIVE_TURN_MAX_IDLE_MS = 30_000;
const IDLE_GAP_RECOVERY_MS = Math.max(1_000, Number(process.env.RAVI_RUNTIME_IDLE_GAP_RECOVERY_MS) || 5_000);
const DEFAULT_BARRIER_STUCK_ALERT_MS = 30_000;

function resolveBarrierStuckAlertMs(value = process.env.RAVI_RUNTIME_BARRIER_STUCK_MS): number {
  const parsed = Number.parseInt(String(value ?? ""), 10);
  if (Number.isFinite(parsed) && parsed > 0) {
    return Math.max(1, parsed);
  }
  return DEFAULT_BARRIER_STUCK_ALERT_MS;
}

function resolveTransportRestartBackoffMs(reason: string, restartAttempt: number | undefined): number {
  if (reason !== PROVIDER_TRANSPORT_FAILURE_REASON || restartAttempt === undefined) return 0;
  const index = Math.min(Math.max(restartAttempt, 1), TRANSPORT_RESTART_BACKOFF_MS.length) - 1;
  return TRANSPORT_RESTART_BACKOFF_MS[index] ?? 0;
}

interface DebounceState {
  deliveries: Map<RuntimeLaunchPrompt, DeferredPromptDelivery>;
  messages: RuntimeLaunchPrompt[];
  timer: ReturnType<typeof setTimeout>;
  debounceMs: number;
}

interface DaemonRestartSnapshotOptions {
  restartEpoch: string;
  reason: string;
  stoppedAt?: number;
}

interface DeferredAfterTaskStart {
  prompt: RuntimeLaunchPrompt;
  restartMessages?: RuntimeUserMessage[];
}

interface RestartSnapshotAccumulator {
  sessionKey: string;
  sessionName: string;
  agentId?: string;
  runtimeProvider?: string;
  activity: string;
  nonIdle: boolean;
  lastActivityAt: number;
  stoppedAt: number;
  pendingMessages: RuntimeUserMessage[];
  retryOwners: RuntimeHostStreamingSession[];
  metadata: Record<string, unknown>;
}

export interface RuntimeSessionDispatcherOptions {
  instanceId: string;
  maxConcurrentSessions: number;
  interactiveReservedSessions: number;
  safeEmit: RuntimeSafeEmit;
  notifyRuntimeRecoveryExhausted(input: RuntimeRecoveryExhaustedAlertInput): Promise<void>;
  getConfigModel(): string;
  crashRecovery: RuntimeCrashRecoveryCoordinator;
  bootstrapState?(sessionKey: string, prompt: RuntimeLaunchPrompt): BootstrapState;
  /** Test seam: ask the credential pool whether a held session can start again. */
  isRuntimeCredentialAvailable?: (selection: RuntimeCredentialWaitSelection) => Promise<boolean>;
  runtimeCredentialRecheckMs?: number;
  reviewResume?: ReviewResumePorts & { threadStart(prompt: RuntimeLaunchPrompt): HeldThreadStart | undefined };
  /** Test seam: the clock of the credential hold (deadline of held messages). */
  now?: () => number;
  pendingStartTimeoutMs?: number;
  idleSessionTtlMs?: number;
  /**
   * A session whose runtime stays up while it is idle between turns: someone is on a live voice call
   * with it, and the next thing they say must not wait for a cold start or for room in the pool.
   * Idle reclaim, for pool pressure or for the idle TTL, leaves it alone.
   */
  isRuntimeSessionHeld?: (sessionName: string) => boolean;
  /** How long a session with pending background work may sit without a turn. */
  backgroundTaskTtlMs?: number;
  turnInactivityMs?: number;
  reclaimIntervalMs?: number;
  /** Durable wake used to report background work lost on eviction. Injectable for tests. */
  publishBackgroundWake?: BackgroundWakePublisher;
  /** Retry schedule of a durable wake. Tests only; production uses the default. */
  backgroundWakeRetryDelaysMs?: readonly number[];
}

export interface RuntimeAbortProvenance {
  source?: string;
  action?: string;
  reason?: string;
  actor?: string;
  correlationId?: string;
  request?: unknown;
}

class ReviewResumeDeferred extends Error {}

const STATELESS_OBSERVATION_POLL_MS = 500;
const STATELESS_OBSERVATION_MAX_WAIT_MS = 10 * 60_000;

/** A runtime still serving work: starting, in a turn, compacting, running a tool or holding input. */
function runtimeSessionIsServing(session: RuntimeHostStreamingSession): boolean {
  return (
    session.starting ||
    session.turnActive ||
    session.compacting ||
    session.toolRunning ||
    session.pendingMessages.length > 0 ||
    Boolean(session.pendingWake)
  );
}

/**
 * Prompts whose turn runs their own text only: a trigger fire that lends its owner's authority, and
 * an observation notice (its turn is observer-originated, so a person's text riding along would go
 * unobserved). Held `!!` text never joins them.
 */
function promptRunsOnlyItsOwnText(prompt: RuntimeLaunchPrompt): boolean {
  return triggerAuthorityLendsOwner(prompt._triggerAuthority) || prompt._observationNotice !== undefined;
}

function currentQueueOwner(name: string) {
  const entry = getSessionByName(name) ?? getSession(name);
  if (!entry || (entry.name ?? entry.sessionKey) !== name) return null;
  return getUnexpiredSession(entry.sessionKey);
}
function queueOwnerKey(name: string) {
  const owner = currentQueueOwner(name);
  return owner ? JSON.stringify([owner.sessionKey, owner.agentId]) : undefined;
}

type StartTarget = NonNullable<RuntimeLaunchPrompt[typeof recoveryTarget]>;
type HeldNote = string | RuntimeLaunchPrompt;
type NoteOwner = StartTarget & { agentId?: string; executorId?: string };

function configuredQueueExecutor(agentId: string | undefined) {
  const config = configStore.getConfig();
  return (agentId && config.agents[agentId]) || config.agents[config.defaultAgent];
}

// A display name can change between any two operations, including after restoration.
// Keep the original order of ordinary and bootstrap notes in one generation-owned queue.
function noteOwnerFor(target: NoteOwner): NoteOwner {
  if ("executorId" in target) return target;
  const agentId = target.agentId ?? getSession(target.sessionKey)?.agentId;
  const executor = configuredQueueExecutor(agentId);
  return { sessionKey: target.sessionKey, createdAt: target.createdAt, agentId, executorId: executor?.id };
}

class HeldTurnNotes {
  private readonly queues = new Map<string, HeldNote[]>();

  private key(name: string, target?: StartTarget) {
    const owner = target ?? getSessionByName(name) ?? getSession(name);
    if (!owner) return JSON.stringify([name]);
    const { sessionKey, createdAt, agentId, executorId } = noteOwnerFor(owner);
    return JSON.stringify([sessionKey, createdAt, agentId, executorId]);
  }

  get size() {
    return this.queues.size;
  }
  clear() {
    this.queues.clear();
  }
  has(name: string) {
    return this.queues.has(this.key(name));
  }
  get(name: string, target?: StartTarget) {
    return this.queues.get(this.key(name, target));
  }
  set(name: string, notes: HeldNote[], target?: StartTarget) {
    const key = this.key(name, target);
    if (notes.length) this.queues.set(key, notes);
    else this.queues.delete(key);
  }
}

type ExpiryBatch = {
  name: string;
  expired: RuntimeUserMessage[];
  notifiedChats?: Set<string>;
  /** The inputs the prune keeps; without it, the name's current stash and live queue. */
  survivors?: RuntimeUserMessage[];
  /** The session the expired inputs belong to, when they carry no owner of their own. */
  sessionKey?: string;
};

export class RuntimeSessionDispatcher {
  readonly streamingSessions = new Map<string, RuntimeHostStreamingSession>();
  readonly debounceStates = new Map<string, DebounceState>();
  private readonly restartQueues = new WeakMap<
    NonNullable<RuntimeLaunchPrompt["_daemonRestartResume"]>,
    RuntimeUserMessage[]
  >();
  private readonly blockedAfterTask = new Set<string>();
  /** Restart envelopes whose admission was refused (withdrawn or reassigned) before launch. */
  private readonly refusedRestarts = new WeakSet<NonNullable<RuntimeLaunchPrompt["_daemonRestartResume"]>>();
  /** Restarts already admitted into an after-task queue; release does not reapply the snapshot deadline. */
  private readonly acceptedRestarts = new WeakSet<NonNullable<RuntimeLaunchPrompt["_daemonRestartResume"]>>();
  readonly deferredAfterTaskStarts = new Map<string, DeferredAfterTaskStart[]>();
  private readonly releasingTaskStarts = new Set<string>();
  readonly pendingStarts: PendingRuntimeSessionStart[] = [];
  readonly startReservations = new Set<string>();
  private readonly contactRetries = new WeakMap<RuntimeUserMessage[], { key: string; runId: string }>();
  readonly stashedMessages = new Map<string, RuntimeUserMessage[]>();
  /** Pending IDs of restored credential holds already reported as expired in this process. */
  private readonly expiredRestartHolds = new Set<string>();
  // Only a retry after a launch error is bound to the original leader.
  private readonly capacityBlockedRestarts = new Map<string, RuntimeUserMessage | undefined>();
  private readonly retriedRestartInputs = new WeakSet<RuntimeUserMessage>();
  /** Notices of admitted restarts that cut a turn, per session, until the cut surface gets a turn. */
  readonly restartNotices: RuntimeRestartNotices = new Map();
  readonly inFlightStartPrompts = new Map<string, RuntimeLaunchPrompt>();
  readonly pendingStartSessions = new Set<string>();
  readonly startingSessions = new Set<string>();
  readonly deferredBootstraps = new Map<string, RuntimeLaunchPrompt>();
  private readonly restoredNoteSessions = new Set<string>();
  readonly heldSkipTurnMessages = new HeldTurnNotes();
  /** Stateless observer deliveries waiting for the observer's live turn to end, per session. */
  readonly statelessObservationWaits = new Map<string, { prompts: RuntimeLaunchPrompt[]; since: number }>();
  private readonly runtimeRecoveryRestartAttempts = new Map<string, Readonly<Partial<Record<string, number>>>>();
  private readonly barrierStuckTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly barrierStuckAlerted = new Set<string>();
  /** Turn credential whose held messages were already told about the open approval. */
  private readonly pendingApprovalHoldNoticed = new Map<string, string>();
  private readonly unsettledExpiries = new Set<ExpiryBatch>();
  private readonly pendingAbandonments = new Map<string, string>();
  private readonly failedSuccessorTransfers = new Set<FailedSuccessorTransfer>();
  private reclaimTimer: ReturnType<typeof setInterval> | null = null;
  private reclaiming = false;
  /** Sessions whose start found the credential pool empty, held until a credential is usable. */
  readonly credentialWaiter: RuntimeCredentialWaiter;

  constructor(private readonly options: RuntimeSessionDispatcherOptions) {
    this.credentialWaiter = new RuntimeCredentialWaiter({
      ownerKey: queueOwnerKey,
      transferToBusySession: (name, notifiedChats) => {
        const live = this.streamingSessions.get(name);
        if (live && !live.done && !live.starting && !isWorkPaused(live.sessionKey))
          this.transferToLive(name, live, notifiedChats);
      },
      reconcileTargets: (name) => this.reconcileCredentialHolds(name),
      // Only the current owner's held messages count; another owner's stay for that owner.
      hasHeldMessages: (sessionName) => {
        const owner = currentQueueOwner(sessionName);
        return this.stashedMessages.get(sessionName)?.some((message) => matchesRestoredOwner(message, owner)) ?? false;
      },
      isSessionBusy: (sessionName) => {
        const live = this.streamingSessions.get(sessionName);
        return (
          Boolean(live && !live.done) ||
          this.startingSessions.has(sessionName) ||
          this.pendingStartSessions.has(sessionName)
        );
      },
      isCredentialAvailable:
        options.isRuntimeCredentialAvailable ??
        (async (selection) => {
          // A changed native login shares one bounded account check. Reuse
          // binding policy before allowing a held queue to leave the waiter.
          const request =
            selection.runtimeProvider === "codex" ? normalizeRuntimeCredentialSelectionRequest(selection) : selection;
          await refreshForRuntimeStart(request);
          if (selection.recoveringQuota || selection.runtimeProvider === "codex")
            return previewRuntimeCredentialResolution(request).selected !== null;
          return selectRuntimeCredential(selection).credential !== null;
        }),
      // The failed start already gave its slot back, so the resume goes through
      // normal admission (no retained slot): a full pool refuses it and the
      // hold keeps waiting instead of starting above maxConcurrentSessions.
      resume: async (sessionName) => {
        if (isWorkPaused(sessionKeyForWork(sessionName))) return "capacity_full";
        try {
          this.dropCancelledCredentialBootstrap(sessionName);
          await this.restartStashedSession(sessionName, "runtime_credential_available");
          return "started";
        } catch (error) {
          if (error instanceof RecoveryTargetChanged) {
            // Preparation may have outlived the last valid wake. Do not
            // rearm an empty wait. A rename still has work to reconcile.
            this.expireBeforeTransfer(sessionName);
            return this.stashedMessages.has(sessionName) ? "target_changed" : "started";
          }
          if (error instanceof ReviewResumeDeferred) return "review_deferred";
          if (error instanceof RuntimeStartCapacityError) return "capacity_full";
          throw error;
        }
      },
      // Nothing expired: no promise, so the waiter's last prune loop ends (#1503). Otherwise tell the people, then
      // give back the report of every restart the expired holds were restored for (B26).
      expireHeldMessages: (sessionName, input, notifiedChats) => {
        const expired = this.pruneHeldMessages(sessionName, input);
        if (!expired.length) return;
        return this.notifyCredentialExpiry(sessionName, expired, notifiedChats).then(() =>
          this.releaseRestartsLeftEmpty(sessionName, expired),
        );
      },
      ...(options.runtimeCredentialRecheckMs !== undefined ? { recheckMs: options.runtimeCredentialRecheckMs } : {}),
      ...(options.now ? { now: options.now } : {}),
    });
  }

  /** Only an authenticated review binding may collapse multiple deliveries into one request. */
  private reviewAttempt(sessionName: string, prompt: RuntimeLaunchPrompt) {
    const ports = this.options.reviewResume;
    const start = ports?.threadStart(prompt);
    if (!ports || !start || getSessionByName(sessionName)?.sessionKey !== start.childSessionKey) return;
    const record = boundReview(start, ports);
    if (!record) return;
    const ended = getReviewEndEvent(start.childSessionKey, start.requestId, record.createdAt);
    const closed = record.status === "closed" || record.status === "failed";
    return { start, createdAt: record.createdAt, terminal: !!ended || closed, recordClosure: closed && !ended };
  }

  /** Filter individual bootstrap messages only. Sibling prompts can arrive during the remote read. */
  private async reconcileHeldReviews(sessionName: string, snapshot: ReadonlySet<RuntimeUserMessage>): Promise<boolean> {
    const ports = this.options.reviewResume;
    if (!ports) return true;
    for (const message of snapshot) {
      const start = message.launchPrompt && ports.threadStart(message.launchPrompt);
      if (!start || !this.stashedMessages.get(sessionName)?.includes(message)) continue;
      const ownsSession = () => getSessionByName(sessionName)?.sessionKey === start.childSessionKey;
      if (!ownsSession()) return false;
      const decision = await reviewResumeDecision(start, ports);
      if (decision === "retry" || !ownsSession()) return false;
      if (decision !== "obsolete") continue;
      const current = this.stashedMessages.get(sessionName);
      if (!current?.includes(message)) continue;
      // Only cancel the checked attempt. Concurrent arrivals are checked against
      // the terminal event below before any further launch.
      const remaining = current.filter((item) => {
        if (!snapshot.has(item) || !item.launchPrompt) return true;
        return !sameReviewAttempt(start, ports.threadStart(item.launchPrompt));
      });
      if (remaining.length) this.stashedMessages.set(sessionName, remaining);
      else this.stashedMessages.delete(sessionName);
      this.recordReviewEnd(sessionName, start, "obsolete");
    }
    return true;
  }

  private recordReviewEnd(sessionName: string, start: HeldThreadStart, status: "expired" | "obsolete"): void {
    // This request ended, even if a sibling in this session starts a new runtime afterwards.
    recordRuntimeTraceEvent({
      sessionKey: start.childSessionKey,
      sessionName,
      eventType: "review.start.ended",
      eventGroup: "runtime",
      status,
      payloadJson: { requestId: start.requestId },
    });
  }

  // Host decoration and queueing shallow-copy the launch envelope. Match the
  // origin object by identity, never another request from the same authority.
  heldBootstrapInput(name: string, prompt: RuntimeLaunchPrompt): string | undefined {
    const messages = this.credentialWaiter.has(name)
      ? this.stashedMessages.get(name)
      : this.streamingSessions.get(name)?.pendingMessages;
    return messages?.find(
      ({ launchPrompt }) => launchPrompt?.[bootstrapBinding]?.original._turnOrigin === prompt._turnOrigin,
    )?.pendingId;
  }

  private retainReassignedStash(name: string): boolean {
    const queue = this.stashedMessages.get(name);
    if (!queue?.length) return false;
    // Publish the filtered queue only after all local writes succeed.
    // A returned report is still reserved after the subscription ACK. Give it
    // back before generic owner retention can remove the only in-memory copy.
    const filter = () =>
      queue.filter((atom) => {
        if (atom.launchPrompt?._backgroundTask?.originSessionKey && this.invalidHeldWake(name, atom)) return false;
        return !retainChangedOwner(atom);
      });
    const kept = queue.length > 1 ? getDb().transaction(filter).immediate() : filter();
    if (kept.length === queue.length) return false;
    if (kept.length) this.stashedMessages.set(name, kept);
    else {
      this.stashedMessages.delete(name);
      this.credentialWaiter.cancel(name);
      this.capacityBlockedRestarts.delete(name);
    }
    return true;
  }

  // A new name can have a wait under its former name. Timers still check just
  // their own queue. Do the cross-name lookup before the first new arrival.
  private reconcileBeforeArrival(name: string): void {
    this.retainReassignedStash(name);
    if (!this.credentialWaiter.size) return;
    this.reconcileCredentialHolds(this.credentialWaiter.has(name) ? name : undefined);
  }

  private beforeInitialPull(name: string, pending?: RuntimeUserMessage[]) {
    // The timer may already have transferred a held input to the initial queue.
    // Check that copy as well, before the generator takes any turn.
    if (pending) {
      for (let i = pending.length - 1; i >= 0; i--) {
        if (this.invalidHeldWake(name, pending[i]!)) pending.splice(i, 1);
      }
    }
    return this.expireBeforeTransfer(name);
  }

  // A new arrival can beat the next timer, and provider preparation can cross
  // the deadline. Only inputs actually held for credentials carry this clock.
  private expireBeforeTransfer(name: string, notifiedChats?: Set<string>): undefined | (() => void) {
    this.retainReassignedStash(name);
    const messages = this.stashedMessages.get(name);
    if (!messages?.length) return;
    const ready = this.readyForTransfer(name, messages, notifiedChats);
    // The subscription ACK only transferred custody to the stash. Apply B29
    // before either queue takes it, not after the first pull marks it delivered.
    const kept = this.checkStashedReports(name, ready);
    if (!kept.length) {
      this.stashedMessages.delete(name);
      this.credentialWaiter.cancel(name);
      return;
    }
    if (kept !== messages) this.stashedMessages.set(name, kept);
    // Only the generator knows whether it deferred a different generation.
    return () => this.credentialWaiter.cancel(name);
  }

  private checkStashedReports(name: string, messages: RuntimeUserMessage[]): RuntimeUserMessage[] {
    if (!messages.some((m) => m.launchPrompt?._backgroundTask?.originSessionKey)) return messages;
    return messages.filter(({ launchPrompt, pendingId }) => {
      const wake = launchPrompt?._backgroundTask;
      if (!wake?.originSessionKey || getUnexpiredSession(wake.originSessionKey)) return true;
      this.giveBackRestartReport(name, wake);
      recordRuntimeTraceEvent({
        sessionKey: wake.originSessionKey,
        eventGroup: "dispatch",
        eventType: "dispatch.bound_input_dropped",
        status: "cancelled",
        payloadJson: { pendingId, reason: "restart_report_origin_expired" },
      });
      return false;
    });
  }

  // The restart envelope may describe a sibling. Resolve each held notice
  // independently, even when the parent session itself has not changed.
  private invalidHeldWake(name: string, message: RuntimeUserMessage): boolean {
    const prompt = message.launchPrompt;
    const resolve = prompt?.[resolveNativeWake];
    // A sibling can join during cold start, after the waiter assigned its deadlines.
    // The binding still applies even when this input has no expiry clock.
    if (!resolve && !message.restartNativeWake && !prompt?._backgroundTask && prompt?._nativeWakeId === undefined)
      return false;
    if (resolve?.()) return false;
    // A replacement can keep the key and agent but invalidate the generation.
    // A consumed receipt cannot be redelivered to return this claim for us.
    if (prompt?._backgroundTask?.originSessionKey) this.giveBackRestartReport(name, prompt._backgroundTask);
    recordRuntimeTraceEvent({
      sessionKey: prompt?.[recoveryTarget]?.sessionKey ?? sessionKeyForWork(name),
      sessionName: name,
      eventGroup: "dispatch",
      eventType: "dispatch.bound_input_dropped",
      status: "cancelled",
      payloadJson: { pendingId: message.pendingId, reason: "native_wake_invalidated" },
    });
    return true;
  }

  /**
   * The restarts still owed by the inputs this process holds in memory for a session: its stash, its live queue and
   * its starts deferred behind a task. A boot that drops an expired hold keeps an earlier restart's report while one
   * of them still owes it, as it does for the snapshot queue and the pause (CDX-B26.3 of 0f649a8, order A).
   */
  restartEpochsOwedInMemory(sessionKey: string): string[] {
    const name = getSession(sessionKey)?.name ?? sessionKey;
    const live = this.streamingSessions.get(name);
    const queued = [...(this.stashedMessages.get(name) ?? []), ...(live && !live.done ? live.pendingMessages : [])];
    return [
      ...queued.filter((m) => (m.restoredFor?.sessionKey ?? sessionKey) === sessionKey).flatMap(restartEpochsOwedBy),
      ...this.deferredRestartEpochsOwed(sessionKey),
    ];
  }

  /**
   * The restarts owed by the starts this process deferred behind a task for a session. A restart resume keeps its
   * restored inputs; a released input from the pause is kept only as its prompt, whose record lists the restarts it owes
   * and whose release bound it to one session and generation (CDX-B26.3 of 91e182e). The boot and the dispatcher's
   * give-back read the same list. The inputs being judged never owe their own restarts: a deferred start being settled
   * by the queue has left it before its give-back, a judged restored input is skipped by its delivery ID, and a wait
   * judged by its own start's first pull is skipped by its wait's ID.
   */
  private deferredRestartEpochsOwed(sessionKey: string, judged: readonly RuntimeUserMessage[] = []): string[] {
    const name = getSession(sessionKey)?.name ?? sessionKey;
    const generation = getSession(sessionKey)?.createdAt;
    const judgedIds = new Set(judged.flatMap(restartInputIds));
    return (this.deferredAfterTaskStarts.get(name) ?? []).flatMap((start) => {
      if (start.restartMessages)
        return start.restartMessages
          .filter((m) => !restartInputIds(m).some((id) => judgedIds.has(id)))
          .filter((m) => (m.restoredFor?.sessionKey ?? sessionKey) === sessionKey)
          .flatMap(restartEpochsOwedBy);
      const target = start.prompt[recoveryTarget];
      if (target?.sessionKey !== sessionKey || target.createdAt !== generation) return [];
      // The wait being given back may still be this start's own prompt: the start's first pull judges it inside the
      // start, before the queue lets the start go (B1 / CDX-B26.3 of 24b49b2). It is skipped by its wait's own ID.
      const held = start.prompt._workOriginal;
      if (held?.pendingId && judgedIds.has(held.pendingId)) return [];
      return held?.restartEpochs ?? [];
    });
  }

  /** The confirmation instant a held input's grace counts from; none for an authenticated review (B28). */
  private graceBase(sessionName: string, message: RuntimeUserMessage): number | undefined {
    if (message.credentialAdmittedAt === undefined) return undefined;
    if (message.launchPrompt && this.reviewAttempt(sessionName, message.launchPrompt)) return undefined;
    return message.credentialAdmittedAt;
  }

  private readyForTransfer(
    name: string,
    messages: RuntimeUserMessage[],
    notifiedChats?: Set<string>,
  ): RuntimeUserMessage[] {
    const now = this.options.now?.() ?? Date.now();
    // The name may have changed owners after reconciliation while the
    // provider prepared its first pull. A pause belongs to the input owner.
    const pauses = new Map<string, boolean>();
    const invalid = new Set(messages.filter((m) => this.invalidHeldWake(name, m)));
    const expired = messages.filter((m) => {
      if (invalid.has(m)) return false;
      // One deadline everywhere (B26.1): the one captured by the wait, else four hours from a held input's queue time.
      const deadline =
        m.credentialDeadline ??
        (m.credentialHeld && m.queuedAt !== undefined ? m.queuedAt + RETAINED_REQUEST_TTL_MS : undefined);
      if (deadline === undefined || deadline > now) return false;
      // A restart admission confirmed before the deadline keeps its start's grace, at most five minutes from the
      // confirmation, here as at the admission (B26.1). An authenticated review keeps its own deadline (B28).
      const admitted = this.graceBase(name, m);
      if (
        admitted !== undefined &&
        admitted < deadline &&
        admitted <= now &&
        now - admitted <= CREDENTIAL_ADMISSION_GRACE_MS
      )
        return false;
      const owner = m.launchPrompt?.[recoveryTarget] ?? m.restartTarget;
      const key = owner?.sessionKey ?? sessionKeyForWork(name);
      if (!pauses.has(key)) pauses.set(key, isWorkPaused(key));
      return !pauses.get(key);
    });
    if (!expired.length) return invalid.size ? messages.filter((m) => !invalid.has(m)) : messages;
    // A released wait dropped at the first pull is settled as its release would settle it: the notice carries the
    // wait's own ID (N3 of c4f0ee1) and the restarts it owes go back for the session it was accepted for (B1 of
    // c4f0ee1, as settleReleasedWait).
    for (const m of expired) {
      const held = m.launchPrompt?._workOriginal;
      if (!held) continue;
      if (held.pendingId) m.pendingId = held.pendingId;
      // The session it was accepted for is the one the release bound it to, never the name's current owner, also when
      // the record names no agent (N1 of cddd9ab, as settleReleasedWait).
      const accepted = m.launchPrompt?.[recoveryTarget]?.sessionKey;
      if (!accepted) continue;
      if (!m.restoredFor) m.restoredFor = { sessionKey: accepted, agentId: held.agentId ?? "" };
    }
    const removed = new Set([...invalid, ...expired]);
    const kept = messages.filter((m) => !removed.has(m));
    const live = this.streamingSessions.get(name);
    // The live restore paths prune the restart messages they rebuilt, not the stash: a stashed sibling that still owes
    // the same restart keeps its report too (COR-N6 of 80a90e0).
    const given = new Set(messages);
    const stashed = (this.stashedMessages.get(name) ?? []).filter((m) => !given.has(m));
    this.settleExpiry({
      name,
      expired,
      notifiedChats: notifiedChats ?? new Set(),
      // An expired input is never its own survivor, also when the list judged is the live queue itself.
      survivors: [
        ...kept,
        ...stashed,
        ...(live && !live.done ? live.pendingMessages : []).filter((m) => !removed.has(m)),
      ],
    });
    return kept;
  }

  /**
   * The pause holds a credential wait without expiring it; its release judges it by the same rule as any other start
   * (credential-fallback): past its deadline, unless its start was confirmed before the deadline and is within the
   * grace, it is settled with one notice and never runs. `true` when settled.
   */
  private expireReleasedCredentialWait(sessionName: string, prompt: RuntimeLaunchPrompt): boolean {
    return this.settleReleasedWait(sessionName, prompt, prompt[recoveryTarget]?.sessionKey);
  }

  /** The released wait as the atom the expiry settles, when its deadline has passed outside the grace; read only. */
  private dueReleasedWait(sessionName: string, prompt: RuntimeLaunchPrompt): RuntimeUserMessage | undefined {
    const held = prompt._workOriginal;
    const deadline = held?.credentialDeadline;
    if (deadline === undefined) return undefined;
    const now = this.options.now?.() ?? Date.now();
    if (now < deadline) return undefined;
    const atom = createQueuedRuntimeUserMessage(prompt);
    // The same grace as the admission: a start confirmed before the deadline, at most five minutes ago, and never for
    // an authenticated review (B28; COR-N2 of b3b94e5).
    if (held!.credentialAdmittedAt !== undefined) atom.credentialAdmittedAt = held!.credentialAdmittedAt;
    const admitted = this.graceBase(sessionName, atom);
    if (
      admitted !== undefined &&
      admitted < deadline &&
      admitted <= now &&
      now - admitted <= CREDENTIAL_ADMISSION_GRACE_MS
    )
      return undefined;
    return atom;
  }

  /** Whether an agent exists in the configuration; a released input never runs as the default in its place (B24). */
  releasedAgentAvailable(agentId: string): boolean {
    return Boolean(configStore.getConfig().agents[agentId]);
  }

  /** Whether a released credential wait is past its deadline outside the grace (N5 of b3b94e5); read only. */
  releasedWaitDue(sessionName: string, prompt: RuntimeLaunchPrompt): boolean {
    return this.dueReleasedWait(sessionName, prompt) !== undefined;
  }

  /**
   * Settles a due released wait: consumed with one notice to its origin and its owed restarts given back for the
   * session it was accepted for, never run, whatever agent the session now runs (B25; N5 of b3b94e5). `true` when
   * settled.
   */
  settleReleasedWait(sessionName: string, prompt: RuntimeLaunchPrompt, acceptedKey?: string): boolean {
    const atom = this.dueReleasedWait(sessionName, prompt);
    if (!atom) return false;
    const held = prompt._workOriginal!;
    if (held.pendingId) atom.pendingId = held.pendingId;
    // The restarts it owes are given back for the session it was accepted for, never for a new owner of the name, even
    // when the record names no agent (COR-N3 of b3b94e5).
    const sessionKey = acceptedKey ?? sessionKeyForWork(sessionName);
    if (held.agentId) atom.restoredFor = { sessionKey, agentId: held.agentId };
    // Another paused input of the session that owes the same restart keeps its report: the decision itself reads the
    // pause (releaseRestartsLeftEmpty).
    const live = this.streamingSessions.get(sessionName);
    const survivors = [
      ...(this.stashedMessages.get(sessionName) ?? []),
      ...(live && !live.done ? live.pendingMessages : []),
    ];
    this.settleExpiry({ name: sessionName, expired: [atom], notifiedChats: new Set(), sessionKey, survivors });
    return true;
  }

  // An unavailable ledger must neither run expired work nor block its valid siblings.
  private settleExpiry(batch: ExpiryBatch): void {
    const { name, expired, notifiedChats } = batch;
    let settled = expired;
    const claim = (m: RuntimeUserMessage) =>
      !m.restartReceipt || m.restartReceipt.committed || dbTryClaimRestartHeldInput(m.restartReceipt);
    if (this.unsettledExpiries.has(batch) && expired.length > 1) {
      // The initial transaction rolled back. Retry each atomic UPDATE independently
      // so a persistent error on one receipt cannot suppress another sender's notice.
      const pending: RuntimeUserMessage[] = [];
      settled = expired.filter((message) => {
        try {
          return claim(message);
        } catch (error) {
          pending.push(message);
          if (pending.length === 1)
            log.warn("Expired restart input awaiting storage", {
              error,
              unsettledExpiries: this.unsettledExpiries.size,
            });
          return false;
        }
      });
      batch.expired = pending;
      if (!pending.length) this.unsettledExpiries.delete(batch);
    } else if (expired.some((m) => m.restartReceipt && !m.restartReceipt.committed)) {
      try {
        settled = getDb()
          .transaction(() => expired.filter(claim))
          .immediate();
        this.unsettledExpiries.delete(batch);
      } catch (error) {
        this.unsettledExpiries.add(batch);
        log.warn("Expired restart input awaiting storage", { error, unsettledExpiries: this.unsettledExpiries.size });
        return;
      }
    }
    if (!settled.length) return;
    void this.notifyCredentialExpiry(name, settled, notifiedChats).catch((error) =>
      log.warn("Could not report expired held input", { name, error }),
    );
    // A transfer prune that leaves a restart with nothing to run gives its task report back, as every other prune
    // does; an epoch still owed by a kept input, or whose turn the provider took, gives nothing (B26.1, Codex 8f29bbd).
    const live = this.streamingSessions.get(name);
    this.releaseRestartsLeftEmpty(name, settled, {
      sessionKey: batch.sessionKey,
      survivors: batch.survivors ?? [
        ...(this.stashedMessages.get(name) ?? []).filter((m) => !settled.includes(m)),
        ...(live && !live.done ? live.pendingMessages : []),
      ],
    });
  }

  private transferToLive(name: string, live: RuntimeHostStreamingSession, notifiedChats?: Set<string>): number {
    this.expireBeforeTransfer(name, notifiedChats);
    const queue = this.stashedMessages.get(name);
    if (!queue?.length) return 0;
    const current = queue.some((m) => m.launchPrompt?.[recoveryTarget]) ? getSession(live.sessionKey) : undefined;
    const owned = queue.filter((m) => {
      // An input restored for another owner of the name (restoredFor) stays for that owner.
      if (!matchesRestoredOwner(m, live)) return false;
      const target = m.launchPrompt?.[recoveryTarget];
      return (
        !target ||
        (target.sessionKey === live.sessionKey &&
          target.createdAt === current?.createdAt &&
          (current.name ?? current.sessionKey) === name &&
          // A released paused input is never taken by a runtime of another agent (B24).
          (!target.agentId || target.agentId === queueAgentOf(live)))
      );
    });
    if (!owned.length) return 0;
    appendToRuntimeQueue(live, owned, "waiter");
    // The origin's own runtime took a returned restart report: its claim counts as delivered (security N2).
    markRestartReportWakesAdmitted(name, live, owned);
    const taken = new Set(owned);
    const remaining = queue.filter((m) => !taken.has(m));
    if (remaining.length) this.stashedMessages.set(name, remaining);
    else this.stashedMessages.delete(name);
    this.wakeStreamingSessionIfDeliverable(name);
    return owned.length;
  }

  // Resolve every atom before touching the maps. A swap of two names must
  // not merge the queues or cancel the timer we just moved to the other name.
  private reconcileCredentialHolds(name?: string): void {
    // Each wait has its own timer. Reading every other queue on each tick
    // would make an outage quadratic. Moves and arrivals under new names require a wider check.
    if (name !== undefined) {
      const queue = this.stashedMessages.get(name);
      if (!queue?.some((m) => m.launchPrompt?.[recoveryTarget])) return;
      const current = getSessionByName(name) ?? getSession(name);
      if (
        current &&
        (current.name ?? current.sessionKey) === name &&
        queue.every((m) => {
          const target = m.launchPrompt?.[recoveryTarget];
          return !target || (target.sessionKey === current.sessionKey && target.createdAt === current.createdAt);
        })
      )
        return;
    }
    const moves: {
      to?: string;
      message: RuntimeUserMessage;
      selection: RuntimeCredentialWaitSelection;
      since: number;
    }[] = [];
    const remaining = new Map<string, RuntimeUserMessage[]>();
    for (const { sessionName, selection, since } of this.credentialWaiter.snapshot()) {
      const held = this.stashedMessages.get(sessionName);
      if (!held?.length) continue;
      const keep = held.filter((message) => {
        const prompt = message.launchPrompt;
        const target = prompt?.[recoveryTarget];
        if (!prompt || !target) return true;
        const to = this.resolveStashedName(sessionName, message);
        if (to === sessionName) return true;
        moves.push({ to, message, selection, since });
        return false;
      });
      if (keep.length !== held.length) remaining.set(sessionName, keep);
    }
    for (const [name, keep] of remaining) {
      if (keep.length) this.stashedMessages.set(name, keep);
      else {
        this.stashedMessages.delete(name);
        this.credentialWaiter.cancel(name);
      }
    }
    const merged = new Map<string, number>();
    for (const { to, message, selection, since } of moves) {
      if (!to) continue;
      // Transfer the original object, including callbacks and host-only target.
      const destination = this.stashedMessages.get(to) ?? [];
      destination.push(message);
      this.stashedMessages.set(to, destination);
      this.credentialWaiter.arm(to, selection, since);
      merged.set(to, Math.min(merged.get(to) ?? since, since));
    }
    for (const [name, since] of merged) {
      this.stashedMessages.get(name)?.sort((a, b) => (a.queuedAt ?? since) - (b.queuedAt ?? since));
    }
  }

  // A held bootstrap also belongs to its original lifecycle. Neither a new
  // message nor the credential timer may wake it after cancellation.
  private dropCancelledCredentialBootstrap(name: string): void {
    const held = this.stashedMessages.get(name);
    if (!held?.some((m) => m.launchPrompt && isBootstrap(m.launchPrompt)) || !this.options.bootstrapState) return;
    const key = getSessionByName(name)?.sessionKey ?? name;
    const keep = held.filter(({ pendingId, launchPrompt }) => {
      if (!launchPrompt || !isBootstrap(launchPrompt)) return true;
      const binding = launchPrompt[bootstrapBinding];
      const state = this.options.bootstrapState!(key, binding?.original ?? launchPrompt);
      if (state === "unrelated") return true;
      if (state !== "active") return false;
      // A live start can wait for credentials before the inbox has ever been used.
      if (!binding?.receipt) return true;
      const root = retainedBootstrap(key);
      return root?.item.id === binding.receipt && root.heldId === pendingId && !root.ended && !root.admitted;
    });
    if (keep.length === held.length) return;
    if (keep.length) this.stashedMessages.set(name, keep);
    else {
      this.stashedMessages.delete(name);
      this.credentialWaiter.cancel(name);
    }
  }

  private pendingStartTimeoutMs(): number {
    return this.options.pendingStartTimeoutMs ?? resolveRuntimePendingStartTimeoutMs();
  }

  private idleSessionTtlMs(): number {
    return this.options.idleSessionTtlMs ?? resolveRuntimeIdleSessionTtlMs();
  }

  private backgroundTaskTtlMs(): number {
    return this.options.backgroundTaskTtlMs ?? resolveRuntimeBackgroundTaskTtlMs();
  }

  private turnInactivityMs(): number {
    return this.options.turnInactivityMs ?? resolveRuntimeTurnInactivityMs();
  }

  private reclaimIntervalMs(): number {
    return this.options.reclaimIntervalMs ?? RUNTIME_SESSION_RECLAIM_INTERVAL_MS;
  }

  startPoolReclaimer(): void {
    if (this.reclaimTimer) return;
    this.reclaiming = true;
    this.reclaimNonServingRuntimeSessions();
    this.reclaimTimer = setInterval(() => {
      if (!this.reclaiming) return;
      this.reclaimNonServingRuntimeSessions();
      this.drainBlockedRestarts();
      // The task's terminal event need not repeat when capacity comes back.
      for (const [name, starts] of this.deferredAfterTaskStarts) {
        if (!starts.some((start) => start.restartMessages?.length)) continue;
        void this.startDeferredAfterTaskSessionIfDeliverable(name).catch((error) => {
          log.warn("Could not release deferred restart inputs", { sessionName: name, error });
        });
      }
    }, this.reclaimIntervalMs());
    this.reclaimTimer.unref?.();
  }

  /**
   * The earliest queued copy owns the deadline. Keep other prompts in their original order.
   * No await here: admission must not yield between the final clock check and launch.
   */
  private pruneHeldMessages(
    sessionName: string,
    input?: { cutoff: number; holdSince: number },
    credentialResume = false,
  ): RuntimeUserMessage[] {
    // An owner pause keeps held work alive: nothing expires until the pause lifts.
    const paused = isWorkPaused(sessionKeyForWork(sessionName));
    const held = this.stashedMessages.get(sessionName);
    if (!held?.length) return [];
    const removed = new Set<RuntimeUserMessage>();
    const attempts = new Map<string, { message: RuntimeUserMessage; start: HeldThreadStart; queuedAt: number }>();
    for (const message of held) {
      const attempt = message.launchPrompt && this.reviewAttempt(sessionName, message.launchPrompt);
      if (!attempt) continue;
      const { start, createdAt, terminal } = attempt;
      if (terminal) {
        if (attempt.recordClosure) this.recordReviewEnd(sessionName, start, "obsolete");
        removed.add(message);
        continue;
      }
      message.queuedAt ??= input?.holdSince ?? createdAt;
      // All three fields matched the same persisted record above.
      const previous = attempts.get(start.requestId);
      if (previous && previous.queuedAt <= message.queuedAt) {
        removed.add(message);
        continue;
      }
      if (previous) removed.add(previous.message);
      attempts.set(start.requestId, { message, start, queuedAt: message.queuedAt });
    }
    const cutoff = input?.cutoff ?? (this.options.now?.() ?? Date.now()) - RETAINED_REQUEST_TTL_MS;
    // A review has its own deadline. Thread identity alone never imposes
    // the credential waiter's clock on an ordinary accepted continuation.
    const credentialHold = input || credentialResume || this.credentialWaiter.has(sessionName);
    const reviews = new Set(Array.from(attempts.values(), ({ message }) => message));
    const expired: RuntimeUserMessage[] = [];
    // Expire only the current owner's held messages; another owner's stay for that owner.
    const owner = currentQueueOwner(sessionName);
    const judgedNow = cutoff + RETAINED_REQUEST_TTL_MS;
    // An authenticated review keeps its own deadline: no restart grace applies to it (B28): see `reviews` above.
    for (const message of held) {
      if (!credentialHold && !reviews.has(message)) continue;
      if (this.invalidHeldWake(sessionName, message)) {
        removed.add(message);
        continue;
      }
      if (paused || removed.has(message) || !matchesRestoredOwner(message, owner)) continue;
      // A credential hold expires by the clock at its original deadline, never later.
      // A held atom without its queued time (legacy) still expires by the wait's start (N4).
      if (
        message.credentialHeld && message.queuedAt !== undefined
          ? !credentialHoldExpired(
              reviews.has(message) ? { ...message, credentialAdmittedAt: undefined } : message,
              judgedNow,
            )
          : (message.queuedAt ?? input?.holdSince ?? Infinity) > cutoff
      )
        continue;
      removed.add(message);
      expired.push(message);
    }
    if (!removed.size) return [];
    const kept = held.filter((message) => !removed.has(message));
    if (kept.length) this.stashedMessages.set(sessionName, kept);
    else this.stashedMessages.delete(sessionName);
    for (const { message, start } of attempts.values()) {
      if (removed.has(message)) this.recordReviewEnd(sessionName, start, "expired");
    }
    return expired;
  }

  /**
   * A credential hold can outlive its wait: the name moves to another owner, the
   * wait is cancelled, and the name later returns to the same owner. Any later
   * admission enforces the original deadline of the current owner's held atoms
   * before they reach a turn, by the clock and never later than four hours after
   * the request queued. Other stashed input keeps its own rules.
   */
  private expireCredentialHoldsAtAdmission(sessionName: string): RuntimeUserMessage[] {
    if (isWorkPaused(sessionKeyForWork(sessionName))) return [];
    const held = this.stashedMessages.get(sessionName);
    if (!held?.length) return [];
    const owner = currentQueueOwner(sessionName);
    const now = this.options.now?.() ?? Date.now();
    // A confirmed restart admission keeps its own start's grace (B26), but an
    // authenticated review keeps its own deadline: no grace applies to it (B28).
    const judged = (message: RuntimeUserMessage) => ({
      ...message,
      credentialAdmittedAt: this.graceBase(sessionName, message),
    });
    const expired = held.filter(
      (message) => credentialHoldExpired(judged(message), now) && matchesRestoredOwner(message, owner),
    );
    if (!expired.length) return [];
    const kept = held.filter((message) => !expired.includes(message));
    if (kept.length) this.stashedMessages.set(sessionName, kept);
    else this.stashedMessages.delete(sessionName);
    return expired;
  }

  /** Restored atoms whose credential wait ran past its deadline; `fresh` ones were not reported yet in this process. */
  private takeExpiredRestartHolds(
    sessionName: string,
    saved: RuntimeUserMessage[],
  ): { expired: RuntimeUserMessage[]; fresh: RuntimeUserMessage[] } {
    if (!saved.length || isWorkPaused(sessionKeyForWork(sessionName))) return { expired: [], fresh: [] };
    const now = this.options.now?.() ?? Date.now();
    // A judgment stored by an earlier restart never applies to this one.
    const expired = saved.filter((message) =>
      credentialHoldExpired({ ...message, credentialAdmittedAt: undefined }, now),
    );
    // A redelivered restart envelope reads the same rows again: report each atom once.
    const fresh = expired.filter((message) => !message.pendingId || !this.expiredRestartHolds.has(message.pendingId));
    for (const message of fresh) if (message.pendingId) this.expiredRestartHolds.add(message.pendingId);
    return { expired, fresh };
  }

  /**
   * Every input a restart turn carried expired before it could start. The receipt
   * already took the session's lost-task report, so give it back to the native
   * wake, once per restart epoch and session key (B26).
   */
  private releaseDroppedRestart(
    sessionName: string,
    restart: { restartEpoch: string; sessionKey?: string; agentId?: string } | undefined,
    judged: readonly RuntimeUserMessage[] = [],
  ) {
    const sessionKey = restart?.sessionKey ?? getSessionByName(sessionName)?.sessionKey;
    if (!restart || !sessionKey) return;
    // The provider took an input of this restart: its turn ran and delivered the report (B26.3).
    if (restartEpochTakenByProvider(sessionKey, restart.restartEpoch)) return;
    // Another input of the session's current generation still waiting in the pause owes this restart: its report stays
    // until that input runs or expires. Every give-back of the dispatcher passes here: a dropped wait's restarts after
    // its release, first pull, transfer or credential timer, and the epoch of an emptied resume envelope (N2 of cddd9ab;
    // CDX-B26.3 of 6f17a10; N1 of 18eddae, Sonnet). The boot applies the same rule (daemon-restart-resume).
    if (pausedRestartEpochsOwed(sessionKey).includes(restart.restartEpoch)) return;
    // So does an input deferred behind a task of the session, as at the boot (CDX-B26.3 of 91e182e).
    if (this.deferredRestartEpochsOwed(sessionKey, judged).includes(restart.restartEpoch)) return;
    // And so does a released input this process is still handing over from the pause, as at the boot (N1 of 76d6111).
    if (
      releasedRestartEpochsInFlight(sessionKey, new Set(judged.flatMap(restartInputIds))).includes(restart.restartEpoch)
    )
      return;
    // Checked here, right before the claim: an earlier await may have let the name
    // move to another owner. Only the current, unexpired owner of the same key and
    // agent gets the report back; otherwise nothing is claimed (security N1).
    const owner = getUnexpiredSession(sessionKey);
    if (!owner || owner.name !== sessionName || !owner.agentId) {
      log.warn("Not giving an expired restart's task report to a session that changed owner", { sessionName });
      return;
    }
    // An input restored for one agent, expired while the session runs another, leaves that agent's report unclaimed:
    // claiming it for the current agent would record an empty release and lose it. A removed agent is not woken
    // either: its wake would run as the default agent (N5, B24 of b3b94e5).
    if ((restart.agentId && owner.agentId !== restart.agentId) || !configStore.getConfig().agents[owner.agentId]) {
      log.warn("Not giving an expired restart's task report to another agent", { sessionName });
      return;
    }
    let tasks: ReturnType<typeof takeRestartTaskReport>;
    try {
      tasks = takeRestartTaskReport({
        sessionKey,
        sessionName,
        agentId: owner.agentId,
        restartEpoch: restart.restartEpoch,
        at: this.options.now?.() ?? Date.now(),
      });
    } catch (error) {
      log.error("Could not give an expired restart's task report back to the native wake", { sessionName, error });
      return;
    }
    if (!tasks.length) return;
    log.warn("Restart turn expired before starting; waking the session for its lost tasks", {
      sessionName,
      taskIds: tasks.map((task) => task.taskId),
    });
    const ownerAgent = owner.agentId;
    // One wake per origin execution, each with the origin its start recorded, and each delivered or given back on
    // its own release (B1 of 6cbe58f): never one wake, admitted on one origin, for tasks of two.
    return Promise.all(
      groupRestartTasksByOrigin(tasks).map((group) => {
        const base = boundTaskPublisher(owner, sessionName, this.options.publishBackgroundWake);
        const taskIds = group.map((task) => task.taskId);
        const runId = group[0]!.automationRunId;
        // A publication that may have reached the stream keeps the claim: its stable
        // ID must not run twice. Only refusals proven before any send give the report
        // back, so a redelivery or the next boot's native recovery wakes it (N2).
        let uncertain = false;
        return deliverBackgroundWake({
          sessionName,
          prompt: buildRestartLostBackgroundTasksPrompt({
            tasks: group,
            reason: "o pedido retomado venceu antes de rodar",
          }),
          meta: {
            kind: "native_task_lost",
            taskIds,
            originSessionKey: sessionKey,
            originAgentId: ownerAgent,
            originRestartEpoch: restart.restartEpoch,
            originTurnAuthority: group[0]!.turnAuthority,
            ...(runId !== undefined ? { originAutomationRunId: runId } : {}),
            ...(group[0]!.originUnresolved ? { originUnresolved: true as const } : {}),
          },
          // Every attempt rechecks that the name still belongs to the same key and agent (B29).
          publish: async (name, payload, options) => {
            try {
              const current = getUnexpiredSession(sessionKey);
              if (
                !current ||
                current.name !== name ||
                current.agentId !== ownerAgent ||
                current.createdAt !== owner.createdAt
              )
                throw new Error("Restart task report destination changed");
            } catch (cause) {
              throw backgroundWakePreparationError(cause);
            }
            await base(name, payload, options);
          },
          ...(this.options.backgroundWakeRetryDelaysMs
            ? { retryDelaysMs: this.options.backgroundWakeRetryDelaysMs }
            : {}),
          onAttemptFailed: ({ error, attempt, willRetry }) => {
            if ((error as { mayHaveRun?: unknown } | null)?.mayHaveRun !== false) uncertain = true;
            log.error("Could not wake the session for tasks of an expired restart", {
              sessionName,
              taskIds,
              attempt,
              willRetry,
              uncertain,
              error,
            });
          },
        }).then((delivery) => {
          if (delivery.delivered || uncertain) return;
          try {
            if (!returnRestartTaskReport({ sessionKey, restartEpoch: restart.restartEpoch, taskIds }))
              log.warn("No matching restart claim to give back", { sessionName, taskIds });
          } catch (error) {
            log.error("Could not give an undelivered restart task report back", { sessionName, taskIds, error });
          }
        });
      }),
    ).then(() => undefined);
  }

  /** A restart turn whose last restored hold just expired in a wait gives its report back (B26). */
  /**
   * A returned restart report names its session key and agent. If the name now
   * belongs to another owner, refuse it and give the report back to that key's
   * native recovery, never to the new owner (B29).
   */
  /** This only checks: the claim is marked delivered once the wake is actually in the origin's queue
   * (`markRestartReportWakesAdmitted`), so a failure before that leaves the report returnable (security N1, B29). */
  private refuseForeignRestartReport(
    sessionName: string,
    prompt: RuntimeLaunchPrompt,
    /** The runtime that would take the wake: it must be the origin's too, not only the registry entry (B29). */
    runtime?: { sessionKey: string; agentId?: string; sessionAgentId?: string },
  ): boolean {
    const wake = prompt._backgroundTask;
    if (!wake?.originSessionKey) return false;
    // Only a receipt bound to the open thread may address the parent.
    // The origin run is checked separately by acceptsRunInput.
    if (parentWakeReceipt(prompt)) {
      const guard = prompt[resolveNativeWake]!;
      const { owner, recipient } = guard.proof!.binding;
      return (
        owner.sessionKey !== wake.originSessionKey ||
        owner.agentId !== wake.originAgentId ||
        guard() !== sessionName ||
        Boolean(
          runtime &&
            (runtime.sessionKey !== recipient.sessionKey ||
              (runtime.sessionAgentId ?? runtime.agentId) !== recipient.agentId),
        )
      );
    }
    // The origin must still be the unexpired owner of this name: a rename, a reused name or an expiry since the
    // report was returned sends it back to the origin's native recovery (B29).
    // A session without a name is refused: its launch resolves by name and would take the default agent as its
    // owner (B2 of 6cbe58f). Nothing is launched and its agent is left as it is.
    const owner = getSessionByName(sessionName);
    const origin = getUnexpiredSession(wake.originSessionKey);
    if (
      owner &&
      origin &&
      (!prompt[resolveNativeWake] || prompt[resolveNativeWake]() === sessionName) &&
      origin.name === sessionName &&
      owner.sessionKey === wake.originSessionKey &&
      (!wake.originAgentId || owner.agentId === wake.originAgentId) &&
      (!runtime ||
        (runtime.sessionKey === wake.originSessionKey &&
          (!wake.originAgentId || (runtime.sessionAgentId ?? runtime.agentId) === wake.originAgentId)))
    )
      return false;
    log.warn("Refusing a restart task report for a session that changed owner", { sessionName });
    this.giveBackRestartReport(sessionName, wake);
    return true;
  }

  private giveBackRestartReport(sessionName: string, wake: NonNullable<RuntimeLaunchPrompt["_backgroundTask"]>): void {
    if (!wake.originSessionKey || !wake.originRestartEpoch) return;
    // A storage failure with no durable retry must abort the queue filter.
    if (
      !returnRestartTaskReport({
        sessionKey: wake.originSessionKey,
        restartEpoch: wake.originRestartEpoch,
        taskIds: wake.taskIds,
      })
    )
      log.warn("No matching restart claim to give back for a refused report", { sessionName });
  }

  /**
   * Expired holds left no input: give back the report of every restart they were restored for, the current one and
   * the earlier ones kept on each hold (B26.3). An epoch some surviving input still carries (held or ordinary) keeps
   * its report. `survivors` defaults to this name's stash.
   */
  private releaseRestartsLeftEmpty(
    sessionName: string,
    expired: RuntimeUserMessage[],
    options: { sessionKey?: string; skip?: string[]; survivors?: RuntimeUserMessage[] } = {},
  ): void {
    const epochsOf = restoredRestartEpochs;
    // A restart is owed per session and epoch: a survivor restored for another session with the same epoch does not
    // keep this session's report. A survivor with no owner of its own still counts for every session (Codex N2 80a90e0).
    const anyKey = "\u0000any";
    const pair = (key: string, epoch: string) => key + "\u0000" + epoch;
    const left = new Set(
      (options.survivors ?? this.stashedMessages.get(sessionName) ?? []).flatMap((m) =>
        restartEpochsOwedBy(m).map((epoch) => pair(m.restoredFor?.sessionKey ?? anyKey, epoch)),
      ),
    );
    const done = new Set<string>();
    for (const message of expired) {
      const sessionKey = message.restoredFor?.sessionKey ?? options.sessionKey;
      if (!sessionKey) continue;
      for (const epoch of epochsOf(message)) {
        if (left.has(pair(sessionKey, epoch)) || left.has(pair(anyKey, epoch)) || done.has(pair(sessionKey, epoch)))
          continue;
        if ((options.skip ?? []).includes(epoch)) continue;
        done.add(pair(sessionKey, epoch));
        this.releaseDroppedRestart(
          sessionName,
          {
            restartEpoch: epoch,
            sessionKey,
            ...(message.restoredFor?.agentId ? { agentId: message.restoredFor.agentId } : {}),
          },
          expired,
        );
      }
    }
  }

  /** A prune that leaves no input: give back the restart's report (when there is an envelope) and the report of every
   * earlier restart the expired holds were restored for (B26.3). */
  private releaseDroppedOrLeftEmpty(
    sessionName: string,
    restart: { restartEpoch: string; sessionKey?: string } | undefined,
    expired: RuntimeUserMessage[],
    survivors?: RuntimeUserMessage[],
  ): void {
    if (restart) this.releaseDroppedRestart(sessionName, restart, expired);
    this.releaseRestartsLeftEmpty(sessionName, expired, {
      sessionKey: restart?.sessionKey,
      skip: restart ? [restart.restartEpoch] : [],
      survivors,
    });
  }

  private async notifyCredentialExpiry(
    sessionName: string,
    expired: RuntimeUserMessage[],
    notifiedChats = new Set<string>(),
  ): Promise<void> {
    log.warn("Dropped messages held for a runtime credential past their deadline", {
      sessionName,
      expired: expired.length,
    });
    await notifyExpiredRetainedMessages(
      (topic, payload) => nats.emit(topic, payload),
      sessionName,
      expired,
      () => `credwait-${randomUUID().slice(0, 8)}`,
      notifiedChats,
    );
  }

  private captureCredentialDeadlines(): void {
    for (const { sessionName, since } of this.credentialWaiter.snapshot()) {
      for (const atom of this.stashedMessages.get(sessionName) ?? []) {
        atom.credentialDeadline ??= (atom.queuedAt ?? since) + RETAINED_REQUEST_TTL_MS;
      }
    }
  }

  // Retry once per maintenance pass, never during reservation release.
  // The original session generation survives name reuse even for unbound atoms.
  private retrySuccessorTransfers(): void {
    for (const batch of this.unsettledExpiries) this.settleExpiry(batch);
    for (const [attemptId, reason] of this.pendingAbandonments) {
      try {
        completeRuntimeCredentialAttempt(attemptId, {
          status: "abandoned",
          metadata: { phase: "runtime.start", error: reason },
        });
        this.pendingAbandonments.delete(attemptId);
      } catch (error) {
        log.warn("Credential reconciliation deferred", {
          attemptRef: logRef(attemptId),
          pendingAbandonments: this.pendingAbandonments.size,
          error,
        });
      }
    }
    this.retryPausedSuccessors();
  }

  retryPausedSuccessors(): void {
    for (const batch of this.failedSuccessorTransfers) {
      try {
        scheduleWorkSuccessors(batch.key, batch.messages, batch.attempted, batch.createdAt);
        this.failedSuccessorTransfers.delete(batch);
      } catch (error) {
        log.error("Accepted successors still awaiting storage", {
          sessionRef: logRef(batch.key),
          count: batch.messages.length,
          error,
        });
      }
    }
  }

  stopPoolReclaimer(): void {
    this.retrySuccessorTransfers();
    this.captureCredentialDeadlines();
    this.credentialWaiter.stop();
    this.reclaiming = false;
    if (this.reclaimTimer) {
      clearInterval(this.reclaimTimer);
      this.reclaimTimer = null;
    }
  }

  getRuntimeSessionPoolSnapshot(): RuntimeSessionPoolSnapshot {
    return buildRuntimeSessionPoolSnapshot(this.streamingSessions, {
      limit: this.options.maxConcurrentSessions,
      pendingStarts: this.pendingStarts.length,
      interactiveReserved: this.options.interactiveReservedSessions,
    });
  }

  canAcceptRuntimePrompt(sessionName?: string): boolean {
    if (!this.options.crashRecovery.acceptingDeliveries) return false;
    if (sessionName) {
      const streaming = this.streamingSessions.get(sessionName);
      if (streaming && !streaming.done) return true;
      if (this.pendingStartSessions.has(sessionName)) return true;
      if (this.startingSessions.has(sessionName)) return true;
    }
    const limit =
      this.resolveStartLane(sessionName) === "background"
        ? this.getBackgroundStartLimit()
        : this.options.maxConcurrentSessions;
    const reclaimable = [...this.streamingSessions].filter(
      ([name, session]) => session.done || this.isReclaimableForStart(name, session),
    ).length;
    return this.getRuntimeSessionPoolUsedSlots() - reclaimable < limit;
  }

  private retainReassignedQueue(session: RuntimeHostStreamingSession, stopping = false): void {
    const { sessionKey, sessionAgentId, sessionCreatedAt } = session;
    const owner = getSession(sessionKey);
    if (!owner || owner.createdAt !== sessionCreatedAt || !sessionAgentId) return;
    // Exclude the previous turn, including its approval and continuation. A
    // prepared but unsent input stays a record, never a cross-agent replay.
    const successors = new Set(getPendingRuntimeTurnSuccessors(session));
    const current = new Set(session.currentTurnPendingIds);
    const candidates =
      session.currentTurnPendingIds?.length || session.turnActive
        ? session.pendingMessages.filter(
            (atom) =>
              successors.has(atom) ||
              (session.currentTurnHandedOff === false && atom.pendingId && current.has(atom.pendingId)),
          )
        : session.pendingMessages;
    // The marker changes only the carrier. Keep the host-only bindings of
    // every folded part and reject spent carriers before splitting them.
    const copies = candidates.map((atom) => ({ ...atom }));
    markUnhandedAfterFailure(session, copies);
    const unattempted = copies.filter((atom) => !reassignedInputAttempted(atom));
    const recorded = recordReassignedInputs(
      sessionKey,
      sessionCreatedAt,
      sessionAgentId,
      owedRestartAtoms(sessionKey, unattempted),
      stopping,
    );
    log.warn("Session agent changed during delivery", { count: candidates.length, recorded });
  }

  recordDaemonRestartSnapshot(options: DaemonRestartSnapshotOptions): number {
    this.captureCredentialDeadlines();
    const stoppedAt = options.stoppedAt ?? Date.now();
    const snapshots = new Map<string, RestartSnapshotAccumulator>();
    const retentionFailures: unknown[] = [];

    const getAccumulator = (sessionName: string, overrides: Partial<RestartSnapshotAccumulator> = {}) => {
      const sessionEntry = overrides.sessionKey
        ? getSession(overrides.sessionKey)
        : (getSessionByName(sessionName) ?? getSession(sessionName));
      const sessionKey = overrides.sessionKey ?? sessionEntry?.sessionKey ?? sessionName;
      const existing = snapshots.get(sessionKey);
      if (existing) {
        if (overrides.agentId) existing.agentId = overrides.agentId;
        if (overrides.runtimeProvider) existing.runtimeProvider = overrides.runtimeProvider;
        if (overrides.activity && existing.activity === "idle") existing.activity = overrides.activity;
        existing.nonIdle = existing.nonIdle || Boolean(overrides.nonIdle);
        existing.lastActivityAt = Math.max(
          existing.lastActivityAt,
          overrides.lastActivityAt ?? existing.lastActivityAt,
        );
        Object.assign(existing.metadata, overrides.metadata ?? {});
        return existing;
      }

      const next: RestartSnapshotAccumulator = {
        sessionKey,
        sessionName,
        agentId: overrides.agentId ?? sessionEntry?.agentId,
        runtimeProvider: overrides.runtimeProvider ?? sessionEntry?.runtimeProvider,
        activity: overrides.activity ?? "idle",
        nonIdle: Boolean(overrides.nonIdle),
        lastActivityAt: overrides.lastActivityAt ?? stoppedAt,
        stoppedAt,
        pendingMessages: [],
        retryOwners: [],
        metadata: {
          reason: options.reason,
          // A session without a live turn (queued, stashed, debounced, starting) has no
          // turn authority to restore: `{ v: 1 }` says so, and each durable queued
          // message carries its own envelope. The live-session loop records the real one.
          [RESTART_TURN_AUTHORITY_METADATA_KEY]: captureRestartTurnAuthority(undefined),
          ...(overrides.metadata ?? {}),
        },
      };
      snapshots.set(sessionKey, next);
      return next;
    };

    // Queues are indexed by the name at admission. Only the host binding can
    // move an input to a renamed generation. Keep the key used for validation
    // even if another process takes the resolved name before serialization.
    const queuedOwner = (name: string, message: RuntimeUserMessage, source: string) => {
      try {
        if (retainChangedOwner(message, true)) return;
      } catch (error) {
        retentionFailures.push(error);
        return;
      }
      const resolved = this.resolveStashedName(name, message);
      if (!resolved) return;
      const snapshot = getAccumulator(resolved, {
        sessionKey: message.launchPrompt?.[recoveryTarget]?.sessionKey,
        activity: "queued",
        nonIdle: true,
        lastActivityAt: message.queuedAt ?? stoppedAt,
        metadata: { [source]: true, ...(message.queueOwner && { queueOwner: message.queueOwner }) },
      });
      if (resolved !== name && !snapshot.metadata.live)
        snapshot.metadata[CRASH_RECOVERY_RESTART_RESUME_MODE_METADATA_KEY] = "pending_only";
      return snapshot;
    };

    const addPrompt = (sessionName: string, prompt: RuntimeLaunchPrompt, source: string) => {
      // A restart launch envelope describes the stash, it is not an extra
      // queued input. The original atoms below keep their own IDs and callers.
      if (prompt._resumeStashedMessages && this.stashedMessages.get(sessionName)?.length) return;
      const meta = prompt._daemonRestartResume;
      if (meta) {
        if (!restartDestinationMatches(sessionName, prompt)) return;
        const restored = this.restartQueues.get(meta);
        if (restored) {
          const snapshot = getAccumulator(sessionName, {
            activity: "queued",
            nonIdle: true,
            metadata: { [source]: true },
          });
          appendRestartPendingMessages(snapshot, restored.map(cloneRuntimeUserMessage));
          return;
        }
      }
      const queued = createQueuedRuntimeUserMessage(prompt);
      queued.queuedAt = prompt.context?.timestamp ?? queued.queuedAt;
      const snapshot = queuedOwner(sessionName, queued, source);
      if (snapshot) appendRestartPendingMessages(snapshot, [queued]);
    };

    for (const [sessionName, session] of this.streamingSessions) {
      // Deletion does not wait for the abort consumer. Never fall back to
      // whatever session now holds the name, even if its key was recycled.
      const liveOwner = getSession(session.sessionKey);
      if (!liveOwner || liveOwner.createdAt !== session.sessionCreatedAt || !session.sessionAgentId) {
        log.warn("Skipping unbound restart handle", {
          reason: !liveOwner
            ? "deleted"
            : !session.sessionCreatedAt || !session.sessionAgentId
              ? "unbound"
              : "generation",
          count: session.pendingMessages.length,
        });
        continue;
      }
      const executor = configuredQueueExecutor(liveOwner.agentId);
      if (liveOwner.agentId !== session.sessionAgentId || executor?.id !== session.agentId) {
        try {
          this.retainReassignedQueue(session, true);
        } catch (error) {
          retentionFailures.push(error);
        }
        continue;
      }
      if (shouldSkipDaemonRestartTaskSessionSnapshot(sessionName, session)) {
        log.info("Skipping daemon restart snapshot for terminal task session", {
          sessionName,
          taskBarrierTaskId: session.currentTaskBarrierTaskId ?? null,
        });
        continue;
      }
      if (session.sessionKey && runAtKey(session.sessionKey) && sessionKeyForWork(sessionName) !== session.sessionKey)
        continue;
      const terminalTurnConsumed = session.currentCrashRecoveryTerminal !== undefined;
      const scheduledCapacityMessages = getScheduledCapacityRestartMessages(session, this.options.crashRecovery);
      const snapshotBase =
        scheduledCapacityMessages ??
        (terminalTurnConsumed
          ? (session.currentTurnPendingIds?.length ?? 0) > 0
            ? getPendingRuntimeTurnSuccessors(session)
            : session.pendingMessages
          : getCrashRecoveryReplayablePendingRuntimeMessages(session, this.options.crashRecovery));
      const pendingMessages = (
        scheduledCapacityMessages ? snapshotBase : selectRestartSnapshotMessages(session, snapshotBase)
      )
        .filter((m) => matchesRestoredOwner(m, session))
        .map(cloneRuntimeUserMessage);
      bindQueueOwner(session, pendingMessages);
      // A renamed handle can share an accumulator with an idle handle. Only
      // acknowledge a retry if every scheduled copy survived filtering and dedup.
      const trackRetry = (snapshot: RestartSnapshotAccumulator | undefined) => {
        if (!snapshot || !scheduledCapacityMessages) return;
        const scheduled = pendingMessages.filter((message) => message.providerCapacityRetry?.notBefore !== undefined);
        if (scheduled.length && scheduled.every((message) => snapshot.pendingMessages.includes(message))) {
          snapshot.retryOwners.push(session);
        }
      };
      if ((liveOwner.name ?? liveOwner.sessionKey) !== sessionName) {
        // A stale handle cannot lend its continuation or authority to the new
        // occupant. Carry only independently bound inputs of the original key.
        // Only the canonical handle owns the snapshot's current turn. Freeze
        // preparation on these copies before a second handle contributes.
        markUnhandedAfterFailure(
          session,
          pendingMessages.filter((atom) => atom.clientMessageId),
        );
        for (const message of pendingMessages) {
          if (message.launchPrompt?.[recoveryTarget]?.sessionKey !== session.sessionKey) continue;
          const snapshot = queuedOwner(sessionName, message, "renamedLive");
          if (!snapshot) continue;
          appendRestartPendingMessages(snapshot, [message]);
        }
        trackRetry(snapshots.get(session.sessionKey));
        continue;
      }
      // Capture only the handle's own binding, after the rename branch above (a renamed session keeps its bound
      // inputs there). A recycled name cannot authorize a snapshot of another key's source, turn or queued input.
      const owner = currentQueueOwner(sessionName);
      if (!owner || owner.sessionKey !== session.sessionKey || owner.agentId !== queueAgentOf(session)) continue;
      const durableReplaySafety = getRuntimeTurnReplaySafety(session, this.options.crashRecovery);
      // A provider-terminal physical turn has already been consumed even when
      // it produced no external output or tool side effect. Explicit retry
      // paths may still use the global replay helper for interrupted/failed
      // turns, but a daemon restart must never resurrect any terminal turn.
      // A separately authorized capacity retry is pending-only work, not
      // permission to continue the failed physical attempt.
      const replaySafety = terminalTurnConsumed
        ? { ...durableReplaySafety, replayable: false as const }
        : durableReplaySafety;
      const hasScheduledCapacityRetry = pendingMessages.some(
        (message) => message.providerCapacityRetry?.notBefore !== undefined,
      );
      const restartResumeMode = hasScheduledCapacityRetry
        ? "pending_only"
        : replaySafety.replayable
          ? "continue"
          : pendingMessages.length > 0
            ? "pending_only"
            : "skip";
      const nonIdle = !replaySafety.replayable || isDaemonRestartNonIdleSession(session) || pendingMessages.length > 0;
      // A turn cut off after it started acting is resumed at boot with a note
      // to verify state first (never a replay), once per durable attempt.
      const interruptedAttemptId = resolveRestartSnapshotInterruptedAttemptId({
        turnActive: session.turnActive,
        replayable: replaySafety.replayable,
        terminalTurnConsumed,
        hasScheduledCapacityRetry,
        superseded: Boolean(session.currentTurnSuperseded),
        attemptId: session.currentCrashRecoveryAttemptId,
      });
      const snapshot = getAccumulator(sessionName, {
        sessionKey: liveOwner.sessionKey,
        // Boot addresses the persisted agent. The launch executor stays in metadata.queueOwner.
        agentId: queueAgentOf(session),
        runtimeProvider: session.queryHandle.provider,
        activity: describeDaemonRestartActivity(session),
        nonIdle,
        lastActivityAt: session.lastActivity || stoppedAt,
        metadata: {
          live: true,
          ...(activeContactTurn(session) ? { activeHumanTurn: true } : {}),
          queueOwner: noteOwnerFor(liveOwner),
          turnActive: session.turnActive,
          starting: session.starting,
          compacting: session.compacting,
          toolRunning: session.toolRunning,
          pendingAbort: session.pendingAbort,
          updateHold: Boolean(
            session.internalAbortReason ||
              session.abortController.signal.aborted ||
              session.pendingAbort ||
              session.currentTurnSuperseded ||
              (session.turnActive && turnHasOpenApprovalRequest(sessionName, session, true)),
          ),
          updateAttemptId:
            session.turnActive && !terminalTurnConsumed && !hasScheduledCapacityRetry
              ? (session.currentCrashRecoveryAttemptId ?? null)
              : null,
          pendingWake: session.pendingWake,
          currentSource: session.currentSource ? cloneRuntimeMessageTarget(session.currentSource) : null,
          currentToolName: session.currentToolName ?? null,
          currentTaskBarrierTaskId: session.currentTaskBarrierTaskId ?? null,
          currentTurnPendingIds: session.currentTurnPendingIds ?? [],
          currentTurnHandedOff: session.currentTurnHandedOff,
          currentTurnSuperseded: Boolean(session.currentTurnSuperseded),
          [CRASH_RECOVERY_RESTART_RESUME_MODE_METADATA_KEY]: restartResumeMode,
          [DAEMON_RESTART_INTERRUPTED_ATTEMPT_METADATA_KEY]: interruptedAttemptId,
          [RESTART_TURN_AUTHORITY_METADATA_KEY]: captureRestartTurnAuthority(session.currentTurnAuthority),
          crashRecoveryReplaySafety: replaySafety,
          crashRecoveryTerminalStatus: session.currentCrashRecoveryTerminal?.status ?? null,
        },
      });
      appendRestartPendingMessages(snapshot, pendingMessages);
      trackRetry(snapshot);
    }

    for (const pendingStart of this.pendingStarts) {
      if (pendingStart.cancelled) continue;
      addPrompt(pendingStart.sessionName, pendingStart.prompt, "pendingStart");
    }

    for (const [sessionName, prompt] of this.inFlightStartPrompts) {
      if (this.streamingSessions.has(sessionName)) continue;
      addPrompt(sessionName, prompt, "inFlightStart");
    }

    const stashedByOwner = new Map<RestartSnapshotAccumulator, RuntimeUserMessage[]>();
    for (const [sessionName, messages] of this.stashedMessages) {
      // stopPoolReclaimer has already cancelled the waiters on normal shutdown.
      // Partition the actual atoms, independently of timer ownership. An atom restored for another owner of the
      // name (restoredFor) is never the current owner's: it is kept under its own session's current name while that
      // session is unexpired with the same agent, and dropped otherwise.
      const owner = currentQueueOwner(sessionName);
      for (const message of messages) {
        // Shutdown can see the reassignment before another arrival or queue pull.
        try {
          if (message.launchPrompt?._backgroundTask?.originSessionKey && this.invalidHeldWake(sessionName, message))
            continue;
        } catch (error) {
          retentionFailures.push(error);
          continue;
        }
        let named = sessionName;
        if (!matchesRestoredOwner(message, owner)) {
          const target = message.restoredFor!;
          const origin = getUnexpiredSession(target.sessionKey);
          if (!origin || origin.agentId !== target.agentId) {
            // A restoredFor mismatch cannot bypass retention of the same generation's bound input.
            if (message.queueOwner && message.queueOwner.sessionKey === target.sessionKey) {
              try {
                retainChangedOwner(message, true);
              } catch (error) {
                retentionFailures.push(error);
              }
            }
            continue;
          }
          named = origin.name ?? origin.sessionKey;
        }
        const snapshot = queuedOwner(named, message, "stashed");
        if (!snapshot) continue;
        // The origin's name must still resolve to the origin itself, never to another session.
        if (named !== sessionName && snapshot.sessionKey !== message.restoredFor?.sessionKey) continue;
        if (named !== sessionName && !snapshot.metadata.live)
          snapshot.metadata[CRASH_RECOVERY_RESTART_RESUME_MODE_METADATA_KEY] = "pending_only";
        const owned = stashedByOwner.get(snapshot) ?? [];
        owned.push(message);
        stashedByOwner.set(snapshot, owned);
      }
    }
    // A carried input may have been consumed after the successor was composed.
    // Filter under the resolved session key, before cloning for persistence.
    for (const [snapshot, owned] of stashedByOwner) {
      const prior = snapshot.pendingMessages.length;
      appendRestartPendingMessages(snapshot, owedRestartAtoms(snapshot.sessionKey, owned).map(cloneRuntimeUserMessage));
      const live = this.streamingSessions.get(snapshot.sessionName);
      if (
        live &&
        live.sessionKey === snapshot.sessionKey &&
        owned.some((m) => m.launchPrompt?._nativeWakeId !== undefined)
      )
        orderRecoveredInputs(live, snapshot.pendingMessages, prior);
    }

    for (const [sessionName, state] of this.debounceStates) {
      for (const prompt of state.messages) {
        // Unacknowledged deliveries are still owned by the transport.
        if (!state.deliveries?.has(prompt)) addPrompt(sessionName, prompt, "debounce");
      }
    }

    for (const [sessionName, starts] of this.deferredAfterTaskStarts) {
      const onlyPending = starts.every(
        ({ prompt, restartMessages }) => restartMessages && prompt._daemonRestartResume?.pendingOnly,
      );
      if (onlyPending) {
        const snapshot = getAccumulator(sessionName, { activity: "queued" });
        if (!snapshot.nonIdle && snapshot.pendingMessages.length === 0 && !snapshot.metadata.turnActive) {
          snapshot.metadata[CRASH_RECOVERY_RESTART_RESUME_MODE_METADATA_KEY] = "pending_only";
        }
      }
      for (const { prompt, restartMessages } of starts) {
        if (restartMessages) {
          for (const message of restartMessages) {
            const snapshot = queuedOwner(sessionName, message, "deferredAfterTask");
            if (snapshot) appendRestartPendingMessages(snapshot, [cloneRuntimeUserMessage(message)]);
          }
        } else {
          addPrompt(sessionName, prompt, "deferredAfterTask");
        }
      }
    }

    let recorded = 0;
    for (const snapshot of snapshots.values()) {
      if (!snapshot.nonIdle) continue;
      const key = snapshot.sessionKey;
      const run = runAtKey(key);
      const runOwner = run ? getSession(key) : undefined;
      const hadPending = snapshot.pendingMessages.length > 0;
      snapshot.pendingMessages = snapshot.pendingMessages.filter((message) =>
        acceptsRunInput(key, message.launchPrompt),
      );
      if (hadPending && !snapshot.pendingMessages.length && !snapshot.metadata.turnActive) continue;
      if (run?.status === "open") snapshot.metadata.automationChildRunId = run.id;
      if (run?.status === "closed" && run.surface !== "headless") {
        // Closing automation doesn't close a person's conversation. A queued
        // contact alone never grants the interrupted producer another turn.
        if (!snapshot.metadata.activeHumanTurn && !snapshot.pendingMessages.length) continue;
        snapshot.metadata.humanContinuation = true;
        if (!snapshot.metadata.activeHumanTurn) {
          snapshot.metadata[CRASH_RECOVERY_RESTART_RESUME_MODE_METADATA_KEY] = "pending_only";
          snapshot.metadata[RESTART_TURN_AUTHORITY_METADATA_KEY] = captureRestartTurnAuthority(undefined);
        }
      }
      if (!restartRunAllowed(key, snapshot.metadata)) continue;
      if (resolveCrashRecoveryRestartResumeMode(snapshot.metadata) === "skip" && snapshot.pendingMessages.length > 0) {
        snapshot.metadata[CRASH_RECOVERY_RESTART_RESUME_MODE_METADATA_KEY] = "pending_only";
      }
      dbRecordDaemonRestartSessionSnapshot({
        restartEpoch: options.restartEpoch,
        sessionKey: snapshot.sessionKey,
        sessionName: snapshot.sessionName,
        agentId: snapshot.agentId,
        runtimeProvider: snapshot.runtimeProvider,
        activity: snapshot.activity,
        nonIdle: snapshot.nonIdle,
        lastActivityAt: snapshot.lastActivityAt,
        stoppedAt: snapshot.stoppedAt,
        pendingMessages: snapshot.pendingMessages.map((stashed) => {
          // A start confirmation belongs to the start that confirmed it: the next restart's admission confirms again,
          // so neither the atom nor the pause record it carries keeps the earlier one (B25 of cddd9ab, Codex).
          const message = withoutStartConfirmation(stashed);
          const target = message.launchPrompt?.[recoveryTarget];
          if (target) message.restartTarget = target;
          else if (runOwner && !message.restartTarget)
            message.restartTarget = { sessionKey: key, createdAt: runOwner.createdAt };
          const proof = message.launchPrompt?.[resolveNativeWake]?.proof;
          if (proof) message.restartNativeWake = proof;
          const binding = message.launchPrompt?.[bootstrapBinding];
          const marker = message[restartContact];
          if (marker && !marker.handedOff) return { ...message, savedRestartEpoch: marker.epoch };
          if (!binding) return message;
          const { original, receipt, dependency } = binding;
          return { ...message, bootstrapInput: { original, receipt, dependency } };
        }),
        metadata: snapshot.metadata,
        recordedAt: stoppedAt,
      });
      transferBootstrapNotes(snapshot.pendingMessages.flatMap((message) => message.boundNotes ?? []));
      // Only the durable write can leave the contributor's request open.
      for (const owner of snapshot.retryOwners) owner.capacityRetrySnapshotSaved = true;
      recorded++;
    }

    if (retentionFailures.length) throw new AggregateError(retentionFailures, "Failed to retain reassigned inputs");
    if (recorded > 0) {
      log.info("Recorded daemon restart session snapshots", {
        restartEpoch: options.restartEpoch,
        count: recorded,
      });
    }
    return recorded;
  }

  shutdownAll(): void {
    this.stopPoolReclaimer();
    this.capacityBlockedRestarts.clear();
    if (this.deferredBootstraps.size > 0) {
      log.info("Clearing deferred session bootstraps", { count: this.deferredBootstraps.size });
      this.deferredBootstraps.clear();
    }
    if (this.heldSkipTurnMessages.size > 0) {
      log.info("Clearing held skip-turn messages", { count: this.heldSkipTurnMessages.size });
      this.heldSkipTurnMessages.clear();
    }
    if (this.pendingStarts.length > 0) {
      log.info("Clearing pending session starts", { count: this.pendingStarts.length });
      for (const pendingStart of this.pendingStarts.splice(0)) {
        this.clearPendingStartTimeout(pendingStart);
        pendingStart.cancelled = true;
        pendingStart.resolve();
      }
    }

    if (this.debounceStates.size > 0) {
      log.info("Clearing debounce timers", { count: this.debounceStates.size });
      for (const state of this.debounceStates.values()) {
        clearTimeout(state.timer);
        for (const [prompt, delivery] of state.deliveries) {
          void delivery.reject(new Error("Dispatcher stopped before debounce admission"), prompt);
        }
      }
      this.debounceStates.clear();
    }

    this.blockedAfterTask.clear();
    if (this.deferredAfterTaskStarts.size > 0) {
      log.info("Clearing deferred after-task starts", { count: this.deferredAfterTaskStarts.size });
      this.deferredAfterTaskStarts.clear();
    }

    if (this.inFlightStartPrompts.size > 0) {
      log.info("Clearing in-flight session start prompts", { count: this.inFlightStartPrompts.size });
      this.inFlightStartPrompts.clear();
    }

    if (this.startingSessions.size > 0) {
      log.info("Clearing session cold starts", { count: this.startingSessions.size });
      this.startingSessions.clear();
    }
    if (this.pendingStartSessions.size > 0) {
      log.info("Clearing pending-start session index", { count: this.pendingStartSessions.size });
      this.pendingStartSessions.clear();
    }
    if (this.startReservations.size > 0) {
      log.info("Clearing session start reservations", { count: this.startReservations.size });
      this.startReservations.clear();
    }
    this.runtimeRecoveryRestartAttempts.clear();

    if (this.streamingSessions.size === 0) {
      return;
    }

    log.info("Aborting streaming sessions", {
      count: this.streamingSessions.size,
      sessions: [...this.streamingSessions.keys()],
    });
    let firstError: unknown;
    for (const [sessionName, session] of this.streamingSessions) {
      log.info("Aborting streaming session", { sessionName });
      try {
        recordStreamingAbortTrace(this.options.crashRecovery, sessionName, session, "shutdown_all");
      } catch (error) {
        firstError ??= error;
        log.error("Failed to terminalize streaming session during shutdown", {
          sessionName,
          error,
        });
      } finally {
        try {
          shutdownRuntimeStreamingSession(session, "shutdown_all");
        } catch (error) {
          firstError ??= error;
          log.error("Failed to close streaming session during shutdown", {
            sessionName,
            error,
          });
        }
      }
    }
    this.streamingSessions.clear();
    if (firstError) {
      throw firstError;
    }
  }

  abortSession(
    sessionNameOrIdentity: string | RuntimeStreamingSessionIdentity,
    provenance: RuntimeAbortProvenance = {},
  ): boolean {
    const abortReason = provenance.reason ?? "explicit_abort";
    const identity =
      typeof sessionNameOrIdentity === "string"
        ? { sessionName: sessionNameOrIdentity }
        : {
            sessionName: sessionNameOrIdentity.sessionName ?? undefined,
            sessionKey: sessionNameOrIdentity.sessionKey ?? undefined,
          };
    const requestedKey = identity.sessionName ?? identity.sessionKey ?? "(unknown)";
    const resolved = resolveRuntimeStreamingSession(this.streamingSessions, identity);
    if (
      abortReason === "automation_child_run_closed" &&
      identity.sessionKey &&
      (resolved?.session.sessionKey !== identity.sessionKey || activeContactTurn(resolved.session))
    )
      return false;
    // A reset starts a history with no cut tool call in it: a notice still waiting would describe nothing. A
    // person's stop writes the same cut results a runtime cut does: a waiting notice would call it a runtime cut.
    if (abortDropsRestartNotices(abortReason)) {
      if (identity.sessionName) dropRuntimeRestartNotices(this.restartNotices, identity.sessionName);
      if (resolved) dropRuntimeRestartNotices(this.restartNotices, resolved.name);
      // An abort that names only the session key, for a session with no live runtime: its notices are by name.
      if (identity.sessionKey && !identity.sessionName && !resolved) {
        const keyedName = getSession(identity.sessionKey)?.name;
        if (keyedName) dropRuntimeRestartNotices(this.restartNotices, keyedName);
      }
    }
    const allNames = [...this.streamingSessions.keys()];
    log.info("abortSession called", {
      sessionName: identity.sessionName,
      sessionKey: identity.sessionKey,
      resolvedName: resolved?.name,
      requestedKey,
      allNames,
      found: Boolean(resolved),
      provenance,
    });
    if (!resolved) return false;

    const sessionName = resolved.name;
    const session = resolved.session;
    const sessionEntry =
      getSessionByName(sessionName) ?? (identity.sessionKey ? getSession(identity.sessionKey) : null);
    const sessionKey = sessionEntry?.sessionKey ?? identity.sessionKey ?? sessionName;
    cancelYieldedRuntimeWork(sessionName, session, this.stashedMessages);

    // A completed tool result whose provider callback write is still in flight
    // is an atomic barrier: closing the provider mid-write leaves its thread
    // with a tool call and no result. That window is measured in milliseconds
    // and releases on `tool.result_delivered`, so the abort waits for it.
    if (session.toolResultDeliveryPending) {
      log.info("Deferring abort - tool result delivery pending", {
        sessionName,
        tool: session.currentToolName,
        toolResultDeliveryPending: true,
        provenance,
      });
      session.internalAbortReason = `${abortReason}_deferred`;
      session.pendingAbort = true;
      recordRuntimeTraceEvent({
        sessionKey,
        sessionName,
        agentId: session.agentId,
        runId: session.traceRunId,
        turnId: session.currentTraceTurnId,
        provider: session.queryHandle.provider,
        model: session.currentModel,
        eventType: "session.abort",
        eventGroup: "session",
        status: "deferred",
        source: session.currentSource,
        payloadJson: {
          reason: session.internalAbortReason,
          provenance,
          tool: session.currentToolName ?? null,
          toolSafety: session.currentToolSafety,
          toolResultDeliveryPending: true,
        },
      });
      return true;
    }

    // A tool that is still executing does not hold the abort. Waiting for the
    // barrier made long commands survive the kill, which from outside looked
    // like a no-op. The provider's native interrupt cancels the in-flight tool
    // (Pi `abort`, Codex `turn/interrupt`, Claude `interrupt`, Grok
    // `session/cancel`), and the turn ends now. Prompt-lane interrupts still
    // respect unsafe tools through the delivery queue; this path is the
    // explicit abort only.
    const cancelledTool = describeCancelledRuntimeTool(session);

    if (session.pendingMessages.length > 0) {
      log.info("Stashing aborted messages", { sessionName, count: session.pendingMessages.length });
      stashPendingRuntimeMessages(sessionName, session, this.stashedMessages, {
        crashRecovery: this.options.crashRecovery,
      });
    }

    if (cancelledTool) {
      log.info("Aborting streaming session - cancelling running tool", {
        sessionName,
        done: session.done,
        provenance,
        ...cancelledTool,
      });
    } else {
      log.info("Aborting streaming session", { sessionName, done: session.done, provenance });
    }
    recordStreamingAbortTrace(
      this.options.crashRecovery,
      sessionName,
      session,
      abortReason,
      sessionKey,
      provenance,
      cancelledTool,
    );
    if (sessionKey) {
      revokeAgentRuntimeContextsForSession(sessionKey, {
        reason: abortReason,
      });
    }
    this.options
      .safeEmit(`ravi.session.${sessionName}.runtime`, {
        type: "turn.interrupted",
        provider: session.queryHandle.provider,
        reason: abortReason,
        ...(session.currentBridgeTurnId ? { _bridgeTurnId: session.currentBridgeTurnId } : {}),
        sessionName,
        ...(cancelledTool ? { cancelledTool } : {}),
        ...(session.currentSource ? { _source: session.currentSource } : {}),
        timestamp: new Date().toISOString(),
      })
      .catch((error) => {
        log.warn("Failed to emit explicit abort runtime event", { sessionName, error });
      });
    shutdownRuntimeStreamingSession(session, abortReason);
    this.releaseRuntimeSessionSlot(sessionName);
    markRuntimeLiveIdle(sessionName, "turn interrupted");
    return true;
  }

  async applySessionModelChange(
    sessionName: string,
    model: string,
    options: {
      drainReleasedSlot?: boolean;
      restartStashedMessages?: boolean;
      modelSource?: string | null;
      modelPresetId?: string | null;
      modelPresetVersion?: number | null;
      deferRestart?: (streaming: RuntimeHostStreamingSession) => boolean;
    } = {},
  ): Promise<"missing" | "unchanged" | "applied" | "restart-next-turn"> {
    const resolved = resolveRuntimeStreamingSession(this.streamingSessions, {
      sessionName,
      sessionKey: sessionName,
    });
    const streaming = resolved?.session;
    if (!streaming || streaming.done) {
      return "missing";
    }
    sessionName = resolved.name;
    if (streaming.currentModel === model) {
      return "unchanged";
    }

    const sessionEntry = getSessionByName(sessionName) ?? getSession(sessionName);
    const sessionKey = sessionEntry?.sessionKey ?? sessionName;
    const presetTrace = {
      ...(options.modelSource ? { modelSource: options.modelSource } : {}),
      ...(options.modelPresetId ? { modelPresetId: options.modelPresetId } : {}),
      ...(options.modelPresetVersion !== undefined && options.modelPresetVersion !== null
        ? { modelPresetVersion: options.modelPresetVersion }
        : {}),
    };

    if (resolveRuntimeModelSwitchStrategy(streaming.queryHandle) === "direct-set") {
      const previousModel = streaming.currentModel;
      try {
        const switched = await applyDirectRuntimeModelSwitch(streaming.queryHandle, model);
        if (this.streamingSessions.get(sessionName) !== streaming || streaming.done) return "missing";
        if (!switched) {
          throw new Error("Runtime handle rejected live model switch");
        }
        recordRuntimeTraceEvent({
          sessionKey,
          sessionName,
          agentId: streaming.agentId,
          runId: streaming.traceRunId,
          turnId: streaming.currentTraceTurnId,
          provider: streaming.queryHandle.provider,
          model,
          eventType: "session.model_changed",
          eventGroup: "session",
          status: "applied",
          source: streaming.currentSource,
          payloadJson: {
            previousModel,
            nextModel: model,
            strategy: "direct-set",
            ...presetTrace,
          },
        });
        streaming.currentModel = model;
        return "applied";
      } catch (error) {
        if (this.streamingSessions.get(sessionName) !== streaming || streaming.done) return "missing";
        const message = error instanceof Error ? error.message : String(error);
        log.warn("Live model switch failed; restarting session on next turn", {
          sessionName,
          previousModel,
          nextModel: model,
          error: message,
        });
        recordRuntimeTraceEvent({
          sessionKey,
          sessionName,
          agentId: streaming.agentId,
          runId: streaming.traceRunId,
          turnId: streaming.currentTraceTurnId,
          provider: streaming.queryHandle.provider,
          model,
          eventType: "session.model_changed",
          eventGroup: "session",
          status: "failed",
          error: message,
          source: streaming.currentSource,
          payloadJson: {
            previousModel,
            nextModel: model,
            strategy: "direct-set",
            fallback: "restart-next-turn",
            ...presetTrace,
          },
        });
      }
    }

    if (options.deferRestart?.(streaming)) return "unchanged";

    const hasStashedMessages = streaming.pendingMessages.length > 0;
    if (hasStashedMessages) {
      stashPendingRuntimeMessages(sessionName, streaming, this.stashedMessages, {
        crashRecovery: this.options.crashRecovery,
      });
    }
    streaming.currentModel = model;
    recordRuntimeTraceEvent({
      sessionKey,
      sessionName,
      agentId: streaming.agentId,
      runId: streaming.traceRunId,
      turnId: streaming.currentTraceTurnId,
      provider: streaming.queryHandle.provider,
      model,
      eventType: "dispatch.restart_requested",
      eventGroup: "dispatch",
      status: "requested",
      source: streaming.currentSource,
      payloadJson: {
        reason: "model_change_restart",
        nextModel: model,
        strategy: "restart-next-turn",
        ...presetTrace,
      },
    });
    recordStreamingTurnInterruptedTrace(
      this.options.crashRecovery,
      sessionName,
      streaming,
      "model_change_restart",
      sessionKey,
    );
    shutdownRuntimeStreamingSession(streaming, "model_change_restart");
    const shouldRestartStashedMessages = options.restartStashedMessages === true && hasStashedMessages;
    this.releaseRuntimeSessionSlot(sessionName, {
      drainPendingStarts: shouldRestartStashedMessages ? false : (options.drainReleasedSlot ?? true),
    });
    if (shouldRestartStashedMessages) {
      await this.restartStashedSession(sessionName, "model_change_restart");
      this.drainPendingStarts();
    }
    return "restart-next-turn";
  }

  async startDeferredAfterTaskSessionIfDeliverable(sessionName: string): Promise<void> {
    const queued = this.deferredAfterTaskStarts.get(sessionName);
    if (!queued?.length || this.releasingTaskStarts.has(sessionName)) return;
    const first = queued[0];
    if (!first) {
      this.deferredAfterTaskStarts.delete(sessionName);
      return;
    }
    if (dbHasActiveTaskForSession(sessionName, first.prompt.taskBarrierTaskId)) return;

    if (!this.streamingSessions.has(sessionName) && !this.canAcceptRuntimePrompt(sessionName)) {
      const snapshot = this.getRuntimeSessionPoolSnapshot();
      log.warn("Deferred after-task session start delayed by runtime session pool backpressure", {
        sessionName,
        queued: queued.length,
        active: snapshot.active,
        limit: snapshot.limit,
        pendingStarts: snapshot.pendingStarts,
      });
      this.options
        .safeEmit(`ravi.session.${sessionName}.runtime`, {
          type: "dispatch.queued",
          reason: "runtime_session_pool_saturated",
          active: snapshot.active,
          limit: snapshot.limit,
          pendingStarts: snapshot.pendingStarts,
          queued: queued.length,
          timestamp: new Date().toISOString(),
        })
        .catch((error) => {
          log.warn("Failed to emit deferred start backpressure event", { sessionName, error });
        });
      this.blockedAfterTask.add(sessionName);
      return;
    }

    this.releasingTaskStarts.add(sessionName);
    this.blockedAfterTask.delete(sessionName);
    try {
      // A task event acknowledges no work. Transfer one item at a time and
      // leave the untransferred suffix visible to snapshots, shutdown and
      // redelivery. New arrivals, including work blocked by a new task, wait
      // for their release.
      for (const start of [...queued]) {
        if (this.deferredAfterTaskStarts.get(sessionName) !== queued || queued[0] !== start) return;
        if (start !== first && dbHasActiveTaskForSession(sessionName, start.prompt.taskBarrierTaskId)) return;
        const live = this.streamingSessions.get(sessionName);
        if (
          this.pendingStartSessions.has(sessionName) ||
          this.startingSessions.has(sessionName) ||
          this.startReservations.has(sessionName) ||
          live?.starting ||
          ((!live || live.done) && !this.canAcceptRuntimePrompt(sessionName))
        ) {
          this.blockedAfterTask.add(sessionName);
          return;
        }
        const key = sessionKeyForWork(sessionName);
        let { prompt, restartMessages } = start;
        if (prompt._daemonRestartResume && !restartDestinationMatches(sessionName, prompt)) {
          // A new owner cannot inherit an accepted restart.
          queued.shift();
          continue;
        }
        if (restartMessages) {
          restartMessages = restartMessages.filter(isCurrentBootstrapInput);
          // The task may have outlived a held request's deadline: it never starts, live or cold.
          const releaseNow = this.options.now?.() ?? Date.now();
          const expiredHolds = isWorkPaused(sessionKeyForWork(sessionName))
            ? []
            : restartMessages.filter((message) => credentialHoldExpired(message, releaseNow));
          if (expiredHolds.length) {
            restartMessages = restartMessages.filter((message) => !expiredHolds.includes(message));
            const fresh = expiredHolds.filter((m) => !m.pendingId || !this.expiredRestartHolds.has(m.pendingId));
            for (const message of fresh) if (message.pendingId) this.expiredRestartHolds.add(message.pendingId);
            if (fresh.length)
              void this.notifyCredentialExpiry(sessionName, fresh).catch((error) =>
                log.error("Failed to notify an expired credential hold after a task", { sessionName, error }),
              );
          }
          const refreshed = refreshDeferredRestart(key, prompt, restartMessages);
          if (!refreshed) {
            queued.shift();
            if (expiredHolds.length)
              this.releaseDroppedOrLeftEmpty(sessionName, prompt._daemonRestartResume, expiredHolds);
            continue;
          }
          prompt = refreshed.prompt;
          restartMessages = refreshed.messages;
        } else if (!acceptsRunInput(key, prompt)) {
          queued.shift();
          continue;
        }
        // A released credential wait whose deadline passed while the task ran (or while this start was prepared) is
        // settled here, the queue that owns it: never started, its origin told once, its owed restarts given back, and
        // the next deferred input goes on (B25 of 52cfd84, Codex). An active pause still holds it.
        // The start being settled leaves the queue first, on every path that settles it: it never owes its own restarts
        // at its give-back (B1 of 76d6111). It goes back to the head of the queue unless it was settled, also when the
        // settling throws (N2 of 76d6111).
        const settleDue = () => {
          if (restartMessages || isWorkPaused(sessionKeyForWork(sessionName))) return false;
          queued.shift();
          let settled = false;
          try {
            settled = this.settleReleasedWait(sessionName, prompt, prompt[recoveryTarget]?.sessionKey);
          } finally {
            if (!settled) queued.unshift(start);
          }
          return settled;
        };
        if (settleDue()) continue;
        try {
          if (!restartMessages && (!live || live.done)) await this.startStreamingSession(sessionName, prompt);
          // Share live routing and the cold start's pre-admission rollback.
          else await this.handlePromptImmediate(sessionName, prompt, undefined, restartMessages);
        } catch (error) {
          if (
            error instanceof RecoveryTargetChanged &&
            this.deferredAfterTaskStarts.get(sessionName) === queued &&
            queued[0] === start &&
            settleDue()
          )
            continue;
          if (
            error instanceof RuntimeStartCapacityError ||
            this.pendingStartSessions.has(sessionName) ||
            this.startingSessions.has(sessionName) ||
            this.startReservations.has(sessionName)
          ) {
            this.blockedAfterTask.add(sessionName);
            return;
          }
          throw error;
        }
        if (this.deferredAfterTaskStarts.get(sessionName) !== queued || queued[0] !== start) return;
        queued.shift();
      }
    } finally {
      if (!queued.length && this.deferredAfterTaskStarts.get(sessionName) === queued) {
        this.deferredAfterTaskStarts.delete(sessionName);
      }
      this.releasingTaskStarts.delete(sessionName);
    }
  }

  private retryBlockedAfterTask(): void {
    for (const name of [...this.blockedAfterTask]) {
      if (this.pendingStartSessions.has(name) || this.startingSessions.has(name) || this.startReservations.has(name))
        continue;
      this.blockedAfterTask.delete(name);
      void this.startDeferredAfterTaskSessionIfDeliverable(name).catch((error) => {
        log.error("Failed to release accepted task queue", { sessionName: name, error });
      });
    }
  }

  wakeStreamingSessionIfDeliverable(sessionName: string): void {
    wakeRuntimeSessionIfDeliverable(sessionName, this.streamingSessions);
  }

  async handlePrompt(
    sessionName: string,
    prompt: RuntimeLaunchPrompt,
    supplement?: string,
    defer?: () => DeferredPromptDelivery,
  ): Promise<void> {
    assertRecoveryTarget(prompt, sessionName, this.streamingSessions.get(sessionName)?.sessionKey);
    const key = sessionKeyForWork(sessionName);
    // A host receipt survives pause. No wire field can attest inheritance.
    if (prompt[restartContact]) {
      if (!matchesReleasedContact(key, prompt)) throw new ReleasedContactRejected("Stale released contact");
    } else if (!prompt[inheritedContact]?.pendingId && prompt._inheritedTaskBarrierTaskId !== undefined) {
      prompt = { ...prompt };
      delete prompt._inheritedTaskBarrierTaskId;
    }
    prompt = narrowClosedRestart(key, prompt);
    if (!admitAutomationInput(key, prompt, "intake")) return;
    const run = runAtKey(key);
    if (run?.status === "open" && !humanInput(prompt)) prompt = { ...prompt, _automationChildRunId: run.id };
    if (supplement)
      prompt = {
        ...prompt,
        [retainedSupplement]: true,
        [bootstrapBinding]: { original: prompt, dependency: supplement },
      };
    this.reconcileBeforeArrival(sessionName);
    if (this.credentialWaiter.has(sessionName)) this.dropCancelledCredentialBootstrap(sessionName);
    // An owner claim code a person sends in a direct message is read here, before any agent
    // or debounce sees it (spec permissions/owner-claim). Everything else goes on untouched.
    if (this.takeOwnerClaim(sessionName, prompt)) return;
    if (holdPausedInput(sessionKeyForWork(sessionName), prompt, { admitted: true })) return;
    // A credential wait released from a pause past its deadline never runs: the release consumes it, the person gets
    // the expiry notice once and an emptied restart gives its report back (B25, Codex 80a90e0).
    if (this.expireReleasedCredentialWait(sessionName, prompt)) return;
    // From here on every start check judges it again by the same rule: a release that crosses the deadline while it is
    // admitted, planned, reserved or prepared refuses before any delivery and the next release settles it (B25 of
    // b3b94e5).
    const releasedTarget = prompt[recoveryTarget];
    if (releasedTarget && prompt._workOriginal?.credentialDeadline !== undefined && !releasedTarget.expired) {
      const released = prompt;
      releasedTarget.expired = () => this.releasedWaitDue(sessionName, released);
    }
    const routerConfig = configStore.getConfig();
    const sessionEntry = getSessionByName(sessionName);
    assertThreadAttentionSession(prompt, sessionEntry);
    // Every prompt a producer publishes comes through here. A trigger's own
    // session runs that trigger's fires and nothing else, so no relay, task
    // report, cron run, hook action or chat message becomes a turn there.
    // The session as stored and the one a runtime still living under this
    // name was started for: neither may be an own session this prompt is not
    // for. With neither left the name itself says it, since an own session
    // goes by its key.
    const targetSession = sessionEntry ?? getSession(sessionName);
    const liveSessionKey = this.streamingSessions.get(sessionName)?.sessionKey;
    if (!targetSession) this.checkRenamedHandle(sessionName);
    const targetKeys = targetSession || liveSessionKey ? [targetSession?.sessionKey, liveSessionKey] : [sessionName];
    const refusedKey = targetKeys.find((key) => key && !triggerOwnSessionAdmitsPrompt(key, prompt));
    if (refusedKey) {
      if (prompt._decisionDeliveryId) throw new DecisionDispatchRejectedError();
      if (prompt._taskAssignmentId || prompt._taskAssigneeInput)
        throw new Error("Task assignment session runs a trigger's fires only");
      if (isThreadAttentionPrompt(prompt)) throw new Error("Thread attention session runs a trigger's fires only");
      reportRuntimePromptIntakeFailure({
        sessionName,
        prompt,
        reason: "trigger_own_session",
        stage: "dispatch",
        instanceId: this.options.instanceId,
        safeEmit: this.options.safeEmit,
        details: { sessionKey: refusedKey },
      });
      return;
    }
    const agentId = prompt._agentId ?? sessionEntry?.agentId ?? routerConfig.defaultAgent;
    if (prompt._daemonRestartResume && !routerConfig.agents[agentId]) {
      // A default-to-default change can precede the missing-agent refusal. Use only the stored launch binding.
      const wake = prompt._daemonRestartResume;
      if (!wake.noticeOnly && sessionEntry && restartDestinationMatches(sessionName, prompt, sessionEntry)) {
        const snapshot = dbGetDaemonRestartSessionSnapshot(wake.restartEpoch, sessionEntry.sessionKey);
        if (retainReassignedSnapshot(wake.restartEpoch, sessionEntry.sessionKey, snapshot?.metadata)) return;
      }
      throw new Error("Restart agent unavailable");
    }
    const agent =
      routerConfig.agents[agentId] ??
      (prompt._decisionDeliveryId ||
      prompt._taskAssignmentId ||
      prompt._taskAssigneeInput ||
      isThreadAttentionPrompt(prompt)
        ? undefined
        : routerConfig.agents[routerConfig.defaultAgent]);
    if (!agent) {
      if (prompt._decisionDeliveryId) throw new DecisionDispatchRejectedError();
      if (prompt._taskAssignmentId || prompt._taskAssigneeInput)
        throw new Error("Task assignment agent is unavailable");
      if (isThreadAttentionPrompt(prompt)) throw new Error("Thread attention agent is unavailable");
      this.reportPromptIntakeFailure(sessionName, prompt, agentId);
      if (isReleasedContact(prompt)) throw new ReleasedContactRejected("no_agent");
      return;
    }

    this.detachStaleDebounce(sessionName);
    if (defer && liveSessionKey && targetSession && targetSession.sessionKey !== liveSessionKey)
      throw new Error("Live runtime belongs to another session");

    if (prompt._skipTurn) {
      const input = prompt[bootstrapBinding];
      if (input) {
        prompt = this.bindBootstrapInput(sessionName, prompt, input);
        prompt[bootstrapBinding]?.validate?.();
      }
      this.holdSkipTurnMessage(sessionName, prompt, sessionEntry, agent.id);
      return;
    }

    const isGroup = sessionEntry?.chatType === "group" || sessionName.includes(":group:");
    const debounceMs = isGroup && agent?.groupDebounceMs ? agent.groupDebounceMs : agent?.debounceMs;
    log.debug("handlePrompt", { sessionName, agentId, debounceMs, isGroup });

    // Only live deliveries with a pending receipt may enter the timer.
    // Inbox and pause replays must report the actual outcome to their owner.
    if (
      !prompt._decisionDeliveryId &&
      !prompt._taskAssignmentId &&
      !prompt._taskAssigneeInput &&
      !prompt._daemonRestartResume &&
      !isBootstrap(prompt) &&
      !prompt[retainedSupplement] &&
      !isReleasedContact(prompt) &&
      !prompt[bootstrapBinding] &&
      !isThreadAttentionPrompt(prompt) &&
      // A returned restart report goes straight to the admission that checks its origin: a timer keyed only by the
      // name would carry it to whoever owns the name when it fires or when the daemon stops (B29).
      !prompt._backgroundTask?.originSessionKey &&
      !isThreadWaitBlockedEventPrompt(prompt) &&
      defer &&
      debounceMs &&
      debounceMs > 0 &&
      this.streamingSessions.has(sessionName)
    ) {
      this.handlePromptWithDebounce(sessionName, prompt, debounceMs, defer());
      return;
    }

    await this.handlePromptImmediate(sessionName, prompt);
  }

  private detachStaleDebounce(name: string): void {
    const pending = this.debounceStates.get(name);
    if (!pending) return;
    const first = pending.deliveries.values().next().value;
    if (!first || ownsWaitingDebounce(first.receipt, name)) return;
    clearTimeout(pending.timer);
    this.debounceStates.delete(name);
    for (const [prompt, delivery] of pending.deliveries) {
      void delivery.reject(new Error("Debounce target changed"), prompt);
    }
  }

  stopPausedWork(keys: string[]): void {
    for (const key of keys) {
      if (!hasPausedWork(key)) continue;
      const name = getSession(key)?.name ?? key;
      this.detachStaleDebounce(name);
      const debounce = this.debounceStates.get(name);
      if (debounce) {
        debounce.messages = debounce.messages.filter((prompt) => {
          if (!holdPausedInput(key, prompt, { admitted: true, receipt: prompt._workReceipt })) return true;
          debounce.deliveries.get(prompt)?.accept();
          debounce.deliveries.delete(prompt);
          return false;
        });
        if (!debounce.messages.length) {
          clearTimeout(debounce.timer);
          this.debounceStates.delete(name);
        }
      }
      const deferred = this.deferredAfterTaskStarts.get(name);
      this.retainReassignedStash(name);
      const stash = this.stashedMessages.get(name);
      const session = this.streamingSessions.get(name);
      const live = session && !session.done && !session.starting ? session : undefined;
      if (!deferred && !stash && !live) continue;
      const awaitingApproval = live && turnHasOpenApprovalRequest(name, live);
      const current = new Set(live?.currentTurnPendingIds);
      // Copies of one restart can occupy different queues. Publish the new
      // arrays only after every claim and paused row has committed together.
      const transferQueues = () => {
        const keep = (message: RuntimeUserMessage) => !holdPausedAtom(key, message, stashedAttempted(message));
        const starts = deferred?.flatMap((start) => {
          if (!start.restartMessages) return holdPausedInput(key, start.prompt, { admitted: true }) ? [] : [start];
          const kept = start.restartMessages.filter(keep);
          return kept.length ? [{ ...start, restartMessages: kept }] : [];
        });
        const stashed = stash?.filter(keep);
        let stopsCurrent = false;
        const pending = live?.pendingMessages.filter((message) => {
          const attempted = !!message.pendingId && current.has(message.pendingId);
          if (attempted && awaitingApproval) return true;
          const held = holdPausedAtom(key, message, attempted && live.currentTurnHandedOff !== false);
          if (attempted && held) stopsCurrent = true;
          return !held;
        });
        const interrupt = live?.turnActive && !awaitingApproval && stopsCurrent;
        if (interrupt && pending)
          scheduleWorkSuccessors(key, pending, live.currentTurnHandedOff !== false ? current : undefined);
        return { starts, stashed, pending, interrupt };
      };
      const { starts, stashed, pending, interrupt } = getDb().transaction(transferQueues).immediate();
      if (starts?.length) this.deferredAfterTaskStarts.set(name, starts);
      else this.deferredAfterTaskStarts.delete(name);
      if (stashed?.length) this.stashedMessages.set(name, stashed);
      else this.stashedMessages.delete(name);
      if (live && pending) {
        live.pendingMessages = interrupt ? [] : pending;
        if (interrupt)
          this.abortSession({ sessionKey: key, sessionName: name }, { reason: "user_interrupt", source: "work_pause" });
      }
    }
  }

  private takeOwnerClaim(sessionName: string, prompt: RuntimeLaunchPrompt): boolean {
    const intake = interceptOwnerClaimPrompt(prompt, {
      now: Date.now,
      emit: (topic, data) => this.options.safeEmit(topic, data),
    });
    if (!intake.handled) return false;
    this.options
      .safeEmit(`ravi.session.${sessionName}.response`, {
        response: intake.reply,
        target: intake.target,
        _emitId: Math.random().toString(36).slice(2, 8),
        _instanceId: this.options.instanceId,
        _pid: process.pid,
        _v: 2,
      })
      .catch((error) => {
        log.warn("Failed to answer an owner claim", { sessionName, error });
      });
    return true;
  }

  handlePromptWithDebounce(
    sessionName: string,
    prompt: RuntimeLaunchPrompt,
    debounceMs: number,
    delivery?: DeferredPromptDelivery,
  ): void {
    const existing = this.debounceStates.get(sessionName);

    if (existing) {
      log.debug("Debounce: adding message", { sessionName, count: existing.messages.length + 1 });
      clearTimeout(existing.timer);
      existing.messages.push(prompt);
      if (delivery) existing.deliveries.set(prompt, delivery);
      existing.timer = this.scheduleDebounceFlush(sessionName, debounceMs);
    } else {
      log.debug("Debounce: starting", { sessionName, debounceMs });
      const state: DebounceState = {
        deliveries: new Map(delivery ? [[prompt, delivery]] : []),
        messages: [prompt],
        timer: this.scheduleDebounceFlush(sessionName, debounceMs),
        debounceMs,
      };
      this.debounceStates.set(sessionName, state);
    }
  }

  private scheduleDebounceFlush(sessionName: string, debounceMs: number): ReturnType<typeof setTimeout> {
    return setTimeout(() => {
      this.flushDebounce(sessionName).catch((error) => {
        log.error("Debounce flush failed", { sessionName, error });
      });
    }, debounceMs);
  }

  async flushDebounce(sessionName: string): Promise<void> {
    const state = this.debounceStates.get(sessionName);
    if (!state) return;

    const timer = state.timer;
    const flush = async () => {
      // A later arrival may have reset the timer while this flush waited in the lane.
      if (this.debounceStates.get(sessionName) !== state || timer !== state.timer) return;
      this.debounceStates.delete(sessionName);
      clearTimeout(timer);
      // Group by execution as well as sender. Each batch rechecks admission
      // inside its delivery lane so a failed lookup still settles its receipt.
      const batches = groupDebouncedRuntimePrompts(state.messages);
      log.info("Debounce: flushing", { sessionName, messageCount: state.messages.length, batchCount: batches.length });
      for (const batch of batches) {
        const owner = state.deliveries.get(batch[0]!);
        try {
          const combined = combineDebounceBatch(batch);
          const run = () => this.handlePromptImmediate(sessionName, combined);
          if (owner)
            await owner.admit(
              combined,
              run,
              batch.map((message) => state.deliveries.get(message)!.receipt),
            );
          else await run();
        } catch (error) {
          if (!owner) throw error;
          // Each original receipt must settle independently, even on a
          // write failure. Never abandon the later incompatible batches.
          // Each rejection commits synchronously before its first notification await.
          await Promise.all(batch.map((message) => state.deliveries.get(message)?.reject(error, message)));
          continue;
        }
        for (const message of batch) state.deliveries.get(message)?.accept();
      }
    };
    const delivery = state.deliveries.values().next().value;
    return delivery ? delivery.inLane(flush) : flush();
  }

  private assertThreadAttentionRuntime(
    sessionName: string,
    prompt: RuntimeLaunchPrompt,
    live = this.streamingSessions.get(sessionName),
  ): void {
    if (!isThreadAttentionPrompt(prompt)) return;
    assertThreadAttentionSession(prompt, getSessionByName(sessionName));
    if (!prompt._agentId || !configStore.getConfig().agents[prompt._agentId]) {
      throw new Error("Thread attention agent is unavailable");
    }
    if (live && !live.done) {
      // Names are reusable; only the key captured when this handle launched
      // proves that a queued/steered return reaches its intended parent.
      assertThreadAttentionSession(prompt, live);
    } else if (this.pendingStartSessions.has(sessionName) || this.startingSessions.has(sessionName)) {
      throw new Error("Thread attention runtime identity is unavailable before admission");
    }
  }

  // A delivery may reach intake after the route was renamed. A free
  // former name cannot retire the handle still running for its original key.
  private checkRenamedHandle(name: string): void {
    const live = this.streamingSessions.get(name);
    if (!live || live.sessionCreatedAt === undefined) return;
    const current = getSession(live.sessionKey);
    if (current?.createdAt === live.sessionCreatedAt && (current.name ?? current.sessionKey) !== name)
      throw new RecoveryTargetChanged();
  }

  async handlePromptImmediate(
    sessionName: string,
    prompt: RuntimeLaunchPrompt,
    sessionKeyOverride?: string,
    deferredRestartMessages?: RuntimeUserMessage[],
  ): Promise<void> {
    const consumedNotes: { index: number; note: HeldNote }[] = [];
    const binding =
      prompt[recoveryTarget] ??
      (sessionKeyOverride
        ? getSession(sessionKeyOverride)
        : (getSessionByName(sessionName) ?? getSession(sessionName)));
    const target = binding ? noteOwnerFor(binding) : undefined;
    try {
      await this.dispatchImmediate(
        sessionName,
        prompt,
        consumedNotes,
        target,
        sessionKeyOverride,
        deferredRestartMessages,
      );
    } catch (error) {
      if (error instanceof RecoveryTargetChanged) this.restoreNotes(sessionName, target, consumedNotes);
      throw error;
    }
  }

  private restoreNotes(name: string, target: StartTarget | undefined, consumed: { index: number; note: HeldNote }[]) {
    if (!consumed.length || (target && getSession(target.sessionKey)?.createdAt !== target.createdAt)) return;
    const held = [...(this.heldSkipTurnMessages.get(name, target) ?? [])];
    for (const { index, note } of consumed.splice(0)) held.splice(index, 0, note);
    this.heldSkipTurnMessages.set(
      name,
      held.filter(
        (note) =>
          typeof note === "string" ||
          (isCurrentBootstrapInput({ launchPrompt: note }) &&
            (!note[heldNoteId] || isHeldNoteAvailable(note[heldNoteId]))),
      ),
      target,
    );
  }

  private async dispatchImmediate(
    sessionName: string,
    prompt: RuntimeLaunchPrompt,
    consumedNotes: { index: number; note: HeldNote }[],
    noteOwner: NoteOwner | undefined,
    sessionKeyOverride?: string,
    deferredRestartMessages?: RuntimeUserMessage[],
  ): Promise<void> {
    assertRecoveryTarget(prompt, sessionName, this.streamingSessions.get(sessionName)?.sessionKey);
    if (this.refuseForeignRestartReport(sessionName, prompt)) return;
    const admissionKey = sessionKeyOverride ?? sessionKeyForWork(sessionName);
    prompt = narrowClosedRestart(admissionKey, prompt);
    if (!admitAutomationInput(admissionKey, prompt, "immediate")) return;
    if (!prompt._automationChildRunId && !humanInput(prompt)) {
      const run = runAtKey(admissionKey);
      if (run?.status === "open") prompt = { ...prompt, _automationChildRunId: run.id };
    }
    if (holdPausedInput(sessionKeyOverride ?? sessionKeyForWork(sessionName), prompt, { admitted: true })) return;
    if (!prompt._resumeStashedMessages) {
      this.runtimeRecoveryRestartAttempts.delete(sessionName);
    }
    const routerConfig = configStore.getConfig();
    let sessionEntry = sessionKeyOverride
      ? getSession(sessionKeyOverride)
      : (getSessionByName(sessionName) ?? getSession(sessionName));
    assertThreadAttentionSession(prompt, sessionEntry);
    const canonicalSessionKey = sessionEntry?.sessionKey ?? sessionKeyOverride;
    let existing = this.streamingSessions.get(sessionName);
    this.assertThreadAttentionRuntime(sessionName, prompt, existing);
    if (!sessionEntry && existing) this.checkRenamedHandle(sessionName);
    // A late bootstrap must not ride a sibling's active turn past a recorded cancellation.
    if (
      !prompt._resumeStashedMessages &&
      (existing || this.startingSessions.has(sessionName) || this.pendingStartSessions.has(sessionName)) &&
      this.reviewAttempt(sessionName, prompt)?.terminal
    )
      return;
    let daemonRestartMessages: RuntimeUserMessage[] | undefined;
    if (prompt._daemonRestartResume) {
      if (!restartDestinationMatches(sessionName, prompt, sessionEntry)) return;
      const preparedRestart = deferredRestartMessages
        ? { prompt, messages: deferredRestartMessages }
        : this.prepareDaemonRestartResumePrompt(sessionName, prompt, sessionEntry);
      if (!preparedRestart) {
        log.warn("Skipping restart event without eligible work or a live notice reservation", {
          sessionName,
          restartEpoch: prompt._daemonRestartResume.restartEpoch,
        });
        return;
      }
      prompt = preparedRestart.prompt;
      daemonRestartMessages = preparedRestart.messages;
      // A cold start hands these exact atoms to the launcher. A live session
      // keeps ownership with the transport until one of its enqueue paths
      // appends them, so an ACK retry cannot enqueue them twice.
      if (!existing || existing.done) this.restartQueues.set(prompt._daemonRestartResume!, daemonRestartMessages);
    }
    // Keep ownership with the transport until admission. Both live enqueue
    // paths append the actual atoms when waking the adapter. A replacement
    // start takes them here, after planning, just like a cold start.
    const startWithStagedInputs = async (retainReleasedSlot: boolean) => {
      if (!acceptsRunInput(sessionKeyForWork(sessionName), prompt)) {
        // A stale replacement cannot inherit the released slot. A contact
        // re-enters planning and reserves normally, like any other arrival.
        if (retainReleasedSlot) this.drainPendingStarts();
        return resumeContactAfterClose();
      }
      const coldInputs = daemonRestartMessages;
      // Cold inputs are staged in the stash with their owner binding. Only the
      // matching owner can take them (matchesRestoredOwner), so a reused name never
      // inherits them.
      if (!coldInputs) return this.startStreamingSession(sessionName, prompt, { retainReleasedSlot });
      const previousLength = this.stashedMessages.get(sessionName)?.length ?? 0;
      const queued = appendUniqueRuntimeMessagesToStash(sessionName, coldInputs, this.stashedMessages);
      const staged = new Set(queued.slice(previousLength));
      // A pre-admission throw can also come from the launcher after a
      // successful reservation. Never undo a handoff, a hold, or other work.
      const unstage = () => {
        const live = this.streamingSessions.get(sessionName);
        if (
          staged.size &&
          (!live || live.done) &&
          !this.credentialWaiter.has(sessionName) &&
          !this.startingSessions.has(sessionName) &&
          !this.pendingStartSessions.has(sessionName)
        ) {
          const remaining = this.stashedMessages.get(sessionName)?.filter((message) => !staged.has(message));
          if (remaining?.length) this.stashedMessages.set(sessionName, remaining);
          else this.stashedMessages.delete(sessionName);
        }
      };
      const restart = prompt._daemonRestartResume;
      if (restart) this.refusedRestarts.delete(restart);
      try {
        await this.startStreamingSession(sessionName, prompt, { retainReleasedSlot });
      } catch (error) {
        unstage();
        throw error;
      }
      // A withdrawn or reassigned restart leaves its atoms with the transport.
      if (restart && this.refusedRestarts.has(restart)) unstage();
    };
    if (!prompt._resumeStashedMessages) {
      const input =
        prompt[bootstrapBinding] ??
        (isBootstrap(prompt) &&
        this.options.bootstrapState?.(canonicalSessionKey ?? sessionName, prompt) !== "unrelated"
          ? { original: prompt }
          : undefined);
      if (input && this.options.bootstrapState) prompt = this.bindBootstrapInput(sessionName, prompt, input);
      prompt = withSessionSurfaceHint(prompt);
    }
    const inheritedTaskBarrierTaskId = resolveInheritedTaskBindingTaskId({
      sessionName,
      prompt,
      liveTaskBarrierTaskId: existing && !existing.done ? existing.currentTaskBarrierTaskId : undefined,
    });
    if (inheritedTaskBarrierTaskId) {
      log.info("Prompt inherits the session's active task binding", {
        sessionName,
        taskBarrierTaskId: inheritedTaskBarrierTaskId,
      });
      prompt = {
        ...prompt,
        taskBarrierTaskId: inheritedTaskBarrierTaskId,
        _inheritedTaskBarrierTaskId: inheritedTaskBarrierTaskId,
      };
      // Only this assignment can attest a live contact. Transport admission
      // alone can precede the dispatcher and does not establish inheritance.
      if (!prompt[restartContact] && humanInput(prompt)) {
        const run = runAtKey(admissionKey);
        if (run && run.surface !== "headless") {
          prompt[inheritedContact] = {
            key: admissionKey,
            runId: run.id,
            contactId: prompt.source?.contactId,
            taskId: inheritedTaskBarrierTaskId,
          };
        }
      }
    }
    if (classifyRuntimeSessionStartLane(sessionName, prompt) === "interactive") {
      this.dropQueuedObserverPendingStarts();
    }
    const agentId = prompt._agentId ?? sessionEntry?.agentId ?? routerConfig.defaultAgent;
    if (prompt._daemonRestartResume && !routerConfig.agents[agentId]) throw new Error("Restart agent unavailable");
    const agent =
      routerConfig.agents[agentId] ??
      (prompt._decisionDeliveryId ||
      prompt._taskAssignmentId ||
      prompt._taskAssigneeInput ||
      isThreadAttentionPrompt(prompt)
        ? undefined
        : routerConfig.agents[routerConfig.defaultAgent]);
    if (!agent) {
      if (prompt._decisionDeliveryId) throw new DecisionDispatchRejectedError();
      if (prompt._taskAssignmentId || prompt._taskAssigneeInput)
        throw new Error("Task assignment agent is unavailable");
      if (isThreadAttentionPrompt(prompt)) throw new Error("Thread attention agent is unavailable");
      this.reportPromptIntakeFailure(sessionName, prompt, agentId);
      if (isReleasedContact(prompt)) throw new ReleasedContactRejected("no_agent");
      return;
    }
    const restoreConsumedNotes = () => this.restoreNotes(sessionName, noteOwner, consumedNotes);
    // A retry receives the original transport prompt. Restore only inputs
    // consumed by this invocation, including when model selection re-enters it.
    let consumedBootstrap: RuntimeLaunchPrompt | undefined;
    const restoreOnCapacityRefusal = (error: unknown): never => {
      if (error instanceof RuntimeStartCapacityError) {
        restoreConsumedNotes();
        if (consumedBootstrap && !this.deferredBootstraps.has(sessionName)) {
          this.deferredBootstraps.set(sessionName, consumedBootstrap);
        }
      }
      throw error;
    };
    const startForPrompt = (retainReleasedSlot: boolean) =>
      startWithStagedInputs(retainReleasedSlot).catch((error) => restoreOnCapacityRefusal(error));
    // A mixed wake can lose its producer while admission awaits a plan.
    // The transport still owns the wake. Await the independent contact's
    // admission (or propagate its failure) before returning to the consumer.
    const resumeContactAfterClose = async (): Promise<void> => {
      restoreConsumedNotes();
      consumedNotes.length = 0;
      if (isReleasedContact(prompt)) throw new ReleasedContactRejected("Contact refused after planning");
      const key = sessionKeyForWork(sessionName);
      if (!prompt._daemonRestartResume || key !== admissionKey) return;
      const wake = narrowClosedRestart(key, prompt);
      if (wake === prompt) return;
      if (!deferredRestartMessages) return this.handlePromptImmediate(sessionName, wake, key);
      const next = refreshDeferredRestart(key, prompt, deferredRestartMessages);
      if (next) await this.handlePromptImmediate(sessionName, next.prompt, key, next.messages);
    };
    // A bound job can expire after queueing and before adapter pull.
    // Keep independent notes for a turn that can outlive that producer.
    if (
      (prompt._automationChildRunId === undefined || !prompt._jobOutcome) &&
      (!sessionEntry || sessionEntry.agentId === agentId) &&
      (!noteOwner || (noteOwner.agentId === agentId && noteOwner.executorId === agent.id))
    ) {
      prompt = this.consumeHeldSkipTurnMessages(sessionName, prompt, consumedNotes, noteOwner);
    }
    // After held `!!` text joins the turn, so the Knowledge line sits right
    // under the surface hint, above everything the model reads this turn.
    prompt = withKnowledgePreamble(prompt, { agentId: agent.id, sessionName });
    // Who reads the answer is decided here, never by a producer: the operator alone, in their own
    // direct chat or the terminal, sees a failed turn's cause (spec quality/error-contract).
    prompt = withOperatorPrivateReader(prompt, { agentId: agent.id, sessionName });
    // The apps whose prompt hook is on for this agent put their blocks under the Knowledge line (spec apps/hooks).
    // It never throws. Only a turn with a hook on yields here, and then the live runtime is read again: it may have
    // changed while the apps answered. A restart replay does not run the apps again: its restored texts were fenced
    // in prepareDaemonRestartResumePrompt.
    if (!prompt._daemonRestartResume && appPromptHooksOn(agent.id)) {
      prompt = await withAppPromptHooks(prompt, {
        agentId: agent.id,
        sessionName,
        // Only a live runtime has read the earlier blocks; a start or a cold resume sends them whole. Read after the
        // apps answered, so a runtime replaced while they ran is the one that counts.
        continuity: () => appHookContinuityOf(this.streamingSessions.get(sessionName)),
      });
      if (!acceptsRunInput(sessionKeyForWork(sessionName), prompt)) return resumeContactAfterClose();
      existing = this.streamingSessions.get(sessionName);
    }
    prompt[bootstrapBinding]?.validate?.();
    assertRecoveryTarget(prompt, sessionName, existing?.sessionKey);
    const sessionRuntimeProviderOverride =
      prompt._observation && prompt._runtimeProviderId ? undefined : sessionEntry?.runtimeProviderOverride;
    let modelBrokerPlan: RuntimeModelBrokerPlan | undefined;
    // A newer clear is intent too, even though its override is null. Unchanged
    // last-used/default differences alone must not replace a live launch.
    const resolveSelectedProvider = (): RuntimeProviderId =>
      modelBrokerPlan?.lease.runtimeProvider ??
      resolveRequestedRuntimeProvider({
        observationProviderId: prompt._observation && prompt._runtimeProviderId ? prompt._runtimeProviderId : undefined,
        sessionProviderOverride: sessionEntry?.runtimeProviderOverride,
        lastUsedProvider: sessionEntry?.runtimeProvider,
        restartSnapshotProvider: prompt._daemonRestartResume?.runtimeProvider,
        agent,
      }).value;
    let requestedProvider = resolveSelectedProvider();
    const refreshProviderSelection = () => {
      sessionEntry = canonicalSessionKey
        ? getSession(canonicalSessionKey)
        : (getSessionByName(sessionName) ?? getSession(sessionName));
      if (isThreadAttentionPrompt(prompt)) {
        sessionEntry = getSessionByName(sessionName);
        assertThreadAttentionSession(prompt, sessionEntry);
        this.assertThreadAttentionRuntime(sessionName, prompt);
      }
      if (prompt._daemonRestartResume) this.assertRestartRuntime(sessionName, prompt);
      requestedProvider = resolveSelectedProvider();
    };
    const agentChanged = (live: RuntimeHostStreamingSession) =>
      live.agentId !== agent.id ||
      (live.sessionAgentId !== undefined &&
        (live.sessionAgentId !== agentId || live.sessionAgentId !== sessionEntry?.agentId));
    const shouldDeferSavedProviderChange = (live: RuntimeHostStreamingSession): boolean => {
      const barrier = getRuntimePromptDeliveryBarrier(prompt);
      // Saved configuration changes the next provider turn. Preserve the exact
      // successor atom behind its barrier while the current turn is generating.
      // That includes after_tool (the default for channel messages): an
      // ordinary inbound must not retire a working turn just because a saved
      // provider change is pending. immediate_interrupt and an explicit session
      // override still switch mid-turn.
      return (
        !live.done &&
        !agentChanged(live) &&
        !modelBrokerPlan &&
        !prompt._runtimeProviderId &&
        (sessionEntry?.runtimeProviderConfigRevision ?? 0) !== (live.runtimeProviderConfigRevision ?? 0) &&
        requestedProvider !== live.queryHandle.provider &&
        live.turnActive &&
        live.currentCrashRecoveryTerminal?.status !== "complete" &&
        (barrier === "after_response" ||
          barrier === "after_task" ||
          // An explicit session override still switches at the next tool
          // boundary; only agent-level or cleared configuration waits.
          (barrier === "after_tool" && !sessionEntry?.runtimeProviderOverride?.trim()))
      );
    };
    let statelessRetired = false;
    // A delivery already waiting for this observer goes first: a later one queues behind it, even if
    // the observer turn just ended and the waiting one has not been released yet.
    if (prompt._observation?.memory === "none" && this.statelessObservationWaits.has(sessionName)) {
      this.deferStatelessObservation(sessionName, prompt, canonicalSessionKey);
      return;
    }
    // A stateless observer delivery never joins a live conversation: an idle observer runtime is
    // retired first; a busy one finishes its turn (the delivery's after_response barrier) and the
    // delivery waits for it, then retires it.
    if (existing && !existing.done && prompt._observation?.memory === "none") {
      if (runtimeSessionIsServing(existing)) {
        this.deferStatelessObservation(sessionName, prompt, canonicalSessionKey);
        return;
      }
      log.info("Streaming: retiring observer runtime for a stateless delivery", { sessionName });
      shutdownRuntimeStreamingSession(existing, "stateless_observation");
      if (this.streamingSessions.get(sessionName) === existing) {
        this.releaseRuntimeSessionSlot(sessionName, { drainPendingStarts: false });
        statelessRetired = true;
      }
      existing = this.streamingSessions.get(sessionName);
    }

    // Ordinary after_response input normally goes straight to the live
    // queue. An idle handle on a rejected account must reach preflight too.
    // This first read grants no authority to retire anything after the await.
    const idleQuotaSlot = (live: RuntimeHostStreamingSession) => {
      const slot = live.currentRuntimeCredential;
      if (
        !slot ||
        slot.authMethod === "model-broker" ||
        !sessionEntry ||
        sessionEntry.sessionKey !== live.sessionKey ||
        sessionEntry.agentId !== live.agentId ||
        live.agentId !== agent.id ||
        live.queryHandle.provider !== requestedProvider ||
        !this.isIdleHandle(sessionName, live) ||
        live.pendingAbort ||
        live.currentTurnPendingIds?.length ||
        live.currentCrashRecoveryAttemptId ||
        !activeQuotaWindow(slot.credentialId) ||
        turnHasOpenApprovalRequest(sessionName, live)
      )
        return;
      return slot;
    };
    if (
      existing &&
      (shouldDeferSavedProviderChange(existing) ||
        (!agentChanged(existing) &&
          !idleQuotaSlot(existing) &&
          shouldQueuePromptOnLiveSession(sessionName, existing, prompt, agent.id, sessionRuntimeProviderOverride, {
            provider: requestedProvider,
            revision: sessionEntry?.runtimeProviderConfigRevision ?? 0,
          })))
    ) {
      await this.enqueuePromptOnLiveSession(sessionName, existing, prompt, {
        sessionEntry: sessionEntry ?? undefined,
        agentId: sessionEntry?.agentId ?? agent.id,
        daemonRestartMessages,
      });
      return;
    }
    const modelBrokerTurnId = prompt._modelBrokerTurnId ?? createSessionTraceTurnId();
    try {
      modelBrokerPlan = await planRuntimeModelBrokerRoute({
        agent,
        sessionKey: sessionEntry?.sessionKey ?? sessionName,
        turnId: modelBrokerTurnId,
        globalRequiredSetting: dbGetSetting(MODEL_BROKER_REQUIRED_SETTING) ?? undefined,
      });
    } catch (error) {
      restoreConsumedNotes();
      const recoverable = prompt._workReceipt || prompt[recoveryTarget];
      if (recoverable && !(error instanceof RuntimeStartCapacityError)) throw new RuntimePlanningFailure(error);
      throw error;
    }
    // Planning crosses the session lane. Do not push into the new owner of a reused name.
    assertRecoveryTarget(prompt, sessionName, this.streamingSessions.get(sessionName)?.sessionKey);
    if (!acceptsRunInput(sessionKeyForWork(sessionName), prompt)) return resumeContactAfterClose();
    if (modelBrokerPlan && prompt._modelBrokerTurnId !== modelBrokerTurnId) {
      prompt = { ...prompt, _modelBrokerTurnId: modelBrokerTurnId };
    }
    if (holdPausedInput(canonicalSessionKey ?? sessionName, prompt, { admitted: true })) return;
    // Preflight can yield while explicit provider configuration changes.
    // The broker lease and observation override retain their higher priority.
    refreshProviderSelection();
    prompt[bootstrapBinding]?.validate?.();
    existing = this.streamingSessions.get(sessionName);
    if (
      prompt._daemonRestartResume &&
      existing &&
      !existing.done &&
      daemonRestartMessages &&
      this.restartQueues.has(prompt._daemonRestartResume)
    ) {
      if (!this.confirmRestart(sessionName, prompt)) return;
      appendUniqueRuntimeMessages(existing.pendingMessages, daemonRestartMessages);
      this.restartQueues.delete(prompt._daemonRestartResume);
    }
    let retainReleasedSlot = statelessRetired;

    if (existing && !existing.done) {
      if (shouldDeferSavedProviderChange(existing)) {
        await this.enqueuePromptOnLiveSession(sessionName, existing, prompt, {
          sessionEntry: sessionEntry ?? undefined,
          agentId: sessionEntry?.agentId ?? agent.id,
          daemonRestartMessages,
        });
        return;
      }
      const retireForRuntimeIdentityChange = (live: RuntimeHostStreamingSession): boolean => {
        if (this.streamingSessions.get(sessionName) !== live || live.done) return false;
        if (!sessionEntry) this.checkRenamedHandle(sessionName);
        const reassigned = agentChanged(live);
        let restartReason = reassigned ? "agent_change" : "provider_change";
        if (!reassigned && live.queryHandle.provider === requestedProvider) {
          // A sibling session can use up a shared account. Retire only a fully
          // idle handle; active input, approvals and in-flight tools keep ownership.
          const slot = idleQuotaSlot(live);
          if (!slot || modelBrokerPlan) return false;
          const owner = {
            sessionKey: live.sessionKey,
            agentId: live.agentId,
            runtimeProvider: requestedProvider,
            model: live.currentModel,
          };
          if (!beginQuotaEpisode(owner, slot.credentialId)) return false;
          restartReason = "runtime_credential_limit";
        }
        log.info("Streaming: restarting session after runtime identity change", {
          sessionName,
          reason: restartReason,
          activeAgentId: live.agentId,
          requestedAgentId: agent.id,
          activeProvider: live.queryHandle.provider,
          requestedProvider,
          queueSize: live.pendingMessages.length,
        });

        if (reassigned) {
          this.retainReassignedQueue(live);
        } else if (live.pendingMessages.length > 0) {
          stashPendingRuntimeMessages(sessionName, live, this.stashedMessages, {
            crashRecovery: this.options.crashRecovery,
          });
        }

        recordRuntimeTraceEvent({
          sessionKey: sessionEntry?.sessionKey ?? sessionName,
          sessionName,
          agentId: live.agentId,
          runId: live.traceRunId,
          turnId: live.currentTraceTurnId,
          provider: live.queryHandle.provider,
          model: live.currentModel,
          eventType: "dispatch.restart_requested",
          eventGroup: "dispatch",
          status: "requested",
          source: live.currentSource,
          payloadJson: {
            reason: restartReason,
            activeAgentId: live.agentId,
            requestedAgentId: agent.id,
            activeProvider: live.queryHandle.provider,
            requestedProvider,
          },
        });
        recordStreamingTurnInterruptedTrace(
          this.options.crashRecovery,
          sessionName,
          live,
          restartReason,
          sessionEntry?.sessionKey,
        );
        shutdownRuntimeStreamingSession(live, restartReason);
        if (this.streamingSessions.get(sessionName) === live) {
          this.releaseRuntimeSessionSlot(sessionName, { drainPendingStarts: false });
          retainReleasedSlot = true;
        }
        return true;
      };
      if (!retireForRuntimeIdentityChange(existing)) {
        let requestedRuntime;
        try {
          requestedRuntime = resolveRuntimeForPrompt({
            sessionName,
            prompt,
            session: sessionEntry,
            agent,
            configModel: this.options.getConfigModel(),
          });
        } catch (error) {
          restoreConsumedNotes();
          if ((prompt._workReceipt || prompt[recoveryTarget]) && error instanceof UnusableAgentModelPresetError)
            throw new RuntimePlanningFailure(error);
          throw error;
        }
        const requestedModel =
          modelBrokerPlan?.lease.model ?? requestedRuntime.options.model ?? this.options.getConfigModel();
        const modelBrokerConfigurationChanged = runtimeModelBrokerConfigurationRequiresRestart(existing, agent);
        const modelBrokerRouteChanged = runtimeModelBrokerRouteRequiresRestart(existing, modelBrokerPlan);
        // Task binding, effort and thinking are per-turn data (see beforeTurnStart in
        // runtime-request-builder.ts): they never relaunch the runtime. Only a model
        // broker credential or route change needs a new provider process.
        if (modelBrokerConfigurationChanged || modelBrokerRouteChanged) {
          log.info("Streaming: restarting session after model broker change", {
            sessionName,
            modelBrokerConfigurationChanged,
            modelBrokerRouteChanged,
          });
          stashPendingRuntimeMessages(sessionName, existing, this.stashedMessages, {
            crashRecovery: this.options.crashRecovery,
          });
          recordRuntimeTraceEvent({
            sessionKey: sessionEntry?.sessionKey ?? sessionName,
            sessionName,
            agentId: existing.agentId,
            runId: existing.traceRunId,
            turnId: existing.currentTraceTurnId,
            provider: existing.queryHandle.provider,
            model: existing.currentModel,
            eventType: "dispatch.restart_requested",
            eventGroup: "dispatch",
            status: "requested",
            source: existing.currentSource,
            payloadJson: {
              reason: "model_broker_change",
              modelBrokerConfigurationChanged,
              modelBrokerRouteChanged,
            },
          });
          recordStreamingTurnInterruptedTrace(
            this.options.crashRecovery,
            sessionName,
            existing,
            "model_broker_change",
            sessionEntry?.sessionKey,
          );
          shutdownRuntimeStreamingSession(existing, "model_broker_change");
          this.releaseRuntimeSessionSlot(sessionName, { drainPendingStarts: false });
          await startForPrompt(true);
          return;
        }
        if (!existing.currentModel) {
          existing.currentModel = requestedModel;
        } else if (existing.currentModel !== requestedModel) {
          const modelStatus = await this.applySessionModelChange(sessionName, requestedModel, {
            drainReleasedSlot: false,
            modelSource: requestedRuntime.sources.model,
            modelPresetId: requestedRuntime.modelPresetId ?? null,
            modelPresetVersion: requestedRuntime.modelPresetVersion ?? null,
            deferRestart: (streaming) => {
              refreshProviderSelection();
              return shouldDeferSavedProviderChange(streaming);
            },
          });
          refreshProviderSelection();
          const afterModelChange = this.streamingSessions.get(sessionName);
          assertRecoveryTarget(prompt, sessionName, afterModelChange?.sessionKey);
          if (modelStatus === "restart-next-turn" && !afterModelChange) {
            await startForPrompt(true);
            return;
          }
          if (afterModelChange !== existing || afterModelChange?.done) {
            // No history has been recorded yet. Re-admit on the replacement
            // instead of retiring or pushing onto the completed handle.
            await this.handlePromptImmediate(sessionName, prompt, canonicalSessionKey, deferredRestartMessages).catch(
              (error) => restoreOnCapacityRefusal(error),
            );
            return;
          }
          if (shouldDeferSavedProviderChange(existing)) {
            await this.enqueuePromptOnLiveSession(sessionName, existing, prompt, {
              sessionEntry: sessionEntry ?? undefined,
              agentId: sessionEntry?.agentId ?? agent.id,
              daemonRestartMessages,
            });
            return;
          }
          if (retireForRuntimeIdentityChange(existing)) {
            await startForPrompt(retainReleasedSlot);
            return;
          }
        }

        log.info("Streaming: pushing message to existing session", { sessionName });
        if (sessionEntry) {
          updateRuntimeSessionMetadata(sessionEntry.sessionKey, prompt);
        }
        const barrier = getRuntimePromptDeliveryBarrier(prompt);
        const recordLiveInput = (live: RuntimeHostStreamingSession) => {
          const messageSource = prompt.source ?? live.currentSource;
          if (!prompt._resumeStashedMessages && !prompt[bootstrapBinding] && !parentWakeReceipt(prompt)) {
            saveMessage(
              sessionName,
              "user",
              resolvePersistedUserText(prompt),
              sessionEntry?.providerSessionId ?? sessionEntry?.sdkSessionId,
              {
                agentId: sessionEntry?.agentId ?? live.agentId,
                channel: messageSource?.channel ?? prompt.context?.channelId,
                accountId: messageSource?.accountId ?? prompt.context?.accountId,
                chatId: messageSource?.chatId ?? prompt.context?.chatId,
                sourceMessageId: messageSource?.sourceMessageId ?? prompt.context?.messageId,
                commands: prompt.commands,
              },
            );
          }
        };
        const nativeSteer = modelBrokerPlan
          ? "fallback"
          : await this.tryNativeRuntimeSteer(
              sessionName,
              existing,
              prompt,
              barrier,
              sessionEntry?.sessionKey,
              recordLiveInput,
            );
        if (nativeSteer === "fallback") {
          assertRecoveryTarget(prompt, sessionName, this.streamingSessions.get(sessionName)?.sessionKey);
          refreshProviderSelection();
          existing = this.streamingSessions.get(sessionName);
          if (
            !existing ||
            existing.done ||
            (!shouldDeferSavedProviderChange(existing) && retireForRuntimeIdentityChange(existing))
          ) {
            if (existing?.done && this.streamingSessions.get(sessionName) === existing) {
              this.releaseRuntimeSessionSlot(sessionName, { drainPendingStarts: false });
            }
            // The old turn never accepted this input. Recheck its original lane and
            // global capacity. The launcher records it once and the queue delivers older inputs first.
            await startForPrompt(false);
            return;
          }
          recordLiveInput(existing);
        }

        if (nativeSteer === "accepted") {
          if (this.streamingSessions.get(sessionName) === existing && !existing.done) {
            try {
              updateRuntimeLiveState(sessionName, {
                activity: "thinking",
                summary: "runtime control accepted",
                agentId: existing.agentId,
                runId: existing.traceRunId,
                provider: existing.queryHandle.provider,
                model: existing.currentModel,
                source: prompt.source ?? existing.currentSource,
              });
            } catch (error) {
              log.warn("Could not update live state after accepted control", { sessionName, error });
            }
          }
          return;
        }

        const queuedMessages = daemonRestartMessages
          ? this.readyForTransfer(sessionName, daemonRestartMessages)
          : [createQueuedRuntimeUserMessage(prompt)];
        if (!queuedMessages.length) return;
        appendToRuntimeQueue(existing, queuedMessages);
        updateRuntimeLiveState(sessionName, {
          activity: "thinking",
          summary: existing.turnActive ? `queued ${existing.pendingMessages.length}` : "prompt queued",
          agentId: existing.agentId,
          runId: existing.traceRunId,
          provider: existing.queryHandle.provider,
          model: existing.currentModel,
          source: prompt.source ?? existing.currentSource,
        });

        recordRuntimeTraceEvent({
          sessionKey: sessionEntry?.sessionKey ?? sessionName,
          sessionName,
          agentId: existing.agentId,
          runId: existing.traceRunId,
          turnId: existing.currentTraceTurnId,
          provider: existing.queryHandle.provider,
          model: existing.currentModel,
          eventType: "dispatch.push_existing",
          eventGroup: "dispatch",
          status: "queued",
          source: prompt.source ?? existing.currentSource,
          messageId: prompt.context?.messageId,
          payloadJson: {
            queueSize: existing.pendingMessages.length,
            barrier: describeDeliveryBarrier(barrier),
            barrierSource: prompt.deliveryBarrierSource ?? null,
            taskBarrierTaskId: prompt.taskBarrierTaskId ?? null,
          },
        });

        if (existing.pushMessage) {
          const deliverableNow = hasDeliverableRuntimeMessages(sessionName, existing);
          if (deliverableNow) {
            log.info("Streaming: waking generator", {
              sessionName,
              queueSize: existing.pendingMessages.length,
              barrier: describeDeliveryBarrier(barrier),
            });
            this.clearBarrierStuckAlert(sessionName);
            const resolver = existing.pushMessage;
            existing.pushMessage = null;
            resolver(null);
          } else {
            log.info("Streaming: queued without wake", {
              sessionName,
              queueSize: existing.pendingMessages.length,
              barrier: describeDeliveryBarrier(barrier),
              reason: "waiting_for_barrier",
            });
            recordRuntimeTraceEvent({
              sessionKey: sessionEntry?.sessionKey ?? sessionName,
              sessionName,
              agentId: existing.agentId,
              runId: existing.traceRunId,
              turnId: existing.currentTraceTurnId,
              provider: existing.queryHandle.provider,
              model: existing.currentModel,
              eventType: "dispatch.queued_busy",
              eventGroup: "dispatch",
              status: "queued",
              source: prompt.source ?? existing.currentSource,
              messageId: prompt.context?.messageId,
              payloadJson: {
                queueSize: existing.pendingMessages.length,
                barrier: describeDeliveryBarrier(barrier),
                barrierSource: prompt.deliveryBarrierSource ?? null,
                reason: "waiting_for_barrier",
              },
            });
            this.options
              .safeEmit(`ravi.session.${sessionName}.runtime`, {
                type: "dispatch.queued",
                provider: existing.queryHandle.provider,
                reason: "waiting_for_barrier",
                barrier: describeDeliveryBarrier(barrier),
                barrierSource: prompt.deliveryBarrierSource ?? null,
                queueSize: existing.pendingMessages.length,
                sessionState: describeSessionState(existing),
                timestamp: new Date().toISOString(),
              })
              .catch((error) => {
                log.warn("Failed to emit dispatch.queued event", { sessionName, error });
              });
            this.scheduleBarrierStuckAlert(
              sessionName,
              existing,
              barrier,
              sessionEntry?.sessionKey ?? sessionName,
              prompt,
            );
          }
        } else {
          const decision = shouldInterruptRuntimeForIncoming(sessionName, existing, barrier, prompt.taskBarrierTaskId);
          if (!decision.interrupt) {
            log.info("Streaming: queueing (busy)", {
              sessionName,
              queueSize: existing.pendingMessages.length,
              barrier: describeDeliveryBarrier(barrier),
              reason: decision.reason,
              tool: existing.currentToolName,
            });
            recordRuntimeTraceEvent({
              sessionKey: sessionEntry?.sessionKey ?? sessionName,
              sessionName,
              agentId: existing.agentId,
              runId: existing.traceRunId,
              turnId: existing.currentTraceTurnId,
              provider: existing.queryHandle.provider,
              model: existing.currentModel,
              eventType: "dispatch.queued_busy",
              eventGroup: "dispatch",
              status: "queued",
              source: prompt.source ?? existing.currentSource,
              messageId: prompt.context?.messageId,
              payloadJson: {
                queueSize: existing.pendingMessages.length,
                barrier: describeDeliveryBarrier(barrier),
                barrierSource: prompt.deliveryBarrierSource ?? null,
                reason: decision.reason,
                tool: existing.currentToolName ?? null,
              },
            });
            this.options
              .safeEmit(`ravi.session.${sessionName}.runtime`, {
                type: "dispatch.queued",
                provider: existing.queryHandle.provider,
                reason: decision.reason,
                barrier: describeDeliveryBarrier(barrier),
                barrierSource: prompt.deliveryBarrierSource ?? null,
                queueSize: existing.pendingMessages.length,
                tool: existing.currentToolName ?? null,
                sessionState: describeSessionState(existing),
                timestamp: new Date().toISOString(),
              })
              .catch((error) => {
                log.warn("Failed to emit dispatch.queued event", { sessionName, error });
              });
            if (decision.reason === "pending_approval") {
              this.noticePendingApprovalHold(sessionName, existing, prompt, sessionEntry?.sessionKey ?? sessionName);
            }
            if (decision.reason === "idle_gap") {
              wakeRuntimeSessionIfDeliverable(sessionName, this.streamingSessions);
              this.scheduleIdleGapRecovery(sessionName, existing, sessionEntry?.sessionKey ?? sessionName);
            }
          } else {
            const successor = prepareRuntimeInterruptSuccessor(sessionName, existing);
            if (!successor) {
              log.info("Streaming: keeping successor queued behind the active turn", {
                sessionName,
                queueSize: existing.pendingMessages.length,
                barrier: describeDeliveryBarrier(barrier),
                reason: "turn_surface_or_delivery_boundary",
              });
              return;
            }
            await this.interruptForRuntimeSuccessor(
              sessionName,
              existing,
              successor,
              decision.reason,
              prompt,
              sessionEntry?.sessionKey ?? sessionName,
            );
          }
        }
        return;
      }
    }

    if (existing?.done) {
      this.releaseRuntimeSessionSlot(sessionName);
    }

    if (
      prompt._deferRuntimeStart &&
      !existing &&
      !this.pendingStartSessions.has(sessionName) &&
      !this.startingSessions.has(sessionName)
    ) {
      this.stashDeferredBootstrap(sessionName, prompt, sessionEntry, agent.id);
      return;
    }

    if (!existing && this.pendingStartSessions.has(sessionName)) {
      // A returned restart report never joins a start of another owner of the name (B29, security N2). The start
      // under way may still be another owner's: the claim is marked delivered only when the origin's runtime takes
      // the wake from the stash (security N2, c60927a).
      if (this.refuseForeignRestartReport(sessionName, prompt)) return;
      log.info("Streaming: queueing while session start waits for runtime pool slot", { sessionName });
      persistQueuedPrompt(sessionName, prompt, sessionEntry, agent.id);
      const queued = daemonRestartMessages
        ? appendUniqueRuntimeMessagesToStash(sessionName, daemonRestartMessages, this.stashedMessages)
        : stashPromptForStartingSession(sessionName, prompt, this.stashedMessages);
      const traceIdentity = this.resolvePendingStartTraceIdentity(sessionName, prompt);
      const lane = classifyRuntimeSessionStartLane(sessionName, prompt);
      recordRuntimeTraceEvent({
        sessionKey: traceIdentity.sessionKey,
        sessionName,
        agentId: traceIdentity.agentId ?? agent.id,
        provider: requestedProvider,
        eventType: "dispatch.queued_busy",
        eventGroup: "dispatch",
        status: "queued",
        source: prompt.source,
        messageId: prompt.context?.messageId,
        payloadJson: {
          queueSize: queued.length,
          reason: "pending_start_backpressure",
          lane,
          active: this.streamingSessions.size,
          reserved: this.getStartReservationCount(),
          queued: this.pendingStarts.length,
          max: this.options.maxConcurrentSessions,
          interactiveReserved: this.options.interactiveReservedSessions,
          backgroundLimit: this.getBackgroundStartLimit(),
          deliveryBarrier: describeDeliveryBarrier(getRuntimePromptDeliveryBarrier(prompt)),
          deliveryBarrierSource: prompt.deliveryBarrierSource ?? null,
          taskBarrierTaskId: prompt.taskBarrierTaskId ?? null,
        },
      });
      this.options
        .safeEmit(`ravi.session.${sessionName}.runtime`, {
          type: "dispatch.queued",
          provider: requestedProvider,
          reason: "pending_start_backpressure",
          lane,
          queueSize: queued.length,
          active: this.streamingSessions.size,
          reserved: this.getStartReservationCount(),
          queued: this.pendingStarts.length,
          max: this.options.maxConcurrentSessions,
          timestamp: new Date().toISOString(),
        })
        .catch((error) => {
          log.warn("Failed to emit dispatch.queued event", { sessionName, error });
        });
      this.promotePendingStartLane(sessionName, prompt);
      return;
    }

    if (!existing && this.startingSessions.has(sessionName)) {
      if (this.refuseForeignRestartReport(sessionName, prompt)) return;
      log.info("Streaming: queueing during cold start", { sessionName });
      persistQueuedPrompt(sessionName, prompt, sessionEntry, agent.id);
      const queued = daemonRestartMessages
        ? appendUniqueRuntimeMessagesToStash(sessionName, daemonRestartMessages, this.stashedMessages)
        : stashPromptForStartingSession(sessionName, prompt, this.stashedMessages);
      recordRuntimeTraceEvent({
        sessionKey: sessionEntry?.sessionKey ?? sessionName,
        sessionName,
        agentId: agent.id,
        provider: requestedProvider,
        eventType: "dispatch.queued_busy",
        eventGroup: "dispatch",
        status: "queued",
        source: prompt.source,
        messageId: prompt.context?.messageId,
        payloadJson: {
          queueSize: queued.length,
          reason: "cold_start_inflight",
          deliveryBarrier: describeDeliveryBarrier(getRuntimePromptDeliveryBarrier(prompt)),
          deliveryBarrierSource: prompt.deliveryBarrierSource ?? null,
          taskBarrierTaskId: prompt.taskBarrierTaskId ?? null,
        },
      });
      this.options
        .safeEmit(`ravi.session.${sessionName}.runtime`, {
          type: "dispatch.queued",
          provider: requestedProvider,
          reason: "cold_start_inflight",
          queueSize: queued.length,
          timestamp: new Date().toISOString(),
        })
        .catch((error) => {
          log.warn("Failed to emit dispatch.queued event", { sessionName, error });
        });
      return;
    }

    if (
      !existing &&
      getRuntimePromptDeliveryBarrier(prompt) === "after_task" &&
      dbHasActiveTaskForSession(sessionName, prompt.taskBarrierTaskId)
    ) {
      // This queue owns the original atoms and identity until the barrier clears.
      if (prompt._daemonRestartResume) {
        if (!this.confirmRestart(sessionName, prompt)) return;
        this.acceptedRestarts.add(prompt._daemonRestartResume);
      }
      const queued = this.deferredAfterTaskStarts.get(sessionName) ?? [];
      // A task deferral is a new wait: its release judges every held input by the clock.
      for (const message of daemonRestartMessages ?? []) delete message.credentialAdmittedAt;
      // A released wait deferred alone is judged the same way: its earlier start confirmation gives no grace after the
      // task (B25 of 52cfd84, Codex).
      if (prompt._workOriginal?.credentialDeadline !== undefined) delete prompt._workOriginal.credentialAdmittedAt;
      queued.push({ prompt, restartMessages: daemonRestartMessages });
      this.deferredAfterTaskStarts.set(sessionName, queued);
      log.info("Streaming: deferring cold start until task release", {
        sessionName,
        queued: queued.length,
      });
      recordRuntimeTraceEvent({
        sessionKey: sessionEntry?.sessionKey ?? sessionName,
        sessionName,
        agentId: agent.id,
        eventType: "dispatch.deferred_after_task",
        eventGroup: "dispatch",
        status: "deferred",
        source: prompt.source,
        messageId: prompt.context?.messageId,
        payloadJson: {
          queued: queued.length,
          deliveryBarrier: describeDeliveryBarrier(getRuntimePromptDeliveryBarrier(prompt)),
          deliveryBarrierSource: prompt.deliveryBarrierSource ?? null,
          taskBarrierTaskId: prompt.taskBarrierTaskId ?? null,
        },
      });
      return;
    }

    const deferred = this.deferredBootstraps.get(sessionName);
    // The restart envelope only selects a queue. Its atoms already carry their
    // own instructions. Leave deferred bootstrap for the next interactive turn.
    if (!prompt._daemonRestartResume) prompt = this.consumeDeferredBootstrap(sessionName, prompt);
    if (!this.deferredBootstraps.has(sessionName)) consumedBootstrap = deferred;
    recordRuntimeTraceEvent({
      sessionKey: sessionEntry?.sessionKey ?? sessionName,
      sessionName,
      agentId: agent.id,
      provider: requestedProvider,
      eventType: "dispatch.cold_start",
      eventGroup: "dispatch",
      status: "starting",
      source: prompt.source,
      messageId: prompt.context?.messageId,
      payloadJson: {
        provider: requestedProvider,
        taskBarrierTaskId: prompt.taskBarrierTaskId ?? null,
        deliveryBarrier: describeDeliveryBarrier(getRuntimePromptDeliveryBarrier(prompt)),
        deliveryBarrierSource: prompt.deliveryBarrierSource ?? null,
      },
    });
    await startForPrompt(retainReleasedSlot);
  }

  // A missing agent is permanent: acknowledge the prompt (no throw, so JetStream
  // does not redeliver it) but leave a durable trace and tell the chat user.
  private reportPromptIntakeFailure(sessionName: string, prompt: RuntimeLaunchPrompt, agentId: string): void {
    reportRuntimePromptIntakeFailure({
      sessionName,
      prompt,
      reason: "no_agent",
      stage: "dispatch",
      instanceId: this.options.instanceId,
      safeEmit: this.options.safeEmit,
      details: { agentId },
    });
  }

  private assertRestartRuntime(sessionName: string, prompt: RuntimeLaunchPrompt): void {
    const meta = prompt._daemonRestartResume;
    if (!meta) return;
    if (!restartDestinationMatches(sessionName, prompt))
      throw new Error("Restart destination changed during admission");
    const live = this.streamingSessions.get(sessionName);
    if (live && !live.done) {
      if (
        live.sessionKey !== meta.sessionKey ||
        queueAgentOf(live) !== (meta.destinationAgentId ?? meta.reservationOwner ?? prompt._agentId) ||
        // A matching destination does not authorize a different physical runtime.
        // A fallback can occupy the slot only while it remains the resolved executor.
        (live.sessionAgentId !== undefined && live.agentId !== configuredQueueExecutor(live.sessionAgentId)?.id)
      )
        throw new Error("Reserved restart destination is still occupied by another runtime");
    } else if (
      this.pendingStartSessions.has(sessionName) ||
      this.startingSessions.has(sessionName) ||
      this.startReservations.has(sessionName)
    ) {
      throw new Error("Restart runtime identity is unavailable before admission");
    }
  }

  private confirmRestart(sessionName: string, prompt: RuntimeLaunchPrompt): boolean {
    const meta = prompt._daemonRestartResume;
    return (
      !meta?.reservationOwner ||
      Boolean(
        meta.sessionKey &&
          dbConfirmRestartPublication(meta.restartEpoch, meta.sessionKey, meta.noticeOnly ? "notice" : "resume", {
            sessionName,
            agentId: meta.reservationOwner,
            accepted: this.acceptedRestarts.has(meta),
          }),
      )
    );
  }

  private bindBootstrapInput(name: string, prompt: RuntimeLaunchPrompt, input: BootstrapInput): RuntimeLaunchPrompt {
    const { original, receipt, dependency } = input;
    const validate = () => {
      const key = getSessionByName(name)?.sessionKey ?? name;
      const root = receipt || dependency ? retainedBootstrap(key) : null;
      const state = this.options.bootstrapState?.(key, dependency && root ? root.prompt : original);
      if (state === "waiting" || state === "retired" || state === "cancelled")
        throw new CancelledBootstrapInput("Session bootstrap was cancelled");
      if (receipt || dependency) {
        if (
          state !== "active" ||
          !root ||
          root.ended ||
          (dependency ? root.receipt !== dependency || !root.admitted : root.item.id !== receipt)
        ) {
          throw new CancelledBootstrapInput("Session bootstrap receipt no longer active");
        }
      }
    };
    return {
      ...prompt,
      [bootstrapBinding]: { original, receipt, dependency, validate },
      ...(dependency ? { [retainedSupplement]: true as const } : {}),
    };
  }

  private restorePendingInput(
    name: string,
    key: string,
    message: RuntimeUserMessage,
  ): "restore" | "reject" | { admitted: string } {
    const input = message.bootstrapInput;
    if (!input) return message.retainedSupplement ? "reject" : "restore";
    const launch = message.launchPrompt;
    if (!launch || !this.options.bootstrapState || (getSessionByName(name)?.sessionKey ?? name) !== key)
      return "reject";
    if (input.receipt) {
      const root = retainedBootstrap(key);
      if (
        !root ||
        root.item.id !== input.receipt ||
        root.ended ||
        root.event !== "resume_resumed" ||
        !message.pendingId ||
        message.pendingId !== root.heldId
      )
        return "reject";
      // The yielded input is consumed. Its original generation can still own
      // a continuation, even when nothing else was queued at the checkpoint.
      if (root.admitted)
        return this.options.bootstrapState(key, root.prompt) === "active" ? { admitted: root.receipt } : "reject";
    }
    message.launchPrompt = this.bindBootstrapInput(name, launch, input);
    return isCurrentBootstrapInput(message) ? "restore" : "reject";
  }

  private prepareDaemonRestartResumePrompt(
    sessionName: string,
    prompt: RuntimeLaunchPrompt,
    sessionEntry: SessionEntry | null,
  ): { prompt: RuntimeLaunchPrompt; messages: RuntimeUserMessage[] } | null {
    const restartResume = prompt._daemonRestartResume;
    if (!restartResume) {
      const message = createQueuedRuntimeUserMessage(prompt);
      return { prompt, messages: [message] };
    }

    const sessionKey = restartResume.sessionKey ?? sessionEntry?.sessionKey ?? sessionName;
    if (restartResume.destinationAgentId || restartResume.reservationOwner || prompt._agentId) {
      if (!restartDestinationMatches(sessionName, prompt, sessionEntry)) return null;
      this.assertRestartRuntime(sessionName, prompt);
    }
    const admitted = this.restartQueues.get(restartResume);
    if (admitted) return { prompt, messages: admitted };
    // First admission of a stored queue: a delivery that waited in transport past the
    // one-hour window (inclusive, from the original stop) does not wake the session or
    // take a receipt. An already admitted queue (above) keeps its admission.
    if (!restartResume.noticeOnly) {
      const stopped = dbGetDaemonRestartSessionSnapshot(restartResume.restartEpoch, sessionKey)?.stoppedAt;
      if (stopped !== undefined && (this.options.now?.() ?? Date.now()) - stopped > RESTART_RESUME_WINDOW_MS) {
        log.warn("Restart queue arrived after its window; keeping it stored", {
          sessionName,
          restartEpoch: restartResume.restartEpoch,
        });
        return null;
      }
    }
    const saved = restartResume.noticeOnly
      ? []
      : readRestartPendingMessages(restartResume.restartEpoch, sessionKey, restartResume.excludePendingIds).map(
          (message) => cloneRuntimeUserMessage(message),
        );
    const destination = restartResume.destinationAgentId ?? restartResume.reservationOwner ?? prompt._agentId;
    if (saved.some((message) => !matchesRestoredOwner(message, sessionEntry))) return null;
    // A credential hold keeps its own deadline from when the request queued,
    // not from the snapshot stop. Apply it on every restore, live or cold (B25).
    // An input the per-input ledger records as taken by the provider in this epoch
    // ran before the restart: it never expires, is never noticed and keeps the turn's
    // task report. Only the provider's confirmation writes that receipt (#1508); a
    // handoff the provider never confirmed is judged by the clock like any other hold.
    // A composed input counts only when every input it carries was taken. The
    // candidates filter below skips the delivered input.
    const providerTook = (message: RuntimeUserMessage) => {
      const ids = restartInputIds(message);
      return (
        ids.length > 0 &&
        ids.every((pendingId) =>
          restartLedgerDelivered({ sessionKey, restartEpoch: restartResume.restartEpoch, pendingId }),
        )
      );
    };
    // A hold #1503's ledger already claimed (its expiry was settled and noticed) is not judged or noticed again.
    const claimedHolds = (() => {
      const ids = dbGetDaemonRestartSessionSnapshot(restartResume.restartEpoch, sessionKey)?.metadata
        ?.claimedHeldInputs;
      return new Set(Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : []);
    })();
    const holds = this.takeExpiredRestartHolds(
      sessionName,
      saved.filter((message) => !providerTook(message) && !(message.pendingId && claimedHolds.has(message.pendingId))),
    );
    // Any later drop of a restored hold can find its restart turn. The confirmation
    // instant is stamped only once the admission is confirmed (B26).
    for (const message of saved) {
      delete message.credentialAdmittedAt;
      if (message.credentialHeld) {
        // A hold restored again keeps the epochs whose receipts already took a report: when it expires, each of
        // them gives its report back, not only the latest (B26.3).
        const prior = message.restoredRestartEpoch;
        if (prior && prior !== restartResume.restartEpoch)
          message.earlierRestartEpochs = [...new Set([...(message.earlierRestartEpochs ?? []), prior])];
        message.restoredRestartEpoch = restartResume.restartEpoch;
      }
    }
    if (holds.expired.length) {
      saved.splice(0, saved.length, ...saved.filter((message) => !holds.expired.includes(message)));
      if (holds.fresh.length)
        void this.notifyCredentialExpiry(sessionName, holds.fresh).catch((error) =>
          log.error("Failed to notify an expired credential hold on restart", { sessionName, error }),
        );
      // Nothing left for a pending-only resume: its task report goes back to the native wake (B26).
      if (!saved.length && restartResume.pendingOnly)
        this.releaseDroppedOrLeftEmpty(
          sessionName,
          { restartEpoch: restartResume.restartEpoch, sessionKey },
          holds.expired,
          saved,
        );
    }
    const priorCohort = new Set(restartResume.updateCohortIds);
    for (const message of saved) {
      if (message.pendingId && priorCohort.has(message.pendingId))
        message.updateCohortEpoch = restartResume.restartEpoch;
    }
    // Admission can change between two deliveries of the same restart wake.
    // A clean shutdown has a snapshot. An abrupt one needs the recovery
    // claim for this exact session and epoch, even if its ACK is still pending.
    let snapshotMetadata: Record<string, unknown> | undefined;
    const readSnapshotMetadata = (): Record<string, unknown> => {
      if (snapshotMetadata) return snapshotMetadata;
      const snapshot = dbGetDaemonRestartSessionSnapshot(restartResume.restartEpoch, sessionKey);
      snapshotMetadata = snapshot
        ? (snapshot.metadata ?? {})
        : {
            currentTurnPendingIds: claimedRestartPendingIds(restartResume.restartEpoch, sessionKey),
          };
      return snapshotMetadata;
    };
    if (retainReassignedSnapshot(restartResume.restartEpoch, sessionKey, readSnapshotMetadata())) return null;
    const wasInterrupted = (pendingId: string | null | undefined) => {
      const ids = readSnapshotMetadata().currentTurnPendingIds;
      return !!pendingId && Array.isArray(ids) && ids.includes(pendingId);
    };
    let dependency: string | undefined;
    let heldFirst = false;
    let rejected = false;
    const rejectNotice = (message: RuntimeUserMessage) => {
      // A queued notice cannot veto a different interrupted turn. Keep the
      // veto for the turn's own inputs and snapshots without reliable IDs.
      const { turnActive, currentTurnPendingIds } = readSnapshotMetadata();
      const independent =
        turnActive === true &&
        Array.isArray(currentTurnPendingIds) &&
        currentTurnPendingIds.length > 0 &&
        currentTurnPendingIds.every((id) => typeof id === "string" && id.length > 0) &&
        !!message.pendingId &&
        !restartInputIds(message).some(wasInterrupted);
      if (!independent) rejected = true;
    };
    const pendingMessages: RuntimeUserMessage[] = [];
    const savedName = saved.some((m) => m.restartTarget)
      ? dbGetDaemonRestartSessionSnapshot(restartResume.restartEpoch, sessionKey)?.sessionName
      : undefined;
    for (const message of saved.flatMap((carrier) => {
      const remaining = remainingQueueParts(carrier);
      if (!remaining) return [carrier];
      rejected = true;
      // A part cannot override the snapshot's destination. Refuse conflicting
      // identities, even if one of them happens to resolve to the current name.
      const target = carrier.restartTarget;
      return remaining.filter((part) => {
        const own = part.restartTarget;
        if (target && (own?.sessionKey !== target.sessionKey || own.createdAt !== target.createdAt)) return false;
        const owner = part.queueOwner;
        if (owner && (owner.sessionKey !== sessionKey || (own && owner.createdAt !== own.createdAt))) return false;
        if (own) return true;
        const current = getSession(sessionKey);
        return (
          !!owner && current?.createdAt === owner.createdAt && (current.name ?? current.sessionKey) === sessionName
        );
      });
    })) {
      const target = message.restartTarget;
      const launch = message.launchPrompt;
      const proof = message.restartNativeWake;
      const notice = proof || launch?._nativeWakeId !== undefined || launch?._backgroundTask;
      if (savedName && savedName !== sessionName) {
        // Never move a sibling with missing identity or frozen admission.
        if (
          !target ||
          !message.launchPrompt ||
          "invalid" in
            resolveRetainedStartTarget({
              sessionName: savedName,
              sessionKey,
              sessionCreatedAt: target.createdAt,
              prompt: message.launchPrompt,
            })
        ) {
          rejected = true;
          continue;
        }
      }
      if (target) {
        const current = getSession(sessionKey);
        if (
          !message.launchPrompt ||
          target.sessionKey !== sessionKey ||
          current?.createdAt !== target.createdAt ||
          (current.name ?? current.sessionKey) !== sessionName
        ) {
          rejected = true;
          continue;
        }
        if (
          message.credentialDeadline !== undefined &&
          message.credentialDeadline <= (this.options.now?.() ?? Date.now()) &&
          !isWorkPaused(sessionKey)
        ) {
          if (notice) {
            // Expiry never authorizes delivery. Even an unproven notice must
            // not veto an unrelated turn identified by the local snapshot.
            const reason =
              proof && proof.id === message.launchPrompt._nativeWakeId
                ? "native_wake_expired"
                : "native_wake_invalidated";
            recordRuntimeTraceEvent({
              sessionKey,
              sessionName,
              eventGroup: "dispatch",
              eventType: "dispatch.bound_input_dropped",
              status: "cancelled",
              payloadJson: { pendingId: message.pendingId, reason },
            });
            rejectNotice(message);
          } else rejected = true;
          continue;
        }
        message.launchPrompt[recoveryTarget] = target;
        if (message.credentialDeadline !== undefined && message.pendingId) {
          const ids = readSnapshotMetadata().claimedHeldInputs;
          // A later snapshot can contain a still queued copy of an earlier
          // wake. Its retry pointer may have won ownership only at boot.
          const prior = message.restartReceipt?.committed ? undefined : message.restartReceipt;
          if (
            (Array.isArray(ids) && ids.includes(message.pendingId)) ||
            (prior && (prior.key !== sessionKey || prior.id !== message.pendingId || dbRestartHeldInputClaimed(prior)))
          ) {
            rejected = true;
            continue;
          }
          // Keep the original claim as the single serialization point if
          // both epochs are still pending. A committed retry is a new attempt.
          message.restartReceipt = prior ?? {
            epoch: restartResume.restartEpoch,
            key: sessionKey,
            id: message.pendingId,
            attempted: snapshotAttempted(
              message,
              wasInterrupted(message.pendingId),
              readSnapshotMetadata().currentTurnHandedOff,
            ),
          };
        }
      }
      // Rebuild the host-only check before choosing a launch envelope. A restored
      // sibling cannot rely on another input's relationship or on an emptied outbox.
      if (notice) {
        if (
          launch &&
          proof &&
          proof.id === launch._nativeWakeId &&
          target?.sessionKey === sessionKey &&
          proof.binding?.recipient?.sessionKey === sessionKey &&
          proof.binding.owner?.sessionKey
        ) {
          const resolve = () => {
            const { binding, manual } = proof;
            if (manual && !manualNativeWakeValid(manual.item, manual.key)) return;
            return admittedWakeDestination(binding);
          };
          launch[resolveNativeWake] = Object.assign(resolve, { proof });
        }
        if (this.invalidHeldWake(sessionName, message)) {
          rejectNotice(message);
          continue;
        }
      }
      if (retainChangedOwner(message)) {
        rejected = true;
        continue;
      }
      if (!admitAutomationInput(sessionKey, message.launchPrompt, "restore")) continue;
      const result = this.restorePendingInput(sessionName, sessionKey, message);
      if (result === "reject") {
        rejected = true;
      } else if (result === "restore") {
        if (message.boundNotes?.length) {
          message.refreshBoundNotes = (queued) => this.refreshBoundNotes(sessionName, sessionKey, queued);
          this.refreshBoundNotes(sessionName, sessionKey, message, true);
        }
        pendingMessages.push(message);
        const input = message.bootstrapInput;
        if (input?.dependency) dependency = input.dependency;
        else if (input) heldFirst = true;
      } else if (wasInterrupted(message.pendingId)) {
        dependency = result.admitted;
      } else {
        // The earlier delivery restored a credential stash. A subsequent
        // yield cannot retroactively turn that stash into an interrupted turn.
        rejected = true;
      }
    }
    // Non-replayable turns can leave only the interrupted caller and pending
    // IDs. Match the recorded first input, never a later turn in the same chat.
    if (
      !restartResume.noticeOnly &&
      !restartResume.pendingOnly &&
      !dependency &&
      !heldFirst &&
      !rejected &&
      this.options.bootstrapState &&
      isBootstrap({ ...prompt, _daemonRestartResume: undefined })
    ) {
      ensureLocalInboxSchema();
      const root = retainedBootstrap(sessionKey);
      if (root) {
        if (
          root.admitted &&
          wasInterrupted(root.heldId) &&
          (getSessionByName(sessionName)?.sessionKey ?? sessionName) === sessionKey &&
          this.options.bootstrapState(sessionKey, root.prompt) === "active"
        ) {
          dependency = root.receipt;
        } else {
          rejected = true;
        }
      }
    }
    // A second shutdown can capture the previous wake before the adapter
    // takes it. Preserve its original caller, task and verification evidence.
    // A different interrupted turn still needs its own continuation.
    const alreadyContinuing = pendingMessages.some((message) => {
      if (!message.bootstrapInput?.dependency || !message.launchPrompt?._daemonRestartResume) return false;
      const metadata = readSnapshotMetadata();
      const ids = metadata.currentTurnPendingIds;
      if (Array.isArray(ids) && ids.length) return ids.includes(message.pendingId);
      return metadata.turnActive !== true;
    });
    // A pause can win a published wake before its first dispatch. A
    // replacement row then owns that input, even after release. Never
    // manufacture a provider receipt just to suppress transport copies.
    const claimed = saved.length ? readSnapshotMetadata().claimedHeldInputs : undefined;
    const transferred = new Set(Array.isArray(claimed) ? claimed : []);
    const ordinarySettled = (pendingId: string) =>
      transferred.has(pendingId) ||
      wasRestartEpochConfirmed(sessionKey, pendingId, restartResume.restartEpoch) ||
      restartLedgerDelivered({ sessionKey, restartEpoch: restartResume.restartEpoch, pendingId });
    const pausedInput =
      transferred.size > 0 &&
      pendingMessages.some((m) => !m.restartReceipt && restartInputIds(m).some((id) => transferred.has(id)));
    const candidates = [...pendingMessages];
    const run = pendingMessages.length ? runAtKey(sessionKey) : null;
    if (run && run.surface !== "headless") {
      for (const atom of pendingMessages) {
        if (!atom.launchPrompt?.[bootstrapBinding]?.dependency)
          bindRestartContact(atom, sessionKey, restartResume.restartEpoch);
      }
    }
    // A credential hold restores the first input itself. Otherwise a valid
    // generation owns exactly one wake, never another copy of the first input.
    if (!restartResume.pendingOnly && !heldFirst && !alreadyContinuing && (dependency || (!rejected && !pausedInput))) {
      const wake = dependency ? this.bindBootstrapInput(sessionName, prompt, { original: prompt, dependency }) : prompt;
      const message = createQueuedRuntimeUserMessage(wake);
      if (dependency) {
        const key = JSON.stringify([sessionKey, restartResume.restartEpoch]);
        message.pendingId = `restart-${createHash("sha256").update(key).digest("hex")}`;
      }
      candidates.push(message);
    }
    // A lost transport ACK can redeliver the whole snapshot, including a
    // successor which already ran. Track each bound atom independently.
    const live = this.streamingSessions.get(sessionName);
    let alreadyDelivered = 0;
    const deferred = this.deferredAfterTaskStarts.get(sessionName);
    // A composed atom whose inputs were partly delivered gives back the ones still owed, each as an input of its own.
    const restoredInputs = new Set(pendingMessages);
    const owedCandidates = candidates.flatMap((message) => {
      const parts =
        restoredInputs.has(message) && !message.restartReceipt && !message.launchPrompt?.[bootstrapBinding]
          ? message.foldedFrom
          : undefined;
      if (!parts?.length) return [message];
      const delivered = (part: RuntimeUserMessage) => restartInputIds(part).every(ordinarySettled);
      const owed = parts.filter((part) => !delivered(part));
      if (owed.length === parts.length) return [message];
      if (!owed.length) {
        alreadyDelivered++;
        return [];
      }
      return owed.map((part) => {
        const separate = cloneRuntimeUserMessage(part);
        restoredInputs.add(separate);
        return separate;
      });
    });
    const restored = owedCandidates.filter((message) => {
      if (!message.pendingId) return true;
      if (restartContactConsumed(message, sessionKey)) {
        alreadyDelivered++;
        return false;
      }
      const sameInput = (other: RuntimeUserMessage) => other.pendingId === message.pendingId;
      // An accepted task wait owns even ordinary successors for this epoch.
      // An ordinary stash alone is not proof that a consumer will drain it.
      if (
        deferred?.some((start) =>
          start.restartMessages?.some(
            (m) =>
              sameInput(m) &&
              (start.prompt._daemonRestartResume?.restartEpoch === restartResume.restartEpoch ||
                (message.restartReceipt && m.restartReceipt?.epoch === message.restartReceipt.epoch)),
          ),
        )
      )
        return false;
      const binding = message.launchPrompt?.[bootstrapBinding];
      // A credential-held input already has a durable claim at transfer or first pull.
      // Only ordinary restored inputs wait for the provider consumption ledger.
      if (!binding?.dependency && !message.restartReceipt) {
        // The wake itself is not a restored input, and a first instruction with its own receipt keeps it.
        if (binding || !restoredInputs.has(message)) return true;
        // An ordinary successor has no root of its own, but a redelivered
        // snapshot restores it all the same once it has been drained. Its
        // handoff is recorded per session, epoch and pending ID.
        // A composed atom stands for several inputs: it is delivered only when every one of them was.
        const ids = restartInputIds(message);
        const restartEpoch = restartResume.restartEpoch;
        if (ids.every(ordinarySettled)) {
          alreadyDelivered++;
          return false;
        }
        for (const pendingId of ids) registerRestartHandoff(sessionKey, pendingId, restartEpoch);
        // An earlier restart that already restored this ordinary input still owes its report: keep that epoch before
        // the delivery epoch moves on, so a later hold or expiry gives it back too (B26.3, Codex 8f29bbd).
        const keepEarlier = (m: RuntimeUserMessage) => {
          if (m.restartEpoch && m.restartEpoch !== restartEpoch)
            m.earlierRestartEpochs = [...new Set([...(m.earlierRestartEpochs ?? []), m.restartEpoch])];
        };
        keepEarlier(message);
        message.restartEpoch = restartEpoch;
        // Every input of a composed atom is restored for this epoch, the parts the same as the carrier: a part kept
        // under the epoch it was saved with would be owed, and judged, in an epoch that no longer applies.
        for (const part of message.foldedFrom ?? []) {
          keepEarlier(part);
          part.restartEpoch = restartEpoch;
        }
        return true;
      }
      if (
        (message.restartReceipt &&
          Array.from(this.failedSuccessorTransfers).some(
            (batch) =>
              batch.key === sessionKey &&
              batch.messages.some((m) => m.restartReceipt?.epoch === message.restartReceipt?.epoch && sameInput(m)),
          )) ||
        this.stashedMessages.get(sessionName)?.some(sameInput) ||
        (live && !live.done && live.pendingMessages.some(sameInput))
      )
        return false;
      if (!binding?.dependency) return true;
      const receipt = restartInputReceipt(
        binding.dependency,
        sessionKey,
        restartResume.restartEpoch,
        message.pendingId,
      );
      if (receipt.delivered()) {
        alreadyDelivered++;
        return false;
      }
      // Only this host binding owns its handoff. A fresh transport copy
      // gets a fresh binding, even if it arrived before the first pull.
      const validate = binding.validate;
      let handedOff = false;
      binding.validate = () => {
        validate?.();
        if (!handedOff && receipt.delivered())
          throw new CancelledBootstrapInput("Restart input already delivered", "restart_input_already_delivered");
      };
      binding.onRestartYield = () => {
        if (handedOff) return;
        receipt.commit();
        return () => {
          handedOff = true;
        };
      };
      return true;
    });
    if (!restored.length || (rejected && !dependency && !heldFirst)) {
      const payloadJson = {
        restartEpoch: restartResume.restartEpoch,
        pendingOnly: restartResume.pendingOnly === true,
        skippedReason: rejected
          ? "bootstrap_not_current"
          : alreadyDelivered > 0 && alreadyDelivered === candidates.length
            ? "restart_input_already_delivered"
            : candidates.length
              ? "restart_already_accepted"
              : "no_pending_input",
        restoredInputs: restored.length,
      };
      log.warn("Skipping daemon restart continuation", { sessionName, ...payloadJson });
      recordRuntimeTraceEvent({
        sessionKey,
        sessionName,
        agentId: sessionEntry?.agentId ?? prompt._agentId,
        eventType: "dispatch.restart_skipped",
        eventGroup: "dispatch",
        status: "skipped",
        payloadJson,
      });
      if (!restored.length) return null;
    }
    // The restored texts were saved before (debounce, pending start) or after the app prompt hooks ran; the replay does
    // not run the apps again, but on an agent with a hook on every restored text goes under Ravi's header with a fresh
    // nonce and with its app fences neutralized (spec apps/hooks): no restored text passes for an app block.
    const agentId = prompt._agentId ?? sessionEntry?.agentId ?? configStore.getConfig().defaultAgent;
    const combined = agentId && appPromptHooksOn(agentId) ? fenceRestoredMessages(restored) : restored;
    if (destination) for (const message of combined) message.restoredFor = { sessionKey, agentId: destination };
    const restartPrompt = buildStashedRestartPrompt(combined);
    if (restartPrompt && prompt._automationChildRunId)
      restartPrompt._automationChildRunId = prompt._automationChildRunId;
    if (!restartPrompt) {
      return null;
    }

    const liveNow = this.streamingSessions.get(sessionName);
    if (liveNow && !liveNow.done) {
      if (!this.confirmRestart(sessionName, prompt)) return null;
      // Confirmed into a live runtime: the queue takes the input now, and the turn ran.
      const admittedAt = this.options.now?.() ?? Date.now();
      for (const message of combined) if (message.credentialHeld) message.credentialAdmittedAt = admittedAt;
    }
    log.info("Prepared daemon restart resume with persisted pending messages", {
      sessionName,
      sessionKey,
      restartEpoch: restartResume.restartEpoch,
      pendingMessages: pendingMessages.length,
      noticeOnly: restartResume.noticeOnly === true,
    });
    return {
      prompt: {
        ...restartPrompt,
        ...(prompt[recoveryTarget] ? { [recoveryTarget]: prompt[recoveryTarget] } : {}),
        _agentId:
          restartResume.destinationAgentId ??
          restartResume.reservationOwner ??
          prompt._agentId ??
          restartPrompt._agentId,
        _daemonRestartResume: { ...restartResume },
      },
      messages: combined.map(cloneRuntimeUserMessage),
    };
  }

  // After an acknowledged wake the host rebuilds a launch envelope from
  // the stash. Recording that envelope alone would strand its real inputs.
  private holdPausedRecovery(name: string, prompt: RuntimeLaunchPrompt, key: string): boolean {
    if (!prompt._resumeStashedMessages || prompt._daemonRestartResume) return false;
    const messages = this.stashedMessages.get(name);
    if (
      !messages?.some((m) => m.unhandedAfterFailure || (m.restartReceipt && !m.restartReceipt.committed)) ||
      !blockingPause(key, prompt)
    )
      return false;
    const target = prompt[recoveryTarget];
    const createdAt = target?.createdAt ?? getSession(key)?.createdAt;
    if (createdAt === undefined || (target && target.sessionKey !== key)) throw new RecoveryTargetChanged();
    const attempted = new Set(messages.flatMap((m) => (m.pendingId && stashedAttempted(m) ? [m.pendingId] : [])));
    try {
      scheduleWorkSuccessors(key, messages, attempted, createdAt);
    } catch (error) {
      this.failedSuccessorTransfers.add({ key, messages, createdAt, attempted });
      log.warn("Paused recovery awaiting storage", { sessionRef: logRef(key), count: messages.length, error });
    }
    this.stashedMessages.delete(name);
    return true;
  }

  async startStreamingSession(
    sessionName: string,
    prompt: RuntimeLaunchPrompt,
    options: {
      retainReleasedSlot?: boolean;
      credentialResume?: boolean;
      deferStashOnCapacity?: boolean;
      retryLeader?: RuntimeUserMessage;
      onRuntimeRegistered?: () => void;
    } = {},
  ): Promise<void> {
    const launchKey = sessionKeyForWork(sessionName);
    const restart = prompt._daemonRestartResume;
    const stashOwner = prompt._resumeStashedMessages && !restart ? queueOwnerKey(sessionName) : undefined;
    if (restart) this.assertRestartRuntime(sessionName, prompt);
    this.pendingStartSessions.add(sessionName);
    let reserved = false;
    let registered = false;
    const rearmSurvivors = () => {
      if (!options.deferStashOnCapacity) return false;
      const change = this.refreshRestartNotices(sessionName, { retryLeader: options.retryLeader });
      if (!change) return false;
      if (this.stashedMessages.has(sessionName)) this.capacityBlockedRestarts.set(sessionName, change.retryLeader);
      return true;
    };
    const expired: RuntimeUserMessage[] = [];
    const leaveReviewAttempts: Array<() => void> = [];
    try {
      prompt[bootstrapBinding]?.validate?.();
      if (!admitAutomationInput(sessionKeyForWork(sessionName), prompt, "reservation")) return;
      reserved = await this.reserveRuntimeSessionStart(sessionName, prompt, options);
      if (!reserved) {
        return;
      }
      if (stashOwner && stashOwner !== queueOwnerKey(sessionName)) return;
      // reserveRuntimeSessionStart acquired the slot. Withdrawal or a new
      // owner during the await must return it through the same finally.
      if (restart && !restartDestinationMatches(sessionName, prompt)) return void this.refusedRestarts.add(restart);
      // Release the reservation and let survivors obtain their own lane.
      if (rearmSurvivors()) return;
      assertRecoveryTarget(prompt, sessionName, this.streamingSessions.get(sessionName)?.sessionKey);
      // The reservation belongs to the wake, not to any individual input in the stash.
      const rebuildForOwner = (messages: RuntimeUserMessage[]) => {
        const owner = currentQueueOwner(sessionName);
        const rebuilt = buildStashedRestartPrompt(messages.filter((m) => matchesRestoredOwner(m, owner)));
        if (!rebuilt) return null;
        return restart ? { ...rebuilt, _agentId: prompt._agentId, _daemonRestartResume: restart } : rebuilt;
      };
      if (prompt._resumeStashedMessages && this.retainReassignedStash(sessionName)) {
        const rebuilt = rebuildForOwner(this.stashedMessages.get(sessionName) ?? []);
        if (!rebuilt) {
          this.releaseDroppedOrLeftEmpty(sessionName, restart, expired);
          return;
        }
        prompt = rebuilt;
      }
      this.reconcileBeforeArrival(sessionName);
      this.capacityBlockedRestarts.delete(sessionName);
      const key = sessionKeyForWork(sessionName);
      if (this.holdPausedRecovery(sessionName, prompt, key) || holdPausedInput(key, prompt, { admitted: true })) return;
      if (restart) {
        const live = this.streamingSessions.get(sessionName);
        if (live && !live.done) throw new Error("Restart destination already has a runtime");
        // Judge the restored holds at this effective admission, before confirming it (B26).
        // Every input this restart restored counts, held or not: an ordinary input restored next to an expired hold
        // keeps the turn (B26.1). A held input carries `restoredRestartEpoch`, an ordinary one `restartEpoch`.
        const restoredHere = (m: RuntimeUserMessage) =>
          m.restoredRestartEpoch === restart.restartEpoch || m.restartEpoch === restart.restartEpoch;
        const ownRestored = () =>
          (this.stashedMessages.get(sessionName) ?? []).filter(
            (m) => restoredHere(m) || (m.foldedFrom ?? []).some(restoredHere),
          );
        const hadRestored = ownRestored().length > 0;
        for (const message of ownRestored()) delete message.credentialAdmittedAt;
        expired.push(...this.expireCredentialHoldsAtAdmission(sessionName));
        if (hadRestored && !ownRestored().length && restart.pendingOnly) {
          this.releaseDroppedOrLeftEmpty(sessionName, restart, expired);
          return;
        }
        if (!this.confirmRestart(sessionName, prompt)) return void this.refusedRestarts.add(restart);
        const admittedAt = this.options.now?.() ?? Date.now();
        for (const message of ownRestored()) if (message.credentialHeld) message.credentialAdmittedAt = admittedAt;
      }
      prompt[bootstrapBinding]?.validate?.();
      this.pendingStartSessions.delete(sessionName);
      this.startingSessions.add(sessionName);
      const stash = this.stashedMessages.get(sessionName);
      const ports = this.options.reviewResume;
      const primary = ports ? this.reviewAttempt(sessionName, prompt) : undefined;
      // A delivery that woke the session is not another user message. Never let the
      // launcher inject it directly after its held copy was canceled or expired.
      const redelivery =
        primary &&
        (primary.terminal ||
          (!prompt._resumeStashedMessages &&
            stash?.some(
              (m) => m.launchPrompt && sameReviewAttempt(primary.start, ports?.threadStart(m.launchPrompt)),
            )));
      if (redelivery && !stash?.length) return;
      if (ports && stash && (redelivery || stash.some((m) => m.launchPrompt && ports.threadStart(m.launchPrompt)))) {
        const credentialHold = options.credentialResume || this.credentialWaiter.has(sessionName);
        expired.push(...this.pruneHeldMessages(sessionName, undefined, credentialHold));
        const snapshot = new Set(this.stashedMessages.get(sessionName) ?? []);
        let ready = false;
        // Same exclusion as review liveness (#1480): from this eligibility read through the
        // launch below, no liveness pass may retire or replace these attempts. A pass already
        // inside one of them wins; the held work waits for the next recheck.
        let entered = true;
        const enteredIds = new Set<string>();
        for (const message of snapshot) {
          const start = message.launchPrompt && ports.threadStart(message.launchPrompt);
          if (!start || enteredIds.has(start.requestId)) continue;
          enteredIds.add(start.requestId);
          const leave = tryEnterReviewAttempt(start.requestId);
          if (!leave) {
            entered = false;
            break;
          }
          leaveReviewAttempts.push(leave);
        }
        try {
          const checked = entered && (await this.reconcileHeldReviews(sessionName, snapshot));
          const current = this.stashedMessages.get(sessionName) ?? [];
          ready =
            checked && !current.some((m) => !snapshot.has(m) && m.launchPrompt && ports.threadStart(m.launchPrompt));
        } catch (error) {
          log.warn("Could not verify held review before launch", { sessionName, error });
        }
        // The lookup may have crossed the original deadline. Make this partition
        // and the launch one synchronous admission, including for fresh prompts.
        expired.push(...this.pruneHeldMessages(sessionName, undefined, credentialHold));
        const remaining = this.stashedMessages.get(sessionName) ?? [];
        if (!remaining.length) this.credentialWaiter.cancel(sessionName);
        // The PR read can expire or retire the leader. Its retry cannot
        // launch a successor or arm a credential wait on its behalf.
        if (options.retryLeader && this.firstOwnedStashed(sessionName) !== options.retryLeader) return;
        if (!ready && remaining.length) {
          if (!redelivery && !prompt._resumeStashedMessages) {
            persistQueuedPrompt(sessionName, prompt, getSessionByName(sessionName), prompt._agentId);
            stashPromptForStartingSession(sessionName, prompt, this.stashedMessages);
          }
          // The timer records review_deferred itself. A direct arrival can reach the
          // same wait without ever failing credential selection.
          if (options.credentialResume) throw new ReviewResumeDeferred();
          const session = getSessionByName(sessionName);
          if (session) {
            recordRuntimeTraceEvent({
              sessionKey: session.sessionKey,
              sessionName,
              eventType: "review.start.deferred",
              eventGroup: "runtime",
              status: "verification_pending",
            });
          } else {
            log.info("Waiting for review verification", { sessionName, outcome: "review_deferred" });
          }
          if (!this.credentialWaiter.has(sessionName)) {
            const provider = resolveRequestedRuntimeProvider({
              sessionProviderOverride: session?.runtimeProviderOverride,
              lastUsedProvider: session?.runtimeProvider,
              restartSnapshotProvider: prompt._daemonRestartResume?.runtimeProvider,
              agent: configStore.getConfig().agents[session?.agentId ?? prompt._agentId ?? ""] ?? {},
            }).value;
            this.credentialWaiter.arm(sessionName, {
              runtimeProvider: provider,
              agentId: session?.agentId,
              model: session?.modelOverride ?? undefined,
            });
          }
          return;
        }
        if (redelivery || (prompt._resumeStashedMessages && stash !== remaining)) {
          const rebuilt = rebuildForOwner(remaining);
          if (!rebuilt) {
            if (expired.length) this.releaseDroppedOrLeftEmpty(sessionName, restart, expired);
            return;
          }
          prompt = rebuilt;
        }
      }
      if (options.retryLeader && this.firstOwnedStashed(sessionName) !== options.retryLeader) return;
      assertRecoveryTarget(prompt, sessionName, this.streamingSessions.get(sessionName)?.sessionKey);
      const staleHolds = this.expireCredentialHoldsAtAdmission(sessionName);
      if (staleHolds.length) {
        expired.push(...staleHolds);
        if (prompt._resumeStashedMessages) {
          const rebuilt = rebuildForOwner(this.stashedMessages.get(sessionName) ?? []);
          if (!rebuilt) {
            this.releaseDroppedOrLeftEmpty(sessionName, restart, expired);
            return;
          }
          prompt = rebuilt;
        }
      }
      // The last point before a cold start: a returned restart report goes only to its origin (B29).
      if (this.refuseForeignRestartReport(sessionName, prompt)) return;
      if (!admitAutomationInput(sessionKeyForWork(sessionName), prompt, "reservation")) return;
      this.inFlightStartPrompts.set(sessionName, prompt);
      await startRuntimeSession({
        sessionName,
        prompt,
        configModel: this.options.getConfigModel(),
        instanceId: this.options.instanceId,
        streamingSessions: this.streamingSessions,
        stashedMessages: this.stashedMessages,
        beforeStashPull: (pending) => this.beforeInitialPull(sessionName, pending),
        judgeFirstPull: (messages) => this.readyForTransfer(sessionName, messages),
        holdPausedRecovery: (key) => this.holdPausedRecovery(sessionName, prompt, key),
        restartNotices: this.restartNotices,
        safeEmit: this.options.safeEmit,
        assertRestartNotices: () => {
          if (!options.deferStashOnCapacity) return;
          // The last input selected the route. A different notice may have
          // lost its binding during that lookup. Prune it in the refusal path.
          for (const input of this.stashedMessages.get(sessionName) ?? []) {
            const resolve = input.launchPrompt?.[resolveNativeWake];
            if (resolve && !resolve()) throw new RecoveryTargetChanged();
          }
        },
        onRuntimeRegistered: () => {
          registered = true;
          const live = this.streamingSessions.get(sessionName);
          if (live) {
            live.pendingMessages = live.pendingMessages.filter((message) => {
              const input = message.launchPrompt;
              return (
                !input?._backgroundTask?.originSessionKey || !this.refuseForeignRestartReport(sessionName, input, live)
              );
            });
            markRestartReportWakesAdmitted(sessionName, live, live.pendingMessages);
          }
          options.onRuntimeRegistered?.();
        },
        onTargetRefusedBeforeProvider: () => {
          // The provisional consumer is gone. Its reservation still fences the
          // stash until finally releases it and drains the surviving inputs.
          rearmSurvivors();
        },
        deferAbandonment: (id, reason) => this.pendingAbandonments.set(id, reason),
        drainPendingStarts: (failedTransfer) => {
          if (failedTransfer) this.failedSuccessorTransfers.add(failedTransfer);
          this.drainPendingStarts();
        },
        isRuntimeSessionHeld: (heldSessionName) => this.isRuntimeSessionHeld(heldSessionName),
        restartStashedSession: ({ sessionName: stashedSessionName, reason, ...cut }) =>
          this.restartStashedSession(stashedSessionName, reason, cut),
        onToolBarrierReleased: (releasedSessionName) => this.releaseQueuedPromptsAfterTool(releasedSessionName),
        holdForRuntimeCredential: ({ sessionName: heldSessionName, selection }) => {
          const now = this.options.now?.() ?? Date.now();
          for (const atom of this.stashedMessages.get(heldSessionName) ?? []) {
            atom.credentialDeadline ??= (atom.queuedAt ?? now) + RETAINED_REQUEST_TTL_MS;
          }
          this.credentialWaiter.arm(heldSessionName, selection, now);
        },
        crashRecovery: this.options.crashRecovery,
      });
    } catch (error) {
      // Both immediate and capacity-deferred launches can await a route plan.
      // Only a proven refusal before registration can release the survivors here.
      if (!(error instanceof RecoveryTargetChanged) || registered || !rearmSurvivors()) throw error;
    } finally {
      for (const leave of leaveReviewAttempts) leave();
      this.inFlightStartPrompts.delete(sessionName);
      this.startingSessions.delete(sessionName);
      this.pendingStartSessions.delete(sessionName);
      if (reserved) {
        this.releaseRuntimeSessionStartReservation(sessionName);
      }
      this.retryBlockedAfterTask();
      if (expired.length) await this.notifyCredentialExpiry(sessionName, expired);
      // A close during reservation or broker resolution can leave a person's
      // accepted follow-up behind the discarded producer. Release ownership first.
      if (
        reserved &&
        !this.streamingSessions.has(sessionName) &&
        !this.pendingStartSessions.has(sessionName) &&
        !this.startingSessions.has(sessionName) &&
        !this.credentialWaiter.has(sessionName) &&
        this.stashedMessages.has(sessionName) &&
        launchKey === sessionKeyForWork(sessionName) &&
        !acceptsRunInput(launchKey, prompt)
      ) {
        const run = runAtKey(launchKey);
        if (run?.status === "closed" && run.surface !== "headless") {
          const stash = this.stashedMessages.get(sessionName)!;
          const target = currentQueueOwner(sessionName);
          const contacts = stash.filter(
            (m) => matchesRestoredOwner(m, target) && humanInput(m.launchPrompt) && isCurrentBootstrapInput(m),
          );
          const successor = buildStashedRestartPrompt(contacts);
          if (successor && humanInput(successor)) {
            // The producer rolls back staged atoms by object identity. Transfer
            // ownership before starting the contact, retaining pending IDs so a
            // transport retry deduplicates without moving it behind later input.
            const selected = new Set(contacts);
            const queue = stash.flatMap((m) =>
              !matchesRestoredOwner(m, target) ? [m] : selected.has(m) ? [{ ...m }] : [],
            );
            this.stashedMessages.set(sessionName, queue);
            await this.startContactSuccessor(
              sessionName,
              successor,
              queue,
              { key: launchKey, runId: run.id },
              !!prompt._daemonRestartResume,
            );
          }
        }
      }
    }
  }

  // An ordinary job cannot re-enter a closed run on transport retry. Its
  // already accepted contacts need a retry owner independent of that job.
  // Tie ownership to this exact queue so draining or replacing it cancels
  // the retry without keeping any discarded messages alive.
  private async startContactSuccessor(
    name: string,
    prompt: RuntimeLaunchPrompt,
    queue: RuntimeUserMessage[],
    owner: { key: string; runId: string },
    transportOwnsFailure = false,
  ) {
    let resolved = false;
    try {
      await this.startStreamingSession(name, prompt);
      resolved = true;
    } finally {
      // The launcher may report a preparation failure and return normally.
      // A resolved start without a consumer transfers no responsibility.
      if (
        (resolved || !transportOwnsFailure) &&
        this.stashedMessages.get(name) === queue &&
        !this.streamingSessions.has(name) &&
        !this.credentialWaiter.has(name) &&
        !this.startingSessions.has(name) &&
        !this.pendingStartSessions.has(name)
      )
        this.contactRetries.set(queue, owner);
    }
  }

  private retryContactSuccessors() {
    if (!this.options.crashRecovery.acceptingDeliveries) return;
    for (const [name, queue] of this.stashedMessages) {
      const owner = this.contactRetries.get(queue);
      if (!owner) continue;
      const { key, runId } = owner;
      const run = runAtKey(key);
      if (
        sessionKeyForWork(name) !== key ||
        run?.id !== runId ||
        run.status !== "closed" ||
        run.surface === "headless"
      ) {
        this.contactRetries.delete(queue);
        continue;
      }
      if (
        this.streamingSessions.has(name) ||
        this.pendingStartSessions.has(name) ||
        this.startingSessions.has(name) ||
        this.startReservations.has(name) ||
        this.credentialWaiter.has(name) ||
        isWorkPaused(key)
      )
        continue;
      const target = currentQueueOwner(name);
      const contacts = queue.filter(
        (m) =>
          matchesRestoredOwner(m, target) &&
          humanInput(m.launchPrompt) &&
          isCurrentBootstrapInput(m) &&
          !restartContactConsumed(m, key),
      );
      const prompt = buildStashedRestartPrompt(contacts);
      if (!prompt || !humanInput(prompt)) {
        this.contactRetries.delete(queue);
        continue;
      }
      if (!this.hasRuntimeSessionPoolSlotForStart(name, prompt)) continue;
      this.contactRetries.delete(queue);
      const selected = new Set(contacts);
      const remaining = queue.filter((m) => !matchesRestoredOwner(m, target) || selected.has(m));
      this.stashedMessages.set(name, remaining);
      void this.startContactSuccessor(name, prompt, remaining, owner).catch((error) => {
        log.warn("Contact start retry failed", { sessionName: name, error });
      });
    }
  }

  private getStartReservationCount(): number {
    let count = 0;
    for (const sessionName of this.startReservations) {
      if (!this.streamingSessions.has(sessionName)) {
        count++;
      }
    }
    return count;
  }

  private getRuntimeSessionPoolUsedSlots(): number {
    return this.streamingSessions.size + this.getStartReservationCount();
  }

  private getBackgroundStartLimit(): number {
    return Math.max(0, this.options.maxConcurrentSessions - this.options.interactiveReservedSessions);
  }

  private resolveStartLane(
    sessionName?: string,
    prompt?: RuntimeLaunchPrompt,
    laneOverride?: RuntimeSessionStartLane,
  ): RuntimeSessionStartLane {
    return laneOverride ?? classifyRuntimeSessionStartLane(sessionName, prompt);
  }

  private hasRuntimeSessionPoolSlotForStart(
    sessionName?: string,
    prompt?: RuntimeLaunchPrompt,
    laneOverride?: RuntimeSessionStartLane,
  ): boolean {
    const used = this.getRuntimeSessionPoolUsedSlots();
    if (used >= this.options.maxConcurrentSessions) {
      return false;
    }
    const lane = this.resolveStartLane(sessionName, prompt, laneOverride);
    if (lane === "interactive" || this.options.interactiveReservedSessions <= 0) {
      return true;
    }
    return used < this.getBackgroundStartLimit();
  }

  private getRuntimeSessionPoolNoSlotReason(
    sessionName: string,
    prompt: RuntimeLaunchPrompt,
    laneOverride?: RuntimeSessionStartLane,
  ): "concurrency_limit" | "interactive_reserved_capacity" | "pending_start_backpressure" {
    if (
      this.resolveStartLane(sessionName, prompt, laneOverride) === "background" &&
      this.getRuntimeSessionPoolUsedSlots() < this.options.maxConcurrentSessions &&
      this.getRuntimeSessionPoolUsedSlots() >= this.getBackgroundStartLimit()
    ) {
      return "interactive_reserved_capacity";
    }
    return this.pendingStarts.length > 0 ? "pending_start_backpressure" : "concurrency_limit";
  }

  private resolvePendingStartTraceIdentity(
    sessionName: string,
    prompt: RuntimeLaunchPrompt,
  ): { sessionKey: string; agentId?: string | null } {
    const entry = getSessionByName(sessionName) ?? getSession(sessionName);
    return {
      sessionKey: entry?.sessionKey ?? sessionName,
      agentId: entry?.agentId ?? prompt._agentId ?? null,
    };
  }

  private async reserveRuntimeSessionStart(
    sessionName: string,
    prompt: RuntimeLaunchPrompt,
    options: { retainReleasedSlot?: boolean; deferStashOnCapacity?: boolean; retryLeader?: RuntimeUserMessage } = {},
  ): Promise<boolean> {
    if (this.startReservations.has(sessionName)) {
      return true;
    }

    if (options.retainReleasedSlot && !prompt._daemonRestartResume && !prompt._resumeStashedMessages) {
      this.startReservations.add(sessionName);
      return true;
    }

    this.reclaimIdleSessionsForStart(sessionName, prompt);
    if (!this.hasRuntimeSessionPoolSlotForStart(sessionName, prompt)) {
      // Fresh observations are best-effort. An already accepted stash has
      // a retry owner even when it belongs to an observer.
      const acceptedStash = prompt._resumeStashedMessages && this.stashedMessages.get(sessionName)?.length;
      if (isObserverRuntimeStart(sessionName, prompt) && !acceptedStash) {
        log.info("Dropping observer session start — runtime session pool busy", { sessionName });
        return false;
      }
      const capacity = this.describeStartCapacity(sessionName, prompt);
      const traceIdentity = this.resolvePendingStartTraceIdentity(sessionName, prompt);
      log.warn("Runtime start refused immediately", { sessionName, ...capacity });
      recordRuntimeTraceEvent({
        ...traceIdentity,
        sessionName,
        eventType: "dispatch.start_rejected",
        eventGroup: "dispatch",
        status: "rejected",
        source: prompt.source,
        messageId: prompt.context?.messageId ?? prompt.source?.sourceMessageId,
        payloadJson: { ...capacity, retryable: true },
      });
      // A provider restart already owns its stash. Only this pre-handoff
      // capacity refusal can defer it. The credential waiter owns its own retry.
      if (options.deferStashOnCapacity) {
        this.capacityBlockedRestarts.set(sessionName, options.retryLeader);
        return false;
      }
      // Do not acknowledge the delivery or copy it into an in-memory capacity queue.
      throw new RuntimeStartCapacityError(capacity);
    }

    this.startReservations.add(sessionName);
    return true;
  }

  /** See `RuntimeSessionDispatcherOptions.isRuntimeSessionHeld`. A check that fails holds nothing. */
  private isRuntimeSessionHeld(sessionName: string): boolean {
    try {
      return this.options.isRuntimeSessionHeld?.(sessionName) === true;
    } catch (error) {
      log.warn("Runtime session hold check failed", { sessionName, error });
      return false;
    }
  }

  /**
   * Idle enough to drop the handle. This is the shape both pool reclaim and
   * the rejected-account retirement share; the call hold is not part of it.
   */
  private isIdleHandle(sessionName: string, session: RuntimeHostStreamingSession): boolean {
    return (
      !isRuntimeSessionServing(session) &&
      // A provider-owned background task dies with the process; pool pressure
      // must not be the thing that loses its completion.
      !hasProcessBoundBackgroundWork(session) &&
      !this.startReservations.has(sessionName) &&
      !this.startingSessions.has(sessionName) &&
      !this.debounceStates.has(sessionName) &&
      !this.stashedMessages.get(sessionName)?.length
    );
  }

  /**
   * Pool pressure may take this handle. A live call holds it: idle between
   * turns is not idle. The hold does not apply to retiring a handle whose
   * account was rejected, which replaces the handle for the same session.
   */
  private isReclaimableForStart(sessionName: string, session: RuntimeHostStreamingSession): boolean {
    return this.isIdleHandle(sessionName, session) && !this.isRuntimeSessionHeld(sessionName);
  }

  private reclaimIdleSessionsForStart(sessionName: string, prompt: RuntimeLaunchPrompt): void {
    const candidates = [...this.streamingSessions.entries()]
      .filter(([name, session]) => session.done || this.isReclaimableForStart(name, session))
      .sort(([, a], [, b]) => a.lastActivity - b.lastActivity);
    const limit =
      this.resolveStartLane(sessionName, prompt) === "background" && this.options.interactiveReservedSessions > 0
        ? this.getBackgroundStartLimit()
        : this.options.maxConcurrentSessions;
    // Preserve idle state if even reclaiming every candidate cannot admit work.
    if (this.getRuntimeSessionPoolUsedSlots() - candidates.length >= limit) return;
    for (const [name, session] of candidates) {
      if (this.hasRuntimeSessionPoolSlotForStart(sessionName, prompt)) break;
      log.info("Reclaiming idle runtime session for admission", {
        sessionName: name,
        incomingSession: sessionName,
        idleMs: Date.now() - session.lastActivity,
      });
      shutdownRuntimeStreamingSession(session, "pool_pressure_idle_reclaim");
      // Reserve synchronously before yielding: another start cannot steal this slot.
      this.releaseRuntimeSessionSlot(name, { drainPendingStarts: false });
      markRuntimeLiveIdle(name, "idle evicted for runtime admission");
    }
  }

  private describeStartCapacity(
    sessionName: string,
    prompt: RuntimeLaunchPrompt,
    queuePosition: number | null = null,
  ): RuntimeStartCapacitySnapshot {
    const now = Date.now();
    const occupants: RuntimeStartCapacitySnapshot["occupants"] = [...this.streamingSessions].map(([name, session]) => ({
      sessionName: name,
      agentId: session.agentId,
      provider: session.queryHandle.provider,
      state: session.starting
        ? "starting"
        : session.toolRunning
          ? "tool"
          : session.compacting
            ? "compacting"
            : session.turnActive
              ? "running"
              : isRuntimeSessionServing(session)
                ? "pending"
                : "idle",
      inactiveMs: Math.max(0, now - session.lastActivity),
    }));
    for (const name of this.startReservations) {
      if (this.streamingSessions.has(name)) continue;
      occupants.push({
        sessionName: name,
        agentId: this.inFlightStartPrompts.get(name)?._agentId ?? "unknown",
        state: "reserved",
        inactiveMs: 0,
      });
    }
    const byAgent = new Map<string, number>();
    for (const occupant of occupants) byAgent.set(occupant.agentId, (byAgent.get(occupant.agentId) ?? 0) + 1);
    const largest = [...byAgent].sort((a, b) => b[1] - a[1])[0];
    return {
      lane: classifyRuntimeSessionStartLane(sessionName, prompt),
      reason: this.getRuntimeSessionPoolNoSlotReason(sessionName, prompt),
      active: this.streamingSessions.size,
      reserved: this.getStartReservationCount(),
      max: this.options.maxConcurrentSessions,
      backgroundLimit: this.getBackgroundStartLimit(),
      queuePosition,
      occupants,
      largestConsumer: largest ? { agentId: largest[0], slots: largest[1] } : null,
    };
  }

  private releaseRuntimeSessionStartReservation(sessionName: string): void {
    const released = this.startReservations.delete(sessionName);
    if (released && !this.streamingSessions.has(sessionName)) {
      this.drainPendingStarts();
    }
  }

  private releaseRuntimeSessionSlot(sessionName: string, options: { drainPendingStarts?: boolean } = {}): boolean {
    this.clearBarrierStuckAlert(sessionName);
    const released = this.streamingSessions.delete(sessionName);
    if (released && (options.drainPendingStarts ?? true)) {
      this.drainPendingStarts();
    }
    return released;
  }

  private scheduleBarrierStuckAlert(
    sessionName: string,
    session: RuntimeHostStreamingSession,
    barrier: DeliveryBarrier,
    sessionKey = sessionName,
    prompt?: RuntimeLaunchPrompt,
  ): void {
    if (this.barrierStuckTimers.has(sessionName) || this.barrierStuckAlerted.has(sessionName)) {
      return;
    }
    const timeoutMs = resolveBarrierStuckAlertMs();
    const timer = setTimeout(() => {
      this.barrierStuckTimers.delete(sessionName);
      const current = this.streamingSessions.get(sessionName);
      if (current !== session || current.done) {
        return;
      }
      if (hasDeliverableRuntimeMessages(sessionName, current)) {
        return;
      }
      this.barrierStuckAlerted.add(sessionName);
      const blockedBarrier = describeDeliveryBarrier(barrier);
      log.warn("Delivery barrier still blocking queued prompts", {
        sessionName,
        queueSize: current.pendingMessages.length,
        barrier: blockedBarrier,
        tool: current.currentToolName,
        turnActive: current.turnActive,
        toolRunning: current.toolRunning,
        timeoutMs,
      });
      recordRuntimeTraceEvent({
        sessionKey,
        sessionName,
        agentId: current.agentId,
        runId: current.traceRunId,
        turnId: current.currentTraceTurnId,
        provider: current.queryHandle.provider,
        model: current.currentModel,
        eventType: "dispatch.barrier_stuck",
        eventGroup: "dispatch",
        status: "blocked",
        source: prompt?.source ?? current.currentSource,
        messageId: prompt?.context?.messageId,
        payloadJson: {
          reason: "waiting_for_barrier",
          barrier: blockedBarrier,
          barrierSource: prompt?.deliveryBarrierSource ?? null,
          queueSize: current.pendingMessages.length,
          timeoutMs,
          sessionState: describeSessionState(current),
        },
      });
      this.options
        .safeEmit(`ravi.session.${sessionName}.runtime`, {
          type: "dispatch.barrier_stuck",
          provider: current.queryHandle.provider,
          reason: "waiting_for_barrier",
          barrier: blockedBarrier,
          barrierSource: prompt?.deliveryBarrierSource ?? null,
          queueSize: current.pendingMessages.length,
          timeoutMs,
          sessionState: describeSessionState(current),
          timestamp: new Date().toISOString(),
        })
        .catch((error) => {
          log.warn("Failed to emit dispatch.barrier_stuck event", { sessionName, error });
        });
    }, timeoutMs);
    timer.unref?.();
    this.barrierStuckTimers.set(sessionName, timer);
  }

  /**
   * A message held behind an open approval card, or behind a question an MCP
   * server asked inside the turn's tool call, gets one line right away, so the
   * person knows why nothing answers. Once per turn credential.
   */
  private noticePendingApprovalHold(
    sessionName: string,
    session: RuntimeHostStreamingSession,
    prompt: RuntimeLaunchPrompt,
    sessionKey: string,
  ): void {
    if (prompt._cronReplyMissing) return;
    const credential = session.currentRuntimeContextKey;
    const target = pendingApprovalHoldNoticeTarget({
      credential,
      noticedCredential: this.pendingApprovalHoldNoticed.get(sessionName),
      prompt,
      resolveTarget: () =>
        resolveSessionOutputTargetPreserving({
          sessionKey,
          fallback: prompt.source,
          previous: session.lastBoundReplyTarget ?? session.currentReplyTarget ?? undefined,
        }).target,
    });
    if (!target || !credential) return;
    this.pendingApprovalHoldNoticed.set(sessionName, credential);
    this.options
      .safeEmit(`ravi.session.${sessionName}.response`, {
        response: pendingApprovalHoldNotice(sessionName, session),
        target,
        _emitId: Math.random().toString(36).slice(2, 8),
        _instanceId: this.options.instanceId,
        _pid: process.pid,
        _v: 2,
      })
      .catch((error) => {
        log.warn("Failed to tell the person their message waits on an approval", { sessionName, error });
      });
  }

  private clearBarrierStuckAlert(sessionName: string): void {
    const timer = this.barrierStuckTimers.get(sessionName);
    if (timer) {
      clearTimeout(timer);
      this.barrierStuckTimers.delete(sessionName);
    }
    this.barrierStuckAlerted.delete(sessionName);
  }

  private resolveStashedName(name: string, atom: RuntimeUserMessage): string | undefined {
    const prompt = atom.launchPrompt;
    const target = prompt?.[recoveryTarget];
    if (!prompt || !target) return name;
    const resolved = resolveRetainedStartTarget({
      sessionName: name,
      sessionKey: target.sessionKey,
      sessionCreatedAt: target.createdAt,
      prompt,
    });
    if ("invalid" in resolved) {
      recordRuntimeTraceEvent({
        sessionKey: target.sessionKey,
        sessionName: name,
        eventGroup: "dispatch",
        eventType: "dispatch.bound_input_dropped",
        status: "cancelled",
        payloadJson: { pendingId: atom.pendingId, reason: resolved.invalid },
      });
      return;
    }
    return resolved.sessionName;
  }

  // A notice can lose its binding after backoff or while a slot is reserved.
  // Remove just that input before its envelope can veto unrelated work.
  private refreshRestartNotices(
    name: string,
    { reconciled, retryLeader }: { reconciled?: boolean; retryLeader?: RuntimeUserMessage } = {},
  ): { retryLeader?: RuntimeUserMessage } | undefined {
    const queue = this.stashedMessages.get(name);
    if (
      !queue?.some(
        (m) =>
          m.launchPrompt?.[resolveNativeWake] ||
          m.restartNativeWake ||
          m.launchPrompt?._backgroundTask ||
          m.launchPrompt?._nativeWakeId !== undefined,
      )
    )
      return undefined;
    const kept = queue.filter((m) => !this.invalidHeldWake(name, m));
    if (kept.length !== queue.length) {
      if (kept.length) this.stashedMessages.set(name, kept);
      else this.stashedMessages.delete(name);
    }
    if (!reconciled) this.reconcileTransportStash(name);
    if (this.stashedMessages.get(name) === queue) return undefined;
    // Only this filter can prove the failed leader itself lost its binding.
    // Its retry ends here. Surviving work competes for a fresh start. A moved
    // or replaced queue must still pass the original leader check.
    if (retryLeader && queue[0] === retryLeader && kept[0] !== retryLeader) return {};
    return { retryLeader };
  }

  private reconcileTransportStash(name: string): void {
    const queue = this.stashedMessages.get(name);
    if (!queue?.length) return;
    const resolved = queue.map((atom) => ({ atom, to: this.resolveStashedName(name, atom) }));
    const keep = resolved.filter((m) => m.to === name).map((m) => m.atom);
    if (keep.length === queue.length) return;
    if (keep.length) this.stashedMessages.set(name, keep);
    else this.stashedMessages.delete(name);
    for (const { atom, to } of resolved) {
      if (!to || to === name) continue;
      const destination = appendUniqueRuntimeMessagesToStash(to, [atom], this.stashedMessages);
      destination.sort((a, b) => (a.queuedAt ?? 0) - (b.queuedAt ?? 0));
      const live = this.streamingSessions.get(to);
      if (live && !live.done) this.transferToLive(to, live);
      else if (!this.credentialWaiter.has(to)) this.capacityBlockedRestarts.set(to, undefined);
    }
  }

  private async waitForTransportRestartBackoff(backoffMs: number): Promise<void> {
    await new Promise<void>((resolve) => setTimeout(resolve, backoffMs));
  }

  private async restartStashedSession(
    sessionName: string,
    reason: string,
    options: {
      cutProvider?: RuntimeProviderId;
      cutSource?: RuntimeLaunchPrompt["source"];
      cutToolName?: string;
    } = {},
  ): Promise<void> {
    if (reason !== "runtime_credential_available") this.refreshRestartNotices(sessionName);
    this.retainReassignedStash(sessionName);
    const current = this.stashedMessages.get(sessionName);
    if (!current) return;
    const owner = currentQueueOwner(sessionName);
    const admitted = (message: RuntimeUserMessage) =>
      acceptsRunInput(sessionKeyForWork(sessionName), message.launchPrompt);
    // A name can hold several generations. Only vet and remove this owner's atoms.
    const stashed: RuntimeUserMessage[] = [];
    const keep = current.filter((message) => {
      if (!matchesRestoredOwner(message, owner)) return true;
      if (!isCurrentBootstrapInput(message) || !admitted(message)) return false;
      stashed.push(message);
      return true;
    });
    if (!keep.length) this.stashedMessages.delete(sessionName);
    else if (keep.length !== current.length) this.stashedMessages.set(sessionName, keep);
    if (!stashed.length) return;
    let prompt = buildStashedRestartPrompt(stashed);
    if (!prompt) {
      return;
    }

    let traceIdentity = this.resolvePendingStartTraceIdentity(sessionName, prompt);
    const maxRestartAttempts = RUNTIME_RECOVERY_RESTART_LIMITS[reason];
    const previousRestarts = this.runtimeRecoveryRestartAttempts.get(sessionName);
    const restartAttempt = maxRestartAttempts === undefined ? undefined : (previousRestarts?.[reason] ?? 0) + 1;
    if (restartAttempt !== undefined && maxRestartAttempts !== undefined && restartAttempt > maxRestartAttempts) {
      recordRuntimeTraceEvent({
        sessionKey: traceIdentity.sessionKey,
        sessionName,
        agentId: traceIdentity.agentId ?? prompt._agentId,
        provider: prompt._runtimeProviderId,
        eventType: "dispatch.restart_suppressed",
        eventGroup: "dispatch",
        status: "blocked",
        source: prompt.source,
        messageId: prompt.context?.messageId,
        error: RUNTIME_RESTART_EXHAUSTED_ERROR,
        payloadJson: {
          reason,
          restartAttempts: maxRestartAttempts,
          stashedQueueSize: stashed.length,
          resumeStashedMessages: true,
          userResponseSuppressed: true,
        },
      });
      updateRuntimeLiveState(sessionName, {
        activity: "blocked",
        summary: RUNTIME_RESTART_EXHAUSTED_ERROR,
        agentId: traceIdentity.agentId ?? prompt._agentId,
        provider: prompt._runtimeProviderId,
        source: prompt.source,
      });
      await this.options
        .safeEmit(`ravi.session.${sessionName}.runtime`, {
          type: "dispatch.restart_suppressed",
          reason,
          restartAttempts: maxRestartAttempts,
          stashedQueueSize: stashed.length,
          resumeStashedMessages: true,
          userResponseSuppressed: true,
          error: RUNTIME_RESTART_EXHAUSTED_ERROR,
          ...(prompt.source ? { _source: prompt.source } : {}),
          timestamp: new Date().toISOString(),
        })
        .catch((error) => {
          log.warn("Failed to emit suppressed runtime restart event", { sessionName, reason, error });
        });

      // A failed automatic attempt is silent. Exhaustion changes what the person must do.
      // Consult each original input, never the synthetic restart envelope or the last attachment.
      for (const { launchPrompt } of stashed) {
        if (!launchPrompt) continue;
        const target = failureNoticeSource(launchPrompt);
        if (!target) continue;
        const notice = createFailureNotice(
          target,
          options.cutProvider ?? launchPrompt._runtimeProviderId ?? null,
          RUNTIME_RECOVERY_EXHAUSTED_USER_MESSAGE,
        );
        await publishFailureNotice(notice, async (emitId) =>
          nats.emit(`ravi.session.${sessionName}.response`, {
            response: formatUserFacingTurnFailure(RUNTIME_RECOVERY_EXHAUSTED_USER_MESSAGE),
            target,
            _emitId: emitId,
            _instanceId: this.options.instanceId,
            _pid: process.pid,
            _v: 2,
          }),
        ).catch((error) => {
          log.warn("Failed to emit exhausted runtime recovery notice", { sessionName, reason, error });
        });
      }
      log.error("Runtime recovery exhausted; stopped automatic restarts", {
        sessionName,
        sessionKey: traceIdentity.sessionKey,
        agentId: traceIdentity.agentId ?? prompt._agentId,
        provider: prompt._runtimeProviderId,
        reason,
        restartAttempts: maxRestartAttempts,
        stashedQueueSize: stashed.length,
      });
      await this.options
        .notifyRuntimeRecoveryExhausted({
          sessionKey: traceIdentity.sessionKey,
          sessionName,
          ...((traceIdentity.agentId ?? prompt._agentId) ? { agentId: traceIdentity.agentId ?? prompt._agentId } : {}),
          ...(prompt._runtimeProviderId ? { provider: prompt._runtimeProviderId } : {}),
          reason,
          restartAttempts: maxRestartAttempts,
          stashedQueueSize: stashed.length,
          ...((prompt.context?.messageId ?? prompt.source?.sourceMessageId)
            ? { sourceMessageId: prompt.context?.messageId ?? prompt.source?.sourceMessageId }
            : {}),
        })
        .catch((error) => {
          log.warn("Failed to notify operator about exhausted runtime recovery", {
            sessionName,
            reason,
            error,
          });
        });
      return;
    }
    if (restartAttempt !== undefined) {
      this.runtimeRecoveryRestartAttempts.set(sessionName, {
        ...previousRestarts,
        [reason]: restartAttempt,
      });
    }

    const backoffMs = resolveTransportRestartBackoffMs(reason, restartAttempt);
    if (backoffMs > 0) {
      log.info("Backing off before restarting session after provider transport failure", {
        sessionName,
        reason,
        restartAttempt,
        backoffMs,
      });
      // Reserve the session for the whole backoff. The failed provider was
      // already removed, so without this reservation an inbound prompt can
      // start a replacement while we sleep and the restart below would then
      // start a second provider for the same session. While the session is
      // pending, `handlePromptImmediate` queues prompts into the stash instead
      // of starting a competing session.
      this.pendingStartSessions.add(sessionName);
      try {
        await this.waitForTransportRestartBackoff(backoffMs);
      } finally {
        this.pendingStartSessions.delete(sessionName);
      }

      this.retainReassignedStash(sessionName);
      this.reconcileTransportStash(sessionName);
      this.refreshRestartNotices(sessionName, { reconciled: true });
      const liveAfterBackoff = this.streamingSessions.get(sessionName);
      if (liveAfterBackoff && !liveAfterBackoff.done) {
        // Someone else won the race while we slept. Never start a second
        // provider: hand any prompts that queued during the backoff to the
        // live session instead.
        const handedOffPrompts = this.transferToLive(sessionName, liveAfterBackoff);
        log.info("Skipping restart: a replacement provider started during backoff", {
          sessionName,
          reason,
          handedOffPrompts,
        });
        recordRuntimeTraceEvent({
          sessionKey: traceIdentity.sessionKey,
          sessionName,
          agentId: traceIdentity.agentId ?? prompt._agentId,
          provider: prompt._runtimeProviderId,
          eventType: "dispatch.restart_skipped",
          eventGroup: "dispatch",
          status: "skipped",
          source: prompt.source,
          messageId: prompt.context?.messageId,
          payloadJson: {
            reason,
            skippedReason: "replacement_started_during_backoff",
            handedOffPrompts,
          },
        });
        return;
      }

      // Rebuild from the freshest stash: a prompt may have queued while we
      // slept, and the restart must not replay the stale pre-backoff prompt.
      // The name may have a new owner by now: the previous owner's inputs already moved to its own name
      // (reconcileTransportStash), so the start takes only the current owner's inputs, never another's.
      const currentOwner = currentQueueOwner(sessionName);
      if (owner && !currentOwner) return;
      // A name that had no session when the restart began has no previous owner to protect: its unstamped inputs
      // were accepted for the name itself, and the first session to own it takes them. An input stamped for any
      // other owner never starts here (COR-N3).
      const refreshedStash =
        this.stashedMessages.get(sessionName)?.filter((m) => matchesRestoredOwner(m, currentOwner)) ?? [];
      const refreshedPrompt = refreshedStash.length > 0 ? buildStashedRestartPrompt(refreshedStash) : null;
      if (!refreshedPrompt) {
        return;
      }
      prompt = refreshedStash.every(admitted)
        ? refreshedPrompt
        : buildStashedRestartPrompt(refreshedStash.filter(admitted));
      if (!prompt) return;
      traceIdentity = this.resolvePendingStartTraceIdentity(sessionName, prompt);
    }

    recordRuntimeTraceEvent({
      sessionKey: traceIdentity.sessionKey,
      sessionName,
      agentId: traceIdentity.agentId ?? prompt._agentId,
      provider: prompt._runtimeProviderId,
      eventType: "dispatch.restart_requested",
      eventGroup: "dispatch",
      status: "requested",
      source: prompt.source,
      messageId: prompt.context?.messageId,
      payloadJson: {
        reason,
        ...(restartAttempt !== undefined
          ? {
              restartAttempt,
              maxRestartAttempts,
            }
          : {}),
        stashedQueueSize: stashed.length,
        resumeStashedMessages: true,
      },
    });

    if (!acceptsRunInput(sessionKeyForWork(sessionName), prompt)) return;
    // Admitted (a suppressed restart records nothing): the notice waits, bound to the cut surface, for the
    // first delivered turn of that surface, whichever runtime delivers it.
    recordRuntimeRestartNotice(this.restartNotices, sessionName, reason, options.cutSource, {
      cutToolName: options.cutToolName,
    });
    await this.startStreamingSession(
      sessionName,
      prompt,
      reason === "runtime_credential_available"
        ? { retainReleasedSlot: false, ...(this.options.reviewResume ? { credentialResume: true } : {}) }
        : { deferStashOnCapacity: true },
    );
  }

  drainPendingStarts(): void {
    while (this.pendingStarts.length > 0) {
      let nextIndex = this.findDrainablePendingStartIndex("interactive");
      if (nextIndex < 0) {
        nextIndex = this.findDrainablePendingStartIndex();
      }
      if (nextIndex < 0) {
        break;
      }
      const next = this.pendingStarts.splice(nextIndex, 1)[0];
      if (!next) {
        break;
      }
      if (next.cancelled) {
        this.clearPendingStartTimeout(next);
        continue;
      }
      this.clearPendingStartTimeout(next);
      this.startReservations.add(next.sessionName);
      log.info("Dequeuing pending session start", {
        sessionName: next.sessionName,
        active: this.streamingSessions.size,
        reserved: this.getStartReservationCount(),
        queued: this.pendingStarts.length,
        max: this.options.maxConcurrentSessions,
        lane: this.resolveStartLane(next.sessionName, next.prompt, next.lane),
        interactiveReserved: this.options.interactiveReservedSessions,
        backgroundLimit: this.getBackgroundStartLimit(),
      });
      next.resolve();
    }
    this.retryBlockedAfterTask();
    this.drainBlockedRestarts();
  }

  /** The first stashed input the name's current owner can take: the leader of its capacity retry (SEG-N1, COR-N1). */
  private firstOwnedStashed(name: string): RuntimeUserMessage | undefined {
    const owner = currentQueueOwner(name);
    return this.stashedMessages.get(name)?.find((m) => isCurrentBootstrapInput(m) && matchesRestoredOwner(m, owner));
  }

  private drainBlockedRestarts(): void {
    for (const [name, scheduledLeader] of this.capacityBlockedRestarts) {
      if (
        this.streamingSessions.has(name) ||
        this.credentialWaiter.has(name) ||
        !this.stashedMessages.get(name)?.length
      ) {
        this.capacityBlockedRestarts.delete(name);
        continue;
      }
      if (this.pendingStartSessions.has(name) || this.startingSessions.has(name) || this.startReservations.has(name))
        continue;
      if (isWorkPaused(sessionKeyForWork(name))) continue;
      const change = this.refreshRestartNotices(name, { retryLeader: scheduledLeader });
      const retryLeader = change ? change.retryLeader : scheduledLeader;
      if (scheduledLeader !== retryLeader) this.capacityBlockedRestarts.set(name, retryLeader);
      this.retainReassignedStash(name);
      const stash = this.stashedMessages.get(name)?.filter(isCurrentBootstrapInput) ?? [];
      // The start's envelope comes only from the current owner's inputs; another owner's stay in the stash (SEG-N1).
      const owner = currentQueueOwner(name);
      const owned = stash.filter((m) => matchesRestoredOwner(m, owner));
      const prompt = buildStashedRestartPrompt(owned);
      if (!prompt) {
        this.capacityBlockedRestarts.delete(name);
        if (stash.length) this.stashedMessages.set(name, stash);
        else this.stashedMessages.delete(name);
        continue;
      }
      if (retryLeader && owned[0] !== retryLeader) {
        this.capacityBlockedRestarts.delete(name);
        this.stashedMessages.set(name, stash);
        continue;
      }
      // Apply admission pressure even when the idle TTL is disabled. If
      // reclaiming every candidate is insufficient, preserve them all.
      if (!this.hasRuntimeSessionPoolSlotForStart(name, prompt)) {
        this.reclaimIdleSessionsForStart(name, prompt);
        if (!this.hasRuntimeSessionPoolSlotForStart(name, prompt)) break;
      }
      // Take the marker before yielding, without charging a transport retry.
      this.capacityBlockedRestarts.delete(name);
      this.stashedMessages.set(name, stash);
      let registered = false;
      void this.startStreamingSession(name, prompt, {
        deferStashOnCapacity: true,
        retryLeader,
        onRuntimeRegistered: () => {
          registered = true;
        },
      }).catch((error) => {
        // Registration is an irreversible boundary even if the handle has already left.
        // Only retry the same unclaimed input once, on a later release or sweep.
        // The retry belongs to the current owner's first input, the same one the drain compares (COR-N1 of 80a90e0).
        const first = owned[0];
        const retry = Boolean(
          first &&
            !registered &&
            !this.retriedRestartInputs.has(first) &&
            this.firstOwnedStashed(name) === first &&
            !this.streamingSessions.has(name) &&
            !this.credentialWaiter.has(name) &&
            !this.pendingStartSessions.has(name) &&
            !this.startingSessions.has(name) &&
            !this.startReservations.has(name),
        );
        if (first && retry) {
          this.retriedRestartInputs.add(first);
          this.capacityBlockedRestarts.set(name, first);
        }
        log.warn("Failed to start a capacity-deferred stash", { sessionName: name, retry, error });
      });
    }
  }

  promotePendingStartLane(sessionName: string, prompt: RuntimeLaunchPrompt): boolean {
    const incomingLane = classifyRuntimeSessionStartLane(sessionName, prompt);
    if (incomingLane !== "interactive") {
      return false;
    }
    this.dropQueuedObserverPendingStarts();
    const index = this.pendingStarts.findIndex(
      (candidate) => candidate.sessionName === sessionName && !candidate.cancelled,
    );
    if (index < 0) {
      return false;
    }
    const pending = this.pendingStarts[index]!;
    const previousLane = this.resolveStartLane(pending.sessionName, pending.prompt, pending.lane);
    pending.lane = "interactive";
    if (index > 0) {
      this.pendingStarts.splice(index, 1);
      this.pendingStarts.unshift(pending);
    }
    if (previousLane === "interactive") {
      this.drainPendingStarts();
      return false;
    }
    log.info("Promoted pending session start to interactive", {
      sessionName,
      previousLane,
      queued: this.pendingStarts.length,
    });
    this.drainPendingStarts();
    return true;
  }

  reclaimNonServingRuntimeSessions(now = Date.now()): {
    idleEvicted: string[];
    stuckReleased: string[];
    orphanTasks: string[];
    timedOutStarts: string[];
  } {
    this.retrySuccessorTransfers();
    const idleEvicted: string[] = [];
    const stuckReleased: string[] = [];
    // A notice whose session never comes back expires here, not only when its session runs again.
    pruneExpiredRuntimeRestartNotices(this.restartNotices, now);
    const idleTtlMs = this.idleSessionTtlMs();
    const stuckAfterMs = this.turnInactivityMs();

    for (const [sessionName, session] of this.streamingSessions) {
      if (session.done) {
        if (this.holdsClosingSlot(sessionName, session, now)) continue;
        this.releaseRuntimeSessionSlot(sessionName);
        continue;
      }
      const idleMs = session.lastActivity ? now - session.lastActivity : now;
      const servingWork =
        session.starting ||
        session.turnActive ||
        session.compacting ||
        session.toolRunning ||
        session.pendingMessages.length > 0 ||
        Boolean(session.pendingWake);
      if (!servingWork && idleTtlMs > 0 && idleMs >= idleTtlMs && !this.isRuntimeSessionHeld(sessionName)) {
        // Pending background work is not idleness: the completion would die
        // with the provider process (bug 081dac32).
        const decision = decideIdleEviction({
          sessionName,
          holder: session,
          idleMs,
          idleTtlMs,
          backgroundTtlMs: this.backgroundTaskTtlMs(),
        });
        if (!decision.evict) continue;
        const reason = decision.reason === "background_task_ttl" ? BACKGROUND_TASK_LOST_REASON : "idle_session_ttl";
        log.info("Reclaiming idle runtime session", { sessionName, idleMs, timeoutMs: idleTtlMs, reason });
        shutdownRuntimeStreamingSession(session, reason);
        this.releaseRuntimeSessionSlot(sessionName);
        markRuntimeLiveIdle(sessionName, "idle evicted");
        idleEvicted.push(sessionName);
        // One wake per origin execution: each is admitted, or fenced, on its own origin (B2 of #1500).
        for (const group of expiredNativeTaskGroups(decision.lostNativeTasks, sessionName, session.backgroundTaskOwner))
          this.reportLostBackgroundTasks(
            session,
            sessionName,
            buildBackgroundTaskLostPrompt({ tasks: group, idleMs }),
            nativeTaskWakeMeta("native_task_lost", group),
          );
        continue;
      }
      if (servingWork && (session.turnActive || session.toolRunning || session.starting) && idleMs >= stuckAfterMs) {
        log.warn("Reclaiming stuck runtime session", { sessionName, idleMs, timeoutMs: stuckAfterMs });
        if (session.pendingMessages.length > 0) {
          stashPendingRuntimeMessages(sessionName, session, this.stashedMessages, {
            crashRecovery: this.options.crashRecovery,
          });
        }
        shutdownRuntimeStreamingSession(session, STUCK_SESSION_RECLAIM_REASON);
        const hasQueuedPrompts = (this.stashedMessages.get(sessionName)?.length ?? 0) > 0;
        this.releaseRuntimeSessionSlot(sessionName, hasQueuedPrompts ? { drainPendingStarts: false } : undefined);
        markRuntimeLiveIdle(sessionName, "stuck reclaimed");
        stuckReleased.push(sessionName);
        if (hasQueuedPrompts) {
          // Prompts that arrived while the turn was stuck never reached the
          // provider. Without a restart they wait in the stash until the
          // person writes again, so the reply they asked for never comes.
          // The slot was released without draining so the restart can take it.
          // A suppressed restart (limit reached) or a failed one must still
          // hand the slot to other waiting starts; draining is idempotent.
          void this.restartStashedSession(sessionName, STUCK_SESSION_RECLAIM_REASON, {
            cutProvider: session.queryHandle.provider,
            cutSource: session.currentSource,
            cutToolName: session.currentToolName,
          })
            .catch((error) => {
              log.error("Could not restart a reclaimed session to deliver its queued prompts", {
                sessionName,
                error,
              });
            })
            .finally(() => this.drainPendingStarts());
        } else {
          // Nothing waits, so nothing restarts now, but the turn was cut all the same: the session's next
          // runtime resumes a history with the cut tool call in it, and its first turn of that chat says so.
          recordRuntimeRestartNotice(
            this.restartNotices,
            sessionName,
            STUCK_SESSION_RECLAIM_REASON,
            session.currentSource,
            {
              cutToolName: session.currentToolName,
            },
          );
        }
      }
    }

    const observerReclaimed = this.reclaimIdleObserverSessions(now, { drainPendingStarts: true });
    idleEvicted.push(...observerReclaimed);
    const orphanTasks = this.auditOrphanTaskSessions();
    const timedOutStarts = this.failExpiredPendingStarts(now);
    this.retryContactSuccessors();
    return { idleEvicted, stuckReleased, orphanTasks, timedOutStarts };
  }

  private reportLostBackgroundTasks(
    session: RuntimeHostStreamingSession,
    sessionName: string,
    prompt: string,
    meta: BackgroundWakeMeta,
  ): void {
    const taskIds = meta.taskIds;
    if (!session.backgroundTaskOwner) {
      log.error("Missing owner for expired native tasks", { sessionName, taskIds });
      return;
    }
    void deliverBackgroundWake({
      sessionName,
      prompt,
      meta,
      publish: boundTaskPublisher(session.backgroundTaskOwner, sessionName, this.options.publishBackgroundWake),
      onAttemptFailed: ({ error, attempt, willRetry }) => {
        log.error("Could not report lost background tasks; the session owes an answer", {
          sessionName,
          taskIds,
          attempt,
          willRetry,
          error,
        });
      },
    });
  }

  /**
   * Hold a stateless observer delivery until the observer's live runtime finishes its turn, then
   * dispatch it again (which retires that runtime). One queue per session keeps delivery order.
   */
  private deferStatelessObservation(
    sessionName: string,
    prompt: RuntimeLaunchPrompt,
    canonicalSessionKey?: string,
  ): void {
    const queued = this.statelessObservationWaits.get(sessionName);
    if (queued) {
      queued.prompts.push(prompt);
      return;
    }
    const wait = { prompts: [prompt], since: Date.now() };
    this.statelessObservationWaits.set(sessionName, wait);
    log.info("Holding a stateless observer delivery until the observer turn ends", { sessionName });
    const tick = () => {
      const live = this.streamingSessions.get(sessionName);
      const timedOut = Date.now() - wait.since > STATELESS_OBSERVATION_MAX_WAIT_MS;
      if (live && !live.done && runtimeSessionIsServing(live) && !timedOut) {
        setTimeout(tick, STATELESS_OBSERVATION_POLL_MS).unref?.();
        return;
      }
      // Release the queue before dispatching: anything still waiting is re-queued behind this one.
      this.statelessObservationWaits.delete(sessionName);
      const [next, ...rest] = wait.prompts;
      if (!next) return;
      if (timedOut) {
        log.warn("Stateless observer delivery waited too long; delivering into the live conversation", {
          sessionName,
          waitedMs: Date.now() - wait.since,
        });
      }
      const delivery: RuntimeLaunchPrompt =
        timedOut && next._observation ? { ...next, _observation: { ...next._observation, memory: undefined } } : next;
      void this.handlePromptImmediate(sessionName, delivery, canonicalSessionKey)
        .catch((error) => log.error("Stateless observer delivery failed", { sessionName, error }))
        .finally(() => {
          for (const other of rest) void this.handlePromptImmediate(sessionName, other, canonicalSessionKey);
        });
    };
    setTimeout(tick, STATELESS_OBSERVATION_POLL_MS).unref?.();
  }

  /**
   * A `done` session whose event loop is still closing the provider keeps its
   * slot: the loop releases it and restarts any stashed recovery. Taking it
   * from a periodic sweep makes the loop skip that restart and strands the
   * queue (25/11). Only a cleanup that has not finished within the turn
   * inactivity window, timed from when it was first seen closing (not from the
   * last turn event), is released, with a warning.
   */
  private holdsClosingSlot(sessionName: string, session: RuntimeHostStreamingSession, now: number): boolean {
    if (!session.done || isReleasableDoneRuntimeSession(session)) return false;
    session.closingObservedAt ??= now;
    const closingMs = now - session.closingObservedAt;
    const timeoutMs = this.turnInactivityMs();
    if (closingMs < timeoutMs) return true;
    log.warn("Releasing a finished runtime session whose event loop never settled its slot", {
      sessionName,
      closingMs,
      timeoutMs,
      stashedQueueSize: this.stashedMessages.get(sessionName)?.length ?? 0,
    });
    return false;
  }

  reclaimIdleObserverSessions(now = Date.now(), options: { drainPendingStarts?: boolean } = {}): string[] {
    const reclaimed: string[] = [];
    for (const [sessionName, session] of this.streamingSessions) {
      if (!isObserverRuntimeSessionName(sessionName)) continue;
      if (this.holdsClosingSlot(sessionName, session, now)) continue;
      if (runtimeSessionIsServing(session)) continue;
      const idleMs = session.lastActivity ? now - session.lastActivity : now;
      log.info("Reclaiming idle observer runtime session", { sessionName, idleMs });
      shutdownRuntimeStreamingSession(session, "idle_observer_reclaim");
      this.releaseRuntimeSessionSlot(sessionName, { drainPendingStarts: options.drainPendingStarts ?? false });
      markRuntimeLiveIdle(sessionName, "observer idle evicted");
      reclaimed.push(sessionName);
    }
    return reclaimed;
  }

  auditOrphanTaskSessions(): string[] {
    const reaped: string[] = [];
    for (const [sessionName] of this.streamingSessions) {
      if (!isTaskSessionName(sessionName)) continue;
      if (dbHasServingTaskForSession(sessionName)) continue;
      log.info("Reaping orphan task runtime session", { sessionName });
      const aborted = this.abortSession(
        { sessionName },
        {
          source: "session-dispatcher",
          action: "orphan-task-reap",
          reason: "task_terminal_no_serving_task",
          actor: "system",
        },
      );
      if (aborted) {
        reaped.push(sessionName);
      }
    }
    return reaped;
  }

  private stashDeferredBootstrap(
    sessionName: string,
    prompt: RuntimeLaunchPrompt,
    sessionEntry: SessionEntry | null,
    agentId: string,
  ): void {
    this.deferredBootstraps.set(sessionName, { ...prompt, _deferRuntimeStart: undefined });
    if (!prompt._resumeStashedMessages && !prompt[bootstrapBinding]) {
      saveMessage(
        sessionName,
        "user",
        resolvePersistedUserText(prompt),
        sessionEntry?.providerSessionId ?? sessionEntry?.sdkSessionId,
        {
          agentId: sessionEntry?.agentId ?? agentId,
          channel: prompt.source?.channel ?? prompt.context?.channelId,
          accountId: prompt.source?.accountId ?? prompt.context?.accountId,
          chatId: prompt.source?.chatId ?? prompt.context?.chatId,
          sourceMessageId: prompt.source?.sourceMessageId ?? prompt.context?.messageId,
          commands: prompt.commands,
        },
      );
    }
    log.info("Deferred channel session bootstrap until first interactive turn", { sessionName });
  }

  private consumeDeferredBootstrap(sessionName: string, prompt: RuntimeLaunchPrompt): RuntimeLaunchPrompt {
    // A trigger fire that lends its owner's authority runs its own text only;
    // the deferred bootstrap waits for the next turn.
    if (triggerAuthorityLendsOwner(prompt._triggerAuthority)) {
      return prompt;
    }
    const deferred = this.deferredBootstraps.get(sessionName);
    if (!deferred) {
      return prompt;
    }
    this.deferredBootstraps.delete(sessionName);
    const prefix = deferred.prompt?.trim();
    const prepend = (text: string) => {
      const incoming = text.trim();
      const combined = prefix && incoming && prefix !== incoming ? `${prefix}\n\n${incoming}` : incoming || prefix;
      return combined || text;
    };
    return {
      ...prompt,
      prompt: prepend(prompt.prompt),
      ...(prompt._runtimePrompt === undefined ? {} : { _runtimePrompt: prepend(prompt._runtimePrompt) }),
      _deferRuntimeStart: undefined,
    };
  }

  private restoreWaitingNotes(name: string): void {
    if (!this.options.bootstrapState) return;
    const key = getSessionByName(name)?.sessionKey ?? name;
    if (this.restoredNoteSessions.has(key)) return;
    // A first ordinary turn may precede both the inbox resume pass and the first refusal.
    ensureLocalInboxSchema();
    const root = retainedBootstrap(key);
    if (root?.admitted && root.item.metadata.sessionName === name) {
      const notes = waitingBootstrapNotes(key, root.receipt).map(({ id, prompt }) =>
        this.bindBootstrapInput(name, { ...prompt, [heldNoteId]: id }, { original: prompt, dependency: root.receipt }),
      );
      if (notes.length) this.heldSkipTurnMessages.set(name, [...notes, ...(this.heldSkipTurnMessages.get(name) ?? [])]);
    }
    this.restoredNoteSessions.add(key);
  }

  private holdSkipTurnMessage(
    sessionName: string,
    prompt: RuntimeLaunchPrompt,
    sessionEntry: SessionEntry | null,
    agentId: string,
  ): void {
    const debounce = this.debounceStates.get(sessionName);
    const lastDebounced = debounce?.messages.at(-1);
    // Never onto a trigger fire that lends its owner's authority, nor onto an observation notice
    // (an observer turn emits no observation events): `!!` text is someone else's.
    // A bound producer can expire before flush. Keep the note independent
    // until an eligible turn takes it through the usual held-note path.
    if (
      !prompt[bootstrapBinding] &&
      debounce &&
      lastDebounced &&
      lastDebounced._automationChildRunId === undefined &&
      !promptRunsOnlyItsOwnText(lastDebounced)
    ) {
      // Ride along with the batch that is already waiting so arrival order
      // holds, without extending its window.
      const joined = appendSkipTurnText(lastDebounced, prompt);
      const delivery = debounce.deliveries.get(lastDebounced);
      delivery?.attachNote(prompt._workReceipt, joined);
      debounce.messages[debounce.messages.length - 1] = joined;
      if (delivery) {
        debounce.deliveries.delete(lastDebounced);
        debounce.deliveries.set(joined, delivery);
      }
      log.info("Joined skip-turn message to the pending debounce batch", { sessionName });
      return;
    }

    if (!prompt[bootstrapBinding])
      saveMessage(
        sessionName,
        "user",
        resolvePersistedUserText(prompt),
        sessionEntry?.providerSessionId ?? sessionEntry?.sdkSessionId,
        {
          agentId: sessionEntry?.agentId ?? agentId,
          channel: prompt.source?.channel ?? prompt.context?.channelId,
          accountId: prompt.source?.accountId ?? prompt.context?.accountId,
          chatId: prompt.source?.chatId ?? prompt.context?.chatId,
          sourceMessageId: prompt.source?.sourceMessageId ?? prompt.context?.messageId,
          commands: prompt.commands,
        },
      );
    this.restoreWaitingNotes(sessionName);
    // Ordinary notes keep command provenance for the next trace, without
    // carrying a source, task, or producer envelope into that turn.
    const note = prompt[bootstrapBinding]
      ? prompt
      : prompt.commands?.length
        ? { prompt: prompt.prompt, commands: prompt.commands }
        : prompt.prompt;
    const owner = prompt[recoveryTarget] ?? sessionEntry ?? getSession(sessionName) ?? undefined;
    const held = [...(this.heldSkipTurnMessages.get(sessionName, owner) ?? []), note];
    this.heldSkipTurnMessages.set(sessionName, held, owner);
    const receipt = prompt[bootstrapBinding]?.dependency;
    if (receipt && prompt[heldNoteId]) holdBootstrapNote(receipt, prompt[heldNoteId]);
    recordRuntimeTraceEvent({
      sessionKey: sessionEntry?.sessionKey ?? sessionName,
      sessionName,
      agentId: sessionEntry?.agentId ?? agentId,
      eventType: "dispatch.skip_turn",
      eventGroup: "dispatch",
      status: "held",
      source: prompt.source,
      messageId: prompt.context?.messageId,
      payloadJson: { held: held.length },
    });
    log.info("Held skip-turn message for the next turn", { sessionName, held: held.length });
  }

  private consumeHeldSkipTurnMessages(
    sessionName: string,
    prompt: RuntimeLaunchPrompt,
    consumed: { index: number; note: HeldNote }[] = [],
    target?: StartTarget,
  ): RuntimeLaunchPrompt {
    // Deferred bootstraps are re-read from `prompt` only, and resume envelopes
    // replay already persisted atoms; the next real turn carries the text.
    if (prompt._deferRuntimeStart || prompt._resumeStashedMessages || prompt._daemonRestartResume) {
      return prompt;
    }
    // A trigger fire that lends its owner's authority, and an observation notice, run their own
    // text only; the held `!!` text waits for the next turn.
    // A first instruction executes under its own caller. Leave independent
    // notes untouched, including when the producer closes during app hooks.
    if (promptRunsOnlyItsOwnText(prompt) || (prompt[bootstrapBinding] && !prompt[retainedSupplement])) {
      return prompt;
    }
    this.restoreWaitingNotes(sessionName);
    const held = this.heldSkipTurnMessages.get(sessionName, target);
    if (!held) {
      return prompt;
    }
    const independent: (string | RuntimeLaunchPrompt)[] = [];
    const text: string[] = [];
    for (const note of held) {
      if ((typeof note === "string" || !note[bootstrapBinding]) && prompt[retainedSupplement]) {
        independent.push(note);
        continue;
      }
      if (
        typeof note !== "string" &&
        (!isCurrentBootstrapInput({ launchPrompt: note }) ||
          (note[heldNoteId] && !isHeldNoteAvailable(note[heldNoteId])))
      )
        continue;
      // Positions count only surviving entries, including notes left for another turn.
      consumed.push({ index: independent.length + text.length, note });
      text.push(typeof note === "string" ? note : note.prompt);
    }
    this.heldSkipTurnMessages.set(sessionName, independent, target);
    if (!text.length) return prompt;
    const notes = consumed.flatMap(({ note }) => (typeof note !== "string" && note[bootstrapBinding] ? [note] : []));
    const commands = consumed.flatMap(({ note }) =>
      typeof note !== "string" && !note[bootstrapBinding] ? (note.commands ?? []) : [],
    );
    const carrier = resolveRuntimePromptText(prompt);
    const combined = { ...prompt, _runtimePrompt: combineSessionSurfacePromptContents([...text, carrier]) };
    // The held commands already belong to their own history rows.
    if (commands.length) combined[heldCommands] = commands;
    if (notes.length) {
      const key = getSessionByName(sessionName)?.sessionKey ?? sessionName;
      combined[boundNotes] = {
        notes,
        parts: [
          ...consumed.map(({ note }) =>
            typeof note === "string" ? note : note[bootstrapBinding] ? null : note.prompt,
          ),
          carrier,
        ],
        refresh: (message) => this.refreshBoundNotes(sessionName, key, message),
      };
    }
    return combined;
  }

  // Keep the caller's own input and independent notes even when the generation
  // closes. Rebuild by position, never by searching for a note in rendered text.
  private refreshBoundNotes(name: string, key: string, message: RuntimeUserMessage, restoring = false): boolean {
    const notes = message.boundNotes;
    const launch = message.launchPrompt;
    if (!notes?.length || !launch) return false;
    const root = retainedBootstrap(key);
    const active =
      root?.admitted &&
      (getSessionByName(name)?.sessionKey ?? name) === key &&
      this.options.bootstrapState?.(key, root.prompt) === "active";
    const keep = notes.map((note) => {
      const current = active && note.rootReceipt === root?.receipt;
      if (current && (!note.inboxId || isHeldNoteAvailable(note.inboxId))) return true;
      recordRuntimeTraceEvent({
        sessionKey: key,
        sessionName: name,
        agentId: launch._agentId ?? getSessionByName(name)?.agentId,
        eventType: "dispatch.bound_input_dropped",
        eventGroup: "dispatch",
        status: "cancelled",
        payloadJson: {
          pendingId: message.pendingId,
          inboxId: note.inboxId,
          receipt: root?.item.id,
          dependency: note.rootReceipt,
          reason: current ? "bound_note_unavailable" : "bootstrap_not_current",
        },
      });
      return false;
    });
    if (keep.every(Boolean)) return false;

    let index = 0;
    const parts = (message.noteParts ?? [launch.prompt]).filter((part) => part !== null || keep[index++]);
    const surviving = notes.filter((_, i) => keep[i]);
    let next = 0;
    const text = combineSessionSurfacePromptContents(parts.map((part) => part ?? surviving[next++]!.prompt));
    const agentId = launch._agentId ?? getSessionByName(name)?.agentId ?? configStore.getConfig().defaultAgent;
    // Never reuse a hook's response to a superseded composition. Apply the
    // same framing as a restored turn without re-running external hooks.
    const clean = { ...launch, _runtimePrompt: text, _knowledgePreamble: undefined, _appHookPreamble: undefined };
    delete clean[boundNotes];
    const rebuilt = withKnowledgePreamble(clean, { agentId, sessionName: name });
    const body = resolveRuntimePromptText(rebuilt);
    const content = !restoring && appPromptHooksOn(agentId) ? fenceRestoredTurnText(body, newAppTurnNonce()) : body;
    message.launchPrompt = { ...rebuilt, _runtimePrompt: content };
    message.message = { ...message.message, content };
    message.boundNotes = surviving.length ? surviving : undefined;
    message.noteParts = surviving.length ? parts : undefined;
    return true;
  }

  private clearPendingStartTimeout(pendingStart: PendingRuntimeSessionStart): void {
    if (pendingStart.timeout) {
      clearTimeout(pendingStart.timeout);
      pendingStart.timeout = undefined;
    }
  }

  private failExpiredPendingStarts(now: number): string[] {
    const timeoutMs = this.pendingStartTimeoutMs();
    if (timeoutMs <= 0) {
      return [];
    }
    const timedOut: string[] = [];
    for (const pendingStart of [...this.pendingStarts]) {
      if (pendingStart.cancelled) continue;
      const queuedAt = pendingStart.queuedAt ?? now;
      if (now - queuedAt < timeoutMs) continue;
      this.failQueuedPendingStart(pendingStart, "pending_start_timeout");
      timedOut.push(pendingStart.sessionName);
    }
    return timedOut;
  }

  private findDrainablePendingStartIndex(lane?: RuntimeSessionStartLane): number {
    return this.pendingStarts.findIndex((candidate) => {
      if (candidate.cancelled) return false;
      if (!this.hasRuntimeSessionPoolSlotForStart(candidate.sessionName, candidate.prompt, candidate.lane)) {
        return false;
      }
      if (!lane) return true;
      return this.resolveStartLane(candidate.sessionName, candidate.prompt, candidate.lane) === lane;
    });
  }

  dropQueuedObserverPendingStarts(): string[] {
    const dropped: string[] = [];
    for (const pendingStart of [...this.pendingStarts]) {
      if (pendingStart.cancelled) continue;
      if (!isObserverRuntimeStart(pendingStart.sessionName, pendingStart.prompt)) continue;
      this.failQueuedPendingStart(pendingStart, "observer_displaced");
      dropped.push(pendingStart.sessionName);
    }
    if (dropped.length > 0) {
      log.info("Dropped queued observer session starts for interactive inbound", {
        dropped,
        queued: this.pendingStarts.length,
      });
    }
    return dropped;
  }

  private failQueuedPendingStart(
    pendingStart: PendingRuntimeSessionStart,
    reason: "pending_start_timeout" | "observer_displaced",
  ): void {
    if (pendingStart.cancelled) {
      return;
    }
    const { sessionName, prompt } = pendingStart;
    const index = this.pendingStarts.indexOf(pendingStart);
    const capacity = this.describeStartCapacity(sessionName, prompt, index < 0 ? null : index + 1);
    const timedOut = reason === "pending_start_timeout";
    pendingStart.cancelled = true;
    this.clearPendingStartTimeout(pendingStart);
    if (index >= 0) this.pendingStarts.splice(index, 1);
    const traceIdentity = this.resolvePendingStartTraceIdentity(sessionName, prompt);
    log.warn("Pending runtime start released", { sessionName, ...capacity, reason });
    recordRuntimeTraceEvent({
      ...traceIdentity,
      sessionName,
      eventType: timedOut ? "dispatch.start_timeout" : "dispatch.dropped",
      eventGroup: "dispatch",
      status: timedOut ? "retryable" : "dropped",
      source: prompt.source,
      messageId: prompt.context?.messageId ?? prompt.source?.sourceMessageId,
      payloadJson: { ...capacity, reason, retryable: timedOut },
    });
    // A watchdog is not acceptance. Reject back to the original durable delivery.
    if (timedOut) {
      pendingStart.reject(new RuntimeStartCapacityError({ ...capacity, reason }));
    } else {
      this.options
        .safeEmit(`ravi.session.${sessionName}.runtime`, {
          type: "dispatch.dropped",
          ...(prompt._bridgeTurnId ? { _bridgeTurnId: prompt._bridgeTurnId } : {}),
          reason,
          lane: capacity.lane,
          sessionName,
          ...(prompt.source ? { _source: prompt.source } : {}),
          timestamp: new Date().toISOString(),
        })
        .catch((error) => log.warn("Failed to emit pending start failure event", { sessionName, reason, error }));
      pendingStart.resolve();
    }
  }

  private scheduleIdleGapRecovery(
    sessionName: string,
    session: RuntimeHostStreamingSession,
    sessionKey = sessionName,
  ): void {
    if (session.idleGapRecoveryTimer) {
      return;
    }

    session.idleGapRecoveryTimer = setTimeout(() => {
      session.idleGapRecoveryTimer = undefined;
      void this.recoverIdleGapSession(sessionName, session, sessionKey).catch((error) => {
        log.warn("Failed to recover idle-gap runtime session", { sessionName, error });
      });
    }, IDLE_GAP_RECOVERY_MS);
    session.idleGapRecoveryTimer.unref?.();
  }

  private async recoverIdleGapSession(
    sessionName: string,
    session: RuntimeHostStreamingSession,
    sessionKey = sessionName,
  ): Promise<void> {
    const current = this.streamingSessions.get(sessionName);
    if (current !== session) {
      return;
    }
    if (
      current.done ||
      current.turnActive ||
      current.pushMessage ||
      current.starting ||
      current.compacting ||
      current.toolRunning ||
      !hasDeliverableRuntimeMessages(sessionName, current)
    ) {
      return;
    }

    // An idle-gap callback can follow the protected queue path above. A
    // missing consumer cannot authorize retiring work pinned to this handle.
    const slot = current.currentRuntimeCredential;
    if (
      slot &&
      slot.authMethod !== "model-broker" &&
      activeQuotaWindow(slot.credentialId) &&
      (current.pendingAbort ||
        current.currentTurnPendingIds?.length ||
        current.currentCrashRecoveryAttemptId ||
        current.toolResultDeliveryPending ||
        hasProcessBoundBackgroundWork(current) ||
        turnHasOpenApprovalRequest(sessionName, current))
    )
      return;

    const restartPrompt = buildStashedRestartPrompt(current.pendingMessages);
    if (!restartPrompt) {
      return;
    }

    log.warn("Recovering idle-gap runtime session", {
      sessionName,
      provider: current.queryHandle.provider,
      queueSize: current.pendingMessages.length,
      timeoutMs: IDLE_GAP_RECOVERY_MS,
    });

    recordRuntimeTraceEvent({
      sessionKey,
      sessionName,
      agentId: current.agentId,
      runId: current.traceRunId,
      turnId: current.currentTraceTurnId,
      provider: current.queryHandle.provider,
      model: current.currentModel,
      eventType: "dispatch.restart_requested",
      eventGroup: "dispatch",
      status: "requested",
      source: current.currentSource,
      payloadJson: {
        reason: "idle_gap_stuck",
        queueSize: current.pendingMessages.length,
        timeoutMs: IDLE_GAP_RECOVERY_MS,
      },
    });

    stashPendingRuntimeMessages(sessionName, current, this.stashedMessages, {
      crashRecovery: this.options.crashRecovery,
    });
    recordStreamingTurnInterruptedTrace(
      this.options.crashRecovery,
      sessionName,
      current,
      "idle_gap_stuck",
      sessionKey,
      "aborted",
    );
    shutdownRuntimeStreamingSession(current, "idle_gap_stuck");
    this.releaseRuntimeSessionSlot(sessionName, { drainPendingStarts: false });
    await this.restartStashedSession(sessionName, "idle_gap_stuck", { cutSource: current.currentSource });
  }

  private async releaseQueuedPromptsAfterTool(sessionName: string): Promise<void> {
    this.clearBarrierStuckAlert(sessionName);
    const existing = this.streamingSessions.get(sessionName);
    if (
      !existing ||
      existing.done ||
      existing.starting ||
      existing.compacting ||
      existing.toolRunning ||
      !existing.turnActive ||
      existing.currentTurnSuperseded ||
      existing.interrupted
    ) {
      return;
    }
    // Admission deferred these successors because a saved provider change is
    // pending; releasing them here would supersede the working turn anyway.
    if (savedProviderChangePendingFor(sessionName, existing)) return;

    const successor = prepareRuntimeInterruptSuccessor(sessionName, existing);
    if (!successor) return;

    const prompt = successor.message.launchPrompt;
    const sessionEntry = getSessionByName(sessionName);
    await this.interruptForRuntimeSuccessor(
      sessionName,
      existing,
      successor,
      "tool_barrier_released",
      prompt,
      sessionEntry?.sessionKey ?? sessionName,
    );
  }

  private async interruptForRuntimeSuccessor(
    sessionName: string,
    existing: RuntimeHostStreamingSession,
    successor: RuntimeInterruptSuccessorPreparation,
    reason: string,
    fallbackPrompt?: RuntimeLaunchPrompt,
    sessionKey = sessionName,
  ): Promise<void> {
    const prompt = successor.message.launchPrompt ?? fallbackPrompt;
    const source = prompt?.source ?? fallbackPrompt?.source ?? existing.currentSource;
    const barrier = successor.message.deliveryBarrier ?? DEFAULT_DELIVERY_BARRIER;
    existing.currentTurnSuperseded = true;
    existing.supersededRuntimeContextKey = existing.currentRuntimeContextKey;
    existing.currentTurnYieldContinuationId = undefined;
    existing.interrupted = true;
    nats
      .emit(`ravi.session.${sessionName}.runtime`, {
        type: "turn.interrupt.requested",
        sessionName,
        queueSize: existing.pendingMessages.length,
        barrier: describeDeliveryBarrier(barrier),
        barrierSource: successor.message.deliveryBarrierSource ?? prompt?.deliveryBarrierSource ?? null,
        reason,
        source,
        context: prompt?.context ?? fallbackPrompt?.context,
        taskBarrierTaskId: successor.message.taskBarrierTaskId ?? prompt?.taskBarrierTaskId,
        timestamp: new Date().toISOString(),
      })
      .catch((error) => {
        log.warn("Failed to emit turn interrupt audit event", { sessionName, error });
      });
    log.info("Streaming: interrupting turn", {
      sessionName,
      queueSize: existing.pendingMessages.length,
      barrier: describeDeliveryBarrier(barrier),
      reason,
    });
    recordRuntimeTraceEvent({
      sessionKey,
      sessionName,
      agentId: existing.agentId,
      runId: existing.traceRunId,
      turnId: existing.currentTraceTurnId,
      provider: existing.queryHandle.provider,
      model: existing.currentModel,
      eventType: "dispatch.interrupt_requested",
      eventGroup: "dispatch",
      status: "requested",
      source,
      messageId: prompt?.context?.messageId ?? fallbackPrompt?.context?.messageId,
      payloadJson: {
        queueSize: existing.pendingMessages.length,
        barrier: describeDeliveryBarrier(barrier),
        barrierSource: successor.message.deliveryBarrierSource ?? prompt?.deliveryBarrierSource ?? null,
        reason,
        taskBarrierTaskId: successor.message.taskBarrierTaskId ?? prompt?.taskBarrierTaskId ?? null,
        currentTurnReplay: false,
      },
    });
    if (successor.coalescedMessages.length > 0) {
      recordRuntimeTraceEvent({
        sessionKey,
        sessionName,
        agentId: existing.agentId,
        runId: existing.traceRunId,
        turnId: existing.currentTraceTurnId,
        provider: existing.queryHandle.provider,
        model: existing.currentModel,
        eventType: "dispatch.coalesced_steering",
        eventGroup: "dispatch",
        status: "queued",
        source,
        messageId: prompt?.context?.messageId ?? fallbackPrompt?.context?.messageId,
        payloadJson: {
          coalescedMessages: successor.coalescedMessages.length,
          queueSize: existing.pendingMessages.length,
          reason: "compatible_channel_backlog",
        },
      });
    }
    existing.queryHandle.interrupt().catch(() => {});
    await terminalizePendingChannelMessages(sessionName, successor.coalescedMessages);
  }

  private async enqueuePromptOnLiveSession(
    sessionName: string,
    existing: RuntimeHostStreamingSession,
    prompt: RuntimeLaunchPrompt,
    options: {
      sessionEntry?: SessionEntry;
      agentId: string;
      daemonRestartMessages?: RuntimeUserMessage[];
    },
  ): Promise<void> {
    const { sessionEntry, agentId, daemonRestartMessages } = options;
    assertRecoveryTarget(prompt, sessionName, existing.sessionKey);
    this.assertThreadAttentionRuntime(sessionName, prompt, existing);
    if (prompt._daemonRestartResume) this.assertRestartRuntime(sessionName, prompt);
    // The last point before a returned restart report joins the live queue: the name may have moved (B29).
    if (this.refuseForeignRestartReport(sessionName, prompt, existing)) return;
    log.info("Streaming: pushing message to existing session", { sessionName, reason: "live_session_queue" });
    if (sessionEntry) {
      updateRuntimeSessionMetadata(sessionEntry.sessionKey, prompt);
    }
    const messageSource = prompt.source ?? existing.currentSource;
    if (!prompt._resumeStashedMessages && !prompt[bootstrapBinding] && !parentWakeReceipt(prompt)) {
      saveMessage(
        sessionName,
        "user",
        resolvePersistedUserText(prompt),
        sessionEntry?.providerSessionId ?? sessionEntry?.sdkSessionId,
        {
          agentId,
          channel: messageSource?.channel ?? prompt.context?.channelId,
          accountId: messageSource?.accountId ?? prompt.context?.accountId,
          chatId: messageSource?.chatId ?? prompt.context?.chatId,
          sourceMessageId: messageSource?.sourceMessageId ?? prompt.context?.messageId,
          commands: prompt.commands,
        },
      );
    }

    const barrier = getRuntimePromptDeliveryBarrier(prompt);
    const queuedMessages = daemonRestartMessages
      ? this.readyForTransfer(sessionName, daemonRestartMessages)
      : [createQueuedRuntimeUserMessage(prompt)];
    if (!queuedMessages.length) return;
    if (prompt._backgroundTask?.originSessionKey && this.refuseForeignRestartReport(sessionName, prompt, existing))
      return;
    appendToRuntimeQueue(existing, queuedMessages);
    // Now in the origin's live queue: a returned report's claim can no longer be given back (security N1, B29).
    markRestartReportWakesAdmitted(sessionName, existing, queuedMessages);
    updateRuntimeLiveState(sessionName, {
      activity: "thinking",
      summary: existing.turnActive ? `queued ${existing.pendingMessages.length}` : "prompt queued",
      agentId: existing.agentId,
      runId: existing.traceRunId,
      provider: existing.queryHandle.provider,
      model: existing.currentModel,
      source: prompt.source ?? existing.currentSource,
    });

    recordRuntimeTraceEvent({
      sessionKey: sessionEntry?.sessionKey ?? sessionName,
      sessionName,
      agentId: existing.agentId,
      runId: existing.traceRunId,
      turnId: existing.currentTraceTurnId,
      provider: existing.queryHandle.provider,
      model: existing.currentModel,
      eventType: "dispatch.push_existing",
      eventGroup: "dispatch",
      status: "queued",
      source: prompt.source ?? existing.currentSource,
      messageId: prompt.context?.messageId,
      payloadJson: {
        queueSize: existing.pendingMessages.length,
        barrier: describeDeliveryBarrier(barrier),
        barrierSource: prompt.deliveryBarrierSource ?? null,
        taskBarrierTaskId: prompt.taskBarrierTaskId ?? null,
        reason: "live_session_queue",
      },
    });

    if (existing.pushMessage) {
      const deliverableNow = hasDeliverableRuntimeMessages(sessionName, existing);
      if (deliverableNow) {
        log.info("Streaming: waking generator", {
          sessionName,
          queueSize: existing.pendingMessages.length,
          barrier: describeDeliveryBarrier(barrier),
        });
        this.clearBarrierStuckAlert(sessionName);
        const resolver = existing.pushMessage;
        existing.pushMessage = null;
        resolver(null);
      } else {
        log.info("Streaming: queued without wake", {
          sessionName,
          queueSize: existing.pendingMessages.length,
          barrier: describeDeliveryBarrier(barrier),
          reason: "waiting_for_barrier",
        });
        recordRuntimeTraceEvent({
          sessionKey: sessionEntry?.sessionKey ?? sessionName,
          sessionName,
          agentId: existing.agentId,
          runId: existing.traceRunId,
          turnId: existing.currentTraceTurnId,
          provider: existing.queryHandle.provider,
          model: existing.currentModel,
          eventType: "dispatch.queued_busy",
          eventGroup: "dispatch",
          status: "queued",
          source: prompt.source ?? existing.currentSource,
          messageId: prompt.context?.messageId,
          payloadJson: {
            queueSize: existing.pendingMessages.length,
            barrier: describeDeliveryBarrier(barrier),
            barrierSource: prompt.deliveryBarrierSource ?? null,
            reason: "waiting_for_barrier",
          },
        });
        this.options
          .safeEmit(`ravi.session.${sessionName}.runtime`, {
            type: "dispatch.queued",
            provider: existing.queryHandle.provider,
            reason: "waiting_for_barrier",
            barrier: describeDeliveryBarrier(barrier),
            barrierSource: prompt.deliveryBarrierSource ?? null,
            queueSize: existing.pendingMessages.length,
            sessionState: describeSessionState(existing),
            timestamp: new Date().toISOString(),
          })
          .catch((error) => {
            log.warn("Failed to emit dispatch.queued event", { sessionName, error });
          });
        this.scheduleBarrierStuckAlert(sessionName, existing, barrier, sessionEntry?.sessionKey ?? sessionName, prompt);
      }
      return;
    }

    const decision = shouldInterruptRuntimeForIncoming(sessionName, existing, barrier, prompt.taskBarrierTaskId);
    if (decision.interrupt) {
      const currentIds = new Set(existing.currentTurnPendingIds ?? []);
      const waitingForRestoredRetry = existing.pendingMessages.some(
        (message) =>
          message.pendingId &&
          currentIds.has(message.pendingId) &&
          message.providerCapacityRetry?.notBefore !== undefined,
      );
      if (waitingForRestoredRetry) {
        const successor = prepareRuntimeInterruptSuccessor(sessionName, existing);
        if (successor) {
          await this.interruptForRuntimeSuccessor(
            sessionName,
            existing,
            successor,
            decision.reason,
            prompt,
            sessionEntry?.sessionKey ?? sessionName,
          );
        }
      }
      return;
    }
    if (decision.reason === "pending_approval") {
      this.noticePendingApprovalHold(sessionName, existing, prompt, sessionEntry?.sessionKey ?? sessionName);
    }
    log.info("Streaming: queueing (busy)", {
      sessionName,
      queueSize: existing.pendingMessages.length,
      barrier: describeDeliveryBarrier(barrier),
      reason: decision.reason,
      tool: existing.currentToolName,
    });
    recordRuntimeTraceEvent({
      sessionKey: sessionEntry?.sessionKey ?? sessionName,
      sessionName,
      agentId: existing.agentId,
      runId: existing.traceRunId,
      turnId: existing.currentTraceTurnId,
      provider: existing.queryHandle.provider,
      model: existing.currentModel,
      eventType: "dispatch.queued_busy",
      eventGroup: "dispatch",
      status: "queued",
      source: prompt.source ?? existing.currentSource,
      messageId: prompt.context?.messageId,
      payloadJson: {
        queueSize: existing.pendingMessages.length,
        barrier: describeDeliveryBarrier(barrier),
        barrierSource: prompt.deliveryBarrierSource ?? null,
        reason: decision.reason,
        tool: existing.currentToolName ?? null,
      },
    });
    this.options
      .safeEmit(`ravi.session.${sessionName}.runtime`, {
        type: "dispatch.queued",
        provider: existing.queryHandle.provider,
        reason: decision.reason,
        barrier: describeDeliveryBarrier(barrier),
        barrierSource: prompt.deliveryBarrierSource ?? null,
        queueSize: existing.pendingMessages.length,
        tool: existing.currentToolName ?? null,
        sessionState: describeSessionState(existing),
        timestamp: new Date().toISOString(),
      })
      .catch((error) => {
        log.warn("Failed to emit dispatch.queued event", { sessionName, error });
      });
    if (decision.reason === "idle_gap") {
      wakeRuntimeSessionIfDeliverable(sessionName, this.streamingSessions);
      this.scheduleIdleGapRecovery(sessionName, existing, sessionEntry?.sessionKey ?? sessionName);
    }
  }

  private async tryNativeRuntimeSteer(
    sessionName: string,
    existing: RuntimeHostStreamingSession,
    prompt: RuntimeLaunchPrompt,
    barrier: DeliveryBarrier,
    sessionKey = sessionName,
    recordLiveInput?: (live: RuntimeHostStreamingSession) => void,
  ): Promise<"accepted" | "fallback"> {
    this.assertThreadAttentionRuntime(sessionName, prompt, existing);
    // Once another owner has accepted the text, journal and telemetry
    // errors cannot give the transport permission to send it again.
    const journalAccepted = () => {
      try {
        recordLiveInput?.(existing);
      } catch (error) {
        log.error("Could not journal accepted live input", { sessionName, runId: existing.traceRunId, error });
      }
    };
    if (holdPausedInput(existing.sessionKey, prompt, { admitted: true })) {
      journalAccepted();
      return "accepted";
    }
    if (!canUseNativeRuntimeSteer(existing, barrier, prompt)) {
      return "fallback";
    }

    if (!fenceRuntimeNativeSteerInput(existing, this.options.crashRecovery)) {
      return "fallback";
    }

    const result = await existing.queryHandle
      .control?.({
        operation: "turn.steer",
        // A steer enters the turn as the user's text too: it can quote the runtime notice, never be it.
        text: neutralizeForgedRuntimeNotice(resolveRuntimePromptText(prompt)),
      })
      .catch((error) => ({
        ok: false,
        operation: "turn.steer" as const,
        error: error instanceof Error ? error.message : String(error),
        state: {
          provider: existing.queryHandle.provider,
          activeTurn: existing.turnActive,
        },
      }));

    if (!result?.ok) {
      recordRuntimeTraceEvent({
        sessionKey,
        sessionName,
        agentId: existing.agentId,
        runId: existing.traceRunId,
        turnId: existing.currentTraceTurnId,
        provider: existing.queryHandle.provider,
        model: existing.currentModel,
        eventType: "dispatch.native_steer",
        eventGroup: "dispatch",
        status: "failed",
        source: prompt.source ?? existing.currentSource,
        messageId: prompt.context?.messageId,
        payloadJson: {
          barrier: describeDeliveryBarrier(barrier),
          barrierSource: prompt.deliveryBarrierSource ?? null,
          error: result?.error ?? "runtime control did not return a result",
        },
      });
      return "fallback";
    }

    journalAccepted();
    try {
      recordRuntimeTraceEvent({
        sessionKey,
        sessionName,
        agentId: existing.agentId,
        runId: existing.traceRunId,
        turnId: existing.currentTraceTurnId,
        provider: existing.queryHandle.provider,
        model: existing.currentModel,
        eventType: "dispatch.native_steer",
        eventGroup: "dispatch",
        status: "accepted",
        source: prompt.source ?? existing.currentSource,
        messageId: prompt.context?.messageId,
        payloadJson: {
          barrier: describeDeliveryBarrier(barrier),
          barrierSource: prompt.deliveryBarrierSource ?? null,
          operation: "turn.steer",
        },
      });
    } catch (error) {
      log.warn("Could not trace accepted native steer", { sessionName, error });
    }

    await this.options
      .safeEmit(`ravi.session.${sessionName}.runtime`, {
        type: "runtime.control",
        provider: existing.queryHandle.provider,
        operation: "turn.steer",
        ok: true,
        state: result.state,
        source: prompt.source,
        timestamp: Date.now(),
      })
      .catch((error) => {
        log.warn("Failed to emit native steer runtime control event", { sessionName, error });
      });

    return "accepted";
  }
}

/**
 * True while the live turn runs on a provider that saved configuration (agent
 * default or a cleared session override) has already replaced. Successors then
 * wait for the turn to end instead of superseding it; an explicit session
 * override keeps switching at the next tool boundary.
 */
export function savedProviderChangePendingFor(
  sessionName: string,
  live: RuntimeHostStreamingSession,
  lookups: {
    session?: (name: string) => SessionEntry | null | undefined;
    agent?: (id: string) => Parameters<typeof resolveRequestedRuntimeProvider>[0]["agent"] | undefined;
  } = {},
): boolean {
  if (live.done || !live.turnActive) return false;
  const session = (lookups.session ?? ((name) => getSessionByName(name) ?? getSession(name)))(sessionName);
  if (!session) return false;
  if (session.runtimeProviderOverride?.trim()) return false;
  if ((session.runtimeProviderConfigRevision ?? 0) === (live.runtimeProviderConfigRevision ?? 0)) return false;
  const agent = (lookups.agent ?? ((id) => configStore.getConfig().agents[id]))(live.agentId);
  if (!agent) return false;
  const requested = resolveRequestedRuntimeProvider({
    sessionProviderOverride: session.runtimeProviderOverride,
    lastUsedProvider: session.runtimeProvider,
    agent,
  }).value;
  return requested !== live.queryHandle.provider;
}

export function shouldQueuePromptOnLiveSession(
  sessionName: string,
  existing: RuntimeHostStreamingSession,
  prompt: RuntimeLaunchPrompt,
  agentId: string,
  sessionProviderOverride?: RuntimeProviderId | null,
  providerConfiguration?: { provider: RuntimeProviderId; revision: number },
): boolean {
  if (existing.done || existing.agentId !== agentId) {
    return false;
  }
  if (prompt._resumeStashedMessages || prompt._daemonRestartResume || prompt._observation) {
    return false;
  }
  if (
    prompt._runtimeProviderId &&
    !prompt._observation &&
    existing.queryHandle.provider !== prompt._runtimeProviderId
  ) {
    return false;
  }
  const explicitSessionProvider = sessionProviderOverride?.trim();
  if (explicitSessionProvider && existing.queryHandle.provider !== explicitSessionProvider) {
    return false;
  }
  if (
    providerConfiguration &&
    providerConfiguration.revision !== (existing.runtimeProviderConfigRevision ?? 0) &&
    providerConfiguration.provider !== existing.queryHandle.provider
  ) {
    return false;
  }
  const barrier = getRuntimePromptDeliveryBarrier(prompt);
  if (canUseNativeRuntimeSteer(existing, barrier, prompt)) {
    return false;
  }
  return !shouldInterruptRuntimeForIncoming(sessionName, existing, barrier, prompt.taskBarrierTaskId).interrupt;
}

export function runtimeModelBrokerConfigurationRequiresRestart(
  existing: Pick<RuntimeHostStreamingSession, "currentRuntimeCredential">,
  agent: Parameters<typeof resolveRequiredRuntimeModelBrokerSelection>[0],
  globalSetting = dbGetSetting(MODEL_BROKER_REQUIRED_SETTING) ?? undefined,
  environmentSetting?: string,
): boolean {
  const selection = resolveRequiredRuntimeModelBrokerSelection(agent, globalSetting, environmentSetting);
  const current = existing.currentRuntimeCredential;
  if (!selection) return current?.authMethod === "model-broker";
  if (current?.authMethod !== "model-broker") return true;
  return (
    current.modelBrokerSelectionCompatibilityKey !== buildRuntimeModelBrokerSelectionCompatibilityKey(selection) ||
    current.modelBrokerId !== selection.brokerId ||
    current.modelBrokerProfileRef !== selection.profileRef
  );
}

export function runtimeModelBrokerRouteRequiresRestart(
  existing: Pick<RuntimeHostStreamingSession, "currentRuntimeCredential" | "currentModel" | "queryHandle">,
  plan: RuntimeModelBrokerPlan | undefined,
): boolean {
  if (!plan) return false;
  const current = existing.currentRuntimeCredential;
  if (current?.authMethod !== "model-broker") return true;
  return (
    existing.queryHandle.provider !== plan.lease.runtimeProvider ||
    existing.currentModel !== plan.lease.model ||
    current.modelBrokerId !== plan.selection.brokerId ||
    current.modelBrokerProfileRef !== plan.selection.profileRef ||
    current.modelBrokerRouteRevision !== plan.lease.routeRevision ||
    current.modelBrokerCompatibilityRevision !== plan.lease.compatibilityRevision ||
    current.fingerprint !== buildRuntimeModelBrokerPhysicalFingerprint(plan.selection, plan.lease)
  );
}

export function fenceRuntimeNativeSteerInput(
  session: Pick<RuntimeHostStreamingSession, "currentCrashRecoveryAttemptId" | "currentTurnInputMutated">,
  crashRecovery: Pick<RuntimeCrashRecoveryCoordinator, "markTurnAttemptSafety">,
): boolean {
  const attemptId = session.currentCrashRecoveryAttemptId;
  if (!attemptId) return false;

  crashRecovery.markTurnAttemptSafety({ attemptId, inputMutated: true });
  if (session.currentCrashRecoveryAttemptId !== attemptId) return false;

  session.currentTurnInputMutated = true;
  return true;
}

export function canUseNativeRuntimeSteer(
  session: RuntimeHostStreamingSession,
  barrier: DeliveryBarrier,
  prompt?: RuntimeLaunchPrompt,
): boolean {
  const supportsNativeSteer =
    session.queryHandle.concurrentInputStrategy === "native_steer" && Boolean(session.queryHandle.control);
  const activeTurnIsFresh = Date.now() - session.lastActivity <= NATIVE_STEER_ACTIVE_TURN_MAX_IDLE_MS;

  return (
    barrier === "after_tool" &&
    // A restart envelope represents queued inputs with individual barriers and IDs.
    !prompt?._daemonRestartResume &&
    !prompt?.[retainedSupplement] &&
    !prompt?.[boundNotes] &&
    !hasIsolatedRuntimeTurnEnvelope(prompt) &&
    // Nothing is injected into a running trigger turn that lends its owner's authority.
    !triggerAuthorityLendsOwner(session.currentTurnAuthority?._triggerAuthority) &&
    isSameRuntimeTurnSurface(session.currentSource, prompt?.source) &&
    isSameRuntimeTurnActor(session, prompt) &&
    supportsNativeSteer &&
    session.turnActive &&
    Boolean(session.currentCrashRecoveryAttemptId) &&
    activeTurnIsFresh &&
    !session.done &&
    !session.starting &&
    !session.compacting &&
    !session.toolRunning &&
    getPendingRuntimeTurnSuccessors(session).length === 0 &&
    canReuseLivePiSteerAuthority(session.currentRuntimeContextKey)
  );
}

/**
 * Native steer injects text into the running turn without rebuilding its
 * context, so only the sender that turn was authorized for may steer it.
 */
function isSameRuntimeTurnActor(session: RuntimeHostStreamingSession, prompt?: RuntimeLaunchPrompt): boolean {
  if (prompt?._observation) return false;
  const active = runtimeTurnActorKey({ source: session.currentSource, context: session.currentTurnAuthority?.context });
  const incoming = runtimeTurnActorKey(prompt);
  return active !== null && incoming !== null && active === incoming;
}

/** Unset keys stay compatible. A published key must still resolve or steer is refused. */
export function canReuseLivePiSteerAuthority(contextKey: string | undefined): boolean {
  const trimmed = contextKey?.trim();
  if (!trimmed) return true;
  try {
    return Boolean(resolveRuntimeContext(trimmed, { touch: false, readOnly: true }));
  } catch {
    return false;
  }
}

function appendSkipTurnText(prompt: RuntimeLaunchPrompt, skipTurn: RuntimeLaunchPrompt): RuntimeLaunchPrompt {
  const append = (text: string) => `${text}\n\n${skipTurn.prompt}`;
  return {
    ...prompt,
    prompt: append(prompt.prompt),
    ...(prompt._runtimePrompt === undefined ? {} : { _runtimePrompt: append(prompt._runtimePrompt) }),
    ...(skipTurn.commands?.length ? { commands: [...(prompt.commands ?? []), ...skipTurn.commands] } : {}),
  };
}

function groupDebouncedRuntimePrompts(messages: RuntimeLaunchPrompt[]): RuntimeLaunchPrompt[][] {
  const batches: RuntimeLaunchPrompt[][] = [];
  let currentBatch: RuntimeLaunchPrompt[] = [];
  let currentKey: string | null = null;

  for (const message of messages) {
    // An isolated envelope, or a sender with no identity at all, is its own turn.
    if (hasIsolatedRuntimeTurnEnvelope(message) || runtimeTurnActorKey(message) === null) {
      if (currentBatch.length > 0) {
        batches.push(currentBatch);
        currentBatch = [];
      }
      batches.push([message]);
      currentKey = null;
      continue;
    }

    const key = getDebounceCompatibilityKey(message);
    if (currentBatch.length > 0 && currentKey !== key) {
      batches.push(currentBatch);
      currentBatch = [];
    }
    currentBatch.push(message);
    currentKey = key;
  }

  if (currentBatch.length > 0) {
    batches.push(currentBatch);
  }

  return batches;
}

function combineDebounceBatch(batch: RuntimeLaunchPrompt[]): RuntimeLaunchPrompt {
  const last = batch[batch.length - 1];
  const delivery = combineDeliveryBarrierMetadata(
    batch.map((prompt) => ({
      barrier: getRuntimePromptDeliveryBarrier(prompt),
      source: prompt.deliveryBarrierSource,
    })),
  );

  return withoutSharedTriggerAuthority(
    {
      ...last,
      prompt: batch.map((entry) => entry.prompt).join("\n\n"),
      deliveryBarrier: delivery.barrier,
      deliveryBarrierSource: delivery.source,
      commands: batch.flatMap((entry) => entry.commands ?? []),
    },
    batch.length,
  );
}

function getDebounceCompatibilityKey(prompt: RuntimeLaunchPrompt): string {
  const barrier = getRuntimePromptDeliveryBarrier(prompt);
  const taskBarrierTaskId = normalizePromptTaskBarrierTaskId(prompt.taskBarrierTaskId) ?? "";
  const deliveryClass = barrier === "after_task" || taskBarrierTaskId ? "task-gated" : "interactive";

  return JSON.stringify({
    agentId: prompt._agentId ?? "",
    runId: prompt._automationChildRunId,
    taskBarrierTaskId,
    deliveryClass,
    source: prompt.source ? getMessageTargetKey(prompt.source) : "",
    approvalSource: prompt._approvalSource ? getMessageTargetKey(prompt._approvalSource) : "",
    // Each native receipt must retain its own destination check through planning.
    nativeWakeId: prompt._nativeWakeId,
    // The batch runs under the last message's actor, so it never mixes senders.
    actor: runtimeTurnActorKey(prompt) ?? "",
  });
}

function getMessageTargetKey(target: RuntimeMessageTarget): string {
  return [target.channel, target.accountId, target.chatId, target.threadId ?? ""].join(":");
}

function persistQueuedPrompt(
  sessionName: string,
  prompt: RuntimeLaunchPrompt,
  sessionEntry: SessionEntry | null | undefined,
  agentId?: string,
): void {
  if (sessionEntry) {
    updateRuntimeSessionMetadata(sessionEntry.sessionKey, prompt);
  }
  if (!prompt._resumeStashedMessages && !prompt[bootstrapBinding] && !parentWakeReceipt(prompt)) {
    saveMessage(
      sessionName,
      "user",
      resolvePersistedUserText(prompt),
      sessionEntry?.providerSessionId ?? sessionEntry?.sdkSessionId,
      {
        agentId: sessionEntry?.agentId ?? agentId,
        channel: prompt.source?.channel ?? prompt.context?.channelId,
        accountId: prompt.source?.accountId ?? prompt.context?.accountId,
        chatId: prompt.source?.chatId ?? prompt.context?.chatId,
        sourceMessageId: prompt.source?.sourceMessageId ?? prompt.context?.messageId,
        commands: prompt.commands,
      },
    );
  }
}

export function stashPromptForStartingSession(
  sessionName: string,
  prompt: RuntimeLaunchPrompt,
  stashedMessages: Map<string, RuntimeUserMessage[]>,
): RuntimeUserMessage[] {
  const queued = stashedMessages.get(sessionName) ?? [];
  const message = createQueuedRuntimeUserMessage(prompt);
  const target = prompt[recoveryTarget] ?? getSessionByName(sessionName) ?? getSession(sessionName);
  if (target && !message.queueOwner) {
    const { agentId, executorId } = noteOwnerFor(target);
    if (agentId && executorId)
      message.queueOwner = { sessionKey: target.sessionKey, createdAt: target.createdAt, agentId, executorId };
  }
  const owner = currentQueueOwner(sessionName);
  if (owner) message.restoredFor = { sessionKey: owner.sessionKey, agentId: owner.agentId };
  queued.push(message);
  stashedMessages.set(sessionName, queued);
  return queued;
}

function appendToRuntimeQueue(
  live: RuntimeHostStreamingSession,
  messages: RuntimeUserMessage[],
  source: "waiter" | "arrival" = "arrival",
): void {
  const prior = live.pendingMessages.length;
  appendUniqueRuntimeMessages(live.pendingMessages, bindQueueOwner(live, messages));
  // A deadline on an ordinary restart receipt does not grant precedence over
  // a fresh input. Only the waiter or a restored native batch needs ordering.
  if (source === "arrival" && !messages.some((m) => m.restartNativeWake)) return;
  orderRecoveredInputs(live, live.pendingMessages, prior, source);
}

export function appendUniqueRuntimeMessages(
  queued: RuntimeUserMessage[],
  messages: RuntimeUserMessage[],
): RuntimeUserMessage[] {
  // An input folded into a queued atom is queued: its own copy is the same input. A copy restored for another
  // restart epoch is another delivery of it and is not the same copy. The parts of a composed atom keep the epoch
  // they were restored for, not the carrier's.
  const key = (input: { id: string; epoch: string | undefined }) => `${input.id}\u0000${input.epoch ?? ""}`;
  const seen = new Set(queued.flatMap((message) => restartInputKeys(message).map(key)));
  for (const message of messages) {
    const keys = restartInputKeys(message).map(key);
    if (keys.length > 0 && keys.every((one) => seen.has(one))) {
      continue;
    }
    // A group that overlaps what is queued brings only the inputs that are not queued: putting it back whole would
    // send the text of an input already queued a second time.
    const parts = message.foldedFrom ?? [];
    const owed = parts.filter(
      (part) => !restartInputIds(part).every((id) => seen.has(key({ id, epoch: part.restartEpoch }))),
    );
    const entering =
      owed.length === 0 || owed.length === parts.length
        ? [message]
        : owed.length === 1
          ? [{ ...owed[0]!, foldedFrom: undefined, foldedPendingIds: undefined }]
          : [
              mergeRuntimeSteeringCohort(
                owed.map((part) => cloneRuntimeUserMessage(part)),
                owed[owed.length - 1]!,
              ),
            ];
    for (const one of entering) {
      queued.push(cloneRuntimeUserMessage(one));
      for (const each of restartInputKeys(one)) seen.add(key(each));
    }
  }
  return queued;
}

function appendUniqueRuntimeMessagesToStash(
  sessionName: string,
  messages: RuntimeUserMessage[],
  stashedMessages: Map<string, RuntimeUserMessage[]>,
): RuntimeUserMessage[] {
  const queued = stashedMessages.get(sessionName) ?? [];
  appendUniqueRuntimeMessages(queued, messages);
  stashedMessages.set(sessionName, queued);
  return queued;
}

/**
 * O provider entrega ao modelo uma ferramenta cortada como recusa do usuário
 * ("the user doesn't want to proceed ... STOP and wait", "[Request interrupted by
 * user for tool use]"). Quando quem cortou foi o runtime (para entregar uma
 * mensagem nova, ou ao reiniciar uma sessão travada), ninguém recusou nada; sem
 * este aviso o modelo para e espera uma pessoa que não decidiu coisa alguma.
 *
 * O aviso vai NA MENSAGEM GUARDADA, não no `prompt` do reinício: o reinício
 * entrega ao modelo o conteúdo das mensagens guardadas (`_resumeStashedMessages`),
 * e um aviso só no `prompt` nunca chegava (04/12, sessão main e threads).
 */
export {
  RUNTIME_CUT_TOOL_RESULTS,
  RUNTIME_INTERRUPT_NOTICE_MARKER,
  neutralizeForgedRuntimeNotice,
  runtimeRestartNotice,
} from "./restart-notice.js";

/** The restored messages of a restart replay, each under Ravi's app header with one fresh nonce for the turn. */
export function fenceRestoredMessages(messages: RuntimeUserMessage[]): RuntimeUserMessage[] {
  const nonce = newAppTurnNonce();
  return messages.map((message) => ({
    ...message,
    message: { ...message.message, content: fenceRestoredTurnText(message.message.content, nonce) },
    // The parts of a composed atom may be given back one by one: they carry the same header.
    ...(message.foldedFrom
      ? {
          foldedFrom: message.foldedFrom.map((part) => ({
            ...part,
            message: { ...part.message, content: fenceRestoredTurnText(part.message.content, nonce) },
          })),
        }
      : {}),
  }));
}

export function buildStashedRestartPrompt(messages: RuntimeUserMessage[]): RuntimeLaunchPrompt | null {
  if (messages.length === 0) {
    return null;
  }

  // Retried work has its own envelope. A later sender must not choose its
  // destination, approval source, agent or model. The actual stash stays intact.
  if (messages[0]?.retainsInputCohort && messages.length > 1) {
    const end = messages.findIndex((message) => !message.retainsInputCohort);
    if (end > 0) messages = messages.slice(0, end);
  }
  const launchPrompts = messages
    .map((message) => message.launchPrompt)
    .filter((prompt): prompt is RuntimeLaunchPrompt => Boolean(prompt));
  const newestLaunchPrompt = selectStashedRestartPromptEnvelope(launchPrompts);
  const first = messages[0];
  if (!first) {
    return null;
  }

  const delivery = combineDeliveryBarrierMetadata(
    messages.map((message) => ({
      barrier: message.deliveryBarrier ?? "after_tool",
      source: message.deliveryBarrierSource ?? message.launchPrompt?.deliveryBarrierSource,
    })),
  );
  const combinedPrompt = messages
    .map((message) => message.message.content)
    .join("\n\n")
    .trim();

  const restart: RuntimeLaunchPrompt = {
    ...(newestLaunchPrompt ?? {
      prompt: combinedPrompt,
      deliveryBarrier: delivery.barrier,
      deliveryBarrierSource: delivery.source,
      taskBarrierTaskId: first.taskBarrierTaskId,
      commands: messages.flatMap((message) => message.commands ?? []),
    }),
    prompt: combinedPrompt || newestLaunchPrompt?.prompt || first.message.content,
    deliveryBarrier: delivery.barrier,
    deliveryBarrierSource: delivery.source,
    commands:
      launchPrompts.length > 0
        ? messages.flatMap((message) => message.commands ?? message.launchPrompt?.commands ?? [])
        : messages.flatMap((message) => message.commands ?? []),
    _resumeStashedMessages: true,
  };
  // The combined text of several stashed prompts never runs as one trigger's owner.
  return withoutSharedTriggerAuthority(restart, messages.length);
}

function selectStashedRestartPromptEnvelope(launchPrompts: RuntimeLaunchPrompt[]): RuntimeLaunchPrompt | undefined {
  const newest = launchPrompts[launchPrompts.length - 1];
  if (!newest?._daemonRestartResume || hasResolvedActorPromptMetadata(newest)) {
    return newest;
  }
  return [...launchPrompts].reverse().find(hasResolvedActorPromptMetadata) ?? newest;
}

function hasResolvedActorPromptMetadata(prompt: RuntimeLaunchPrompt): boolean {
  return hasResolvedActorMetadata(prompt.source) || hasResolvedActorMetadata(prompt.context);
}

function hasResolvedActorMetadata(
  metadata:
    | {
        actorType?: string;
        contactId?: string;
        actorAgentId?: string;
        automationId?: string;
      }
    | undefined,
): boolean {
  return Boolean(
    (metadata?.actorType === "contact" && metadata.contactId) ||
      (metadata?.actorType === "agent" && metadata.actorAgentId) ||
      (metadata?.actorType === "automation" && metadata.automationId),
  );
}

function combineDeliveryBarrierMetadata(entries: Array<{ barrier: DeliveryBarrier; source?: DeliveryBarrierSource }>): {
  barrier: DeliveryBarrier;
  source?: DeliveryBarrierSource;
} {
  const [first, ...rest] = entries;
  let selected: { barrier: DeliveryBarrier; source?: DeliveryBarrierSource } = first ?? { barrier: "after_tool" };

  for (const entry of rest) {
    const chosenBarrier = chooseMoreUrgentBarrier(selected.barrier, entry.barrier);
    if (chosenBarrier !== selected.barrier) {
      selected = entry;
      continue;
    }
    if (chosenBarrier === entry.barrier && compareDeliveryBarrierSource(entry.source, selected.source) < 0) {
      selected = entry;
    }
  }

  return selected;
}

function compareDeliveryBarrierSource(left?: DeliveryBarrierSource, right?: DeliveryBarrierSource): number {
  return deliveryBarrierSourceRank(left) - deliveryBarrierSourceRank(right);
}

function deliveryBarrierSourceRank(source?: DeliveryBarrierSource): number {
  switch (source) {
    case "explicit":
      return 0;
    case "default":
      return 1;
    case "inferred":
      return 2;
    default:
      return 3;
  }
}

function isDaemonRestartNonIdleSession(session: RuntimeHostStreamingSession): boolean {
  if (session.done) return false;
  return (
    session.starting ||
    session.turnActive ||
    session.compacting ||
    session.toolRunning ||
    session.pendingAbort ||
    session.pendingWake ||
    session.pendingMessages.length > 0 ||
    Boolean(session.currentTurnPendingIds?.length)
  );
}

function describeDaemonRestartActivity(session: RuntimeHostStreamingSession): string {
  if (session.done) return "idle";
  if (session.compacting) return "compacting";
  if (session.toolRunning) return "blocked";
  if (session.pendingAbort) return "blocked";
  if (session.starting) return "thinking";
  if (session.turnActive) return "thinking";
  if (session.pendingMessages.length > 0 || session.pendingWake) return "queued";
  return "idle";
}

function shouldSkipDaemonRestartTaskSessionSnapshot(
  sessionName: string,
  session: RuntimeHostStreamingSession,
): boolean {
  const taskId = session.currentTaskBarrierTaskId ?? inferTaskIdFromDedicatedTaskSessionName(sessionName);
  if (!taskId && !isDedicatedTaskSessionName(sessionName)) {
    return false;
  }
  return !dbHasActiveAssignedTaskForSession(sessionName, taskId);
}

function isDedicatedTaskSessionName(sessionName: string): boolean {
  return /^task-[A-Za-z0-9_-]+-work(?:$|[:/])/.test(sessionName);
}

function inferTaskIdFromDedicatedTaskSessionName(sessionName: string): string | null {
  if (!isDedicatedTaskSessionName(sessionName)) return null;
  const workIndex = sessionName.indexOf("-work");
  if (workIndex <= 0) return null;
  const taskId = sessionName.slice(0, workIndex);
  return taskId.startsWith("task-") ? taskId : null;
}

/** The atom without any start confirmation, on itself or on the pause record its prompt carries; symbols kept. */
function withoutStartConfirmation(message: RuntimeUserMessage): RuntimeUserMessage {
  const { credentialAdmittedAt: _admitted, ...rest } = message;
  const record = rest.launchPrompt?._workOriginal;
  if (record?.credentialAdmittedAt === undefined) return rest;
  const { credentialAdmittedAt: _recorded, credentialAdmittedIn: _process, ...kept } = record;
  return { ...rest, launchPrompt: { ...rest.launchPrompt!, _workOriginal: kept } };
}

function cloneRuntimeUserMessage(message: RuntimeUserMessage): RuntimeUserMessage {
  const { foldedFrom, ...carrier } = message;
  const cloned = JSON.parse(JSON.stringify(carrier)) as RuntimeUserMessage;
  if (foldedFrom) cloned.foldedFrom = foldedFrom.map(cloneRuntimeUserMessage);
  // JSON isolates mutable transport data but omits host-only callbacks and symbols.
  if (message[restartContact]) cloned[restartContact] = message[restartContact];
  if (message.refreshBoundNotes) cloned.refreshBoundNotes = message.refreshBoundNotes;
  if (cloned.launchPrompt && message.launchPrompt) {
    const inherited = message.launchPrompt[inheritedContact];
    if (inherited) cloned.launchPrompt[inheritedContact] = { ...inherited };
    if (cloned.pauseReceipt && cloned.queueOwner && cloned.pendingId) {
      cloned.launchPrompt[releasedInput] = {
        receipt: cloned.pauseReceipt,
        owner: cloned.queueOwner,
        pendingId: cloned.pendingId,
        ...(cloned.recoveryNotice && { recoveryNotice: true }),
      };
    }
    const target = message.launchPrompt[recoveryTarget];
    if (target) cloned.launchPrompt[recoveryTarget] = target;
    const wake = message.launchPrompt[resolveNativeWake];
    if (wake) cloned.launchPrompt[resolveNativeWake] = wake;
    const binding = message.launchPrompt[bootstrapBinding];
    if (binding) cloned.launchPrompt[bootstrapBinding] = binding;
    if (message.launchPrompt[retainedSupplement]) cloned.launchPrompt[retainedSupplement] = true;
  }
  return cloned;
}

/**
 * A terminal physical turn is consumed. During a capacity wait the host may
 * already have authorized a distinct next attempt for its exact input cohort.
 * Persist that pending work without weakening the generic terminal fence.
 */
function getScheduledCapacityRestartMessages(
  session: RuntimeHostStreamingSession,
  crashRecovery?: RuntimeCrashRecoveryCoordinator,
): RuntimeUserMessage[] | undefined {
  const checkpoint = session.pendingCapacityRetry;
  if (
    session.done ||
    session.pendingAbort ||
    session.abortController.signal.aborted ||
    session.internalAbortReason ||
    session.currentTurnSuperseded
  ) {
    return undefined;
  }
  const safety = getRuntimeTurnReplaySafety(session, crashRecovery);
  const ownIds = new Set(session.currentTurnPendingIds ?? []);
  // A restored schedule is consumed synchronously at provider handoff. While
  // it still exists on every current input atom, even async turn preparation
  // has not delivered that cohort. Preserve it across a second restart too.
  if (!session.currentCrashRecoveryTerminal && !checkpoint && ownIds.size > 0) {
    const ownMessages = session.pendingMessages.filter((message) => message.pendingId && ownIds.has(message.pendingId));
    if (
      safety.durableBinding === "missing" ||
      safety.startedTool ||
      safety.materializedOutput ||
      safety.inputMutated ||
      ownMessages.length !== ownIds.size ||
      !ownMessages.every((message) => isScheduledProviderCapacityRetry(message.providerCapacityRetry))
    ) {
      return undefined;
    }
    return session.pendingMessages.map((message) =>
      message.pendingId && ownIds.has(message.pendingId) ? { ...message, replay: false } : message,
    );
  }
  if (!checkpoint || session.currentCrashRecoveryTerminal?.status !== "failed") return undefined;
  const scheduledState = { ...checkpoint.state, notBefore: checkpoint.notBefore };
  if (
    safety.durableBinding !== "terminal" ||
    safety.startedTool ||
    safety.materializedOutput ||
    safety.inputMutated ||
    !isScheduledProviderCapacityRetry(scheduledState)
  ) {
    return undefined;
  }
  const retryIds = new Set(checkpoint.pendingIds);
  if (
    ownIds.size === 0 ||
    ownIds.size !== retryIds.size ||
    checkpoint.pendingIds.length !== retryIds.size ||
    [...ownIds].some((id) => !retryIds.has(id))
  ) {
    return undefined;
  }
  const ownMessages = session.pendingMessages.filter((message) => message.pendingId && retryIds.has(message.pendingId));
  if (
    ownMessages.length !== retryIds.size ||
    ownMessages.some(
      (message) =>
        message.providerCapacityRetry?.startedAt !== checkpoint.state.startedAt ||
        message.providerCapacityRetry?.retries !== checkpoint.state.retries,
    )
  ) {
    return undefined;
  }
  return session.pendingMessages.map((message) =>
    message.pendingId && retryIds.has(message.pendingId)
      ? { ...message, replay: false, providerCapacityRetry: { ...scheduledState } }
      : message,
  );
}

/** Cancel suspended work before either abort path can stash it for a restart. */
function cancelYieldedRuntimeWork(
  sessionName: string,
  session: RuntimeHostStreamingSession,
  stashedMessages: Map<string, RuntimeUserMessage[]>,
): void {
  const cancelled: RuntimeUserMessage[] = [];
  const keep = (message: RuntimeUserMessage) => {
    if (!matchesRestoredOwner(message, session) || message.yieldedRequest === undefined) return true;
    cancelled.push(message);
    return false;
  };
  session.pendingMessages = session.pendingMessages.filter(keep);
  const stashed = stashedMessages.get(sessionName);
  if (stashed) {
    const remaining = stashed.filter(keep);
    if (remaining.length > 0) stashedMessages.set(sessionName, remaining);
    else stashedMessages.delete(sessionName);
  }
  session.currentTurnYieldContinuationId = undefined;
  void terminalizePendingChannelMessages(sessionName, cancelled);
}

function cloneRuntimeMessageTarget(target: RuntimeMessageTarget): RuntimeMessageTarget {
  return JSON.parse(JSON.stringify(target)) as RuntimeMessageTarget;
}

function appendRestartPendingMessages(snapshot: RestartSnapshotAccumulator, messages: RuntimeUserMessage[]): void {
  const seen = new Set(snapshot.pendingMessages.map((message) => message.pendingId).filter(Boolean));
  for (const message of messages) {
    if (message.pendingId && seen.has(message.pendingId)) continue;
    snapshot.pendingMessages.push(message);
    if (message.pendingId) seen.add(message.pendingId);
    snapshot.lastActivityAt = Math.max(snapshot.lastActivityAt, message.queuedAt ?? snapshot.lastActivityAt);
  }
  if (messages.length > 0) {
    snapshot.nonIdle = true;
  }
}

/** Tool that an explicit abort cancels mid-flight, for logs, traces, and runtime events. */
export interface RuntimeCancelledToolDescriptor {
  toolId: string | null;
  toolName: string | null;
  toolSafety: "safe" | "unsafe" | null;
  elapsedMs: number | null;
}

export function describeCancelledRuntimeTool(
  session: Pick<
    RuntimeHostStreamingSession,
    "toolRunning" | "currentToolId" | "currentToolName" | "currentToolSafety" | "toolStartTime"
  >,
  now = Date.now(),
): RuntimeCancelledToolDescriptor | null {
  if (!session.toolRunning) {
    return null;
  }
  return {
    toolId: session.currentToolId ?? null,
    toolName: session.currentToolName ?? null,
    toolSafety: session.currentToolSafety,
    elapsedMs: session.toolStartTime ? Math.max(0, now - session.toolStartTime) : null,
  };
}

function recordStreamingAbortTrace(
  crashRecovery: RuntimeCrashRecoveryCoordinator,
  sessionName: string,
  session: RuntimeHostStreamingSession,
  reason: string,
  sessionKey = sessionName,
  provenance: RuntimeAbortProvenance = {},
  cancelledTool: RuntimeCancelledToolDescriptor | null = describeCancelledRuntimeTool(session),
): void {
  recordRuntimeTraceEvent({
    sessionKey,
    sessionName,
    agentId: session.agentId,
    runId: session.traceRunId,
    turnId: session.currentTraceTurnId,
    provider: session.queryHandle.provider,
    model: session.currentModel,
    eventType: "session.abort",
    eventGroup: "session",
    status: "requested",
    source: session.currentSource,
    payloadJson: {
      reason,
      provenance,
      queueSize: session.pendingMessages.length,
      toolRunning: session.toolRunning,
      tool: session.currentToolName ?? null,
      toolSafety: session.currentToolSafety,
      toolCancelled: cancelledTool !== null,
      ...(cancelledTool ? { cancelledTool } : {}),
    },
  });
  recordStreamingTurnInterruptedTrace(crashRecovery, sessionName, session, reason, sessionKey, "aborted");
}

function recordStreamingTurnInterruptedTrace(
  crashRecovery: RuntimeCrashRecoveryCoordinator,
  sessionName: string,
  session: RuntimeHostStreamingSession,
  reason: string,
  sessionKey = sessionName,
  status: "interrupted" | "aborted" = "interrupted",
): void {
  const requestedCompletedAt = Date.now();
  const existingTerminal = session.currentCrashRecoveryTerminal;
  // Accepted provider terminals belong to the host, which may still be awaiting
  // accounting. Retirement must not seal their trace before usage and costs arrive.
  if (
    existingTerminal?.status === "complete" ||
    existingTerminal?.status === "failed" ||
    existingTerminal?.status === "interrupted"
  )
    return;
  if (!existingTerminal && !session.currentTraceTurnId && !session.currentCrashRecoveryAttemptId) {
    return;
  }
  let terminal = existingTerminal;
  if (!terminal) {
    if (!session.currentCrashRecoveryAttemptId) {
      if (crashRecovery.ownershipFailure) {
        log.error("Skipping dispatcher terminal state after crash recovery ownership loss", {
          sessionName,
          reason,
          error: crashRecovery.ownershipFailure,
        });
        return;
      }
      throw new Error("Crash recovery attempt binding missing before dispatcher terminal state");
    }
    if (session.currentCrashRecoveryAttemptId) {
      const attemptId = session.currentCrashRecoveryAttemptId;
      try {
        const terminalAttempt = crashRecovery.terminalizeTurnAttempt({
          attemptId,
          status,
          completedAt: requestedCompletedAt,
          metadata: { terminalReason: reason },
        });
        if (terminalAttempt.status !== status || terminalAttempt.completedAt !== requestedCompletedAt) {
          throw new Error(`Crash recovery attempt ${attemptId} terminalized with an unexpected first-terminal state`);
        }
        session.currentCrashRecoveryAttemptId = undefined;
        terminal = {
          status,
          completedAt: requestedCompletedAt,
          startedTool: terminalAttempt.startedTool === true || session.currentTurnToolStarted === true,
          materializedOutput: terminalAttempt.materializedOutput === true,
          inputMutated: hasRuntimeTurnAttemptInputMutation(terminalAttempt) || session.currentTurnInputMutated === true,
        };
      } catch (error) {
        if (!crashRecovery.ownershipFailure) {
          throw error;
        }
        log.error("Lost crash recovery ownership while aborting runtime turn", {
          sessionName,
          attemptId,
          reason,
          error,
        });
        session.currentCrashRecoveryAttemptId = undefined;
        return;
      }
    }
    session.currentCrashRecoveryTerminal = terminal;
  }
  if (!terminal) {
    throw new Error("Crash recovery terminal state missing after durable dispatcher terminalization");
  }
  if (!session.currentTraceTurnId || session.currentTraceTurnTerminalRecorded) {
    return;
  }

  const terminalStatus: RuntimeTurnAttemptTerminalStatus = terminal.status;
  const dispatcherWonTerminal = existingTerminal === undefined;

  recordTerminalTurnTrace({
    sessionKey,
    sessionName,
    agentId: session.agentId,
    runId: session.traceRunId,
    turnId: session.currentTraceTurnId,
    provider: session.queryHandle.provider,
    model: session.currentModel,
    status: terminalStatus,
    eventType: runtimeTurnAttemptTerminalEventType(terminalStatus),
    abortReason: dispatcherWonTerminal ? reason : null,
    startedAt: session.currentTraceTurnStartedAt,
    completedAt: terminal.completedAt,
    payloadJson: {
      reason: dispatcherWonTerminal ? reason : null,
      requestedAbortReason: reason,
      firstTerminalStatus: terminalStatus,
      source: session.currentSource ?? null,
    },
  });
  session.currentTraceTurnTerminalRecorded = true;
}

function describeSessionState(session: RuntimeHostStreamingSession): Record<string, unknown> {
  return {
    starting: session.starting,
    compacting: session.compacting,
    toolRunning: session.toolRunning,
    toolResultDeliveryPending: Boolean(session.toolResultDeliveryPending),
    turnActive: session.turnActive,
    tool: session.currentToolName ?? null,
    idleMs: session.lastActivity ? Date.now() - session.lastActivity : null,
  };
}

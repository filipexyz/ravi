import type { RuntimeRestartNoticeInFlight } from "./restart-notice.js";
import { MAX_SILENT_TURN_REPLAYS } from "./turn-liveness.js";
import type { NativeBackgroundTask, UndeliveredBackgroundWake } from "./background-work.js";
import type { DeliveryBarrier, DeliveryBarrierSource } from "../delivery-barriers.js";
import type { SessionEntry } from "../router/index.js";
import type { TurnProvenance } from "./turn-provenance.js";
import type { RuntimeCrashRecoveryCoordinator } from "./crash-recovery.js";
import type { RuntimeTurnAuthorityEnvelope } from "./delivery-queue.js";
import { hasRuntimeTurnAttemptInputMutation, type RuntimeTurnAttemptTerminalStatus } from "./crash-recovery-store.js";
import type { RuntimeCredentialAttemptBinding } from "./credential-types.js";
import type { ProviderCapacityRetryState } from "./provider-capacity-retry.js";
import type { SkillGatePersistedListener } from "./skill-gate.js";
import type {
  restartContact,
  RestartContact,
  BootstrapInput,
  ChannelBackendPromptMetadata,
  MessageActorMetadata,
  ObservationPromptMetadata,
  RaviCommandPromptMetadata,
  RuntimeLaunchPrompt,
} from "./message-types.js";
import type {
  RuntimeEventMetadata,
  RuntimeEffort,
  RuntimePromptMessage,
  RuntimeProviderId,
  RuntimeSessionHandle,
  RuntimeThinking,
  RuntimeToolPermissionMode,
} from "./types.js";

export type RuntimeToolEffectFence = "host_write_ahead" | "provider_event_only";

/**
 * A Ravi-host permission callback is the only current provider contract that
 * runs before a tool may execute. Provider-native/unrestricted adapters report
 * tool activity asynchronously, so absence of `tool.started` is not evidence
 * that no effect happened.
 */
export function resolveRuntimeToolEffectFence(
  provider: RuntimeProviderId,
  permissionMode: RuntimeToolPermissionMode,
): RuntimeToolEffectFence {
  // Codex currently advertises ravi-host permissions, but normal threads run
  // with approvalPolicy=never and its provider hook has no durable attempt ACK.
  // Pi gates every tool through a Ravi extension on its agent-level
  // beforeToolCall, and the host marks the attempt `startedTool` durably before
  // it answers allow (installCrashRecoveryApprovalFences). That ACK is what
  // `turnLiveness.toolGate: "durable_before_execute"` declares, and it is used
  // only to re-run a turn the inactivity watchdog killed (turn-liveness.ts).
  // Crash recovery and superseded turns keep Pi conservative here until they
  // are reviewed against the same proof.
  if (provider === "codex" || provider === "pi") {
    return "provider_event_only";
  }
  return permissionMode === "ravi-host" ? "host_write_ahead" : "provider_event_only";
}

export interface RuntimeMessageTarget extends MessageActorMetadata {
  channel: string;
  accountId: string;
  instanceId?: string;
  chatId: string;
  /** Thread/topic ID for platforms that support it (Telegram topics, Slack threads, Discord threads) */
  threadId?: string;
  /** Original inbound channel message ID, used for session trace correlation. */
  sourceMessageId?: string;
  /**
   * Internal routing hint: deliver responses to this target, but do not expose
   * typing/presence while background automation is working.
   */
  suppressPresence?: boolean;
}

export interface RuntimeUserMessage extends RuntimePromptMessage {
  deliveryBarrier?: DeliveryBarrier;
  deliveryBarrierSource?: DeliveryBarrierSource;
  taskBarrierTaskId?: string;
  commands?: RaviCommandPromptMetadata[];
  /** Already recorded on independent notes. Include only in the turn trace. */
  heldCommands?: RaviCommandPromptMetadata[];
  /** Original launch envelope used to recreate session metadata after an interrupt restart. */
  launchPrompt?: RuntimeLaunchPrompt;
  pendingId?: string;
  /** Keep the safe input of a previous physical turn separate from later arrivals. */
  updateCohortEpoch?: string;
  /** Preserved when a provider change or credential wait moves the queue again. */
  restoredFor?: { sessionKey: string; agentId: string };
  queuedAt?: number;
  /** Held for a runtime credential. Expires at `queuedAt` plus the retained-request TTL until consumed. */
  credentialHeld?: true;
  /**
   * Instant a confirmed restart admission judged this credential hold short of its
   * deadline. Only the immediate start that admission began may rely on it, for a few
   * minutes; a task deferral or a new credential wait clears it.
   */
  credentialAdmittedAt?: number;
  /** Restart epoch whose envelope restored this held input; lets any later drop give its task report back. */
  restoredRestartEpoch?: string;
  /** Earlier restart epochs that restored this held input before the current one (B26.3). */
  earlierRestartEpochs?: string[];
  /** Keep this supplement ahead of later arrivals through provider selection and restart. */
  retainedSupplement?: true;
  /** Trusted restart snapshot only. The transport never supplies queue atoms. */
  bootstrapInput?: BootstrapInput;
  /** Scoped to a single restored contact. Excluded from transport and snapshot JSON. */
  [restartContact]?: RestartContact;
  /** Only persisted in a subsequent trusted restart snapshot of an unconsumed atom. */
  savedRestartEpoch?: string;
  /** Trusted snapshot fields. Transport prompts cannot specify these. */
  restartNativeWake?: import("./background-task-target.js").NativeWakeProof;
  restartTarget?: { sessionKey: string; createdAt: number };
  /** Host binding of the queue, independent of the prompt's requested agent. */
  queueOwner?: { sessionKey: string; createdAt: number; agentId: string; executorId: string };
  /** Durable reference to the exact pause row, including across JSON snapshots. */
  pauseReceipt?: string;
  /** Generated recovery context is never a user request to retain. */
  recoveryNotice?: true;
  /** Stashed before the adapter could pull this input. Cleared at handoff. */
  unhandedAfterFailure?: true;
  credentialDeadline?: number;
  restartReceipt?: { epoch: string; key: string; id: string; committed?: boolean; attempted?: boolean };
  /** The note texts are already in this atom. Keep their own history attribution through restart. */
  boundNotes?: (RuntimeLaunchPrompt & { inboxId?: string; rootReceipt?: string })[];
  /** Ordered composition before decoration. Each null consumes one bound note, the final string is the carrier. */
  noteParts?: (string | null)[];
  /** Host-only callback reattached after reading a snapshot. True means the prepared text changed. */
  refreshBoundNotes?: (message: RuntimeUserMessage) => boolean;
  /** Original work for a fresh continuation after yielding to another reply surface. */
  yieldedRequest?: string;
  /** Bounded capacity retry budget travels with this logical input across physical attempts. */
  providerCapacityRetry?: ProviderCapacityRetryState;
  /** Times this input was re-run because its turn died silently (no output, no tool). Bounded to one. */
  silentTurnReplays?: number;
  /**
   * The input of a turn that is re-run after a failure that is known not to have delivered anything (a
   * credential retry). It keeps its own cohort: a message queued behind it is not folded into its prompt,
   * so a follow-up still waits for the answer to the retried request. Unlike `replay` it asks the provider
   * to reconcile nothing, and the retry is a fresh physical delivery.
   */
  retainsInputCohort?: boolean;
  /** Pending IDs of the inputs folded into this one, so each keeps its own delivery receipt. */
  foldedPendingIds?: string[];
  /** The inputs this atom was composed from, in order, so one of them can be taken out again later. */
  foldedFrom?: RuntimeUserMessage[];
  /** The restart epoch this copy was restored for, when it came from a snapshot. */
  restartEpoch?: string;
  /** Nonce the host gave the handoff that last held this input: a replay of that attempt carries it. */
  restartAttempt?: string;
}

export function runtimeTurnAttemptTerminalEventType(
  status: RuntimeTurnAttemptTerminalStatus,
): "turn.complete" | "turn.failed" | "turn.interrupted" {
  if (status === "complete") return "turn.complete";
  if (status === "failed" || status === "timeout") return "turn.failed";
  return "turn.interrupted";
}

/** Streaming session - persistent runtime process that accepts messages via AsyncGenerator */
export interface RuntimeHostStreamingSession {
  /** Canonical session captured at launch; a reused name cannot rebind this handle. */
  readonly sessionKey: string;
  /** Launch generation. A handle without this binding cannot contribute to a stop snapshot. */
  readonly sessionCreatedAt?: number;
  /** Persisted agent at launch, which can differ from the fallback executor. */
  readonly sessionAgentId?: string;
  /** Agent config used to start this runtime process. Changing it requires restart. */
  agentId: string;
  /** The runtime query handle */
  queryHandle: RuntimeSessionHandle;
  /** Provider configuration captured before launching this handle. */
  runtimeProviderConfigRevision?: number;
  /** True while the runtime provider is still bootstrapping */
  starting: boolean;
  /** Abort controller to kill the subprocess */
  abortController: AbortController;
  /** Resolve function to unblock the generator when waiting between turns */
  pushMessage: ((msg: RuntimeUserMessage | null) => void) | null;
  /** Sticky wake-up flag for queue releases that happen between generator loops */
  pendingWake: boolean;
  /** Queue of messages - stays in queue until turn completes without interrupt */
  /** The generator has already taken the initial stash ahead of the launch input. */
  stashPulled?: boolean;
  pendingMessages: RuntimeUserMessage[];
  /** Immutable reply source for the current physical provider turn. Set only when that turn starts. */
  currentSource?: RuntimeMessageTarget;
  /** Immutable resolved output target for the current turn; null means the turn must not emit externally. */
  currentReplyTarget?: RuntimeMessageTarget | null;
  /** Last successfully bound chat target in this live stream. Successor turns may reuse it. */
  lastBoundReplyTarget?: RuntimeMessageTarget;
  /** CLI-only or observer turns must not emit to a chat sink. */
  suppressChatEmit?: boolean;
  /** Authority envelope of the current turn; host-made continuations of the turn inherit it. Set with `currentSource`. */
  currentTurnAuthority?: RuntimeTurnAuthorityEnvelope;
  /** Provider-neutral channel backend identity for the currently executing turn. */
  currentChannelBackend?: ChannelBackendPromptMetadata;
  /** Runtime model currently assigned to this live stream */
  currentModel: string;
  /** Runtime effort currently assigned to this live stream */
  currentEffort?: RuntimeEffort;
  /** Runtime thinking mode currently assigned to this live stream */
  currentThinking?: RuntimeThinking;
  /** Explicit task context used to start this runtime process, if any. */
  currentTaskBarrierTaskId?: string;
  /**
   * Set by the event loop. Authorization calls `begin` when it starts waiting on
   * a person (an approval card) and `end` when it returns, so the running tool's
   * inactivity window covers the approval instead of expiring under it.
   */
  externalApprovalWait?: { begin(): void; end(): void };
  /** Tool tracking */
  toolRunning: boolean;
  /** A completed dynamic tool result is still being written to the provider callback. */
  toolResultDeliveryPending?: boolean;
  currentToolId?: string;
  currentToolName?: string;
  currentToolInput?: unknown;
  toolStartTime?: number;
  lastToolFailure?: {
    at: number;
    toolId?: string;
    toolName?: string;
    output?: unknown;
    metadata?: RuntimeEventMetadata;
    fatal?: boolean;
    fatalReason?: string;
  };
  /** Activity tracking */
  lastActivity: number;
  /** Whether the event loop is done (session ended) */
  done: boolean;
  /**
   * True while `runRuntimeEventLoop` is still running for this session, through
   * the end of its `finally`. A `done` session in that window still owns its
   * slot: the loop releases it and restarts any stashed recovery itself.
   * Slot sweepers must leave it alone, or the loop loses ownership, skips the
   * restart and strands the stashed queue with no runtime to deliver it.
   */
  eventLoopActive?: boolean;
  /** When the pool reclaimer first saw this session `done` with its loop still active. */
  closingObservedAt?: number;
  /** Whether the current turn was interrupted (discard response, keep queue) */
  interrupted: boolean;
  /** Internal cancellation reason; suppresses provider abort noise from user-facing output. */
  internalAbortReason?: string;
  /** Whether a provider turn is currently active until a terminal event arrives */
  turnActive: boolean;
  /** Signal from result handler to unblock generator after turn completes */
  onTurnComplete: (() => void) | null;
  /** Flag: SDK returned "Prompt is too long" - session needs reset */
  _promptTooLong?: boolean;
  /** Login / not-logged-in stub classified as an auth failure, not assistant text. */
  _providerAuthFailure?: string;
  /** Whether the SDK is currently compacting (do not interrupt during compaction) */
  compacting: boolean;
  /**
   * How many times this live runtime entered compaction. A prompt hook block the model read before a compaction may
   * be gone from its context, so the app hooks send blocks whole again when this changes (spec apps/hooks).
   */
  compactionEpoch?: number;
  /**
   * Whether external compaction announcements may be externalized for the turn
   * effectively executing. Snapshotted per turn from the turn's origin so that
   * automation-originated turns compact silently while human/channel turns may
   * keep announcements when `announceCompaction` is enabled. Internal
   * compaction observability is unaffected.
   */
  currentTurnProvenance?: TurnProvenance;
  /** Origin before resolving any session default. Null for an internal turn. */
  failureNoticeSource?: RuntimeMessageTarget | null;
  /** Observation delivery that caused the current turn, when this is an observer session. */
  currentObservation?: ObservationPromptMetadata;
  /**
   * Tool safety classification. Prompt-lane interrupts (steer/immediate) wait
   * for "unsafe" tools to finish; an explicit abort cancels either kind.
   */
  currentToolSafety: "safe" | "unsafe" | null;
  /** Pending abort - set when abort is requested while a completed tool result is still being delivered */
  pendingAbort: boolean;
  /** Agent mode (e.g. "sentinel") - controls compaction announcements and system commands */
  agentMode?: string;
  /** Session trace run ID for this live runtime process. */
  traceRunId?: string;
  /** Pending message ids yielded to the currently active provider turn. */
  currentTurnPendingIds?: string[];
  /** Pending IDs of the restored atoms of the turn in flight whose ledger receipts wait for the provider. */
  restartReceiptPendingIds?: (string | undefined)[];
  /** The attempt nonce of the turn that holds `restartReceiptPendingIds`: only that attempt is confirmed by its ACK. */
  restartReceiptAttempt?: string;
  /** The provider emitted an event that proves it took the current turn. Kept in memory, whether or not the receipt
   * write succeeded: it is consumption, not a durable receipt. Cleared at every handoff. */
  restartTurnTaken?: boolean;
  /** The queued atoms the turn in flight was handed, as they were at the handoff. The loop prunes the queue of an
   * interrupted turn the provider cannot prove effect-free, so what the turn still owes is read from here. */
  currentTurnActiveAtoms?: RuntimeUserMessage[];
  /** Set synchronously at the actual provider handoff, after asynchronous preparation. */
  currentTurnHandedOff?: boolean;
  /**
   * `_correlationId`s of the prompts this physical turn consumed. Runtime events carry
   * them as `_correlationIds`, so a waiter knows which turn is its own.
   */
  currentTurnCorrelationIds?: string[];
  /** Whether a newer prompt intentionally preempted the active provider turn. */
  currentTurnSuperseded?: boolean;
  /** Queued continuation owns the logical channel turn after this physical turn yields. */
  currentTurnYieldContinuationId?: string;
  /** Whether the current provider turn has started at least one tool. Used to block unsafe replay. */
  currentTurnToolStarted?: boolean;
  /**
   * Whether the provider emitted any event for the current physical turn. Until it does, nothing proves the
   * provider received the turn's input, so a newer message that supersedes the turn carries that input with it.
   */
  currentTurnProviderAcknowledged?: boolean;
  /**
   * The restart notice written into the turn handed to the adapter, consumed when the provider takes the turn
   * (its first event that is not a failure or an interruption); a turn that ends without that keeps it waiting.
   */
  restartNoticeInFlight?: RuntimeRestartNoticeInFlight;
  /** Whether prompt-bearing provider control mutated the physical turn after its immutable handoff. */
  currentTurnInputMutated?: boolean;
  /** Whether tool effects are fenced durably before execution or only observed asynchronously. */
  toolEffectFence?: RuntimeToolEffectFence;
  /** Current Session Trace turn ID while a provider turn is active. */
  currentTraceTurnId?: string;
  currentTraceTurnStartedAt?: number;
  currentTraceUserPromptSha256?: string;
  currentTraceSystemPromptSha256?: string;
  currentTraceRequestBlobSha256?: string;
  currentTraceTurnTerminalRecorded?: boolean;
  /**
   * Last `runtime.status` value already written to the trace for the current
   * trace turn (`<turnId>\u0000<status>`). Providers repeat an identical status
   * on every internal step; only transitions are persisted.
   */
  currentTraceStatusRecorded?: string;
  /** Whether this physical turn already published a runtime SSE terminal. */
  runtimeTerminalSseEmitted?: boolean;
  /** Durable crash-recovery attempt currently owning the provider turn. */
  currentCrashRecoveryAttemptId?: string;
  /** First durable terminal fence for the current provider delivery. */
  currentCrashRecoveryTerminal?: {
    attemptId?: string;
    status: RuntimeTurnAttemptTerminalStatus;
    completedAt: number;
    startedTool: boolean;
    materializedOutput: boolean;
    inputMutated?: boolean;
  };
  /** Host-authorized next capacity attempt; distinct from the consumed physical turn. */
  pendingCapacityRetry?: {
    pendingIds: string[];
    state: ProviderCapacityRetryState;
    notBefore: number;
  };
  /** This scheduled retry was durably copied before daemon shutdown. */
  capacityRetrySnapshotSaved?: boolean;
  /** Durable handoff failed before the prompt reached the provider. */
  durableTurnPreparationFailed?: boolean;
  /** Managed runtime credential selected for this provider process, if any. */
  currentRuntimeCredential?: RuntimeCredentialAttemptBinding;
  quotaEpisodeId?: string;
  /**
   * Live `RAVI_CONTEXT_KEY` published into the provider spawn/tool env.
   * Native Pi steer must not keep a long-lived turn on a revoked/expired key.
   */
  currentRuntimeContextKey?: string;
  nativeTaskAuthority?: import("../permissions/source/hold.js").NativeTaskTurnAuthority;
  /**
   * The context key of the turn a newer message superseded (set when a
   * successor interrupts it). Its revocation then reads as superseded, not as
   * a withdrawal, so work that turn already handed off keeps its requester.
   */
  supersededRuntimeContextKey?: string;
  currentBridgeTurnId?: string;
  /** Recovery timer for the narrow state where a provider is alive but not accepting queued input. */
  idleGapRecoveryTimer?: ReturnType<typeof setTimeout>;
  /** Timer that evicts an idle provider process from the runtime pool. */
  idleSessionEvictionTimer?: ReturnType<typeof setTimeout>;
  /**
   * Background tasks the provider opened (`task_started`) and has not reported
   * finished. A session with an entry here is not idle: evicting it would kill
   * the task with the provider process and lose the completion.
   */
  backgroundTaskOwner?: { sessionKey: string; agentId: string; createdAt: number };
  pendingBackgroundTasks?: Map<string, NativeBackgroundTask>;
  /**
   * Background outcomes whose wake the durable prompt queue has not accepted
   * yet. They are being redelivered; until then the session is not idle.
   */
  undeliveredBackgroundWakes?: Map<string, UndeliveredBackgroundWake>;
  /**
   * Host-loop observer for skill-gate deliveries persisted in-process by the
   * authorize path. Set while the event loop owns this stream so live state
   * and `skill.visibility.loaded` telemetry reflect the load inside the turn.
   */
  onSkillGatePersisted?: SkillGatePersistedListener;
}

async function* emptyRuntimeEvents(): AsyncGenerator<never> {}

export function createPendingRuntimeHandle(provider: RuntimeProviderId): RuntimeSessionHandle {
  return {
    provider,
    events: emptyRuntimeEvents(),
    interrupt: async () => {},
  };
}

export interface RuntimeMessageStashOptions {
  crashRecovery?: RuntimeCrashRecoveryCoordinator;
  /** Reconcile an ambiguously delivered turn before deciding whether it may be retried. */
  reconcileCurrentTurn?: boolean;
  /**
   * Keep the messages of a superseded turn that left no effect (no tool started, no output, no input
   * mutation). A superseded turn is normally dropped because its prompt is already in the provider
   * history; when the turn is stopped before the provider checked the prompt and the runtime restarts,
   * that prompt exists nowhere else, and dropping it loses a person's message. Re-sending a prompt the
   * provider did see is a duplicate; losing one it did not see is not recoverable.
   */
  keepSupersededTurnWithoutEffects?: boolean;
  /**
   * Re-run the current turn: the caller proved it left no effect (see `decideSilentTurnReplay`). Its
   * messages are kept and counted in `silentTurnReplays`, so the same input is not re-run forever.
   */
  replaySilentTurn?: boolean;
  /**
   * The restored inputs a superseded turn still owes that no successor carries (another participant interrupted it),
   * given the successors that are kept. A turn that cannot be kept (no proof that it left no effect) loses its own
   * queue entries, but the provider emitted nothing that proves it took these inputs, so they go with the stash as
   * deliveries of their own, as the restart snapshot keeps them.
   */
  owedSupersededInputs?: (successors: RuntimeUserMessage[]) => RuntimeUserMessage[];
}

// A client ID is allocated before the adapter can pull the turn. Capture the
// exact group while its IDs still exist. A later stash may have no live turn.
export function markUnhandedAfterFailure(
  session: Pick<RuntimeHostStreamingSession, "currentTurnPendingIds" | "currentTurnHandedOff">,
  messages: readonly RuntimeUserMessage[],
): void {
  const current = new Set(session.currentTurnPendingIds);
  for (const atom of messages) {
    if (!atom.launchPrompt || atom.replay || atom.yieldedRequest || atom.restartReceipt?.committed) continue;
    const prepared = session.currentTurnHandedOff === false && atom.pendingId && current.has(atom.pendingId);
    if (atom.clientMessageId && !prepared) continue;
    atom.unhandedAfterFailure = true;
  }
}

export function bindQueueOwner(
  session: RuntimeHostStreamingSession,
  messages: RuntimeUserMessage[],
): RuntimeUserMessage[] {
  const { sessionKey, sessionCreatedAt, sessionAgentId, agentId } = session;
  if (sessionCreatedAt === undefined || !sessionAgentId) return messages;
  for (const message of messages) {
    message.queueOwner ??= { sessionKey, createdAt: sessionCreatedAt, agentId: sessionAgentId, executorId: agentId };
    if (message.foldedFrom) {
      message.foldedFrom = message.foldedFrom.map((part) => ({
        ...part,
        queueOwner: part.queueOwner ?? message.queueOwner,
      }));
    }
  }
  return messages;
}

function bindStashedCopies(session: RuntimeHostStreamingSession, messages: RuntimeUserMessage[]) {
  markUnhandedAfterFailure(
    session,
    messages.filter((message) => message.clientMessageId),
  );
  return bindQueueOwner(session, messages);
}

export function stashPendingRuntimeMessages(
  sessionName: string,
  session: RuntimeHostStreamingSession,
  stashedMessages: Map<string, RuntimeUserMessage[]>,
  options: RuntimeMessageStashOptions = {},
): number {
  const safety = getRuntimeTurnReplaySafety(session, options.crashRecovery);
  // Only a provider with a durable pre-tool acknowledgement can prove "no tool ran": Codex and Pi report
  // tool starts asynchronously, so a missing marker there is not evidence of no effect.
  const keepSupersededTurn =
    options.keepSupersededTurnWithoutEffects === true &&
    session.currentTurnSuperseded === true &&
    session.toolEffectFence === "host_write_ahead" &&
    // No durable binding (closed coordinator, missing attempt, open trace without attempt) means the
    // absence of an effect marker is a missing record, not proof: keep the existing replay fence.
    safety.replayable &&
    session.currentCrashRecoveryTerminal?.status !== "complete" &&
    !safety.startedTool &&
    !safety.materializedOutput &&
    !safety.inputMutated &&
    session.currentTurnToolStarted !== true &&
    session.currentTurnInputMutated !== true;
  const replaySilentTurn = options.replaySilentTurn === true && !keepSupersededTurn;
  const replayableMessages = keepSupersededTurn
    ? session.pendingMessages
    : replaySilentTurn
      ? getReplayablePendingRuntimeMessages(session)
      : options.reconcileCurrentTurn
        ? getReplayablePendingRuntimeMessages(session)
        : getCrashRecoveryReplayablePendingRuntimeMessages(session, options.crashRecovery);
  const owedActive =
    !keepSupersededTurn && session.currentTurnSuperseded === true && options.owedSupersededInputs
      ? options.owedSupersededInputs(replayableMessages).map((atom) => ({ ...atom, clientMessageId: undefined }))
      : [];
  if (replayableMessages.length === 0 && owedActive.length === 0) {
    return 0;
  }
  const reconciliationIds = options.reconcileCurrentTurn ? new Set(session.currentTurnPendingIds ?? []) : undefined;

  const keptTurnIds = keepSupersededTurn ? new Set(session.currentTurnPendingIds ?? []) : undefined;
  const replayedTurnIds = replaySilentTurn ? new Set(session.currentTurnPendingIds ?? []) : undefined;
  stashForOwner(
    stashedMessages,
    sessionName,
    session,
    bindStashedCopies(session, [
      ...owedActive,
      ...replayableMessages.flatMap((message) => {
        const cloned = cloneRuntimeMessageForStash(message, reconciliationIds, safety.replayable || replaySilentTurn);
        const parts = message.foldedFrom;
        if (isCurrentTurnMessage(message, replayedTurnIds) && parts?.length) {
          // The replay budget is each input's, not the group's: an input already re-run once does not run again
          // because it was folded under a new message, and the group goes back whole only if every input may.
          const eligible = parts.filter((part) => (part.silentTurnReplays ?? 0) < MAX_SILENT_TURN_REPLAYS);
          if (eligible.length < parts.length) {
            return eligible.map((part) => ({
              ...part,
              foldedPendingIds: undefined,
              silentTurnReplays: (part.silentTurnReplays ?? 0) + 1,
            }));
          }
          return [
            {
              ...cloned,
              silentTurnReplays: (message.silentTurnReplays ?? 0) + 1,
              foldedFrom: parts.map((part) => ({ ...part, silentTurnReplays: (part.silentTurnReplays ?? 0) + 1 })),
            },
          ];
        }
        const stashed = isCurrentTurnMessage(message, replayedTurnIds)
          ? { ...cloned, silentTurnReplays: (message.silentTurnReplays ?? 0) + 1 }
          : cloned;
        // The recovered turn runs as its own turn: without the cohort marker an idle restored runtime would
        // fold a compatible follow-up from the same chat into it.
        return [
          message.pendingId && keptTurnIds?.has(message.pendingId) ? { ...stashed, retainsInputCohort: true } : stashed,
        ];
      }),
    ]),
  );
  return replayableMessages.length + owedActive.length;
}

export function stashCurrentTurnRuntimeMessages(
  sessionName: string,
  session: RuntimeHostStreamingSession,
  stashedMessages: Map<string, RuntimeUserMessage[]>,
  options: RuntimeMessageStashOptions = {},
): number {
  const currentTurnPendingIds = new Set(session.currentTurnPendingIds ?? []);
  if (currentTurnPendingIds.size === 0) {
    return 0;
  }

  const safety = getRuntimeTurnReplaySafety(session, options.crashRecovery);
  const messages =
    // A turn that is re-run (a credential retry, a recovery of a turn that never ended) is stashed with
    // everything queued behind it. Only the turn's own messages used to be kept, so a successor that was
    // already in the queue (a follow-up, a parent's instruction waiting behind the turn) was lost when
    // the session restarted around the retry. `getReplayablePendingRuntimeMessages` is every pending
    // message, or only the successors when the turn was superseded; a turn that cannot be re-run keeps
    // only its successors.
    (
      options.reconcileCurrentTurn || safety.replayable
        ? getReplayablePendingRuntimeMessages(session)
        : getPendingRuntimeTurnSuccessors(session)
    ).map((message) => {
      const stashed = cloneRuntimeMessageForStash(
        message,
        options.reconcileCurrentTurn ? currentTurnPendingIds : undefined,
        safety.replayable,
      );
      // A reconciled turn keeps its cohort through `replay`. A turn re-run after a known failure keeps it
      // through its own marker: restored into an idle session, the follow-up queued behind it is releasable
      // at once, and nothing else would stop it from being folded into the retried request's prompt.
      return !stashed.replay && message.pendingId && currentTurnPendingIds.has(message.pendingId)
        ? { ...stashed, retainsInputCohort: true }
        : stashed;
    });

  if (messages.length === 0) {
    return 0;
  }

  stashForOwner(stashedMessages, sessionName, session, bindStashedCopies(session, messages));
  return messages.length;
}

/** Without named turn ids every pending atom may belong to the current turn, so all of them count. */
function isCurrentTurnMessage(message: RuntimeUserMessage, currentTurnIds: ReadonlySet<string> | undefined): boolean {
  if (!currentTurnIds) return false;
  if (currentTurnIds.size === 0) return true;
  return Boolean(message.pendingId && currentTurnIds.has(message.pendingId));
}

/** How many times the current turn's input was already re-run after a silent turn. */
/** The IDs of every input of the turn in flight: the atoms it was handed, and the inputs folded into them. */
export function currentTurnInputIds(
  session: Pick<RuntimeHostStreamingSession, "pendingMessages" | "currentTurnPendingIds">,
): Set<string> {
  const ids = new Set(session.currentTurnPendingIds ?? []);
  for (const message of session.pendingMessages ?? []) {
    if (message.pendingId && ids.has(message.pendingId))
      for (const folded of message.foldedPendingIds ?? []) ids.add(folded);
  }
  return ids;
}

export function countSilentTurnReplays(
  session: Pick<RuntimeHostStreamingSession, "pendingMessages" | "currentTurnPendingIds">,
): number {
  const ids = new Set(session.currentTurnPendingIds ?? []);
  let replays = 0;
  for (const message of session.pendingMessages ?? []) {
    if (!isCurrentTurnMessage(message, ids)) continue;
    // The budget is the input's: a group is as spent as its least-replayed input, since only the inputs with
    // budget left go back (see `stashPendingRuntimeMessages`).
    const inputs = message.foldedFrom?.length ? message.foldedFrom : [message];
    replays = Math.max(replays, Math.min(...inputs.map((input) => input.silentTurnReplays ?? 0)));
  }
  return replays;
}

function cloneRuntimeMessageForStash(
  message: RuntimeUserMessage,
  reconciliationIds?: ReadonlySet<string>,
  terminalReplayAllowed = true,
): RuntimeUserMessage {
  const reconcile = Boolean(message.pendingId && reconciliationIds?.has(message.pendingId));
  return {
    ...message,
    ...(reconcile ? { replay: true, terminalReplayAllowed } : {}),
  };
}

export type RuntimeQueueOwner = Pick<RuntimeHostStreamingSession, "sessionKey" | "agentId" | "sessionAgentId">;

/** Queue ownership follows the persisted agent. Only a live handle also carries a distinct executor. */
export function queueAgentOf(owner: Pick<RuntimeQueueOwner, "agentId" | "sessionAgentId">): string {
  return owner.sessionAgentId ?? owner.agentId;
}

/** A name can be reused while a previous owner's credential hold is still resident. */
export function takeOwnedStash(
  stash: Map<string, RuntimeUserMessage[]>,
  name: string,
  owner: RuntimeQueueOwner | null,
) {
  const all = stash.get(name) ?? [];
  const eligible = all.filter((message) => matchesRestoredOwner(message, owner));
  const remaining = all.filter((message) => !matchesRestoredOwner(message, owner));
  if (remaining.length) stash.set(name, remaining);
  else stash.delete(name);
  return eligible;
}

function stashForOwner(
  stash: Map<string, RuntimeUserMessage[]>,
  name: string,
  session: RuntimeQueueOwner,
  messages: RuntimeUserMessage[],
) {
  const owner = { sessionKey: session.sessionKey, agentId: queueAgentOf(session) };
  const foreign = (stash.get(name) ?? []).filter((message) => !matchesRestoredOwner(message, owner));
  stash.set(name, [
    ...foreign,
    ...messages.map((message) => ({ ...message, restoredFor: message.restoredFor ?? owner })),
  ]);
}

/** The restarts a held hold was restored for: the current one and the earlier ones it kept (B26.3). */
export function restoredRestartEpochs(message: RuntimeUserMessage): string[] {
  return [message.restoredRestartEpoch, ...(message.earlierRestartEpochs ?? [])].filter((e): e is string => Boolean(e));
}

/**
 * Every restart epoch a queued input still owes: the restarts that restored it (held or ordinary) and, for a composed
 * atom, those of each folded part. The boot and the dispatcher judge the same inputs with this one rule (COR-N2).
 */
export function restartEpochsOwedBy(message: RuntimeUserMessage): string[] {
  return [...restartEpochsOfInput(message), ...(message.foldedFrom ?? []).flatMap(restartEpochsOfInput)];
}

/** The restart epochs one input owes by itself, without the parts folded into it. */
export function restartEpochsOfInput(message: RuntimeUserMessage): string[] {
  return [...restoredRestartEpochs(message), ...(message.restartEpoch ? [message.restartEpoch] : [])];
}

export function matchesRestoredOwner(message: RuntimeUserMessage, owner: RuntimeQueueOwner | null): boolean {
  const target = message.restoredFor;
  return !target || (target.sessionKey === owner?.sessionKey && target.agentId === queueAgentOf(owner));
}

export function getReplayablePendingRuntimeMessages(session: RuntimeHostStreamingSession): RuntimeUserMessage[] {
  if (!session.currentTurnSuperseded) {
    return session.pendingMessages;
  }

  const currentTurnPendingIds = new Set(session.currentTurnPendingIds ?? []);
  if (currentTurnPendingIds.size === 0) {
    return session.pendingMessages;
  }

  return session.pendingMessages.filter(
    (message) => !message.pendingId || !currentTurnPendingIds.has(message.pendingId),
  );
}

export interface RuntimeTurnReplaySafety {
  replayable: boolean;
  startedTool: boolean;
  materializedOutput: boolean;
  inputMutated: boolean;
  durableBinding: "none" | "active" | "terminal" | "missing";
}

/**
 * Resolve the durable replay fence for the physical turn currently bound to a
 * streaming session. Missing durable ownership is fail-closed once a trace has
 * started; a pre-handoff preparation failure remains replayable because the
 * provider never received the prompt.
 */
export function getRuntimeTurnReplaySafety(
  session: RuntimeHostStreamingSession,
  crashRecovery?: RuntimeCrashRecoveryCoordinator,
): RuntimeTurnReplaySafety {
  // Attempt creation happens before the generator yields to the provider. A
  // failure at that boundary proves this physical turn was never delivered,
  // even when the coordinator entered fail-closed while persisting it.
  if (session.durableTurnPreparationFailed) {
    return {
      replayable: true,
      startedTool: false,
      materializedOutput: false,
      inputMutated: false,
      durableBinding: "none",
    };
  }

  const terminal = session.currentCrashRecoveryTerminal;
  if (crashRecovery && !crashRecovery.acceptingDeliveries) {
    return {
      replayable: false,
      startedTool: terminal?.startedTool === true || session.currentTurnToolStarted === true,
      materializedOutput: terminal?.materializedOutput === true,
      inputMutated: terminal?.inputMutated === true || session.currentTurnInputMutated === true,
      durableBinding: "missing",
    };
  }
  if (terminal) {
    const startedTool = terminal.startedTool || session.currentTurnToolStarted === true;
    const inputMutated = terminal.inputMutated === true || session.currentTurnInputMutated === true;
    return {
      replayable:
        terminal.status !== "complete" &&
        session.toolEffectFence === "host_write_ahead" &&
        !startedTool &&
        !terminal.materializedOutput &&
        !inputMutated,
      startedTool,
      materializedOutput: terminal.materializedOutput,
      inputMutated,
      durableBinding: "terminal",
    };
  }

  const attemptId = session.currentCrashRecoveryAttemptId;
  if (attemptId) {
    const attempt = crashRecovery?.getActiveTurnAttempt?.(attemptId);
    if (!attempt) {
      return {
        replayable: false,
        startedTool: session.currentTurnToolStarted === true,
        materializedOutput: false,
        inputMutated: session.currentTurnInputMutated === true,
        durableBinding: "missing",
      };
    }
    const startedTool = attempt.startedTool || session.currentTurnToolStarted === true;
    const inputMutated = hasRuntimeTurnAttemptInputMutation(attempt) || session.currentTurnInputMutated === true;
    return {
      replayable:
        session.toolEffectFence === "host_write_ahead" && !startedTool && !attempt.materializedOutput && !inputMutated,
      startedTool,
      materializedOutput: attempt.materializedOutput,
      inputMutated,
      durableBinding: "active",
    };
  }

  if (
    session.currentTraceTurnId &&
    !session.currentTraceTurnTerminalRecorded &&
    !session.durableTurnPreparationFailed
  ) {
    return {
      replayable: false,
      startedTool: session.currentTurnToolStarted === true,
      materializedOutput: false,
      inputMutated: session.currentTurnInputMutated === true,
      durableBinding: "missing",
    };
  }

  if (session.currentTurnToolStarted) {
    return {
      replayable: false,
      startedTool: true,
      materializedOutput: false,
      inputMutated: session.currentTurnInputMutated === true,
      durableBinding: "missing",
    };
  }

  return {
    replayable: true,
    startedTool: false,
    materializedOutput: false,
    inputMutated: false,
    durableBinding: "none",
  };
}

/**
 * Host-initiated abort (operator/ownership), not a provider end-of-prompt race.
 * ACP `handle_prompt.done ok=true` and `stopReason=cancelled` without this
 * marker must not discard a turn that already ran tools.
 */
export function isExplicitLocalRuntimeAbort(reason?: string | null): boolean {
  if (!reason) return false;
  return (
    reason === "explicit_abort" ||
    reason.startsWith("explicit_abort") ||
    reason === "crash_recovery_ownership_lost" ||
    reason === "deferred_abort"
  );
}

/**
 * Provider closed the prompt after tools already finished (or after tools plus
 * materialized output) without an explicit local abort. Keep successors and
 * recover visibly instead of discarding the turn as an unsafe interrupt.
 *
 * This is the leftover-interrupt path. A tools-then-silence `turn.complete`
 * must still be refused by the Grok adapter / host continuation gate — do
 * not treat #473 cancelled→complete as user-visible success.
 */
export function isProviderEndedAfterCompletedTools(
  session: Pick<RuntimeHostStreamingSession, "internalAbortReason" | "toolRunning" | "currentTurnSuperseded">,
  safety: Pick<RuntimeTurnReplaySafety, "startedTool" | "materializedOutput">,
): boolean {
  if (session.currentTurnSuperseded || isExplicitLocalRuntimeAbort(session.internalAbortReason)) return false;
  if (safety.startedTool && safety.materializedOutput) return true;
  if (session.internalAbortReason) return false;
  if (!safety.startedTool) return false;
  return safety.materializedOutput || session.toolRunning === false;
}

/**
 * Return messages safe to carry into a replacement runtime. If the physical
 * turn has durable side-effect/output evidence, its own pending ids are
 * excluded while independently queued successors remain eligible.
 */
export function getCrashRecoveryReplayablePendingRuntimeMessages(
  session: RuntimeHostStreamingSession,
  crashRecovery?: RuntimeCrashRecoveryCoordinator,
): RuntimeUserMessage[] {
  const safety = getRuntimeTurnReplaySafety(session, crashRecovery);
  if (session.currentCrashRecoveryTerminal?.status === "complete") {
    return (session.currentTurnPendingIds?.length ?? 0) > 0
      ? getPendingRuntimeTurnSuccessors(session)
      : session.pendingMessages;
  }
  return safety.replayable ? getReplayablePendingRuntimeMessages(session) : getPendingRuntimeTurnSuccessors(session);
}

export function getPendingRuntimeTurnSuccessors(session: RuntimeHostStreamingSession): RuntimeUserMessage[] {
  const pendingMessages = session.pendingMessages ?? [];
  const currentTurnPendingIds = new Set(session.currentTurnPendingIds ?? []);
  if (currentTurnPendingIds.size === 0) {
    // Without named current-turn ids, only treat later queued atoms as
    // successors once a yield is proven: some pending message already has a
    // provider clientMessageId. If nothing was yielded, fail closed — the
    // remaining atoms may still be the current physical turn.
    if (!pendingMessages.some((message) => Boolean(message.clientMessageId))) {
      return [];
    }
    return pendingMessages.filter((message) => typeof message.pendingId === "string" && !message.clientMessageId);
  }
  return pendingMessages.filter(
    (message) => typeof message.pendingId === "string" && !currentTurnPendingIds.has(message.pendingId),
  );
}

/**
 * A finished session whose slot a sweeper may release. `done` alone is not
 * enough: while its event loop is still running, the loop owns the slot and
 * its cleanup restarts any stashed recovery (see `eventLoopActive`).
 */
export function isReleasableDoneRuntimeSession(
  session: Pick<RuntimeHostStreamingSession, "done" | "eventLoopActive">,
): boolean {
  return session.done && session.eventLoopActive !== true;
}

export function shutdownRuntimeStreamingSession(session: RuntimeHostStreamingSession, reason?: string): void {
  if (reason) {
    session.internalAbortReason = reason;
  }
  session.done = true;
  session.starting = false;
  if (session.idleGapRecoveryTimer) {
    clearTimeout(session.idleGapRecoveryTimer);
    session.idleGapRecoveryTimer = undefined;
  }
  if (session.idleSessionEvictionTimer) {
    clearTimeout(session.idleSessionEvictionTimer);
    session.idleSessionEvictionTimer = undefined;
  }

  session.queryHandle.interrupt().catch(() => {});

  if (session.pushMessage) {
    session.pushMessage(null);
    session.pushMessage = null;
  }

  // Abort owns cascading authority cleanup; terminal settlement releases only
  // this turn's key and removes its listener, so the signal must happen first.
  if (!session.abortController.signal.aborted) {
    session.abortController.abort();
  }

  if (session.onTurnComplete) {
    session.onTurnComplete();
    session.onTurnComplete = null;
  }
}

export function resolveStoredRuntimeProvider(
  session: Pick<SessionEntry, "runtimeProvider" | "providerSessionId" | "sdkSessionId">,
): RuntimeProviderId | undefined {
  if (session.runtimeProvider) {
    return session.runtimeProvider;
  }

  if (session.providerSessionId || session.sdkSessionId) {
    // Legacy sessions predate the runtime_provider column. Modern sessions always
    // record runtime_provider (session-launcher), so a stored session id with no
    // provider can only be a pre-multi-provider Claude session — not the current
    // default (which has since moved to codex).
    return LEGACY_RUNTIME_PROVIDER_ID;
  }

  return undefined;
}

/** Provider that owned sessions created before the runtime_provider column existed. */
export const LEGACY_RUNTIME_PROVIDER_ID: RuntimeProviderId = "claude";

import { isBridgeSessionRef } from "../../bridge/isolation.js";
import { threadCardActivity } from "../../threads/card-activity.js";
import { deriveQueueStatesForSessions } from "../../runtime/session-queue-read.js";
import {
  claimCardEdit,
  dueCardRevisions,
  isCardEditPending,
  markCardDue,
  postponeCardEdit,
  readCardState,
} from "./thread-card-store.js";
import { acknowledgeQuotaParent, heldQuotaNotice, quotaRestartPending } from "../../runtime/credential-episode.js";
import { slackThreadRuntimeLabel, reconcileQueuedRoots, rootIssueFor } from "./thread-root.js";
import type { RootIssue } from "../../threads/root-outcome.js";
export { slackThreadRuntimeLabel } from "./thread-root.js";
import { threadInitialInstruction } from "./thread-bootstrap-state.js";
import { isWorkPaused, isPendingWorkPaused } from "../../runtime/work-pause.js";
import { threadAgentBeyondSnapshot } from "../../permissions/source/thread-agent.js";
import { decisionHeadline } from "../../decisions/question.js";
import { parsePullRequestRef, reviewGithubRead } from "../../handoffs/review-dispatch.js";
import { type PrCiState, readPrCiState } from "../../hooks/gh-pr-ci-state.js";
import { getDecisionWaitSummary, listDecisions } from "../../decisions/store.js";
import { resolveTriggerActivation } from "../../triggers/activation.js";
import { isGhFollowTriggerName } from "../../triggers/follow-trigger-names.js";
import { dbListTriggersByReplySession } from "../../triggers/triggers-db.js";
import { dbGetContext, getDb } from "../../router/router-db.js";
import { createHash, randomUUID } from "node:crypto";
import { CliExpectedError } from "../../cli/expected-error.js";
import { nats } from "../../nats.js";
import { publishSessionPrompt, type PublishSessionPromptOptions } from "../../omni/session-stream.js";
import {
  type ThreadNoticePolicyDeps,
  threadNoticeDelivery,
  threadNoticeSupersedeKey,
} from "../../session-inbox/policy.js";
import { enqueueInboxItem } from "../../session-inbox/store.js";
import { publishChannelSessionPrompt } from "../session-prompt.js";
import { bindChildRunSession, isChildRunSurfaceRef, markChildRunLaunched } from "../../automation/child-runs.js";
import { handOffClosingThreadFollows } from "../../triggers/follow-owner.js";
import { clearTriggersRefreshPending, markTriggersRefreshPending } from "../../triggers/refresh-intent.js";
import { frozenThreadAttentionCallerContextId, prepareThreadAttentionNotice } from "./thread-attention-admission.js";
import { publishChannelOutboundJobDurably } from "../outbound-publish-outbox.js";
import { getChannelOutboundFinalFailure, getChannelOutboundReceipt } from "../outbound-receipts.js";
import {
  completionNoticeState,
  decideThreadCompletionDelivery,
  getThreadCompletionDelivery,
  listThreadCompletionDeliveriesToReconcile,
  markThreadCompletionHandedOff,
  markThreadCompletionShown,
  prepareThreadCompletion,
  recordThreadCompletionNoticeMessage,
  settleThreadCompletionDelivery,
  type ThreadCompletionDelivery,
  type ThreadCompletionNoticeState,
} from "./thread-completion-delivery.js";
import { buildChannelChatActionJob, buildChannelTextOutboundJob, type ChannelOutboundJob } from "../outbound-stream.js";
import { describeThreadOutcomeForPeople, type ThreadTurnOutcome } from "../../threads/outcome.js";
import {
  attachChatToSession,
  ensureUniqueName,
  expandHome,
  generateThreadForkSessionName,
  getAgent,
  getOrCreateSession,
  getSession,
  loadRouterConfig,
  updateSessionContext,
  updateSessionEffortOverride,
  updateSessionModelOverride,
  updateSessionName,
  updateSessionRuntimeProviderOverride,
  updateSessionSource,
  updateSessionThinkingLevel,
  updateSessionThreadId,
} from "../../router/index.js";
import { dbFindChat, dbGetChat, dbGetSessionDefaultChatId, dbUpsertChat } from "../../router/router-db.js";
import type { SessionEntry } from "../../router/types.js";
import type {
  ChannelTurnAction,
  MessageContext,
  MessageTarget,
  RuntimeTurnOriginPrincipal,
} from "../../runtime/message-types.js";
import { buildSessionRelayTurnOrigin, type SessionRelayOriginContext } from "../../runtime/turn-origin.js";
import { getContext } from "../../cli/context.js";
import type { DeliveryBarrier, DeliveryBarrierSource } from "../../delivery-barriers.js";
import { applyProviderModelRule } from "../../runtime/model-catalog.js";
import { resolveEffectiveSessionRuntime } from "../../runtime/runtime-selection.js";
import { logger } from "../../utils/logger.js";
import {
  describeHandoff,
  HandoffDeliveryUncertain,
  type HandoffDeliveryPorts,
  handoffsNewToParent,
} from "../../handoffs/reconcile.js";
import {
  auditPullTargets,
  type HandoffAuditVerdict,
  type PullRequestReader,
  tieCommand,
  tieWaitsToPullRequests,
} from "../../handoffs/audit.js";
import { type HandoffPullTarget, isPlainShaWait, prKey } from "../../handoffs/pr-lifecycle.js";
import { acknowledgeChildHandoffs, sessionDisplayName } from "../../handoffs/service.js";
import {
  bindSlackThreadCreation,
  claimSlackThreadCreation,
  claimSlackThreadParentReturn,
  closeSlackThreadLifecycle,
  completeSlackThreadCreation,
  completeSlackThreadParentReturn,
  failSlackThreadLifecycle,
  findSlackThreadLifecycleByChildRef,
  findSlackThreadLifecycleByChildSession,
  findSlackThreadLifecycleByParentAndProviderThread,
  findSlackThreadLifecycleByParentChatAndProviderThread,
  getSlackThreadLifecycle,
  listLiveReviewThreadLifecycles,
  listPendingSlackThreadCreations,
  listPendingSlackThreadParentReturns,
  countSlackThreadLifecyclesByParent,
  listAllSlackThreadLifecyclesByParent,
  listSlackThreadLifecyclesByParent,
  registerInboundSlackThread,
  releaseSlackThreadCreationClaim,
  releaseSlackThreadParentReturnClaim,
  reopenSlackThreadLifecycle,
  type CloseSlackThreadLifecycleResult,
  type SlackThreadLifecycleRecord,
  type SlackThreadListState,
} from "./thread-lifecycle-store.js";
import type { SlackThreadCardState } from "./thread-card.js";
import {
  getLatestSessionTurn,
  getReviewEndEvent,
  getSessionTurn,
  listLatestSessionTurns,
  listRecentSessionEventsByType,
} from "../../session-trace/session-trace-db.js";
import {
  readRetainedStartsForQueue,
  requestSessionQueueLiveSnapshot,
  type SessionQueueLiveResult,
} from "../../runtime/session-queue-read.js";
import { RETAINED_START_TTL_MS } from "../../runtime/start-admission-resume.js";
import { deriveSessionQueueState, indexSessionQueueSources } from "../../runtime/session-queue-state.js";
import { classifyAbortRecovery } from "../../runtime/recovery-classification.js";
import { getThreadRecoveryExhausted, THREAD_NOTICE_CAUSE_DEDUPE_MS } from "./thread-turn-health.js";
import { observeThreadTurn, THREAD_UNRECOVERED_ABORT_GRACE_MS } from "./thread-turn-health.js";
import { listHandoffs } from "../../handoffs/store.js";
import {
  fallbackOrigin,
  isRuntimeReviewRecord,
  reviewBriefTarget,
  reconcileReviewLiveness,
  reviewStartFailure,
  reviewEndEvidence,
  reviewFallbackKey,
  reviewThreadKind,
  type ReviewLivenessPorts,
} from "../../handoffs/review-liveness.js";
import { requestReply } from "../../utils/request-reply.js";
import type { RuntimeControlResult } from "../../runtime/types.js";
import { RUNTIME_NO_ACTIVE_TURN, RUNTIME_SESSION_NOT_ACTIVE } from "../../runtime/runtime-control-errors.js";
import { readReviewHealth, readReviewLivenessMinutes, recordReviewHealth } from "../../handoffs/review-runtime.js";
import { slackThreadRequestIdForKey } from "./thread-request-identity.js";
import {
  claimThreadReturnNudge,
  decideThreadParentReturn,
  getThreadReturnWatch,
  markThreadParentReturn,
  CI_WAKE_NUDGE_EVENT_PREFIX,
  readThreadTurnGhFollowWake,
  readThreadTurnEmittedOutput,
  readThreadTurnOrigin,
  readThreadTurnReplyPreview,
  releaseThreadReturnNudge,
  reopenThreadReturnWatch,
  resolveThreadReturnWatch,
  threadHasOpenDecision,
  threadHasOpenHandoff,
  threadReturnedSince,
  THREAD_RETURN_NUDGES_PER_TICK,
} from "./thread-parent-return.js";
import {
  buildThreadStallNudgePrompt,
  claimThreadStallNudge,
  decideThreadStall,
  getThreadStallWatch,
  releaseThreadStallNudge,
  reopenThreadStallWatch,
  resolveThreadStallWatch,
  threadHasLiveJob,
  threadHasLiveWaker,
  threadHasQueuedPrompt,
  THREAD_STALL_NUDGE_EVENT_PREFIX,
} from "./thread-stall.js";
import {
  forgetThreadWaitCard,
  readThreadWait,
  summarizeThreadWait,
  THREAD_WAIT_LABELS,
  THREAD_WAIT_RECHECK_EVENT_PREFIX,
  type ThreadWaitSummary,
  threadWaitKey,
  THREAD_WAIT_CONFLICT_EVENT_PREFIX,
} from "../../threads/wait.js";
import { reconcileThreadWaitRule } from "../../threads/wait-reconcile.js";
import { reconcileThreadWaitBlocked } from "../../threads/wait-blocked.js";
import { THREAD_WAIT_BLOCKED_EVENT_TYPE } from "../../threads/wait-blocked-event.js";
import { recordThreadWaitBlockedEmission } from "../../threads/wait-blocked-admission.js";
import { RETAINED_REQUEST_TTL_MS } from "../../runtime/retained-request-expiry.js";
import { threadCardStateKey } from "../../threads/card-state.js";
import {
  decideThreadAutoClose,
  THREAD_AUTOCLOSE_CARD_NOTE,
  isSilentWake,
  THREAD_AUTOCLOSE_LOOKBACK_TURNS,
  THREAD_AUTOCLOSE_PER_TICK,
} from "../../threads/autoclose.js";
import {
  claimThreadTurnNotice,
  hasRecentThreadNoticeForCause,
  finishThreadTurnNotice,
  getThreadTurnHealth,
  settleThreadTurnNotice,
  listThreadTurnHealthCandidates,
  saveThreadTurnHealth,
  type ThreadTurnHealth,
} from "./thread-turn-health-store.js";
import { decideThreadReuse, describeThreadReuseRefusal } from "../../sessions/thread-reuse.js";

const log = logger.child("channels:slack:thread-lifecycle");
const SLACK_THREAD_CREATED_TOPIC = "ravi.inbound.thread.created";
const SLACK_THREAD_CLOSED_TOPIC = "ravi.session.thread.closed";

type PromptPublisher = (
  sessionName: string,
  payload: Record<string, unknown>,
  options?: PublishSessionPromptOptions,
) => Promise<void>;
type EventPublisher = (topic: string, payload: Record<string, unknown>) => Promise<unknown>;

/**
 * Typed refusals of the thread commands (`sessions report`, `close-thread`,
 * `thread-send`). The remote relay renders local copy per code
 * (src/cli/remote-gateway.ts), so callers never see "Remote command failed."
 */
export const SLACK_THREAD_ERROR_CODES = [
  "THREAD_NOT_THREAD_CHILD",
  "THREAD_IDENTITY_MISMATCH",
  "THREAD_NOT_CHANNEL_ROOT",
  "THREAD_NOT_FOUND",
  "THREAD_NOT_STARTED",
  "THREAD_SESSION_MISSING",
  "THREAD_PARENT_MISSING",
  "THREAD_PARENT_RETURN_PENDING",
  "THREAD_DECISIONS_PENDING",
  "THREAD_TRIGGERS_PENDING",
  "THREAD_MODEL_INVALID",
  "THREAD_IDEMPOTENCY_KEY_REUSED",
  "THREAD_CLOSED",
  "THREAD_STALE",
  "THREAD_AGENT_NOT_FOUND",
  "THREAD_AGENT_NOT_ALLOWED",
  "THREAD_AGENT_EXCEEDS_CALLER",
  "THREAD_AGENT_OPTIONS_CONFLICT",
  "THREAD_NO_SLACK_SURFACE",
  "THREAD_HOME_NOT_OPERATOR",
] as const;
export type SlackThreadErrorCode = (typeof SLACK_THREAD_ERROR_CODES)[number];

/** Quote a value for a copy-paste command line, leaving plain names as they are. */
function shellArg(value: string): string {
  return /^[A-Za-z0-9_.:@%+=/-]+$/.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`;
}

export function slackThreadError(code: SlackThreadErrorCode, message: string, suggestedAction?: string) {
  return new CliExpectedError(message, code, 1, suggestedAction);
}

export interface SlackThreadLifecycleDependencies {
  now?: () => number;
  publishPrompt: PromptPublisher;
  publishEvent: EventPublisher;
  /** Publishes the root card update; without it the card is left as is. */
  publishOutbound?: (job: ChannelOutboundJob) => Promise<unknown>;
  /** Test seam: the inbox policy (runtime/session-inbox). */
  inboxPolicy?: ThreadNoticePolicyDeps;
  /**
   * Reads the followed PR's state from GitHub when a CI wait's deadline passes (hooks/gh-pr-ci-state.ts).
   * Absent: the CI wait is rechecked by the thread as before.
   */
  probeCiWait?: (ref: string) => Promise<PrCiState | null>;
  /** The runtime's saved start requests, for the blocked-wait reminder (tests inject it; default: the real read). */
  readRetainedStarts?: () => ReturnType<typeof readRetainedStartsForQueue>;
  readReviewQueueLive?: () => Promise<SessionQueueLiveResult>;
}

const DEFAULT_DEPENDENCIES: SlackThreadLifecycleDependencies = {
  publishPrompt: publishSessionPrompt,
  publishEvent: nats.emit,
  publishOutbound: publishChannelOutboundJobDurably,
  probeCiWait: (ref) => readPrCiState(ref, reviewGithubRead()),
  readReviewQueueLive: requestSessionQueueLiveSnapshot,
};

export interface FinalizeSlackThreadCreationResult {
  status: "opened" | "ignored";
  requestId: string;
  childSessionKey?: string;
  childSessionName?: string;
  providerThreadId?: string;
}

export interface CloseSlackThreadResult extends CloseSlackThreadLifecycleResult {
  parentReturnDelivered: boolean;
}

export async function handleSlackThreadCreationDelivery(
  data: Record<string, unknown>,
  dependencies: SlackThreadLifecycleDependencies = DEFAULT_DEPENDENCIES,
): Promise<FinalizeSlackThreadCreationResult> {
  if (data.status !== "delivered" || data.actionId !== "thread.create") {
    return {
      status: "ignored",
      requestId: stringField(data, "requestId") ?? stringField(data, "jobId") ?? "",
    };
  }
  const requestId = stringField(data, "requestId") ?? stringField(data, "jobId");
  if (!requestId) {
    throw new Error("Slack thread create delivery is missing requestId");
  }
  return finalizeSlackThreadCreation(requestId, dependencies);
}

function threadWorkPaused(record: SlackThreadLifecycleRecord): boolean {
  return (
    isWorkPaused(record.childSessionKey) ||
    isPendingWorkPaused(record.parentSessionKey, record.createdAt) ||
    (!!record.initiatorSessionKey && isPendingWorkPaused(record.initiatorSessionKey, record.createdAt))
  );
}

export async function finalizeSlackThreadCreation(
  requestId: string,
  dependencies: SlackThreadLifecycleDependencies = DEFAULT_DEPENDENCIES,
): Promise<FinalizeSlackThreadCreationResult> {
  const pending = getSlackThreadLifecycle(requestId);
  if (pending && threadWorkPaused(pending)) return { status: "ignored", requestId };
  const claimId = randomUUID();
  const record = claimSlackThreadCreation({ requestId, claimId });
  if (!record) return { status: "ignored", requestId };

  try {
    const materialized = materializeSlackThreadChild(record);
    const binding = {
      requestId: record.requestId,
      claimId,
      childSessionKey: materialized.childSessionKey,
      childSessionName: materialized.childSessionName,
      threadCanonicalChatId: materialized.threadCanonicalChatId,
    };
    if (!bindSlackThreadCreation(binding)) {
      releaseSlackThreadCreationClaim({ requestId, claimId, failureReason: "Creation deferred before bootstrap" });
      return { status: "ignored", requestId };
    }
    // An automation run's thread starts with the run's own launch (its job's or trigger's
    // authority envelope), never the agent's bootstrap turn. Handed back until its publish is
    // confirmed (a retried creation still starts the run; the stable message id keeps it to one).
    // A run closed or gone before its root landed starts nothing; its thread is closed below.
    const automationRun = isChildRunSurfaceRef(record.requestId);
    const bound = automationRun
      ? bindChildRunSession(
          "slack-thread",
          record.requestId,
          materialized.childSessionKey,
          materialized.childSessionName,
        )
      : null;
    if (bound?.launch && !bound.closed) {
      await dependencies.publishPrompt(
        materialized.childSessionName,
        {
          ...bound.launch,
          source: buildSlackThreadChildSource(record, materialized.threadCanonicalChatId, materialized.agentId),
          context: buildSlackThreadMessageContext(record, materialized.threadCanonicalChatId, materialized.agentId),
        },
        { messageId: `slack-thread-start:${record.requestId}` },
      );
      markChildRunLaunched(bound.run.id);
    }
    if (!automationRun)
      await publishChannelSessionPrompt(
        {
          sessionName: materialized.childSessionName,
          action: "session.bootstrap",
          principal: resolveChannelLifecyclePrincipal(
            "session.bootstrap",
            record.initiatorSessionKey ?? record.parentSessionKey,
            materialized.agentId,
          ),
          callerContextId: record.initiatorContextId,
          payload: buildSlackThreadInitialPrompt(record, materialized),
          options: {
            messageId: `slack-thread-start:${record.requestId}`,
          },
        },
        dependencies.publishPrompt,
      );
    const completed = completeSlackThreadCreation(binding);
    await dependencies
      .publishEvent(SLACK_THREAD_CREATED_TOPIC, buildSlackThreadCreatedEvent(completed, materialized.agentId))
      .catch((error) => {
        log.warn("Failed to publish programmatic Slack thread created event", {
          requestId,
          error: errorMessage(error),
        });
      });
    if (automationRun && (!bound || bound.closed)) {
      // The run was given up while its root was on the way: the late thread closes without a word.
      await closeSlackThreadRecord(completed, undefined, dependencies).catch((error) => {
        log.warn("Failed to close the late thread of a closed run", { requestId, error: errorMessage(error) });
      });
    }
    return {
      status: "opened",
      requestId,
      childSessionKey: materialized.childSessionKey,
      childSessionName: materialized.childSessionName,
      providerThreadId: record.providerThreadId,
    };
  } catch (error) {
    releaseSlackThreadCreationClaim({
      requestId,
      claimId,
      failureReason: errorMessage(error),
    });
    throw error;
  }
}

export async function reconcileSlackThreadLifecycle(
  dependencies: SlackThreadLifecycleDependencies = DEFAULT_DEPENDENCIES,
): Promise<{ creations: number; parentReturns: number; failures: number }> {
  let creations = 0;
  let parentReturns = 0;
  let failures = 0;

  failures += reconcileQueuedRoots(dependencies.now?.() ?? Date.now());
  for (const record of listPendingSlackThreadCreations()) {
    try {
      const result = await finalizeSlackThreadCreation(record.requestId, dependencies);
      if (result.status === "opened") creations++;
    } catch (error) {
      failures++;
      log.warn("Failed to reconcile Slack thread creation", {
        requestId: record.requestId,
        error: errorMessage(error),
      });
    }
  }

  for (const record of listPendingSlackThreadParentReturns()) {
    if (threadWorkPaused(record)) continue;
    try {
      const delivered = await deliverSlackThreadParentReturn(record.requestId, dependencies);
      if (delivered) parentReturns++;
    } catch (error) {
      failures++;
      log.warn("Failed to reconcile Slack thread parent return", {
        requestId: record.requestId,
        error: errorMessage(error),
      });
    }
  }

  const { reconcileDecisionDeliveries } = await import("../../decisions/delivery.js");
  await reconcileDecisionDeliveries({
    publishPrompt: dependencies.publishPrompt,
    publishOutbound: dependencies.publishOutbound ?? publishChannelOutboundJobDurably,
  });
  // A review that never answers, or dies without a verdict, is reopened on the fallback runtime (review-liveness.ts).
  try {
    const liveness = await reconcileReviewLiveness(await buildReviewLivenessPorts(dependencies));
    failures += liveness.failures;
    if (liveness.fallbacks > 0 || liveness.notified > 0) log.info("Reconciled review liveness", liveness);
  } catch (error) {
    failures++;
    log.warn("Failed to reconcile review liveness", { error: errorMessage(error) });
  }
  failures += await reconcileThreadCompletionDeliveries(dependencies);
  // One owner: the gateway's existing startup/30s reconciliation. Lists never call observeThreadTurn.
  failures += await reconcileThreadTurnHealth(dependencies);
  return { creations, parentReturns, failures };
}

/** Health is rewritten when it changes or once an hour, not on every 30 s tick of a thread that already concluded. */
const REVIEW_HEALTH_REWRITE_MS = 60 * 60_000;

export async function buildReviewLivenessPorts(
  dependencies: SlackThreadLifecycleDependencies,
): Promise<ReviewLivenessPorts<SlackThreadLifecycleRecord>> {
  const now = () => dependencies.now?.() ?? Date.now();
  const checkedAt = now();
  const minutes = readReviewLivenessMinutes();
  // A title alone does not make a manually opened thread a runtime review.
  const listLive = () =>
    listLiveReviewThreadLifecycles()
      .filter((record) => !threadWorkPaused(record))
      .filter(
        (record) =>
          reviewThreadKind(record.initialPrompt) === "smoke" ||
          isRuntimeReviewRecord(record, slackThreadRequestIdForKey),
      );
  const records = listLive();
  // At most one host request per pass, only when a first turn could be overdue. Refresh the rows after I/O:
  // a turn, verdict or close may have arrived while the host answered.
  const needsQueue = records.some(
    (r) => r.childSessionKey && checkedAt - r.createdAt >= minutes * 60_000 && !getLatestSessionTurn(r.childSessionKey),
  );
  const queue = needsQueue
    ? indexSessionQueueSources({
        ...((await dependencies.readReviewQueueLive?.()) ?? { live: null, liveError: "no host" }),
        // A claimed start can outlive its recovery window after a crash. Keep its replay fence, but
        // stop treating it as a capacity wait once it can no longer run.
        retained: readRetainedStartsForQueue(checkedAt).items.filter(
          (item) => item.eligibility !== "claimed" || checkedAt - item.refusedAt <= RETAINED_START_TTL_MS,
        ),
        threadWaits: [],
      })
    : null;
  return {
    now: () => checkedAt,
    minutes,
    paused: (record) => threadWorkPaused(record),
    listLive: queue ? listLive : () => records,
    readEvidence: (record) => {
      const child = record.childSessionKey;
      if (!child) return { lastActivityAt: null, turn: null, waitingForSlot: false, hasVerdict: false };
      const row = getDb()
        .prepare(
          `SELECT MAX(timestamp) AS last FROM session_events WHERE session_key = ?
             AND event_type IN ('adapter.request','tool.start','tool.end','assistant.message','runtime.status')`,
        )
        .get(child) as { last: number | null };
      const turn = getLatestSessionTurn(child);
      return {
        lastActivityAt: row.last,
        startFailure:
          reviewEndEvidence(record.requestId, getReviewEndEvent(child, record.requestId, record.createdAt)) ??
          (turn
            ? undefined
            : reviewStartFailure(listRecentSessionEventsByType(child, "runtime.start", { limit: 1 })[0])),
        turn,
        waitingForSlot:
          !turn && !!queue && deriveSessionQueueState(getSession(child)?.name ?? child, queue).reason === "no_slot",
        hasVerdict: listHandoffs({ childSessionKey: child, includeClosed: true }).length > 0,
      };
    },
    authorRuntime: (record) => {
      const author = record.initiatorSessionKey ? getSession(record.initiatorSessionKey) : null;
      if (!author) return null;
      const resolved = resolveEffectiveSessionRuntime({
        session: author,
        agent: getAgent(author.agentId) ?? loadRouterConfig().agents[author.agentId] ?? null,
      });
      // A runtime default is not the author's model: nothing says which model actually wrote the change.
      return {
        provider: resolved.provider.value,
        model: resolved.model.source === "runtime_default" ? null : resolved.model.value,
      };
    },
    fallbackExists: (record) =>
      getSlackThreadLifecycle(
        slackThreadRequestIdForKey(record.parentSessionKey, reviewFallbackKey(record.requestId)),
      ) !== null,
    openFallback: async ({ record, runtime, message, idempotencyKey }) => {
      if (!record.initiatorSessionKey) return null;
      const { SessionCommands } = await import("../../cli/commands/sessions.js");
      return new SessionCommands().openReviewFallbackThread({
        authorSessionKey: record.initiatorSessionKey,
        message,
        ...fallbackOrigin(record),
        provider: runtime.provider,
        model: runtime.model,
        effort: runtime.effort,
        idempotencyKey,
        ...(record.childAgentId
          ? { childAgent: record.childAgentId, childAgentCeiling: record.childAgentCeiling ?? [] }
          : {}),
      });
    },
    stop: async (record) => {
      const child = record.childSessionKey ? getSession(record.childSessionKey) : null;
      if (!child) return;
      // Only a turn still running needs an interrupt; asking the runtime about an idle session proves nothing.
      const turn = getLatestSessionTurn(child.sessionKey);
      if (!turn || turn.completedAt !== null) return;
      // The same request `stop` sends to the runtime (chat-commands/engine.ts).
      const { CHAT_COMMAND_RUNTIME_CONTROL_TOPIC } = await import("../../chat-commands/engine.js");
      const reply = await requestReply<{ result?: RuntimeControlResult }>(
        CHAT_COMMAND_RUNTIME_CONTROL_TOPIC,
        { sessionName: child.name, sessionKey: child.sessionKey, request: { operation: "turn.interrupt" } },
        10_000,
      );
      const result = reply.result;
      if (!result) throw new Error("the runtime control reply did not include a result");
      // Nothing running, or the session already gone, is the state we want.
      if (result.ok || result.code === RUNTIME_NO_ACTIVE_TURN || result.code === RUNTIME_SESSION_NOT_ACTIVE) return;
      throw new Error(`could not interrupt the replaced reviewer's turn: ${result.code ?? "RUNTIME_CONTROL_FAILED"}`);
    },
    retire: async (record, reason, outcome) => {
      if (record.childSessionKey) {
        await closeSlackThreadRecord(
          record,
          `${outcome ? "revisão encerrada" : "revisor substituído"}: ${reason}`,
          dependencies,
        );
        return;
      }
      failSlackThreadLifecycle({ requestId: record.requestId, reason: `review liveness: ${reason}`, now: now() });
    },
    notifyParent: async (record, text, outcome) => {
      const parent = getSession(record.parentSessionKey);
      if (!parent) return;
      const messageId = `review-liveness:${record.requestId}${outcome ? ":" + outcome : ""}`;
      await publishChannelSessionPrompt(
        {
          sessionName: parent.name ?? parent.sessionKey,
          action: "session.return",
          principal: resolveChannelLifecyclePrincipal("session.return", record.childSessionKey, parent.agentId),
          payload: {
            prompt: buildSlackThreadParentNotice(
              record,
              outcome === "waiting"
                ? "aguarda acesso para iniciar a revisão."
                : outcome
                  ? "encerrou sem parecer."
                  : "teve a revisão substituída pelo runtime.",
              outcome ? "Estado da revisão" : "Causa e troca",
              text,
            ),
            _agentId: parent.agentId,
            source: buildSlackThreadParentSource(record, record.providerThreadId),
            deliveryBarrier: "after_response",
            deliveryBarrierSource: "default",
            _suppressFailureNotice: true,
            _slackThreadLifecycle: {
              eventId: messageId,
              eventType: "thread.review_liveness",
              requestId: record.requestId,
              parentSessionKey: record.parentSessionKey,
              ...(record.childSessionKey ? { childSessionKey: record.childSessionKey } : {}),
              ...(record.childSessionName ? { childSessionName: record.childSessionName } : {}),
            },
          },
          options: { messageId },
        },
        dependencies.publishPrompt,
      );
    },
    recordHealth: (provider, ok, source, at) => {
      const current = readReviewHealth(provider);
      if (current && current.ok === ok && at - current.at < REVIEW_HEALTH_REWRITE_MS) return;
      recordReviewHealth(provider, ok, source, at);
    },
    warn: (message, data) => log.warn(message, data),
  };
}

export type ThreadAttentionAuthorityGap =
  | "request_missing"
  | "request_ambiguous"
  | "request_other_session"
  | "caller_missing"
  | "caller_mismatch"
  | "session_missing";

/**
 * The turn's own authority cannot be read, so nothing may be published under it (never the session's later context).
 * It is permanent for that turn: the turn is over and its evidence does not come back (the usual case is a turn older
 * than the session_events retention, whose `adapter.request` was pruned). The caller settles the notice for that
 * turn instead of retrying it every pass; a new turn gets its own notice.
 */
export class ThreadAttentionAuthorityUnavailableError extends Error {
  readonly code = "THREAD_ATTENTION_AUTHORITY_UNAVAILABLE";
  readonly retryable = false;
  constructor(
    readonly turnId: string,
    readonly gap: ThreadAttentionAuthorityGap,
    readonly nextStep: string,
  ) {
    super(`Slack thread attention authority unavailable for turn: ${turnId} (${gap})`);
    this.name = "ThreadAttentionAuthorityUnavailableError";
  }
}

const AUTHORITY_GAP_CAUSE: Record<ThreadAttentionAuthorityGap, string> = {
  request_missing:
    "the turn has no adapter.request event: it never reached the provider, or session_events retention pruned it",
  request_ambiguous: "the turn has more than one adapter.request event",
  request_other_session: "the turn's adapter.request belongs to another session",
  caller_missing: "the turn's caller context is not in the context registry",
  caller_mismatch: "the turn's caller context is not this thread's turn-runtime context for its agent",
  session_missing: "the thread's child session no longer exists",
};

function authorityUnavailable(
  childSessionKey: string,
  turnId: string,
  gap: ThreadAttentionAuthorityGap,
): ThreadAttentionAuthorityUnavailableError {
  const thread = getSession(childSessionKey)?.name ?? childSessionKey;
  return new ThreadAttentionAuthorityUnavailableError(
    turnId,
    gap,
    `${AUTHORITY_GAP_CAUSE[gap]}. The parent is not told about this turn; if the thread is abandoned, close it with: ravi sessions close-thread --session ${shellArg(thread)} --return "<result>"`,
  );
}

/**
 * Resolve authority from this physical attempt, never the session's later active context.
 * Exported for the gap contract tests; the reconciler is its only production reader.
 */
export function observedTurnCallerContextId(childSessionKey: string, turnId: string): string {
  const child = getSession(childSessionKey);
  if (!child) throw authorityUnavailable(childSessionKey, turnId, "session_missing");
  const requests = getDb()
    .prepare(`
      SELECT session_key, json_extract(payload_json, '$.context_id') AS context_id
      FROM session_events WHERE turn_id = ? AND event_type = 'adapter.request'
      ORDER BY seq ASC, id ASC LIMIT 2
    `)
    .all(turnId) as Array<{ session_key: string; context_id: unknown }>;
  if (requests.length === 0) throw authorityUnavailable(childSessionKey, turnId, "request_missing");
  if (requests.length > 1) throw authorityUnavailable(childSessionKey, turnId, "request_ambiguous");
  const request = requests[0]!;
  if (request.session_key !== childSessionKey)
    throw authorityUnavailable(childSessionKey, turnId, "request_other_session");
  const caller = typeof request.context_id === "string" ? dbGetContext(request.context_id) : null;
  if (!caller) throw authorityUnavailable(childSessionKey, turnId, "caller_missing");
  if (caller.kind !== "turn-runtime" || caller.sessionKey !== childSessionKey || caller.agentId !== child.agentId)
    throw authorityUnavailable(childSessionKey, turnId, "caller_mismatch");
  // A completed turn's revoked key still identifies its historical narrowing snapshot.
  // The existing relay resolver also applies later permission-profile revocations.
  return caller.contextId;
}

async function reconcileThreadTurnHealth(dependencies: SlackThreadLifecycleDependencies): Promise<number> {
  let failures = 0;
  const returnBudget = { nudges: THREAD_RETURN_NUDGES_PER_TICK };
  const closeBudget = { closes: THREAD_AUTOCLOSE_PER_TICK };
  for (const requestId of listThreadTurnHealthCandidates()) {
    let claimId: string | null = null;
    const now = dependencies.now?.() ?? Date.now();
    try {
      const record = getSlackThreadLifecycle(requestId);
      if (!record || threadWorkPaused(record)) continue;
      saveThreadTurnHealth(requestId, observeThreadTurn(record, now));
      // A thread that delivered and waits on nothing closes before the rules that chase open threads look at it.
      try {
        if (await reconcileThreadAutoClose(record, now, dependencies, closeBudget)) continue;
      } catch (error) {
        failures++;
        log.warn("Failed to reconcile Slack thread auto-close rule", { requestId, error: errorMessage(error) });
      }
      try {
        await reconcileThreadParentReturn(record, now, dependencies, returnBudget);
      } catch (error) {
        failures++;
        log.warn("Failed to reconcile Slack thread parent return rule", { requestId, error: errorMessage(error) });
      }
      try {
        await reconcileThreadStall(record, now, dependencies, returnBudget);
      } catch (error) {
        failures++;
        log.warn("Failed to reconcile Slack thread stall rule", { requestId, error: errorMessage(error) });
      }
      try {
        await reconcileThreadWait(record, now, dependencies, returnBudget);
      } catch (error) {
        failures++;
        log.warn("Failed to reconcile Slack thread wait rule", { requestId, error: errorMessage(error) });
      }
      try {
        await reconcileThreadBlockedWait(record, now, dependencies);
      } catch (error) {
        failures++;
        log.warn("Failed to reconcile Slack thread blocked-wait rule", { requestId, error: errorMessage(error) });
      }
      const health = getThreadTurnHealth(requestId)!;
      if (health.state !== "attention" || !health.turnId || !record.childSessionKey || !record.providerThreadId)
        continue;
      // An automation run's thread needs no notice: the core returns the run's outcome to its parent.
      if (isChildRunSurfaceRef(record.requestId)) continue;
      // Wait for the launcher to distinguish a restart from an actual hold.
      // No claim is consumed here. A stalled launcher gets the normal grace only.
      if (health.reason === "failed") {
        const failed = getLatestSessionTurn(record.childSessionKey);
        if (
          failed?.turnId === health.turnId &&
          failed.completedAt != null &&
          now - failed.completedAt < THREAD_UNRECOVERED_ABORT_GRACE_MS &&
          quotaRestartPending(record.childSessionKey, health.turnId, now)
        )
          continue;
      }
      claimId = claimThreadTurnNotice(requestId, health.turnId, now);
      if (!claimId) continue;
      // Fence a concurrent close/reopen/new turn before publishing the observation.
      if (
        getSlackThreadLifecycle(requestId)?.status !== "open" ||
        getLatestSessionTurn(record.childSessionKey)?.turnId !== health.turnId
      ) {
        finishThreadTurnNotice(requestId, claimId, false, now);
        continue;
      }
      const parent = getSession(record.parentSessionKey);
      if (!parent) throw new Error(`Slack thread parent session not found: ${record.parentSessionKey}`);
      const messageId = `slack-thread-attention:${requestId}:${health.turnId}`;
      const failed =
        health.reason === "failed"
          ? describeFailedTurn(requestId, health.turnId, record.childSessionKey, record.childSessionName)
          : null;
      // Same durable claim, parent authority and frozen payload as every
      // other attention notice. A retained request is not a dead turn.
      const quotaWait =
        health.reason === "failed" ? heldQuotaNotice(record.childSessionKey, health.turnId, now) : undefined;
      // A prior publication still awaiting consumer admission must retry its
      // frozen event. Suppress only another physical turn in this episode.
      const frozenContext = frozenThreadAttentionCallerContextId(requestId, health.turnId);
      if (quotaWait?.notified && !frozenContext) {
        finishThreadTurnNotice(requestId, claimId, true, dependencies.now?.() ?? Date.now());
        continue;
      }
      // One notice per thread and cause: a provider that keeps failing makes a new turn each time, and the parent
      // already knows. The turn is still marked noticed so it is not retried. The thread is told anyway: this
      // dedupe is for the parent only, and the person looking at the thread must see every turn that died.
      if (
        !quotaWait &&
        failed?.cause &&
        hasRecentThreadNoticeForCause(requestId, health.turnId, failed.cause, now - THREAD_NOTICE_CAUSE_DEDUPE_MS)
      ) {
        await publishThreadOutcome(record, health.turnId, health.reason!, failed, dependencies);
        finishThreadTurnNotice(requestId, claimId, true, dependencies.now?.() ?? Date.now());
        continue;
      }
      const description = {
        no_signal: "Sem sinal do turno há pelo menos 15 minutos. Isso não comprova morte do provider.",
        no_reply: "O turno terminou sem resposta final nem silêncio intencional.",
        owner_lost: "O turno ficou sem dono válido: lease da tentativa ou do runtime expirado/encerrado.",
        failed: quotaWait?.text ?? failed?.text ?? "O turno registrou falha ou timeout.",
      }[health.reason!];
      await publishChannelSessionPrompt(
        {
          sessionName: parent.name ?? parent.sessionKey,
          action: "session.return",
          principal: resolveChannelLifecyclePrincipal("session.return", record.childSessionKey),
          // A notice frozen by an earlier pass already carries the authority it was prepared under; republishing it
          // must not need the turn's evidence again (session_events retention may have pruned it since).
          callerContextId: frozenContext ?? observedTurnCallerContextId(record.childSessionKey, health.turnId),
          payload: {
            prompt: buildSlackThreadParentNotice(record, "precisa de atenção.", "Estado", description),
            _agentId: parent.agentId,
            source: buildSlackThreadParentSource(record, record.providerThreadId),
            deliveryBarrier: "after_response",
            deliveryBarrierSource: "default",
            _suppressFailureNotice: true,
            _slackThreadLifecycle: {
              eventId: messageId,
              eventType: "thread.attention",
              requestId,
              parentSessionKey: record.parentSessionKey,
              childSessionKey: record.childSessionKey,
              childSessionName: record.childSessionName,
              turnId: health.turnId,
              reason: health.reason,
              ...(quotaWait ? { quotaEpisodeId: quotaWait.episode } : {}),
              ...(failed?.cause ? { cause: failed.cause } : {}),
            },
          },
          options: { messageId },
        },
        async (sessionName, payload, options) => {
          const frozen = prepareThreadAttentionNotice(requestId, claimId!, sessionName, payload, now);
          await dependencies.publishPrompt(sessionName, frozen, options);
          // A reason change never replaces this turn's frozen occurrence. A
          // previous no_signal notice cannot consume the episode's receipt.
          const meta = frozen._slackThreadLifecycle as { quotaEpisodeId?: string } | undefined;
          if (quotaWait && meta?.quotaEpisodeId === quotaWait.episode) acknowledgeQuotaParent(quotaWait.episode);
        },
      );
      // The people looking at the thread see the outcome too: the parent notice above only reaches the parent.
      // Before the claim is finished, so a failed hand-off fails the claim and the next pass retries both: the
      // parent notice is frozen under its message id and the thread job is keyed by the turn, so a retry sends
      // neither twice.
      if (!quotaWait) await publishThreadOutcome(record, health.turnId, health.reason!, failed, dependencies);
      finishThreadTurnNotice(requestId, claimId, true, dependencies.now?.() ?? Date.now());
    } catch (error) {
      failures++;
      if (error instanceof ThreadAttentionAuthorityUnavailableError && claimId) {
        // Permanent for this turn: settle its notice so the next pass does not retry it (and log it) forever.
        settleThreadTurnNotice(requestId, claimId, dependencies.now?.() ?? Date.now());
        log.warn("Slack thread attention notice settled without publishing: the turn's authority is unavailable", {
          requestId,
          turnId: error.turnId,
          code: error.code,
          gap: error.gap,
          retryable: error.retryable,
          nextStep: error.nextStep,
        });
        continue;
      }
      if (claimId) finishThreadTurnNotice(requestId, claimId, false, dependencies.now?.() ?? Date.now());
      log.warn("Failed to reconcile Slack thread turn health", { requestId, error: errorMessage(error) });
    }
  }
  return failures;
}

/**
 * The outcome message in the thread itself (src/threads/outcome.ts builds the text; this adapter only delivers).
 * `no_signal` is left out: 15 minutes without a sign does not prove the turn died, and a long tool would read as a
 * false failure. One message per turn (never deduped by cause: that dedupe is for the parent), delivered through the
 * durable outbound job keyed by the turn, so a repeated pass sends nothing new. Throws when the message could not be
 * handed off, so the caller fails the claim and the next pass retries.
 */
async function publishThreadOutcome(
  record: SlackThreadLifecycleRecord,
  turnId: string,
  reason: string,
  failed: { cause: string | null; restartAttempts?: number | null; mayHaveRun: boolean } | null,
  dependencies: SlackThreadLifecycleDependencies,
): Promise<void> {
  const publish = dependencies.publishOutbound;
  if (!publish || !record.providerThreadId) return;
  if (reason !== "failed" && reason !== "owner_lost" && reason !== "no_reply") return;
  const outcome: ThreadTurnOutcome =
    reason === "failed"
      ? {
          reason,
          cause: failed?.cause ?? null,
          ...(failed && "restartAttempts" in failed ? { restartAttempts: failed.restartAttempts } : {}),
          mayHaveRun: failed?.mayHaveRun ?? turnStartedTools(turnId),
        }
      : { reason, cause: null, mayHaveRun: turnStartedTools(turnId) };
  const key = `slack-thread-outcome:${record.requestId}:${turnId}`;
  {
    const job = buildChannelTextOutboundJob({
      requestId: key,
      emitId: key,
      idempotencyKey: key,
      sessionName: record.childSessionName ?? record.childSessionKey ?? record.parentSessionName,
      text: describeThreadOutcomeForPeople(outcome),
      target: {
        channel: "slack",
        accountId: record.accountId,
        instanceId: record.instanceId,
        chatId: record.platformChatId,
        ...(record.threadCanonicalChatId ? { canonicalChatId: record.threadCanonicalChatId } : {}),
        threadId: record.providerThreadId,
        actorType: "system",
        suppressPresence: true,
      },
    });
    const result = await publish(job);
    if (result && typeof result === "object" && "ok" in result && (result as { ok: unknown }).ok === false)
      throw new Error(`Slack thread outcome message not handed off (turn ${turnId}): OUTBOUND_PENDING`);
  }
}

/**
 * A failed turn. When the provider ended it without one assistant message and the runtime then stopped
 * restarting it (health reads that as a failure, see getThreadRecoveryExhausted), say what the runtime
 * recorded: the cause and how many restarts it tried, so the parent can choose between retrying and looking at
 * the provider. The turn is the one health judged (by id, never "the latest"), and the cause comes from the
 * recorded event, never from message text. `cause` is null for any other failure.
 */
function describeFailedTurn(
  requestId: string,
  turnId: string,
  childSessionKey: string,
  childSessionName: string | null | undefined,
): { text: string; cause: string | null; restartAttempts?: number | null; mayHaveRun: boolean } {
  const turn = getSessionTurn(turnId);
  const exhausted =
    turn && turn.sessionKey === childSessionKey ? getThreadRecoveryExhausted(childSessionKey, turn.startedAt) : null;
  if (turn && exhausted && (turn.status === "interrupted" || turn.status === "aborted")) {
    const tried =
      exhausted.restartAttempts === null
        ? "A recuperação automática já desistiu"
        : `A recuperação automática reiniciou o runtime ${exhausted.restartAttempts} vez(es) e desistiu`;
    const mayHaveRun = turnStartedTools(turnId);
    return {
      cause: safeAbortReasonForNotice(exhausted.reason),
      restartAttempts: exhausted.restartAttempts,
      mayHaveRun,
      text:
        `O turno foi interrompido pelo provider sem produzir nenhuma resposta (causa registrada: ${safeAbortReasonForNotice(exhausted.reason)}` +
        `${turn.abortReason ? `; aborto: ${safeAbortReasonForNotice(turn.abortReason)}` : ""}). ${tried}; mande uma nova mensagem para tentar de novo (retryable: sim). ` +
        `${mayHaveRun ? "O turno chegou a iniciar ferramentas (mayHaveRun: sim). " : "Nenhuma ferramenta foi iniciada (mayHaveRun: não). "}` +
        `requestId: ${requestId}. Evidência: ravi sessions trace ${childSessionName ?? childSessionKey} --explain.`,
    };
  }
  // The runtime never restarts this reason, so no `dispatch.restart_suppressed` will ever exist: say what it recorded.
  if (turn && turn.sessionKey === childSessionKey && (turn.status === "interrupted" || turn.status === "aborted")) {
    if (turn.abortReason && classifyAbortRecovery(turn.abortReason) === "unrecovered") {
      const mayHaveRun = turnStartedTools(turnId);
      const reason = safeAbortReasonForNotice(turn.abortReason);
      return {
        cause: reason,
        mayHaveRun,
        text:
          `O turno terminou sem nenhuma resposta e o runtime não tenta reiniciar este motivo (aborto: ${reason}). ` +
          `Pode repetir mandando uma nova mensagem (retryable: sim). ` +
          `${mayHaveRun ? "O turno chegou a iniciar ferramentas, então parte do trabalho pode ter rodado (mayHaveRun: sim); confira o estado antes de repetir. " : "Nenhuma ferramenta foi iniciada (mayHaveRun: não). "}` +
          `requestId: ${requestId}. Evidência: ravi sessions trace ${childSessionName ?? childSessionKey} --explain.`,
      };
    }
  }
  return { text: "O turno registrou falha ou timeout.", cause: null, mayHaveRun: turnStartedTools(turnId) };
}

/**
 * An abort reason travels into a notice a model reads, and the text of a runtime abort request can come from any
 * internal publisher: only a short identifier is passed on, anything else becomes `unknown`.
 */
function safeAbortReasonForNotice(reason: string): string {
  return /^[a-z][a-z0-9_.+:-]{0,63}$/.test(reason) ? reason : "unknown";
}

/**
 * Whether the turn recorded any tool start: with no reply and a started tool, part of the work may have run. This is
 * the one signal read: an effect that left no `tool.start` (a literal CLI call outside a tool) is not counted, so
 * `mayHaveRun: não` means "no tool was started", not "nothing ran".
 */
function turnStartedTools(turnId: string): boolean {
  const row = getDb()
    .prepare("SELECT 1 AS found FROM session_events WHERE turn_id = ? AND event_type = 'tool.start' LIMIT 1")
    .get(turnId) as { found: number } | null;
  return row !== null && row !== undefined;
}

/**
 * Stalled thread rule (thread-stall.ts): an open thread with no turn running or queued, no declared
 * wait and nothing alive to wake it. Shares the per-tick follow-up budget with the return rule.
 */
/**
 * Closes a thread that delivered its result and waits on nothing (src/threads/autoclose.ts). Returns true when it
 * closed. The close itself re-checks decisions and every active trigger, PR follows included, in its write: a
 * trigger armed or a decision opened after this read refuses the close, and the thread stays open.
 */
async function reconcileThreadAutoClose(
  record: SlackThreadLifecycleRecord,
  now: number,
  dependencies: SlackThreadLifecycleDependencies,
  budget: { closes: number },
): Promise<boolean> {
  if (record.status !== "open" || !record.childSessionKey || budget.closes <= 0) return false;
  const childSessionKey = record.childSessionKey;
  const latest = getLatestSessionTurn(childSessionKey);
  const latestOrigin = latest ? readThreadTurnOrigin(latest.turnId) : null;
  // Only a runtime wake (silent, `background`) can hide a delivery behind it: the rest of the history is read
  // only then, one earlier turn at a time, and only while the walk goes on.
  const turn = latest
    ? {
        ...latest,
        emittedOutput:
          latest.outputState === "silent" && latestOrigin === "background"
            ? readThreadTurnEmittedOutput(latest.turnId)
            : undefined,
      }
    : null;
  const latestIsWake = turn !== null && isSilentWake(turn, latestOrigin);
  const health = getThreadTurnHealth(record.requestId);
  const action = decideThreadAutoClose({
    now,
    threadOpen: true,
    automationRun: isChildRunSurfaceRef(record.requestId),
    turn,
    turnOrigin: latestOrigin,
    earlierTurns: latestIsWake
      ? function* () {
          for (const earlier of listLatestSessionTurns(childSessionKey, 1 + THREAD_AUTOCLOSE_LOOKBACK_TURNS).slice(1)) {
            const origin = readThreadTurnOrigin(earlier.turnId);
            yield {
              turn: { ...earlier, emittedOutput: readThreadTurnEmittedOutput(earlier.turnId) },
              origin,
            };
          }
        }
      : undefined,
    lastReturnAt: getThreadReturnWatch(record.requestId)?.lastReturnAt ?? null,
    decisionSince: (since) =>
      listDecisions({ type: "thread", id: record.requestId }).some((decision) => decision.createdAt >= since),
    wait: readThreadWait({
      requestId: record.requestId,
      childSessionKey,
      childSessionName: record.childSessionName,
      now,
    }),
    otherActiveTrigger: threadHasOtherActiveTrigger(childSessionKey, record.childSessionName),
    // Any detached job of the session still alive keeps it open, not only the one that woke the thread.
    liveJob: () => threadHasLiveJob(childSessionKey, record.childSessionName),
    queuedPrompt: threadHasQueuedPrompt(childSessionKey, turn?.startedAt ?? null, now),
    attention: health?.state === "attention" && health.turnId === turn?.turnId,
  });
  if (action.kind !== "close") return false;
  budget.closes--;
  try {
    await closeSlackThreadRecord(record, undefined, dependencies, {
      keepFollows: true,
      cardNote: THREAD_AUTOCLOSE_CARD_NOTE,
    });
  } catch (error) {
    // A trigger armed or a decision opened since the read: the thread is not done, and it stays open.
    if (isThreadCloseRefusal(error)) {
      log.info("Slack thread auto-close refused by the close guard; the thread stays open", {
        requestId: record.requestId,
        code: closeRefusalCode(error),
      });
      return false;
    }
    throw error;
  }
  log.info("Slack thread closed by itself after delivering its result", {
    requestId: record.requestId,
    turnId: action.turnId,
  });
  return true;
}

/** An active trigger that replies to the thread and is not a PR follow (a follow is a CI wait, read by `readThreadWait`). */
function threadHasOtherActiveTrigger(childSessionKey: string, childSessionName: string | undefined): boolean {
  return dbListTriggersByReplySession([childSessionKey, childSessionName]).some(
    (trigger) =>
      !!trigger.replySession &&
      (trigger.replySession === childSessionKey || (!!childSessionName && trigger.replySession === childSessionName)) &&
      resolveTriggerActivation(trigger).state === "active" &&
      !isGhFollowTriggerName(trigger.name),
  );
}

const THREAD_CLOSE_REFUSAL_CODES = new Set(["THREAD_TRIGGERS_PENDING", "THREAD_DECISIONS_PENDING"]);

function closeRefusalCode(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : undefined;
}

function isThreadCloseRefusal(error: unknown): boolean {
  const code = closeRefusalCode(error);
  return code !== undefined && THREAD_CLOSE_REFUSAL_CODES.has(code);
}

async function reconcileThreadStall(
  record: SlackThreadLifecycleRecord,
  now: number,
  dependencies: SlackThreadLifecycleDependencies,
  budget: { nudges: number },
): Promise<void> {
  if (!record.childSessionKey || !record.providerThreadId) return;
  // An automation run's thread ends by design and its outcome is the core's to return.
  if (isChildRunSurfaceRef(record.requestId)) return;
  const childSessionKey = record.childSessionKey;
  const providerThreadId = record.providerThreadId;
  const turn = getLatestSessionTurn(childSessionKey);
  const watch = getThreadStallWatch(record.requestId);
  if (!turn && watch?.stage !== "nudged") return;
  const returnWatch = getThreadReturnWatch(record.requestId);
  const action = decideThreadStall({
    now,
    threadOpen: record.status === "open",
    turn,
    turnOrigin: turn ? readThreadTurnOrigin(turn.turnId) : null,
    watch,
    queuedPrompt: threadHasQueuedPrompt(childSessionKey, turn?.startedAt ?? null, now),
    returnRuleActive:
      returnWatch?.stage === "nudged" ||
      (returnWatch?.stage === "informed" &&
        turn !== null &&
        (returnWatch.turnId === turn.turnId || returnWatch.followupTurnId === turn.turnId)),
    openHandoff: threadHasOpenHandoff(childSessionKey),
    openDecision: threadHasOpenDecision(record.requestId),
    liveWaker: threadHasLiveWaker(childSessionKey, record.childSessionName, now),
  });

  if (action.kind === "none") return;
  if (action.kind === "settle") {
    resolveThreadStallWatch({
      requestId: record.requestId,
      turnId: action.turnId,
      stage: "settled",
      followupTurnId: action.followupTurnId,
      now,
    });
    return;
  }

  if (action.kind === "nudge") {
    if (budget.nudges <= 0 || !record.threadCanonicalChatId) return;
    const child = getSession(childSessionKey);
    const parent = getSession(record.parentSessionKey);
    if (!child || !parent) return;
    if (!claimThreadStallNudge(record.requestId, action.turnId, now)) return;
    budget.nudges--;
    const eventId = `${THREAD_STALL_NUDGE_EVENT_PREFIX}${record.requestId}:${action.turnId}`;
    try {
      await dependencies.publishPrompt(
        child.name ?? child.sessionKey,
        {
          prompt: buildThreadStallNudgePrompt(parent.name ?? parent.sessionKey, action.idleMs),
          source: buildSlackThreadChildSource(record, record.threadCanonicalChatId, child.agentId),
          context: buildSlackThreadMessageContext(record, record.threadCanonicalChatId, child.agentId),
          // Never interrupt: the thread is idle by definition; if a turn started meanwhile, wait for it.
          deliveryBarrier: "after_response",
          deliveryBarrierSource: "default",
          _suppressFailureNotice: true,
          _slackThreadLifecycle: {
            eventId,
            eventType: "thread.stall_nudge",
            requestId: record.requestId,
            parentSessionKey: record.parentSessionKey,
            childSessionKey,
            childSessionName: child.name ?? child.sessionKey,
            providerThreadId,
            turnId: action.turnId,
          },
          // Same authority as the parent's own `thread-send`, which started the stalled work.
          _turnOrigin: buildSessionRelayTurnOrigin("execute", {
            agentId: parent.agentId,
            sessionKey: parent.sessionKey,
            sessionName: parent.name,
          }),
        },
        { messageId: eventId },
      );
    } catch (error) {
      releaseThreadStallNudge(record.requestId, action.turnId);
      throw error;
    }
    return;
  }

  // inform: claim the final stage first so two reconcilers cannot both tell the parent.
  if (
    !resolveThreadStallWatch({
      requestId: record.requestId,
      turnId: action.turnId,
      stage: "informed",
      followupTurnId: action.followupTurnId,
      now,
    })
  ) {
    return;
  }
  try {
    const parent = getSession(record.parentSessionKey);
    if (!parent) throw new Error(`Slack thread parent session not found: ${record.parentSessionKey}`);
    const minutes = Math.max(1, Math.round((now - action.idleSince) / 60_000));
    const lastMessage =
      (action.followupTurnId ? readThreadTurnReplyPreview(action.followupTurnId) : null) ??
      readThreadTurnReplyPreview(action.turnId) ??
      "(nenhum texto de resposta registrado)";
    const headline =
      action.reason === "nudge_unanswered"
        ? `está parada: aberta, sem turno e sem espera declarada, e não respondeu à cobrança (${minutes} min).`
        : `está parada: aberta, foi cobrada uma vez e parou de novo sem espera declarada (${minutes} min).`;
    const eventId = `slack-thread-stalled:${record.requestId}:${action.turnId}`;
    await publishChannelSessionPrompt(
      {
        sessionName: parent.name ?? parent.sessionKey,
        action: "session.return",
        principal: resolveChannelLifecyclePrincipal("session.return", childSessionKey),
        callerContextId: observedTurnCallerContextId(childSessionKey, action.followupTurnId ?? action.turnId),
        payload: {
          prompt: buildSlackThreadParentNotice(record, headline, "Última mensagem da thread", lastMessage),
          source: buildSlackThreadParentSource(record, providerThreadId),
          deliveryBarrier: "after_response",
          deliveryBarrierSource: "default",
          _suppressFailureNotice: true,
          _slackThreadLifecycle: {
            eventId,
            eventType: "thread.stalled",
            requestId: record.requestId,
            parentSessionKey: record.parentSessionKey,
            childSessionKey,
            childSessionName: record.childSessionName,
            providerThreadId,
            turnId: action.turnId,
            followupTurnId: action.followupTurnId,
            reason: action.reason,
          },
        },
        options: { messageId: eventId },
      },
      dependencies.publishPrompt,
    );
  } catch (error) {
    reopenThreadStallWatch(record.requestId, action.turnId, now);
    throw error;
  }
}

/**
 * Waiting thread rule: the core rule (src/threads/wait-reconcile.ts) through this channel's ports. Slack is
 * only the adapter here: the card shows the wait, a wake is a prompt in the thread, a notice is a prompt to
 * the parent; the rule itself names no channel.
 */
async function reconcileThreadWait(
  record: SlackThreadLifecycleRecord,
  now: number,
  dependencies: SlackThreadLifecycleDependencies,
  budget: { nudges: number },
): Promise<void> {
  if (!record.childSessionKey || !record.providerThreadId) return;
  if (isChildRunSurfaceRef(record.requestId)) return;
  const childSessionKey = record.childSessionKey;
  const providerThreadId = record.providerThreadId;
  const turn = record.status === "open" ? getLatestSessionTurn(childSessionKey) : null;
  const parent = () => {
    const found = getSession(record.parentSessionKey);
    if (!found) throw new Error(`Slack thread parent session not found: ${record.parentSessionKey}`);
    return found;
  };
  const returnWatch = getThreadReturnWatch(record.requestId);
  await reconcileThreadWaitRule(
    {
      requestId: record.requestId,
      open: record.status === "open",
      childSessionKey,
      childSessionName: record.childSessionName,
      turn,
      turnOrigin: turn ? readThreadTurnOrigin(turn.turnId) : null,
      queuedPrompt: threadHasQueuedPrompt(childSessionKey, turn?.startedAt ?? null, now),
      returnFollowup: returnWatch ? { turnId: returnWatch.turnId, nudgedAt: returnWatch.nudgedAt } : null,
      parentSessionName: () => parent().name ?? parent().sessionKey,
    },
    {
      now,
      ...(dependencies.probeCiWait ? { probePr: dependencies.probeCiWait } : {}),
      canWakeThread: Boolean(record.threadCanonicalChatId),
      showWait: (wait) =>
        updateSlackThreadCard(
          record,
          wait
            ? { status: "waiting", waitingOn: THREAD_WAIT_LABELS[wait.kind], ...(wait.ref ? { note: wait.ref } : {}) }
            : { status: "open" },
          dependencies,
        ),
      wakeThread: async ({ kind, stamp, prompt, wait, attempt }) => {
        const child = getSession(childSessionKey);
        if (!child || !record.threadCanonicalChatId) return;
        const from = parent();
        const eventId =
          kind === "recheck"
            ? `${THREAD_WAIT_RECHECK_EVENT_PREFIX}${record.requestId}:${stamp}`
            : `${THREAD_WAIT_CONFLICT_EVENT_PREFIX}${record.requestId}:${stamp}`;
        await dependencies.publishPrompt(
          child.name ?? child.sessionKey,
          {
            prompt,
            source: buildSlackThreadChildSource(record, record.threadCanonicalChatId, child.agentId),
            context: buildSlackThreadMessageContext(record, record.threadCanonicalChatId, child.agentId),
            deliveryBarrier: "after_response",
            deliveryBarrierSource: "default",
            _suppressFailureNotice: true,
            _slackThreadLifecycle: {
              eventId,
              eventType: kind === "recheck" ? "thread.wait_recheck" : "thread.wait_conflict",
              requestId: record.requestId,
              parentSessionKey: record.parentSessionKey,
              childSessionKey,
              childSessionName: child.name ?? child.sessionKey,
              providerThreadId,
              waitKind: wait.kind,
              waitRef: wait.ref,
              ...(attempt !== undefined ? { attempt } : {}),
            },
            // The runtime acts in the parent's name, with the authority of the parent's own `thread-send`
            // that started the waiting work (spec sessions/handoffs).
            _turnOrigin: buildSessionRelayTurnOrigin("execute", {
              agentId: from.agentId,
              sessionKey: from.sessionKey,
              sessionName: from.name,
            }),
          },
          // One delivery per stamp: a repeat tick or a restart does not wake it twice.
          { messageId: eventId },
        );
      },
      informParent: async ({ kind, stamp, headline, wait, turn: noticeTurn, rechecks }) => {
        const to = parent();
        const lastMessage = readThreadTurnReplyPreview(noticeTurn.turnId) ?? "(nenhum texto de resposta registrado)";
        const eventId = `slack-thread-wait-${kind}:${record.requestId}:${threadWaitKey(wait)}:${stamp}`;
        await publishChannelSessionPrompt(
          {
            sessionName: to.name ?? to.sessionKey,
            action: "session.return",
            principal: resolveChannelLifecyclePrincipal("session.return", childSessionKey),
            callerContextId: observedTurnCallerContextId(childSessionKey, noticeTurn.turnId),
            payload: {
              prompt: buildSlackThreadParentNotice(record, headline, "Última mensagem da thread", lastMessage),
              source: buildSlackThreadParentSource(record, providerThreadId),
              deliveryBarrier: "after_response",
              deliveryBarrierSource: "default",
              _suppressFailureNotice: true,
              _slackThreadLifecycle: {
                eventId,
                eventType: `thread.wait_${kind}`,
                requestId: record.requestId,
                parentSessionKey: record.parentSessionKey,
                childSessionKey,
                childSessionName: record.childSessionName,
                providerThreadId,
                turnId: noticeTurn.turnId,
                waitKind: wait.kind,
                waitRef: wait.ref,
                rechecks,
              },
            },
            options: { messageId: eventId },
          },
          dependencies.publishPrompt,
        );
      },
    },
    budget,
  );
}

/**
 * The runtime's saved start requests for the blocked-wait reminder. The real read lists up to 5000 open requests and
 * classifies each, and every thread with a reminder due asks for it in the same tick: the default reader is read at
 * most once every 10 s. An injected reader (tests) is never cached.
 */
let retainedStartsCache: { at: number; value: ReturnType<typeof readRetainedStartsForQueue> } | null = null;
function readRetainedStartsOnce(dependencies: SlackThreadLifecycleDependencies) {
  if (dependencies.readRetainedStarts) return dependencies.readRetainedStarts();
  const at = Date.now();
  if (retainedStartsCache && at - retainedStartsCache.at < 10_000) return retainedStartsCache.value;
  const value = readRetainedStartsForQueue();
  retainedStartsCache = { at, value };
  return value;
}

/**
 * The wait the thread can no longer move because its latest turn failed: the parent is reminded, never the
 * thread woken (src/threads/wait-blocked.ts). Its own rule, run after the wait rule in its own try: a wait
 * notice that cannot be published (the settled-CI notice of a turn whose authority is gone fails on every tick)
 * must not hide the thread's failure. Uses no part of the follow-up budget.
 */
async function reconcileThreadBlockedWait(
  record: SlackThreadLifecycleRecord,
  now: number,
  dependencies: SlackThreadLifecycleDependencies,
): Promise<void> {
  if (!record.childSessionKey || !record.providerThreadId) return;
  if (isChildRunSurfaceRef(record.requestId)) return;
  // The wait rule before this one may have awaited a PR read: the thread may have closed or been paused meanwhile.
  // Read both again, here, before anything is reserved.
  const current = getSlackThreadLifecycle(record.requestId);
  if (!current || current.status !== "open" || threadWorkPaused(current)) return;
  const childSessionKey = record.childSessionKey;
  const providerThreadId = record.providerThreadId;
  const turn = getLatestSessionTurn(childSessionKey);
  const parent = () => {
    const found = getSession(record.parentSessionKey);
    if (!found) throw new Error(`Slack thread parent session not found: ${record.parentSessionKey}`);
    return found;
  };
  await reconcileThreadWaitBlocked(
    {
      requestId: record.requestId,
      open: true,
      childSessionKey,
      childSessionName: record.childSessionName,
      turn,
      health: getThreadTurnHealth(record.requestId),
      queuedPrompt: threadHasQueuedPrompt(childSessionKey, turn?.startedAt ?? null, now),
      // A request held for a model credential is resumed by the runtime when it returns: not abandoned.
      retained: turn !== null && !!heldQuotaNotice(childSessionKey, turn.turnId, now),
      retainedWork: () => {
        // The runtime's saved requests outlive the 15 min the queued-prompt check looks back (a capacity-refused
        // request stays resumable for hours). An incomplete read is "unknown", never "none".
        const saved = readRetainedStartsOnce(dependencies);
        if (saved.coverage.status !== "ok" || saved.truncated) return "unknown";
        return saved.items.some(
          (item) =>
            (item.sessionName === record.childSessionName || item.sessionKey === childSessionKey) &&
            // `closing` is only going to be closed. A `claimed` request is a resume pass that stopped (a daemon
            // restart between its claim and its close): nothing runs it again, so past the retained-request
            // lifetime it no longer counts as work that may still resume the thread (22/12 review, N1).
            (item.eligibility === "eligible" ||
              (item.eligibility === "claimed" && now - item.refusedAt < RETAINED_REQUEST_TTL_MS)),
        )
          ? "present"
          : "none";
      },
    },
    {
      now,
      clock: dependencies.now ?? Date.now,
      informParent: async ({ eventId, headline, wait, turnId, notices }) => {
        const to = parent();
        let callerContextId: string;
        try {
          callerContextId = observedTurnCallerContextId(childSessionKey, turnId);
        } catch (error) {
          if (!(error instanceof ThreadAttentionAuthorityUnavailableError)) throw error;
          // The failed turn's evidence is gone and does not come back: settle it, never retry it every tick.
          log.warn(
            "Slack thread blocked-wait reminder settled without publishing: the turn's authority is unavailable",
            {
              requestId: record.requestId,
              turnId: error.turnId,
              code: error.code,
              gap: error.gap,
              nextStep: error.nextStep,
            },
          );
          return "unavailable";
        }
        const lastMessage = readThreadTurnReplyPreview(turnId) ?? "(nenhum texto de resposta registrado)";
        // The emission is recorded BEFORE the first publication and again, as a no-op, on every resumed one: the
        // parent recognises this delivery id by it, however the thread's row moves on afterwards (a released
        // reservation, a wait that changed, a new episode).
        recordThreadWaitBlockedEmission(
          { eventId, requestId: record.requestId, parentSessionKey: record.parentSessionKey },
          (dependencies.now ?? Date.now)(),
        );
        await publishChannelSessionPrompt(
          {
            sessionName: to.name ?? to.sessionKey,
            action: "session.return",
            principal: resolveChannelLifecyclePrincipal("session.return", childSessionKey),
            callerContextId,
            payload: {
              prompt: buildSlackThreadParentNotice(record, headline, "Última mensagem da thread", lastMessage),
              source: buildSlackThreadParentSource(record, providerThreadId),
              deliveryBarrier: "after_response",
              deliveryBarrierSource: "default",
              _suppressFailureNotice: true,
              // The core reminder's own metadata: all the parent's consumer reads (the Slack lifecycle below is this
              // adapter's presentation and pause provenance, as for every thread notice).
              _threadWaitBlocked: {
                eventId,
                requestId: record.requestId,
                parentSessionKey: record.parentSessionKey,
              },
              _slackThreadLifecycle: {
                eventId,
                eventType: THREAD_WAIT_BLOCKED_EVENT_TYPE,
                requestId: record.requestId,
                parentSessionKey: record.parentSessionKey,
                childSessionKey,
                childSessionName: record.childSessionName,
                providerThreadId,
                turnId,
                waitKind: wait.kind,
                waitRef: wait.ref,
                notices,
              },
            },
            options: { messageId: eventId },
          },
          dependencies.publishPrompt,
        );
        return "sent";
      },
    },
  );
}

/**
 * Thread → parent return rule (thread-parent-return.ts). Runs in the gateway
 * reconciliation, on Ravi's own turn records, for every provider runtime.
 */
async function reconcileThreadParentReturn(
  record: SlackThreadLifecycleRecord,
  now: number,
  dependencies: SlackThreadLifecycleDependencies,
  budget: { nudges: number },
): Promise<void> {
  if (!record.childSessionKey || !record.providerThreadId) return;
  // An automation run's thread ends silently by design (`@@SILENT@@`); its return is the core's.
  if (isChildRunSurfaceRef(record.requestId)) return;
  const childSessionKey = record.childSessionKey;
  const providerThreadId = record.providerThreadId;
  const turn = getLatestSessionTurn(childSessionKey);
  const watch = getThreadReturnWatch(record.requestId);
  if (!turn && watch?.stage !== "nudged") return;
  // The answer to a stall continuation is the stall rule's to judge: never chase it twice.
  const stall = getThreadStallWatch(record.requestId);
  if (
    turn &&
    stall &&
    watch?.stage !== "nudged" &&
    (stall.followupTurnId === turn.turnId || (stall.stage === "nudged" && turn.startedAt >= stall.nudgedAt))
  ) {
    return;
  }
  const action = decideThreadParentReturn({
    now,
    threadOpen: record.status === "open",
    turn,
    turnOrigin: turn ? readThreadTurnOrigin(turn.turnId) : null,
    turnReplied: turn ? turn.outputState === "final" || readThreadTurnReplyPreview(turn.turnId) !== null : false,
    watch,
    openDecision: threadHasOpenDecision(record.requestId),
    returnedSince: (since) => threadReturnedSince(record.requestId, watch, since),
    turnCiWake: turn?.outputState === "silent" && readThreadTurnGhFollowWake(turn.turnId),
    openHandoff: threadHasOpenHandoff(childSessionKey),
    watchedTurnCiWake: watch?.stage === "nudged" && watch.nudgeEventId?.startsWith(CI_WAKE_NUDGE_EVENT_PREFIX) === true,
  });

  if (action.kind === "none") return;
  if (action.kind === "settle") {
    resolveThreadReturnWatch({
      requestId: record.requestId,
      turnId: action.turnId,
      stage: action.stage,
      followupTurnId: action.followupTurnId,
      now,
    });
    return;
  }

  if (action.kind === "nudge") {
    if (budget.nudges <= 0 || !record.threadCanonicalChatId) return;
    const child = getSession(childSessionKey);
    const parent = getSession(record.parentSessionKey);
    if (!child || !parent) return;
    const eventId = `${action.silentCiWake ? CI_WAKE_NUDGE_EVENT_PREFIX : "slack-thread-return-nudge:"}${record.requestId}:${action.turnId}`;
    if (
      !claimThreadReturnNudge({
        requestId: record.requestId,
        turnId: action.turnId,
        turnStartedAt: action.turnStartedAt,
        eventId,
        now,
      })
    ) {
      return;
    }
    budget.nudges--;
    try {
      await dependencies.publishPrompt(
        child.name ?? child.sessionKey,
        {
          prompt: action.silentCiWake
            ? buildCiWakeNudgePrompt(parent.name ?? parent.sessionKey)
            : buildThreadReturnNudgePrompt(parent.name ?? parent.sessionKey),
          source: buildSlackThreadChildSource(record, record.threadCanonicalChatId, child.agentId),
          context: buildSlackThreadMessageContext(record, record.threadCanonicalChatId, child.agentId),
          // Never interrupt: the follow-up waits for the thread to be idle.
          deliveryBarrier: "after_response",
          deliveryBarrierSource: "default",
          _suppressFailureNotice: true,
          _slackThreadLifecycle: {
            eventId,
            eventType: "thread.return_nudge",
            requestId: record.requestId,
            parentSessionKey: record.parentSessionKey,
            childSessionKey,
            childSessionName: child.name ?? child.sessionKey,
            providerThreadId,
            turnId: action.turnId,
          },
          // Same authority as the parent's own `thread-send`, which started the watched work.
          _turnOrigin: buildSessionRelayTurnOrigin("execute", {
            agentId: parent.agentId,
            sessionKey: parent.sessionKey,
            sessionName: parent.name,
          }),
        },
        { messageId: eventId },
      );
    } catch (error) {
      releaseThreadReturnNudge(record.requestId, action.turnId, now);
      throw error;
    }
    return;
  }

  // inform: claim the final stage first so two reconcilers cannot both tell the parent.
  if (
    !resolveThreadReturnWatch({
      requestId: record.requestId,
      turnId: action.turnId,
      stage: "informed",
      followupTurnId: action.followupTurnId,
      now,
    })
  ) {
    return;
  }
  try {
    const parent = getSession(record.parentSessionKey);
    if (!parent) throw new Error(`Slack thread parent session not found: ${record.parentSessionKey}`);
    const ciWakeSilent = action.reason === "ci_wake_silent";
    const lastMessage =
      (action.followupTurnId ? readThreadTurnReplyPreview(action.followupTurnId) : null) ??
      readThreadTurnReplyPreview(action.turnId) ??
      (ciWakeSilent
        ? "(a thread não escreveu nada; a PR pode estar parada esperando alguém)"
        : "(nenhum texto de resposta registrado)");
    const eventId = `slack-thread-unreturned:${record.requestId}:${action.turnId}`;
    await publishChannelSessionPrompt(
      {
        sessionName: parent.name ?? parent.sessionKey,
        action: "session.return",
        principal: resolveChannelLifecyclePrincipal("session.return", childSessionKey),
        callerContextId: observedTurnCallerContextId(childSessionKey, action.turnId),
        payload: {
          prompt: buildSlackThreadParentNotice(
            record,
            ciWakeSilent
              ? "foi acordada por um evento de PR/CI, terminou calada e, cobrada uma vez, calou de novo."
              : "terminou um turno sem retornar ao pai.",
            ciWakeSilent ? "Estado" : "Última mensagem da thread",
            lastMessage,
          ),
          source: buildSlackThreadParentSource(record, providerThreadId),
          deliveryBarrier: "after_response",
          deliveryBarrierSource: "default",
          _suppressFailureNotice: true,
          _slackThreadLifecycle: {
            eventId,
            eventType: "thread.unreturned",
            requestId: record.requestId,
            parentSessionKey: record.parentSessionKey,
            childSessionKey,
            childSessionName: record.childSessionName,
            providerThreadId,
            turnId: action.turnId,
            followupTurnId: action.followupTurnId,
            reason: action.reason,
          },
        },
        options: { messageId: eventId },
      },
      dependencies.publishPrompt,
    );
  } catch (error) {
    reopenThreadReturnWatch(record.requestId, action.turnId, now);
    throw error;
  }
}

function buildThreadReturnNudgePrompt(parentSessionName: string): string {
  return [
    `[System] Execute: [from: ravi runtime] Your last turn in this thread ended without returning anything to ${parentSessionName}, the session that owns this thread.`,
    'If the work is done, run `ravi sessions close-thread --return "<result>"`.',
    'If it continues or is blocked, run `ravi sessions report "<state in one or two lines>"`; if it waits on that session (a review, a decision, a merge, a dispatch or an instruction), end that report with `--awaiting <kind>` and `--ref <sha or id>` when there is one.',
    "If you are waiting for a reply from a person in this thread, do nothing.",
    "In every case, end this turn with @@SILENT@@ so nothing new is posted in the thread.",
  ].join("\n");
}

/**
 * A PR follow wake (CI/review event) ended silent with nothing sent to the parent. Unlike the generic
 * return nudge, "do nothing, a person is replying" is not offered: no person is on the other side.
 */
function buildCiWakeNudgePrompt(parentSessionName: string): string {
  return [
    `[System] Execute: [from: ravi runtime] A PR/CI event woke you in this thread and your turn ended without telling ${parentSessionName}, the session that owns this thread. The PR does not move on its own.`,
    'Decide now and say it in one line with `ravi sessions report "<state>"`: what the event was and what happens next (for example "CI verde, abro a revisão" or "CI ainda rodando, volto no próximo evento").',
    'If the PR waits on that session (a review, a decision, a merge, a dispatch or an instruction), end the report with `--awaiting <kind>` and `--ref <sha or id>`. If the work is done, run `ravi sessions close-thread --return "<result>"`.',
    "End this turn with @@SILENT@@ so nothing new is posted in the thread.",
  ].join("\n");
}

export function registerSlackThreadInboundLifecycle(input: {
  childSession: SessionEntry;
  accountId: string;
  instanceId: string;
  platformChatId: string;
  threadCanonicalChatId: string;
  providerThreadId: string;
  seenAt?: number;
}): SlackThreadLifecycleRecord {
  const parentSessionKey = slackThreadParentSessionKey(input.childSession.sessionKey);
  if (!parentSessionKey || parentSessionKey === input.childSession.sessionKey) {
    throw new Error(`Session is not a Slack thread child: ${input.childSession.sessionKey}`);
  }
  const parent = getSession(parentSessionKey);
  if (!parent) throw new Error(`Slack thread parent session not found: ${parentSessionKey}`);
  const childSessionName = input.childSession.name ?? input.childSession.sessionKey;
  const parentSessionName = parent.name ?? parent.sessionKey;
  const rootChat = dbFindChat({
    channel: "slack",
    instanceId: input.instanceId,
    platformChatId: input.platformChatId,
  });
  return registerInboundSlackThread({
    parentSessionKey,
    parentSessionName,
    childSessionKey: input.childSession.sessionKey,
    childSessionName,
    accountId: input.accountId,
    instanceId: input.instanceId,
    platformChatId: input.platformChatId,
    rootCanonicalChatId: rootChat?.id,
    threadCanonicalChatId: input.threadCanonicalChatId,
    providerThreadId: input.providerThreadId,
    seenAt: input.seenAt,
  });
}

export function ensureSlackThreadLifecycleForSession(session: SessionEntry): SlackThreadLifecycleRecord {
  const existing = findSlackThreadLifecycleByChildSession(session.sessionKey);
  if (existing) return existing;

  const chatId = dbGetSessionDefaultChatId(session.sessionKey);
  const chat = chatId ? dbGetChat(chatId) : null;
  if (!chat || chat.channel.toLowerCase() !== "slack" || chat.chatType !== "thread") {
    throw slackThreadError(
      "THREAD_NOT_THREAD_CHILD",
      `Session is not attached to a Slack thread: ${session.name ?? session.sessionKey}`,
    );
  }
  const threadIdentity = splitSlackThreadPlatformChatId(chat.platformChatId);
  if (!threadIdentity) {
    throw new Error(`Slack thread chat has invalid platform id: ${chat.platformChatId}`);
  }
  const parentSessionKey = slackThreadParentSessionKey(session.sessionKey);
  const parent = getSession(parentSessionKey);
  if (!parent || parent.sessionKey === session.sessionKey) {
    throw slackThreadError("THREAD_PARENT_MISSING", `Slack thread parent session not found: ${parentSessionKey}`);
  }
  const rootChat = dbFindChat({
    channel: "slack",
    instanceId: chat.instanceId,
    platformChatId: threadIdentity.platformChatId,
  });
  return registerInboundSlackThread({
    parentSessionKey: parent.sessionKey,
    parentSessionName: parent.name ?? parent.sessionKey,
    childSessionKey: session.sessionKey,
    childSessionName: session.name ?? session.sessionKey,
    accountId: session.lastAccountId ?? chat.instanceId,
    instanceId: chat.instanceId,
    platformChatId: threadIdentity.platformChatId,
    rootCanonicalChatId: rootChat?.id,
    threadCanonicalChatId: chat.id,
    providerThreadId: threadIdentity.providerThreadId,
  });
}

export async function closeSlackThread(
  session: SessionEntry,
  returnResult?: string,
  dependencies: SlackThreadLifecycleDependencies = DEFAULT_DEPENDENCIES,
): Promise<CloseSlackThreadResult> {
  const existing = ensureSlackThreadLifecycleForSession(session);
  return closeSlackThreadRecord(existing, returnResult, dependencies);
}

/** Close the durable work/card even when its runtime session was pruned. */
export async function closeSlackThreadRecord(
  existing: SlackThreadLifecycleRecord,
  returnResult?: string,
  dependencies: SlackThreadLifecycleDependencies = DEFAULT_DEPENDENCIES,
  options: {
    /**
     * Leave the PR follows with the thread: an active follow refuses the close (`THREAD_TRIGGERS_PENDING`)
     * instead of moving to the parent. The auto-close uses it, so a thread that still follows a PR stays open.
     */
    keepFollows?: boolean;
    /** What the card shows; defaults to the close's return. */
    cardNote?: string;
  } = {},
): Promise<CloseSlackThreadResult> {
  if (!existing.childSessionKey) {
    throw slackThreadError("THREAD_NOT_STARTED", "The Slack thread has not started yet.");
  }
  if (existing.parentReturnRequested && existing.parentNotifiedAt === undefined) {
    let delivered = false;
    try {
      delivered = await deliverSlackThreadParentReturn(existing.requestId, dependencies);
    } catch (error) {
      // A failed retry leaves the return pending: report that, not a bare failure.
      log.warn("Retry of pending Slack thread parent return failed", {
        requestId: existing.requestId,
        error: errorMessage(error),
      });
    }
    const refreshed = getSlackThreadLifecycle(existing.requestId);
    if (!delivered && refreshed?.parentNotifiedAt === undefined) {
      throw slackThreadError(
        "THREAD_PARENT_RETURN_PENDING",
        `Previous Slack thread parent return is still pending: ${existing.requestId}`,
        "Retry after the parent session receives the pending return",
      );
    }
  }
  // The intent this close saved with its handoff. Only that one is cleared after the refresh event:
  // a close that saved a newer intent while this publish was in flight keeps its own.
  let refreshIntent: string | undefined;
  // A thread asked for from a chat outside Slack always answers there once, even when it closes without a result
  // (the auto-close after its last report, an idle or a Slack-command close): the person who asked is not in Slack.
  const effectiveResult =
    returnResult ??
    (returnsToAskingChatOutsideSlack(existing)
      ? "A thread terminou. O resultado e o último relatório estão na thread do Slack."
      : undefined);
  const closed = closeSlackThreadLifecycle({
    childSessionKey: existing.childSessionKey,
    requestId: existing.requestId,
    returnResult: effectiveResult,
    // Owe the closed card with the close itself: a crash before the first edit still shows the close.
    ...(existing.source === "action" && existing.providerThreadId && existing.initialPrompt
      ? {
          afterClose: (database, record) =>
            markCardDue(
              database,
              record.requestId,
              JSON.stringify(closedCardState(options.cardNote ?? record.closeResult ?? undefined)),
            ),
        }
      : {}),
    closeContextId: getContext({ localOnly: true })?.contextId,
    // The PR follows this thread armed address the thread while it is open. They move to the durable
    // parent inside the close itself, so a close that is refused leaves them where they were.
    handOffFollows: options.keepFollows
      ? undefined
      : (database) => {
          const moved = handOffClosingThreadFollows(
            { childSessionKey: existing.childSessionKey!, childSessionName: existing.childSessionName },
            database,
          );
          // The runner keeps delivering to the recipient it loaded until it is told to reload. The intent
          // is saved with the handoff, so a lost refresh event is published again (follow maintenance).
          if (moved.length) refreshIntent = markTriggersRefreshPending();
          return moved;
        },
  });
  if (closed.handedOffTriggerIds?.length) {
    try {
      await dependencies.publishEvent("ravi.triggers.refresh", {});
      if (refreshIntent !== undefined) clearTriggersRefreshPending(refreshIntent);
    } catch (error) {
      log.warn("Triggers refresh after a thread close was not published; follow maintenance will retry it", {
        requestId: existing.requestId,
        triggerIds: closed.handedOffTriggerIds,
        error: errorMessage(error),
      });
    }
  }

  // Every close path (CLI, Slack command, idle close) ends the thread's wait on its parent.
  if (closed.record.childSessionKey) {
    await acknowledgeChildHandoffs(closed.record.childSessionKey, "thread closed").catch((error) => {
      log.warn("Handoff acknowledgement after a thread close failed", {
        requestId: closed.record.requestId,
        error: errorMessage(error),
      });
    });
  }

  if (closed.changed) {
    await dependencies
      .publishEvent(SLACK_THREAD_CLOSED_TOPIC, buildSlackThreadClosedEvent(closed.record))
      .catch((error) => {
        log.warn("Failed to publish Slack thread closed event", {
          requestId: closed.record.requestId,
          error: errorMessage(error),
        });
      });
    await updateSlackThreadCard(
      closed.record,
      closedCardState(options.cardNote ?? closed.record.closeResult ?? undefined),
      dependencies,
    );
  }

  let parentReturnDelivered = false;
  if (closed.record.parentReturnRequested) {
    markThreadParentReturn(closed.record.requestId, dependencies.now?.() ?? Date.now());
    try {
      parentReturnDelivered = await deliverSlackThreadParentReturn(closed.record.requestId, dependencies);
    } catch (error) {
      log.warn("Slack thread closed with parent return pending reconciliation", {
        requestId: closed.record.requestId,
        error: errorMessage(error),
      });
    }
  }
  return { ...closed, parentReturnDelivered };
}

/** True when the completion of this thread goes to another session's chat outside Slack (see above). */
function returnsToAskingChatOutsideSlack(record: SlackThreadLifecycleRecord): boolean {
  return Boolean(record.origin && record.initiatorSessionKey && record.initiatorSessionKey !== record.parentSessionKey);
}

/**
 * The largest completion text, in UTF-8 bytes. The WhatsApp transport refuses a text over 65,536 bytes for good
 * (sidecars/whatsapp/session.go); the margin covers what a channel adds around the text.
 */
export const COMPLETION_MAX_BYTES = 64_000;
const COMPLETION_CUT_NOTE = "\n… (resultado cortado aqui; a íntegra está na thread do Slack)";

const utf8 = new TextEncoder();

/** UTF-8 bytes of `text`, counted from its encoding (never from the runtime's string representation). */
function utf8Bytes(text: string): number {
  return utf8.encode(text).length;
}

/** The longest prefix of `text` that fits in `maxBytes` of UTF-8, never splitting a character. */
function utf8Prefix(text: string, maxBytes: number): string {
  if (utf8Bytes(text) <= maxBytes) return text;
  let bytes = 0;
  let end = 0;
  for (const char of text) {
    const size = utf8Bytes(char);
    if (bytes + size > maxBytes) break;
    bytes += size;
    end += char.length;
  }
  return text.slice(0, end);
}

/**
 * What the asking chat outside Slack receives when the thread closes: the result and how to open the thread. The
 * whole message fits in `COMPLETION_MAX_BYTES`: the title line and the link line are kept, and only the result is
 * cut (the result stays whole in the Slack thread), so the channel never refuses the completion for its size. The
 * composed message is measured again from its encoding, and the result cut further if it is still over.
 */
export function buildCompletionForAskingChat(record: SlackThreadLifecycleRecord): string {
  const title = utf8Prefix(slackThreadTitle(record) ?? record.requestId, 512);
  const link = slackThreadLink(record);
  const where = link
    ? `Link: ${link}`
    : `Link indisponível: a instalação do Slack não registrou o workspace (team) desta conversa; a thread está no chat ${record.platformChatId}, mensagem ${record.providerThreadId ?? "?"}.`;
  const head = `Thread "${title}" concluída.\n`;
  const tail = `\n${where}`;
  const result = record.closeResult ?? "";
  let room = COMPLETION_MAX_BYTES - utf8Bytes(head + tail);
  for (;;) {
    const body =
      utf8Bytes(result) <= room
        ? result
        : `${utf8Prefix(result, Math.max(0, room - utf8Bytes(COMPLETION_CUT_NOTE)))}${COMPLETION_CUT_NOTE}`;
    const message = `${head}${body}${tail}`;
    const over = utf8Bytes(message) - COMPLETION_MAX_BYTES;
    if (over <= 0 || room <= 0) return message;
    room -= over;
  }
}

/** The outbox key of a close's completion: one message per request and close. */
function completionKey(record: SlackThreadLifecycleRecord): string {
  return `slack-thread-completion:${record.requestId}:${completionSequence(record)}`;
}

function completionSequence(record: SlackThreadLifecycleRecord): number {
  return record.closeSequence ?? 0;
}

/**
 * What happened to the completion of this close, for a thread whose completion goes to a chat outside Slack:
 * `undefined` for any other thread (its return is a prompt to the parent), `null` while not prepared yet.
 */
export function readSlackThreadCompletionDelivery(
  record: SlackThreadLifecycleRecord,
): ThreadCompletionDelivery | null | undefined {
  if (!returnsToAskingChatOutsideSlack(record)) return undefined;
  return getThreadCompletionDelivery(record.requestId, completionSequence(record));
}

async function publishCompletionToAskingChat(
  record: SlackThreadLifecycleRecord,
  dependencies: SlackThreadLifecycleDependencies,
): Promise<void> {
  const publish = dependencies.publishOutbound ?? publishChannelOutboundJobDurably;
  const key = completionKey(record);
  const target = buildSlackThreadCompletionSource(record, record.providerThreadId!);
  if (target.channel.toLowerCase() === "slack") {
    // An origin with no connection would fall back to the Slack thread: a "sent" receipt there would count as the
    // asking chat's delivery. The request never records such an origin (create-thread refuses it); never send it.
    throw new Error(
      `Slack thread completion has no connection to the asking chat (${record.requestId}): ORIGIN_UNREACHABLE`,
    );
  }
  const now = dependencies.now?.() ?? Date.now();
  // The row comes first and freezes the text: a retry after a crash (or after the Slack link got recorded) publishes
  // the very request the outbox holds for this key, never a second one with another text.
  const prepared = prepareThreadCompletion({
    requestId: record.requestId,
    closeSequence: completionSequence(record),
    idempotencyKey: key,
    text: buildCompletionForAskingChat(record),
    now,
  });
  const job = buildChannelTextOutboundJob({
    requestId: key,
    emitId: key,
    idempotencyKey: key,
    sessionName: record.initiatorSessionName ?? record.initiatorSessionKey ?? record.parentSessionName,
    text: prepared.text,
    target,
  });
  const result = await publish(job);
  if (result && typeof result === "object" && "ok" in result && (result as { ok: unknown }).ok === false) {
    throw new Error(
      `Slack thread completion not handed off to the asking chat (${record.requestId}): OUTBOUND_PENDING`,
    );
  }
  // Handed off is not delivered: the reconciliation follows this key to its outcome (thread-completion-delivery.ts).
  markThreadCompletionHandedOff({ requestId: record.requestId, closeSequence: completionSequence(record), now });
}

/**
 * Follows every completion handed to the outbox to its outcome, from the outbound receipt and the record of a final
 * refusal, for every close, and shows the operator the state that needs them. The state moves first (one guarded
 * UPDATE, forward only); the notices are derived from the row on every pass and written with keys of the close and
 * the state, so a pass that dies anywhere leaves the next pass to finish, and a repeat writes nothing new:
 *
 * - the parent's inbox holds one current item per close (held, refused, or delivered after a hold); a later state
 *   replaces the pending item of the earlier one, so a late delivery withdraws the "retida" item;
 * - the Slack thread holds ONE notice message per close; a later state edits it in place once the channel says where
 *   the message is, so the thread shows the current state, never a stale "retida".
 *
 * Never in the asking chat, which is exactly the one that did not get the completion.
 */
export async function reconcileThreadCompletionDeliveries(
  dependencies: SlackThreadLifecycleDependencies = DEFAULT_DEPENDENCIES,
): Promise<number> {
  let failures = 0;
  const now = dependencies.now?.() ?? Date.now();
  for (const listed of listThreadCompletionDeliveriesToReconcile()) {
    try {
      let delivery = listed;
      if ((delivery.state === "pending" || delivery.state === "held") && delivery.handedOffAt !== null) {
        const outcome = decideThreadCompletionDelivery({
          now,
          handedOffAt: delivery.handedOffAt,
          receipt: getChannelOutboundReceipt(delivery.idempotencyKey),
          finalFailure: getChannelOutboundFinalFailure(delivery.idempotencyKey),
        });
        if (outcome && outcome.state !== delivery.state) {
          settleThreadCompletionDelivery({
            ...outcome,
            requestId: delivery.requestId,
            closeSequence: delivery.closeSequence,
            now,
          });
          delivery = getThreadCompletionDelivery(delivery.requestId, delivery.closeSequence) ?? delivery;
        }
      }
      const notice = completionNoticeState(delivery);
      if (notice) await showThreadCompletionState(delivery, notice, dependencies);
    } catch (error) {
      failures++;
      log.warn("Failed to reconcile a Slack thread completion delivery", {
        requestId: listed.requestId,
        closeSequence: listed.closeSequence,
        error: errorMessage(error),
      });
    }
  }
  return failures;
}

function completionNoticeText(
  record: SlackThreadLifecycleRecord,
  state: ThreadCompletionNoticeState,
  cause: string | null,
): string {
  const where = record.origin ? `${record.origin.channel} (${record.origin.chatId})` : "o chat que pediu";
  if (state === "refused") {
    return `A conclusão desta thread NÃO chegou em ${where}: o canal recusou a mensagem (${cause ?? "sem causa registrada"}). Nada mais será tentado; o resultado está nesta thread.`;
  }
  if (state === "held") {
    return `A conclusão desta thread ainda não chegou em ${where}: ${cause ?? "o canal não confirmou o envio"}. O canal segue tentando; o resultado está nesta thread.`;
  }
  return `A conclusão desta thread chegou em ${where} (depois de ficar retida).`;
}

const COMPLETION_NOTICE_TITLE: Record<ThreadCompletionNoticeState, string> = {
  refused: "conclusão não entregue",
  held: "conclusão retida",
  delivered: "conclusão entregue",
};

function completionNoticeKey(delivery: ThreadCompletionDelivery): string {
  return `slack-thread-completion-notice:${delivery.requestId}:${delivery.closeSequence}`;
}

async function handOff(
  publish: NonNullable<SlackThreadLifecycleDependencies["publishOutbound"]>,
  job: ChannelOutboundJob,
  what: string,
): Promise<void> {
  const result = await publish(job);
  if (result && typeof result === "object" && "ok" in result && (result as { ok: unknown }).ok === false) {
    throw new Error(`${what} not handed off: OUTBOUND_PENDING`);
  }
}

/**
 * Shows the operator the completion's current state, in the Slack thread and in the parent's inbox. Every write is
 * keyed by the close (and the state), so this runs on every pass and changes nothing once both show the state.
 */
async function showThreadCompletionState(
  delivery: ThreadCompletionDelivery,
  state: ThreadCompletionNoticeState,
  dependencies: SlackThreadLifecycleDependencies,
): Promise<void> {
  const record = getSlackThreadLifecycle(delivery.requestId);
  if (!record?.providerThreadId) return;
  const text = completionNoticeText(record, state, delivery.cause);
  const publish = dependencies.publishOutbound ?? publishChannelOutboundJobDurably;
  const sessionName = record.childSessionName ?? record.childSessionKey ?? record.parentSessionName;
  const target = {
    channel: "slack",
    accountId: record.accountId,
    instanceId: record.instanceId,
    chatId: record.platformChatId,
    ...(record.threadCanonicalChatId ? { canonicalChatId: record.threadCanonicalChatId } : {}),
    threadId: record.providerThreadId,
    actorType: "system" as const,
    suppressPresence: true,
  };

  const now = dependencies.now?.() ?? Date.now();
  const at = { requestId: delivery.requestId, closeSequence: delivery.closeSequence, now };

  // Slack: ONE notice message per close. The first state that needs it posts it; a later state edits that message by
  // the id recorded on the row (read once from the post's receipt, which the runner prunes later). A message already
  // showing the state is never posted or edited again.
  const noticeKey = completionNoticeKey(delivery);
  let messageId = delivery.slackMessageId;
  if (!messageId && delivery.slackShown) {
    messageId = getChannelOutboundReceipt(noticeKey)?.platformMessageId ?? null;
    if (messageId) recordThreadCompletionNoticeMessage({ ...at, messageId });
  }
  if (delivery.slackShown !== state) {
    // The notice's receipt is retained (`retainReceipt`): it proves the post reached the channel even when a pass died
    // between the hand-off and recording it here, and after the outbox pruned the job. That post is edited, never
    // posted again.
    const priorPost = delivery.slackShown === null ? getChannelOutboundReceipt(noticeKey) : null;
    if (delivery.slackShown === null && !priorPost) {
      await handOff(
        publish,
        buildChannelTextOutboundJob({
          requestId: noticeKey,
          emitId: noticeKey,
          idempotencyKey: noticeKey,
          sessionName,
          text,
          target,
          retainReceipt: true,
        }),
        `Slack thread completion notice (${delivery.requestId})`,
      );
      markThreadCompletionShown({ ...at, destination: "slack", state });
    } else if (priorPost && !messageId) {
      // Posted by a pass that died before recording it: record where it is once the channel says, then edit it.
      const priorId = priorPost.platformMessageId;
      if (priorId) {
        recordThreadCompletionNoticeMessage({ ...at, messageId: priorId });
        messageId = priorId;
      }
    }
    if (messageId && (delivery.slackShown !== null || priorPost)) {
      await handOff(
        publish,
        buildChannelChatActionJob({
          sessionName,
          requestId: `${noticeKey}:${state}`,
          target,
          content: { type: "chat_action", actionId: "message.edit", providerMessageId: messageId, text },
        }),
        `Slack thread completion notice edit (${delivery.requestId})`,
      );
      markThreadCompletionShown({ ...at, destination: "slack", state });
    }
    // Shown but not sent yet: the edit waits for the message's receipt (a later pass), never a second post.
  }

  // Inbox: one current item per close; a later state supersedes the pending item of the earlier one.
  if (delivery.inboxShown !== state) {
    enqueueInboxItem({
      targetSessionName: record.parentSessionName ?? record.parentSessionKey,
      sourceKind: "thread",
      sourceRef: record.childSessionName ?? record.childSessionKey ?? record.requestId,
      title: `Slack thread ${slackThreadTitle(record) ?? record.requestId}: ${COMPLETION_NOTICE_TITLE[state]}`,
      body: withThreadLink(record, text),
      supersedeKey: noticeKey,
      onceKey: `${noticeKey}:${state}`,
    });
    markThreadCompletionShown({ ...at, destination: "inbox", state });
  }
}

export async function deliverSlackThreadParentReturn(
  requestId: string,
  dependencies: SlackThreadLifecycleDependencies = DEFAULT_DEPENDENCIES,
): Promise<boolean> {
  const claimId = randomUUID();
  const record = claimSlackThreadParentReturn({ requestId, claimId });
  if (!record) return false;

  try {
    if (!record.closeResult || !record.parentEventId || !record.providerThreadId) {
      throw new Error(`Slack thread parent return is incomplete: ${record.requestId}`);
    }
    if (returnsToAskingChatOutsideSlack(record)) {
      // The person who asked is in a chat outside Slack and is not in this thread: the completion is ONE message in
      // that chat, sent by the durable outbound outbox (keyed by request and close, so a retry sends nothing new and
      // the channel retries a send that failed). It is not a prompt to a session whose agent could answer nothing.
      await publishCompletionToAskingChat(record, dependencies);
      completeSlackThreadParentReturn({ requestId, claimId });
      return true;
    }
    const parent = getSession(record.parentSessionKey);
    if (!parent) throw new Error(`Slack thread parent session not found: ${record.parentSessionKey}`);
    const delivery = threadNoticeDelivery(
      {
        kind: "closed",
        awaiting: false,
        parentSessionName: parent.name,
        parentSessionKey: parent.sessionKey,
      },
      dependencies.inboxPolicy,
    );
    if (delivery === "deferred") {
      // The result waits for the owner's next turn and replaces a pending progress of the thread.
      enqueueInboxItem({
        targetSessionName: parent.name ?? parent.sessionKey,
        sourceKind: "thread",
        sourceRef: record.childSessionName ?? record.childSessionKey ?? record.requestId,
        title: `Slack thread ${slackThreadTitle(record) ?? record.requestId}: concluída`,
        body: withThreadLink(record, record.closeResult),
        supersedeKey: threadNoticeSupersedeKey(record.requestId),
      });
      completeSlackThreadParentReturn({ requestId, claimId });
      return true;
    }
    await publishChannelSessionPrompt(
      {
        sessionName: parent.name ?? parent.sessionKey,
        action: "session.return",
        principal: resolveChannelLifecyclePrincipal("session.return", record.childSessionKey),
        callerContextId: record.closeContextId,
        payload: {
          prompt: buildSlackThreadParentNotice(record, "concluída.", "Resultado", record.closeResult),
          source: buildSlackThreadCompletionSource(record, record.providerThreadId),
          deliveryBarrier: "after_response",
          deliveryBarrierSource: "default",
          _suppressFailureNotice: true,
          _slackThreadLifecycle: {
            eventId: record.parentEventId,
            eventType: "thread.closed",
            requestId: record.requestId,
            parentSessionKey: record.parentSessionKey,
            childSessionKey: record.childSessionKey,
            childSessionName: record.childSessionName,
            providerThreadId: record.providerThreadId,
            result: record.closeResult,
            closeSequence: record.closeSequence,
          },
        },
        options: { messageId: record.parentEventId },
      },
      dependencies.publishPrompt,
    );
    completeSlackThreadParentReturn({ requestId, claimId });
    return true;
  } catch (error) {
    releaseSlackThreadParentReturnClaim({
      requestId,
      claimId,
      failureReason: errorMessage(error),
    });
    throw error;
  }
}

const SLACK_THREAD_TITLE_MAX_LENGTH = 80;
const SLACK_ID_PATTERN = /^[A-Z0-9]+$/;
const SLACK_TS_PATTERN = /^\d+\.\d+$/;

export interface SlackThreadRuntimeSummary {
  /** Values the child session resolves to right now (creation intent until it starts). */
  provider: string;
  providerSource: string;
  model: string | null;
  modelSource: string | null;
  effort: string;
  effortSource: string;
  thinking: string | null;
  thinkingSource: string | null;
  /** What the creation call asked for, before agent/global resolution. */
  requested: {
    provider: string | null;
    model: string | null;
    effort: string | null;
    thinking: string | null;
  };
}

export interface SlackThreadSummary {
  rootIssue?: RootIssue;
  turnHealth: ThreadTurnHealth | null;
  requestId: string;
  title: string | null;
  status: SlackThreadLifecycleRecord["status"];
  source: SlackThreadLifecycleRecord["source"];
  childSessionKey: string | null;
  childSessionName: string | null;
  /**
   * The thread recorded a child session that no longer exists (deleted, expired
   * or reset). Replies cannot reach it, and dispatching by its name is refused.
   */
  childSessionMissing: boolean;
  openDecisionCount: number;
  pendingAnswerCount: number;
  uncertainAnswerCount: number;
  slackThreadTs: string | null;
  link: string | null;
  runtime: SlackThreadRuntimeSummary;
  createdAt: number;
  updatedAt: number;
  closedAt: number | null;
  parentReturn: { requested: boolean; pending: boolean };
  /** What the open thread waits on (thread-wait.ts), with its deadline; null when it waits on nothing. */
  wait?: ThreadWaitSummary | null;
}

export interface SlackThreadReportResult {
  record: SlackThreadLifecycleRecord;
  messageId: string;
}

export interface SlackThreadSendResult {
  record: SlackThreadLifecycleRecord;
  reopened: boolean;
  /** The parent declared the message continues the thread's objective, past a close or a long idle. */
  continued: boolean;
  messageId: string;
  /**
   * The stream already held this exact message (same idempotency key or same content inside its duplicate
   * window): nothing new was queued, so a retried send never doubles an instruction.
   */
  duplicate: boolean;
  /**
   * The first publish timed out and the retry found the message already in the stream: it is queued once, but the
   * stream cannot say whether the copy is that lost attempt or an identical send inside the window.
   */
  confirmedAfterTimeout: boolean;
  /** What made the send repeatable: the caller's own key, or the message content when none was given. */
  deduplicatedBy: "key" | "content";
}

/** First non-empty line of the initial message, used to name a programmatic thread to its parent. */
export function slackThreadTitle(record: Pick<SlackThreadLifecycleRecord, "initialPrompt">): string | undefined {
  const line = record.initialPrompt
    ?.split("\n")
    .map((part) => part.trim())
    .find(Boolean);
  if (!line) return undefined;
  if (line.length <= SLACK_THREAD_TITLE_MAX_LENGTH) return line;
  // Keep the existing UTF-16 limit, leaving room for the ellipsis and never keeping half a pair.
  const end = SLACK_THREAD_TITLE_MAX_LENGTH - 1;
  const splitsPair = (line.codePointAt(end - 1) ?? 0) > 0xffff;
  return `${line.slice(0, splitsPair ? end - 1 : end).trimEnd()}…`;
}

/**
 * Slack app link to the thread, when the workspace id is known from inbound
 * provenance. `slack://` opens the thread in the Slack app; an
 * `https://app.slack.com` link always opens the browser.
 */
export function slackThreadLink(record: SlackThreadLifecycleRecord): string | undefined {
  const channelId = record.platformChatId;
  const threadTs = record.providerThreadId;
  if (!threadTs || !SLACK_ID_PATTERN.test(channelId) || !SLACK_TS_PATTERN.test(threadTs)) return undefined;
  const chats = [
    record.rootCanonicalChatId ? dbGetChat(record.rootCanonicalChatId) : null,
    record.threadCanonicalChatId ? dbGetChat(record.threadCanonicalChatId) : null,
  ];
  const teamId = chats
    .map((chat) => chat?.rawProvenance?.teamId)
    .find((value): value is string => typeof value === "string" && SLACK_ID_PATTERN.test(value));
  return teamId ? `slack://channel?team=${teamId}&id=${channelId}&thread_ts=${threadTs}` : undefined;
}

export function summarizeSlackThread(record: SlackThreadLifecycleRecord): SlackThreadSummary {
  const rootIssue = rootIssueFor(record, Date.now());
  return {
    ...(rootIssue ? { rootIssue } : {}),
    turnHealth: getThreadTurnHealth(record.requestId),
    requestId: record.requestId,
    title: slackThreadTitle(record) ?? null,
    status: record.status,
    source: record.source,
    childSessionKey: record.childSessionKey ?? null,
    childSessionName: record.childSessionName ?? null,
    childSessionMissing: isSlackThreadChildMissing(record),
    ...getDecisionWaitSummary({ type: "thread", id: record.requestId }),
    slackThreadTs: record.providerThreadId ?? null,
    link: slackThreadLink(record) ?? null,
    runtime: summarizeSlackThreadRuntime(record),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    closedAt: record.closedAt ?? null,
    parentReturn: {
      requested: record.parentReturnRequested,
      pending: record.parentReturnRequested && record.parentNotifiedAt === undefined,
    },
    wait:
      record.status === "open" && record.childSessionKey
        ? summarizeThreadWait({
            requestId: record.requestId,
            childSessionKey: record.childSessionKey,
            childSessionName: record.childSessionName,
            turn: getLatestSessionTurn(record.childSessionKey),
            now: Date.now(),
          })
        : null,
  };
}

/** The thread has a child session key, but the session row is gone. */
export function isSlackThreadChildMissing(record: SlackThreadLifecycleRecord): boolean {
  return Boolean(record.childSessionKey) && !getSession(record.childSessionKey as string);
}

/** What this thread is running: resolved from the child session once it exists. */
export function summarizeSlackThreadRuntime(record: SlackThreadLifecycleRecord): SlackThreadRuntimeSummary {
  const requested = {
    provider: record.providerOverride ?? null,
    model: record.modelOverride ?? null,
    effort: record.effortOverride ?? null,
    thinking: record.thinkingLevel ?? null,
  };
  const child = record.childSessionKey ? getSession(record.childSessionKey) : null;
  if (!child) {
    // A thread that recorded its child but lost it is not "unstarted".
    const fallbackSource = record.childSessionKey ? "child_missing" : "unstarted";
    return {
      provider: requested.provider ?? "inherited",
      providerSource: requested.provider ? "thread_creation" : fallbackSource,
      model: requested.model,
      modelSource: requested.model ? "thread_creation" : null,
      effort: requested.effort ?? "inherited",
      effortSource: requested.effort ? "thread_creation" : fallbackSource,
      thinking: requested.thinking,
      thinkingSource: requested.thinking ? "thread_creation" : null,
      requested,
    };
  }
  const agent = getAgent(child.agentId) ?? loadRouterConfig().agents[child.agentId] ?? null;
  const resolved = resolveEffectiveSessionRuntime({ session: child, agent });
  // Report the model the runtime will actually run, not the alias it was handed.
  const effectiveModel = applyProviderModelRule(resolved.provider.value, resolved.model.value);
  const modelRemapped = effectiveModel !== null && effectiveModel !== resolved.model.value;
  return {
    provider: resolved.provider.value,
    providerSource: resolved.provider.source,
    model: effectiveModel,
    modelSource: modelRemapped ? "provider_remap" : resolved.model.source,
    effort: resolved.effort.value,
    effortSource: resolved.effort.source,
    thinking: resolved.thinking.value ?? null,
    thinkingSource: resolved.thinking.source ?? null,
    requested,
  };
}

/** Threads owned by the channel-root session of `session` (itself, or the parent of a thread child). */
export function listSlackThreadsForSession(
  session: SessionEntry,
  options: {
    includeClosed?: boolean;
    state?: SlackThreadListState;
    limit?: number;
    offset?: number;
    /** Also capture what `sessions threads --audit` judges, in the same read. */
    withAudit?: boolean;
  } = {},
): {
  parentSessionKey: string;
  parentSessionName: string;
  threads: SlackThreadSummary[];
  /** Threads in the requested state, all pages: the listing shows at most one page of them. */
  total: number;
  /** Open threads of the parent, all pages, whatever state was listed. */
  openTotal: number;
  /** Present with `withAudit`: every open thread and its local tie, read with the page and the totals. */
  auditSnapshot?: SlackThreadAuditSnapshot;
} {
  const parentSessionKey = slackThreadParentSessionKey(session.sessionKey);
  const parent = parentSessionKey === session.sessionKey ? session : getSession(parentSessionKey);
  const filter = { includeClosed: options.includeClosed, state: options.state };
  // The page, both counts and the audit's local entries come from one read transaction, so they describe the same
  // moment; the queue and GitHub are read after it (review of #1435, B6).
  // The summaries (each thread's shown wait included) are built inside it too: a wait closed by another connection
  // between the audit's entries and the page would otherwise show `wait: null` beside an audit finding by that wait
  // (round 9, B6).
  const read = getDb().transaction(() => ({
    auditSnapshot: options.withAudit ? snapshotSlackThreadAudit(parentSessionKey) : undefined,
    threads: listSlackThreadLifecyclesByParent(parentSessionKey, {
      ...filter,
      limit: options.limit,
      offset: options.offset,
    }).map(summarizeSlackThread),
    total: countSlackThreadLifecyclesByParent(parentSessionKey, filter),
    openTotal: countSlackThreadLifecyclesByParent(parentSessionKey, { state: "open" }),
  }))();
  return {
    parentSessionKey,
    parentSessionName: parent?.name ?? parentSessionKey,
    threads: read.threads,
    total: read.total,
    openTotal: read.openTotal,
    ...(read.auditSnapshot ? { auditSnapshot: read.auditSnapshot } : {}),
  };
}

/**
 * The PR an open thread is about, for the audit. A review the runtime itself opened (identity from the record, never
 * the title alone) is judged by the PR and SHA its brief pins, never by what its wait names: when its open wait names
 * another PR, that is a conflict and the thread gets no PR verdict (review of #1435, round 8, B13). Any other thread
 * is judged by the PR its open wait names by its own ref.
 */
export function slackThreadPullTarget(record: SlackThreadLifecycleRecord): {
  target: HandoffPullTarget | null;
  via: "wait" | "review" | null;
  /** When the tying wait was declared (the head-moved verdict waits a few minutes on a fresh wait). */
  since?: number;
  /** The review's wait names another PR than the review is of. */
  conflict?: string;
} {
  const open = record.childSessionKey ? listHandoffs({ childSessionKey: record.childSessionKey }) : [];
  const [tied] = tieWaitsToPullRequests(open);
  if (isRuntimeReviewRecord(record, slackThreadRequestIdForKey)) {
    const brief = reviewBriefTarget(record.initialPrompt ?? "");
    // The repository name passes the same guard as a PR ref (no `..`): only a valid GitHub name is read.
    const pull = brief ? parsePullRequestRef(`${brief.repo}#${brief.pr}`) : null;
    if (brief && pull) {
      const target = { repo: pull.repo, pr: pull.pr, sha: brief.sha };
      const other = tied && prKey(tied.target) !== prKey(target) ? prKey(tied.target) : null;
      return {
        target,
        via: "review",
        ...(other ? { conflict: `the review is of ${prKey(target)} but its wait names ${other}` } : {}),
      };
    }
  }
  if (tied) return { target: tied.target, via: "wait", since: tied.handoff.createdAt };
  return { target: null, via: null };
}

export type SlackThreadAuditSnapshot = Array<
  ReturnType<typeof slackThreadPullTarget> & { record: SlackThreadLifecycleRecord; untiedReason?: string }
>;

/** Every open thread of the parent with its local tie (no GitHub read): what the thread audit judges. */
export function snapshotSlackThreadAudit(parentSessionKey: string): SlackThreadAuditSnapshot {
  return listAllSlackThreadLifecyclesByParent(parentSessionKey, "open").map((record) => {
    const pull = slackThreadPullTarget(record);
    // A thread whose open wait names only a SHA gets the command that ties it, like the waits audit.
    const plain =
      pull.target || !record.childSessionKey
        ? undefined
        : listHandoffs({ childSessionKey: record.childSessionKey }).find((h) => isPlainShaWait(h));
    return {
      record,
      ...pull,
      ...(plain
        ? {
            untiedReason: `no PR tied to its wait; tie it from the thread with ${tieCommand(plain.kind, plain.ref!.trim())}`,
          }
        : {}),
    };
  });
}

/**
 * `sessions threads --audit`: every open thread of the parent, all pages, each judged against its PR like a wait
 * (`live`, `pr-ended`, `head-moved`, `untied`, `unread`). Reads only; at most `HANDOFF_AUDIT_MAX_PRS` PRs. Before
 * it a thread older than the newest page of the listing could hold a wait on a merged PR and nobody could see it.
 */
export async function auditSlackThreadsForSession(
  session: SessionEntry,
  read: PullRequestReader,
  options: {
    now?: number;
    budgetMs?: number;
    followedRepositories?: () => ReadonlySet<string>;
    /** The entries read with the listing (`listSlackThreadsForSession` with `withAudit`); read now when absent. */
    snapshot?: SlackThreadAuditSnapshot;
  } = {},
): Promise<{
  openTotal: number;
  prsRead: number;
  readFailures: number;
  findings: Array<{
    requestId: string;
    childSessionName: string | null;
    title: string | null;
    via: "wait" | "review" | null;
    verdict: HandoffAuditVerdict;
    pr: string | null;
    reason: string | null;
  }>;
}> {
  const tied = options.snapshot ?? snapshotSlackThreadAudit(slackThreadParentSessionKey(session.sessionKey));
  const now = options.now ?? Date.now();
  const result = await auditPullTargets(
    tied.map(({ record, target, since, untiedReason, conflict }) => ({
      id: record.requestId,
      target,
      ...(untiedReason ? { untiedReason } : {}),
      ...(conflict ? { conflict } : {}),
      ...(since === undefined ? {} : { age: now - since }),
    })),
    read,
    {
      ...(options.budgetMs === undefined ? {} : { budgetMs: options.budgetMs }),
      ...(options.followedRepositories ? { followedRepositories: options.followedRepositories } : {}),
    },
  );
  const byId = new Map(tied.map((entry) => [entry.record.requestId, entry]));
  return {
    openTotal: tied.length,
    prsRead: result.prsRead,
    readFailures: result.readFailures,
    findings: result.findings.map(({ id, ...finding }) => {
      const { since: _since, untiedReason: _untiedReason, conflict: _conflict, ...entry } = byId.get(id)!;
      return {
        requestId: id,
        childSessionName: entry.record.childSessionName ?? null,
        title: slackThreadTitle(entry.record) ?? null,
        via: entry.via,
        ...finding,
      };
    }),
  };
}

/** Find one of a parent's threads by request id, thread session name or key, or Slack thread ts. */
export function findSlackThreadForParent(parentSessionKey: string, ref: string): SlackThreadLifecycleRecord | null {
  const normalized = ref.trim();
  if (!normalized) return null;
  const direct = getSlackThreadLifecycle(normalized);
  if (direct) return direct.parentSessionKey === parentSessionKey ? direct : null;
  // Asked of the table itself first: the page below holds only the newest 500 threads of the parent,
  // closed ones included, and an older thread must still be found by its root `ts` or its name.
  const byRoot = findSlackThreadLifecycleByParentAndProviderThread(parentSessionKey, normalized);
  if (byRoot) return byRoot;
  const byChild = findSlackThreadLifecycleByChildRef(normalized);
  if (byChild && byChild.parentSessionKey === parentSessionKey) return byChild;
  return (
    listSlackThreadLifecyclesByParent(parentSessionKey, { includeClosed: true, limit: 500 }).find(
      (record) =>
        record.childSessionName === normalized ||
        record.childSessionKey === normalized ||
        record.providerThreadId === normalized,
    ) ?? null
  );
}

/**
 * One of a parent's threads by the channel it was opened in and its root `ts`, and no other. This is how
 * a shortcut or a button names a thread: by the message it was used on, in the chat it was used in.
 */
export function findSlackThreadForParentInChat(
  parentSessionKey: string,
  platformChatId: string,
  rootTs: string,
): SlackThreadLifecycleRecord | null {
  const ts = rootTs.trim();
  if (!ts) return null;
  return findSlackThreadLifecycleByParentChatAndProviderThread(parentSessionKey, platformChatId, ts);
}

/** A thread child tells its parent session about progress without closing the thread. */
export async function reportSlackThreadProgress(
  session: SessionEntry,
  message: string,
  dependencies: SlackThreadLifecycleDependencies = DEFAULT_DEPENDENCIES,
  options: { awaiting?: boolean } = {},
): Promise<SlackThreadReportResult> {
  const text = message.trim();
  if (!text) throw new CliExpectedError("Report message is required", "USAGE_ERROR", 2);
  const record = ensureSlackThreadLifecycleForSession(session);
  if (!record.providerThreadId) {
    throw slackThreadError("THREAD_NOT_STARTED", `Slack thread has not started yet: ${record.requestId}`);
  }
  const parent = getSession(record.parentSessionKey);
  if (!parent) {
    throw slackThreadError(
      "THREAD_PARENT_MISSING",
      `Slack thread parent session not found: ${record.parentSessionKey}`,
    );
  }
  const messageId = `slack-thread-report:${record.requestId}:${randomUUID()}`;
  const delivery = threadNoticeDelivery(
    {
      kind: "progress",
      awaiting: options.awaiting === true,
      parentSessionName: parent.name,
      parentSessionKey: parent.sessionKey,
    },
    dependencies.inboxPolicy,
  );
  if (delivery === "deferred") {
    // Informs without asking anything: it waits for the owner's next turn (runtime/session-inbox).
    enqueueInboxItem({
      targetSessionName: parent.name ?? parent.sessionKey,
      sourceKind: "thread",
      sourceRef: record.childSessionName ?? session.name ?? session.sessionKey,
      title: `Slack thread ${slackThreadTitle(record) ?? record.requestId}: progresso`,
      body: withThreadLink(record, text),
      supersedeKey: threadNoticeSupersedeKey(record.requestId),
    });
    markThreadParentReturn(record.requestId, dependencies.now?.() ?? Date.now());
    // A report never rewrites the root card: its text goes to the parent and stays in the thread.
    return { record, messageId };
  }
  await publishChannelSessionPrompt(
    {
      sessionName: parent.name ?? parent.sessionKey,
      action: "session.return",
      principal: resolveChannelLifecyclePrincipal("session.return", session.sessionKey),
      callerContextId: getContext({ localOnly: true })?.contextId,
      payload: {
        prompt: buildSlackThreadParentNotice(record, "reporta progresso.", "Progresso", text),
        source: buildSlackThreadParentSource(record, record.providerThreadId),
        deliveryBarrier: "after_response",
        deliveryBarrierSource: "default",
        _suppressFailureNotice: true,
        _slackThreadLifecycle: {
          eventId: messageId,
          eventType: "thread.report",
          requestId: record.requestId,
          parentSessionKey: record.parentSessionKey,
          childSessionKey: session.sessionKey,
          childSessionName: session.name ?? session.sessionKey,
          providerThreadId: record.providerThreadId,
        },
      },
      options: { messageId },
    },
    dependencies.publishPrompt,
  );
  markThreadParentReturn(record.requestId, dependencies.now?.() ?? Date.now());
  // A report never rewrites the root card: its text goes to the parent and stays in the thread.
  return { record, messageId };
}

/**
 * A parent's instruction waits for the thread's next pause (follow-up). The
 * old default, `after_tool`, steers a working turn: the runtime aborts a turn
 * that is generating, or one whose tool has run for 15 s, and discards it, so
 * every `thread-send` to a busy thread cost the thread its turn. Steering and
 * interrupting stay available as explicit choices.
 */
export const THREAD_SEND_DEFAULT_DELIVERY_BARRIER: DeliveryBarrier = "after_response";

/**
 * The channel-root session sends new instructions to one of its threads. The
 * thread answers inside the Slack thread. New work goes to a new thread
 * (src/sessions/thread-reuse.ts): a closed thread, or one idle for days, takes a
 * message only when the parent says it continues the same objective
 * (`continueRequested`), and then a closed thread reopens. By default
 * the instruction is queued behind the thread's current turn instead of
 * interrupting it; `deliveryBarrier` opts into steering or interrupting.
 */
export async function sendSlackThreadMessage(
  input: {
    parentSession: SessionEntry;
    ref: string;
    message: string;
    /** Who is sending, for turn provenance; defaults to the parent session itself. */
    origin?: SessionRelayOriginContext;
    /** Explicit delivery choice; omitted means the follow-up default. */
    deliveryBarrier?: DeliveryBarrier;
    /** Where `deliveryBarrier` came from; only meaningful with an explicit barrier. */
    deliveryBarrierSource?: DeliveryBarrierSource;
    /** The message continues the thread's own objective: allowed past a close or a long idle. */
    continueRequested?: boolean;
    /**
     * Makes a repeated send safe: the same key for the same thread queues the instruction once. Without it the
     * message content is the key, so retrying the identical command after a timeout cannot double it.
     */
    idempotencyKey?: string;
    /** Epoch ms by which the publish must be done: the caller's remaining budget (see THREAD_SEND_BUDGET_MS). */
    deadlineAt?: number;
  },
  dependencies: SlackThreadLifecycleDependencies = DEFAULT_DEPENDENCIES,
): Promise<SlackThreadSendResult> {
  const text = input.message.trim();
  if (!text) throw new CliExpectedError("Thread message is required", "USAGE_ERROR", 2);
  const parent = input.parentSession;
  if (slackThreadParentSessionKey(parent.sessionKey) !== parent.sessionKey) {
    throw slackThreadError(
      "THREAD_NOT_CHANNEL_ROOT",
      "Only the channel session that owns these threads can send to them; this session is a thread",
    );
  }
  const found = findSlackThreadForParent(parent.sessionKey, input.ref);
  if (!found) {
    throw slackThreadError(
      "THREAD_NOT_FOUND",
      `Slack thread not found for this session: ${input.ref}`,
      `List this session's threads with: ravi sessions threads --all --session ${shellArg(parent.name ?? parent.sessionKey)}`,
    );
  }
  if (
    (found.status !== "open" && found.status !== "closed") ||
    !found.childSessionKey ||
    !found.providerThreadId ||
    !found.threadCanonicalChatId
  ) {
    throw slackThreadError("THREAD_NOT_STARTED", `Slack thread has not started yet: ${found.requestId}`);
  }
  const child = getSession(found.childSessionKey);
  if (!child) {
    throw slackThreadError(
      "THREAD_SESSION_MISSING",
      `Slack thread session not found: ${found.childSessionKey}`,
      "The thread's session no longer exists; start a new thread instead of sending to this one",
    );
  }
  const reuse = decideThreadReuse({
    status: found.status,
    closedAt: found.closedAt,
    lastActivityAt: Math.max(found.updatedAt, child.updatedAt ?? 0),
    continueRequested: Boolean(input.continueRequested),
    now: dependencies.now?.() ?? Date.now(),
  });
  if (!reuse.allowed) {
    const refusal = describeThreadReuseRefusal({
      code: reuse.code,
      idleMs: reuse.idleMs,
      threadRef: found.childSessionName ?? child.name ?? found.requestId,
      title: slackThreadTitle(found),
    });
    throw slackThreadError(reuse.code, refusal.message, refusal.suggestedAction);
  }
  const reopened = reuse.reopens;
  const record = reopened ? reopenSlackThreadLifecycle(found.requestId) : found;
  const parentName = parent.name ?? parent.sessionKey;
  const deliveryBarrier = input.deliveryBarrier ?? THREAD_SEND_DEFAULT_DELIVERY_BARRIER;
  const deliveryBarrierSource: DeliveryBarrierSource = input.deliveryBarrier
    ? (input.deliveryBarrierSource ?? "explicit")
    : "default";
  const explicitKey = input.idempotencyKey?.trim();
  const deduplicatedBy: "key" | "content" = explicitKey ? "key" : "content";
  // The id is what the stream collapses on, so it is derived from what makes the send "the same": the caller's
  // key, or the sender, the barrier and the text. The sender is part of it: two parents never collapse.
  const messageId = `slack-thread-send:${record.requestId}:${createHash("sha256")
    .update(explicitKey ? `key\0${explicitKey}` : `content\0${parent.sessionKey}\0${deliveryBarrier}\0${text}`)
    .digest("hex")
    .slice(0, 32)}`;
  let duplicate = false;
  let confirmedAfterTimeout = false;
  await dependencies.publishPrompt(
    child.name ?? child.sessionKey,
    {
      prompt: `[System] Execute: [from: ${parentName}] ${text}`,
      source: buildSlackThreadChildSource(record, found.threadCanonicalChatId, child.agentId),
      context: buildSlackThreadMessageContext(record, found.threadCanonicalChatId, child.agentId),
      deliveryBarrier,
      deliveryBarrierSource,
      _suppressFailureNotice: true,
      _slackThreadLifecycle: {
        eventId: messageId,
        eventType: "thread.message",
        requestId: record.requestId,
        parentSessionKey: parent.sessionKey,
        childSessionKey: child.sessionKey,
        childSessionName: child.name ?? child.sessionKey,
        providerThreadId: found.providerThreadId,
        reopened,
      },
      _turnOrigin: buildSessionRelayTurnOrigin(
        "execute",
        input.origin ?? { agentId: parent.agentId, sessionKey: parent.sessionKey, sessionName: parent.name },
      ),
    },
    {
      messageId,
      // The id comes from the key or the content: the same command repeated carries it again.
      repeatable: true,
      ...(input.deadlineAt !== undefined ? { deadlineAt: input.deadlineAt } : {}),
      onAck: (ack) => {
        duplicate = ack.duplicate;
        confirmedAfterTimeout = ack.confirmedAfterTimeout === true;
      },
    },
  );
  // Outside `deadlineAt` on purpose: best effort, only on a reopen, after the instruction is already queued. A
  // publish that used most of the budget leaves this the gateway's remaining few seconds; its failure never fails
  // the send.
  if (reopened) await updateSlackThreadCard(record, { status: "reopened" }, dependencies);
  return {
    record,
    reopened,
    continued: reuse.continued,
    messageId,
    duplicate,
    confirmedAfterTimeout,
    deduplicatedBy,
  };
}

/** The root card of a thread reopened by the delivery of a parent's queued instruction. Best effort. */
export async function updateReopenedSlackThreadCard(
  record: SlackThreadLifecycleRecord,
  dependencies: SlackThreadLifecycleDependencies = DEFAULT_DEPENDENCIES,
): Promise<void> {
  await updateSlackThreadCard(record, { status: "reopened" }, dependencies);
}

function closedCardState(note: string | undefined): { status: "closed"; note?: string } {
  return note ? { status: "closed", note } : { status: "closed" };
}

/** The closed projection a revision recorded, or the bare close: never another flow's note. */
function storedClosedCardState(
  requestId: string,
  closeResult: string | null | undefined,
): { status: "closed"; note?: string } {
  try {
    const stored = JSON.parse(readCardState(requestId) ?? "null") as { status?: unknown; note?: unknown } | null;
    if (stored?.status === "closed") return closedCardState(typeof stored.note === "string" ? stored.note : undefined);
  } catch (error) {
    // An unreadable projection falls back to the recorded close result.
    log.warn("Unreadable Slack thread card projection", { requestId, error: errorMessage(error) });
  }
  return closedCardState(closeResult ?? undefined);
}

/**
 * Runtime events that change a root's phase without a provider start or terminal: an interruption ends the turn
 * (presence handles it on its own path), a queued status puts it in line and the dispatcher's dispatch.queued holds
 * a prompt behind a pending start. Each schedules a card refresh.
 */
export function isThreadCardRefreshHint(eventType: string | undefined, status: string | undefined): boolean {
  return (
    eventType === "turn.interrupted" ||
    eventType === "dispatch.queued" ||
    (eventType === "status" && status === "queued")
  );
}

/**
 * Runtime notifications are hints. Read a single fresh snapshot for a batch, including after a missed event.
 * The card shows phases only (queued, starting, running, its own held messages, finished turn, failure);
 * progress (operations, reports) stays inside the thread and never rewrites the root.
 */
export async function refreshSlackThreadCards(
  keys: readonly string[],
  sweep = false,
  dependencies: SlackThreadLifecycleDependencies = DEFAULT_DEPENDENCIES,
  snapshot = requestSessionQueueLiveSnapshot,
  retained = readRetainedStartsForQueue,
): Promise<void> {
  if (!dependencies.publishOutbound) return;
  const now = () => dependencies.now?.() ?? Date.now();
  const due = sweep ? dueCardRevisions(now()) : new Map<string, string>();
  const retries = new Set(due.keys());
  // Due roots first: an ordinary refresh never takes the batch from an owed edit.
  const ids = new Set(sweep ? [...retries, ...listThreadTurnHealthCandidates()] : []);
  for (const key of keys) {
    const record = findSlackThreadLifecycleByChildSession(key);
    if (record?.status === "open") ids.add(record.requestId);
  }
  // A due root this pass cannot project is looked at again later, not on every sweep.
  const skip = (id: string) => {
    const revision = due.get(id);
    if (revision) postponeCardEdit(id, revision, now() + 600_000);
  };
  const candidates = [];
  for (const id of ids) {
    const record = getSlackThreadLifecycle(id);
    if (!record || record.source !== "action" || !record.childSessionKey || !record.childSessionName) {
      if (record) skip(id);
      continue;
    }
    if (record.status === "closed") {
      if (!retries.has(id)) continue;
      await updateSlackThreadCard(record, storedClosedCardState(id, record.closeResult), dependencies);
      continue;
    }
    if (
      record.status !== "open" ||
      isBridgeSessionRef(record.childSessionKey) ||
      isBridgeSessionRef(record.childSessionName) ||
      getSession(record.childSessionKey)?.name !== record.childSessionName
    ) {
      skip(id);
      continue;
    }
    candidates.push({ sessionName: record.childSessionName, key: record.childSessionKey, record, wait: null });
  }
  if (!candidates.length) return;
  const live = await snapshot();
  const saved = retained(now());
  const states = deriveQueueStatesForSessions(candidates, live, saved);
  const completeOrder =
    !!live.live &&
    !live.live.pendingStarts.length &&
    !saved.truncated &&
    saved.coverage.status === "ok" &&
    saved.items.every(
      (item) => item.eligibility !== "claimed" && (item.eligibility !== "eligible" || item.lane !== null),
    );
  for (const { sessionName, key, record } of candidates) {
    try {
      const current = getSlackThreadLifecycle(record.requestId);
      if (
        !current ||
        current.status !== "open" ||
        current.closeSequence !== record.closeSequence ||
        current.childSessionKey !== key ||
        getSession(key)?.name !== sessionName
      )
        continue;
      // The wait rule is the only writer of a wait (reconcileThreadWaitRule). Re-read at the claim itself: a
      // wait that starts while this batch publishes another root must not be overwritten by an open card.
      const waiting = () =>
        readThreadWait({
          requestId: current.requestId,
          childSessionKey: key,
          childSessionName: sessionName,
          now: now(),
        });
      // The wait rule owns this root now: a due revision waits 10 minutes instead of filling every sweep.
      if (waiting()) {
        skip(current.requestId);
        continue;
      }
      // Anchor the turn to the open generation: updated_at also moves when a message arrives or a parent return
      // completes, which would hide a turn already running after a reopen.
      const turn = getLatestSessionTurn(
        key,
        current.closeSequence ? (current.reopenedAt ?? current.updatedAt) : current.createdAt,
      );
      const evidence = turn
        ? (getDb()
            .query(
              "SELECT 1 AS requested FROM session_events WHERE turn_id=? AND +session_key=? AND event_type='adapter.request' LIMIT 1",
            )
            .get(turn.turnId, key) as { requested: number } | null)
        : null;
      const health = getThreadTurnHealth(current.requestId);
      const queue = states.get(sessionName)!;
      // Discard a batch overtaken by a new physical turn or delayed by outbound backpressure.
      if (live.live && (now() - live.live.takenAt > 10_000 || (turn?.startedAt ?? 0) > live.live.takenAt)) {
        // A due root skipped on a stale batch yields its slot for a minute instead of refilling every sweep.
        const revision = due.get(current.requestId);
        if (revision) postponeCardEdit(current.requestId, revision, now() + 60_000);
        continue;
      }
      const activity = threadCardActivity({
        queue,
        completeOrder,
        initial: !current.closeSequence,
        turn: turn ? { ...turn, requested: !!evidence?.requested } : null,
        attention: health?.state === "attention" && health.turnId === turn?.turnId,
      });
      await updateSlackThreadCard(current, { status: "open", activity }, dependencies, () => !waiting());
    } catch (error) {
      log.warn("Failed to reconcile Slack thread card", { requestId: record.requestId, error: errorMessage(error) });
    }
  }
}

/**
 * Re-render the root card of a thread Ravi opened (see thread-card.ts). A
 * thread a person started has their own message as root, which Ravi cannot
 * edit. Best effort: the lifecycle change already happened.
 */
export async function updateSlackThreadCard(
  record: SlackThreadLifecycleRecord,
  state: Omit<SlackThreadCardState, "updatedAt" | "requestedBy">,
  dependencies: SlackThreadLifecycleDependencies,
  /** Re-checked synchronously right before the claim: false leaves the card to its other writer. */
  stillCurrent?: () => boolean,
): Promise<boolean> {
  const publish = dependencies.publishOutbound;
  // Nothing to edit: a thread a person started has no Ravi card. Counts as shown.
  if (!publish || record.source !== "action" || !record.initialPrompt || !record.providerThreadId) return true;
  const pending = listDecisions({ type: "thread", id: record.requestId }, true);
  const pendingAnswer = getDb()
    .query(`SELECT 1 FROM decision_deliveries x JOIN decisions d ON d.id=x.decision_id
    WHERE d.origin_type='thread' AND d.origin_id=? AND x.kind='answer' AND x.status NOT IN ('delivered','superseded') LIMIT 1`)
    .get(record.requestId);
  const status = pending.length ? ("waiting" as const) : state.status;
  const note = pending.some((d) => d.ownerType === "human")
    ? undefined
    : pending.length
      ? `${decisionHeadline(pending[0]!.ask)}${pending.length > 1 ? ` (+${pending.length - 1})` : ""}`
      : pendingAnswer
        ? "Resposta registrada; entrega pendente."
        : state.note;
  const humanDecision = pending.some((decision) => decision.ownerType === "human");
  const activity = status === "open" && !pendingAnswer ? state.activity : undefined;
  const cardKey = threadCardStateKey({
    ...(activity ? { activity: JSON.stringify(activity) } : {}),
    status,
    ...(!pending.length && status === "waiting" && state.waitingOn ? { waitingOn: state.waitingOn } : {}),
    ...(status === "waiting" && !pending.length && state.note?.trim() ? { waitRef: state.note.trim() } : {}),
    decisionIds: pending.map((decision) => `${decision.id}:${decision.revision}`),
    humanDecision,
    pendingAnswer: Boolean(pendingAnswer),
    ...(status === "closed" && note?.trim() ? { closeResult: note.trim() } : {}),
    ...(slackThreadRuntimeLabel(record) ? { runtime: slackThreadRuntimeLabel(record) } : {}),
  });
  const now = dependencies.now?.() ?? Date.now();
  const fresh = getSlackThreadLifecycle(record.requestId);
  if (
    !fresh ||
    fresh.closeSequence !== record.closeSequence ||
    fresh.status !== record.status ||
    (status === "closed") !== (fresh.status === "closed")
  )
    return false;
  // A known place is not its own phase: an order read that times out and comes back must not flap the root.
  const phase = activity?.kind;
  if (stillCurrent && !stillCurrent()) return true;
  let revision: ReturnType<typeof claimCardEdit>;
  try {
    revision = claimCardEdit(fresh, cardKey, phase ?? cardKey, now, JSON.stringify(state), state.status === "waiting");
  } catch (error) {
    // No revision and no job: not shown, so the wait rule restores its key and tries the unchanged wait again.
    log.warn("Failed to claim Slack thread card edit", { requestId: record.requestId, error: errorMessage(error) });
    return false;
  }
  // A refused edit of this same projection still waiting out its backoff is not shown yet.
  if (!revision) return !isCardEditPending(record.requestId, cardKey);
  const job = buildChannelChatActionJob({
    sessionName: record.parentSessionName,
    requestId: `slack-thread-card:${record.requestId}:${randomUUID()}`,
    target: {
      channel: "slack",
      accountId: record.accountId,
      instanceId: record.instanceId,
      chatId: record.platformChatId,
      ...(record.rootCanonicalChatId ? { canonicalChatId: record.rootCanonicalChatId } : {}),
    },
    content: {
      type: "chat_action",
      actionId: "message.edit",
      providerMessageId: record.providerThreadId,
      text: record.initialPrompt,
      threadCardRevision: revision,
      threadCard: {
        status,
        ...(activity ? { activity } : {}),
        // The root may be shared. Only private presentations carry a human question and its controls.
        ...(!pending.length && status === "waiting" && state.waitingOn ? { waitingOn: state.waitingOn } : {}),
        ...(note?.trim() ? { note: note.trim() } : {}),
        updatedAt: Date.now(),
        ...(record.requestedBy ? { requestedBy: record.requestedBy } : {}),
        ...(slackThreadRuntimeLabel(record) ? { runtime: slackThreadRuntimeLabel(record) } : {}),
      },
    },
  });
  try {
    await publish(job);
    // A card rewritten without the wait label shows the wait again on the next reconciliation.
    if (!(status === "waiting" && state.waitingOn) && status !== "closed") forgetThreadWaitCard(record.requestId);
    return true;
  } catch (error) {
    // The claim already set the backoff for this revision: a refused enqueue keeps it, never due at once.
    log.warn("Failed to update Slack thread card", { requestId: record.requestId, error: errorMessage(error) });
    return false;
  }
}

export function slackThreadParentSessionKey(sessionKey: string): string {
  const index = sessionKey.indexOf(":thread:");
  return index === -1 ? sessionKey : sessionKey.slice(0, index);
}

export function splitSlackThreadPlatformChatId(
  platformChatId: string,
): { platformChatId: string; providerThreadId: string } | null {
  const separator = platformChatId.indexOf("#");
  if (separator <= 0) return null;
  const root = platformChatId.slice(0, separator).trim();
  const thread = platformChatId.slice(separator + 1).trim();
  return root && thread ? { platformChatId: root, providerThreadId: thread } : null;
}

/** The agent a thread child runs as: the one asked for with `--agent`, otherwise the parent's. */
export function resolveSlackThreadChildAgent(
  record: Pick<SlackThreadLifecycleRecord, "requestId" | "childAgentId">,
  parent: Pick<SessionEntry, "agentId" | "agentCwd">,
): { agentId: string; agentCwd: string } {
  if (!record.childAgentId) return { agentId: parent.agentId, agentCwd: parent.agentCwd };
  const agent = getAgent(record.childAgentId) ?? loadRouterConfig().agents[record.childAgentId] ?? null;
  if (!agent?.cwd) {
    throw new Error(
      `The agent this thread runs as no longer exists: ${record.childAgentId} (request ${record.requestId}). Open the thread again with an existing agent.`,
    );
  }
  return { agentId: agent.id ?? record.childAgentId, agentCwd: expandHome(agent.cwd) };
}

/**
 * A child materialized after its request (a pending creation reconciled later, after a restart) runs as the agent
 * as it is now. It may never hold a grant the agent did not have when the caller was checked: refuse before any
 * session, chat or attachment is written.
 */
function assertChildAgentWithinRequestCeiling(
  record: Pick<SlackThreadLifecycleRecord, "requestId" | "childAgentId" | "childAgentCeiling">,
  agentId: string,
): void {
  if (!record.childAgentId) return;
  const beyond = threadAgentBeyondSnapshot(record.childAgentCeiling ?? [], agentId);
  if (beyond.length === 0) return;
  const shown = beyond
    .slice(0, 5)
    .map((capability) => `${capability.permission} ${capability.objectType}:${capability.objectId}`)
    .join(", ");
  throw new Error(
    `The agent this thread runs as changed its grants after the request was checked (${shown}): ${record.childAgentId} (request ${record.requestId}). Open the thread again.`,
  );
}

function materializeSlackThreadChild(record: SlackThreadLifecycleRecord): {
  childSessionKey: string;
  childSessionName: string;
  threadCanonicalChatId: string;
  agentId: string;
} {
  if (!record.providerThreadId || !record.initialPrompt) {
    throw new Error(`Slack thread creation is not ready: ${record.requestId}`);
  }
  const parent = getSession(record.parentSessionKey);
  if (!parent) throw new Error(`Slack thread parent session not found: ${record.parentSessionKey}`);
  const childSessionKey = `${parent.sessionKey}:thread:${record.providerThreadId}`;
  const existingChild = getSession(childSessionKey);
  const childSessionName =
    existingChild?.name ??
    ensureUniqueName(generateThreadForkSessionName(parent.name ?? parent.sessionKey, record.providerThreadId));
  const isGroup = !record.platformChatId.startsWith("D");
  // `create-thread --agent`: the child runs as that agent, in that agent's directory, so its instructions, skills,
  // runtime defaults and permissions are the agent's. The request was checked when it was made (the caller sees the
  // agent and holds every capability it has); a removed agent fails here instead of falling back to the parent's.
  const childAgent = resolveSlackThreadChildAgent(record, parent);
  assertChildAgentWithinRequestCeiling(record, childAgent.agentId);
  const child = getOrCreateSession(childSessionKey, childAgent.agentId, childAgent.agentCwd, {
    name: childSessionName,
    chatType: parent.chatType,
    channel: "slack",
    ...(parent.accountId ? { accountId: parent.accountId } : {}),
    ...(isGroup ? { groupId: record.platformChatId } : {}),
    lastChannel: "slack",
    lastAccountId: record.accountId,
    lastTo: record.platformChatId,
    lastThreadId: record.providerThreadId,
    ...(record.modelOverride ? { modelOverride: record.modelOverride } : {}),
    ...(record.providerOverride ? { runtimeProviderOverride: record.providerOverride } : {}),
    ...(record.effortOverride ? { effortOverride: record.effortOverride as SessionEntry["effortOverride"] } : {}),
    ...(record.thinkingLevel ? { thinkingLevel: record.thinkingLevel as SessionEntry["thinkingLevel"] } : {}),
  });
  if (!child.name) updateSessionName(child.sessionKey, childSessionName);
  // Creation-time intent is applied once: a later materialization (reconcile after
  // a restart) must not stamp over values the operator changed on the child since.
  if (record.modelOverride && !child.modelOverride) updateSessionModelOverride(child.sessionKey, record.modelOverride);
  if (record.providerOverride && !child.runtimeProviderOverride)
    updateSessionRuntimeProviderOverride(
      child.sessionKey,
      record.providerOverride as SessionEntry["runtimeProviderOverride"],
    );
  if (record.effortOverride && !child.effortOverride)
    updateSessionEffortOverride(child.sessionKey, record.effortOverride as SessionEntry["effortOverride"]);
  if (record.thinkingLevel && !child.thinkingLevel) updateSessionThinkingLevel(child.sessionKey, record.thinkingLevel);
  updateSessionSource(child.sessionKey, {
    channel: "slack",
    accountId: record.accountId,
    chatId: record.platformChatId,
  });
  updateSessionThreadId(child.sessionKey, record.providerThreadId);

  const threadChat = dbUpsertChat({
    channel: "slack",
    instanceId: record.instanceId,
    platformChatId: `${record.platformChatId}#${record.providerThreadId}`,
    chatType: "thread",
    title: record.platformChatId,
    rawProvenance: {
      source: "ravi.chat_action",
      requestId: record.requestId,
      channelId: record.platformChatId,
      threadTs: record.providerThreadId,
      parentSessionKey: record.parentSessionKey,
    },
  });
  attachChatToSession({
    sessionKey: child.sessionKey,
    chatId: threadChat.id,
    role: "primary",
    attachedByType: "agent",
    attachedById: record.initiatorSessionKey ?? record.parentSessionKey,
    attachedReason: "slack-thread-create-action",
    setOutputTarget: true,
  });
  const context = buildSlackThreadMessageContext(record, threadChat.id, child.agentId);
  updateSessionContext(child.sessionKey, context);
  return {
    childSessionKey: child.sessionKey,
    childSessionName: child.name ?? childSessionName,
    threadCanonicalChatId: threadChat.id,
    agentId: child.agentId,
  };
}

function buildSlackThreadInitialPrompt(
  record: SlackThreadLifecycleRecord,
  materialized: {
    childSessionKey: string;
    childSessionName: string;
    threadCanonicalChatId: string;
    agentId: string;
  },
): Record<string, unknown> {
  const providerThreadId = record.providerThreadId!;
  const initiatingProvenance = record.initiatorContextId
    ? dbGetContext(record.initiatorContextId)?.metadata?.turnProvenance
    : undefined;
  const interactiveStart = Boolean(
    initiatingProvenance &&
      typeof initiatingProvenance === "object" &&
      "origin" in initiatingProvenance &&
      initiatingProvenance.origin === "human",
  );
  return {
    prompt: threadInitialInstruction(record),
    source: buildSlackThreadChildSource(record, materialized.threadCanonicalChatId, materialized.agentId),
    context: buildSlackThreadMessageContext(record, materialized.threadCanonicalChatId, materialized.agentId),
    deliveryBarrier: "after_tool",
    deliveryBarrierSource: "default",
    // Use the persisted initiating turn, not its display name or Slack target.
    // This changes admission only; the child remains an agent bootstrap turn.
    _interactiveStart: interactiveStart,
    _suppressFailureNotice: true,
    _slackThreadLifecycle: {
      eventType: "thread.created",
      source: "ravi.chat_action",
      requestId: record.requestId,
      parentSessionKey: record.parentSessionKey,
      parentSessionName: record.parentSessionName,
      childSessionKey: materialized.childSessionKey,
      childSessionName: materialized.childSessionName,
      providerThreadId,
      modelOverride: record.modelOverride ?? null,
      providerOverride: record.providerOverride ?? null,
      effortOverride: record.effortOverride ?? null,
      thinkingLevel: record.thinkingLevel ?? null,
    },
  };
}

function buildSlackThreadChildSource(
  record: SlackThreadLifecycleRecord,
  threadCanonicalChatId: string,
  agentId: string,
): MessageTarget {
  const providerThreadId = record.providerThreadId!;
  return {
    channel: "slack",
    accountId: record.accountId,
    instanceId: record.instanceId,
    chatId: record.platformChatId,
    canonicalChatId: threadCanonicalChatId,
    threadId: providerThreadId,
    sourceMessageId: providerThreadId,
    actorType: "agent",
    actorAgentId: agentId,
  };
}

/** Parent turns from a thread reply at the channel root, never inside the thread. */
/**
 * Where the parent answers a finished thread: the direct chat that asked for it
 * (a WhatsApp DM, say), or the Slack root when the thread was asked for in Slack.
 * Attention and progress stay in Slack so the phone only hears the result.
 */
export function buildSlackThreadCompletionSource(
  record: SlackThreadLifecycleRecord,
  providerThreadId: string,
): MessageTarget {
  const origin = record.origin;
  if (!origin?.accountId && !origin?.instanceId) return buildSlackThreadParentSource(record, providerThreadId);
  return {
    channel: origin.channel,
    accountId: origin.accountId ?? origin.instanceId!,
    ...(origin.instanceId ? { instanceId: origin.instanceId } : {}),
    chatId: origin.chatId,
    ...(origin.canonicalChatId ? { canonicalChatId: origin.canonicalChatId } : {}),
    ...(origin.sourceMessageId ? { sourceMessageId: origin.sourceMessageId } : {}),
    actorType: "system",
    suppressPresence: true,
  };
}

function buildSlackThreadParentSource(record: SlackThreadLifecycleRecord, providerThreadId?: string): MessageTarget {
  const rootChat =
    (record.rootCanonicalChatId ? dbGetChat(record.rootCanonicalChatId) : null) ??
    dbFindChat({
      channel: "slack",
      instanceId: record.instanceId,
      platformChatId: record.platformChatId,
    });
  return {
    channel: "slack",
    accountId: record.accountId,
    instanceId: record.instanceId,
    chatId: record.platformChatId,
    ...(rootChat ? { canonicalChatId: rootChat.id } : {}),
    ...(providerThreadId ? { sourceMessageId: providerThreadId } : {}),
    actorType: "system",
    suppressPresence: true,
  };
}

function slackThreadLabel(record: SlackThreadLifecycleRecord): string {
  const name = record.childSessionName ?? record.providerThreadId ?? record.requestId;
  const title = slackThreadTitle(record);
  return title ? `"${title}" (${name})` : name;
}

/** The deferred notice body: the thread's own text, with the link to open the thread. */
function withThreadLink(record: SlackThreadLifecycleRecord, text: string): string {
  const link = slackThreadLink(record);
  return link ? `${text}\nLink: ${link}` : text;
}

function buildSlackThreadParentNotice(
  record: SlackThreadLifecycleRecord,
  headline: string,
  label: string,
  body: string,
): string {
  const link = slackThreadLink(record);
  return [
    `[System] Inform: Slack thread ${slackThreadLabel(record)} ${headline}`,
    ...(link ? [`Link: ${link}`] : []),
    `${label}: ${body}`,
  ].join("\n");
}

function buildSlackThreadMessageContext(
  record: SlackThreadLifecycleRecord,
  canonicalChatId: string,
  agentId: string,
): MessageContext {
  const providerThreadId = record.providerThreadId!;
  const isGroup = !record.platformChatId.startsWith("D");
  return {
    channelId: "slack",
    channelName: "Slack",
    accountId: record.accountId,
    instanceId: record.instanceId,
    chatId: record.platformChatId,
    canonicalChatId,
    messageId: providerThreadId,
    senderId: record.parentSessionKey,
    senderName: record.parentSessionName,
    actorType: "agent",
    actorAgentId: agentId,
    isGroup,
    groupId: isGroup ? record.platformChatId : undefined,
    groupName: isGroup ? record.platformChatId : undefined,
    timestamp: record.updatedAt,
  };
}

function buildSlackThreadCreatedEvent(record: SlackThreadLifecycleRecord, agentId: string): Record<string, unknown> {
  return {
    provider: "slack",
    source: "ravi.chat_action",
    eventType: "thread.created",
    requestId: record.requestId,
    accountId: record.accountId,
    instanceId: record.instanceId,
    channelId: record.platformChatId,
    messageTs: record.providerThreadId,
    sourceMessageTs: record.providerThreadId,
    threadTs: record.providerThreadId,
    canonicalChatId: record.threadCanonicalChatId,
    sessionKey: record.childSessionKey,
    sessionName: record.childSessionName,
    agentId,
    parentSessionKey: record.parentSessionKey,
    parentSessionName: record.parentSessionName,
    modelOverride: record.modelOverride ?? null,
    providerOverride: record.providerOverride ?? null,
    effortOverride: record.effortOverride ?? null,
    thinkingLevel: record.thinkingLevel ?? null,
    createdAt: record.promptPublishedAt ?? Date.now(),
  };
}

function buildSlackThreadClosedEvent(record: SlackThreadLifecycleRecord): Record<string, unknown> {
  return {
    provider: "slack",
    source: "ravi.session_action",
    eventType: "thread.closed",
    requestId: record.requestId,
    eventId: record.parentEventId ?? `slack-thread-close:${record.requestId}:${record.closeSequence}`,
    accountId: record.accountId,
    instanceId: record.instanceId,
    channelId: record.platformChatId,
    threadTs: record.providerThreadId,
    parentSessionKey: record.parentSessionKey,
    parentSessionName: record.parentSessionName,
    childSessionKey: record.childSessionKey,
    childSessionName: record.childSessionName,
    result: record.closeResult ?? null,
    notifyParent: record.parentReturnRequested,
    closeSequence: record.closeSequence,
    closedAt: record.closedAt,
  };
}

/**
 * A session-prompt publish failure that proves nothing was sent: `PROMPT_PUBLISH_TIMEOUT` with `mayHaveRun` false
 * (connect, infrastructure or budget phase). Read by shape, not by class: tests replace the session-stream module.
 */
function publishNeverSent(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const shape = error as Error & { code?: unknown; mayHaveRun?: unknown };
  return shape.code === "PROMPT_PUBLISH_TIMEOUT" && shape.mayHaveRun === false;
}

function stringField(record: Record<string, unknown>, field: string): string | undefined {
  const value = record[field];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function resolveChannelLifecyclePrincipal(
  action: ChannelTurnAction,
  sessionKey?: string,
  fallbackAgentId?: string,
): RuntimeTurnOriginPrincipal {
  const agentId = (sessionKey ? getSession(sessionKey)?.agentId : undefined) ?? fallbackAgentId;
  return agentId ? { type: "agent", id: agentId } : { type: "automation", id: `channels:${action}` };
}

/**
 * Slack adapter for the channel-free handoff reconciler: the parent session is
 * reminded through the same internal turn a thread report uses, listing every
 * open handoff of that parent (never just the one that crossed 15 min).
 */
export function createSlackThreadHandoffParentNotifier(
  dependencies: SlackThreadLifecycleDependencies = DEFAULT_DEPENDENCIES,
): NonNullable<HandoffDeliveryPorts["notifyParent"]> {
  return async ({ parentSessionKey, due, open, now }) => {
    // One turn per parent: it lists every open handoff; the source is the oldest due thread.
    const handoff = due[0];
    if (!handoff) return false;
    const record = findSlackThreadLifecycleByChildSession(handoff.childSessionKey);
    const parent = getSession(parentSessionKey);
    if (!record?.providerThreadId || !parent) return false;
    // A reminder names what is new to the parent: the waits due now and the ones it was never reminded of. The
    // waits it was already reminded of, unchanged, are only counted: repeating them every time is what made a list
    // of ~60 waits come back with every reminder (11/12).
    // The core records exactly these as reminded once the reminder is confirmed (handoffsNewToParent).
    const fresh = handoffsNewToParent(due, open);
    const alreadyTold = open.length - fresh.length;
    const lines = fresh.map((h) => describeHandoff(h, sessionDisplayName(h.childSessionKey), now));
    if (alreadyTold > 0)
      lines.push(
        `(+${alreadyTold} ${alreadyTold === 1 ? "espera aberta já lembrada, sem mudança" : "esperas abertas já lembradas, sem mudança"}: ravi sessions handoffs)`,
      );
    const messageId = `handoff-reminder:${handoff.id}`;
    try {
      await publishChannelSessionPrompt(
        {
          sessionName: parent.name ?? parent.sessionKey,
          action: "session.return",
          principal: resolveChannelLifecyclePrincipal("session.return", handoff.childSessionKey),
          callerContextId: handoff.callerContextId ?? undefined,
          payload: {
            prompt: buildSlackThreadParentNotice(
              record,
              "espera por você há mais de 15 min.",
              "Handoffs abertos (feche agindo na thread, ou com ravi sessions handoff-ack <id>)",
              `\n${lines.join("\n")}`,
            ),
            source: buildSlackThreadParentSource(record, record.providerThreadId),
            deliveryBarrier: "after_response",
            deliveryBarrierSource: "default",
            _suppressFailureNotice: true,
            _slackThreadLifecycle: {
              eventId: messageId,
              eventType: "thread.handoff_reminder",
              requestId: record.requestId,
              parentSessionKey: record.parentSessionKey,
              childSessionKey: handoff.childSessionKey,
              childSessionName: record.childSessionName,
              providerThreadId: record.providerThreadId,
            },
          },
          options: { messageId },
        },
        dependencies.publishPrompt,
      );
    } catch (error) {
      // Only a failure that proves nothing was sent (the typed publish failure of a step before the publish, or
      // of a budget spent before the first attempt) is a certain non-delivery, retried on the next tick. Anything
      // else may have reached the parent (an ack lost after the stream stored the prompt, then a closed connection
      // on the retry; #1448 review B4): a reminder of unknown outcome, never resent and never escalated.
      if (publishNeverSent(error)) throw error;
      throw new HandoffDeliveryUncertain(errorMessage(error));
    }
    return true;
  };
}

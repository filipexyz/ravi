import { acceptSlackThreadRoot } from "../../channels/slack/thread-root.js";
import { ROOT_ISSUES, describeRootIssue } from "../../threads/root-outcome.js";
import { isWorkPaused } from "../../runtime/work-pause.js";
import { threadAgentWithinCaller } from "../../permissions/source/thread-agent.js";
import { isOwnersDirectChat, resolveConnectorTurn } from "../../link/connector-turn.js";
import { dmContactForChat } from "../../knowledge/contacts.js";
import { readOwnerPresence, type OwnerReading } from "../../permissions/source/no-owner.js";
import { errorDiagnostic } from "../../utils/error-diagnostic.js";
import { isSlackMessageTs } from "../../channels/slack/chat-action-target.js";
import { findChannelOutboundPlatformMessageIdByCanonicalMessageId } from "../../channels/outbound-receipts.js";
import { logger } from "../../utils/logger.js";
/**
 * Session Commands - manage agent sessions
 */

import "reflect-metadata";
import {
  isBridgeSessionTarget,
  isListableSessionRef,
  listSessions,
  getSessionsByAgent,
  getSession,
  resolveSession,
  findSessionByChatId,
} from "../session-targets.js";
import { findOpenAskGrant, recordAskGrant, revokeAskGrant } from "../../sessions/ask-grants.js";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { Group, Command, CommandAccess, CliOnly, Arg, Option } from "../decorators.js";
import {
  CONTRACT_EXIT_USAGE,
  ContractError,
  contractDryRun,
  contractFail,
  mapExecutionErrorToContractError,
  pickFields,
  projectRuntimeUpdateAxisValue,
} from "../agent-contract.js";
import { fail, getContext } from "../context.js";
import {
  dbDeleteObserverRule,
  dbListObserverRules,
  dbUpsertObserverRule,
  ensureObserverBindingsForSession,
  liveReceiverSourceRefusal,
} from "../../runtime/observation-plane.js";
import {
  DEFAULT_ALERT_CONDITIONS,
  OBSERVATION_CONDITIONS,
  parseObservationConditions,
} from "../../runtime/observation-conditions.js";
import { isTriggerOwnSessionKey, triggerOfSessionKey } from "../../triggers/authority.js";
import { buildCliOffsetPagination, paginateCliItems } from "../pagination.js";
import {
  agentSessionRematerializeReportSchema,
  commandEnvelopeReturnSchema,
  declareCommandReturns,
  pagedItemsReturnSchema,
  sessionGoalReturnSchema,
  sessionRecapReturnSchema,
} from "./operational-return-schemas.js";
import { buildSessionRecap, formatSessionRecap, parseSessionRecapTailCount } from "../../sessions/recap.js";
import {
  CLONE_SEED_UNCONFIRMED_TEXT,
  parseSessionCloneMessages,
  runSessionClone,
  SESSION_CLONE_DEFAULT_MESSAGES,
  SESSION_CLONE_MAX_MESSAGES,
  SessionCloneError,
  type SessionCloneDeps,
  type SessionClonePlan,
} from "../../sessions/clone.js";
import { ensureSessionCloneProvisioners } from "../../channels/session-clone-provisioners.js";
import { nats } from "../../nats.js";
import { SESSION_MODEL_CHANGED_TOPIC, type SessionModelChangedEvent } from "../../session-control.js";
import { publishSessionPrompt } from "../../omni/session-stream.js";
import {
  isPromptPublishTimeout,
  THREAD_SEND_BUDGET_MS,
  threadSendPublishTimeoutError,
} from "../../sessions/thread-send-timeout.js";
import {
  DEFAULT_DELIVERY_BARRIER,
  DELIVERY_BARRIER_VALUES,
  normalizeDeliveryBarrier,
  type DeliveryBarrier,
  type DeliveryBarrierSource,
} from "../../delivery-barriers.js";
import {
  getSessionAdapterDebugSnapshot,
  listSessionAdapters,
  type SessionAdapterDebugSnapshot,
  type SessionAdapterRecord,
} from "../../adapters/index.js";
import {
  applySessionRuntimeConfigAtomically,
  deleteSession,
  resetSession,
  getOrCreateSession,
  getSessionByName,
  isReservedSessionKey,
  updateSessionDisplayName,
  renameSessionName,
  updateSessionModelOverride,
  updateSessionEffortOverride,
  updateSessionThinkingLevel,
  updateSessionRuntimeProviderOverride,
  clearProviderSessionForConfigChange,
  setSessionEphemeral,
  extendSession,
  makeSessionPermanent,
  attachChatToSession,
  findSessionByAttachedChat,
  describeSessionChatAssociation,
  detachChatFromSession,
  getSessionTurnUsageSummary,
  listSessionSubscriptions,
  SessionAttachConflictError,
} from "../../router/sessions.js";
import { deriveSourceFromSessionKey } from "../../router/session-key.js";
import { loadRouterConfig, expandHome, getAgent, updateAgent } from "../../router/index.js";
import {
  describeSessionAgentDefaultDiff,
  rematerializeSessionToAgentRuntime,
  resolveAgentRuntimeDefaultProvider,
  findSessionsStrandedByAgentDefaults,
  syncAgentSessionsToAgentRuntime,
} from "../../runtime/agent-session-runtime-sync.js";
import {
  DEFAULT_RUNTIME_PROVIDER_ID,
  createRuntimeProvider,
  listRegisteredRuntimeProviderIds,
} from "../../runtime/provider-registry.js";
import { validateRuntimeModelSelector } from "../../runtime/model-validation.js";
import {
  applySessionRuntimeUpdate,
  parseSessionRuntimeUpdateAxes,
  SessionRuntimeUpdateError,
} from "../../runtime/session-runtime-update.js";
import { DEFAULT_RUNTIME_PROBE_TIMEOUT_MS, type RuntimeProbeResult } from "../../runtime/runtime-probe.js";
import { getRuntimeModelPreset } from "../../runtime/model-preset-store.js";
import { enforceCliCommandAccess, listCliCommandAccessCandidates } from "../command-access.js";
import { askSnapshotSource } from "../../permissions/source/snapshot-ask.js";
import {
  decisionHeadline,
  decisionWaitQuestion,
  splitDecisionOptions,
  type DecisionChoice,
} from "../../decisions/question.js";
import {
  recordDecisionWait,
  DecisionWaitNotRecorded,
  assertRedundantDecisionWait,
  resolveDecisionWaitRef,
  assertDecisionWaitOwner,
  isDecisionOwnerRefusal,
} from "../../decisions/service.js";
import { DecisionError } from "../../decisions/model.js";
import { redactText } from "../../session-trace/session-trace-db.js";
import { CliExpectedError } from "../expected-error.js";
import { resolveEffectiveSessionRuntime } from "../../runtime/runtime-selection.js";
import type {
  ChannelContext,
  MessageTarget,
  ResponseMessage,
  SessionRelayAction,
} from "../../runtime/message-types.js";
import { buildRuntimeCallerPrincipal, buildSessionRelayTurnOrigin } from "../../runtime/turn-origin.js";
import { formatTurnActingFor, readTurnActingFor } from "../../runtime/turn-acting-for.js";
import type { RuntimeTurnOriginPrincipal } from "../../runtime/message-types.js";
import { buildSessionCloneSeedTurn } from "../../sessions/clone-seed-turn.js";
import { toPersistedChannelContext } from "../../channels/context.js";
import {
  CHAT_ACTION_DESCRIPTORS,
  resolveChatActionAvailability,
  unavailableChatActionWithoutSurface,
  type ChannelChatActionContent,
  type ChatActionAvailability,
  type ChatActionId,
  type ChatActionSurface,
} from "../../channels/chat-actions.js";
import { nativeChannelCredentialConfigured } from "../../channels/account-resolution.js";
import { overlayMediaSendAvailability, resolveRuntimeMediaSendCapabilities } from "../media-send-access.js";
import { buildChannelChatActionJob } from "../../channels/outbound-stream.js";
import {
  getChannelOutboundPublishJob,
  publishChannelOutboundJobDurably,
} from "../../channels/outbound-publish-outbox.js";
import { resolveRouteSeededSlackChat } from "../../channels/slack/route-seeded-chat.js";
import { buildThreadFromContext, THREAD_SEND_DEDUPE_WINDOW_SECONDS } from "../../sessions/thread-reuse.js";
import {
  findRecentSlackThreadRequest,
  findSlackThreadLifecycleByChildSession,
  findSlackThreadLifecycleByChildRef,
  getSlackThreadLifecycle,
  type SlackThreadOrigin,
} from "../../channels/slack/thread-lifecycle-store.js";
import {
  SLACK_THREAD_REPLAY_WINDOW_MS,
  slackThreadRequestIdForKey,
  slackThreadRequestMatches,
  type SlackThreadRequestIdentity,
} from "../../channels/slack/thread-request-identity.js";
import {
  closeSlackThread,
  closeSlackThreadRecord,
  type CloseSlackThreadResult,
  listSlackThreadsForSession,
  readSlackThreadCompletionDelivery,
  reportSlackThreadProgress,
  findSlackThreadForParent,
  sendSlackThreadMessage,
  slackThreadError,
  slackThreadParentSessionKey,
  slackThreadTitle,
  splitSlackThreadPlatformChatId,
  summarizeSlackThread,
} from "../../channels/slack/thread-lifecycle.js";
import { THREAD_WAIT_KINDS } from "../../threads/wait.js";
import {
  deriveQueueStatesForSessions,
  markQueueUnknownWhenRetainedIncomplete,
  readRetainedStartsForQueue,
  readSessionQueue,
  requestSessionQueueLiveSnapshot,
} from "../../runtime/session-queue-read.js";
import {
  deriveSessionQueueState,
  describeSessionQueueState,
  indexSessionQueueSources,
  isQuietSessionQueueState,
  sortSessionQueueStates,
  type SessionQueueState,
} from "../../runtime/session-queue-state.js";
import { resolveSlackThreadRequester } from "../../channels/slack/thread-requester.js";
import {
  closeChildRun,
  findChildRunByChildSession,
  reportChildRunProgress,
  type AutomationChildRun,
} from "../../automation/child-runs.js";
import { configureSlackThreadRuntime } from "../../channels/slack/thread-runtime.js";
import { decodeLiteralLineBreaks } from "../../channels/slack/thread-text.js";
import { assessSessionThreadIdentity } from "../../router/thread-identity.js";
import { listStickers, stickerAllowedForAgent, stickerAllowedOnChannel } from "../../stickers/catalog.js";
import { revokeAgentRuntimeContextsForSession } from "../../runtime/context-registry.js";
import {
  getDb,
  dbFindAgentChatMessageByRef,
  dbFindChat,
  dbFindChatByRef,
  dbGetAgentChatActionCounts,
  dbGetChat,
  dbGetMessageMeta,
  dbListAgentChatMessagesPage,
  dbListContexts,
  dbListMessageMetaByChatId,
  dbUpsertChat,
  type ChatMessageRecord,
  type ChatMessageWithSortKey,
  type ContextCapability,
  type ContextRecord,
} from "../../router/router-db.js";
import type { SessionEntry } from "../../router/types.js";
import { RUNTIME_EFFORT_LEVELS, formatRuntimeEffortLevels, parseRuntimeEffort } from "../../runtime/effort.js";
import { getSessionsSendRuntimeMismatchWarning, inspectCliRuntimeTarget } from "../runtime-target.js";
import {
  buildSessionSendPrompt,
  isCliWaitDestination,
  omitSkillVisibilityFromSessionJson,
  resolveCliSessionBootstrapEffort,
  snapshotTranscriptCursor,
  waitForThisTurnAssistantText,
} from "../session-cli-surface.js";
import {
  createSessionSendWaitState,
  isSessionSendWaitTerminal,
  noteSessionSendWaitRuntimeEvent,
} from "../session-send-wait.js";
import type { RuntimeProviderId } from "../../runtime/types.js";
import { operatorRuntimeFailureDetail } from "../../runtime/public-failure.js";
import { locateRuntimeTranscript } from "../../transcripts.js";
import {
  countHistory,
  countHistoryByChatIds,
  getRecentHistory,
  getRecentHistoryByChatIds,
  getRecentProviderSessionHistory,
  type Message,
} from "../../db.js";
import {
  buildOverlaySessionWorkspaceTimeline,
  mergeOverlaySessionWorkspaceMessages,
  parseOverlayTimestamp,
  type OverlaySessionWorkspaceMessage,
} from "../../whatsapp-overlay/model.js";
import { getRuntimeLiveStateForSession } from "../../runtime/live-state.js";
import { buildRuntimeSessionVisibilityPayload } from "../../runtime/session-visibility.js";
import { getSessionGoal, type SessionGoal } from "../../runtime/session-goals.js";
import type { RuntimeControlRequest, RuntimeControlResult } from "../../runtime/types.js";
import {
  getScopeContext,
  isScopeEnforced,
  canAccessSession,
  canModifySession,
  canAccessResource,
  canViewAgent,
  filterAccessibleSessions,
  isLocalOperatorScope,
  type ScopeContext,
} from "../../permissions/scope.js";
import { materializeSubjectCapabilities } from "../../permissions/provider-runtime.js";
import { formatInspectionSection, printInspectionBlock, printInspectionField } from "../inspection-output.js";
import { isActorBreakGlassLimitedContext, isRelayHeldBelowAgent } from "../../permissions/source/hold.js";
import { requestReply } from "../../utils/request-reply.js";
import { parseSessionTraceTime, querySessionTrace, type SessionTraceQueryResult } from "../../session-trace/query.js";
import { explainSessionTrace, type SessionTraceExplanation } from "../../session-trace/explain.js";
import { buildCliInvocationMetadata, hashForAudit, type CliInvocationMetadata } from "../provenance.js";
import { canonicalAssetIdsForTag } from "../../tags/helpers.js";
import { searchTagBindingsForSelector } from "../../tags/service.js";
import type { TagBinding } from "../../tags/types.js";
import {
  acknowledgeChildHandoffs,
  acknowledgeHandoffById,
  declareHandoff,
  HANDOFF_KINDS_ANSWERED_BY_MESSAGE,
  listOpenHandoffs,
  newHandoffId,
  sessionDisplayName,
} from "../../handoffs/service.js";
import { HANDOFF_KINDS, type Handoff, isHandoffKind, listHandoffs } from "../../handoffs/store.js";
import { dbListTriggers } from "../../triggers/triggers-db.js";
import {
  buildReviewerBrief,
  decideReviewDispatch,
  followsPullRequest,
  formatPullRequestHandoffRef,
  replayedReviewDecision,
  isFullSha,
  parsePullRequestRef,
  pickReviewerAgent,
  pullRequestFollowedHere,
  readPullClosure,
  readReviewEvidence,
  readReviewRisk,
  REVIEW_LENSES,
  reviewAutoDispatchEnabled,
  reviewGateCheckName,
  reviewGithubRead,
  reviewMergeReportProblem,
  reviewThreadKey,
  type ReviewLens,
  type ReviewTarget,
} from "../../handoffs/review-dispatch.js";
import { describeHandoff } from "../../handoffs/reconcile.js";
import { isRuntimeReviewRecord, reviewFallbackKey } from "../../handoffs/review-liveness.js";
import {
  pickConfiguredReviewerRuntime,
  readReviewHealth,
  readReviewRuntimeConfig,
} from "../../handoffs/review-runtime.js";
import {
  buildThreadHandoffPrompt,
  markThreadHandoffDelivered,
  markThreadHandoffFailed,
  parseThreadPointer,
  prepareThreadHandoff,
  type PreparedThreadHandoff,
  type ThreadActor,
} from "../../threads/index.js";
import type {
  JsonValue,
  SessionEventRecord,
  SessionTraceBlobRecord,
  SessionTurnRecord,
} from "../../session-trace/types.js";

const SEND_TIMEOUT_MS = 120000; // 2 minutes
const SLACK_THREAD_THINKING_LEVELS = ["off", "normal", "verbose"] as const;
const SLACK_THREAD_IDEMPOTENCY_KEY_MAX_LENGTH = 200;
const MESSAGE_DELETE_TOPIC = "ravi.outbound.message.delete";
const MESSAGE_DELETE_TIMEOUT_MS = 15000;
const MESSAGE_EDIT_TOPIC = "ravi.outbound.message.edit";
const MESSAGE_EDIT_TIMEOUT_MS = 15000;
const SESSION_DB_META = {
  source: "session-db",
  freshness: "persisted",
} as const;
const RUNTIME_SNAPSHOT_META = {
  source: "runtime-snapshot",
  freshness: "persisted",
} as const;
const CONTEXT_DB_META = {
  source: "context-db",
  freshness: "persisted",
} as const;
const ADAPTER_DB_META = {
  source: "adapter-db",
  freshness: "persisted",
} as const;
const SESSION_KEY_META = {
  source: "resolver",
  freshness: "derived-now",
  via: "session-key",
} as const;
const NEXT_COMMANDS_META = {
  source: "derived",
  freshness: "derived-now",
  via: "session-inspect",
} as const;
const runtimeEffortReturnSchema = z.enum(RUNTIME_EFFORT_LEVELS);
const sessionEffortSourceReturnSchema = z.enum([
  "session_override",
  "agent_default",
  "global_default",
  "runtime_default",
]);
const sessionRuntimeOptionsReturnSchema = z.object({
  provider: z.object({
    value: z.string(),
    source: z.string(),
  }),
  model: z.object({
    value: z.string().nullable(),
    source: z.string().nullable(),
  }),
  effort: z.object({
    value: runtimeEffortReturnSchema,
    source: sessionEffortSourceReturnSchema,
  }),
  thinking: z.object({
    value: z.string().nullable(),
    source: z.string().nullable(),
  }),
});
const sessionMutationSnapshotReturnSchema = z.object({
  sessionKey: z.string(),
  name: z.string().optional(),
  label: z.string(),
  agentId: z.string(),
  effectiveProvider: z.string(),
  providerSource: z.string(),
  effectiveModel: z.string().nullable(),
  modelSource: z.string().nullable(),
  modelPresetId: z.string().nullable(),
  modelPresetVersion: z.number().nullable(),
  modelError: z.string().nullable(),
  modelOverride: z.string().optional(),
  effortOverride: runtimeEffortReturnSchema.optional(),
  ephemeral: z.boolean(),
  expiresAt: z.number().nullable(),
  runtimeOptions: sessionRuntimeOptionsReturnSchema,
});
export const sessionSetEffortReturnSchema = z.object({
  action: z.literal("set-effort"),
  changed: z.boolean(),
  sessionKey: z.string(),
  sessionName: z.string().nullable(),
  before: sessionMutationSnapshotReturnSchema,
  after: sessionMutationSnapshotReturnSchema.nullable(),
  effortOverride: runtimeEffortReturnSchema.nullable(),
  effectiveEffort: runtimeEffortReturnSchema,
  effectiveEffortSource: sessionEffortSourceReturnSchema,
  appliesOn: z.literal("next-turn-runtime-restart"),
});
const sessionAgentDefaultDiffReturnSchema = {
  agentDefaultDiffers: z.boolean().optional(),
  agentDefaultProvider: z.string().nullable().optional(),
  agentDefaultModel: z.string().nullable().optional(),
  hint: z.string().nullable().optional(),
  propagateCommand: z.string().nullable().optional(),
  propagated: z.boolean().optional(),
  rematerializedSessions: z.array(agentSessionRematerializeReportSchema).optional(),
};
export const sessionSetProviderReturnSchema = z.object({
  action: z.literal("set-provider"),
  changed: z.boolean(),
  sessionKey: z.string(),
  sessionName: z.string().nullable(),
  before: sessionMutationSnapshotReturnSchema,
  after: sessionMutationSnapshotReturnSchema.nullable(),
  runtimeProviderOverride: z.string().nullable(),
  effectiveProvider: z.string(),
  providerSource: z.string(),
  appliesOn: z.literal("next-turn-runtime-restart"),
  ...sessionAgentDefaultDiffReturnSchema,
});
export const sessionSetModelReturnSchema = z.object({
  action: z.literal("set-model"),
  changed: z.boolean(),
  sessionKey: z.string(),
  sessionName: z.string().nullable(),
  before: sessionMutationSnapshotReturnSchema,
  after: sessionMutationSnapshotReturnSchema.nullable(),
  modelOverride: z.string().nullable(),
  effectiveModel: z.string(),
  event: z.object({}).passthrough().optional(),
  notification: z.object({}).passthrough().optional(),
  ...sessionAgentDefaultDiffReturnSchema,
});
const sessionRuntimeConfigSnapshotReturnSchema = z
  .object({
    runtimeProviderOverride: z.string().nullable(),
    modelOverride: z.string().nullable(),
    effortOverride: z.string().nullable(),
    thinkingLevel: z.string().nullable(),
  })
  .strict();
const sessionRuntimeProbeReturnSchema = z
  .object({
    ok: z.boolean(),
    provider: z.string(),
    model: z.string(),
    effort: z.string().optional(),
    thinking: z.string().optional(),
    durationMs: z.number(),
    credentialId: z.string().optional(),
    credentialLabel: z.string().optional(),
    error: z.string().optional(),
    timedOut: z.boolean().optional(),
  })
  .strict();
export const sessionRuntimeUpdateReturnSchema = z
  .object({
    action: z.literal("update"),
    session: z.object({ sessionKey: z.string(), sessionName: z.string().nullable() }).strict(),
    changed: z
      .object({ provider: z.boolean(), model: z.boolean(), effort: z.boolean(), thinking: z.boolean() })
      .strict(),
    before: sessionRuntimeConfigSnapshotReturnSchema,
    after: sessionRuntimeConfigSnapshotReturnSchema,
    effective: z
      .object({
        provider: z.string(),
        model: z.string().nullable(),
        effort: z.string().nullable(),
        thinking: z.string().nullable(),
      })
      .strict(),
    /** Null when --skip-probe applied the change without proof. */
    probe: sessionRuntimeProbeReturnSchema.nullable(),
    rolledBack: z.boolean(),
    /** A concurrent update replaced this configuration while the probe ran. */
    superseded: z.boolean(),
    clearedProviderSession: z.boolean(),
    rematerializedToAgentRuntime: z.boolean(),
    notification: z
      .object({ topic: z.string(), delivered: z.boolean(), error: z.string().nullable() })
      .strict()
      .optional(),
    appliesOn: z.literal("next-turn-runtime-restart"),
  })
  .strict();
const sessionCommandTargetReturnSchema = z
  .object({
    sessionKey: z.string(),
    name: z.string().optional(),
    label: z.string(),
    agentId: z.string(),
  })
  .passthrough();
const sessionSendReturnSchema = z
  .object({
    action: z.literal("send"),
    mode: z.enum(["fire-and-forget", "wait"]),
    published: z.boolean(),
    createdSession: z.boolean(),
    session: sessionCommandTargetReturnSchema,
    promptLength: z.number().int().nonnegative(),
    delivery: z.object({}).passthrough(),
    thread: z.object({}).passthrough().nullable(),
    response: z
      .object({
        length: z.number().int().nonnegative(),
        text: z.string(),
      })
      .optional(),
  })
  .passthrough();
const normalizedSessionMessageReturnSchema = z
  .object({
    role: z.enum(["user", "assistant"]),
    text: z.string(),
    time: z.string(),
  })
  .passthrough();
const workspaceSessionMessageReturnSchema = z
  .object({
    id: z.string(),
    role: z.string(),
    content: z.string(),
    createdAt: z.number(),
    source: z.string(),
  })
  .passthrough();
const sessionReadHistoryReturnSchema = z
  .object({
    session: sessionCommandTargetReturnSchema,
    transcript: z
      .object({
        available: z.boolean(),
      })
      .passthrough(),
    messages: z.array(z.union([normalizedSessionMessageReturnSchema, workspaceSessionMessageReturnSchema])),
    totalMessages: z.number().int().nonnegative().optional(),
    count: z.number().int().nonnegative().optional(),
  })
  .passthrough();
const sessionReadMessageReturnSchema = z
  .object({
    ok: z.boolean(),
    messageId: z.string().optional(),
    error: z.string().optional(),
    meta: z.unknown().optional(),
  })
  .passthrough();
const sessionReadReturnSchema = z.union([sessionReadHistoryReturnSchema, sessionReadMessageReturnSchema]);
/** What `ravi sessions clone --execute` prints without `--json`. */
export function sessionCloneSummaryLines(plan: SessionClonePlan): string[] {
  const lines = [`Cloned ${plan.origin.sessionName} → ${plan.clone?.sessionName} (chat ${plan.clone?.chatId})`];
  if (plan.clone && !plan.clone.seedDelivered) lines.push(`  context: ${CLONE_SEED_UNCONFIRMED_TEXT}`);
  else lines.push(`  context: ${plan.seed.messages} messages${plan.seed.redacted ? ", secrets masked" : ""}`);
  if (plan.clone?.inviteFailed) lines.push("  invite: failed (add the people to the chat by hand)");
  return lines;
}

/** `sessions clone`: the plan (dry-run) or what was created. */
export const sessionCloneReturnSchema = z
  .object({
    status: z.enum(["planned", "cloned"]),
    name: z.string(),
    origin: z.object({ sessionKey: z.string(), sessionName: z.string(), channel: z.string() }).strict(),
    agentId: z.string(),
    seed: z.object({ messages: z.number(), redacted: z.boolean(), truncated: z.boolean() }).strict(),
    clone: z
      .object({
        chatId: z.string(),
        sessionKey: z.string(),
        sessionName: z.string(),
        invited: z.number(),
        inviteFailed: z.boolean(),
        seedDelivered: z.boolean(),
      })
      .strict()
      .nullable(),
  })
  .strict();

/**
 * Where a reviewer's thread starts: never as the parent agent with its orchestration instructions, where reviewers
 * read themselves as the orchestrator and stopped (#1205, #1209). As the configured reviewer agent when it exists and
 * the author may run a thread as it (`--agent`), otherwise a clean context. Every review thread the runtime opens uses
 * it: the single review, each lens of a high-risk review and the fallback.
 */
function reviewerThreadOptions(): { childAgent: string } | { cleanContext: true } {
  const picked = pickReviewerAgent((agentId) => {
    if (!(getAgent(agentId) ?? loadRouterConfig().agents[agentId])) return false;
    return threadChildAgentRefusal(agentId, getScopeContext()) === null;
  });
  return "agentId" in picked ? { childAgent: picked.agentId } : { cleanContext: true };
}

/**
 * Validates `--agent`. The child runs as that agent, with its workspace, skills, runtime defaults, identity and
 * permissions, so opening it must never widen the caller's power: the caller must see and be able to change the agent
 * (`modify agent:X`) and already hold every capability it has, and a turn held below its agent (a limited person, a
 * held relay) is refused.
 */
function resolveThreadChildAgent(childAgent: string | undefined, scopeCtx: ScopeContext): string | undefined {
  const agentId = childAgent?.trim();
  if (!agentId) return undefined;
  const agent = getAgent(agentId) ?? loadRouterConfig().agents[agentId] ?? null;
  // An agent this session cannot see answers exactly like an absent one: the refusal must not tell it exists.
  if (!agent?.cwd || (isScopeEnforced(scopeCtx) && !canViewAgent(scopeCtx, agentId))) {
    throw slackThreadError(
      "THREAD_AGENT_NOT_FOUND",
      `--agent: agent not found: ${agentId}`,
      "List the agents with: ravi agents list",
    );
  }
  const refusal = threadChildAgentRefusal(agentId, scopeCtx);
  if (refusal) throw slackThreadError(refusal.code, refusal.message, refusal.next);
  return agent.id ?? agentId;
}

/** Why this caller may not open a thread that runs as that agent, or null when it may. */
function threadChildAgentRefusal(
  agentId: string,
  scopeCtx: ScopeContext | undefined,
): { code: "THREAD_AGENT_NOT_ALLOWED" | "THREAD_AGENT_EXCEEDS_CALLER"; message: string; next: string } | null {
  if (!scopeCtx) return null;
  const context = scopeCtx.context;
  if (isActorBreakGlassLimitedContext(context) || isRelayHeldBelowAgent(context?.metadata)) {
    return {
      code: "THREAD_AGENT_NOT_ALLOWED",
      message: `--agent: this turn is held below its agent (a person without operator power), so it cannot open a thread as another agent (${agentId})`,
      next: "Ask the operator to open the thread, or open it without --agent",
    };
  }
  if (isScopeEnforced(scopeCtx)) {
    const access = threadChildAgentAccessRefusal(agentId, scopeCtx);
    if (access) return access;
  }
  // The ceiling applies to every caller but the verified local operator (the operator's terminal: no agent, no
  // context, operator authority), `admin:system:*` included: an admin turn with a narrow deny
  // (`deny_execute:executable:git`) must not get, through a thread, an agent without it. A caller named only by its
  // agent (no context) is compared with that agent's capabilities; with neither, nothing covers the agent.
  if (isLocalOperatorScope(scopeCtx) && !isScopeEnforced(scopeCtx)) return null;
  const callerCapabilities =
    context?.capabilities ?? (scopeCtx.agentId ? materializeSubjectCapabilities("agent", scopeCtx.agentId) : []);
  const { within, missing } = threadAgentWithinCaller(callerCapabilities, agentId);
  if (!within) {
    const shown = missing
      .slice(0, 5)
      .map((capability) => `${capability.permission} ${capability.objectType}:${capability.objectId}`)
      .join(", ");
    const more = missing.length > 5 ? ` and ${missing.length - 5} more` : "";
    return {
      code: "THREAD_AGENT_EXCEEDS_CALLER",
      message: `--agent: agent ${agentId} holds capabilities this session does not (${shown}${more}); a thread never runs with more power than the one that opens it`,
      next: `Open it from a session that holds those capabilities, or ask the operator to narrow agent ${agentId}`,
    };
  }
  return null;
}

/** Visibility and `modify agent:X`, checked only for a caller whose scope is enforced (not `admin:system:*`). */
function threadChildAgentAccessRefusal(
  agentId: string,
  scopeCtx: ScopeContext,
): { code: "THREAD_AGENT_NOT_ALLOWED"; message: string; next: string } | null {
  if (!canViewAgent(scopeCtx, agentId)) {
    return {
      code: "THREAD_AGENT_NOT_ALLOWED",
      message: `--agent: this session cannot see agent ${agentId}`,
      next: `Ask the owner for view agent:${agentId}, or pick an agent this session can see`,
    };
  }
  // The child takes more from the agent than its capabilities: its connector mode (a shared account), its remote
  // host, its credentials and provider defaults, its appended instructions. Changing the agent is the grant that
  // covers all of them, so it stays required on top of the capability ceiling (as `--workspace-from` required it).
  if (!canAccessResource(scopeCtx, agentId, "mutate")) {
    return {
      code: "THREAD_AGENT_NOT_ALLOWED",
      message: `--agent: this session cannot change agent ${agentId} (modify agent:${agentId}), so it cannot run a thread as it`,
      next: `Ask the owner for modify agent:${agentId}, or open the thread without --agent`,
    };
  }
  return null;
}

/**
 * The text receipt of create-thread: what was accepted, the id to follow it by, and when repeating is safe.
 * `callerKey` is the `--idempotency-key` the caller passed, if any. It is the only key printed: the key in the
 * payload names the outbox job, and passed back as `--idempotency-key` it would create a second thread.
 */
export function formatCreateThreadReceipt(
  payload: { requestId: string; title: string | null; replayed?: boolean; publishPending: boolean },
  status: string,
  callerKey?: string,
): string {
  const state = payload.replayed ? "duplicate" : "queued";
  const title = payload.title ? ` "${payload.title}"` : "";
  const key = callerKey?.trim() || undefined;
  const windowMinutes = SLACK_THREAD_REPLAY_WINDOW_MS / 60_000;
  const repeat = payload.replayed
    ? "Nothing new was created: this repeat returned the request that already exists."
    : key
      ? `Repeating this command with --idempotency-key ${key} returns this request instead of creating another thread.`
      : `No --idempotency-key was passed: repeating the same message returns this request only within ${windowMinutes} minutes and only while it is still queued, root_delivered, starting or open. To repeat safely later, pass --idempotency-key <key>.`;
  const pending = payload.publishPending ? " The Slack card is still being published; it retries on its own." : "";
  return [
    `Receipt: ${state}${title}. Request ${payload.requestId} (status ${status}).${pending}`,
    repeat,
    `Follow it: ravi sessions threads --json (look for the request id), then ravi sessions thread-send ${payload.requestId} "<instructions>".`,
  ].join("\n");
}

export const sessionCreateThreadReturnSchema = z
  .object({
    status: z.literal("queued"),
    queued: z.literal(true),
    actionId: z.literal("thread.create"),
    executionMode: z.literal("durable"),
    requestId: z.string(),
    title: z.string().nullable(),
    idempotencyKey: z.string(),
    publishedNow: z.boolean(),
    publishPending: z.boolean(),
    nextAttemptAt: z.number().optional(),
    // `true` when this call found the request it asks for instead of creating one: the same
    // `--idempotency-key`, or the same asker repeating the same message within two minutes.
    // A key always returns the request it created, whatever its thread is now (closed or failed
    // too): `status` and `child.status` describe the acceptance, and `ravi sessions threads --all`
    // the live state. Only the two-minute match skips a request that ended.
    // Additive, so it stays optional: a daemon that predates it does not send it.
    replayed: z.boolean().optional(),
    parentSession: z.object({
      sessionKey: z.string(),
      sessionName: z.string().nullable(),
    }),
    initiatorSession: z.object({
      sessionKey: z.string(),
      sessionName: z.string().nullable(),
    }),
    slack: z.object({
      accountId: z.string(),
      instanceId: z.string(),
      channelId: z.string(),
      canonicalChatId: z.string(),
    }),
    // The non-Slack direct chat that asked for the thread, where its completion returns.
    // `null` when the request came from Slack itself or from a group.
    origin: z
      .object({
        channel: z.string(),
        canonicalChatId: z.string().nullable(),
      })
      .nullable(),
    child: z.object({
      status: z.literal("pending_root_delivery"),
      modelOverride: z.string().nullable(),
      providerOverride: z.string().nullable(),
      effortOverride: z.string().nullable(),
      thinkingLevel: z.string().nullable(),
      /** The child starts without the workspace's instruction files (`--clean-context`). */
      cleanContext: z.boolean(),
      /** Agent the child runs as (`--agent`), or null for the parent's. */
      agentId: z.string().nullable(),
    }),
  })
  .strict();
const sessionQueueLaneSchema = z.enum(["interactive", "background"]);
const sessionQueueStateSchema = z
  .object({
    sessionName: z.string(),
    state: z.enum(["running", "queued", "waiting", "idle", "unknown"]),
    reason: z
      .enum(["no_slot", "no_credential", "behind_own_turn", "ci", "review", "decision", "parent", "task"])
      .nullable(),
    since: z.number().nullable(),
    activity: z.enum(["running", "idle", "unknown"]),
    activityDetail: z.enum(["starting", "turn", "tool", "compacting"]).nullable(),
    toolName: z.string().nullable(),
    activitySince: z.number().nullable(),
    activityUnknownReason: z.string().nullable(),
    requests: z
      .object({
        saved: z
          .object({
            count: z.number(),
            eligible: z.number(),
            claimed: z.number(),
            closing: z.number(),
            lane: sessionQueueLaneSchema.nullable(),
            oldestSince: z.number(),
            eligibleSince: z.number().nullable(),
            position: z.number().nullable(),
            ahead: z.number().nullable(),
          })
          .strict()
          .nullable(),
        pendingStart: z.object({ lane: sessionQueueLaneSchema, since: z.number().nullable() }).strict().nullable(),
        noCredential: z
          .object({ since: z.number(), provider: z.string().nullable(), model: z.string().nullable() })
          .strict()
          .nullable(),
        behindOwnTurn: z.object({ count: z.number(), since: z.number().nullable() }).strict().nullable(),
      })
      .strict(),
    waiting: z
      .object({
        reason: z.enum(["no_slot", "no_credential", "behind_own_turn", "ci", "review", "decision", "parent", "task"]),
        kind: z.string(),
        ref: z.string().nullable(),
        since: z.number().nullable(),
      })
      .strict()
      .nullable(),
    text: z.string(),
  })
  .strict();
const slackThreadSummarySchema = z
  .object({
    turnHealth: z
      .object({
        turnId: z.string().nullable(),
        state: z.enum(["idle", "running", "interrupted", "attention", "closed"]),
        reason: z.enum(["no_signal", "no_reply", "owner_lost", "failed"]).nullable(),
        since: z.number(),
        lastSignalAt: z.number().nullable(),
        checkedAt: z.number(),
      })
      .strict()
      .nullable()
      .optional(),
    requestId: z.string(),
    title: z.string().nullable(),
    status: z.enum(["queued", "root_delivered", "starting", "open", "closed", "failed"]),
    source: z.enum(["action", "inbound"]),
    childSessionKey: z.string().nullable(),
    childSessionName: z.string().nullable(),
    childSessionMissing: z.boolean(),
    rootIssue: z.enum(ROOT_ISSUES).optional(),
    openDecisionCount: z.number(),
    pendingAnswerCount: z.number(),
    uncertainAnswerCount: z.number(),
    slackThreadTs: z.string().nullable(),
    link: z.string().nullable(),
    runtime: z
      .object({
        provider: z.string(),
        providerSource: z.string(),
        model: z.string().nullable(),
        modelSource: z.string().nullable(),
        effort: z.string(),
        effortSource: z.string(),
        thinking: z.string().nullable(),
        thinkingSource: z.string().nullable(),
        requested: z.object({
          provider: z.string().nullable(),
          model: z.string().nullable(),
          effort: z.string().nullable(),
          thinking: z.string().nullable(),
        }),
      })
      .strict(),
    createdAt: z.number(),
    updatedAt: z.number(),
    closedAt: z.number().nullable(),
    parentReturn: z.object({
      requested: z.boolean(),
      pending: z.boolean(),
    }),
    wait: z
      .object({
        kind: z.enum(THREAD_WAIT_KINDS),
        ref: z.string().nullable(),
        since: z.number(),
        deadlineAt: z.number(),
        rechecks: z.number(),
        parentInformed: z.boolean(),
      })
      .strict()
      .nullable()
      .optional(),
    // `ravi sessions threads` only: the child session's queue state (running, queued, waiting, idle).
    queue: sessionQueueStateSchema.optional(),
  })
  .strict();
export const sessionQueueReturnSchema = z
  .object({
    readAt: z.number(),
    // When the runtime host took the live snapshot; null when it did not answer.
    observedAt: z.number().nullable(),
    live: z
      .object({
        known: z.boolean(),
        error: z.string().nullable(),
        pool: z
          .object({
            active: z.number(),
            limit: z.number(),
            backgroundLimit: z.number(),
            interactiveReserved: z.number(),
            pendingStarts: z.number(),
          })
          .strict()
          .nullable(),
      })
      .strict(),
    coverage: z
      .object({
        live: z.object({ status: z.enum(["ok", "unavailable"]), error: z.string().nullable() }).strict(),
        retained: z.object({ status: z.enum(["ok", "unavailable"]), error: z.string().nullable() }).strict(),
        waits: z.object({ status: z.enum(["ok", "unavailable"]), error: z.string().nullable() }).strict(),
      })
      .strict(),
    retained: z
      .object({
        open: z.number(),
        eligible: z.number(),
        claimed: z.number(),
        closing: z.number(),
        truncated: z.boolean(),
      })
      .strict(),
    focus: sessionQueueStateSchema
      .extend({ source: z.enum(["explicit", "current"]) })
      .strict()
      .nullable(),
    sessions: z.array(sessionQueueStateSchema),
    hiddenSessions: z.number(),
  })
  .strict();
export const sessionThreadsReturnSchema = z
  .object({
    parentSession: z.object({
      sessionKey: z.string(),
      sessionName: z.string(),
    }),
    includeClosed: z.boolean(),
    state: z.enum(["open", "closed", "all"]),
    limit: z.number(),
    offset: z.number(),
    total: z.number(),
    openTotal: z.number(),
    threads: z.array(slackThreadSummarySchema),
    audit: z
      .object({
        openTotal: z.number(),
        prsRead: z.number(),
        readFailures: z.number(),
        counts: z
          .object({
            live: z.number(),
            prEnded: z.number(),
            headMoved: z.number(),
            untied: z.number(),
            unread: z.number(),
            targetConflict: z.number(),
          })
          .strict(),
        findings: z.array(
          z
            .object({
              requestId: z.string(),
              childSessionName: z.string().nullable(),
              title: z.string().nullable(),
              via: z.enum(["wait", "review"]).nullable(),
              verdict: z.enum(["live", "pr-ended", "head-moved", "untied", "unread", "target-conflict"]),
              pr: z.string().nullable(),
              reason: z.string().nullable(),
            })
            .strict(),
        ),
      })
      .strict()
      .optional(),
  })
  .strict();
const slackThreadReportReturnSchema = z
  .object({
    status: z.literal("published"),
    actionId: z.literal("thread.report"),
    requestId: z.string(),
    messageId: z.string(),
    parentSession: z.object({
      sessionKey: z.string(),
      sessionName: z.string(),
    }),
    handoff: z
      .object({
        id: z.string(),
        kind: z.enum(HANDOFF_KINDS),
        ref: z.string().nullable(),
        status: z.enum(["open", "acknowledged", "superseded"]),
        // A decision wait records its question as a decision; answer it with `ravi decisions answer <id>`.
        decisionId: z.string().optional(),
      })
      .strict()
      .optional(),
    // The report was delivered but its wait could not be written: do not send the report again.
    handoffError: z.string().optional(),
    // The decision could not be recorded: the wait opened without one (redacted text).
    decisionError: z.string().optional(),
    reviewDispatch: z
      .discriminatedUnion("status", [
        z
          .object({
            status: z.literal("dispatched"),
            requestId: z.string(),
            replayed: z.boolean(),
            provider: z.string(),
            model: z.string(),
            // The outbox did not accept the reviewer's root message on this call; it retries it.
            publishPending: z.boolean(),
            gate: z
              .object({ name: z.string(), checkRunId: z.number().nullable(), completedAt: z.string().nullable() })
              .strict(),
            // A high-risk PR is reviewed through two lenses at once, one reviewer each, on the same SHA.
            lenses: z
              .array(
                z
                  .object({
                    lens: z.enum(["security", "correctness"]),
                    requestId: z.string(),
                    replayed: z.boolean(),
                    provider: z.string(),
                    model: z.string(),
                    publishPending: z.boolean(),
                  })
                  .strict(),
              )
              .optional(),
            // Why the PR is high risk: the paths or removed checks that made two lenses open (at most 8).
            riskReasons: z.array(z.string()).optional(),
            // Why the configured reviewer runtime was not used and the Claude default ran instead.
            runtimeNote: z.string().optional(),
          })
          .strict(),
        z
          .object({
            status: z.literal("partial"),
            reason: z.string(),
            lenses: z.array(z.object({ lens: z.enum(["security", "correctness"]), requestId: z.string() }).strict()),
            pending: z.array(z.enum(["security", "correctness"])),
            uncertain: z.array(z.enum(["security", "correctness"])),
          })
          .strict(),
        z.object({ status: z.literal("skipped"), reason: z.string() }).strict(),
      ])
      .optional(),
  })
  .strict();
export const sessionHandoffsReturnSchema = z
  .object({
    handoffs: z.array(
      z
        .object({
          id: z.string(),
          thread: z.object({ sessionKey: z.string(), sessionName: z.string() }),
          parentSession: z.object({ sessionKey: z.string(), sessionName: z.string() }),
          kind: z.enum(HANDOFF_KINDS),
          ref: z.string().nullable(),
          note: z.string().nullable(),
          since: z.number(),
          ageMin: z.number(),
          parentNudgedAt: z.number().nullable(),
          ownerEscalatedAt: z.number().nullable(),
          status: z.enum(["open", "acknowledged", "superseded"]),
          acknowledgedAt: z.number().nullable(),
          ackReason: z.string().nullable(),
          /** The decision this wait recorded (`--awaiting decision`), or null. */
          decisionId: z.string().nullable(),
        })
        .strict(),
    ),
    audit: z
      .object({
        prsRead: z.number(),
        readFailures: z.number(),
        counts: z
          .object({
            live: z.number(),
            prEnded: z.number(),
            headMoved: z.number(),
            untied: z.number(),
            unread: z.number(),
          })
          .strict(),
        findings: z.array(
          z
            .object({
              handoffId: z.string(),
              verdict: z.enum(["live", "pr-ended", "head-moved", "untied", "unread"]),
              pr: z.string().nullable(),
              reason: z.string().nullable(),
            })
            .strict(),
        ),
      })
      .strict()
      .optional(),
  })
  .strict();
const sessionObservationSchema = z
  .object({
    ruleId: z.string(),
    source: z.string(),
    to: z.string(),
    mode: z.enum(["alerts", "follow"]),
    when: z.array(z.string()),
  })
  .strict();
export const sessionObserveReturnSchema = z
  .object({ success: z.literal(true), observing: sessionObservationSchema })
  .strict();
export const sessionUnobserveReturnSchema = z
  .object({
    success: z.literal(true),
    removed: z.boolean(),
    ruleId: z.string(),
    source: z.string(),
    to: z.string(),
  })
  .strict();
export const sessionObservingReturnSchema = z
  .object({
    success: z.literal(true),
    observing: z.array(sessionObservationSchema),
    total: z.number().int().nonnegative(),
  })
  .strict();
export const sessionHandoffAckReturnSchema = z
  .object({
    id: z.string(),
    changed: z.boolean(),
    status: z.enum(["open", "acknowledged", "superseded"]),
  })
  .strict();
export const sessionThreadSendReturnSchema = z
  .object({
    status: z.literal("published"),
    actionId: z.literal("thread.send"),
    requestId: z.string(),
    messageId: z.string(),
    reopened: z.boolean(),
    // Additive: whether the parent continued a closed or idle thread on purpose (`--continue`).
    // Optional for the same reason as `delivery`: an older daemon does not send it.
    continued: z.boolean().optional(),
    thread: slackThreadSummarySchema,
    // Additive observation: a daemon that predates it does not send it, and the gateway publishes
    // the instruction before it checks this shape, so an unknown key here would fail every send.
    delivery: z
      .object({
        barrier: z.enum(DELIVERY_BARRIER_VALUES),
        barrierSource: z.enum(["explicit", "default", "inferred"]),
      })
      .strict()
      .optional(),
    // Recorded decision waits this message did not close: only `decisions answer` closes them.
    openDecisionWaits: z.array(z.object({ handoffId: z.string(), decisionId: z.string() }).strict()).optional(),
    // What the sender can rely on after the command: the instruction is in the delivery queue ("queued") or an
    // identical send already put it there ("duplicate"), and what makes a repeated send safe. Additive: an
    // older daemon does not send it.
    receipt: z
      .object({
        state: z.enum(["queued", "duplicate"]),
        messageId: z.string(),
        deduplicatedBy: z.enum(["key", "content"]),
        idempotencyKey: z.string().nullable(),
        dedupeWindowSeconds: z.number().int().positive(),
        // Present (true) only when the first publish timed out and the retry found the instruction already in the
        // stream: queued once, from that lost attempt or from an identical send inside the window.
        confirmedAfterTimeout: z.literal(true).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
const threadRuntimeOverridesSchema = z
  .object({
    provider: z.string().nullable(),
    model: z.string().nullable(),
    effort: z.string().nullable(),
    thinking: z.string().nullable(),
  })
  .strict();
export const sessionThreadConfigureReturnSchema = z
  .object({
    status: z.literal("configured"),
    actionId: z.literal("thread.configure"),
    changed: z.boolean(),
    appliesOn: z.literal("next-turn"),
    thread: slackThreadSummarySchema,
    before: threadRuntimeOverridesSchema,
    after: threadRuntimeOverridesSchema,
  })
  .strict();
const THREAD_CONFIGURE_COMMAND_ACCESS = {
  kind: "mutate",
  resource: "sessions",
  action: "thread-configure",
  risk: "medium",
} as const;
const slackThreadCloseReturnSchema = z
  .object({
    status: z.literal("closed"),
    actionId: z.literal("thread.close"),
    closed: z.literal(true),
    changed: z.boolean(),
    requestId: z.string(),
    closeSequence: z.number().int().nonnegative(),
    parentReturn: z.object({
      requested: z.boolean(),
      delivered: z.boolean(),
      pending: z.boolean(),
    }),
    parentSession: z.object({
      sessionKey: z.string(),
      sessionName: z.string(),
    }),
    childSession: z.object({
      sessionKey: z.string(),
      sessionName: z.string().nullable(),
    }),
    slack: z.object({
      channelId: z.string(),
      threadTs: z.string().nullable(),
    }),
  })
  .strict();

const childSessionRefSchema = z.object({ sessionKey: z.string(), sessionName: z.string() });

/** `close-thread` inside an automation run's own session (any channel). */
const automationRunCloseReturnSchema = z
  .object({
    status: z.literal("closed"),
    actionId: z.literal("thread.close"),
    closed: z.literal(true),
    changed: z.boolean(),
    runId: z.string(),
    surface: z.literal("headless"),
    parentReturn: z.object({ requested: z.boolean(), delivered: z.boolean(), pending: z.boolean() }),
    parentSession: childSessionRefSchema,
    childSession: childSessionRefSchema,
  })
  .strict();

/** `report` inside an automation run's own session (any channel). */
const automationRunReportReturnSchema = z
  .object({
    status: z.literal("published"),
    actionId: z.literal("thread.report"),
    runId: z.string(),
    messageId: z.string(),
    parentSession: childSessionRefSchema,
  })
  .strict();

export const sessionCloseThreadReturnSchema = z.union([slackThreadCloseReturnSchema, automationRunCloseReturnSchema]);
export const sessionReportReturnSchema = z.union([slackThreadReportReturnSchema, automationRunReportReturnSchema]);

/** The child name stored on a thread still names the child key (session-targets view, so bridge rows never match). */
function childNameMatchesKey(childSessionKey: string, childSessionName: string): boolean {
  const stored = getSession(childSessionKey);
  return Boolean(stored && (stored.name ?? stored.sessionKey) === childSessionName);
}

function queueStatePayload(state: SessionQueueState, now: number) {
  return { ...state, text: describeSessionQueueState(state, now) };
}

function printJson(payload: unknown): void {
  console.log(JSON.stringify(payload, null, 2));
}

function shouldReturnStructuredResult(asJson?: boolean): boolean {
  return asJson === true || getContext({ localOnly: true })?.suppressCliOutput === true;
}

function returnStructuredResult<T>(payload: T, asJson?: boolean): T {
  if (asJson) printJson(payload);
  return payload;
}

function printJsonl(payload: unknown): void {
  console.log(JSON.stringify(payload));
}

export function buildSessionDetachCommand(sessionRef: string, chatId: string): string {
  return `ravi sessions detach ${sessionRef} --chat ${chatId}`;
}

export function buildCurrentSessionActionsCommand(): string {
  return "ravi sessions actions --json";
}

export function buildSessionActionsCommand(sessionRef: string): string {
  return `ravi sessions actions ${sessionRef} --json`;
}

export function buildCurrentSessionDeleteMessageCommand(messageRef: string): string {
  return `ravi sessions delete-message ${messageRef} --execute`;
}

export function buildSessionDeleteMessageCommand(sessionRef: string, messageRef: string): string {
  return `ravi sessions delete-message ${sessionRef} ${messageRef} --execute`;
}

function quoteCliArg(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/[$`]/g, "\\$&")}"`;
}

export function buildCurrentSessionEditMessageCommand(messageRef: string, text = "<new-text>"): string {
  return `ravi sessions edit-message ${messageRef} ${quoteCliArg(text)} --execute`;
}

export function buildSessionEditMessageCommand(sessionRef: string, messageRef: string, text = "<new-text>"): string {
  return `ravi sessions edit-message ${sessionRef} ${messageRef} ${quoteCliArg(text)} --execute`;
}

export function buildCurrentSessionReactionCommand(messageRef = "<message-id>", emoji = "<emoji>"): string {
  return `ravi react send ${messageRef} ${emoji}`;
}

export function buildCurrentSessionStickerSendCommand(stickerId = "<sticker-id>"): string {
  return `ravi stickers send ${stickerId} --execute`;
}

export function buildCurrentSessionMediaSendCommand(filePath = "<file-path>"): string {
  return `ravi media send ${quoteCliArg(filePath)} --execute`;
}

export function buildCurrentSessionReadCommand(): string {
  return "ravi sessions read --json";
}

export function buildCurrentSessionRecapCommand(): string {
  return "ravi sessions recap --json";
}

export function buildCurrentSessionCreateThreadCommand(message = "<initial-message>", model = "<model>"): string {
  return `ravi sessions create-thread ${quoteCliArg(message)} --model ${model}`;
}

export function buildCurrentSessionCloseThreadCommand(result?: string): string {
  return result === undefined
    ? "ravi sessions close-thread"
    : `ravi sessions close-thread --return ${quoteCliArg(result)}`;
}

export function buildSessionActionsPromptHint(): string {
  return [
    "Use this payload as the canonical conversational action surface for the current session.",
    `First run \`${buildCurrentSessionActionsCommand()}\` to inspect available tools and recent own message IDs.`,
    "For accidental own outbound messages, pick the target from `recentOwnMessages.items`.",
    "Use each recent message's `chatId` and `chatTitle` to confirm which group/chat the action targets.",
    `To delete an own outbound message, run \`${buildCurrentSessionDeleteMessageCommand("<message-id>")}\`.`,
    `To edit an own outbound text message, run \`${buildCurrentSessionEditMessageCommand("<message-id>", "novo texto")}\`.`,
    `When \`media.send\` is listed as available, send a local file with \`${buildCurrentSessionMediaSendCommand("<file-path>")}\`.`,
    `To create a Slack work branch, run \`${buildCurrentSessionCreateThreadCommand()}\`; omit \`--model\` to inherit the normal model.`,
    "When `thread.configure` is available, use `usage.tools.configureThread` to configure one owned child for its next turn.",
    `Inside a Slack thread, close silently with \`${buildCurrentSessionCloseThreadCommand()}\` or return a result with \`${buildCurrentSessionCloseThreadCommand("<result>")}\`.`,
    "For reactions, stickers, media, transcript reads, and recaps, follow the command-specific `usage.tools` constraints.",
    "Only delete or edit messages authored by this session's agent; do not use these tools on user messages.",
  ].join("\n");
}

function buildSessionActionToolHints(sessionRef: string): Record<string, Record<string, unknown>> {
  const configureThreadCommand = `ravi sessions thread-configure <thread-session> --session ${quoteCliArg(sessionRef)} --effort ultra --json`;
  return {
    deleteMessage: {
      id: "message.delete",
      tool: "ravi sessions delete-message",
      command: buildCurrentSessionDeleteMessageCommand("<message-id>"),
      idSource: "recentOwnMessages.items[].id or recentOwnMessages.items[].providerMessageId",
      useWhen: "Remove an accidental outbound message authored by this session's agent.",
      constraints: [
        "Target must be an own outbound message returned by recentOwnMessages.",
        "Confirm the target item's chatId/chatTitle before acting.",
        "Do not use on user-authored messages.",
        "Prefer the canonical item id when available.",
      ],
      promptHint:
        "After `ravi sessions actions --json`, choose a message from recentOwnMessages.items and run `ravi sessions delete-message <message-id> --execute` (without --execute it is a dry-run, exit 3).",
    },
    editMessage: {
      id: "message.edit",
      tool: "ravi sessions edit-message",
      command: buildCurrentSessionEditMessageCommand("<message-id>", "novo texto"),
      idSource: "recentOwnMessages.items[].id or recentOwnMessages.items[].providerMessageId",
      textSource: "The corrected replacement text you want visible in the chat.",
      useWhen: "Correct an accidental outbound text message authored by this session's agent.",
      constraints: [
        "Target must be an own outbound message returned by recentOwnMessages.",
        "Confirm the target item's chatId/chatTitle before acting.",
        "Use only for text content that should be replaced.",
        "Do not expose internal message IDs to users unless debugging requires it.",
      ],
      promptHint:
        'After `ravi sessions actions --json`, choose a message from recentOwnMessages.items and run `ravi sessions edit-message <message-id> "novo texto" --execute` (without --execute it is a dry-run, exit 3).',
    },
    reactMessage: {
      id: "message.react",
      tool: "ravi react send",
      command: buildCurrentSessionReactionCommand(),
      idSource: "Inbound message mid from the visible message header, or a stored providerMessageId when available.",
      emojiSource: "One emoji that matches the acknowledgement or sentiment.",
      useWhen: "React to a channel message instead of sending a text acknowledgement.",
      constraints: [
        "Use only when the current channel supports reactions.",
        "Do not react and send a redundant text acknowledgement for the same intent.",
        "Do not expose message IDs to users unless debugging requires it.",
      ],
      promptHint:
        "Use `ravi react send <message-id> <emoji>` when a lightweight acknowledgement is enough and reactions are supported.",
    },
    sendSticker: {
      id: "sticker.send",
      tool: "ravi stickers send",
      command: buildCurrentSessionStickerSendCommand(),
      idSource: "Sticker id from the prompt sticker section or `ravi stickers list --json`.",
      useWhen: "Send an enabled sticker that is appropriate for the current channel and agent.",
      constraints: [
        "Use only when the current channel supports stickers.",
        "Choose a sticker id from the catalog; do not invent ids.",
        "Respect each sticker's description, avoid guidance, channel allowlist, and agent allowlist.",
      ],
      promptHint:
        "Use `ravi stickers send <sticker-id> --execute` after choosing an enabled catalog sticker for the current conversation (without --execute it is a dry-run, exit 3).",
    },
    sendMedia: {
      id: "media.send",
      tool: "ravi media send",
      command: buildCurrentSessionMediaSendCommand(),
      fileSource: "A local image, video, audio, or document path produced or found during the turn.",
      useWhen: "Send a local media file to the current chat context.",
      constraints: [
        "The file must exist on the local filesystem.",
        "Use `--caption` when the media needs visible context.",
        "Use `--ptt` only for audio that should be sent as a voice note.",
        "In the turn of a person who is not the owner, or a turn confined to its workspace, media goes only to this conversation: do not pass `--account`, `--to`, `--channel` or `--thread-id` (another target is refused with MEDIA_TARGET_NOT_TURN_CHAT).",
        "In other turns, when not running from the desired chat context, pass an explicit `--account` and `--to` target after confirming it.",
      ],
      promptHint:
        'Use `ravi media send "<file-path>" --execute` to send an existing local file; add `--caption "..."` when useful (without --execute it is a dry-run, exit 3).',
    },
    readSession: {
      id: "session.read",
      tool: "ravi sessions read",
      command: buildCurrentSessionReadCommand(),
      useWhen: "Inspect the current session transcript before deciding whether an action is still needed.",
      constraints: [
        "Use `--json` for structured inspection.",
        "Do not expose raw internal transcript details unless needed.",
      ],
      promptHint: "Use `ravi sessions read --json` to inspect recent session context.",
    },
    recapSession: {
      id: "session.recap",
      tool: "ravi sessions recap",
      command: buildCurrentSessionRecapCommand(),
      useWhen: "Pull a bounded session recap instead of dumping the transcript or reading MEMORY.md.",
      constraints: [
        "Use `--json` for the structured recap object.",
        "Recap is computed on read and does not invent missing summary, pinned, or decision fields.",
        "A chat attach is not permission to recap another session.",
      ],
      promptHint: "Use `ravi sessions recap --json` for a bounded projection of this session.",
    },
    createThread: {
      id: "thread.create",
      tool: "ravi sessions create-thread",
      command: buildCurrentSessionCreateThreadCommand(),
      messageSource: "The initial Slack root message and first instruction for the new child session.",
      modelSource: "Optional runtime model id for the child; omit it to inherit normal model resolution.",
      useWhen: "Branch work into a new native Slack thread and begin it immediately.",
      constraints: [
        "Use only when thread.create is available on a Slack surface.",
        "The initial message is posted visibly as a new Slack channel root, shown as a card: its first line is the title, the rest a short summary.",
        "Slack threads are siblings; calling this inside a thread does not nest it.",
        "--provider pins the runtime; without it the child inherits the parent's explicit provider override, else the agent default.",
        "--effort and --thinking shape the whole thread; a model from another vendor needs --provider too.",
        "One thread, one objective: new work, even if it follows from an earlier thread, gets a new thread; --from <thread> points the new thread at that thread's title and result.",
      ],
      promptHint:
        'Use `ravi sessions create-thread "<initial-message>" --model <model>`; omit `--model` when the child should inherit the normal model. Add `--provider`, `--effort` and `--thinking` when the thread needs a different runtime shape than the parent. Add `--clean-context` when the child must not inherit the workspace instructions (a reviewer or an executor whose role differs from the parent\'s).',
    },
    closeThread: {
      id: "thread.close",
      tool: "ravi sessions close-thread",
      command: buildCurrentSessionCloseThreadCommand(),
      resultSource: "Optional concise completion result for the parent session.",
      useWhen: "Close the current Slack thread now (it also closes by itself about 2 min after a final report).",
      constraints: [
        "Use only from the Slack thread child session being closed.",
        "Omitting --return closes silently to the parent.",
        "Use --return exactly when the parent should receive and process a completion result.",
      ],
      promptHint:
        'Use `ravi sessions close-thread` for silent completion or `ravi sessions close-thread --return "<result>"` to notify the parent once.',
    },
    reportThread: {
      id: "thread.report",
      tool: "ravi sessions report",
      command: 'ravi sessions report "<progress>"',
      useWhen:
        "Tell the parent session a milestone, blocker or decision, or hand it the thread's result when the work is done.",
      constraints: [
        "Use only from a Slack thread child session.",
        "Without --awaiting, a report that ends the turn with nothing waited on (no handoff, decision, CI follow or background task) is the thread's last word: the thread closes by itself about 2 min after the turn ends.",
        "With --awaiting <kind> the thread stays open, waiting on the parent.",
      ],
      promptHint:
        'Use `ravi sessions report "<text>"` to update the parent or hand it the result; with nothing waited on, the thread closes by itself about 2 min after the turn ends.',
    },
    listThreads: {
      id: "thread.list",
      tool: "ravi sessions threads",
      command: "ravi sessions threads --json",
      useWhen: "See the Slack threads this session opened or owns, with status and pending returns.",
      constraints: ["Add `--all` to include closed threads."],
      promptHint: "Use `ravi sessions threads --json` to track the threads this session orchestrates.",
    },
    sendThread: {
      id: "thread.send",
      tool: "ravi sessions thread-send",
      command: 'ravi sessions thread-send <thread-session> "<instructions>"',
      useWhen:
        "Continue the objective one of this session's Slack threads was created for: an instruction, an answer, a review result. New work goes to a new thread.",
      constraints: [
        "Use only from the channel or DM session that owns the thread.",
        "Name the thread by session name, request id or Slack thread ts from `ravi sessions threads`.",
        'A different objective is new work: start it with `ravi sessions create-thread "<request>" --from <thread>` instead of sending it here.',
        "A closed thread (THREAD_CLOSED) or one idle for 72 h (THREAD_STALE) refuses; add --continue only when the message continues that same objective.",
      ],
      promptHint:
        'Use `ravi sessions thread-send <thread-session> "<instructions>"` to continue a thread\'s own work; new work goes to `ravi sessions create-thread "<request>" --from <thread>`.',
    },
    configureThread: {
      id: "thread.configure",
      tool: "ravi sessions thread-configure",
      command: configureThreadCommand,
      useWhen: "Configure the runtime of a Slack thread owned by this parent session.",
      constraints: [
        "Use only from the channel-root parent, with a target listed by sessions threads.",
        "Set provider, model, effort or thinking; omitted fields remain, and clear removes an override.",
        "Provider changes retain their separate agent-configuration authority check.",
        "Read the persisted before/after values and thread.runtime; the change applies on the next turn.",
        "This does not start a turn or grant generic session modification or history access.",
      ],
      promptHint: `Use \`${configureThreadCommand}\` to configure an owned child directly. Set provider and model together when changing providers. The current turn keeps its runtime.`,
    },
  };
}

function sessionActionRef(session: Pick<SessionEntry, "name" | "sessionKey">): string {
  return session.name ?? session.sessionKey;
}

const OBSERVE_RULE_PREFIX = "observe:";

/**
 * One rule per (receiver, source) pair, so observe is idempotent and unobserve finds it. Derived
 * from the session keys, not names: no two pairs share an id, and a rename keeps the rule.
 */
function observeRuleId(target: SessionEntry, source: SessionEntry): string {
  const digest = createHash("sha256").update(`${target.sessionKey}\n${source.sessionKey}`).digest("hex");
  return `${OBSERVE_RULE_PREFIX}${digest.slice(0, 32)}`;
}

function resolveCurrentSessionRef(): string | undefined {
  const ctx = getContext();
  return ctx?.sessionName?.trim() || ctx?.sessionKey?.trim() || undefined;
}

/**
 * True when the calling session is the one that opened this thread (its recorded parent) and may modify
 * itself. A thread, a sibling or any other session is not the owner: its own grants decide, as before.
 */
function callerIsThreadParent(
  scopeCtx: ReturnType<typeof getScopeContext>,
  lifecycle: { parentSessionKey: string } | null | undefined,
): boolean {
  if (!lifecycle) return false;
  // Identity is the immutable session key of the running turn, never a name: a reused session name must not
  // make the new holder look like the thread's parent.
  const callerKey = getContext()?.sessionKey?.trim();
  if (!callerKey || callerKey !== lifecycle.parentSessionKey) return false;
  return !isScopeEnforced(scopeCtx) || canModifySession(scopeCtx, callerKey);
}

function textFromContentBlocks(blocks: unknown): string | undefined {
  if (!Array.isArray(blocks)) return undefined;
  const parts: string[] = [];
  for (const block of blocks) {
    if (!block || typeof block !== "object") continue;
    const record = block as Record<string, unknown>;
    if (record.type === "text" && typeof record.text === "string" && record.text.trim()) parts.push(record.text.trim());
  }
  return parts.length > 0 ? parts.join("\n\n") : undefined;
}

/**
 * Slack edit/delete need the real message `ts`. Rows written by the channel
 * runtime keep a semantic provider id, so the delivered ts comes from the
 * row's provenance (or, for older rows, a retained outbound receipt).
 */
export function resolveSlackActionProviderMessageId(message: ChatMessageRecord): string | undefined {
  if (isSlackMessageTs(message.providerMessageId)) return message.providerMessageId;
  const delivered = message.rawProvenance?.deliveredPlatformMessageId;
  if (typeof delivered === "string" && isSlackMessageTs(delivered)) return delivered;
  const fromReceipt = findChannelOutboundPlatformMessageIdByCanonicalMessageId(message.id);
  return fromReceipt && isSlackMessageTs(fromReceipt) ? fromReceipt : undefined;
}

function failUnresolvedSlackProviderMessageId(operation: string, message: ChatMessageRecord, asJson?: boolean): never {
  return contractFail(
    operation,
    "PROVIDER_MESSAGE_ID_UNRESOLVED",
    `The Slack message id of ${message.id} was not recorded, so it cannot be changed from here.`,
    {
      asJson,
      details: {
        messageId: message.id,
        suggestedAction:
          "Use the Slack ts of the message with the Slack write command, or send a new message. The delivery did not record its ts.",
      },
      diagnostic: errorDiagnostic("Slack message id unresolved for a chat action", { operation }),
    },
  ) as never;
}

function extractActionMessageText(message: ChatMessageWithSortKey | ChatMessageRecord): string | undefined {
  const content = message.content ?? {};
  const text = content.text;
  if (typeof text === "string" && text.trim()) return text.trim();
  const caption = content.caption;
  if (typeof caption === "string" && caption.trim()) return caption.trim();
  const blocksText = textFromContentBlocks(content.blocks);
  if (blocksText) return blocksText;
  const type = typeof content.type === "string" ? content.type : message.messageType;
  return type ? `[${type}]` : undefined;
}

function sessionActionChatIds(session: SessionEntry): string[] {
  const ids = new Set<string>();
  for (const subscription of listSessionSubscriptions(session.sessionKey)) {
    ids.add(subscription.chatId);
  }
  return Array.from(ids);
}

function formatSessionChatAssociationHuman(state: {
  attached: boolean;
  defaultOutput: boolean;
  subscriptions: Array<{ chatId: string; role: string; defaultOutput: boolean }>;
  legacy: { status: string };
}): void {
  console.log(`Attached: ${state.attached ? "yes" : "no"}`);
  const defaultOutput = state.subscriptions.find((subscription) => subscription.defaultOutput);
  console.log(`Default output: ${defaultOutput?.chatId ?? "none"}`);
  if (state.subscriptions.length === 0) {
    console.log("Active subscriptions: none");
  } else {
    console.log("Active subscriptions:");
    for (const subscription of state.subscriptions) {
      const marker = subscription.defaultOutput ? " default-output" : "";
      console.log(`  - ${subscription.chatId} [${subscription.role}]${marker}`);
    }
  }
  console.log(`Legacy bindings: ${state.legacy.status}`);
}

async function queueSlackChatAction(
  session: SessionEntry,
  message: ChatMessageRecord,
  content: ChannelChatActionContent,
): Promise<Record<string, unknown>> {
  const job = buildChannelChatActionJob({
    sessionName: sessionActionRef(session),
    target: {
      channel: "slack",
      accountId: message.instanceId,
      instanceId: message.instanceId,
      chatId: message.rawChatId,
      canonicalChatId: message.chatId,
    },
    content,
  });
  const published = await publishChannelOutboundJobDurably(job);
  return {
    status: "queued",
    queued: true,
    executionMode: "durable",
    requestId: job.request.requestId,
    idempotencyKey: job.request.idempotencyKey,
    publishedNow: published.ok && published.publishedNow,
    publishPending: !published.ok,
    ...(published.ok ? {} : { nextAttemptAt: published.nextAttemptAt }),
  };
}

/** Seams for `resolveSlackThreadCreationTarget` (tests replace the turn classifier and the agent's sessions). */
export interface SlackThreadCreationTargetDeps {
  /** True only for a turn the operator wrote in their own direct chat (verified sender, never the text). */
  isOperatorDirectTurn?: () => boolean;
  sessionsOfAgent?: (agentId: string) => SessionEntry[];
  /** The installation owner reading (default: the local permission source). */
  ownerPresence?: () => OwnerReading;
  /** Whether a Slack DM is the owner's own (default: its contact is an owner and the operator's linked contact). */
  isOwnersSlackDm?: (chat: NonNullable<ReturnType<typeof dbGetChat>>, ownerContactIds: readonly string[]) => boolean;
  /** Reads a session by key (default: the CLI's visible sessions). */
  getSessionByKey?: (sessionKey: string) => SessionEntry | null;
  /** Whether a Slack connection can post (default: enabled and with a credential). */
  isSlackConnectionUsable?: (instanceId: string) => boolean;
}

function defaultIsOperatorDirectTurn(): boolean {
  try {
    const result = resolveConnectorTurn();
    return result.ok && result.turn.speaker.kind === "owner" && result.turn.conversation === "dm";
  } catch (error) {
    // A turn Ravi cannot classify is not the operator's own: refuse (fail closed), but keep the cause.
    logger.child("cli:sessions").warn("create-thread: could not classify the turn; refusing the Slack home", {
      diagnostic: errorDiagnostic(error, { operation: "sessions.create-thread" }),
    });
    return false;
  }
}

/** The Slack chat a channel-root session answers in: its output chat first, then the chats it has acted in. */
function slackChatsOfSession(session: SessionEntry): Array<NonNullable<ReturnType<typeof dbGetChat>>> {
  const outputChatId = listSessionSubscriptions(session.sessionKey).find(
    (subscription) => subscription.outputAttachedAt !== undefined,
  )?.chatId;
  const ids = [
    ...new Set([outputChatId, ...sessionActionChatIds(session)].filter((value): value is string => Boolean(value))),
  ];
  return ids
    .map((chatId) => dbGetChat(chatId))
    .filter((chat): chat is NonNullable<ReturnType<typeof dbGetChat>> => chat?.channel.toLowerCase() === "slack");
}

/**
 * Where a thread asked for outside Slack opens: the operator's own Slack DM, and nothing else. It is the agent's
 * shared DM session (`agent:<agent>:main`, `dmScope: "main"`) answering in a Slack DIRECT chat while the installation
 * has an owner: the owner DM guard (`channels/owner-dm-guard`) admits only the owner's DMs to that session, so its
 * Slack DM is the operator's. Another root session (a contact's DM, a channel) is never a home: the thread would post
 * the operator's request where someone else reads it.
 */
type SlackHomeLookup =
  | { ok: true; session: SessionEntry; chat: NonNullable<ReturnType<typeof dbGetChat>> }
  | { ok: false; cause: string; reason: SlackSurfaceRefusalReason; next: string };

/** Why no Slack surface was found: a stable class the remote gateway turns into the matching next step. */
export type SlackSurfaceRefusalReason =
  | "no_slack_chat"
  | "home_missing"
  | "home_in_channel"
  | "no_owner"
  | "owner_unreadable"
  | "home_not_owners"
  | "connection_disabled"
  | "chat_incomplete";

function noSlackSurface(message: string, suggestedAction: string, reason: SlackSurfaceRefusalReason): CliExpectedError {
  return new CliExpectedError(message, "THREAD_NO_SLACK_SURFACE", 1, suggestedAction, { refusalReason: reason });
}

function operatorSlackHome(
  agentId: string,
  sessionsOfAgent: (agentId: string) => SessionEntry[],
  ownerPresence: () => OwnerReading,
  isOwnersSlackDm: (chat: NonNullable<ReturnType<typeof dbGetChat>>, ownerContactIds: readonly string[]) => boolean,
  isSlackConnectionUsable: (instanceId: string) => boolean,
): SlackHomeLookup {
  const talkOnce = `Talk to agent ${agentId} once in your own Slack DM (it becomes the main session's Slack chat), then ask again.`;
  const mainKey = `agent:${agentId}:main`;
  const main = sessionsOfAgent(agentId).find((candidate) => candidate.sessionKey === mainKey);
  if (!main) {
    return {
      ok: false,
      cause: `agent ${agentId} has no main session (${mainKey})`,
      reason: "home_missing",
      next: talkOnce,
    };
  }
  const slackChats = slackChatsOfSession(main);
  if (slackChats.length === 0) {
    return {
      ok: false,
      cause: `the main session of agent ${agentId} has no Slack chat`,
      reason: "home_missing",
      next: talkOnce,
    };
  }
  const slackDms = slackChats.filter((chat) => chat.chatType === "dm");
  if (slackDms.length === 0) {
    return {
      ok: false,
      cause: `the main session of agent ${agentId} answers in a Slack channel, not the operator's DM`,
      reason: "home_in_channel",
      next: talkOnce,
    };
  }
  const presence = ownerPresence();
  if (presence.kind !== "owner") {
    return presence.kind === "no_owner"
      ? {
          ok: false,
          cause: "this installation has no owner, so no Slack DM of the main session is proven to be the operator's",
          reason: "no_owner",
          next: "Claim the installation from the operator's terminal (ravi owner claim), then ask again.",
        }
      : {
          ok: false,
          cause:
            "the installation owner could not be read, so no Slack DM of the main session is proven to be the operator's",
          reason: "owner_unreadable",
          next: "Check the installation with: ravi doctor; then ask again.",
        };
  }
  // A Slack DM subscribed to the main session is not proven to be the owner's by the DM guard alone: a colleague's DM
  // subscribed before the guard (19/11) or during the no-owner grace period stays there. The DM's own contact has to be
  // an owner and the operator's linked contact (the same check personal connectors use).
  const ownersDms = slackDms.filter((candidate) => isOwnersSlackDm(candidate, presence.ownerContactIds));
  if (ownersDms.length === 0) {
    return {
      ok: false,
      cause: `none of the ${slackDms.length} Slack DM(s) of the main session of agent ${agentId} belongs to the installation owner`,
      reason: "home_not_owners",
      next: `Talk to agent ${agentId} once from your own Slack DM, with your Slack account linked to your contact (ravi link), then ask again.`,
    };
  }
  // Each of the operator's DMs is a candidate in order; one on a disabled connection never hides a usable one.
  const chat = ownersDms.find((candidate) => isSlackConnectionUsable(candidate.instanceId));
  if (!chat) {
    const connections = [...new Set(ownersDms.map((candidate) => candidate.instanceId))].join(", ");
    return {
      ok: false,
      cause: `the operator's Slack DM(s) are on a disabled Slack connection or one with no credential (${connections})`,
      reason: "connection_disabled",
      next: `Check and enable the Slack connection (ravi channels show ${ownersDms[0]!.instanceId}), then ask again.`,
    };
  }
  return { ok: true, session: main, chat };
}

/** The owner's own Slack DM: its contact is an installation owner and the operator's linked contact. */
function defaultIsOwnersSlackDm(
  chat: NonNullable<ReturnType<typeof dbGetChat>>,
  ownerContactIds: readonly string[],
): boolean {
  const contactId = dmContactForChat({ chatId: chat.platformChatId, channel: "slack" });
  return Boolean(contactId && ownerContactIds.includes(contactId)) && isOwnersDirectChat(chat.platformChatId, "slack");
}

export function resolveSlackThreadCreationTarget(
  session: SessionEntry,
  deps: SlackThreadCreationTargetDeps = {},
): {
  parentSession: SessionEntry;
  accountId: string;
  instanceId: string;
  platformChatId: string;
  rootCanonicalChatId: string;
  origin?: SlackThreadOrigin;
} {
  const parentSessionKey = slackThreadParentSessionKey(session.sessionKey);
  let parentSession =
    parentSessionKey === session.sessionKey ? session : (deps.getSessionByKey ?? getSession)(parentSessionKey);
  if (!parentSession) {
    throw new Error(`Slack channel parent session not found: ${parentSessionKey}`);
  }
  if (parentSession.agentId !== session.agentId) {
    throw new Error("Slack thread creation cannot cross agent ownership boundaries");
  }

  const context = getContext();
  const contextBelongsToSession =
    context?.sessionKey === session.sessionKey ||
    (context?.sessionName !== undefined && context.sessionName === session.name);
  const contextSource =
    contextBelongsToSession && context?.source?.channel.toLowerCase() === "slack" ? context.source : undefined;

  let instanceId = contextSource?.instanceId?.trim();
  let accountId = contextSource?.accountId?.trim();
  let platformChatId = contextSource?.chatId?.trim();
  let selectedChat = contextSource?.canonicalChatId ? dbGetChat(contextSource.canonicalChatId) : null;

  if (!selectedChat || selectedChat.channel.toLowerCase() !== "slack") {
    const subscriptions = listSessionSubscriptions(session.sessionKey);
    const outputChatId = subscriptions.find((subscription) => subscription.outputAttachedAt !== undefined)?.chatId;
    const candidateIds = [
      outputChatId,
      ...sessionActionChatIds(session),
      ...sessionActionChatIds(parentSession),
    ].filter((value): value is string => Boolean(value));
    selectedChat =
      candidateIds.map((chatId) => dbGetChat(chatId)).find((chat) => chat?.channel.toLowerCase() === "slack") ?? null;
  }

  // Asked for outside Slack (a WhatsApp DM, for example) by a session with no Slack chat of its own: the thread opens
  // in the operator's own Slack DM and its completion goes back to the chat that asked (the origin below). Only the
  // operator's own direct chat may do this, and only into the operator's own Slack DM: a contact's turn, a group or a
  // chat Ravi cannot classify is refused, and so is any home that is not proven to be the operator's DM. A Slack turn
  // keeps its own surface (`contextSource`), even when its chat has no canonical record.
  if (!contextSource && (!selectedChat || selectedChat.channel.toLowerCase() !== "slack")) {
    const askedOutsideSlack = contextBelongsToSession && Boolean(context?.source?.channel);
    if (!askedOutsideSlack || parentSessionKey !== session.sessionKey) {
      throw noSlackSurface(
        "This session has no Slack chat to open the thread in: create-thread opens a native Slack thread.",
        "Ask for it from a Slack chat of this agent, or attach one to this session: ravi sessions attach <session> --chat <slack-chat-id>",
        "no_slack_chat",
      );
    }
    const isOperatorDirectTurn = (deps.isOperatorDirectTurn ?? defaultIsOperatorDirectTurn)();
    const askingDm = resolveSlackThreadOrigin(context?.source);
    // The asking chat itself must be the operator's own direct chat (the check personal connectors use), not only a
    // DM the classifier saw the owner write in.
    if (!isOperatorDirectTurn || !askingDm || !isOwnersDirectChat(askingDm.chatId, askingDm.channel)) {
      throw slackThreadError(
        "THREAD_HOME_NOT_OPERATOR",
        "Only the operator, in their own direct chat, can open a Slack thread from a chat outside Slack: the thread runs in the operator's Slack.",
        "Ask the operator to request it from their own direct chat, or from Slack.",
      );
    }
    const home = operatorSlackHome(
      session.agentId,
      deps.sessionsOfAgent ?? getSessionsByAgent,
      deps.ownerPresence ?? readOwnerPresence,
      deps.isOwnersSlackDm ?? defaultIsOwnersSlackDm,
      deps.isSlackConnectionUsable ?? ((instanceId) => slackCredentialConfigured(loadRouterConfig(), instanceId)),
    );
    if (!home.ok) {
      throw noSlackSurface(`No Slack DM of the operator to open the thread in: ${home.cause}.`, home.next, home.reason);
    }
    parentSession = home.session;
    selectedChat = home.chat;
  }

  if (selectedChat?.channel.toLowerCase() === "slack") {
    instanceId ||= selectedChat.instanceId;
    const threadIdentity = splitSlackThreadPlatformChatId(selectedChat.platformChatId);
    platformChatId ||= threadIdentity?.platformChatId ?? selectedChat.platformChatId;
  }

  if (platformChatId?.includes("#")) {
    platformChatId = splitSlackThreadPlatformChatId(platformChatId)?.platformChatId;
  }
  instanceId ||= accountId;
  // The account is the selected Slack chat's own (the native adapter uses one id
  // for both). The parent's last account belongs to whatever channel it last
  // answered: a WhatsApp turn left `main` there, and the job then sat in the
  // Slack outbound queue forever with no adapter for that account.
  accountId ||= instanceId;
  if (!platformChatId || !instanceId || !accountId) {
    throw noSlackSurface(
      "No executable Slack channel surface was found for this session: its Slack chat has no channel id or account.",
      "Check the chat with: ravi sessions subscriptions <session>",
      "chat_incomplete",
    );
  }

  const rootChat =
    (selectedChat?.channel.toLowerCase() === "slack" &&
    selectedChat.instanceId === instanceId &&
    selectedChat.platformChatId === platformChatId
      ? selectedChat
      : dbFindChat({
          channel: "slack",
          instanceId,
          platformChatId,
        })) ??
    dbUpsertChat({
      channel: "slack",
      instanceId,
      platformChatId,
      chatType: platformChatId.startsWith("D") ? "dm" : "channel",
      title: platformChatId,
      rawProvenance: {
        source: "ravi.sessions.create-thread",
        parentSessionKey: parentSession.sessionKey,
      },
    });
  if (!slackCredentialConfigured(loadRouterConfig(), instanceId)) {
    throw noSlackSurface(
      `The Slack connection ${instanceId} of this thread's chat is disabled or has no credential, so the thread cannot be posted.`,
      `Check and enable the Slack connection (ravi channels show ${instanceId}), or attach a chat of an enabled Slack connection, then ask again.`,
      "connection_disabled",
    );
  }

  const origin = contextBelongsToSession && !contextSource ? resolveSlackThreadOrigin(context?.source) : undefined;
  return {
    parentSession,
    accountId,
    instanceId,
    platformChatId,
    rootCanonicalChatId: rootChat.id,
    ...(origin ? { origin } : {}),
  };
}

/**
 * The non-Slack chat that asked for a thread, when it is a direct chat. Only
 * a direct chat gets the completion back: a group (or a chat Ravi cannot
 * classify) keeps today's behavior, with the completion in Slack only.
 */
function resolveSlackThreadOrigin(source: MessageTarget | undefined): SlackThreadOrigin | undefined {
  if (!source?.channel || source.channel.toLowerCase() === "slack") return undefined;
  const chatId = source.chatId?.trim();
  if (!chatId) return undefined;
  const chat =
    (source.canonicalChatId ? dbGetChat(source.canonicalChatId) : null) ??
    (source.instanceId
      ? dbFindChat({ channel: source.channel, instanceId: source.instanceId, platformChatId: chatId })
      : null);
  if (!chat || chat.chatType !== "dm") return undefined;
  // The completion is sent to this chat through its own connection: without one (from the turn or the chat record)
  // there is nowhere to send it, and the completion target would fall back to Slack. No origin: the request refuses.
  const accountId = source.accountId?.trim();
  const instanceId = source.instanceId?.trim() || chat.instanceId?.trim();
  if (!accountId && !instanceId) return undefined;
  return {
    channel: source.channel,
    chatId,
    ...(accountId ? { accountId } : {}),
    ...(instanceId ? { instanceId } : {}),
    canonicalChatId: chat.id,
    ...(source.sourceMessageId?.trim() ? { sourceMessageId: source.sourceMessageId.trim() } : {}),
  };
}

function serializeSessionActionChat(chatId: string | undefined): Record<string, unknown> | null {
  if (!chatId) return null;
  const chat = dbGetChat(chatId);
  if (!chat) {
    return {
      id: chatId,
      title: null,
      channel: null,
      instanceId: null,
      platformChatId: null,
    };
  }
  return {
    id: chat.id,
    title: chat.title ?? null,
    channel: chat.channel,
    instanceId: chat.instanceId,
    platformChatId: chat.platformChatId,
  };
}

export function serializeSessionActionMessage(
  _session: SessionEntry,
  message: ChatMessageWithSortKey | ChatMessageRecord,
): Record<string, unknown> {
  const sentAt = message.providerTimestamp ?? message.ingestedAt;
  const chat = serializeSessionActionChat(message.chatId);
  return {
    id: message.id,
    providerMessageId: message.providerMessageId,
    chatId: message.chatId,
    chatTitle: typeof chat?.title === "string" ? chat.title : null,
    chat,
    channel: message.channel,
    instanceId: message.instanceId,
    text: extractActionMessageText(message) ?? null,
    messageType: message.messageType ?? null,
    sentAt,
    deletedAt: message.deletedAt ?? null,
    editedAt: message.editedAt ?? null,
    commands: {
      delete: buildCurrentSessionDeleteMessageCommand(message.id),
      deleteByProviderMessageId: buildCurrentSessionDeleteMessageCommand(message.providerMessageId),
      edit: buildCurrentSessionEditMessageCommand(message.id),
      editByProviderMessageId: buildCurrentSessionEditMessageCommand(message.providerMessageId),
    },
  };
}

function buildSessionActionSurfaces(session: SessionEntry, chatIds: string[]): ChatActionSurface[] {
  const config = loadRouterConfig();
  const stickers = listStickers();
  const threadLifecycle = findSlackThreadLifecycleByChildSession(session.sessionKey);
  return chatIds.flatMap((chatId) => {
    const chat = dbGetChat(chatId);
    if (!chat) return [];
    const counts = dbGetAgentChatActionCounts({
      agentId: session.agentId,
      chatId: chat.id,
      originSessionKey: session.sessionKey,
    });
    const eligibleStickerCount = stickers.filter(
      (sticker) =>
        sticker.enabled &&
        stickerAllowedOnChannel(sticker, chat.channel) &&
        stickerAllowedForAgent(sticker, session.agentId),
    ).length;
    return [
      {
        id: chat.id,
        channel: chat.channel,
        instanceId: chat.instanceId,
        platformChatId: chat.platformChatId,
        chatType: chat.chatType,
        ...(chat.chatType === "thread" ? { threadLifecycleStatus: threadLifecycle?.status ?? "open" } : {}),
        ...(chat.channel.toLowerCase() === "slack"
          ? { credentialConfigured: slackCredentialConfigured(config, chat.instanceId) }
          : {}),
        ...counts,
        eligibleStickerCount,
      },
    ];
  });
}

function slackCredentialConfigured(config: ReturnType<typeof loadRouterConfig>, instanceId: string): boolean {
  return nativeChannelCredentialConfigured(config, instanceId, "slack");
}

function aggregateChatActionAvailability(
  actionId: ChatActionId,
  availabilityBySurface: ChatActionAvailability[],
): ChatActionAvailability {
  if (availabilityBySurface.length === 0) return unavailableChatActionWithoutSurface(actionId);
  return (
    availabilityBySurface.find((availability) => availability.status === "available") ??
    availabilityBySurface.find((availability) => availability.status === "planned") ??
    availabilityBySurface[0]!
  );
}

function serializeChatActionAvailability(availability: ChatActionAvailability): Record<string, unknown> {
  return {
    surfaceId: availability.surfaceId,
    status: availability.status,
    ...(availability.executionMode ? { executionMode: availability.executionMode } : {}),
    ...(availability.requiredScopes ? { requiredScopes: availability.requiredScopes } : {}),
    ...(availability.scopeVerification ? { scopeVerification: availability.scopeVerification } : {}),
    ...(availability.unavailableReason
      ? {
          unavailableReasonCode: availability.unavailableReason.code,
          unavailableReason: availability.unavailableReason.message,
        }
      : {}),
  };
}

function sessionActionToolFields(
  actionId: ChatActionId,
  toolHints: ReturnType<typeof buildSessionActionToolHints>,
): Record<string, unknown> {
  if (actionId === "message.delete") {
    return {
      command: buildCurrentSessionDeleteMessageCommand("<message-id>"),
      promptHint: toolHints.deleteMessage.promptHint,
      idSource: toolHints.deleteMessage.idSource,
      constraints: toolHints.deleteMessage.constraints,
    };
  }
  if (actionId === "message.edit") {
    return {
      command: buildCurrentSessionEditMessageCommand("<message-id>"),
      promptHint: toolHints.editMessage.promptHint,
      idSource: toolHints.editMessage.idSource,
      constraints: toolHints.editMessage.constraints,
    };
  }
  if (actionId === "message.react") {
    return {
      command: buildCurrentSessionReactionCommand(),
      promptHint: toolHints.reactMessage.promptHint,
      idSource: toolHints.reactMessage.idSource,
      constraints: toolHints.reactMessage.constraints,
    };
  }
  if (actionId === "sticker.send") {
    return {
      command: buildCurrentSessionStickerSendCommand(),
      promptHint: toolHints.sendSticker.promptHint,
      idSource: toolHints.sendSticker.idSource,
      constraints: toolHints.sendSticker.constraints,
    };
  }
  if (actionId === "media.send") {
    return {
      command: buildCurrentSessionMediaSendCommand(),
      promptHint: toolHints.sendMedia.promptHint,
      fileSource: toolHints.sendMedia.fileSource,
      constraints: toolHints.sendMedia.constraints,
    };
  }
  if (actionId === "thread.create") {
    return {
      command: buildCurrentSessionCreateThreadCommand(),
      promptHint: toolHints.createThread.promptHint,
      messageSource: toolHints.createThread.messageSource,
      modelSource: toolHints.createThread.modelSource,
      constraints: toolHints.createThread.constraints,
    };
  }
  if (actionId === "thread.close") {
    return {
      command: buildCurrentSessionCloseThreadCommand(),
      returnCommand: buildCurrentSessionCloseThreadCommand("<result>"),
      promptHint: toolHints.closeThread.promptHint,
      resultSource: toolHints.closeThread.resultSource,
      constraints: toolHints.closeThread.constraints,
    };
  }
  return {};
}

function buildSessionActionsPayload(session: SessionEntry, options: { limit?: number } = {}): Record<string, unknown> {
  const ref = sessionActionRef(session);
  const limit = options.limit ?? 10;
  const toolHints = buildSessionActionToolHints(ref);
  const promptHint = buildSessionActionsPromptHint();
  const subscriptions = listSessionSubscriptions(session.sessionKey).map((subscription) => {
    const chat = dbGetChat(subscription.chatId);
    return {
      chatId: subscription.chatId,
      role: subscription.role,
      defaultOutput: Boolean(subscription.outputAttachedAt),
      chat: chat
        ? {
            id: chat.id,
            title: chat.title ?? null,
            channel: chat.channel,
            instanceId: chat.instanceId,
            platformChatId: chat.platformChatId,
          }
        : null,
    };
  });
  const chatIds = sessionActionChatIds(session);
  const recentOwnMessages = dbListAgentChatMessagesPage({
    agentId: session.agentId,
    chatIds,
    originSessionKey: session.sessionKey,
    limit,
    order: "desc",
  });
  const surfaces = buildSessionActionSurfaces(session, chatIds);
  const runtimeMediaSendCapabilities = resolveRuntimeMediaSendCapabilities(getContext()?.context);
  const scopeCtx = getScopeContext();
  const runtimeContext = getContext()?.context;
  const canConfigureThread =
    slackThreadParentSessionKey(session.sessionKey) === session.sessionKey &&
    surfaces.some((surface) => surface.channel.toLowerCase() === "slack" && surface.chatType !== "thread") &&
    (!isScopeEnforced(scopeCtx) || canModifySession(scopeCtx, ref)) &&
    (!runtimeContext ||
      askSnapshotSource(
        runtimeContext.capabilities ?? [],
        listCliCommandAccessCandidates({
          group: "sessions",
          command: "thread-configure",
          access: THREAD_CONFIGURE_COMMAND_ACCESS,
          input: {},
          source: "tool",
        }),
      ));
  const configureThreadHints = toolHints.configureThread;
  if (!canConfigureThread) delete toolHints.configureThread;
  const actionAvailability = new Map(
    CHAT_ACTION_DESCRIPTORS.map((descriptor) => {
      const availabilityBySurface = surfaces.map((surface) => {
        const availability = resolveChatActionAvailability(surface, descriptor.id);
        return descriptor.id === "media.send"
          ? overlayMediaSendAvailability(availability, runtimeMediaSendCapabilities)
          : availability;
      });
      return [
        descriptor.id,
        {
          aggregate: aggregateChatActionAvailability(descriptor.id, availabilityBySurface),
          availabilityBySurface,
        },
      ] as const;
    }),
  );

  return {
    schemaVersion: 1,
    session: {
      ref,
      sessionKey: session.sessionKey,
      sessionName: session.name ?? null,
      agentId: session.agentId,
    },
    surfaces: {
      chatIds,
      subscriptions,
      effectiveSurfaceId:
        subscriptions.find((subscription) => subscription.defaultOutput === true)?.chatId ?? chatIds[0] ?? null,
      items: surfaces,
    },
    promptHint,
    usage: {
      discoveryCommand: buildCurrentSessionActionsCommand(),
      messageIdSource: "recentOwnMessages.items[].id or recentOwnMessages.items[].providerMessageId",
      chatContextSource: "recentOwnMessages.items[].chatId and recentOwnMessages.items[].chatTitle",
      tools: toolHints,
    },
    actions: [
      ...CHAT_ACTION_DESCRIPTORS.map((descriptor) => {
        const resolved = actionAvailability.get(descriptor.id)!;
        const aggregate = resolved.aggregate;
        const exposeRunnableCommand =
          aggregate.status === "available" ||
          (descriptor.id !== "thread.create" && descriptor.id !== "thread.close" && descriptor.id !== "media.send");
        return {
          id: descriptor.id,
          status: aggregate.status,
          description: descriptor.description,
          targetKind: descriptor.targetKind,
          ...(exposeRunnableCommand ? sessionActionToolFields(descriptor.id, toolHints) : {}),
          ...(aggregate.executionMode ? { executionMode: aggregate.executionMode } : {}),
          ...(aggregate.requiredScopes ? { requiredScopes: aggregate.requiredScopes } : {}),
          ...(aggregate.scopeVerification ? { scopeVerification: aggregate.scopeVerification } : {}),
          ...(aggregate.unavailableReason
            ? {
                unavailableReasonCode: aggregate.unavailableReason.code,
                unavailableReason: aggregate.unavailableReason.message,
              }
            : {}),
          availabilityBySurface: resolved.availabilityBySurface.map(serializeChatActionAvailability),
        };
      }),
      {
        id: "thread.configure",
        status: canConfigureThread ? "available" : "unavailable",
        description: "Configure runtime options for one of this parent session's Slack threads.",
        ...(canConfigureThread
          ? {
              command: configureThreadHints.command,
              promptHint: configureThreadHints.promptHint,
              constraints: configureThreadHints.constraints,
            }
          : {
              unavailableReasonCode: "parent_runtime_configuration_unavailable",
              unavailableReason: "Runtime configuration requires an authorized Slack channel-root parent.",
            }),
      },
      {
        id: "session.read",
        status: "available",
        description: "Read this session's recent transcript.",
        command: buildCurrentSessionReadCommand(),
        promptHint: toolHints.readSession.promptHint,
        constraints: toolHints.readSession.constraints,
      },
      {
        id: "session.recap",
        status: "available",
        description: "Compute a bounded recap of this session.",
        command: buildCurrentSessionRecapCommand(),
        promptHint: toolHints.recapSession.promptHint,
        constraints: toolHints.recapSession.constraints,
      },
    ],
    recentOwnMessages: {
      total: recentOwnMessages.total,
      limit: recentOwnMessages.limit,
      offset: recentOwnMessages.offset,
      items: recentOwnMessages.items.map((message) => serializeSessionActionMessage(session, message)),
    },
    hints: [
      "Read promptHint and usage.tools before choosing a conversational action.",
      "Use recentOwnMessages.items[].chatId and recentOwnMessages.items[].chatTitle to confirm the group/chat first.",
      "Use recentOwnMessages.items[].commands.delete to remove an accidental message you sent.",
      "Use recentOwnMessages.items[].commands.edit to edit an accidental message you sent.",
      "message.delete and message.edit are scoped to messages sent by this session's agent.",
      "thread.create posts a visible Slack root and starts its child fork immediately.",
      "thread.close is silent to the parent unless --return is supplied.",
    ],
  };
}

function parseSessionActionsLimit(value: string | undefined): number {
  if (!value?.trim()) return 10;
  const parsed = Number.parseInt(value, 10);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    fail("--limit must be a positive integer");
    return 10;
  }
  return Math.min(parsed, 100);
}

function formatTagSlugs(tags: TagBinding[]): string {
  return tags.length > 0 ? tags.map((tag) => tag.tagSlug).join(", ") : "-";
}

function sessionTagLookupIds(session: Pick<SessionEntry, "name" | "sessionKey">): string[] {
  return [session.name, session.sessionKey].filter((value): value is string => Boolean(value?.trim()));
}

function listSessionTags(session: SessionEntry): TagBinding[] {
  const seen = new Set<string>();
  const tags: TagBinding[] = [];
  for (const id of sessionTagLookupIds(session)) {
    for (const binding of searchTagBindingsForSelector({
      selector: { target: `session:${id}` },
    }).bindings) {
      const key = `${binding.tagSlug}:${binding.assetType}:${binding.assetId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      tags.push(binding);
    }
  }
  return tags;
}

function sessionMatchesTag(session: SessionEntry, tagSlug: string | undefined): boolean {
  const canonicalIds = canonicalAssetIdsForTag("session", tagSlug);
  if (!canonicalIds) return true;
  if (canonicalIds.length === 0) return false;
  const allowed = new Set(canonicalIds);
  return sessionTagLookupIds(session).some((id) => allowed.has(id));
}

function buildSessionJson(session: SessionEntry, options: { live?: boolean } = {}): Record<string, unknown> {
  const runtimeId = session.providerSessionId ?? session.sdkSessionId ?? null;
  const lifetimeInput = session.inputTokens ?? 0;
  const lifetimeOutput = session.outputTokens ?? 0;
  const lifetimeContext = session.contextTokens ?? 0;
  const lifetimeTotal = session.totalTokens ?? lifetimeInput + lifetimeOutput;
  const effective = resolveEffectiveSessionSelection(session, session.modelOverride ?? null);
  const runtimeOptions = resolveSessionRuntimeOptions(session);
  return {
    ...session,
    label: session.name ?? session.sessionKey,
    runtimeId,
    effectiveProvider: effective.effectiveProvider,
    providerSource: effective.providerSource,
    effectiveModel: effective.effectiveModel,
    modelSource: effective.modelSource,
    modelPresetId: effective.modelPresetId,
    modelPresetVersion: effective.modelPresetVersion,
    modelError: effective.modelError,
    // Legacy alias. This is a lifetime accumulator, not the live context size.
    tokenTotal: lifetimeTotal,
    lifetimeTokens: {
      input: lifetimeInput,
      output: lifetimeOutput,
      total: lifetimeTotal,
      context: lifetimeContext,
    },
    ephemeral: Boolean(session.ephemeral),
    expiresAt: session.expiresAt ?? null,
    runtimeOptions,
    tags: listSessionTags(session),
    ...(options.live ? { live: getRuntimeLiveStateForSession(session) } : {}),
  };
}

function buildSessionMutationJson(
  action: string,
  before: SessionEntry,
  after: SessionEntry | null,
  changed: boolean,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    action,
    changed,
    sessionKey: before.sessionKey,
    sessionName: before.name ?? null,
    before: buildSessionJson(before),
    after: after ? buildSessionJson(after) : null,
    ...extra,
  };
}

function readPersistedSessionMutation(
  before: SessionEntry,
  command: string,
  persisted: (session: SessionEntry) => boolean,
): SessionEntry {
  const label = before.name ?? before.sessionKey;
  const after = resolveSession(before.sessionKey);
  if (!after || !persisted(after)) {
    fail(
      `sessions ${command} did not persist for ${label}.`,
      `Inspect the session with 'ravi sessions info ${label}' before retrying`,
    );
  }
  return after;
}

function toIsoTimestamp(value: string | number | null | undefined): string {
  if (value === null || value === undefined || value === "") return "";
  if (typeof value === "number") {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? "" : date.toISOString();
  }
  const trimmed = value.trim();
  if (!trimmed) return "";
  if (/^\d{4}-\d{2}-\d{2}T/.test(trimmed)) {
    const date = new Date(trimmed);
    return Number.isNaN(date.getTime()) ? trimmed : date.toISOString();
  }
  // SQLite datetime('now') is UTC without a timezone suffix.
  const normalized = trimmed.includes(" ") ? trimmed.replace(" ", "T") : trimmed;
  const withZone = /(?:[zZ]|[+-]\d{2}:?\d{2})$/.test(normalized) ? normalized : `${normalized}Z`;
  const date = new Date(withZone);
  return Number.isNaN(date.getTime()) ? trimmed : date.toISOString();
}

function normalizeChatDbMessage(message: Message): NormalizedTranscriptMessage {
  const source =
    message.agent_id || message.channel || message.account_id || message.chat_id || message.source_message_id
      ? {
          agentId: message.agent_id ?? null,
          channel: message.channel ?? null,
          accountId: message.account_id ?? null,
          chatId: message.chat_id ?? null,
          sourceMessageId: message.source_message_id ?? null,
        }
      : undefined;
  const createdAt = toIsoTimestamp(message.created_at);
  return {
    role: message.role,
    text: message.content,
    time: createdAt,
    id: message.id,
    ...(createdAt ? { createdAt } : {}),
    ...(source ? { source } : {}),
  };
}

function printNormalizedMessages(messages: NormalizedTranscriptMessage[]): void {
  for (const msg of messages) {
    const who = msg.role === "user" ? "👤" : "🤖";
    const timeStr = msg.time ? ` [${msg.time}]` : "";
    console.log(`${who}${timeStr} ${msg.text}\n`);
  }
}

function parseReadMessageCount(countStr: string | undefined): number {
  const count = Number.parseInt(countStr ?? "20", 10);
  return Number.isFinite(count) && count > 0 ? count : 20;
}

type SessionReadTranscript = {
  messages: NormalizedTranscriptMessage[];
  totalMessages: number;
  transcript: {
    available: boolean;
    source?: string;
    reason?: string;
    sessionName?: string;
    chatId?: string;
    chatIdVariants?: string[];
    agentId?: string;
    providerSessionId?: string;
    path?: string;
    runtimeProvider?: string | null;
  };
};

function loadSessionReadTranscript(session: SessionEntry, maxMessages: number): SessionReadTranscript {
  const sessionLabel = session.name ?? session.sessionKey;
  const chatHistory = getRecentHistory(sessionLabel, maxMessages);
  if (chatHistory.length > 0) {
    const messages = chatHistory.map(normalizeChatDbMessage);
    return {
      messages,
      totalMessages: countHistory(sessionLabel),
      transcript: {
        available: true,
        source: "chat-db",
        sessionName: sessionLabel,
      },
    };
  }

  // A thread shares the platform chat id with its parent and sibling threads.
  // An empty child history is not permission to read that shared chat history.
  if (session.lastThreadId || session.sessionKey.includes(":thread:")) {
    return {
      messages: [],
      totalMessages: 0,
      transcript: { available: true, source: "chat-db", sessionName: sessionLabel },
    };
  }

  const chatIdVariants = resolveSessionChatIdVariants(session);
  const chatDbByChat = getRecentHistoryByChatIds(chatIdVariants, maxMessages, session.agentId);
  if (chatDbByChat.length > 0) {
    const messages = chatDbByChat.map(normalizeChatDbMessage);
    return {
      messages,
      totalMessages: countHistoryByChatIds(chatIdVariants, session.agentId),
      transcript: {
        available: true,
        source: "chat-db-chat-id",
        chatId: resolveSessionChatId(session),
        chatIdVariants,
        agentId: session.agentId,
      },
    };
  }

  const messageMetadata = readMessageMetadataFallback(session, maxMessages);
  if (messageMetadata.length > 0) {
    return {
      messages: messageMetadata,
      totalMessages: messageMetadata.length,
      transcript: {
        available: true,
        source: "message-metadata",
        chatId: resolveSessionChatId(session),
        chatIdVariants,
      },
    };
  }

  const providerSessionId = session.providerSessionId ?? session.sdkSessionId;
  if (!providerSessionId) {
    return {
      messages: [],
      totalMessages: 0,
      transcript: {
        available: false,
        reason: "No runtime session",
      },
    };
  }

  const { readFileSync } = require("node:fs") as typeof import("node:fs");
  const agent = loadRouterConfig().agents[session.agentId];
  const transcript = locateRuntimeTranscript({
    runtimeProvider: session.runtimeProvider,
    providerSessionId,
    agentCwd: session.agentCwd,
    remote: agent?.remote,
  });

  if (!transcript.path) {
    return {
      messages: [],
      totalMessages: 0,
      transcript: {
        available: false,
        reason: transcript.reason ?? "Transcript not found",
        providerSessionId,
      },
    };
  }

  const raw = readFileSync(transcript.path, "utf-8");
  const messages = extractNormalizedTranscriptMessages(raw, session.runtimeProvider);
  const recent = messages.slice(-maxMessages);
  return {
    messages: recent,
    totalMessages: messages.length,
    transcript: {
      available: true,
      source: "provider-transcript",
      path: transcript.path,
      providerSessionId,
      runtimeProvider: session.runtimeProvider ?? null,
    },
  };
}

/** How the CLI delivers a clone's seed: always through the no-authority seed turn (clone-seed-turn.ts). */
export function sessionCloneSeedPublisher(
  requestedBy: RuntimeTurnOriginPrincipal,
  transport: (sessionName: string, payload: Record<string, unknown>) => Promise<void> = publishSessionPrompt,
): SessionCloneDeps["publishSeed"] {
  return async ({ sessionKey, agentId, sessionName, prompt, source }) => {
    await transport(
      sessionName,
      buildSessionCloneSeedTurn({ agentId, sessionKey, sessionName, prompt, source, requestedBy }),
    );
  };
}

/**
 * `sessions clone` with the real stores: the recap the way `sessions recap` reads it, the
 * session row, and the seed published as the new session's first prompt. Also the chat
 * command's default (`/ravi clone`), so the two cannot drift.
 */
export async function runSessionCloneFromCli(
  origin: SessionEntry,
  input: {
    name: string;
    messages: number;
    inviteActorIds: readonly string[];
    execute: boolean;
    /** Who asked. A CLI caller is resolved from its context; the chat command names the contact. */
    principal?: RuntimeTurnOriginPrincipal;
  },
): Promise<SessionClonePlan> {
  ensureSessionCloneProvisioners();
  const principal = input.principal ?? buildRuntimeCallerPrincipal(getContext());
  return runSessionClone(
    {
      origin,
      name: input.name,
      messages: input.messages,
      inviteActorIds: input.inviteActorIds,
      execute: input.execute,
    },
    {
      loadRecap: (session, count) => {
        const loaded = loadSessionReadTranscript(session, count);
        return buildSessionRecap({
          session,
          goal: loadSessionGoalSafe(session.sessionKey),
          tailLimit: count,
          history: {
            available: loaded.transcript.available,
            ...(loaded.transcript.source ? { source: loaded.transcript.source } : {}),
            ...(loaded.transcript.reason ? { reason: loaded.transcript.reason } : {}),
            totalMessages: loaded.totalMessages,
            messages: loaded.messages.map((message) => ({
              role: message.role,
              text: message.text,
              time: message.time,
            })),
          },
        });
      },
      sessionNameTaken: (name) => getSessionByName(name) !== null,
      createSession: ({ sessionKey, agentId, agentCwd, name }) =>
        getOrCreateSession(sessionKey, agentId, agentCwd, { name }),
      publishSeed: sessionCloneSeedPublisher(principal),
    },
  );
}

function loadSessionGoalSafe(sessionKey: string): ReturnType<typeof getSessionGoal> {
  try {
    return getSessionGoal(sessionKey);
  } catch {
    return null;
  }
}

function extractExternalMessageId(value: string | null | undefined): string | null {
  if (!value) return null;
  const parts = value.split("_").filter(Boolean);
  if (parts.length >= 3 && (parts[0] === "true" || parts[0] === "false")) {
    return parts[2] ?? null;
  }
  return value;
}

function findTranscriptInSessionHistory(sessionName: string, externalMessageId: string): string | null {
  const history = getRecentHistory(sessionName, 200);
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const message = history[index];
    if (message.role !== "user") continue;
    if (!message.content.includes(`mid:${externalMessageId}`)) continue;
    const match = message.content.match(/\[Audio\]\s*Transcript:\s*([\s\S]+)/i);
    if (match?.[1]) return match[1].trim();
  }
  return null;
}

function buildMessageMetadataChatIdVariants(chatId: string | undefined): string[] {
  const normalized = chatId?.trim();
  if (!normalized) return [];

  const variants = new Set<string>([normalized]);
  const groupMatch = normalized.match(/^group:(.+)$/i);
  if (groupMatch) {
    variants.add(`${groupMatch[1]}@g.us`);
  }

  const groupJidMatch = normalized.match(/^(.+)@g\.us$/i);
  if (groupJidMatch) {
    variants.add(`group:${groupJidMatch[1]}`);
  }

  const whatsappDmMatch = normalized.match(/^(\d+)@s\.whatsapp\.net$/i);
  if (whatsappDmMatch) {
    variants.add(whatsappDmMatch[1]);
    variants.add(`${whatsappDmMatch[1]}@lid`);
  }

  const lidDmMatch = normalized.match(/^(\d+)@lid$/i);
  if (lidDmMatch) {
    variants.add(lidDmMatch[1]);
    variants.add(`${lidDmMatch[1]}@s.whatsapp.net`);
  }

  if (/^\d+$/.test(normalized)) {
    variants.add(`group:${normalized}`);
    variants.add(`${normalized}@g.us`);
    variants.add(`${normalized}@s.whatsapp.net`);
    variants.add(`${normalized}@lid`);
  }

  return [...variants];
}

function resolveSessionChatId(session: SessionEntry): string | undefined {
  if (session.lastTo?.trim()) return session.lastTo;
  if (session.lastContext) {
    try {
      const parsed = JSON.parse(session.lastContext) as { chatId?: unknown };
      if (typeof parsed.chatId === "string" && parsed.chatId.trim()) return parsed.chatId;
    } catch {
      // Ignore malformed historical context.
    }
  }
  return deriveSourceFromSessionKey(session.sessionKey)?.chatId;
}

function resolveSessionChatIdVariants(session: SessionEntry): string[] {
  return buildMessageMetadataChatIdVariants(resolveSessionChatId(session));
}

function readMessageMetadataFallback(session: SessionEntry, limit: number): NormalizedTranscriptMessage[] {
  const chatId = resolveSessionChatId(session);
  const chatIds = resolveSessionChatIdVariants(session);
  if (!chatId || chatIds.length === 0) return [];

  const rowsById = new Map<string, ReturnType<typeof dbListMessageMetaByChatId>[number]>();
  for (const variant of chatIds) {
    for (const meta of dbListMessageMetaByChatId(variant, limit)) {
      rowsById.set(meta.messageId, meta);
    }
  }

  return [...rowsById.values()]
    .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))
    .slice(0, limit)
    .reverse()
    .map((meta): NormalizedTranscriptMessage | null => {
      const text = meta.transcription?.trim()
        ? `[Audio]\nTranscript:\n${meta.transcription.trim()}`
        : meta.mediaType
          ? `[${meta.mediaType} message${meta.mediaPath ? `: ${meta.mediaPath}` : ""}]`
          : "";
      if (!text) return null;
      const createdAt = toIsoTimestamp(meta.createdAt);
      return {
        role: "user" as const,
        text,
        time: createdAt,
        ...(createdAt ? { createdAt } : {}),
      };
    })
    .filter((message): message is NormalizedTranscriptMessage => message !== null);
}

function buildDeliveryJson(
  session: SessionEntry,
  deliveryBarrier: DeliveryBarrier,
  deliveryBarrierSource: DeliveryBarrierSource,
  source: { channel: string; accountId: string; chatId: string; threadId?: string } | undefined,
  context: ChannelContext | undefined,
): Record<string, unknown> {
  return {
    barrier: deliveryBarrier,
    barrierSource: deliveryBarrierSource,
    source: source ?? null,
    context: context ?? null,
    target: {
      sessionKey: session.sessionKey,
      sessionName: session.name ?? null,
      agentId: session.agentId,
    },
  };
}

function buildSendThreadJson(prepared: PreparedThreadHandoff): Record<string, unknown> {
  return {
    id: prepared.thread.id,
    slug: prepared.thread.slug ?? null,
    title: prepared.thread.title,
    status: prepared.thread.status,
    created: prepared.createdThread,
    entryId: prepared.entry.id,
    handoff: {
      id: prepared.handoff.id,
      status: prepared.handoff.status,
      snapshotHash: prepared.handoff.snapshotHash ?? null,
      snapshotVersion: prepared.handoff.snapshotVersion ?? null,
      includedEntryIds: prepared.handoff.includedEntryIds,
      includedLinkIds: prepared.handoff.includedLinkIds,
      deliveredAt: prepared.handoff.deliveredAt ?? null,
    },
  };
}

function errorToMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function buildRelatedContextJson(context: ContextRecord): Record<string, unknown> {
  const { contextKey: _contextKey, ...safeContext } = context;
  void _contextKey;
  return {
    ...safeContext,
    status: formatContextStatus(context),
    sourceSummary: formatContextSource(context) ?? null,
  };
}

interface EffectiveSessionModel {
  effectiveProvider: string;
  providerSource: string;
  effectiveModel: string | null;
  modelSource: string | null;
  modelPresetId: string | null;
  modelPresetVersion: number | null;
  modelError: string | null;
}

function resolveEffectiveSessionSelection(session: SessionEntry, modelOverride: string | null): EffectiveSessionModel {
  const routerConfig = loadRouterConfig();
  const agent = routerConfig.agents[session.agentId] ?? routerConfig.agents[routerConfig.defaultAgent];
  const candidate = modelOverride === null ? { ...session, modelOverride: undefined } : { ...session, modelOverride };
  const resolved = resolveEffectiveSessionRuntime({ session: candidate, agent });
  return {
    effectiveProvider: resolved.provider.value,
    providerSource: resolved.provider.source,
    effectiveModel: resolved.model.value,
    modelSource: resolved.model.source,
    modelPresetId: resolved.model.presetId,
    modelPresetVersion: resolved.model.presetVersion,
    modelError: resolved.model.error,
  };
}

function resolveEffectiveSessionModel(session: SessionEntry, modelOverride: string | null): string {
  return resolveEffectiveSessionSelection(session, modelOverride).effectiveModel ?? "";
}

function resolveSessionRuntimeOptions(session: SessionEntry): {
  provider: { value: string; source: string };
  model: { value: string | null; source: string | null };
  effort: { value: NonNullable<SessionEntry["effortOverride"]>; source: string };
  thinking: { value: SessionEntry["thinkingLevel"] | null; source: string | null };
} {
  const routerConfig = loadRouterConfig();
  const agent = routerConfig.agents[session.agentId] ?? routerConfig.agents[routerConfig.defaultAgent];
  const resolved = resolveEffectiveSessionRuntime({ session, agent });
  return {
    provider: resolved.provider,
    model: { value: resolved.model.value, source: resolved.model.source },
    effort: resolved.effort,
    thinking: resolved.thinking,
  };
}

function resolveEffectiveSessionEffort(
  session: SessionEntry,
  effortOverride: SessionEntry["effortOverride"] | null,
): {
  effort: NonNullable<SessionEntry["effortOverride"]>;
  source: "session_override" | "agent_default" | "global_default" | "runtime_default";
} {
  const candidate =
    effortOverride === null ? { ...session, effortOverride: undefined } : { ...session, effortOverride };
  const resolved = resolveSessionRuntimeOptions(candidate).effort;
  return {
    effort: resolved.value,
    source: resolved.source as "session_override" | "agent_default" | "global_default" | "runtime_default",
  };
}

interface SessionMutationAuditSnapshot {
  sessionKey: string;
  sessionName?: string;
  agentId: string;
  agentCwd?: string;
  chatType?: string;
  channel?: string;
  accountId?: string;
  groupIdHash?: string;
  displayName?: string;
  runtimeProvider?: string;
  runtimeProviderOverride?: string;
  runtimeSessionDisplayIdHash?: string;
  providerSessionIdHash?: string;
  sdkSessionIdHash?: string;
  hasRuntimeSessionParams: boolean;
  systemSent?: boolean;
  abortedLastRun?: boolean;
  compactionCount?: number;
  createdAt: number;
  updatedAt: number;
}

function buildSessionMutationAuditSnapshot(session: SessionEntry): SessionMutationAuditSnapshot {
  return {
    sessionKey: session.sessionKey,
    ...(session.name ? { sessionName: session.name } : {}),
    agentId: session.agentId,
    ...(session.agentCwd ? { agentCwd: session.agentCwd } : {}),
    ...(session.chatType ? { chatType: session.chatType } : {}),
    ...(session.channel ? { channel: session.channel } : {}),
    ...(session.accountId ? { accountId: session.accountId } : {}),
    ...(session.groupId ? { groupIdHash: hashForAudit(session.groupId) } : {}),
    ...(session.displayName ? { displayName: session.displayName } : {}),
    ...(session.runtimeProvider ? { runtimeProvider: session.runtimeProvider } : {}),
    ...(session.runtimeProviderOverride ? { runtimeProviderOverride: session.runtimeProviderOverride } : {}),
    ...(session.runtimeSessionDisplayId
      ? {
          runtimeSessionDisplayIdHash: hashForAudit(session.runtimeSessionDisplayId),
        }
      : {}),
    ...(session.providerSessionId ? { providerSessionIdHash: hashForAudit(session.providerSessionId) } : {}),
    ...(session.sdkSessionId ? { sdkSessionIdHash: hashForAudit(session.sdkSessionId) } : {}),
    hasRuntimeSessionParams: Boolean(session.runtimeSessionParams),
    ...(session.systemSent !== undefined ? { systemSent: session.systemSent } : {}),
    ...(session.abortedLastRun !== undefined ? { abortedLastRun: session.abortedLastRun } : {}),
    ...(session.compactionCount !== undefined ? { compactionCount: session.compactionCount } : {}),
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
  };
}

async function emitSessionMutationAudit(
  operation: "reset" | "delete" | "prune",
  phase: "requested" | "completed",
  payload: {
    cliInvocation: CliInvocationMetadata;
    before: SessionMutationAuditSnapshot;
    after?: SessionMutationAuditSnapshot | null;
    changed?: boolean;
    revokedContexts?: number;
    durationMs?: number;
  },
): Promise<void> {
  await nats
    .emit(`ravi.session.${operation}.${phase}`, {
      operation,
      phase,
      timestamp: new Date().toISOString(),
      actor: "cli",
      actorSessionKey: "_cli",
      sessionKey: payload.before.sessionKey,
      ...(payload.before.sessionName ? { sessionName: payload.before.sessionName } : {}),
      cliInvocation: payload.cliInvocation,
      before: payload.before,
      ...(payload.after !== undefined ? { after: payload.after } : {}),
      ...(payload.changed !== undefined ? { changed: payload.changed } : {}),
      ...(payload.revokedContexts !== undefined ? { revokedContexts: payload.revokedContexts } : {}),
      ...(payload.durationMs !== undefined ? { durationMs: payload.durationMs } : {}),
    })
    .catch(() => {});
}

type StreamTerminalState =
  | { kind: "complete" }
  | { kind: "failed"; error: string }
  | { kind: "interrupted"; error: string }
  | { kind: "timeout" };

/** Turn usage the provider never reported renders `unknown`, never `0` (sessions/turn-output inv. 7). */
function formatTurnTokens(n: number | null): string {
  return n === null ? "unknown" : formatTokens(n);
}

function sumKnownTokens(...values: Array<number | null>): number | null {
  return values.every((value) => value === null) ? null : values.reduce<number>((sum, value) => sum + (value ?? 0), 0);
}

function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

function formatDurationMs(value: number | null | undefined): string {
  if (value === null || value === undefined) return "-";
  if (value < 1000) return `${Math.round(value)}ms`;
  if (value < 60_000) return `${(value / 1000).toFixed(1)}s`;
  return `${(value / 60_000).toFixed(1)}m`;
}

function formatCostUsd(value: number | null | undefined): string {
  const n = value ?? 0;
  if (n <= 0) return "$0";
  if (n < 0.01) return `$${n.toFixed(4)}`;
  return `$${n.toFixed(2)}`;
}

function parseDurationMs(str: string): number | null {
  const match = str.match(/^(\d+(?:\.\d+)?)\s*(m|min|h|hr|d)$/i);
  if (!match) return null;
  const value = parseFloat(match[1]);
  const unit = match[2].toLowerCase();
  if (unit === "m" || unit === "min") return value * 60_000;
  if (unit === "h" || unit === "hr") return value * 3_600_000;
  if (unit === "d") return value * 86_400_000;
  return null;
}

function formatDate(ts: number): string {
  return new Date(ts).toLocaleString("pt-BR", {
    timeZone: "America/Sao_Paulo",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function timeAgo(ts: number): string {
  const diff = Date.now() - ts;
  if (diff < 0) return "now";
  const mins = Math.floor(diff / 60_000);
  if (mins < 1) return "now";
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d ago`;
  const months = Math.floor(days / 30);
  return `${months}mo ago`;
}

function normalizeOptionalFilter(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function sessionLabel(session: SessionEntry): string {
  return session.name ?? session.sessionKey;
}

function matchesSessionPrefix(session: SessionEntry, prefix: string | undefined): boolean {
  if (!prefix) return true;
  const normalized = prefix.toLowerCase();
  return (
    session.sessionKey.toLowerCase().startsWith(normalized) ||
    (session.name?.toLowerCase().startsWith(normalized) ?? false)
  );
}

function buildPruneSessionJson(session: SessionEntry, now: number): Record<string, unknown> {
  const inactiveMs = Math.max(0, now - session.updatedAt);
  return {
    sessionKey: session.sessionKey,
    name: session.name ?? null,
    label: sessionLabel(session),
    agentId: session.agentId,
    runtimeProvider: session.runtimeProvider ?? null,
    updatedAt: session.updatedAt,
    updatedAtIso: new Date(session.updatedAt).toISOString(),
    inactiveMs,
    inactiveFor: timeAgo(session.updatedAt),
    createdAt: session.createdAt,
    ephemeral: Boolean(session.ephemeral),
    expiresAt: session.expiresAt ?? null,
    tokenTotal:
      session.totalTokens ?? (session.inputTokens ?? 0) + (session.outputTokens ?? 0) + (session.contextTokens ?? 0),
  };
}

function buildSessionGoalJson(goal: SessionGoal | null): Record<string, unknown> | null {
  if (!goal) return null;
  return {
    sessionKey: goal.sessionKey,
    goalId: goal.goalId,
    objective: goal.objective,
    status: goal.status,
    tokenBudget: goal.tokenBudget ?? null,
    tokensUsed: goal.tokensUsed,
    timeUsedSeconds: goal.timeUsedSeconds,
    taskId: goal.taskId ?? null,
    projectId: goal.projectId ?? null,
    blockedReason: goal.blockedReason ?? null,
    createdAt: goal.createdAt,
    updatedAt: goal.updatedAt,
  };
}

function parseIntegerOption(
  value: string | undefined,
  label: string,
  options: { positive?: boolean } = {},
): number | undefined {
  if (value === undefined) return undefined;
  if (!/^-?\d+$/.test(value.trim())) {
    throw new Error(`${label} must be an integer`);
  }
  const parsed = Number.parseInt(value, 10);
  if (!Number.isSafeInteger(parsed)) {
    throw new Error(`${label} must be a safe integer`);
  }
  if (options.positive ? parsed <= 0 : parsed < 0) {
    throw new Error(options.positive ? `${label} must be positive` : `${label} must be non-negative`);
  }
  return parsed;
}

function printSessionGoal(goal: SessionGoal | null, session: SessionEntry): void {
  const label = session.name ?? session.sessionKey;
  if (!goal) {
    console.log(`No goal set for session: ${label}`);
    return;
  }

  console.log(`\nGoal for ${label}\n`);
  console.log(`  Status: ${goal.status}`);
  console.log(`  Objective: ${goal.objective}`);
  console.log(
    `  Tokens: ${formatTokens(goal.tokensUsed)}${goal.tokenBudget ? ` / ${formatTokens(goal.tokenBudget)}` : ""}`,
  );
  console.log(`  Time: ${goal.timeUsedSeconds}s`);
  if (goal.taskId) console.log(`  Task: ${goal.taskId}`);
  if (goal.projectId) console.log(`  Project: ${goal.projectId}`);
  if (goal.blockedReason) console.log(`  Blocked reason: ${goal.blockedReason}`);
  console.log();
}

function extractRuntimeTerminalError(data: Record<string, unknown>): string | undefined {
  const error = data.error;
  if (typeof error === "string" && error.trim()) return error;
  if (error && typeof error === "object") {
    const message = (error as { message?: unknown }).message;
    if (typeof message === "string" && message.trim()) return message;
  }
  return undefined;
}

function formatWaitTimeoutError(sessionName: string): string {
  const seconds = Math.round(SEND_TIMEOUT_MS / 1000);
  return `Timed out waiting for response from ${sessionName} after ${seconds}s`;
}

const SESSION_UPDATE_USAGE_HINT = "Fix the value named in the message; see: ravi sessions update --help";

/**
 * The command that puts the changed axes back to their previous values. It skips
 * the probe on purpose: this is an explicit restoration, and re-probing could
 * fail again for the same reason and roll the session back onto the
 * configuration that was left unproven. `clear` stands for an axis that had no
 * override. Returns null when a changed axis' previous id is not representable
 * (a legacy value outside the format the envelope accepts): such an id could be
 * refused by the validator or expand as a shell glob, so no command is built.
 */
/** Plain-language step for a failed runtime probe, by where it stopped. */
function describeRuntimeProbePhase(phase: RuntimeProbeResult["phase"]): string {
  switch (phase) {
    case "provider":
      return "loading the runtime provider";
    case "credential":
      return "choosing a managed credential";
    case "session-start":
      return "starting the provider session";
    case "turn":
      return "running the test turn";
    default:
      return "running the probe";
  }
}

/**
 * What the operator does next after a rolled-back probe, by the step that failed.
 * Like sessionRuntimeRestoreCommand, the preview command is only built from ids the
 * envelope accepts: an id outside that format (a model such as `name[1m]`, a legacy
 * agent id) could be refused by the validator or expand as a shell glob, so the
 * step is then given in words, without a command.
 */
export function runtimeProbeFailureNextStep(
  probe: Pick<RuntimeProbeResult, "phase" | "provider" | "model" | "upstreamProvider" | "timedOut">,
  agentId: string | undefined,
): string {
  if (probe.phase === "credential") {
    const fix = "Fix that credential (model or agent allowlist, upstream, health) or add one";
    const ids = [probe.provider, probe.model, probe.upstreamProvider, agentId].filter(
      (value): value is string => typeof value === "string" && value.length > 0,
    );
    if (ids.some((value) => projectRuntimeUpdateAxisValue(value) === undefined)) {
      return `No credential in the pool can serve this provider and model; each refusal and its reason is in the error. ${fix}, confirm with ravi runtime credentials select (provider, model, upstream and agent of this session; ${UNREPRESENTABLE_PROBE_ID}), then retry ravi sessions update`;
    }
    const agent = agentId ? ` --agent ${agentId}` : "";
    const upstream = probe.upstreamProvider ? ` --upstream ${probe.upstreamProvider}` : "";
    return `No credential in the pool can serve ${probe.provider}/${probe.model}; each refusal and its reason is in the error. ${fix}, confirm with ravi runtime credentials select --provider ${probe.provider} --model ${probe.model}${upstream}${agent} --json, then retry ravi sessions update`;
  }
  if (probe.timedOut) {
    return "The provider did not answer within the probe timeout; retry with a larger --probe-timeout or check the provider's health, then retry ravi sessions update";
  }
  return "Pick a model/provider this installation can run (see the probe error), then retry ravi sessions update";
}

function sessionRuntimeRestoreCommand(
  label: string,
  changed: { provider: boolean; model: boolean; effort: boolean; thinking: boolean },
  before: {
    runtimeProviderOverride: string | null;
    modelOverride: string | null;
    effortOverride: string | null;
    thinkingLevel: string | null;
  },
): string | null {
  const flags: Array<[boolean, string, string | null]> = [
    [changed.provider, "--provider", before.runtimeProviderOverride],
    [changed.model, "--model", before.modelOverride],
    [changed.effort, "--effort", before.effortOverride],
    [changed.thinking, "--thinking", before.thinkingLevel],
  ];
  const axes: string[] = [];
  for (const [isChanged, flag, value] of flags) {
    if (!isChanged) continue;
    if (projectRuntimeUpdateAxisValue(value) === undefined) return null;
    axes.push(`${flag} ${value ?? "clear"}`);
  }
  return `ravi sessions update ${label} ${axes.join(" ")} --skip-probe`;
}

const UNREPRESENTABLE_PROBE_ID = "an id is outside the accepted format, so no command is built";

const UNREPRESENTABLE_PREVIOUS_VALUE = "a previous value is outside the accepted id format";

interface RuntimeSnapshotShape {
  runtimeProviderOverride: string | null;
  modelOverride: string | null;
  effortOverride: string | null;
  thinkingLevel: string | null;
}

function sameRuntimeSnapshot(left: RuntimeSnapshotShape, right: RuntimeSnapshotShape): boolean {
  return (
    left.runtimeProviderOverride === right.runtimeProviderOverride &&
    left.modelOverride === right.modelOverride &&
    left.effortOverride === right.effortOverride &&
    left.thinkingLevel === right.thinkingLevel
  );
}

function failSessionUsage(op: string, message: string, suggestedAction: string, asJson?: boolean): never {
  contractFail(op, "USAGE_ERROR", message, {
    ...{
      asJson,
      exitCode: CONTRACT_EXIT_USAGE,
      details: { suggestedAction },
    },
    diagnostic: errorDiagnostic(message, { operation: op }),
  });
}

function failSessionRelay(op: string, error: unknown, asJson?: boolean): never {
  if (error instanceof ContractError) throw error;
  // A failure the shared boundary classifies (a typed publish timeout, the internal bus, a full
  // disk, state not prepared) keeps its own code, retry flags and next step.
  const classified = mapExecutionErrorToContractError(op, error);
  if (classified.code !== "UNHANDLED_ERROR") throw classified;
  // The caller is an agent or the operator: the real cause, not the chat sentence for a failed turn.
  contractFail(op, "SESSION_RELAY_FAILED", operatorRuntimeFailureDetail(error), {
    ...{
      asJson,
      details: {
        suggestedAction: "Confirm the daemon and NATS runtime are available (ravi daemon status), then retry",
      },
    },
    diagnostic: errorDiagnostic(error, { operation: op }),
  });
}

function resolveDeliveryBarrierOptionWithDefault(
  value: string | undefined,
  fallback: DeliveryBarrier,
  options: { steer?: boolean; immediate?: boolean; op: string; asJson?: boolean },
): { barrier: DeliveryBarrier; source: DeliveryBarrierSource } {
  const barrier = normalizeDeliveryBarrier(value);
  if (options.immediate && options.steer) {
    failSessionUsage(
      options.op,
      "--immediate cannot be combined with --steer.",
      "Use either --immediate or --steer, not both",
      options.asJson,
    );
  }
  if (options.immediate) {
    if (value && barrier !== "immediate_interrupt") {
      failSessionUsage(
        options.op,
        "--immediate cannot be combined with a non-immediate --barrier value.",
        "Use --immediate without --barrier, or pass --barrier immediate / p0",
        options.asJson,
      );
    }
    return { barrier: "immediate_interrupt", source: "explicit" };
  }
  if (options.steer) {
    if (value && barrier !== "after_tool") {
      failSessionUsage(
        options.op,
        "--steer cannot be combined with a non-steer --barrier value.",
        "Use --steer without --barrier, or pass --barrier steer / p1",
        options.asJson,
      );
    }
    return { barrier: "after_tool", source: "explicit" };
  }
  if (!value) {
    return { barrier: fallback, source: "default" };
  }
  if (!barrier) {
    failSessionUsage(
      options.op,
      `Unknown delivery barrier: ${value}. Use p0, p1, p2, p3 or the named aliases.`,
      "Pass a valid --barrier value: followup, steer, p0, p1, p2, p3",
      options.asJson,
    );
  }
  return { barrier, source: "explicit" };
}

function trimDebugText(value: string, max = 160): string {
  const normalized = value.replace(/\s+/g, " ").trim();
  if (!normalized) return "";
  return normalized.length <= max ? normalized : `${normalized.slice(0, max - 3)}...`;
}

function formatDebugPayload(topic: string, data: Record<string, unknown>): string {
  if (topic.endsWith(".prompt")) {
    return trimDebugText(typeof data.prompt === "string" ? data.prompt : "");
  }

  if (topic.endsWith(".response")) {
    return trimDebugText(typeof data.response === "string" ? data.response : "");
  }

  if (topic.endsWith(".stream")) {
    return trimDebugText(typeof data.chunk === "string" ? data.chunk : "");
  }

  if (topic.endsWith(".tool")) {
    const event = typeof data.event === "string" ? data.event : "event";
    const toolName = typeof data.toolName === "string" ? data.toolName : "tool";
    const duration =
      typeof data.durationMs === "number" && Number.isFinite(data.durationMs)
        ? ` ${Math.round(data.durationMs)}ms`
        : "";
    const suffix = data.isError === true ? " error" : "";
    return `${toolName} ${event}${duration}${suffix}`.trim();
  }

  if (topic.endsWith(".runtime") || topic.endsWith(".claude")) {
    const type = typeof data.type === "string" ? data.type : "";
    const subtype = typeof data.subtype === "string" ? `.${data.subtype}` : "";
    const status = typeof data.status === "string" ? ` status=${data.status}` : "";
    const error = extractRuntimeTerminalError(data);
    return `${type}${subtype}${status}${error ? ` error=${trimDebugText(error, 80)}` : ""}`.trim();
  }

  if (topic.endsWith(".delivery")) {
    const messageId = typeof data.messageId === "string" ? data.messageId : "";
    const emitId = typeof data.emitId === "string" ? data.emitId : "";
    return [messageId && `messageId=${messageId}`, emitId && `emitId=${emitId}`].filter(Boolean).join(" ");
  }

  if (topic === "ravi.approval.request" || topic === "ravi.approval.response") {
    const type = typeof data.type === "string" ? data.type : "approval";
    const approved = typeof data.approved === "boolean" ? ` approved=${data.approved}` : "";
    return `${type}${approved}`;
  }

  return trimDebugText(JSON.stringify(data));
}

function formatDebugLine(topic: string, data: Record<string, unknown>, asJson?: boolean): string {
  const time = new Date().toLocaleTimeString("pt-BR", {
    timeZone: "America/Sao_Paulo",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  if (asJson) {
    return JSON.stringify({ time, topic, data });
  }

  const label = topic.replace(/^ravi\./, "");
  const summary = formatDebugPayload(topic, data);
  return summary ? `[${time}] ${label} :: ${summary}` : `[${time}] ${label}`;
}

type AdapterInspectionState = "live" | "dead" | "unbound" | "protocol-invalid" | "stopped" | "configured";

function stringifyInspectionValue(value: unknown, max = 160): string {
  if (value === null || value === undefined) {
    return "(none)";
  }

  const rendered =
    typeof value === "string"
      ? value
      : (() => {
          try {
            return JSON.stringify(value);
          } catch {
            return String(value);
          }
        })();

  return rendered.length <= max ? rendered : `${rendered.slice(0, max - 3)}...`;
}

function formatContextStatus(context: ContextRecord): "active" | "expired" | "revoked" {
  if (context.revokedAt && context.revokedAt <= Date.now()) return "revoked";
  if (context.expiresAt && context.expiresAt <= Date.now()) return "expired";
  return "active";
}

function formatContextSource(context: ContextRecord): string | undefined {
  if (!context.source) return undefined;
  const thread = context.source.threadId ? `#${context.source.threadId}` : "";
  return `${context.source.channel}/${context.source.accountId}/${context.source.chatId}${thread}`;
}

function readContextMetadata(context: ContextRecord, key: string): string | undefined {
  const value = context.metadata?.[key];
  return typeof value === "string" && value.trim() ? value : undefined;
}

function formatContextInspectionLine(context: ContextRecord): string {
  const parts = [formatContextStatus(context), context.contextId, context.kind, `caps=${context.capabilities.length}`];

  const source = formatContextSource(context);
  if (source) parts.push(`source=${source}`);

  const runtimeProvider = readContextMetadata(context, "runtimeProvider");
  if (runtimeProvider) parts.push(`provider=${runtimeProvider}`);

  const parentContextId = readContextMetadata(context, "parentContextId");
  if (parentContextId) parts.push(`parent=${parentContextId}`);

  const issuedFor = readContextMetadata(context, "issuedFor");
  if (issuedFor) parts.push(`issuedFor=${issuedFor}`);

  const issuanceMode = readContextMetadata(context, "issuanceMode");
  if (issuanceMode) parts.push(`mode=${issuanceMode}`);

  if (context.lastUsedAt) {
    parts.push(`lastUsed=${formatDate(context.lastUsedAt)}`);
  }

  return parts.join(" ");
}

function resolveAdapterInspectionState(
  adapter: SessionAdapterRecord,
  snapshot: SessionAdapterDebugSnapshot | null,
): AdapterInspectionState {
  if (!snapshot) {
    if (adapter.status === "broken") return "dead";
    if (adapter.status === "stopped") return "stopped";
    if (adapter.status === "configured") return "configured";
    return "unbound";
  }

  if (snapshot.lastProtocolError) {
    return "protocol-invalid";
  }

  const bound = Boolean(snapshot.bind.contextId);
  if (!bound) {
    return "unbound";
  }

  if (snapshot.health.state === "running" && adapter.status === "running") {
    return "live";
  }

  if (snapshot.health.state === "broken" || adapter.status === "broken") {
    return "dead";
  }

  if (snapshot.health.state === "stopped") {
    return "stopped";
  }

  return "configured";
}

function formatAdapterInspectionLine(
  adapter: SessionAdapterRecord,
  snapshot: SessionAdapterDebugSnapshot | null,
): string {
  const state = resolveAdapterInspectionState(adapter, snapshot);
  const parts = [adapter.name, state, `transport=${adapter.transport}`];

  parts.push(`status=${adapter.status}`);
  if (snapshot?.health.state) {
    parts.push(`health=${snapshot.health.state}`);
  }

  const contextId = snapshot?.bind.contextId;
  if (contextId) {
    parts.push(`ctx=${contextId}`);
  }

  const cliName = snapshot?.bind.cliName ?? adapter.definition.bindings.context.cliName;
  if (cliName) {
    parts.push(`cli=${cliName}`);
  }

  if (typeof snapshot?.health.pendingCommands === "number") {
    parts.push(`pending=${snapshot.health.pendingCommands}`);
  }

  const lastError =
    snapshot?.lastProtocolError?.reason ??
    snapshot?.lastProtocolError?.message ??
    snapshot?.health.lastError ??
    adapter.lastError;
  if (typeof lastError === "string" && lastError.trim()) {
    parts.push(`error=${trimDebugText(lastError, 60)}`);
  }

  return parts.join(" ");
}

function buildSuggestedDebugCommands(
  session: SessionEntry,
  contexts: ContextRecord[],
  adapters: SessionAdapterRecord[],
): string[] {
  const target = session.name ?? session.sessionKey;
  const commands = [
    `ravi sessions debug ${target}`,
    `ravi sessions read ${target}`,
    buildSessionActionsCommand(target),
    `ravi agents session ${session.agentId}`,
    `ravi agents debug ${session.agentId} ${target}`,
    `ravi context list --session ${session.sessionKey}`,
    `ravi adapters list --session ${session.sessionKey}`,
  ];

  if (contexts.length > 0) {
    commands.push(`ravi context info ${contexts[0]!.contextId}`);
  }

  for (const adapter of adapters.slice(0, 3)) {
    commands.push(`ravi adapters show ${adapter.adapterId}`);
  }

  return commands;
}

function formatTraceTimestamp(ts: number): string {
  const time = new Date(ts).toLocaleTimeString("pt-BR", {
    timeZone: "America/Sao_Paulo",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
  return `${time}.${String(new Date(ts).getMilliseconds()).padStart(3, "0")}`;
}

function formatTraceDateTime(ts: number | null): string {
  if (!ts) return "(none)";
  return new Date(ts).toISOString();
}

function formatTraceSha(sha: string | null | undefined): string {
  if (!sha) return "(none)";
  return `sha256:${sha.slice(0, 12)}`;
}

function compactTraceText(value: string | null | undefined, max = 180): string | null {
  const text = value?.replace(/\s+/g, " ").trim();
  if (!text) return null;
  return text.length <= max ? text : `${text.slice(0, max - 3)}...`;
}

function quoteTraceText(value: string | null | undefined, max = 180): string | null {
  const text = compactTraceText(value, max);
  return text ? JSON.stringify(text) : null;
}

function isTraceJsonRecord(value: JsonValue | null): value is Record<string, JsonValue> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function getTraceJsonString(value: JsonValue | null, key: string): string | null {
  if (!isTraceJsonRecord(value)) return null;
  const item = value[key];
  if (typeof item === "string" && item.trim()) return item;
  if (typeof item === "number" || typeof item === "boolean") return String(item);
  return null;
}

function getTraceJsonNumber(value: JsonValue | null, key: string): number | null {
  if (!isTraceJsonRecord(value)) return null;
  const item = value[key];
  if (typeof item === "number" && Number.isFinite(item)) return item;
  if (typeof item === "string" && item.trim() && Number.isFinite(Number(item))) return Number(item);
  return null;
}

function getTraceJsonStringArray(value: JsonValue | null, key: string): string[] {
  if (!isTraceJsonRecord(value)) return [];
  const item = value[key];
  if (!Array.isArray(item)) return [];
  return item.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0);
}

function stringifyTraceJson(value: unknown, pretty = false): string {
  try {
    return JSON.stringify(value, null, pretty ? 2 : 0);
  } catch {
    return String(value);
  }
}

function indentTraceBlock(value: string, prefix = "    "): string[] {
  return value.split(/\r?\n/).map((line) => `${prefix}${line}`);
}

function formatTraceSource(event: SessionEventRecord): string | null {
  const parts = [
    event.sourceChannel,
    event.sourceAccountId,
    event.sourceChatId,
    event.sourceThreadId ? `#${event.sourceThreadId}` : null,
  ].filter(Boolean);
  return parts.length > 0 ? parts.join("/") : null;
}

function formatTraceCanonical(event: SessionEventRecord): string | null {
  const parts = [
    event.canonicalChatId ? `chat=${event.canonicalChatId}` : null,
    event.actorType ? `actor=${event.actorType}` : null,
    event.contactId ? `contact=${event.contactId}` : null,
    event.actorAgentId ? `actorAgent=${event.actorAgentId}` : null,
    event.platformIdentityId ? `platformIdentity=${event.platformIdentityId}` : null,
    event.normalizedSenderId ? `sender=${event.normalizedSenderId}` : null,
  ].filter(Boolean);
  return parts.length > 0 ? parts.join(" ") : null;
}

function formatTraceWindow(trace: SessionTraceQueryResult): string {
  const since = trace.filters.since;
  const until = trace.filters.until;
  if (!since && !until) return "all";
  if (since && until) return `${formatTraceDateTime(since)}..${formatTraceDateTime(until)}`;
  if (since) return `since ${formatTraceDateTime(since)}`;
  return `until ${formatTraceDateTime(until)}`;
}

const DEFAULT_TRACE_LIMIT = 200;

function parseTraceLimit(value: string | undefined): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (!/^\d+$/.test(value)) {
    throw new Error(`Invalid trace limit: ${value}. Use a positive integer.`);
  }
  const limit = Number.parseInt(value, 10);
  if (!Number.isSafeInteger(limit) || limit <= 0) {
    throw new Error(`Invalid trace limit: ${value}. Use a positive integer.`);
  }
  return limit;
}

function getTurnForEvent(trace: SessionTraceQueryResult, event: SessionEventRecord): SessionTurnRecord | null {
  if (!event.turnId) return null;
  return trace.turns.find((turn) => turn.turnId === event.turnId) ?? null;
}

function getBlob(trace: SessionTraceQueryResult, sha: string | null | undefined): SessionTraceBlobRecord | null {
  if (!sha) return null;
  return trace.blobsBySha256[sha] ?? null;
}

function blobContent(blob: SessionTraceBlobRecord): string {
  if (blob.contentText !== null) return blob.contentText;
  return stringifyTraceJson(blob.contentJson, true);
}

function formatBlobLines(label: string, blob: SessionTraceBlobRecord): string[] {
  const suffix = blob.redacted ? " redacted=true" : "";
  return [
    `${label}=${formatTraceSha(blob.sha256)} kind=${blob.kind} bytes=${blob.sizeBytes}${suffix}`,
    ...indentTraceBlock(blobContent(blob)),
  ];
}

function traceEventSortKey(event: SessionEventRecord): string {
  return `${String(event.timestamp).padStart(16, "0")}:1:${String(event.seq).padStart(8, "0")}:${String(event.id).padStart(8, "0")}`;
}

function traceTurnSortKey(turn: SessionTurnRecord): string {
  return `${String(turn.startedAt).padStart(16, "0")}:0:${turn.turnId}`;
}

interface TracePromptPrintOptions {
  raw?: boolean;
  showSystemPrompt?: boolean;
  showUserPrompt?: boolean;
  sessionSystemPromptSha?: string | null;
}

function buildTraceEventDetailLines(
  trace: SessionTraceQueryResult,
  event: SessionEventRecord,
  options: TracePromptPrintOptions,
): string[] {
  const lines: string[] = [];
  const ids = [
    event.runId ? `run=${event.runId}` : null,
    event.turnId ? `turn=${event.turnId}` : null,
    event.status ? `status=${event.status}` : null,
    event.provider ? `provider=${event.provider}` : null,
    event.model ? `model=${event.model}` : null,
    typeof event.durationMs === "number" ? `duration=${Math.round(event.durationMs)}ms` : null,
  ].filter(Boolean);
  if (ids.length > 0) lines.push(ids.join(" "));

  const source = formatTraceSource(event);
  if (source || event.messageId) {
    lines.push(
      [source ? `source=${source}` : null, event.messageId ? `messageId=${event.messageId}` : null]
        .filter(Boolean)
        .join(" "),
    );
  }
  const canonical = formatTraceCanonical(event);
  if (canonical) {
    lines.push(canonical);
  }

  if (event.eventType === "adapter.request") {
    const payload = event.payloadJson;
    const resume = getTraceJsonString(payload, "resume");
    const fork = getTraceJsonString(payload, "fork");
    const cwd = getTraceJsonString(payload, "cwd");
    const systemPromptSha =
      getTraceJsonString(payload, "system_prompt_sha256") ?? getTurnForEvent(trace, event)?.systemPromptSha256;
    const userPromptSha =
      getTraceJsonString(payload, "user_prompt_sha256") ?? getTurnForEvent(trace, event)?.userPromptSha256;
    const requestBlobSha =
      getTraceJsonString(payload, "request_blob_sha256") ?? getTurnForEvent(trace, event)?.requestBlobSha256;
    const systemChars = getTraceJsonNumber(payload, "system_prompt_chars");
    const userChars = getTraceJsonNumber(payload, "user_prompt_chars");
    const sections = getTraceJsonStringArray(payload, "system_prompt_sections");

    if (resume !== null || fork !== null) {
      lines.push(
        [resume !== null ? `resume=${resume}` : null, fork !== null ? `fork=${fork}` : null].filter(Boolean).join(" "),
      );
    }
    if (cwd) lines.push(`cwd=${cwd}`);
    // A relayed turn has no channel source, so the actor columns above stay empty: say who it acts for.
    const actingFor = readTurnActingFor(isTraceJsonRecord(payload) ? payload.acting_for : undefined);
    if (actingFor) lines.push(formatTurnActingFor(actingFor));
    lines.push(
      [
        `systemPrompt=${formatTraceSha(systemPromptSha)}`,
        systemChars !== null ? `chars=${systemChars}` : null,
        sections.length > 0 ? `sections=${sections.join(",")}` : null,
      ]
        .filter(Boolean)
        .join(" "),
    );
    lines.push(
      [
        `userPrompt=${formatTraceSha(userPromptSha)}`,
        userChars !== null ? `chars=${userChars}` : null,
        event.preview ? `preview=${quoteTraceText(event.preview)}` : null,
      ]
        .filter(Boolean)
        .join(" "),
    );
    // The turn snapshot is folded into its adapter request: keep its usage and output state.
    const turn = getTurnForEvent(trace, event);
    if (turn && turn.status !== "running") {
      lines.push(
        [
          `status=${turn.status}`,
          `tokens=input:${turn.inputTokens ?? "unknown"}`,
          `output:${turn.outputTokens ?? "unknown"}`,
          turn.outputState ? `outputState=${turn.outputState}` : null,
        ]
          .filter(Boolean)
          .join(" "),
      );
    }

    if (options.raw) {
      const requestBlob = getBlob(trace, requestBlobSha);
      if (requestBlob) lines.push(...formatBlobLines("requestBlob", requestBlob));
    }
    if (options.showSystemPrompt && systemPromptSha !== options.sessionSystemPromptSha) {
      const systemPrompt = getBlob(trace, systemPromptSha);
      if (systemPrompt) lines.push(...formatBlobLines("systemPromptBlob", systemPrompt));
    }
    if (options.showUserPrompt) {
      const userPrompt = getBlob(trace, userPromptSha);
      if (userPrompt) lines.push(...formatBlobLines("userPromptBlob", userPrompt));
    }
  } else if (event.preview) {
    lines.push(`preview=${quoteTraceText(event.preview)}`);
  }

  if (event.error) {
    lines.push(`error=${quoteTraceText(event.error, 240)}`);
  }

  if (options.raw && event.payloadJson !== null) {
    lines.push("payload=");
    lines.push(...indentTraceBlock(stringifyTraceJson(event.payloadJson, true)));
  }

  return lines;
}

function buildTraceTurnDetailLines(
  trace: SessionTraceQueryResult,
  turn: SessionTurnRecord,
  options: TracePromptPrintOptions,
): string[] {
  const lines = [
    [
      `turn=${turn.turnId}`,
      turn.runId ? `run=${turn.runId}` : null,
      `status=${turn.status}`,
      turn.provider ? `provider=${turn.provider}` : null,
      turn.model ? `model=${turn.model}` : null,
    ]
      .filter(Boolean)
      .join(" "),
    [
      `resume=${turn.resume}`,
      `fork=${turn.fork}`,
      turn.cwd ? `cwd=${turn.cwd}` : null,
      turn.completedAt ? `completed=${formatTraceDateTime(turn.completedAt)}` : null,
    ]
      .filter(Boolean)
      .join(" "),
    [
      `tokens=input:${turn.inputTokens ?? "unknown"}`,
      `output:${turn.outputTokens ?? "unknown"}`,
      `cacheRead:${turn.cacheReadTokens ?? "unknown"}`,
      `cacheCreate:${turn.cacheCreationTokens ?? "unknown"}`,
      `cost=${turn.costUsd === null ? "unknown" : turn.costUsd.toFixed(6)}`,
      turn.outputState ? `outputState=${turn.outputState}` : null,
    ]
      .filter(Boolean)
      .join(" "),
    `systemPrompt=${formatTraceSha(turn.systemPromptSha256)} userPrompt=${formatTraceSha(turn.userPromptSha256)} requestBlob=${formatTraceSha(turn.requestBlobSha256)}`,
  ];

  if (turn.error) lines.push(`error=${quoteTraceText(turn.error, 240)}`);
  if (turn.abortReason) lines.push(`abortReason=${quoteTraceText(turn.abortReason, 240)}`);

  if (options.raw) {
    const requestBlob = getBlob(trace, turn.requestBlobSha256);
    if (requestBlob) lines.push(...formatBlobLines("requestBlob", requestBlob));
  }
  if (options.showSystemPrompt && turn.systemPromptSha256 !== options.sessionSystemPromptSha) {
    const systemPrompt = getBlob(trace, turn.systemPromptSha256);
    if (systemPrompt) lines.push(...formatBlobLines("systemPromptBlob", systemPrompt));
  }
  if (options.showUserPrompt) {
    const userPrompt = getBlob(trace, turn.userPromptSha256);
    if (userPrompt) lines.push(...formatBlobLines("userPromptBlob", userPrompt));
  }

  return lines;
}

function buildSessionSystemPromptLines(trace: SessionTraceQueryResult): string[] {
  const prompt = trace.systemPrompt;
  if (!prompt) return [];

  const lines = [
    [
      `sha=${formatTraceSha(prompt.sha256)}`,
      prompt.turnId ? `turn=${prompt.turnId}` : null,
      prompt.runId ? `run=${prompt.runId}` : null,
      prompt.provider ? `provider=${prompt.provider}` : null,
      prompt.model ? `model=${prompt.model}` : null,
      prompt.cwd ? `cwd=${prompt.cwd}` : null,
      `source=${prompt.source}`,
      `recorded=${formatTraceDateTime(prompt.recordedAt)}`,
    ]
      .filter(Boolean)
      .join(" "),
  ];

  const blob = getBlob(trace, prompt.sha256);
  if (blob) lines.push(...formatBlobLines("systemPromptBlob", blob));

  return lines;
}

export function printSessionTraceHuman(
  trace: SessionTraceQueryResult,
  options: {
    raw?: boolean;
    showSystemPrompt?: boolean;
    showUserPrompt?: boolean;
    explanation?: SessionTraceExplanation | null;
  } = {},
): void {
  const firstTurn = trace.turns[0] ?? null;
  const firstEvent = trace.events[0] ?? null;
  const headerSession = trace.sessionName ?? trace.sessionKey ?? trace.session ?? "(unknown)";
  const agent = firstTurn?.agentId ?? firstEvent?.agentId ?? "(unknown)";
  const provider = firstTurn?.provider ?? firstEvent?.provider ?? "(unknown)";
  const model = firstTurn?.model ?? firstEvent?.model ?? "(unknown)";
  const cwd = firstTurn?.cwd ?? "(unknown)";
  const firstSource = trace.events.find((event) => formatTraceSource(event));
  const firstCanonical = trace.events.find((event) => formatTraceCanonical(event));

  console.log(`\nSession trace: ${headerSession}`);
  console.log(`Agent: ${agent}`);
  console.log(`Runtime: provider=${provider} model=${model} cwd=${cwd}`);
  console.log(`Route: ${firstSource ? formatTraceSource(firstSource) : "(unknown)"}`);
  if (firstCanonical) console.log(`Canonical: ${formatTraceCanonical(firstCanonical)}`);
  console.log(`Window: ${formatTraceWindow(trace)}`);
  console.log(`Rows: events=${trace.events.length} turns=${trace.turns.length}\n`);

  if (options.showSystemPrompt && trace.systemPrompt) {
    console.log("Session system prompt");
    for (const line of buildSessionSystemPromptLines(trace)) {
      console.log(`  ${line}`);
    }
    console.log();
  }

  const tracePrintOptions: TracePromptPrintOptions = {
    ...options,
    sessionSystemPromptSha: trace.systemPrompt?.sha256 ?? null,
  };

  const adapterTurnIds = new Set(
    trace.events
      .filter((event) => event.eventType === "adapter.request")
      .map((event) => event.turnId)
      .filter((turnId): turnId is string => Boolean(turnId)),
  );
  const items = [
    ...trace.events.map((event) => ({
      key: traceEventSortKey(event),
      event,
      turn: null as SessionTurnRecord | null,
    })),
    ...trace.turns
      .filter((turn) => !adapterTurnIds.has(turn.turnId))
      .map((turn) => ({
        key: traceTurnSortKey(turn),
        event: null as SessionEventRecord | null,
        turn,
      })),
  ].sort((a, b) => a.key.localeCompare(b.key));

  if (items.length === 0) {
    console.log("No trace rows found.");
  }

  for (const item of items) {
    if (item.event) {
      console.log(`${formatTraceTimestamp(item.event.timestamp)} ${item.event.eventType}`);
      for (const line of buildTraceEventDetailLines(trace, item.event, tracePrintOptions)) {
        console.log(`  ${line}`);
      }
      console.log();
      continue;
    }

    if (item.turn) {
      console.log(`${formatTraceTimestamp(item.turn.startedAt)} turn.snapshot`);
      for (const line of buildTraceTurnDetailLines(trace, item.turn, tracePrintOptions)) {
        console.log(`  ${line}`);
      }
      console.log();
    }
  }

  if (options.explanation) {
    printSessionTraceExplanationHuman(options.explanation);
  }
}

export function buildSessionTraceJsonlRecords(
  trace: SessionTraceQueryResult,
  explanation?: SessionTraceExplanation | null,
): unknown[] {
  const timeline = [
    ...trace.events.map((event) => ({
      key: traceEventSortKey(event),
      record: { recordType: "event", ...event },
    })),
    ...trace.turns.map((turn) => ({
      key: traceTurnSortKey(turn),
      record: { recordType: "turn", ...turn },
    })),
  ].sort((a, b) => a.key.localeCompare(b.key));

  const records: unknown[] = [
    {
      recordType: "metadata",
      session: trace.session,
      sessionKey: trace.sessionKey,
      sessionName: trace.sessionName,
      systemPrompt: trace.systemPrompt,
      filters: trace.filters,
      counts: {
        events: trace.events.length,
        turns: trace.turns.length,
        blobs: Object.keys(trace.blobsBySha256).length,
      },
    },
    ...(trace.systemPrompt ? [{ recordType: "system_prompt", ...trace.systemPrompt }] : []),
    ...timeline.map((item) => item.record),
    ...Object.values(trace.blobsBySha256).map((blob) => ({
      recordType: "blob",
      ...blob,
    })),
  ];

  if (explanation) {
    records.push({ recordType: "explanation", ...explanation });
  }

  return records;
}

export function printSessionTraceJsonl(
  trace: SessionTraceQueryResult,
  explanation?: SessionTraceExplanation | null,
): void {
  for (const record of buildSessionTraceJsonlRecords(trace, explanation)) {
    console.log(JSON.stringify(record));
  }
}

function printSessionTraceExplanationHuman(explanation: SessionTraceExplanation): void {
  console.log("Explanation:");
  console.log(
    `  status=${explanation.status} events=${explanation.counters.events} turns=${explanation.counters.turns} adapterRequests=${explanation.counters.adapterRequests} deliveries=${explanation.counters.deliveries}`,
  );
  if (explanation.findings.length === 0) {
    console.log("  No common incident patterns detected.");
    return;
  }

  for (const finding of explanation.findings) {
    console.log(`  [${finding.severity}] ${finding.code} - ${finding.title}`);
    console.log(`    ${finding.detail}`);
    const refs = [
      finding.turnId ? `turn=${finding.turnId}` : null,
      finding.runId ? `run=${finding.runId}` : null,
      finding.eventIds?.length ? `events=${finding.eventIds.join(",")}` : null,
    ].filter(Boolean);
    if (refs.length > 0) console.log(`    ${refs.join(" ")}`);
    if (finding.hint) console.log(`    hint=${finding.hint}`);
  }
}

// ============================================================
// Manual v2 contract helpers. Exit taxonomy: 1 not-found/provider ·
// 2 usage · 3 policy (write brake / dry-run). SESSION_NOT_FOUND carries no
// suggestions on purpose: scope isolation cloaks unauthorized sessions as
// not-found, and suggesting real session names would defeat that cloak.
// ============================================================

/**
 * `report` and `close-thread` act only inside a Slack thread child session.
 * A session that took over an open thread's name under another key (for
 * example one a task dispatch created after the thread's session vanished)
 * gets THREAD_IDENTITY_MISMATCH, so the caller learns the thread lost its
 * session instead of being told it is not in a thread.
 */
function assertSlackThreadChildSession(action: "thread.report" | "thread.close", session: SessionEntry): void {
  if (slackThreadParentSessionKey(session.sessionKey) !== session.sessionKey) return;
  const assessment = assessSessionThreadIdentity(session.name ?? session.sessionKey, session);
  if (assessment.kind === "key_mismatch") {
    throw slackThreadError(
      "THREAD_IDENTITY_MISMATCH",
      `${action} refused: session ${session.name ?? session.sessionKey} has the name of open Slack thread ${assessment.thread.requestId}, but runs under ${session.sessionKey} instead of ${assessment.thread.childSessionKey}`,
      `Check the thread with: ravi sessions threads --session ${assessment.thread.parentSessionName}`,
    );
  }
  throw slackThreadError(
    "THREAD_NOT_THREAD_CHILD",
    `${action} is available only inside a Slack thread child session`,
    "Run it from the Slack thread's own session, or pass --session <thread session>",
  );
}

/** Preserve typed refusals and original throwables for classification at the CLI boundary. */
/**
 * The close's return as the caller can rely on it. For a thread asked for from a chat outside Slack, the return is one
 * message to that chat: it counts as delivered only when the channel sent it, never when it was only handed to the
 * outbox, and a refusal is neither delivered nor pending (the operator is told in the Slack thread).
 */
export function closeParentReturnStatus(result: CloseSlackThreadResult): {
  requested: boolean;
  delivered: boolean;
  pending: boolean;
} {
  const requested = result.record.parentReturnRequested;
  const handedOff = result.parentReturnDelivered || result.record.parentNotifiedAt !== undefined;
  const completion = readSlackThreadCompletionDelivery(result.record);
  if (completion === undefined) return { requested, delivered: handedOff, pending: requested && !handedOff };
  const delivered = completion?.state === "delivered";
  return { requested, delivered, pending: requested && !delivered && completion?.state !== "refused" };
}

function rethrowSlackThreadError(error: unknown): never {
  throw error;
}

function failSessionNotFound(op: string, _ref: string, asJson?: boolean): never {
  contractFail(op, "SESSION_NOT_FOUND", "Session not found, or not visible to this context.", {
    ...{
      asJson,
      details: { suggestedAction: "List visible sessions with: ravi sessions list --json" },
    },
    diagnostic: errorDiagnostic("Session not found, or not visible to this context.", { operation: op }),
  });
}

type ReviewDispatchResult =
  | {
      status: "dispatched";
      requestId: string;
      replayed: boolean;
      provider: string;
      model: string;
      publishPending: boolean;
      gate: { name: string; checkRunId: number | null; completedAt: string | null };
      lenses?: Array<{
        lens: ReviewLens;
        requestId: string;
        replayed: boolean;
        provider: string;
        model: string;
        publishPending: boolean;
      }>;
      riskReasons?: string[];
      runtimeNote?: string;
    }
  | {
      status: "partial";
      reason: string;
      lenses: Array<{ lens: ReviewLens; requestId: string }>;
      pending: ReviewLens[];
      uncertain: ReviewLens[];
    }
  | { status: "skipped"; reason: string };

type ReviewRow = NonNullable<ReturnType<typeof getSlackThreadLifecycle>>;
// A queued lifecycle reserves an identity before the outbox accepts the root card.
const reviewRootReceipt = (row: ReviewRow) => {
  if (row.status !== "queued" || row.providerThreadId) return "delivered";
  const job = buildChannelChatActionJob({
    requestId: row.requestId,
    sessionName: row.parentSessionName,
    target: {
      channel: "slack",
      accountId: row.accountId,
      instanceId: row.instanceId,
      chatId: row.platformChatId,
      canonicalChatId: row.rootCanonicalChatId,
    },
    content: { type: "chat_action", actionId: "thread.create", text: row.initialPrompt ?? "" },
  });
  return getChannelOutboundPublishJob(job.request.idempotencyKey)?.status;
};

// The caller owns the SQLite snapshot. A receipt observed before repairing another
// lens cannot certify that the first reviewer is still active.
function currentReviewPair(candidate: ReviewDispatchResult): ReviewDispatchResult {
  if (candidate.status === "skipped" || !candidate.lenses) return candidate;
  const uncertain = candidate.status === "partial" ? [...candidate.uncertain] : [];
  const lenses: Array<{ lens: ReviewLens; requestId: string }> = [];
  for (const { lens, requestId } of candidate.lenses) {
    try {
      const row = getSlackThreadLifecycle(requestId);
      if (!row || !replayedReviewDecision(row.status).usable) continue;
      const receipt = reviewRootReceipt(row);
      if (receipt && receipt !== "suppressed") lenses.push({ lens, requestId });
    } catch (error) {
      logger.child("cli:sessions").warn("Cannot verify review receipt", { lens, error });
      uncertain.push(lens);
    }
  }
  const pending = REVIEW_LENSES.filter(
    (lens) => !lenses.some((sent) => sent.lens === lens) && !uncertain.includes(lens),
  );
  if (!pending.length && !uncertain.length) return candidate;
  return {
    status: "partial",
    reason: candidate.status === "partial" ? candidate.reason : "review pair changed before handoff",
    lenses,
    pending,
    uncertain,
  };
}

@Group({
  name: "sessions",
  description: "Manage agent sessions",
  scope: "open",
})
export class SessionCommands {
  @Command({ name: "list", description: "List all sessions" })
  @CommandAccess({
    kind: "read",
    resource: "sessions",
    action: "list",
    risk: "low",
  })
  list(
    @Option({ flags: "--agent <id>", description: "Filter by agent ID" })
    agentId?: string,
    @Option({
      flags: "--ephemeral",
      description: "Show only ephemeral sessions",
    })
    ephemeralOnly?: boolean,
    @Option({ flags: "--json", description: "Print raw JSON result" })
    asJson?: boolean,
    @Option({
      flags: "--live",
      description: "Include live runtime state snapshot",
    })
    includeLive?: boolean,
    @Option({
      flags: "--tag <slug>",
      description: "Filter by canonical session tag slug",
    })
    tagSlug?: string,
    @Option({
      flags: "--limit <n>",
      description: "Page size (default: 50, max: 500)",
    })
    limit?: string,
    @Option({
      flags: "--offset <n>",
      description: "Number of matching sessions to skip (default: 0)",
    })
    offset?: string,
    @Option({ flags: "--fields <a,b,c>", description: "Compact mode: keep only these fields of each item" })
    fields?: string,
  ) {
    let sessions = agentId ? getSessionsByAgent(agentId) : listSessions();

    // Scope isolation: filter to accessible sessions only
    const scopeCtx = getScopeContext();
    if (isScopeEnforced(scopeCtx)) {
      sessions = filterAccessibleSessions(scopeCtx, sessions);
    }

    if (ephemeralOnly) {
      sessions = sessions.filter((s) => s.ephemeral);
    }
    if (tagSlug?.trim()) {
      sessions = sessions.filter((s) => sessionMatchesTag(s, tagSlug));
    }
    const page = paginateCliItems(sessions, { limit, offset });
    const pageSessions = page.items;
    const pagination = buildCliOffsetPagination({
      fields,
      baseCommand: ["ravi", "sessions", "list"],
      limit: page.limit,
      offset: page.offset,
      returned: pageSessions.length,
      total: page.total,
      options: [
        "--agent",
        agentId,
        ephemeralOnly ? "--ephemeral" : null,
        includeLive ? "--live" : null,
        "--tag",
        tagSlug?.trim() || null,
      ],
    });

    const payload = {
      total: page.total,
      pagination,
      filters: {
        agentId: agentId ?? null,
        ephemeralOnly: Boolean(ephemeralOnly),
        live: Boolean(includeLive),
        tag: tagSlug?.trim() || null,
      },
      items: pickFields(
        pageSessions.map((session) => buildSessionJson(session, { live: Boolean(includeLive) })),
        fields,
      ),
      sessions: pickFields(
        pageSessions.map((session) => buildSessionJson(session, { live: Boolean(includeLive) })),
        fields,
      ),
    };

    if (asJson) {
      printJson(payload);
      return payload;
    }

    if (pageSessions.length === 0) {
      console.log(agentId ? `No sessions for agent: ${agentId}` : "No sessions found.");
      return payload;
    }

    const label = agentId ? `Sessions for ${agentId}` : ephemeralOnly ? "Ephemeral sessions" : "All sessions";
    console.log(
      `\n${label} (${pageSessions.length} returned of ${page.total}, limit ${page.limit}, offset ${page.offset}):\n`,
    );

    if (ephemeralOnly) {
      console.log("  NAME                                  AGENT     EXPIRES AT          DISPLAY");
      console.log("  ────────────────────────────────────  ────────  ──────────────────  ──────────────────");

      for (const s of pageSessions) {
        const name = (s.name ?? s.sessionKey).padEnd(38);
        const agent = (s.agentId ?? "-").padEnd(8);
        const expires = s.expiresAt ? formatDate(s.expiresAt).padEnd(18) : "never".padEnd(18);
        const display = s.displayName ?? s.lastTo ?? "-";
        console.log(`  ${name}  ${agent}  ${expires}  ${display}`);
      }
    } else {
      console.log(
        "  NAME                                  AGENT     LIFETIME  ACTIVITY   TYPE       EXPIRES             TAGS             DISPLAY",
      );
      console.log(
        "  ────────────────────────────────────  ────────  ────────  ─────────  ─────────  ──────────────────  ───────────────  ──────────────────",
      );

      for (const s of pageSessions) {
        const ephTag = s.ephemeral ? "⏳" : "  ";
        const name = (s.name ?? s.sessionKey).padEnd(36);
        const agent = (s.agentId ?? "-").padEnd(8);
        const tokens = formatTokens(s.totalTokens ?? 0).padStart(8);
        const activity = timeAgo(s.updatedAt).padEnd(9);
        const type = (s.ephemeral ? "ephemeral" : "permanent").padEnd(9);
        const expires = s.ephemeral && s.expiresAt ? formatDate(s.expiresAt).padEnd(18) : "-".padEnd(18);
        const tags = formatTagSlugs(listSessionTags(s)).padEnd(15);
        const display = s.displayName ?? s.lastTo ?? "-";
        console.log(`${ephTag}${name}  ${agent}  ${tokens}  ${activity}  ${type}  ${expires}  ${tags}  ${display}`);
      }
    }

    if (pagination.nextCommand) {
      console.log("\nNext page:");
      console.log(`  ${pagination.nextCommand}`);
    }
    console.log();
    return payload;
  }

  @Command({
    name: "info",
    description: "Show unified session inspection details",
    aliases: ["inspect"],
  })
  @CommandAccess({
    kind: "read",
    resource: "sessions",
    action: "info",
    risk: "low",
  })
  info(
    @Arg("nameOrKey", { description: "Session name or key" }) nameOrKey: string,
    @Option({ flags: "--json", description: "Print raw JSON result" })
    asJson?: boolean,
  ) {
    let s = resolveSession(nameOrKey);
    if (!s) {
      const match = findSessionByChatId(nameOrKey);
      if (match) s = match;
    }
    if (!s) {
      failSessionNotFound("sessions info", nameOrKey, asJson);
    }

    // Scope: only accessible sessions
    const scopeCtx = getScopeContext();
    if (isScopeEnforced(scopeCtx) && !canAccessSession(scopeCtx, s.name ?? s.sessionKey)) {
      failSessionNotFound("sessions info", nameOrKey, asJson);
    }

    const config = loadRouterConfig();
    const agentConfig = config.agents[s.agentId];
    const derivedSource = deriveSourceFromSessionKey(s.sessionKey);
    const relatedContexts = dbListContexts({
      sessionKey: s.sessionKey,
      includeInactive: true,
    });
    const relatedAdapters = listSessionAdapters({ sessionKey: s.sessionKey });
    const suggestedCommands = buildSuggestedDebugCommands(s, relatedContexts, relatedAdapters);
    const turnUsage = getSessionTurnUsageSummary(s.sessionKey);
    const runtimeOptions = resolveSessionRuntimeOptions(s);
    const effective = resolveEffectiveSessionSelection(s, s.modelOverride ?? null);

    if (asJson) {
      const adapters = relatedAdapters.map((adapter) => {
        const snapshot = getSessionAdapterDebugSnapshot(adapter.adapterId);
        return {
          adapter,
          snapshot,
          diagnosticState: resolveAdapterInspectionState(adapter, snapshot),
        };
      });
      const payload = {
        session: buildSessionJson(s),
        turnUsage,
        agent: agentConfig ?? null,
        derivedSource: derivedSource ?? null,
        contexts: relatedContexts.map(buildRelatedContextJson),
        adapters,
        commands: suggestedCommands,
      };
      printJson(payload);
      return payload;
    }

    console.log(`\nSession: ${s.name ?? s.sessionKey}`);
    printInspectionField("Key", s.sessionKey, SESSION_DB_META, {
      labelWidth: 14,
    });
    printInspectionField("Display", s.displayName ?? "(none)", SESSION_DB_META, { labelWidth: 14 });
    printInspectionField("Agent", s.agentId, SESSION_DB_META, {
      labelWidth: 14,
    });
    printInspectionField("Agent CWD", s.agentCwd, SESSION_DB_META, {
      labelWidth: 14,
    });
    printInspectionField(
      "Provider",
      `${runtimeOptions.provider.value} (${runtimeOptions.provider.source})`,
      SESSION_DB_META,
      { labelWidth: 14 },
    );
    printInspectionField(
      "Model",
      runtimeOptions.model.value
        ? `${runtimeOptions.model.value} (${runtimeOptions.model.source})`
        : `(unresolved${effective.modelError ? `: ${effective.modelError}` : ""})`,
      SESSION_DB_META,
      { labelWidth: 14 },
    );
    printInspectionField("Override", s.modelOverride ?? "(none)", SESSION_DB_META, { labelWidth: 14 });
    printInspectionField(
      "Effort",
      `${runtimeOptions.effort.value} (${runtimeOptions.effort.source})`,
      SESSION_DB_META,
      {
        labelWidth: 14,
      },
    );
    printInspectionField("Thinking", s.thinkingLevel ?? "(default)", SESSION_DB_META, { labelWidth: 14 });
    printInspectionField("Tags", formatTagSlugs(listSessionTags(s)), SESSION_DB_META, { labelWidth: 14 });
    printInspectionField("Runtime", s.runtimeProvider ?? "(unknown)", RUNTIME_SNAPSHOT_META, { labelWidth: 14 });
    printInspectionField("Runtime ID", s.providerSessionId ?? s.sdkSessionId ?? "(none)", RUNTIME_SNAPSHOT_META, {
      labelWidth: 14,
    });
    if (s.runtimeSessionParams) {
      printInspectionField("Runtime ctx", stringifyInspectionValue(s.runtimeSessionParams), RUNTIME_SNAPSHOT_META, {
        labelWidth: 14,
      });
    }
    printInspectionField(
      "Lifetime toks",
      `input=${formatTokens(s.inputTokens ?? 0)} output=${formatTokens(s.outputTokens ?? 0)} total=${formatTokens(s.totalTokens ?? 0)} context=${formatTokens(s.contextTokens ?? 0)}`,
      RUNTIME_SNAPSHOT_META,
      { labelWidth: 14 },
    );
    if (turnUsage.lastTurn) {
      printInspectionField(
        "Last turn",
        `context=${formatTurnTokens(turnUsage.lastTurn.effectiveContextTokens)} input=${formatTurnTokens(
          turnUsage.lastTurn.inputTokens,
        )} cache=${formatTurnTokens(
          sumKnownTokens(turnUsage.lastTurn.cacheReadTokens, turnUsage.lastTurn.cacheCreationTokens),
        )} output=${formatTurnTokens(turnUsage.lastTurn.outputTokens)} duration=${formatDurationMs(
          turnUsage.lastTurn.durationMs,
        )}${turnUsage.lastTurn.outputState === "incomplete" ? " outputState=incomplete" : ""}`,
        RUNTIME_SNAPSHOT_META,
        { labelWidth: 14 },
      );
    } else {
      printInspectionField("Last turn", "(none)", RUNTIME_SNAPSHOT_META, {
        labelWidth: 14,
      });
    }
    printInspectionField(
      "Recent 24h",
      `turns=${turnUsage.recent.completeTurns} avgContext=${formatTokens(
        turnUsage.recent.effectiveContextTokensAvg,
      )} maxContext=${formatTokens(turnUsage.recent.effectiveContextTokensMax)} avgInput=${formatTokens(
        turnUsage.recent.inputTokensAvg,
      )} cost=${formatCostUsd(turnUsage.recent.costUsdTotal)}${
        turnUsage.recent.unknownUsageTurns > 0 ? ` unknownUsage=${turnUsage.recent.unknownUsageTurns}` : ""
      }`,
      RUNTIME_SNAPSHOT_META,
      { labelWidth: 14 },
    );

    if (s.lastChannel || s.lastTo) {
      const routing = [s.lastChannel, s.lastTo].filter(Boolean).join(" -> ");
      const account = s.lastAccountId ? ` (account: ${s.lastAccountId})` : "";
      printInspectionField("Channel", `${routing}${account}`, SESSION_DB_META, {
        labelWidth: 14,
      });
    }

    if (derivedSource) {
      printInspectionBlock(
        "Derived route",
        SESSION_KEY_META,
        [
          `channel=${derivedSource.channel}`,
          `account=${derivedSource.accountId || "(none)"}`,
          `chatId=${derivedSource.chatId}`,
          ...(derivedSource.threadId ? [`thread=${derivedSource.threadId}`] : []),
        ],
        { labelWidth: 14 },
      );
    }

    if (s.ephemeral) {
      const expiresStr = s.expiresAt ? formatDate(s.expiresAt) : "unknown";
      const remaining = s.expiresAt ? Math.max(0, Math.round((s.expiresAt - Date.now()) / 60_000)) : 0;
      printInspectionField("Ephemeral", `yes — expires ${expiresStr} (${remaining}min left)`, SESSION_DB_META, {
        labelWidth: 14,
      });
    }

    printInspectionField(
      "Queue",
      `${s.queueMode ?? "(default)"}${s.queueDebounceMs ? ` debounce=${s.queueDebounceMs}ms` : ""}${s.queueCap ? ` cap=${s.queueCap}` : ""}`,
      SESSION_DB_META,
      { labelWidth: 14 },
    );
    printInspectionField("Compactions", s.compactionCount ?? 0, RUNTIME_SNAPSHOT_META, { labelWidth: 14 });
    printInspectionField("Created", formatDate(s.createdAt), SESSION_DB_META, {
      labelWidth: 14,
    });
    printInspectionField("Updated", formatDate(s.updatedAt), SESSION_DB_META, {
      labelWidth: 14,
    });

    console.log();
    console.log(formatInspectionSection(`Related contexts (${relatedContexts.length}):`, CONTEXT_DB_META));
    if (relatedContexts.length === 0) {
      console.log("  (none)");
    } else {
      for (const context of relatedContexts) {
        console.log(`  ${formatContextInspectionLine(context)}`);
      }
    }

    console.log();
    console.log(formatInspectionSection(`Adapters (${relatedAdapters.length}):`, ADAPTER_DB_META));
    if (relatedAdapters.length === 0) {
      console.log("  (none)");
    } else {
      for (const adapter of relatedAdapters) {
        const snapshot = getSessionAdapterDebugSnapshot(adapter.adapterId);
        console.log(`  ${formatAdapterInspectionLine(adapter, snapshot)}`);
      }
    }

    console.log();
    console.log(formatInspectionSection("Next debug commands:", NEXT_COMMANDS_META));
    for (const command of suggestedCommands) {
      console.log(`  ${command}`);
    }
    console.log();

    return {
      session: s,
      contexts: relatedContexts,
      adapters: relatedAdapters,
      commands: suggestedCommands,
    };
  }

  @Command({
    name: "goal",
    description: "Control the runtime native goal and refresh its confirmed session snapshot",
  })
  @CommandAccess({
    kind: "mutate",
    resource: "sessions",
    action: "goal",
    risk: "medium",
  })
  async goal(
    @Arg("action", {
      description: "get|set|create|pause|resume|block|complete|clear|account",
    })
    action: string,
    @Arg("nameOrKey", { description: "Session name or key" }) nameOrKey: string,
    @Arg("objective", {
      description: "Goal objective for set/create",
      required: false,
    })
    objective?: string,
    @Option({
      flags: "--budget <tokens>",
      description: "Positive token budget for set/create",
    })
    budgetStr?: string,
    @Option({
      flags: "--task <id>",
      description: "Optional task id link for set/create",
    })
    taskId?: string,
    @Option({
      flags: "--project <id>",
      description: "Optional project id link for set/create",
    })
    projectId?: string,
    @Option({ flags: "--tokens <n>", description: "Token delta for account" })
    _tokenDeltaStr?: string,
    @Option({
      flags: "--seconds <n>",
      description: "Elapsed seconds delta for account",
    })
    _secondsStr?: string,
    @Option({
      flags: "--reason <text>",
      description: "Concrete reason for blocking",
    })
    reason?: string,
    @Option({ flags: "--json", description: "Print raw JSON result" })
    asJson?: boolean,
  ) {
    const normalizedAction = action.trim().toLowerCase();
    const session = this.resolveTarget(nameOrKey);
    if (!session) return;

    const mutating = normalizedAction !== "get";
    if (mutating) {
      const scopeCtx = getScopeContext();
      const target = session.name ?? session.sessionKey;
      if (isScopeEnforced(scopeCtx) && !canModifySession(scopeCtx, target)) {
        fail(`Cannot modify session: ${nameOrKey}`);
        return;
      }
    }

    const budget = parseIntegerOption(budgetStr, "budget", { positive: true });
    let request: RuntimeControlRequest;
    switch (normalizedAction) {
      case "get":
        request = { operation: "goal.get" };
        break;
      case "clear":
        request = { operation: "goal.clear" };
        break;
      case "set":
      case "create":
        if (!objective?.trim()) {
          fail(`Goal objective is required for action: ${normalizedAction}`);
          return;
        }
        request = {
          operation: "goal.set",
          goal: {
            objective: objective.trim(),
            status: "active",
            ...(budget !== undefined ? { tokenBudget: budget } : {}),
            ...(normalizedAction === "create" ? { createOnly: true } : {}),
          },
        };
        break;
      case "pause":
      case "resume":
      case "block":
      case "complete":
        if (normalizedAction === "block" && !reason?.trim()) {
          fail("Blocked reason is required for action: block");
          return;
        }
        request = {
          operation: "goal.set",
          goal: {
            status:
              normalizedAction === "pause"
                ? "paused"
                : normalizedAction === "resume"
                  ? "active"
                  : normalizedAction === "block"
                    ? "blocked"
                    : "complete",
          },
        };
        break;
      case "account":
        fail("Goal usage is owned by the runtime; use goal get to refresh the confirmed accounting.");
        return;
      default:
        fail(`Unknown goal action: ${action}. Use get, set, create, pause, resume, block, complete, or clear.`);
        return;
    }
    const reply = await requestReply<{ result?: RuntimeControlResult; error?: string }>(
      "ravi.session.runtime.control",
      {
        sessionName: session.name,
        sessionKey: session.sessionKey,
        request,
        goalMetadata: {
          ...((normalizedAction === "set" || normalizedAction === "create") && taskId ? { taskId } : {}),
          ...((normalizedAction === "set" || normalizedAction === "create") && projectId ? { projectId } : {}),
          ...(normalizedAction === "block" ? { blockedReason: reason?.trim() } : {}),
        },
      },
      30_000,
    );
    const result = reply.result;
    if (!result?.ok || result.goal === undefined) {
      fail(result?.error ?? reply.error ?? "Runtime did not confirm the goal operation");
      return;
    }
    const goal = getSessionGoal(session.sessionKey);
    const changed = result.data?.changed === true;

    const payload = {
      action: normalizedAction,
      changed,
      session: {
        sessionKey: session.sessionKey,
        agentId: session.agentId,
        label: session.name ?? session.sessionKey,
      },
      goal: buildSessionGoalJson(goal),
    };

    if (asJson) {
      printJson(payload);
      return payload;
    }

    if (normalizedAction === "clear") {
      console.log(changed ? "Goal cleared." : "No goal to clear.");
      return payload;
    }

    printSessionGoal(goal, session);
    if (normalizedAction === "create" && !changed) {
      console.log("Goal already exists; use `set` to replace it.");
    }
    return payload;
  }

  @Command({
    name: "visibility",
    description: "Show runtime session visibility state",
  })
  @CommandAccess({
    kind: "read",
    resource: "sessions",
    action: "visibility",
    risk: "low",
  })
  visibility(
    @Arg("nameOrKey", { description: "Session name or key" }) nameOrKey: string,
    @Option({ flags: "--json", description: "Print raw JSON result" })
    asJson?: boolean,
  ) {
    let session = resolveSession(nameOrKey);
    if (!session) {
      const match = findSessionByChatId(nameOrKey);
      if (match) session = match;
    }
    if (!session) {
      fail(`Session not found: ${nameOrKey}`);
      return;
    }

    const scopeCtx = getScopeContext();
    if (isScopeEnforced(scopeCtx) && !canAccessSession(scopeCtx, session.name ?? session.sessionKey)) {
      fail(`Session not found: ${nameOrKey}`);
      return;
    }

    const payload = buildRuntimeSessionVisibilityPayload(session);
    if (asJson) {
      printJson(payload);
      return payload;
    }

    console.log(`\nSession Visibility: ${session.name ?? session.sessionKey}`);
    printInspectionField("Session Key", payload.sessionKey, RUNTIME_SNAPSHOT_META, { labelWidth: 14 });
    printInspectionField("Agent", payload.agentId, RUNTIME_SNAPSHOT_META, {
      labelWidth: 14,
    });
    printInspectionField("Provider", payload.provider ?? "-", RUNTIME_SNAPSHOT_META, { labelWidth: 14 });
    printInspectionField("Tokens Used", payload.tokens.used ?? "-", RUNTIME_SNAPSHOT_META, { labelWidth: 14 });
    printInspectionField("Token Limit", payload.tokens.limit ?? "-", RUNTIME_SNAPSHOT_META, { labelWidth: 14 });
    printInspectionField("Remaining", payload.tokens.remaining ?? "-", RUNTIME_SNAPSHOT_META, { labelWidth: 14 });
    printInspectionField("Warn At", payload.compact.threshold ?? "-", RUNTIME_SNAPSHOT_META, { labelWidth: 14 });
    printInspectionField("Compact At", payload.compact.willCompactAt ?? "-", RUNTIME_SNAPSHOT_META, { labelWidth: 14 });
    printInspectionField("Compact Count", payload.compact.count, RUNTIME_SNAPSHOT_META, { labelWidth: 14 });
    printInspectionField("Loaded Skills", payload.loadedSkills.length, RUNTIME_SNAPSHOT_META, { labelWidth: 14 });
    if (payload.skills.length > 0) {
      console.log(`\n${formatInspectionSection(`  Skills (${payload.skills.length})`, RUNTIME_SNAPSHOT_META)}`);
      for (const skill of payload.skills) {
        console.log(`  - ${skill.id} :: ${skill.state} :: ${skill.confidence}`);
        if (skill.source) console.log(`    source=${skill.source}`);
      }
    }
    console.log();
    return payload;
  }

  @Command({ name: "set-display", description: "Set session display label" })
  @CommandAccess({
    kind: "mutate",
    resource: "sessions",
    action: "set-display",
    risk: "medium",
    redactions: ["displayName"],
    consoleScope: "session",
    resourceId: "nameOrKey",
  })
  setDisplay(
    @Arg("nameOrKey", { description: "Session name or key" }) nameOrKey: string,
    @Arg("displayName", { description: "Display label" }) displayName: string,
    @Option({ flags: "--json", description: "Print raw JSON result" })
    asJson?: boolean,
  ) {
    const s = resolveSession(nameOrKey);
    if (!s) {
      fail(`Session not found: ${nameOrKey}`);
      return;
    }

    // Scope: only own session can be modified
    const scopeCtx = getScopeContext();
    if (isScopeEnforced(scopeCtx) && !canModifySession(scopeCtx, s.name ?? s.sessionKey)) {
      fail(`Session not found: ${nameOrKey}`);
      return;
    }

    const nextDisplayName = displayName.trim();
    if (!nextDisplayName) {
      fail("Display label must not be empty");
      return;
    }

    const beforeDisplayName = s.displayName ?? null;
    updateSessionDisplayName(s.sessionKey, nextDisplayName);
    const after = resolveSession(s.sessionKey) ?? ({ ...s, displayName: nextDisplayName } as SessionEntry);
    if (shouldReturnStructuredResult(asJson)) {
      const payload = buildSessionMutationJson("set-display", s, after, beforeDisplayName !== nextDisplayName, {
        displayName: nextDisplayName,
      });
      printJson(payload);
      return payload;
    }
    if (beforeDisplayName === nextDisplayName) {
      console.log(`Display unchanged for: ${s.name ?? s.sessionKey}`);
      return;
    }
    console.log(`Set display for ${s.name ?? s.sessionKey}: "${nextDisplayName}"`);
  }

  @Command({ name: "rename", description: "Rename canonical session name" })
  @CommandAccess({
    kind: "mutate",
    resource: "sessions",
    action: "rename",
    risk: "medium",
  })
  rename(
    @Arg("nameOrKey", { description: "Session name or key" }) nameOrKey: string,
    @Arg("newName", { description: "New canonical session name" })
    newName: string,
    @Option({ flags: "--json", description: "Print raw JSON result" })
    asJson?: boolean,
  ) {
    const s = resolveSession(nameOrKey);
    if (!s) {
      fail(`Session not found: ${nameOrKey}`);
      return;
    }

    // Scope: only own session can be modified
    const scopeCtx = getScopeContext();
    if (isScopeEnforced(scopeCtx) && !canModifySession(scopeCtx, s.name ?? s.sessionKey)) {
      fail(`Session not found: ${nameOrKey}`);
      return;
    }

    let result: ReturnType<typeof renameSessionName>;
    try {
      result = renameSessionName(s.sessionKey, newName);
    } catch (err) {
      fail(err instanceof Error ? err.message : String(err));
      return;
    }

    if (shouldReturnStructuredResult(asJson)) {
      const payload = buildSessionMutationJson("rename", result.before, result.after, result.changed, {
        oldName: result.oldName,
        newName: result.newName,
        routeReferencesUpdated: result.routeReferencesUpdated,
        routePatternsUpdated: result.routePatternsUpdated,
        routePatternsSkipped: result.routePatternsSkipped,
        sessionKeyChanged: false,
      });
      return returnStructuredResult(payload, asJson);
    }

    if (!result.changed) {
      console.log(`Session name unchanged: ${result.newName}`);
      return;
    }

    console.log(`Renamed session: ${result.oldName ?? s.sessionKey} -> ${result.newName}`);
    if (result.routeReferencesUpdated > 0) {
      console.log(`Updated ${result.routeReferencesUpdated} route session reference(s).`);
      console.log(`  Routes now forcing "${result.newName}": ${result.routePatternsUpdated.join(", ")}.`);
    }
    if (result.routePatternsSkipped.length > 0) {
      console.log(
        `Left ${result.routePatternsSkipped.length} route(s) forcing "${result.oldName}" alone (they target another session): ${result.routePatternsSkipped.join(", ")}.`,
      );
    }
    console.log(`Session key unchanged: ${s.sessionKey}`);
  }

  @Command({ name: "set-provider", description: "Set session runtime provider override" })
  @CommandAccess({
    kind: "mutate",
    resource: "sessions",
    action: "set-provider",
    risk: "medium",
  })
  setProvider(
    @Arg("nameOrKey", { description: "Session name or key" }) nameOrKey: string,
    @Arg("provider", {
      description: "Runtime provider id (codex, claude, pi, grok) or 'clear' to remove override",
    })
    provider: string,
    @Option({ flags: "--json", description: "Print raw JSON result" })
    asJson?: boolean,
    @Option({
      flags: "--propagate",
      description: "Also set the agent default provider and rematerialize sibling sessions without overrides",
    })
    propagate?: boolean,
    @Option({
      flags: "--model <model>",
      description: "Set the session model override in the same write, so the provider/model pair is validated together",
    })
    pairedModel?: string,
  ) {
    const s = resolveSession(nameOrKey);
    if (!s) {
      fail(`Session not found: ${nameOrKey}`);
      return;
    }

    const scopeCtx = getScopeContext();
    if (isScopeEnforced(scopeCtx) && !canModifySession(scopeCtx, s.name ?? s.sessionKey)) {
      fail(`Session not found: ${nameOrKey}`);
      return;
    }

    const modelPair = pairedModel?.trim();
    if (pairedModel !== undefined && !modelPair) {
      failSessionUsage(
        "sessions set-provider",
        "--model cannot be empty",
        `Pass a model: ravi sessions set-provider ${nameOrKey} <provider> --model <model>`,
        asJson,
      );
    }

    const normalized = provider.trim().toLowerCase();
    if (!normalized) {
      fail(`Invalid provider: ${provider}. Valid providers: ${listRegisteredRuntimeProviderIds().join(", ")}, clear`);
      return;
    }
    const providerOverride = normalized === "clear" ? null : normalized;
    if (modelPair && modelPair.toLowerCase() === "clear") {
      failSessionUsage(
        "sessions set-provider",
        "--model cannot be 'clear': it names the model to set together with the provider.",
        `To drop the model override: ravi sessions set-model ${nameOrKey} clear`,
        asJson,
      );
    }
    if (modelPair && !providerOverride) {
      failSessionUsage(
        "sessions set-provider",
        "--model needs a concrete provider, not 'clear'.",
        `To drop the overrides: ravi sessions set-provider ${nameOrKey} clear, then ravi sessions set-model ${nameOrKey} clear`,
        asJson,
      );
    }
    if (providerOverride) {
      try {
        createRuntimeProvider(providerOverride);
      } catch {
        fail(
          `Unknown runtime provider: ${providerOverride}. Valid providers: ${listRegisteredRuntimeProviderIds().join(", ")}`,
        );
        return;
      }
    }

    // The provider decides which tool gate governs the session's later turns
    // (Claude gates every SDK tool; Codex hooks only the shell), so an agent
    // turn needs agent-configuration authority to pick one. Clearing returns
    // to the agent's configured provider and stays open, as does picking it.
    if (propagate !== true) assertSessionProviderSelectionAuthorized(s, providerOverride);
    // The pair also writes the session model, which `sessions set-model` guards separately.
    if (modelPair) assertSessionModelWriteAuthorized(nameOrKey);

    const label = s.name ?? s.sessionKey;
    const beforeProviderOverride = s.runtimeProviderOverride ?? null;
    const agent = getAgent(s.agentId) ?? loadRouterConfig().agents[s.agentId] ?? null;
    if (propagate === true && providerOverride && agent) {
      assertAgentDefaultsWriteAuthorized(s.agentId);
    }
    const nextRuntime = resolveEffectiveSessionRuntime({
      session: {
        ...s,
        runtimeProviderOverride: providerOverride ?? undefined,
        // Clearing rematerializes the agent defaults below.
        runtimeProvider: providerOverride ? s.runtimeProvider : undefined,
      },
      agent,
    });
    if (modelPair && providerOverride) {
      // The pair is validated together; the model the session carries today is about to be replaced.
      assertModelValidForProvider(providerOverride, modelPair);
    } else if (nextRuntime.model.value && nextRuntime.model.source !== "runtime_default") {
      assertModelValidForProvider(
        nextRuntime.provider.value,
        nextRuntime.model.value,
        providerOverride
          ? `To switch in one write: ravi sessions set-provider ${nameOrKey} ${providerOverride} --model <model>, or clear the session model first: ravi sessions set-model ${nameOrKey} clear`
          : undefined,
      );
    }
    if (propagate === true && providerOverride && agent) {
      if (agent.model && !modelPair) {
        assertModelValidForProvider(
          providerOverride,
          agent.model,
          `Change both in one write: ravi sessions set-provider ${nameOrKey} ${providerOverride} --model <model> --propagate`,
        );
      }
      const preset = agent.modelPresetId ? getRuntimeModelPreset(agent.modelPresetId) : null;
      if (preset && preset.provider !== providerOverride && !modelPair) {
        fail(
          `Cannot propagate provider '${providerOverride}': agent ${s.agentId} references preset '${preset.id}' (provider '${preset.provider}'). Clear the preset first: ravi agents set ${s.agentId} modelPreset clear`,
        );
        return;
      }
    }
    if (propagate === true && providerOverride && agent) {
      // The agent defaults move for every sibling session: refuse when one of them could not start a turn.
      const stranded = findSessionsStrandedByAgentDefaults({
        provider: providerOverride,
        ...(modelPair ? { model: modelPair } : {}),
        sessions: getSessionsByAgent(s.agentId).filter((sibling) => sibling.sessionKey !== s.sessionKey),
      });
      if (stranded.length > 0) {
        const names = stranded.map((sibling) => sibling.name?.trim() || sibling.sessionKey).join(", ");
        fail(
          `Cannot propagate to agent ${s.agentId}: ${stranded.length} sibling session(s) would be left on a provider/model pair they cannot run: ${names}. Change them first: ravi sessions set-model <session> <model|clear> or ravi sessions set-provider <session> <provider> --model <model>.`,
        );
        return;
      }
    }
    // Provider and model land together or not at all: a failed second write must not leave the new
    // provider next to the old model.
    applySessionRuntimeConfigAtomically(() => {
      updateSessionRuntimeProviderOverride(s.sessionKey, providerOverride);
      if (modelPair) updateSessionModelOverride(s.sessionKey, modelPair);
    });
    if (providerOverride && s.providerSessionId && s.runtimeProvider && s.runtimeProvider !== providerOverride) {
      clearProviderSessionForConfigChange(s.sessionKey);
    }

    let rematerializedSessions: ReturnType<typeof syncAgentSessionsToAgentRuntime>["rematerializedSessions"] = [];
    if (!providerOverride && agent) {
      const clearedSession =
        resolveSession(s.sessionKey) ??
        ({
          ...s,
          runtimeProviderOverride: undefined,
        } as SessionEntry);
      const rematerialized = rematerializeSessionToAgentRuntime(clearedSession, agent);
      if (rematerialized) rematerializedSessions = [rematerialized];
    }

    let propagated = false;
    if (propagate === true && providerOverride && agent) {
      // A paired write replaces the agent model too, and drops a preset reference like any direct model write.
      const propagatedAgent = modelPair
        ? { ...agent, id: s.agentId, provider: providerOverride, model: modelPair, modelPresetId: undefined }
        : { ...agent, id: s.agentId, provider: providerOverride };
      updateAgent(
        s.agentId,
        modelPair
          ? { provider: providerOverride, model: modelPair, modelPresetId: null }
          : { provider: providerOverride },
      );
      // Keep ConfigStore from serving the old agent defaults until its periodic refresh.
      nats.emit("ravi.config.changed", {}).catch((error: unknown) => {
        logger.child("cli:sessions").warn("Could not notify the gateway that agent defaults changed", {
          diagnostic: errorDiagnostic(error, { operation: "sessions_set_provider_config_changed" }),
        });
      });
      const siblingSync = syncAgentSessionsToAgentRuntime({
        agent: propagatedAgent,
        rematerialize: true,
      });
      rematerializedSessions = siblingSync.rematerializedSessions;
      propagated = true;
    }

    const agentDiff = describeSessionAgentDefaultDiff({
      agentId: s.agentId,
      sessionName: label,
      axis: "provider",
      sessionValue: providerOverride,
      agent: propagated && providerOverride ? { ...agent, id: s.agentId, provider: providerOverride } : agent,
    });

    if (!asJson) {
      if (providerOverride) {
        console.log(
          `Set runtime provider to "${providerOverride}"${modelPair ? ` and model to "${modelPair}"` : ""} for: ${label}`,
        );
      } else {
        console.log(`Cleared runtime provider override for: ${label}`);
      }
      console.log("Note: takes effect on the next turn; existing provider session state is cleared when incompatible.");
      if (rematerializedSessions.length > 0 && !providerOverride) {
        console.log(
          `Rematerialized last-used runtime_provider to follow agent default (${rematerializedSessions[0]?.runtimeProvider}).`,
        );
      }
      if (propagated) {
        console.log(
          `Propagated provider to agent '${s.agentId}'. Rematerialized ${rematerializedSessions.length} sibling session(s) without overrides.`,
        );
      } else if (agentDiff.agentDefaultDiffers && agentDiff.hint) {
        console.log(`Note: ${agentDiff.hint}`);
        if (agentDiff.propagateCommand) {
          console.log(`Propagate upward: ${agentDiff.propagateCommand}`);
        }
      }
    }

    if (shouldReturnStructuredResult(asJson)) {
      const after = readPersistedSessionMutation(
        s,
        "set-provider",
        (session) =>
          (session.runtimeProviderOverride ?? null) === providerOverride &&
          (!modelPair || (session.modelOverride ?? null) === modelPair),
      );
      const effective = resolveEffectiveSessionSelection(after, after.modelOverride ?? null);
      const modelChanged = Boolean(modelPair) && (s.modelOverride ?? null) !== modelPair;
      const payload = buildSessionMutationJson(
        "set-provider",
        s,
        after,
        beforeProviderOverride !== providerOverride || modelChanged,
        {
          runtimeProviderOverride: providerOverride,
          ...(modelPair ? { modelOverride: modelPair } : {}),
          effectiveProvider: effective.effectiveProvider,
          providerSource: effective.providerSource,
          appliesOn: "next-turn-runtime-restart",
          ...agentDiff,
          propagated,
          rematerializedSessions,
        },
      );
      return returnStructuredResult(payload, asJson);
    }
  }

  @Command({ name: "set-model", description: "Set session model override" })
  @CommandAccess({
    kind: "mutate",
    resource: "sessions",
    action: "set-model",
    risk: "medium",
    consoleScope: "session",
    resourceId: "nameOrKey",
  })
  async setModel(
    @Arg("nameOrKey", { description: "Session name or key" }) nameOrKey: string,
    @Arg("model", {
      description: "Model name (sonnet, opus, haiku) or 'clear' to remove override",
    })
    model: string,
    @Option({ flags: "--json", description: "Print raw JSON result" })
    asJson?: boolean,
    @Option({
      flags: "--propagate",
      description: "Also set the agent default model and rematerialize sibling sessions without overrides",
    })
    propagate?: boolean,
  ) {
    const s = resolveSession(nameOrKey);
    if (!s) {
      fail(`Session not found: ${nameOrKey}`);
      return;
    }

    // Scope: only own session can be modified
    const scopeCtx = getScopeContext();
    if (isScopeEnforced(scopeCtx) && !canModifySession(scopeCtx, s.name ?? s.sessionKey)) {
      fail(`Session not found: ${nameOrKey}`);
      return;
    }

    const label = s.name ?? s.sessionKey;
    const modelOverride = model === "clear" ? null : model;
    const beforeModelOverride = s.modelOverride ?? null;
    const agent = getAgent(s.agentId) ?? loadRouterConfig().agents[s.agentId] ?? null;
    if (propagate === true && modelOverride && agent) {
      assertAgentDefaultsWriteAuthorized(s.agentId);
    }
    const nextRuntime = resolveEffectiveSessionRuntime({
      session: { ...s, modelOverride: modelOverride ?? undefined },
      agent,
    });
    if (modelOverride === null && !nextRuntime.model.value && agent?.modelPresetId) {
      // A disabled or missing agent preset resolves to no model; clearing would unmask it and the next turn
      // would be rejected at launch.
      fail(
        `Clearing leaves the session on agent preset '${agent.modelPresetId}', which is not usable (disabled or missing). Fix the preset or pick a model: ravi sessions set-model ${nameOrKey} <model>`,
      );
      return;
    }
    if (nextRuntime.model.value && nextRuntime.model.source !== "runtime_default") {
      // The runtime default is exempt, as everywhere else in this file: it is `sonnet` by default and the
      // launcher remaps it to the provider's own default model (applyProviderModelRule), so a clear that
      // falls back to it runs fine. An agent model, on the other hand, must run on the session's provider.
      assertModelValidForProvider(
        nextRuntime.provider.value,
        nextRuntime.model.value,
        modelOverride === null
          ? `Clearing leaves the session on the agent model '${nextRuntime.model.value}'. Pick a model the provider runs: ravi sessions set-model ${nameOrKey} <model>`
          : listRegisteredRuntimeProviderIds().some((candidate) => validateRuntimeModelSelector(candidate, model).ok)
            ? `To change runtime and model together: ravi sessions set-provider ${nameOrKey} <provider> --model ${model}`
            : undefined,
      );
    }
    if (propagate === true && modelOverride && agent) {
      assertModelValidForProvider(agent.provider, modelOverride);
    }
    if (model === "clear") {
      updateSessionModelOverride(s.sessionKey, null);
      if (!asJson) console.log(`Cleared model override for: ${label}`);
    } else {
      updateSessionModelOverride(s.sessionKey, model);
      if (!asJson) console.log(`Set model to "${model}" for: ${label}`);
    }

    let rematerializedSessions: ReturnType<typeof syncAgentSessionsToAgentRuntime>["rematerializedSessions"] = [];
    let propagated = false;
    if (propagate === true && modelOverride && agent) {
      updateAgent(s.agentId, { model: modelOverride, modelPresetId: null });
      const siblingSync = syncAgentSessionsToAgentRuntime({
        agent: { ...agent, id: s.agentId, model: modelOverride, modelPresetId: undefined },
        rematerialize: true,
      });
      rematerializedSessions = siblingSync.rematerializedSessions;
      propagated = true;
    }

    const agentDiff = describeSessionAgentDefaultDiff({
      agentId: s.agentId,
      sessionName: label,
      axis: "model",
      sessionValue: modelOverride,
      agent: propagated && modelOverride ? { ...agent, id: s.agentId, model: modelOverride } : agent,
    });

    const event: SessionModelChangedEvent = {
      sessionKey: s.sessionKey,
      sessionName: label,
      modelOverride,
      effectiveModel: resolveEffectiveSessionModel(s, modelOverride),
      changedAt: Date.now(),
    };

    let notification = { delivered: false, error: null as string | null };
    try {
      await nats.emit(SESSION_MODEL_CHANGED_TOPIC, event);
      notification = { delivered: true, error: null };
      if (!asJson)
        console.log("Live daemon notified; active session will switch without daemon restart when supported.");
    } catch (err) {
      notification = {
        delivered: false,
        error: err instanceof Error ? err.message : String(err),
      };
      if (!asJson) console.log("Saved override. Live daemon notification failed; next cold session will use it.");
    }

    if (!asJson) {
      if (propagated) {
        console.log(
          `Propagated model to agent '${s.agentId}'. Rematerialized ${rematerializedSessions.length} sibling session(s) without overrides.`,
        );
      } else if (agentDiff.agentDefaultDiffers && agentDiff.hint) {
        console.log(`Note: ${agentDiff.hint}`);
        if (agentDiff.propagateCommand) {
          console.log(`Propagate upward: ${agentDiff.propagateCommand}`);
        }
      }
    }

    if (shouldReturnStructuredResult(asJson)) {
      const after = readPersistedSessionMutation(
        s,
        "set-model",
        (session) => (session.modelOverride ?? null) === modelOverride,
      );
      const payload = buildSessionMutationJson("set-model", s, after, beforeModelOverride !== modelOverride, {
        modelOverride,
        effectiveModel: event.effectiveModel,
        event,
        notification: {
          topic: SESSION_MODEL_CHANGED_TOPIC,
          ...notification,
        },
        ...agentDiff,
        propagated,
        rematerializedSessions,
      });
      return returnStructuredResult(payload, asJson);
    }
  }

  @Command({ name: "set-effort", description: "Set session reasoning effort override" })
  @CommandAccess({
    kind: "mutate",
    resource: "sessions",
    action: "set-effort",
    risk: "medium",
  })
  setEffort(
    @Arg("nameOrKey", { description: "Session name or key" }) nameOrKey: string,
    @Arg("level", {
      description: `Reasoning effort (${formatRuntimeEffortLevels()}) or 'clear'`,
    })
    level: string,
    @Option({ flags: "--json", description: "Print raw JSON result" })
    asJson?: boolean,
  ) {
    const s = resolveSession(nameOrKey);
    if (!s) {
      fail(`Session not found: ${nameOrKey}`);
      return;
    }

    const scopeCtx = getScopeContext();
    if (isScopeEnforced(scopeCtx) && !canModifySession(scopeCtx, s.name ?? s.sessionKey)) {
      fail(`Session not found: ${nameOrKey}`);
      return;
    }

    const normalizedLevel = level.trim().toLowerCase();
    if (!normalizedLevel) {
      fail(`Invalid effort: ${level}. Valid values: ${formatRuntimeEffortLevels()}, clear`);
      return;
    }
    const effortOverride =
      normalizedLevel === "clear" ? null : (parseRuntimeEffort(normalizedLevel) as SessionEntry["effortOverride"]);
    const beforeEffortOverride = s.effortOverride ?? null;
    const label = s.name ?? s.sessionKey;

    if (effortOverride === null) {
      updateSessionEffortOverride(s.sessionKey, null);
      if (!asJson) console.log(`Cleared effort override for: ${label}`);
    } else {
      updateSessionEffortOverride(s.sessionKey, effortOverride);
      if (!asJson) console.log(`Set effort to "${effortOverride}" for: ${label}`);
    }

    const effective = resolveEffectiveSessionEffort(s, effortOverride);
    if (shouldReturnStructuredResult(asJson)) {
      const after = readPersistedSessionMutation(
        s,
        "set-effort",
        (session) => (session.effortOverride ?? null) === effortOverride,
      );
      const payload = buildSessionMutationJson("set-effort", s, after, beforeEffortOverride !== effortOverride, {
        effortOverride,
        effectiveEffort: effective.effort,
        effectiveEffortSource: effective.source,
        appliesOn: "next-turn-runtime-restart",
      });
      return returnStructuredResult(payload, asJson);
    }

    console.log("Note: takes effect on the next turn; active runtime restarts when effort changes.");
  }

  @Command({ name: "set-thinking", description: "Set session thinking level" })
  @CommandAccess({
    kind: "mutate",
    resource: "sessions",
    action: "set-thinking",
    risk: "medium",
    consoleScope: "session",
    resourceId: "nameOrKey",
  })
  setThinking(
    @Arg("nameOrKey", { description: "Session name or key" }) nameOrKey: string,
    @Arg("level", {
      description: "Thinking level (off, normal, verbose) or 'clear'",
    })
    level: string,
    @Option({ flags: "--json", description: "Print raw JSON result" })
    asJson?: boolean,
  ) {
    const s = resolveSession(nameOrKey);
    if (!s) {
      fail(`Session not found: ${nameOrKey}`);
      return;
    }

    // Scope: only own session can be modified
    const scopeCtx = getScopeContext();
    if (isScopeEnforced(scopeCtx) && !canModifySession(scopeCtx, s.name ?? s.sessionKey)) {
      fail(`Session not found: ${nameOrKey}`);
      return;
    }

    const valid = ["off", "normal", "verbose", "clear"];
    if (!valid.includes(level)) {
      fail(`Invalid thinking level: ${level}. Must be one of: ${valid.join(", ")}`);
      return;
    }

    const label = s.name ?? s.sessionKey;
    const beforeThinkingLevel = s.thinkingLevel ?? null;
    const thinkingLevel = level === "clear" ? null : (level as NonNullable<SessionEntry["thinkingLevel"]>);
    if (level === "clear") {
      updateSessionThinkingLevel(s.sessionKey, null);
      if (!asJson) console.log(`Cleared thinking level for: ${label}`);
    } else {
      updateSessionThinkingLevel(s.sessionKey, level);
      if (!asJson) console.log(`Set thinking to "${level}" for: ${label}`);
    }

    const after =
      resolveSession(s.sessionKey) ??
      ({
        ...s,
        ...(thinkingLevel === null ? { thinkingLevel: undefined } : { thinkingLevel }),
      } as SessionEntry);
    if (shouldReturnStructuredResult(asJson)) {
      const payload = buildSessionMutationJson("set-thinking", s, after, beforeThinkingLevel !== thinkingLevel, {
        thinkingLevel,
        appliesOn: "next-session-start",
      });
      printJson(payload);
      return payload;
    }

    console.log("Note: takes effect on next session start (reset or daemon restart).");
  }

  @Command({
    name: "update",
    description:
      "Atomically update session provider/model/effort/thinking, prove the result with a live provider turn, and roll back on failure",
  })
  @CommandAccess({
    kind: "mutate",
    resource: "sessions",
    action: "update",
    risk: "medium",
    consoleScope: "session",
    resourceId: "nameOrKey",
  })
  async update(
    @Arg("nameOrKey", { description: "Session name or key" }) nameOrKey: string,
    @Option({
      flags: "--provider <provider>",
      description: `Runtime provider (${listRegisteredRuntimeProviderIds().join("|")}) or 'clear' to remove the override`,
    })
    provider?: string,
    @Option({
      flags: "--model <model>",
      description: "Model id for the effective provider, or 'clear' to remove the override",
    })
    model?: string,
    @Option({
      flags: "--effort <level>",
      description: `Reasoning effort (${formatRuntimeEffortLevels()}) or 'clear'`,
    })
    effort?: string,
    @Option({
      flags: "--thinking <level>",
      description: "Thinking level (off|normal|verbose) or 'clear'",
    })
    thinking?: string,
    @Option({
      flags: "--skip-probe",
      description: "Apply without the liveness probe (no rollback protection)",
    })
    skipProbe?: boolean,
    @Option({
      flags: "--probe-timeout <seconds>",
      description: `Liveness probe timeout in seconds (default ${Math.round(DEFAULT_RUNTIME_PROBE_TIMEOUT_MS / 1000)})`,
    })
    probeTimeout?: string,
    @Option({ flags: "--json", description: "Print raw JSON result" })
    asJson?: boolean,
  ) {
    const s = resolveSession(nameOrKey);
    if (!s) {
      fail(`Session not found: ${nameOrKey}`);
      return;
    }

    const scopeCtx = getScopeContext();
    if (isScopeEnforced(scopeCtx) && !canModifySession(scopeCtx, s.name ?? s.sessionKey)) {
      fail(`Session not found: ${nameOrKey}`);
      return;
    }

    // Fail fast: every requested axis is parsed and validated before any write.
    let axes: ReturnType<typeof parseSessionRuntimeUpdateAxes>;
    try {
      axes = parseSessionRuntimeUpdateAxes({
        ...(provider !== undefined ? { provider } : {}),
        ...(model !== undefined ? { model } : {}),
        ...(effort !== undefined ? { effort } : {}),
        ...(thinking !== undefined ? { thinking } : {}),
      });
    } catch (error) {
      if (error instanceof SessionRuntimeUpdateError) {
        failSessionUsage("sessions update", error.message, SESSION_UPDATE_USAGE_HINT, asJson);
      }
      throw error;
    }

    let probeTimeoutMs: number | undefined;
    if (probeTimeout !== undefined) {
      const seconds = Number.parseInt(probeTimeout, 10);
      if (!Number.isFinite(seconds) || seconds <= 0 || seconds > 600) {
        failSessionUsage(
          "sessions update",
          `Invalid --probe-timeout: ${probeTimeout}. Use a number of seconds between 1 and 600.`,
          "Pass --probe-timeout as whole seconds between 1 and 600, or omit it for the default",
          asJson,
        );
      }
      probeTimeoutMs = seconds * 1000;
    }

    if (axes.provider?.set) {
      assertSessionProviderSelectionAuthorized(s, axes.provider.set);
    }

    const label = s.name ?? s.sessionKey;
    const agent = getAgent(s.agentId) ?? loadRouterConfig().agents[s.agentId] ?? null;

    let result: Awaited<ReturnType<typeof applySessionRuntimeUpdate>>;
    try {
      result = await applySessionRuntimeUpdate({
        session: s,
        agent,
        axes,
        probe: skipProbe !== true,
        ...(probeTimeoutMs ? { probeTimeoutMs } : {}),
      });
    } catch (error) {
      if (error instanceof SessionRuntimeUpdateError) {
        failSessionUsage("sessions update", error.message, SESSION_UPDATE_USAGE_HINT, asJson);
      }
      throw error;
    }

    if (result.probe && !result.probe.ok) {
      const probeError = result.probe.error ?? "probe failed";
      const inspect = `ravi sessions info ${label} --json`;
      const restoreCommand = sessionRuntimeRestoreCommand(label, result.changed, result.before);
      const restoreError = result.rollbackError ?? "no error text";
      let outcome: string;
      let suggestedAction: string;
      if (result.rolledBack) {
        outcome = `restored the previous runtime config for ${label}`;
        suggestedAction = runtimeProbeFailureNextStep(result.probe, s.agentId);
      } else if (!result.rollbackError) {
        // The conditional restore ran and found a newer update: that is known
        // even when its values could not be read back.
        outcome = `a concurrent runtime update replaced this configuration during the probe, so nothing was restored — the newer update owns ${label} now`;
        suggestedAction = `Inspect the session's current runtime (${inspect}) before retrying; a newer update already changed it`;
      } else if (!result.storedStateKnown) {
        outcome = `the restore FAILED (${restoreError}) and the stored configuration could not be read afterwards, so it is unknown whether the unproven configuration or a newer update is stored for ${label}`;
        suggestedAction = restoreCommand
          ? `Inspect first: ${inspect}. A newer update may own the session, so restore only if it still shows this update's values: ${restoreCommand}`
          : `Inspect first: ${inspect}. A newer update may own the session, and the previous values cannot be written as a command (${UNREPRESENTABLE_PREVIOUS_VALUE}); restore by hand only if the session still shows this update's values`;
      } else if (result.superseded && sameRuntimeSnapshot(result.after, result.before)) {
        // The values equal the previous ones under a revision this update did not
        // write. That is either this restore committing and then throwing, or a
        // newer update that wrote the same values: the data cannot tell which, and
        // neither case has anything left to restore from this update.
        outcome = `the restore reported an error (${restoreError}), and the stored configuration already equals the previous runtime config for ${label} — either that restore committed before failing or a newer update wrote the same values`;
        suggestedAction = `Nothing to restore from this update: confirm with ${inspect}, then pick a model/provider this installation can run and retry ravi sessions update`;
      } else if (result.superseded) {
        outcome = `the restore FAILED (${restoreError}), but the stored configuration is no longer this update's — a newer update owns ${label} now`;
        suggestedAction = `Nothing to restore from this update: inspect ${inspect}; the newer update governs the session`;
      } else {
        outcome = `the restore FAILED (${restoreError}), so the unproven configuration is STILL persisted for ${label}`;
        suggestedAction = restoreCommand
          ? `Check first: ${inspect}. If it still shows this update's values (a newer update may have landed since this report), restore the previous values without probing again: ${restoreCommand}`
          : `Check first: ${inspect}. The previous values cannot be written as a command (${UNREPRESENTABLE_PREVIOUS_VALUE}); if the session still shows this update's values, restore them by hand`;
      }
      contractFail(
        "sessions update",
        "RUNTIME_PROBE_FAILED",
        `Liveness probe failed for ${result.effective.provider}/${result.effective.model ?? "(default model)"} while ${describeRuntimeProbePhase(result.probe.phase)}; ${outcome}. Probe error: ${probeError}`,
        {
          ...{
            asJson,
            details: {
              session: { sessionKey: result.sessionKey, sessionName: result.sessionName },
              effective: result.effective,
              probe: result.probe,
              // Typed projection (agent-contract `runtimeProbe`): where the probe
              // stopped and, at the credential step, each refused entry and why.
              runtimeProbe: {
                phase: result.probe.phase ?? null,
                provider: result.probe.provider,
                model: result.probe.model,
                upstreamProvider: result.probe.upstreamProvider ?? null,
                rejectedCredentials: result.probe.rejectedCredentials ?? [],
              },
              // Reaches the envelope through a typed projection (agent-contract
              // `runtimeUpdate`): flags and the four override ids, nothing else.
              runtimeUpdate: {
                rolledBack: result.rolledBack,
                superseded: result.storedStateKnown || result.superseded ? result.superseded : null,
                storedStateKnown: result.storedStateKnown,
                ...(result.rollbackError ? { rollbackError: result.rollbackError } : {}),
                before: result.before,
                stored: result.storedStateKnown ? result.after : null,
              },
              suggestedAction,
            },
          },
          diagnostic: errorDiagnostic(probeError, { operation: "sessions update" }),
        },
      );
    }

    // The live daemon only hears about the model after the probe proved it —
    // and never about a configuration a concurrent update already replaced.
    let notification = { delivered: false, error: null as string | null };
    if (result.changed.model && !result.superseded) {
      const event: SessionModelChangedEvent = {
        sessionKey: s.sessionKey,
        sessionName: label,
        modelOverride: result.after.modelOverride,
        effectiveModel: result.effective.model ?? resolveEffectiveSessionModel(s, result.after.modelOverride),
        changedAt: Date.now(),
      };
      try {
        await nats.emit(SESSION_MODEL_CHANGED_TOPIC, event);
        notification = { delivered: true, error: null };
      } catch (err) {
        notification = { delivered: false, error: err instanceof Error ? err.message : String(err) };
      }
    }

    if (!asJson) {
      const changedAxes = Object.entries(result.changed)
        .filter(([, changed]) => changed)
        .map(([axis]) => axis)
        .join(", ");
      console.log(`Updated ${changedAxes} for: ${label}`);
      console.log(
        `Effective runtime: provider=${result.effective.provider} model=${result.effective.model ?? "(default)"} effort=${result.effective.effort ?? "(default)"} thinking=${result.effective.thinking ?? "(default)"}`,
      );
      if (result.probe) {
        console.log(`Liveness probe passed in ${Math.round(result.probe.durationMs / 1000)}s.`);
      } else {
        console.log("Liveness probe skipped (--skip-probe): this change is unproven.");
      }
      if (result.superseded) {
        console.log(
          "Note: a concurrent runtime update has since replaced this configuration; the newer update governs the session now.",
        );
      }
      if (result.clearedProviderSession) {
        console.log("Cleared incompatible provider session state; the next turn starts fresh on the new provider.");
      }
      console.log("Note: takes effect on the next turn; active runtime restarts when the selection changes.");
    }

    if (shouldReturnStructuredResult(asJson)) {
      const payload = {
        action: "update",
        session: { sessionKey: result.sessionKey, sessionName: result.sessionName },
        changed: result.changed,
        before: result.before,
        after: result.after,
        effective: result.effective,
        probe: result.probe,
        rolledBack: false,
        superseded: result.superseded,
        clearedProviderSession: result.clearedProviderSession,
        rematerializedToAgentRuntime: result.rematerializedToAgentRuntime,
        ...(result.changed.model ? { notification: { topic: SESSION_MODEL_CHANGED_TOPIC, ...notification } } : {}),
        appliesOn: "next-turn-runtime-restart",
      };
      return returnStructuredResult(payload, asJson);
    }
  }

  @Command({ name: "reset", description: "Reset a session (fresh start)" })
  @CommandAccess({
    kind: "mutate",
    resource: "sessions",
    action: "reset",
    risk: "medium",
    requiresConfirmation: true,
  })
  async reset(
    @Arg("nameOrKey", { description: "Session name or key" }) nameOrKey: string,
    @Option({ flags: "--json", description: "Print raw JSON result" })
    asJson?: boolean,
    @Option({
      flags: "--execute",
      description: "Actually reset the session; default is a dry-run that only shows the plan (exit 3)",
    })
    execute?: boolean,
  ) {
    const s = resolveSession(nameOrKey);
    if (!s) {
      failSessionNotFound("sessions reset", nameOrKey, asJson);
    }

    // Scope: only own session can be modified
    const scopeCtx = getScopeContext();
    if (isScopeEnforced(scopeCtx) && !canModifySession(scopeCtx, s.name ?? s.sessionKey)) {
      failSessionNotFound("sessions reset", nameOrKey, asJson);
    }

    if (execute !== true) {
      // Write brake (Manual v2 7.8): the session context is irrecoverable after
      // a reset, so dry-run by default and exit 3 before any state change.
      contractDryRun("sessions reset", { session: s.name ?? s.sessionKey, sessionKey: s.sessionKey }, { asJson });
    }

    const cliInvocation = buildCliInvocationMetadata({
      group: "sessions",
      name: "reset",
      tool: "sessions_reset",
    });
    const before = buildSessionMutationAuditSnapshot(s);
    const startedAt = Date.now();
    await emitSessionMutationAudit("reset", "requested", {
      cliInvocation,
      before,
    });

    // Abort active SDK subprocess so it doesn't keep the old context
    try {
      await nats.emit("ravi.session.abort", {
        sessionKey: s.sessionKey,
        sessionName: s.name,
        source: "cli",
        action: "sessions.reset",
        reason: "cli_session_reset",
        actor: cliInvocation.raviContext.agentId ?? cliInvocation.process.user ?? "cli",
        correlationId: cliInvocation.invocationId,
      });
    } catch {
      /* session may not be active */
    }

    const changed = resetSession(s.sessionKey);
    const revokedContexts = revokeAgentRuntimeContextsForSession(s.sessionKey, {
      reason: "cli_session_reset",
    });
    const afterSession = resolveSession(s.sessionKey);
    await emitSessionMutationAudit("reset", "completed", {
      cliInvocation,
      before,
      after: afterSession ? buildSessionMutationAuditSnapshot(afterSession) : null,
      changed,
      revokedContexts: revokedContexts.length,
      durationMs: Date.now() - startedAt,
    });
    if (shouldReturnStructuredResult(asJson)) {
      const payload = buildSessionMutationJson("reset", s, afterSession, changed, {
        nextMessageStartsFreshConversation: true,
        audit: {
          requested: true,
          completed: true,
          durationMs: Date.now() - startedAt,
        },
        revokedContexts: revokedContexts.length,
      });
      return returnStructuredResult(payload, asJson);
    }
    console.log(`Session reset: ${s.name ?? s.sessionKey}`);
    console.log("Next message will start a fresh conversation.");
    if (revokedContexts.length > 0) {
      console.log(`Revoked runtime context(s): ${revokedContexts.length}`);
    }
  }

  @Command({ name: "delete", description: "Delete a session permanently" })
  @CommandAccess({
    kind: "mutate",
    resource: "sessions",
    action: "delete",
    risk: "destructive",
    requiresConfirmation: true,
  })
  async delete(
    @Arg("nameOrKey", { description: "Session name or key" }) nameOrKey: string,
    @Option({ flags: "--json", description: "Print raw JSON result" })
    asJson?: boolean,
    @Option({
      flags: "--execute",
      description: "Actually delete the session; default is a dry-run that only shows the plan (exit 3)",
    })
    execute?: boolean,
  ) {
    const s = resolveSession(nameOrKey);
    if (!s) {
      failSessionNotFound("sessions delete", nameOrKey, asJson);
    }

    // Scope: only own session can be modified
    const scopeCtx = getScopeContext();
    if (isScopeEnforced(scopeCtx) && !canModifySession(scopeCtx, s.name ?? s.sessionKey)) {
      failSessionNotFound("sessions delete", nameOrKey, asJson);
    }

    if (execute !== true) {
      // Write brake (Manual v2 7.8): deletion is permanent, so dry-run by
      // default and exit 3 before any state change.
      contractDryRun("sessions delete", { session: s.name ?? s.sessionKey, sessionKey: s.sessionKey }, { asJson });
    }

    const cliInvocation = buildCliInvocationMetadata({
      group: "sessions",
      name: "delete",
      tool: "sessions_delete",
    });
    const before = buildSessionMutationAuditSnapshot(s);
    const startedAt = Date.now();
    await emitSessionMutationAudit("delete", "requested", {
      cliInvocation,
      before,
    });

    // Abort SDK subprocess first
    try {
      await nats.emit("ravi.session.abort", {
        sessionKey: s.sessionKey,
        sessionName: s.name,
        source: "cli",
        action: "sessions.delete",
        reason: "cli_session_delete",
        actor: cliInvocation.raviContext.agentId ?? cliInvocation.process.user ?? "cli",
        correlationId: cliInvocation.invocationId,
      });
    } catch {
      /* session may not be active */
    }

    const revokedContexts = revokeAgentRuntimeContextsForSession(s.sessionKey, {
      reason: "cli_session_delete",
    });
    const changed = deleteSession(s.sessionKey);
    await emitSessionMutationAudit("delete", "completed", {
      cliInvocation,
      before,
      after: null,
      changed,
      revokedContexts: revokedContexts.length,
      durationMs: Date.now() - startedAt,
    });
    if (shouldReturnStructuredResult(asJson)) {
      const payload = buildSessionMutationJson("delete", s, null, changed, {
        audit: {
          requested: true,
          completed: true,
          durationMs: Date.now() - startedAt,
        },
        revokedContexts: revokedContexts.length,
      });
      return returnStructuredResult(payload, asJson);
    }
    console.log(`🗑️ Session deleted: ${s.name ?? s.sessionKey}`);
    if (revokedContexts.length > 0) {
      console.log(`Revoked runtime context(s): ${revokedContexts.length}`);
    }
  }

  @Command({
    name: "prune",
    description: "Prune sessions inactive for a duration (dry-run by default)",
  })
  @CommandAccess({
    kind: "mutate",
    resource: "sessions",
    action: "prune",
    risk: "destructive",
    requiresConfirmation: true,
  })
  async prune(
    @Option({
      flags: "--inactive-for <duration>",
      description: "Only match sessions inactive for this duration",
    })
    inactiveFor?: string,
    @Option({ flags: "--agent <id>", description: "Filter by agent ID" })
    agentId?: string,
    @Option({
      flags: "--ephemeral",
      description: "Only match ephemeral sessions",
    })
    ephemeralOnly?: boolean,
    @Option({
      flags: "--name-prefix <prefix>",
      description: "Only match sessions whose name or key starts with prefix",
    })
    namePrefix?: string,
    @Option({
      flags: "--execute",
      description: "Actually delete matching sessions; default is dry-run",
    })
    execute?: boolean,
    @Option({ flags: "--json", description: "Print raw JSON result" })
    asJson?: boolean,
  ) {
    const inactiveDuration = normalizeOptionalFilter(inactiveFor);
    if (!inactiveDuration) {
      fail("Missing required filter: --inactive-for <duration>");
      return;
    }

    const inactiveForMs = parseDurationMs(inactiveDuration);
    if (!inactiveForMs || inactiveForMs <= 0) {
      fail(`Invalid --inactive-for duration: ${inactiveDuration}. Use format like 12h, 2d, 30m`);
      return;
    }

    const normalizedAgentId = normalizeOptionalFilter(agentId);
    const normalizedNamePrefix = normalizeOptionalFilter(namePrefix);
    const now = Date.now();
    const cutoff = now - inactiveForMs;
    let sessions = normalizedAgentId ? getSessionsByAgent(normalizedAgentId) : listSessions();

    const scopeCtx = getScopeContext();
    if (isScopeEnforced(scopeCtx)) {
      sessions = execute
        ? sessions.filter((session) => canModifySession(scopeCtx, sessionLabel(session)))
        : filterAccessibleSessions(scopeCtx, sessions);
    }

    const candidates = sessions.filter(
      (session) =>
        session.updatedAt <= cutoff &&
        (!ephemeralOnly || session.ephemeral) &&
        matchesSessionPrefix(session, normalizedNamePrefix),
    );

    const filters = {
      inactiveFor: inactiveDuration,
      inactiveForMs,
      inactiveSince: cutoff,
      inactiveSinceIso: new Date(cutoff).toISOString(),
      agentId: normalizedAgentId ?? null,
      ephemeralOnly: Boolean(ephemeralOnly),
      namePrefix: normalizedNamePrefix ?? null,
    };

    const candidatePayload = candidates.map((session) => buildPruneSessionJson(session, now));

    if (!execute) {
      const payload = {
        action: "prune",
        dryRun: true,
        execute: false,
        filters,
        scanned: sessions.length,
        matched: candidates.length,
        deleted: 0,
        candidates: candidatePayload,
      };
      if (asJson) {
        printJson(payload);
        return payload;
      }
      console.log(`Dry-run: ${candidates.length} session(s) inactive for ${inactiveDuration} would be deleted.`);
      if (candidates.length > 0) {
        console.log("\n  NAME                                  AGENT     INACTIVE   UPDATED             TYPE");
        console.log("  ────────────────────────────────────  ────────  ─────────  ──────────────────  ─────────");
        for (const session of candidates) {
          const name = sessionLabel(session).padEnd(38);
          const agent = session.agentId.padEnd(8);
          const inactive = timeAgo(session.updatedAt).padEnd(9);
          const updated = formatDate(session.updatedAt).padEnd(18);
          const type = (session.ephemeral ? "ephemeral" : "permanent").padEnd(9);
          console.log(`  ${name}  ${agent}  ${inactive}  ${updated}  ${type}`);
        }
        console.log("\nRun again with --execute to delete these sessions.");
      }
      return payload;
    }

    const cliInvocation = buildCliInvocationMetadata({
      group: "sessions",
      name: "prune",
      tool: "sessions_prune",
    });
    const startedAt = Date.now();
    const results: Array<Record<string, unknown>> = [];
    let deletedCount = 0;

    for (const session of candidates) {
      const before = buildSessionMutationAuditSnapshot(session);
      await emitSessionMutationAudit("prune", "requested", {
        cliInvocation,
        before,
      });

      try {
        await nats.emit("ravi.session.abort", {
          sessionKey: session.sessionKey,
          sessionName: session.name,
          source: "cli",
          action: "sessions.prune",
          reason: "cli_session_prune_inactive",
          actor: cliInvocation.raviContext.agentId ?? cliInvocation.process.user ?? "cli",
          correlationId: cliInvocation.invocationId,
        });
      } catch {
        /* session may not be active */
      }

      const revokedContexts = revokeAgentRuntimeContextsForSession(session.sessionKey, {
        reason: "cli_session_prune_inactive",
      });
      const changed = deleteSession(session.sessionKey);
      if (changed) deletedCount += 1;
      await emitSessionMutationAudit("prune", "completed", {
        cliInvocation,
        before,
        after: null,
        changed,
        revokedContexts: revokedContexts.length,
        durationMs: Date.now() - startedAt,
      });

      results.push({
        ...buildPruneSessionJson(session, now),
        changed,
        revokedContexts: revokedContexts.length,
      });
    }

    const payload = {
      action: "prune",
      dryRun: false,
      execute: true,
      filters,
      scanned: sessions.length,
      matched: candidates.length,
      deleted: deletedCount,
      results,
    };
    if (asJson) {
      printJson(payload);
      return payload;
    }

    console.log(`Deleted ${deletedCount}/${candidates.length} session(s) inactive for ${inactiveDuration}.`);
    return payload;
  }

  // ===========================================================================
  // Ephemeral Commands
  // ===========================================================================

  @Command({
    name: "set-ttl",
    description: "Make a session ephemeral with a TTL",
  })
  @CommandAccess({
    kind: "mutate",
    resource: "sessions",
    action: "set-ttl",
    risk: "medium",
  })
  setTtl(
    @Arg("nameOrKey", { description: "Session name or key" }) nameOrKey: string,
    @Arg("duration", { description: "TTL duration (e.g. 5h, 30m, 1d)" })
    duration: string,
    @Option({ flags: "--json", description: "Print raw JSON result" })
    asJson?: boolean,
  ) {
    const s = resolveSession(nameOrKey);
    if (!s) {
      fail(`Session not found: ${nameOrKey}`);
      return;
    }

    // Scope: only own session can be modified
    const scopeCtx = getScopeContext();
    if (isScopeEnforced(scopeCtx) && !canModifySession(scopeCtx, s.name ?? s.sessionKey)) {
      fail(`Session not found: ${nameOrKey}`);
      return;
    }

    const ttlMs = parseDurationMs(duration);
    if (!ttlMs) {
      fail(`Invalid duration: ${duration}. Use format like 5h, 30m, 1d`);
      return;
    }

    const startedAt = Date.now();
    setSessionEphemeral(s.sessionKey, ttlMs);
    const expiresAt = new Date(startedAt + ttlMs);
    const after =
      resolveSession(s.sessionKey) ??
      ({
        ...s,
        ephemeral: true,
        expiresAt: expiresAt.getTime(),
      } as SessionEntry);
    if (shouldReturnStructuredResult(asJson)) {
      const payload = buildSessionMutationJson("set-ttl", s, after, true, {
        duration,
        ttlMs,
        expiresAt: expiresAt.getTime(),
      });
      return returnStructuredResult(payload, asJson);
    }
    console.log(`⏳ Session "${s.name ?? s.sessionKey}" is now ephemeral.`);
    console.log(`   Expires: ${formatDate(expiresAt.getTime())}`);
  }

  @Command({ name: "extend", description: "Extend an ephemeral session's TTL" })
  @CommandAccess({
    kind: "mutate",
    resource: "sessions",
    action: "extend",
    risk: "medium",
  })
  extend(
    @Arg("nameOrKey", { description: "Session name or key" }) nameOrKey: string,
    @Arg("duration", {
      description: "Duration to add (default: 5h)",
      required: false,
    })
    duration?: string,
    @Option({ flags: "--json", description: "Print raw JSON result" })
    asJson?: boolean,
  ) {
    const s = resolveSession(nameOrKey);
    if (!s) {
      fail(`Session not found: ${nameOrKey}`);
      return;
    }

    // Scope: only own session can be modified
    const scopeCtx = getScopeContext();
    if (isScopeEnforced(scopeCtx) && !canModifySession(scopeCtx, s.name ?? s.sessionKey)) {
      fail(`Session not found: ${nameOrKey}`);
      return;
    }

    if (!s.ephemeral) {
      fail(`Session "${s.name ?? s.sessionKey}" is not ephemeral.`);
      return;
    }

    const ttlMs = parseDurationMs(duration ?? "5h");
    if (!ttlMs) {
      fail(`Invalid duration: ${duration}. Use format like 5h, 30m, 1d`);
      return;
    }

    const effectiveDuration = duration ?? "5h";
    extendSession(nameOrKey, ttlMs);
    const newExpiry = Math.max(s.expiresAt ?? Date.now(), Date.now()) + ttlMs;
    const after =
      resolveSession(s.sessionKey) ??
      ({
        ...s,
        ephemeral: true,
        expiresAt: newExpiry,
      } as SessionEntry);
    if (shouldReturnStructuredResult(asJson)) {
      const payload = buildSessionMutationJson("extend", s, after, true, {
        duration: effectiveDuration,
        ttlMs,
        expiresAt: newExpiry,
      });
      return returnStructuredResult(payload, asJson);
    }
    console.log(`⏳ Extended "${s.name ?? s.sessionKey}" by ${duration ?? "5h"}.`);
    console.log(`   New expiry: ${formatDate(newExpiry)}`);
  }

  @Command({ name: "keep", description: "Make an ephemeral session permanent" })
  @CommandAccess({
    kind: "mutate",
    resource: "sessions",
    action: "keep",
    risk: "medium",
  })
  keep(
    @Arg("nameOrKey", { description: "Session name or key" }) nameOrKey: string,
    @Option({ flags: "--json", description: "Print raw JSON result" })
    asJson?: boolean,
  ) {
    const s = resolveSession(nameOrKey);
    if (!s) {
      fail(`Session not found: ${nameOrKey}`);
      return;
    }

    // Scope: only own session can be modified
    const scopeCtx = getScopeContext();
    if (isScopeEnforced(scopeCtx) && !canModifySession(scopeCtx, s.name ?? s.sessionKey)) {
      fail(`Session not found: ${nameOrKey}`);
      return;
    }

    if (!s.ephemeral) {
      if (shouldReturnStructuredResult(asJson)) {
        const payload = buildSessionMutationJson("keep", s, s, false, {
          reason: "already_permanent",
        });
        return returnStructuredResult(payload, asJson);
      }
      console.log(`Session "${s.name ?? s.sessionKey}" is already permanent.`);
      return;
    }

    makeSessionPermanent(nameOrKey);
    const after =
      resolveSession(s.sessionKey) ??
      ({
        ...s,
        ephemeral: false,
        expiresAt: undefined,
      } as SessionEntry);
    if (shouldReturnStructuredResult(asJson)) {
      const payload = buildSessionMutationJson("keep", s, after, true);
      return returnStructuredResult(payload, asJson);
    }
    console.log(`✅ Session "${s.name ?? s.sessionKey}" is now permanent.`);
  }

  // ===========================================================================
  // Messaging Commands
  // ===========================================================================

  @Command({
    name: "send",
    description: "Send a prompt to a session (fire-and-forget). Use -w to wait for response, -i for interactive.",
  })
  @CommandAccess({
    kind: "mutate",
    resource: "sessions",
    action: "send",
    risk: "high",
  })
  async send(
    @Arg("nameOrKey", { description: "Session name" }) nameOrKey: string,
    @Arg("prompt", {
      description: "Prompt to send (omit for interactive mode)",
      required: false,
    })
    prompt?: string,
    @Option({ flags: "-i, --interactive", description: "Interactive mode" })
    interactive?: boolean,
    @Option({
      flags: "-w, --wait",
      description: "Wait for this turn's reply (CLI transcript or delivered chat)",
    })
    wait?: boolean,
    @Option({
      flags: "-a, --agent <id>",
      description: "Agent to use when creating a new session",
    })
    agentId?: string,
    @Option({
      flags: "--channel <channel>",
      description: "Override delivery channel",
    })
    channel?: string,
    @Option({ flags: "--to <chatId>", description: "Override delivery target" })
    to?: string,
    @Option({
      flags: "--thread <thread>",
      description: "Attach or auto-create a Ravi thread",
    })
    threadRef?: string,
    @Option({
      flags: "--thread-title <title>",
      description: "Title required when --thread auto-creates",
    })
    threadTitle?: string,
    @Option({
      flags: "--thread-summary <summary>",
      description: "Initial summary when --thread auto-creates",
    })
    threadSummary?: string,
    @Option({
      flags: "--thread-scope <type:id>",
      description: "Scope for thread lookup/create",
    })
    threadScope?: string,
    @Option({
      flags: "--thread-owner <type:id>",
      description: "Owner for thread auto-create",
    })
    threadOwner?: string,
    @Option({
      flags: "--barrier <barrier>",
      description: "Delivery barrier: followup|steer|p0|p1|p2|p3",
    })
    barrier?: string,
    @Option({
      flags: "--steer",
      description: "Steer the active turn after safe tool barriers",
    })
    steer?: boolean,
    @Option({
      flags: "--immediate",
      description: "Deliver immediately instead of queueing as a follow-up",
    })
    immediate?: boolean,
    @Option({ flags: "--json", description: "Print raw JSON result" })
    asJson?: boolean,
    @Option({
      flags: "--raw",
      description: "Send the prompt without [System] Inform wrapping",
    })
    raw?: boolean,
    @Option({
      flags: "--effort <level>",
      description: `Runtime effort: ${formatRuntimeEffortLevels()}`,
    })
    effort?: string,
  ) {
    const structuredResult = shouldReturnStructuredResult(asJson);
    let createdSession = false;
    let session = this.resolveTarget(nameOrKey, agentId, {
      silent: structuredResult,
      onCreated: () => {
        createdSession = true;
      },
    });
    if (!session) return;

    const sessionName = session.name ?? nameOrKey;

    // Self-send check
    const caller = getContext();
    if (
      caller &&
      ((caller.sessionKey && caller.sessionKey === session.sessionKey) ||
        (caller.sessionKey && caller.sessionKey === sessionName) ||
        (caller.sessionName && caller.sessionName === session.name))
    ) {
      fail(`Cannot send to same session (${sessionName}) - would cause deadlock`);
      return;
    }

    const delivery = resolveDeliveryBarrierOptionWithDefault(barrier, "after_response", {
      steer: Boolean(steer),
      immediate: Boolean(immediate),
      op: "sessions send",
      asJson,
    });
    const deliveryBarrier = delivery.barrier;

    if (structuredResult && (interactive || !prompt)) {
      fail(
        asJson
          ? "sessions send --json requires a prompt and cannot be combined with --interactive."
          : "sessions.send through the SDK requires a prompt and cannot use interactive mode.",
      );
      return;
    }

    if ((threadRef || threadTitle || threadSummary || threadScope || threadOwner) && !threadRef) {
      fail("--thread-title, --thread-summary, --thread-scope and --thread-owner require --thread.");
      return;
    }

    if (threadRef && (interactive || !prompt)) {
      fail("sessions send --thread requires a prompt and cannot be combined with --interactive.");
      return;
    }
    if (threadRef) {
      assertThreadHandoffAuthorized(Boolean(threadTitle || threadSummary || threadScope || threadOwner), asJson);
    }

    if (interactive || !prompt) {
      return this.interactiveMode(sessionName, session, channel, to);
    }

    const callerSessionKey = getContext()?.sessionKey;
    const origin = callerSessionKey ?? "unknown";
    const { source, context } = this.resolveSource(session, channel, to);
    const cliDestination =
      !callerSessionKey &&
      isCliWaitDestination({
        channelOverride: channel,
        toOverride: to,
        source,
        hasOutputAttachment: listSessionSubscriptions(session.sessionKey).some(
          (subscription) => subscription.outputAttachedAt !== undefined,
        ),
      });
    const explicitEffort = effort === undefined ? undefined : parseRuntimeEffort(effort);
    const bootstrapEffort = resolveCliSessionBootstrapEffort({
      createdSession,
      cliDestination,
      explicitEffort,
    });
    if (bootstrapEffort) {
      updateSessionEffortOverride(session.sessionKey, bootstrapEffort);
      session =
        resolveSession(session.sessionKey) ??
        ({
          ...session,
          effortOverride: bootstrapEffort,
        } as SessionEntry);
    }
    const deliveryJson = buildDeliveryJson(session, deliveryBarrier, delivery.source, source, context);
    let fullPrompt = buildSessionSendPrompt({
      prompt,
      raw,
      callerSessionKey,
    });
    let preparedThread: PreparedThreadHandoff | undefined;
    let promptPayload: Record<string, unknown> | undefined;

    if (threadRef) {
      preparedThread = prepareThreadHandoff({
        threadRef,
        prompt,
        targetSession: session,
        sourceSessionKey: getContext()?.sessionKey,
        sourceSessionName: getContext()?.sessionName,
        source,
        actor: this.buildThreadActorForSend(),
        create: {
          title: threadTitle,
          summary: threadSummary,
          scope: this.parseThreadPointerOption(threadScope, "--thread-scope"),
          owner: this.parseThreadPointerOption(threadOwner, "--thread-owner"),
          metadata: {
            targetSessionKey: session.sessionKey,
            targetSessionName: sessionName,
          },
        },
        metadata: {
          origin,
          targetSessionKey: session.sessionKey,
          targetSessionName: sessionName,
          deliveryBarrier,
        },
      });
      fullPrompt = buildThreadHandoffPrompt(preparedThread, origin, prompt);
      promptPayload = { _thread: preparedThread.promptMetadata };
    }

    if (wait) {
      const runtimeMismatch = getSessionsSendRuntimeMismatchWarning(inspectCliRuntimeTarget());
      if (runtimeMismatch && !structuredResult) {
        console.warn(runtimeMismatch);
      }
      if (structuredResult) {
        let responseText = "";
        let chars = 0;
        try {
          chars = await this.streamToSession(
            sessionName,
            fullPrompt,
            session,
            channel,
            to,
            deliveryBarrier,
            delivery.source,
            {
              silent: true,
              promptPayload,
              cliDestination,
              asJson,
              onResponse: (chunk) => {
                responseText += chunk;
              },
            },
          );
          if (preparedThread) {
            preparedThread = {
              ...preparedThread,
              handoff: markThreadHandoffDelivered(preparedThread.handoff.id),
            };
          }
        } catch (error) {
          if (preparedThread) markThreadHandoffFailed(preparedThread.handoff.id, errorToMessage(error));
          throw error;
        }
        const payload = {
          action: "send",
          mode: "wait",
          published: true,
          createdSession,
          session: buildSessionJson(session),
          promptLength: prompt.length,
          delivery: deliveryJson,
          thread: preparedThread ? buildSendThreadJson(preparedThread) : null,
          response: {
            length: chars,
            text: responseText,
            source: cliDestination ? "transcript" : "delivered",
          },
          ...(runtimeMismatch ? { runtimeMismatch } : {}),
        };
        return returnStructuredResult(payload, asJson);
      }

      console.log(`\n📤 Sending to ${sessionName}\n`);
      console.log(`Prompt: ${prompt}\n`);
      console.log("─".repeat(50));
      let chars = 0;
      try {
        chars = await this.streamToSession(
          sessionName,
          fullPrompt,
          session,
          channel,
          to,
          deliveryBarrier,
          delivery.source,
          {
            promptPayload,
            cliDestination,
            asJson,
          },
        );
        if (preparedThread) {
          preparedThread = {
            ...preparedThread,
            handoff: markThreadHandoffDelivered(preparedThread.handoff.id),
          };
        }
      } catch (error) {
        if (preparedThread) markThreadHandoffFailed(preparedThread.handoff.id, errorToMessage(error));
        throw error;
      }
      console.log("\n" + "─".repeat(50));
      console.log(`\n✅ Done (${chars} chars)`);
    } else {
      try {
        await this.emitToSession(
          "send",
          sessionName,
          fullPrompt,
          session,
          channel,
          to,
          deliveryBarrier,
          delivery.source,
          promptPayload,
          cliDestination,
          asJson,
        );
        if (preparedThread) {
          preparedThread = {
            ...preparedThread,
            handoff: markThreadHandoffDelivered(preparedThread.handoff.id),
          };
        }
      } catch (error) {
        if (preparedThread) markThreadHandoffFailed(preparedThread.handoff.id, errorToMessage(error));
        throw error;
      }
      if (structuredResult) {
        const payload = {
          action: "send",
          mode: "fire-and-forget",
          published: true,
          createdSession,
          session: buildSessionJson(session),
          promptLength: prompt.length,
          delivery: deliveryJson,
          thread: preparedThread ? buildSendThreadJson(preparedThread) : null,
        };
        return returnStructuredResult(payload, asJson);
      }
      console.log(`📤 Sent to ${sessionName}`);
    }
  }

  @Command({
    name: "ask",
    description: "Ask a question to another session (fire-and-forget)",
  })
  @CommandAccess({
    kind: "mutate",
    resource: "sessions",
    action: "ask",
    risk: "high",
  })
  async ask(
    @Arg("target", { description: "Target session name" }) target: string,
    @Arg("message", { description: "Question to ask" }) message: string,
    @Arg("sender", {
      required: false,
      description: "Who originally asked (for attribution)",
    })
    sender?: string,
    @Option({
      flags: "--channel <channel>",
      description: "Override delivery channel",
    })
    channel?: string,
    @Option({ flags: "--to <chatId>", description: "Override delivery target" })
    to?: string,
    @Option({
      flags: "--barrier <barrier>",
      description: "Delivery barrier: followup|steer|p0|p1|p2|p3",
    })
    barrier?: string,
    @Option({
      flags: "--steer",
      description: "Steer the active turn after safe tool barriers",
    })
    steer?: boolean,
    @Option({
      flags: "--immediate",
      description: "Deliver immediately instead of queueing as a follow-up",
    })
    immediate?: boolean,
    @Option({ flags: "--json", description: "Print raw JSON result" })
    asJson?: boolean,
  ) {
    const session = this.resolveTarget(target);
    if (!session) return;

    const origin = getContext()?.sessionKey ?? "unknown";
    const senderTag = sender ? `, sender: ${sender}` : "";
    const prompt = `[System] Ask: [from: ${origin}${senderTag}] ${message}\n(If you already know the answer, send it back immediately with: ravi sessions answer ${origin} "answer" "${sender ?? ""}" — no need to ask in the chat. Otherwise, your text output IS the message sent to the chat — just write the question directly, don't describe what you're doing. When you get answers, send each one back with: ravi sessions answer ${origin} "answer" "${sender ?? ""}". You can call answer multiple times as new info comes in. IMPORTANT: Don't consider the ask "done" after the first reply — if the person keeps adding details, context, or follow-ups, send another answer with the new info each time. Only forward messages related to this question — ignore unrelated conversation.)`;
    const delivery = resolveDeliveryBarrierOptionWithDefault(barrier, "after_response", {
      steer: Boolean(steer),
      immediate: Boolean(immediate),
      op: "sessions ask",
      asJson,
    });
    const deliveryBarrier = delivery.barrier;
    const { source, context } = this.resolveSource(session, channel, to);

    // The Ask is what lets the asked session answer back, and only that: record it before
    // the prompt exists, so an answer can never arrive before its authorization. A trigger's
    // own session takes no prompts, so it cannot be answered and gets no grant.
    this.assertSessionTakesPrompts(session);
    const grant =
      origin !== "unknown" && origin !== session.sessionKey && !isTriggerOwnSessionKey(origin)
        ? recordAskGrant({ originSessionKey: origin, targetSessionKey: session.sessionKey, sender: sender ?? null })
        : null;

    try {
      await this.emitToSession(
        "ask",
        session.name ?? target,
        prompt,
        session,
        channel,
        to,
        deliveryBarrier,
        delivery.source,
        undefined,
        false,
        asJson,
      );
    } catch (error) {
      // An Ask that was never delivered authorizes no answer.
      if (grant) revokeAskGrant(grant.id);
      throw error;
    }
    if (shouldReturnStructuredResult(asJson)) {
      const payload = {
        action: "ask",
        published: true,
        session: buildSessionJson(session),
        messageLength: message.length,
        sender: sender ?? null,
        delivery: buildDeliveryJson(session, deliveryBarrier, delivery.source, source, context),
      };
      return returnStructuredResult(payload, asJson);
    }
    console.log(`✓ [ask] sent to ${session.name ?? target}`);
  }

  @Command({
    name: "answer",
    description: "Answer a question from another session (fire-and-forget)",
  })
  @CommandAccess({
    kind: "mutate",
    resource: "sessions",
    action: "answer",
    risk: "high",
  })
  async answer(
    @Arg("target", { description: "Target session name (the one that asked)" })
    target: string,
    @Arg("message", { description: "Answer to send back" }) message: string,
    @Arg("sender", {
      required: false,
      description: "Who is answering (for attribution)",
    })
    sender?: string,
    @Option({
      flags: "--channel <channel>",
      description: "Override delivery channel",
    })
    channel?: string,
    @Option({ flags: "--to <chatId>", description: "Override delivery target" })
    to?: string,
    @Option({
      flags: "--barrier <barrier>",
      description: "Delivery barrier: followup|steer|p0|p1|p2|p3",
    })
    barrier?: string,
    @Option({
      flags: "--steer",
      description: "Steer the active turn after safe tool barriers",
    })
    steer?: boolean,
    @Option({
      flags: "--immediate",
      description: "Deliver immediately instead of queueing as a follow-up",
    })
    immediate?: boolean,
    @Option({ flags: "--json", description: "Print raw JSON result" })
    asJson?: boolean,
  ) {
    const resolved = this.resolveAnswerTarget(target, { channel, to, barrier, steer, immediate });
    if (!resolved) return;
    const { session, throughAsk } = resolved;

    const origin = getContext()?.sessionKey ?? "unknown";
    const senderTag = sender ? `, sender: ${sender}` : "";
    const prompt = `[System] Answer: [from: ${origin}${senderTag}] ${message}`;
    const delivery = resolveDeliveryBarrierOptionWithDefault(barrier, "after_response", {
      steer: Boolean(steer),
      immediate: Boolean(immediate),
      op: "sessions answer",
      asJson,
    });
    const deliveryBarrier = delivery.barrier;
    const { source, context } = this.resolveSource(session, channel, to);

    await this.emitToSession(
      "answer",
      session.name ?? target,
      prompt,
      session,
      channel,
      to,
      deliveryBarrier,
      delivery.source,
      undefined,
      false,
      asJson,
      // The answerer's chat is not where the asker's turn asks for approval or input: through an
      // Ask the answer carries no approval source, so the asker's own source (or none) applies.
      { withoutApprovalSource: throughAsk },
    );
    if (shouldReturnStructuredResult(asJson)) {
      // An answer sent through an Ask grants no view of the asker: the receipt names only the
      // key the Ask already gave, never its record, workspace or chat.
      const payload = {
        action: "answer",
        published: true,
        session: throughAsk ? { sessionKey: session.sessionKey } : buildSessionJson(session),
        messageLength: message.length,
        sender: sender ?? null,
        delivery: throughAsk
          ? { barrier: deliveryBarrier, barrierSource: delivery.source }
          : buildDeliveryJson(session, deliveryBarrier, delivery.source, source, context),
      };
      return returnStructuredResult(payload, asJson);
    }
    console.log(`✓ [answer] sent to ${session.name ?? target}`);
  }

  @Command({
    name: "execute",
    description: "Send an execute command to another session (fire-and-forget)",
  })
  @CommandAccess({
    kind: "mutate",
    resource: "sessions",
    action: "execute",
    risk: "high",
  })
  async execute(
    @Arg("target", { description: "Target session name" }) target: string,
    @Arg("message", { description: "Task to execute" }) message: string,
    @Option({
      flags: "--channel <channel>",
      description: "Override delivery channel",
    })
    channel?: string,
    @Option({ flags: "--to <chatId>", description: "Override delivery target" })
    to?: string,
    @Option({
      flags: "--barrier <barrier>",
      description: "Delivery barrier: followup|steer|p0|p1|p2|p3",
    })
    barrier?: string,
    @Option({
      flags: "--steer",
      description: "Steer the active turn after safe tool barriers",
    })
    steer?: boolean,
    @Option({
      flags: "--immediate",
      description: "Deliver immediately instead of queueing as a follow-up",
    })
    immediate?: boolean,
    @Option({ flags: "--json", description: "Print raw JSON result" })
    asJson?: boolean,
  ) {
    const session = this.resolveTarget(target);
    if (!session) return;

    const prompt = `[System] Execute: ${message}`;
    const delivery = resolveDeliveryBarrierOptionWithDefault(barrier, "after_task", {
      steer: Boolean(steer),
      immediate: Boolean(immediate),
      op: "sessions execute",
      asJson,
    });
    const deliveryBarrier = delivery.barrier;
    const { source, context } = this.resolveSource(session, channel, to);

    await this.emitToSession(
      "execute",
      session.name ?? target,
      prompt,
      session,
      channel,
      to,
      deliveryBarrier,
      delivery.source,
      undefined,
      false,
      asJson,
    );
    if (shouldReturnStructuredResult(asJson)) {
      const payload = {
        action: "execute",
        published: true,
        session: buildSessionJson(session),
        messageLength: message.length,
        delivery: buildDeliveryJson(session, deliveryBarrier, delivery.source, source, context),
      };
      return returnStructuredResult(payload, asJson);
    }
    console.log(`✓ [execute] sent to ${session.name ?? target}`);
  }

  @Command({
    name: "observe",
    description: "Watch another session and get a short notice in this one when something is wrong (or on every turn)",
  })
  @CommandAccess({
    kind: "mutate",
    resource: "sessions",
    action: "observe",
    risk: "medium",
  })
  observe(
    @Arg("source", { description: "Session to observe" }) sourceRef: string,
    @Option({
      flags: "--to <session>",
      description: "Session that receives the notices (default: the current session)",
    })
    toRef?: string,
    @Option({
      flags: "--when <conditions>",
      description: `Comma-separated conditions (default: ${DEFAULT_ALERT_CONDITIONS.join(",")}); one of ${OBSERVATION_CONDITIONS.join(", ")}`,
    })
    whenRaw?: string,
    @Option({
      flags: "--follow",
      description: "Get a compact summary of every finished turn instead of only when a condition holds",
    })
    follow?: boolean,
    @Option({ flags: "--json", description: "Print raw JSON result" })
    asJson?: boolean,
  ) {
    if (follow && whenRaw) {
      throw new CliExpectedError(
        "Use either --follow (every turn) or --when (only on conditions), not both.",
        "USAGE_ERROR",
        2,
      );
    }
    const { source, target } = this.resolveObservePair(sourceRef, toRef);
    if (!source || !target) return;
    let when: string[] | null = null;
    if (!follow) {
      try {
        when = parseObservationConditions(whenRaw ? whenRaw.split(",") : [...DEFAULT_ALERT_CONDITIONS]);
      } catch (error) {
        throw new CliExpectedError(error instanceof Error ? error.message : String(error), "USAGE_ERROR", 2);
      }
    }
    const ruleId = observeRuleId(target, source);
    const rule = dbUpsertObserverRule({
      id: ruleId,
      enabled: true,
      scope: "session",
      // Keys, not names: a rename keeps the observation, and a reused name never receives it.
      sourceSession: source.sessionKey,
      observerAgentId: target.agentId,
      observerRole: ruleId.replace(/[^a-z0-9_-]/g, "-").slice(0, 64),
      observerMode: "observe",
      observerProfileId: "compact",
      deliveryPolicy: "end_of_turn",
      eventTypes: [
        "message.user",
        "message.assistant",
        "tool.start",
        "tool.end",
        "tool.inactive",
        "turn.complete",
        "turn.failed",
        "turn.interrupt",
      ],
      permissionGrants: [],
      metadata: { deliverTo: target.sessionKey, ...(when ? { when } : {}), createdBy: "sessions observe" },
    });
    // Attach now: a running source session would otherwise only pick the rule up on its next launch.
    ensureObserverBindingsForSession({ sessionName: sessionLabel(source), session: source });
    const payload = {
      success: true as const,
      observing: {
        ruleId: rule.id,
        source: sessionLabel(source),
        to: sessionLabel(target),
        mode: (when ? "alerts" : "follow") as "alerts" | "follow",
        when: when ?? [],
      },
    };
    if (asJson) {
      printJson(payload);
      return payload;
    }
    console.log(
      when
        ? `✓ ${sessionLabel(target)} now gets a notice when ${sessionLabel(source)} hits: ${when.join(", ")}`
        : `✓ ${sessionLabel(target)} now gets a summary of every turn of ${sessionLabel(source)}`,
    );
    console.log(
      `  Stop with: ravi sessions unobserve ${sessionLabel(source)}${toRef ? ` --to ${sessionLabel(target)}` : ""}`,
    );
    return payload;
  }

  @Command({
    name: "unobserve",
    description: "Stop watching a session started with 'ravi sessions observe'",
  })
  @CommandAccess({
    kind: "mutate",
    resource: "sessions",
    action: "observe",
    risk: "low",
  })
  unobserve(
    @Arg("source", { description: "Observed session" }) sourceRef: string,
    @Option({
      flags: "--to <session>",
      description: "Session that was receiving the notices (default: the current session)",
    })
    toRef?: string,
    @Option({ flags: "--json", description: "Print raw JSON result" })
    asJson?: boolean,
  ) {
    const { source, target } = this.resolveObservePair(sourceRef, toRef);
    if (!source || !target) return;
    const ruleId = observeRuleId(target, source);
    // Deleting the rule disables its binding in the same transaction.
    const removed = dbDeleteObserverRule(ruleId);
    const payload = {
      success: true as const,
      removed,
      ruleId,
      source: sessionLabel(source),
      to: sessionLabel(target),
    };
    if (asJson) {
      printJson(payload);
      return payload;
    }
    console.log(
      removed
        ? `✓ ${sessionLabel(target)} no longer observes ${sessionLabel(source)}`
        : `${sessionLabel(target)} was not observing ${sessionLabel(source)}`,
    );
    return payload;
  }

  @Command({
    name: "observing",
    description: "List the observations started with 'ravi sessions observe' that you can see",
  })
  @CommandAccess({
    kind: "read",
    resource: "sessions",
    action: "observing",
    risk: "low",
  })
  observing(@Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean) {
    const scopeCtx = getScopeContext();
    const enforced = isScopeEnforced(scopeCtx);
    const items = dbListObserverRules()
      .filter((rule) => rule.id.startsWith(OBSERVE_RULE_PREFIX) && rule.enabled)
      .map((rule) => {
        const when = Array.isArray(rule.metadata?.when) ? (rule.metadata?.when as string[]) : [];
        const sourceKey = rule.sourceSession ?? "";
        const toKey = typeof rule.metadata?.deliverTo === "string" ? rule.metadata.deliverTo : "";
        const label = (key: string) => {
          const session = getSession(key);
          return session ? sessionLabel(session) : key;
        };
        return {
          ruleId: rule.id,
          source: label(sourceKey),
          to: label(toKey),
          mode: (when.length > 0 ? "alerts" : "follow") as "alerts" | "follow",
          when,
        };
      })
      .filter((item) => !enforced || (canAccessSession(scopeCtx, item.source) && canAccessSession(scopeCtx, item.to)));
    const payload = { success: true as const, observing: items, total: items.length };
    if (asJson) {
      printJson(payload);
      return payload;
    }
    if (items.length === 0) {
      console.log("No observations. Start one with: ravi sessions observe <session>");
      return payload;
    }
    for (const item of items) {
      console.log(`${item.to} ← ${item.source} (${item.mode}${item.when.length ? `: ${item.when.join(", ")}` : ""})`);
    }
    return payload;
  }

  /** Both ends of an observation, each scope-checked like any other session target. */
  private resolveObservePair(
    sourceRef: string,
    toRef?: string,
  ): { source: SessionEntry | null; target: SessionEntry | null } {
    const targetRef = toRef?.trim() || resolveCurrentSessionRef();
    if (!targetRef) {
      fail("No current session to receive the notices. Pass --to <session>.");
      return { source: null, target: null };
    }
    const source = this.resolveTarget(sourceRef);
    if (!source) return { source: null, target: null };
    const target = this.resolveTarget(targetRef);
    if (!target) return { source, target: null };
    if (source.sessionKey === target.sessionKey) {
      fail("A session cannot observe itself.");
      return { source: null, target: null };
    }
    const sourceRefusal = liveReceiverSourceRefusal(source.sessionKey);
    if (sourceRefusal) {
      // Its turns hold what was read for the trigger's owner; they may not reach a conversation.
      fail(`${sessionLabel(source)} cannot be observed from a session: ${sourceRefusal}.`);
      return { source: null, target: null };
    }
    if (isTriggerOwnSessionKey(target.sessionKey)) {
      // A trigger's own session only takes that trigger's fires: every notice would be dropped.
      fail(`${sessionLabel(target)} is a trigger's own session and cannot receive observation notices.`);
      return { source: null, target: null };
    }
    // The notices run as a turn of the target's agent: that agent must be the caller's own or one it may mutate.
    const scopeCtx = getScopeContext();
    if (
      isScopeEnforced(scopeCtx) &&
      target.agentId !== scopeCtx.agentId &&
      !canAccessResource(scopeCtx, target.agentId, "mutate")
    ) {
      fail(`Permission denied: notices for ${sessionLabel(target)} would run as agent ${target.agentId}.`);
      return { source: null, target: null };
    }
    return { source, target };
  }

  @Command({
    name: "inform",
    description: "Send an informational message to another session (fire-and-forget)",
  })
  @CommandAccess({
    kind: "mutate",
    resource: "sessions",
    action: "inform",
    risk: "high",
  })
  async inform(
    @Arg("target", { description: "Target session name" }) target: string,
    @Arg("message", { description: "Information to send" }) message: string,
    @Option({
      flags: "--channel <channel>",
      description: "Override delivery channel",
    })
    channel?: string,
    @Option({ flags: "--to <chatId>", description: "Override delivery target" })
    to?: string,
    @Option({
      flags: "--barrier <barrier>",
      description: "Delivery barrier: followup|steer|p0|p1|p2|p3",
    })
    barrier?: string,
    @Option({
      flags: "--steer",
      description: "Steer the active turn after safe tool barriers",
    })
    steer?: boolean,
    @Option({
      flags: "--immediate",
      description: "Deliver immediately instead of queueing as a follow-up",
    })
    immediate?: boolean,
    @Option({ flags: "--json", description: "Print raw JSON result" })
    asJson?: boolean,
  ) {
    const session = this.resolveTarget(target);
    if (!session) return;

    const prompt = `[System] Inform: ${message}`;
    const delivery = resolveDeliveryBarrierOptionWithDefault(barrier, "after_response", {
      steer: Boolean(steer),
      immediate: Boolean(immediate),
      op: "sessions inform",
      asJson,
    });
    const deliveryBarrier = delivery.barrier;
    const { source, context } = this.resolveSource(session, channel, to);

    await this.emitToSession(
      "inform",
      session.name ?? target,
      prompt,
      session,
      channel,
      to,
      deliveryBarrier,
      delivery.source,
      undefined,
      false,
      asJson,
    );
    if (shouldReturnStructuredResult(asJson)) {
      const payload = {
        action: "inform",
        published: true,
        session: buildSessionJson(session),
        messageLength: message.length,
        delivery: buildDeliveryJson(session, deliveryBarrier, delivery.source, source, context),
      };
      return returnStructuredResult(payload, asJson);
    }
    console.log(`✓ [inform] sent to ${session.name ?? target}`);
  }

  @Command({
    name: "read",
    description: "Read message history of a session (normalized)",
  })
  @CommandAccess({
    kind: "read",
    resource: "sessions",
    action: "read",
    risk: "low",
  })
  read(
    @Arg("nameOrKey", {
      description: "Optional session name/key override (defaults to current session)",
      required: false,
    })
    nameOrKey?: string,
    @Option({
      flags: "-n, --count <count>",
      description: "Number of messages to show (default: 20)",
    })
    countStr?: string,
    @Option({ flags: "--json", description: "Print raw JSON result" })
    asJson?: boolean,
    @Option({
      flags: "--workspace",
      description: "Return workspace projection: merged provider+chat history with flat timeline (history-only)",
    })
    workspace?: boolean,
    @Option({
      flags: "--message-id <id>",
      description: "Return metadata for a single message (transcription, mediaType) using session history as fallback",
    })
    messageId?: string,
    @Option({
      flags: "--visibility",
      description: "Include the skill catalog from runtimeSessionParams.skillVisibility",
    })
    includeVisibility?: boolean,
  ) {
    const structuredResult = shouldReturnStructuredResult(asJson);
    const target = nameOrKey?.trim() || resolveCurrentSessionRef();
    if (!target) {
      fail(
        "No current session context found. Use ravi sessions read --json inside a session, or ravi sessions read <name> --json outside one.",
      );
      return;
    }

    const session = this.resolveTarget(target);
    if (!session) return;

    if (messageId) {
      return this.readMessageMeta(session, messageId);
    }

    if (workspace) {
      return this.readWorkspace(session, countStr);
    }

    const maxMessages = parseReadMessageCount(countStr);
    const sessionLabel = session.name ?? target;
    const loaded = loadSessionReadTranscript(session, maxMessages);
    if (structuredResult) {
      const sessionJson = buildSessionJson(session);
      const payload = {
        session: includeVisibility ? sessionJson : omitSkillVisibilityFromSessionJson(sessionJson),
        transcript: loaded.transcript,
        messages: loaded.messages,
        totalMessages: loaded.totalMessages,
        count: loaded.messages.length,
      };
      return returnStructuredResult(payload, asJson);
    }

    if (!loaded.transcript.available) {
      const reason = loaded.transcript.reason ?? "No history available";
      console.log(reason === "No runtime session" ? "⚠️  No runtime session — no history available" : `⚠️  ${reason}`);
      return;
    }

    const source = loaded.transcript.source;
    const suffix =
      source === "chat-db-chat-id"
        ? " same-chat messages"
        : source === "message-metadata"
          ? " message metadata entries"
          : source === "provider-transcript"
            ? " provider transcript messages"
            : " messages";
    if (source === "message-metadata") {
      console.log(`\n💬 ${sessionLabel} — last ${loaded.messages.length}${suffix}\n`);
    } else {
      console.log(`\n💬 ${sessionLabel} — last ${loaded.messages.length} of ${loaded.totalMessages}${suffix}\n`);
    }
    printNormalizedMessages(loaded.messages);
  }

  @Command({
    name: "recap",
    description: "Compute a bounded recap of a session (identity, goal, recent tail)",
  })
  @CommandAccess({
    kind: "read",
    resource: "sessions",
    action: "recap",
    risk: "low",
  })
  recap(
    @Arg("nameOrKey", {
      description: "Optional session name/key override (defaults to current session)",
      required: false,
    })
    nameOrKey?: string,
    @Option({
      flags: "-n, --count <count>",
      description: "Recent user/assistant messages to include (default: 8, max: 40)",
    })
    countStr?: string,
    @Option({ flags: "--json", description: "Print raw JSON result" })
    asJson?: boolean,
  ) {
    const structuredResult = shouldReturnStructuredResult(asJson);
    const target = nameOrKey?.trim() || resolveCurrentSessionRef();
    if (!target) {
      fail(
        "No current session context found. Use ravi sessions recap --json inside a session, or ravi sessions recap <name> --json outside one.",
      );
      return;
    }

    const session = this.resolveRecapTarget(target, asJson);
    if (!session) return;

    const tailLimit = parseSessionRecapTailCount(countStr);
    const loaded = loadSessionReadTranscript(session, tailLimit);
    const recap = buildSessionRecap({
      session,
      goal: loadSessionGoalSafe(session.sessionKey),
      tailLimit,
      history: {
        available: loaded.transcript.available,
        ...(loaded.transcript.source ? { source: loaded.transcript.source } : {}),
        ...(loaded.transcript.reason ? { reason: loaded.transcript.reason } : {}),
        totalMessages: loaded.totalMessages,
        messages: loaded.messages.map((message) => ({
          role: message.role,
          text: message.text,
          time: message.time,
        })),
      },
    });

    if (structuredResult) {
      return returnStructuredResult(recap, asJson);
    }

    console.log(formatSessionRecap(recap));
    return recap;
  }

  @Command({
    name: "clone",
    description:
      "Clone a session into a new chat with the chosen name: same agent, new session, then an attempt to publish the recap to it (clone.seedDelivered says whether it was confirmed); dry-run unless --execute",
  })
  @CommandAccess({
    kind: "mutate",
    resource: "sessions",
    action: "clone",
    risk: "high",
    requiresConfirmation: true,
  })
  async clone(
    @Arg("name", { description: "Name of the new chat and session (lowercase, digits, - or _)" })
    name: string,
    @Option({
      flags: "--session <nameOrKey>",
      description: "Session to clone (defaults to current session)",
    })
    sessionOverride?: string,
    @Option({
      flags: "-n, --messages <count>",
      description: `Recent messages copied as context (default: ${SESSION_CLONE_DEFAULT_MESSAGES}, max: ${SESSION_CLONE_MAX_MESSAGES})`,
    })
    messages?: string,
    @Option({
      flags: "--invite <ids>",
      description:
        "Comma-separated platform user ids to invite to the new chat (operator terminal only; the channel decides which it accepts)",
    })
    invite?: string,
    @Option({ flags: "--json", description: "Print raw JSON result" })
    asJson?: boolean,
    @Option({
      flags: "--execute",
      description: "Create the chat and the session; default is a dry-run that only shows the plan (exit 3)",
    })
    execute?: boolean,
  ) {
    const op = "sessions clone";
    const target = sessionOverride?.trim() || resolveCurrentSessionRef();
    if (!target) {
      fail("No current session context found. Use ravi sessions clone <name> inside a session, or pass --session.");
      return;
    }
    const origin = this.resolveCloneOrigin(target, op, asJson);
    if (!origin) return;
    const inviteActorIds = invite
      ? invite
          .split(",")
          .map((value) => value.trim())
          .filter(Boolean)
      : [];
    // Inviting puts the copied history in front of other people, who may not read the origin. From a
    // turn (an agent, or a person through one) only the operator's terminal may name them; the chat
    // command invites the verified person who asked, and nobody else.
    if (inviteActorIds.length > 0 && getContext()?.agentId) {
      throw new CliExpectedError(
        "--invite is only accepted from the operator's terminal: the copied history must not reach people the caller chose.",
        "CLONE_INVITE_REQUIRES_OPERATOR",
        2,
        "Run without --invite and add people to the new chat yourself, or use /ravi clone, which invites only you.",
      );
    }
    let plan: SessionClonePlan;
    try {
      plan = await runSessionCloneFromCli(origin, {
        name,
        messages: parseSessionCloneMessages(messages),
        inviteActorIds,
        execute: execute === true,
      });
    } catch (error) {
      if (error instanceof SessionCloneError) {
        throw new CliExpectedError(error.message, error.code, error.code === "CLONE_PROVISION_FAILED" ? 1 : 2);
      }
      throw error;
    }
    if (execute !== true) {
      contractDryRun(op, plan as unknown as Record<string, unknown>, { asJson });
    }
    if (asJson) printJson(plan);
    else {
      for (const line of sessionCloneSummaryLines(plan)) console.log(line);
    }
    return plan;
  }

  /** The origin of a clone: a session the caller may read (what is copied is what `sessions recap` shows them). */
  private resolveCloneOrigin(nameOrKey: string, op: string, asJson?: boolean): SessionEntry | null {
    const session = resolveSession(nameOrKey);
    const scopeCtx = getScopeContext();
    if (!session || (isScopeEnforced(scopeCtx) && !canAccessSession(scopeCtx, session.name ?? session.sessionKey))) {
      failSessionNotFound(op, nameOrKey, asJson);
      return null;
    }
    return session;
  }

  private resolveRecapTarget(nameOrKey: string, asJson?: boolean): SessionEntry | null {
    let session = resolveSession(nameOrKey);
    if (!session) {
      const match = findSessionByChatId(nameOrKey);
      if (match) session = match;
    }

    if (!session) {
      failSessionNotFound("sessions recap", nameOrKey, asJson);
    }

    const scopeCtx = getScopeContext();
    if (isScopeEnforced(scopeCtx) && !canAccessSession(scopeCtx, session.name ?? session.sessionKey)) {
      failSessionNotFound("sessions recap", nameOrKey, asJson);
    }

    return session;
  }

  private readMessageMeta(session: SessionEntry, requestedMessageId: string): unknown {
    const externalMessageId = extractExternalMessageId(requestedMessageId);
    if (!externalMessageId) {
      const payload = { ok: false, error: "Missing messageId" } as const;
      printJson(payload);
      return payload;
    }

    const stored = dbGetMessageMeta(externalMessageId);
    if (stored?.transcription || stored?.mediaType) {
      const payload = {
        ok: true,
        messageId: externalMessageId,
        meta: {
          transcription: stored.transcription ?? null,
          mediaType: stored.mediaType ?? null,
          createdAt: stored.createdAt,
          source: "message-metadata" as const,
        },
      };
      printJson(payload);
      return payload;
    }

    const sessionLabel = session.name ?? session.sessionKey;
    const transcript = findTranscriptInSessionHistory(sessionLabel, externalMessageId);
    if (transcript) {
      const payload = {
        ok: true,
        messageId: externalMessageId,
        meta: {
          transcription: transcript,
          mediaType: "audio" as const,
          createdAt: Date.now(),
          source: "session-history" as const,
        },
      };
      printJson(payload);
      return payload;
    }

    const payload = { ok: true, messageId: externalMessageId, meta: null };
    printJson(payload);
    return payload;
  }

  private readWorkspace(session: SessionEntry, countStr: string | undefined): unknown {
    const limit = parseReadMessageCount(countStr);
    const sessionLabel = session.name ?? session.sessionKey;

    const providerHistoryMessages: OverlaySessionWorkspaceMessage[] = getRecentProviderSessionHistory(
      sessionLabel,
      limit,
    ).map((message) => ({
      id: String(message.id),
      role: message.role,
      content: message.content,
      createdAt: parseOverlayTimestamp(message.created_at),
      source: "history" as const,
    }));
    const recentHistoryMessages: OverlaySessionWorkspaceMessage[] = getRecentHistory(sessionLabel, limit).map(
      (message) => ({
        id: String(message.id),
        role: message.role,
        content: message.content,
        createdAt: parseOverlayTimestamp(message.created_at),
        source: "history" as const,
      }),
    );

    const messages = mergeOverlaySessionWorkspaceMessages(recentHistoryMessages, providerHistoryMessages);
    const timeline = buildOverlaySessionWorkspaceTimeline({ messages });

    const historySource =
      providerHistoryMessages.length > 0
        ? "merged-history"
        : recentHistoryMessages.length > 0
          ? "recent-history"
          : "missing";

    const payload = {
      ok: true,
      session: buildSessionJson(session),
      transcript: {
        available: messages.length > 0,
        source: historySource,
      },
      messages,
      timeline,
      historySource,
      generatedAt: Date.now(),
    };
    printJson(payload);
    return payload;
  }

  @Command({
    name: "trace",
    description: "Read the SQLite session trace timeline",
  })
  @CommandAccess({
    kind: "read",
    resource: "sessions",
    action: "trace",
    risk: "low",
  })
  trace(
    @Arg("nameOrKey", { description: "Session name or key" }) nameOrKey: string,
    @Option({
      flags: "--since <time>",
      description: "Start time: ISO, epoch ms, or duration like 2h",
    })
    sinceStr?: string,
    @Option({
      flags: "--until <time>",
      description: "End time: ISO, epoch ms, or duration like 30m",
    })
    untilStr?: string,
    @Option({ flags: "--turn <id>", description: "Filter by turn id" })
    turnId?: string,
    @Option({ flags: "--run <id>", description: "Filter by run id" })
    runId?: string,
    @Option({
      flags: "--message <id>",
      description: "Filter by source message id",
    })
    messageId?: string,
    @Option({
      flags: "--correlation <id>",
      description: "Filter by payload correlation/request id",
    })
    correlationId?: string,
    @Option({ flags: "--json", description: "Print structured JSONL" })
    asJson?: boolean,
    @Option({
      flags: "--raw",
      description: "Include raw payloads and request blobs",
    })
    raw?: boolean,
    @Option({
      flags: "--show-system-prompt",
      description: "Include full system prompt blob when available",
    })
    showSystemPrompt?: boolean,
    @Option({
      flags: "--show-user-prompt",
      description: "Include full user prompt blob when available",
    })
    showUserPrompt?: boolean,
    @Option({
      flags: "--include-stream",
      description: "Include provider stream/delta events",
    })
    includeStream?: boolean,
    @Option({
      flags: "--only <filter>",
      description: "Only show an event group or event type, e.g. adapter/tools/delivery",
    })
    only?: string,
    @Option({
      flags: "--limit <count>",
      description: "Show only the latest N timeline rows after filters",
    })
    limitStr?: string,
    @Option({
      flags: "--explain",
      description: "Explain likely interruption, abort, timeout, or delivery issues",
    })
    explain?: boolean,
  ) {
    const target = this.resolveTraceTarget(nameOrKey);
    if (!target) return;

    const parsedLimit = parseTraceLimit(limitStr);
    const traceLimit = parsedLimit ?? (asJson ? undefined : DEFAULT_TRACE_LIMIT);

    const trace = querySessionTrace({
      session: nameOrKey,
      sessionKey: target.session?.sessionKey,
      sessionName: target.session?.name ?? null,
      since: parseSessionTraceTime(sinceStr),
      until: parseSessionTraceTime(untilStr),
      turnId,
      runId,
      messageId,
      correlationId,
      only,
      limit: traceLimit,
      includeStream,
      raw,
      showSystemPrompt,
      showUserPrompt,
    });
    const explanation = explain ? explainSessionTrace(trace) : null;

    if (asJson) {
      printSessionTraceJsonl(trace, explanation);
    } else {
      printSessionTraceHuman(trace, {
        raw,
        showSystemPrompt,
        showUserPrompt,
        explanation,
      });
    }

    return { trace, explanation };
  }

  @Command({
    name: "debug",
    description: "Tail live runtime events for a session (defaults to current session when available)",
  })
  @CommandAccess({
    kind: "read",
    resource: "sessions",
    action: "debug",
    risk: "low",
    input: ["nameOrKey"],
  })
  @CliOnly()
  async debug(
    @Arg("nameOrKey", { description: "Session name or key", required: false })
    nameOrKey?: string,
    @Option({
      flags: "-t, --timeout <seconds>",
      description: "Stop after N seconds (default: 60)",
    })
    timeoutStr?: string,
    @Option({ flags: "--json", description: "Print raw events as JSONL" })
    asJson?: boolean,
  ) {
    const fallbackTarget = getContext()?.sessionName ?? getContext()?.sessionKey;
    const target = nameOrKey?.trim() || fallbackTarget?.trim();
    if (!target) {
      fail("No session specified. Use ravi sessions debug <name> or run from inside a session.");
      return;
    }

    const session = this.resolveTarget(target);
    if (!session) return;

    const sessionName = session.name ?? target;
    const timeoutSeconds = Number.parseInt(timeoutStr ?? "60", 10);
    const timeoutMs = Number.isFinite(timeoutSeconds) && timeoutSeconds > 0 ? timeoutSeconds * 1000 : 60_000;

    if (!asJson) {
      console.log(`\n🔎 Session debug: ${sessionName}`);
      console.log(`Agent: ${session.agentId}`);
      console.log(
        `Runtime: ${session.runtimeProvider ?? "(unknown)"} :: ${session.providerSessionId ?? session.sdkSessionId ?? "(none)"}`,
      );
      console.log(`Channel: ${session.lastChannel ?? "-"} -> ${session.lastTo ?? "-"}`);
      console.log(`Window: ${Math.round(timeoutMs / 1000)}s\n`);
    }

    let resolveCompletion: (() => void) | undefined;
    const completion = new Promise<void>((resolve) => {
      resolveCompletion = resolve;
    });
    let closed = false;

    const subscriptions = [
      nats.subscribe(`ravi.session.${sessionName}.prompt`),
      nats.subscribe(`ravi.session.${sessionName}.response`),
      nats.subscribe(`ravi.session.${sessionName}.stream`),
      nats.subscribe(`ravi.session.${sessionName}.tool`),
      nats.subscribe(`ravi.session.${sessionName}.runtime`),
      nats.subscribe(`ravi.session.${sessionName}.claude`),
      nats.subscribe(`ravi.session.${sessionName}.delivery`),
      nats.subscribe("ravi.approval.request"),
      nats.subscribe("ravi.approval.response"),
    ];

    const cleanup = () => {
      if (closed) return;
      closed = true;
      for (const sub of subscriptions) sub.return(undefined);
      resolveCompletion?.();
    };

    const timer = setTimeout(() => {
      if (asJson) {
        printJsonl({
          type: "debug.window_ended",
          time: new Date().toISOString(),
          sessionKey: session.sessionKey,
          sessionName,
          timeoutMs,
        });
      } else {
        console.log(`\n⏱️  Debug window ended after ${Math.round(timeoutMs / 1000)}s`);
      }
      cleanup();
    }, timeoutMs);

    const pump = async (sub: AsyncGenerator<{ topic: string; data: Record<string, unknown> }>) => {
      try {
        for await (const event of sub) {
          if (closed) break;

          if (
            (event.topic === "ravi.approval.request" || event.topic === "ravi.approval.response") &&
            event.data.sessionName !== sessionName
          ) {
            continue;
          }

          console.log(formatDebugLine(event.topic, event.data, asJson));
        }
      } catch {
        // ignore subscription shutdown
      }
    };

    const tasks = subscriptions.map((sub) => pump(sub));

    const sigintHandler = () => {
      if (asJson) {
        printJsonl({
          type: "debug.interrupted",
          time: new Date().toISOString(),
          sessionKey: session.sessionKey,
          sessionName,
        });
      } else {
        console.log("\n🛑 Debug interrupted");
      }
      cleanup();
    };
    process.once("SIGINT", sigintHandler);

    try {
      await completion;
      await nats.close();
      await Promise.allSettled(tasks);
    } finally {
      clearTimeout(timer);
      process.removeListener("SIGINT", sigintHandler);
    }
  }

  // ===========================================================================
  // Private helpers
  // ===========================================================================

  /**
   * Resolve a target session by name, key, or chatId. Optionally create with -a.
   */
  private resolveTraceTarget(nameOrKey: string): { session: SessionEntry | null } | null {
    if (isBridgeSessionTarget(nameOrKey)) {
      fail(`Session not found: ${nameOrKey}`);
      return null;
    }
    let session = resolveSession(nameOrKey);
    if (!session) {
      const match = findSessionByChatId(nameOrKey);
      if (match) session = match;
    }

    const scopeCtx = getScopeContext();
    if (isScopeEnforced(scopeCtx)) {
      const candidate = session?.name ?? session?.sessionKey ?? nameOrKey;
      if (!canAccessSession(scopeCtx, candidate)) {
        fail(`Session not found: ${nameOrKey}`);
        return null;
      }
    }

    return { session };
  }

  /**
   * The target of `sessions answer`. Access to the session answers as before. Without it, an
   * open Ask from that session to the caller authorizes this delivery and nothing more: the
   * caller still cannot read, recap or prompt the asker, and cannot redirect the delivery.
   */
  private resolveAnswerTarget(
    nameOrKey: string,
    overrides: { channel?: string; to?: string; barrier?: string; steer?: boolean; immediate?: boolean } = {},
  ): { session: SessionEntry; throughAsk: boolean } | null {
    const { channel, to } = overrides;
    const direct = (): { session: SessionEntry; throughAsk: boolean } | null => {
      const session = this.resolveTarget(nameOrKey);
      return session ? { session, throughAsk: false } : null;
    };
    const scopeCtx = getScopeContext();
    if (!isScopeEnforced(scopeCtx)) return direct();
    if (isBridgeSessionTarget(nameOrKey)) {
      fail(`Session not found: ${nameOrKey}`);
      return null;
    }
    const known = resolveSession(nameOrKey) ?? findSessionByChatId(nameOrKey);
    if (known && canAccessSession(scopeCtx, known.name ?? known.sessionKey)) return direct();

    // Through an Ask the target is named the way the Ask names it, by key or name; the hook
    // resolves it the same way, so both layers agree on which session is answered.
    const session = resolveSession(nameOrKey);
    const grant = session ? findOpenAskGrant(session.sessionKey, getContext()?.sessionKey) : null;
    if (!session || !grant) {
      // Same answer as an unknown session: an Ask grant does not reveal which sessions exist.
      fail(`Session not found: ${nameOrKey}`);
      return null;
    }
    // The caller was asked, so the session is no secret here: these refusals are permission
    // denials with their own code, unlike the "not found" given to a caller never asked.
    if (channel || to) {
      throw new CliExpectedError(
        "An answer sent through an open Ask goes back where the Ask came from: --channel and --to are refused.",
        "PERMISSION_DENIED",
        1,
        "Run the answer without --channel and --to.",
      );
    }
    // Delivering an answer is not choosing when to cut into the asker's turn: it waits for the
    // asker's response like any answer.
    if (overrides.barrier || overrides.steer || overrides.immediate) {
      throw new CliExpectedError(
        "An answer sent through an open Ask waits for the asker's current response: --barrier, --steer and --immediate are refused.",
        "PERMISSION_DENIED",
        1,
        "Run the answer without --barrier, --steer and --immediate.",
      );
    }
    return { session, throughAsk: true };
  }

  private resolveTarget(
    nameOrKey: string,
    createWithAgent?: string,
    options: {
      silent?: boolean;
      onCreated?: (session: SessionEntry | null) => void;
    } = {},
  ): SessionEntry | null {
    if (isBridgeSessionTarget(nameOrKey)) {
      fail(`Session not found: ${nameOrKey}`);
      return null;
    }
    let session = resolveSession(nameOrKey);

    // Try chatId lookup
    if (!session) {
      const match = findSessionByChatId(nameOrKey);
      if (match) session = match;
    }

    // Scope isolation: verify access (use generic "not found" to prevent enumeration)
    if (session) {
      const scopeCtx = getScopeContext();
      if (isScopeEnforced(scopeCtx)) {
        const sessionName = session.name ?? session.sessionKey;
        if (!canAccessSession(scopeCtx, sessionName)) {
          fail(`Session not found: ${nameOrKey}`);
          return null;
        }
      }
    }

    if (!session) {
      if (!createWithAgent) {
        fail(`Session not found: ${nameOrKey}. Use -a <agent> to create it.`);
        return null;
      }

      // Scope: verify the caller can access sessions with this name pattern
      const scopeCtx = getScopeContext();
      if (isScopeEnforced(scopeCtx) && !canAccessSession(scopeCtx, nameOrKey)) {
        fail(`Session not found: ${nameOrKey}`);
        return null;
      }

      const config = loadRouterConfig();
      const agent = config.agents[createWithAgent];
      if (!agent) {
        fail(`Agent not found: ${createWithAgent}`);
        return null;
      }

      // A trigger's own session is created by the trigger, never by name.
      if (isReservedSessionKey(nameOrKey)) {
        fail(`Session name ${nameOrKey} is reserved for the trigger that creates it. Use another name.`);
        return null;
      }

      const agentCwd = expandHome(agent.cwd);
      getOrCreateSession(nameOrKey, createWithAgent, agentCwd, {
        name: nameOrKey,
      });
      if (!options.silent) {
        console.log(`Created session: ${nameOrKey} (agent: ${createWithAgent})`);
      }
      session = resolveSession(nameOrKey);
      options.onCreated?.(session ?? null);
    }

    return session ?? null;
  }

  /**
   * Resolve source (delivery routing) from session, with optional overrides.
   */
  private resolveSource(
    session: SessionEntry,
    channelOverride?: string,
    toOverride?: string,
  ): {
    source?: {
      channel: string;
      accountId: string;
      chatId: string;
      threadId?: string;
    };
    context?: ChannelContext;
  } {
    let source:
      | {
          channel: string;
          accountId: string;
          chatId: string;
          threadId?: string;
        }
      | undefined;
    let context: ChannelContext | undefined;

    if (channelOverride && toOverride) {
      // From an agent turn the override may only name a chat this session
      // already talks to; anything else would hand the agent an outbound
      // channel to an arbitrary chat.
      if (getContext()?.agentId && !sessionTalksToChat(session, channelOverride, toOverride)) {
        throw new CliExpectedError(
          `--channel/--to must name a chat session ${session.name ?? session.sessionKey} is attached to.`,
          "PERMISSION_DENIED",
          1,
          "Attach the chat to the session first, or send through the channel's own command.",
        );
      }
      source = { channel: channelOverride, accountId: "", chatId: toOverride };
    }
    // Session-relay without --channel/--to is not inbound chat. Leftover
    // lastChannel/lastTo and session-key derivation must not become
    // prompt.source / currentSource / emit target.

    if (session.lastContext) {
      try {
        context = toPersistedChannelContext(JSON.parse(session.lastContext) as ChannelContext);
      } catch {
        /* ignore */
      }
    }

    return { source, context };
  }

  /**
   * Resolve the caller's channel source for cascading approval delegation.
   * When agent A sends a task to agent B, A's channel becomes B's approval source.
   */
  private resolveCallerApprovalSource() {
    const caller = getContext();
    // Use the exact invocation, never this session's previous delivery.
    return caller?.context ? caller.context.source : caller?.source;
  }

  private buildThreadActorForSend(): ThreadActor {
    const ctx = getContext();
    return {
      type: ctx?.sessionKey ? "session" : ctx?.agentId ? "agent" : "system",
      id: ctx?.sessionKey ?? ctx?.agentId ?? "unknown",
      agentId: ctx?.agentId,
      sessionKey: ctx?.sessionKey,
      sessionName: ctx?.sessionName,
      contextId: ctx?.contextId,
    };
  }

  private parseThreadPointerOption(value: string | undefined, label: string) {
    if (!value?.trim()) return undefined;
    try {
      return parseThreadPointer(value);
    } catch (error) {
      fail(`${label}: ${errorToMessage(error)}`);
    }
  }

  /**
   * A trigger's own session runs that trigger's fires only. Said here, instead
   * of publishing a prompt the daemon then drops.
   */
  private assertSessionTakesPrompts(session: SessionEntry): void {
    if (!isTriggerOwnSessionKey(session.sessionKey)) return;
    const name = session.name ?? session.sessionKey;
    fail(
      `Session ${name} is the own session of trigger ${triggerOfSessionKey(session.sessionKey)}: only that trigger's fires run there. Read it with: ravi sessions read ${name}`,
    );
  }

  /**
   * Fire-and-forget emit to a session.
   */
  private async emitToSession(
    action: SessionRelayAction,
    sessionName: string,
    prompt: string,
    session: SessionEntry,
    channelOverride?: string,
    toOverride?: string,
    deliveryBarrier: DeliveryBarrier = DEFAULT_DELIVERY_BARRIER,
    deliveryBarrierSource: DeliveryBarrierSource = "default",
    promptPayload?: Record<string, unknown>,
    cliDestination = false,
    asJson?: boolean,
    options: { withoutApprovalSource?: boolean } = {},
  ): Promise<void> {
    this.assertSessionTakesPrompts(session);
    const { source, context } = this.resolveSource(session, channelOverride, toOverride);

    // Resolve caller's source for approval delegation (cascading approvals)
    const _approvalSource = options.withoutApprovalSource ? undefined : this.resolveCallerApprovalSource();

    try {
      await publishSessionPrompt(sessionName, {
        prompt,
        source,
        context,
        ...(_approvalSource ? { _approvalSource } : {}),
        deliveryBarrier,
        deliveryBarrierSource,
        ...(promptPayload ?? {}),
        ...(cliDestination ? { _cliDestination: true } : {}),
        _turnOrigin: buildSessionRelayTurnOrigin(action, getContext(), {
          borrowApprovalOrigin: !options.withoutApprovalSource,
        }),
      } as Record<string, unknown>);
    } catch (error) {
      failSessionRelay(`sessions ${action}`, error, asJson);
    }
  }

  /**
   * Send a prompt to a session and stream the response.
   */
  private async streamToSession(
    sessionName: string,
    prompt: string,
    session: SessionEntry,
    channelOverride?: string,
    toOverride?: string,
    deliveryBarrier: DeliveryBarrier = DEFAULT_DELIVERY_BARRIER,
    deliveryBarrierSource: DeliveryBarrierSource = "default",
    options: {
      silent?: boolean;
      onResponse?: (chunk: string) => void;
      promptPayload?: Record<string, unknown>;
      cliDestination?: boolean;
      asJson?: boolean;
    } = {},
  ): Promise<number> {
    this.assertSessionTakesPrompts(session);
    let responseLength = 0;
    let settled = false;
    let settleCompletion: ((state: StreamTerminalState) => void) | undefined;
    const transcriptCursor = snapshotTranscriptCursor(getRecentHistory(sessionName, 1));

    const runtimeStream = nats.subscribe(`ravi.session.${sessionName}.runtime`);
    const claudeStream = nats.subscribe(`ravi.session.${sessionName}.claude`);
    const responseStream = nats.subscribe(`ravi.session.${sessionName}.response`);

    let timeoutId: ReturnType<typeof setTimeout> | undefined;

    const cleanup = () => {
      if (timeoutId) clearTimeout(timeoutId);
      runtimeStream.return(undefined);
      claudeStream.return(undefined);
      responseStream.return(undefined);
    };

    const completion = new Promise<StreamTerminalState>((resolve) => {
      const settle = (state: StreamTerminalState) => {
        if (settled) return;
        settled = true;
        resolve(state);
      };
      settleCompletion = settle;

      timeoutId = setTimeout(() => {
        if (!options.silent) {
          console.log("\n⏱️  Timeout");
        }
        settle({ kind: "timeout" });
      }, SEND_TIMEOUT_MS);

      (async () => {
        try {
          let waitState = createSessionSendWaitState();
          for await (const event of runtimeStream) {
            const data = event.data as Record<string, unknown>;
            const type = data.type;
            waitState = noteSessionSendWaitRuntimeEvent(waitState, type);
            if (!isSessionSendWaitTerminal(waitState, type)) {
              continue;
            }
            if (type === "turn.complete") {
              settle({ kind: "complete" });
              break;
            }
            if (type === "turn.failed") {
              settle({
                kind: "failed",
                error: extractRuntimeTerminalError(data) ?? "Session failed",
              });
              break;
            }
            if (type === "turn.interrupted") {
              settle({
                kind: "interrupted",
                error: extractRuntimeTerminalError(data) ?? "Session turn was interrupted",
              });
              break;
            }
          }
        } catch {
          /* ignore */
        }
      })();

      (async () => {
        try {
          for await (const event of claudeStream) {
            if ((event.data as Record<string, unknown>).type === "result") {
              settle({ kind: "complete" });
              break;
            }
          }
        } catch {
          /* ignore */
        }
      })();
    });

    const streaming = (async () => {
      try {
        for await (const event of responseStream) {
          const data = event.data as ResponseMessage;
          if (data.error) {
            settleCompletion?.({ kind: "failed", error: data.error });
            break;
          }
          if (data.response) {
            if (options.cliDestination) {
              continue;
            }
            if (!options.silent) {
              process.stdout.write(data.response);
            }
            options.onResponse?.(data.response);
            responseLength += data.response.length;
          }
        }
      } catch {
        /* ignore */
      }
    })();

    const { source, context } = this.resolveSource(session, channelOverride, toOverride);
    const _approvalSource = this.resolveCallerApprovalSource();
    try {
      await publishSessionPrompt(sessionName, {
        prompt,
        source,
        context,
        _approvalSource,
        deliveryBarrier,
        deliveryBarrierSource,
        ...(options.promptPayload ?? {}),
        ...(options.cliDestination ? { _cliDestination: true } : {}),
        _turnOrigin: buildSessionRelayTurnOrigin("send", getContext()),
      } as Record<string, unknown>);
    } catch (error) {
      failSessionRelay("sessions send", error, options.asJson);
    }

    const completionState = await completion;
    cleanup();

    await Promise.race([streaming, new Promise((r) => setTimeout(r, 100))]);

    if (completionState.kind === "failed" || completionState.kind === "interrupted") {
      // The caller is an agent or the operator, so it reads the real cause (redacted for secrets),
      // never the sentence the chat shows a person (spec quality/error-contract).
      const outcome = completionState.kind === "failed" ? "failed" : "was interrupted";
      contractFail(
        "sessions send",
        "SESSION_RUNTIME_FAILED",
        `Session ${sessionName} ${outcome} on this turn: ${operatorRuntimeFailureDetail(completionState.error)}`,
        {
          ...{
            asJson: options.asJson,
            details: {
              suggestedAction: `Read the cause; ravi sessions trace ${sessionName} shows the failed turn. Retry once the cause is fixed`,
            },
          },
          diagnostic: errorDiagnostic(completionState.error, { operation: "sessions send" }),
        },
      );
    }
    if (completionState.kind === "timeout") {
      contractFail("sessions send", "SESSION_WAIT_TIMEOUT", formatWaitTimeoutError(sessionName), {
        ...{
          asJson: options.asJson,
          details: {
            suggestedAction: "Retry when the target session is running, or omit --wait",
          },
        },
        diagnostic: errorDiagnostic(formatWaitTimeoutError(sessionName), { operation: "sessions send" }),
      });
    }

    if (options.cliDestination) {
      const transcriptText = await waitForThisTurnAssistantText({
        afterId: transcriptCursor,
        readMessages: () => getRecentHistory(sessionName, 50),
      });
      if (transcriptText !== null) {
        if (!options.silent && transcriptText) {
          process.stdout.write(transcriptText);
        }
        options.onResponse?.(transcriptText);
        return transcriptText.length;
      }
      return 0;
    }

    return responseLength;
  }

  private async interactiveMode(
    sessionName: string,
    session: SessionEntry,
    channelOverride?: string,
    toOverride?: string,
  ): Promise<void> {
    const readline = await import("node:readline");
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
    });

    console.log(`\n🤖 Interactive Chat`);
    console.log(`   Session: ${sessionName}`);
    console.log(`   Commands: /reset, /info, /exit\n`);

    const ask = () => {
      rl.question(`\x1b[36m${sessionName}>\x1b[0m `, async (input) => {
        const trimmed = input.trim();

        if (!trimmed) {
          ask();
          return;
        }

        if (trimmed === "/exit" || trimmed === "/quit") {
          console.log("\nBye!");
          rl.close();
          process.exit(0);
        }

        if (trimmed === "/reset") {
          const s = resolveSession(sessionName);
          if (s) {
            const scopeCtx = getScopeContext();
            if (isScopeEnforced(scopeCtx) && !canModifySession(scopeCtx, s.name ?? s.sessionKey)) {
              console.log("Permission denied.\n");
            } else {
              resetSession(s.sessionKey);
              const revokedContexts = revokeAgentRuntimeContextsForSession(s.sessionKey, {
                reason: "cli_interactive_session_reset",
              });
              console.log("Session reset.");
              if (revokedContexts.length > 0) {
                console.log(`Revoked runtime context(s): ${revokedContexts.length}`);
              }
              console.log();
            }
          }
          ask();
          return;
        }

        if (trimmed === "/info") {
          const s = resolveSession(sessionName);
          if (s) {
            console.log(`Session: ${s.name ?? s.sessionKey}`);
            console.log(`Runtime Session: ${s.providerSessionId ?? s.sdkSessionId ?? "(none)"}`);
            console.log(`Tokens: ${(s.inputTokens || 0) + (s.outputTokens || 0)}\n`);
          } else {
            console.log("No active session.\n");
          }
          ask();
          return;
        }

        console.log();
        try {
          await this.streamToSession(sessionName, trimmed, session, channelOverride, toOverride);
          console.log("\n");
        } catch (err) {
          console.log(`\nError: ${err instanceof Error ? err.message : String(err)}\n`);
        }
        ask();
      });
    };

    ask();
  }

  // ==========================================================================
  // sessions/attach — subscriptions + output attachment
  // See .ravi/specs/sessions/attach/SPEC.md
  // ==========================================================================

  @Command({
    name: "attach",
    description: "Attach a chat as the session output target and input source",
  })
  @CommandAccess({
    kind: "mutate",
    resource: "sessions",
    action: "attach",
    risk: "medium",
  })
  attach(
    @Arg("nameOrKey", { description: "Session name or key" }) nameOrKey: string,
    @Option({
      flags: "--chat <id>",
      description: "Canonical chat id (or platform/normalized id)",
    })
    chatRef?: string,
    @Option({
      flags: "--reason <text>",
      description: "Why the chat is being attached (audit)",
    })
    reason?: string,
    @Option({ flags: "--json", description: "Print raw JSON result" })
    asJson?: boolean,
  ) {
    const session = resolveSession(nameOrKey);
    const scopeCtx = getScopeContext();
    if (!session || (isScopeEnforced(scopeCtx) && !canModifySession(scopeCtx, session.name ?? session.sessionKey))) {
      fail(`Session not found: ${nameOrKey}`);
      return;
    }
    if (!chatRef?.trim()) {
      fail("--chat is required");
      return;
    }
    const chat = resolveAttachChat(chatRef) ?? seedRoutedSlackChat(chatRef, session.sessionKey);
    if (!chat || (isScopeEnforced(scopeCtx) && !callerCanTakeChat(scopeCtx, chat, session.sessionKey))) {
      fail(`Chat not found: ${chatRef}`);
      return;
    }
    const callerAgentId = getContext()?.agentId;
    let conflict: Record<string, unknown> | undefined;
    try {
      const result = attachChatToSession({
        sessionKey: session.sessionKey,
        chatId: chat.id,
        role: "input",
        attachedByType: callerAgentId ? "agent" : "user",
        attachedById: callerAgentId ?? null,
        attachedReason: reason?.trim() || "cli-attach",
        setOutputTarget: true,
      });
      const sessionRef = session.name ?? session.sessionKey;
      const detachCommand = buildSessionDetachCommand(sessionRef, chat.id);
      const state = describeSessionChatAssociation(session.sessionKey, chat.id, session.name);
      if (shouldReturnStructuredResult(asJson)) {
        return returnStructuredResult(
          {
            ...state,
            created: result.created,
            outputAttached: result.outputAttached,
            subscription: result.subscription,
            chat: {
              id: chat.id,
              title: chat.title,
              channel: chat.channel,
              instanceId: chat.instanceId,
            },
            hints: {
              detach: detachCommand,
            },
          },
          asJson,
        );
      }
      const verb = result.created ? "Attached" : "Already attached";
      console.log(`${verb} chat ${chat.id} (${chat.title ?? "no title"}) to session ${sessionRef}`);
      formatSessionChatAssociationHuman(state);
      console.log(`Detach hint: ${detachCommand}`);
    } catch (err) {
      if (err instanceof SessionAttachConflictError) {
        // Only an explicit --json takes the conflict as data. A gateway call without it keeps failing, so a caller
        // that did not ask for the structured form never reads a conflict as a successful attach.
        if (asJson) {
          conflict = {
            error: err.code,
            message: err.message,
            currentOwner: err.currentSessionKey,
            chatId: err.chatId,
          };
        } else {
          fail(err.message);
          return;
        }
      } else {
        throw err;
      }
    }
    if (conflict) {
      printJson(conflict);
      return conflict;
    }
  }

  @Command({
    name: "detach",
    description: "Detach a chat/output target from a session",
  })
  @CommandAccess({
    kind: "mutate",
    resource: "sessions",
    action: "detach",
    risk: "medium",
  })
  detach(
    @Arg("nameOrKey", { description: "Session name or key" }) nameOrKey: string,
    @Option({
      flags: "--chat <id>",
      description: "Canonical chat id (or platform/normalized id)",
    })
    chatRef?: string,
    @Option({ flags: "--json", description: "Print raw JSON result" })
    asJson?: boolean,
  ) {
    const session = resolveSession(nameOrKey);
    const scopeCtx = getScopeContext();
    if (!session || (isScopeEnforced(scopeCtx) && !canModifySession(scopeCtx, session.name ?? session.sessionKey))) {
      fail(`Session not found: ${nameOrKey}`);
      return;
    }
    if (!chatRef?.trim()) {
      fail("--chat is required");
      return;
    }
    const chat = resolveAttachChat(chatRef);
    if (!chat) {
      fail(`Chat not found: ${chatRef}`);
      return;
    }
    const result = detachChatFromSession(session.sessionKey, chat.id, session.name);
    // The promise is "this chat no longer feeds this session", read back from the store, not from the
    // write's row count: a detach that leaves the chat attached is a failure, not `detached: false`.
    if (listSessionSubscriptions(session.sessionKey).some((subscription) => subscription.chatId === chat.id)) {
      throw new CliExpectedError(
        `Chat ${chat.id} is still attached to ${session.name ?? session.sessionKey} after the detach`,
        "DETACH_NOT_APPLIED",
        1,
        `Inspect ravi sessions subscriptions ${session.name ?? session.sessionKey} --json and retry the detach.`,
      );
    }
    if (shouldReturnStructuredResult(asJson)) {
      return returnStructuredResult(result, asJson);
    }
    if (result.detached) {
      const suffix = result.outputDetached ? " and cleared it as default output" : "";
      console.log(`Detached chat ${chat.id} from session ${session.name ?? session.sessionKey}${suffix}`);
    } else {
      console.log(`Chat ${chat.id} is not currently attached to ${session.name ?? session.sessionKey}`);
    }
    formatSessionChatAssociationHuman(result);
  }

  @Command({
    name: "actions",
    description: "Show available chat actions and recent own messages for a session",
  })
  @CommandAccess({
    kind: "read",
    resource: "sessions",
    action: "actions",
    risk: "low",
  })
  actions(
    @Arg("nameOrKey", {
      description: "Optional session name/key override (defaults to current session)",
      required: false,
    })
    nameOrKey?: string,
    @Option({
      flags: "--limit <n>",
      description: "Recent own messages to include (default: 10)",
    })
    limit?: string,
    @Option({ flags: "--json", description: "Print raw JSON result" })
    asJson?: boolean,
  ) {
    const target = nameOrKey?.trim() || resolveCurrentSessionRef();
    if (!target) {
      fail(
        "No current session context found. Use ravi sessions actions --json inside a session, or ravi sessions actions <name> --json outside one.",
      );
      return;
    }

    const session = this.resolveTarget(target);
    if (!session) return;

    const payload = buildSessionActionsPayload(session, {
      limit: parseSessionActionsLimit(limit),
    });
    if (asJson) {
      printJson(payload);
      return payload;
    }

    console.log(`Actions for ${sessionActionRef(session)}:`);
    const actions = payload.actions as Array<Record<string, unknown>>;
    for (const action of actions) {
      const status = typeof action.status === "string" ? action.status : "unknown";
      const command = typeof action.command === "string" ? ` — ${action.command}` : "";
      console.log(`  ${action.id}: ${status}${command}`);
    }
    if (typeof payload.promptHint === "string") {
      console.log(`\nPrompt hint:\n${payload.promptHint}`);
    }

    const recent = payload.recentOwnMessages as {
      items: Array<Record<string, unknown>>;
      total: number;
    };
    console.log(`\nRecent own messages (${recent.items.length} returned of ${recent.total}):`);
    if (recent.items.length === 0) {
      console.log("  (none)");
    } else {
      for (const message of recent.items) {
        const text = typeof message.text === "string" ? ` — ${message.text.slice(0, 80)}` : "";
        const commands = message.commands as Record<string, unknown> | undefined;
        console.log(`  ${message.id} (${message.providerMessageId})${text}`);
        if (typeof commands?.delete === "string") {
          console.log(`    delete: ${commands.delete}`);
        }
      }
    }
    return payload;
  }

  @Command({
    name: "create-thread",
    description: "Create a native Slack thread and start a child session in it",
  })
  @CommandAccess({
    kind: "mutate",
    resource: "sessions",
    action: "create-thread",
    risk: "medium",
  })
  async createThread(
    @Arg("message", {
      description: "Initial Slack message and first instruction for the child session",
    })
    message: string,
    @Option({
      flags: "--model <model>",
      description: "Optional model override for the child session",
    })
    model?: string,
    @Option({
      flags: "--provider <provider>",
      description: `Runtime provider for the child (${listRegisteredRuntimeProviderIds().join("|")}); defaults to the parent's explicit provider override`,
    })
    provider?: string,
    @Option({
      flags: "--effort <level>",
      description: `Reasoning effort for the child session: ${formatRuntimeEffortLevels()}`,
    })
    effort?: string,
    @Option({
      flags: "--thinking <level>",
      description: "Thinking level for the child session: off|normal|verbose (claude and pi runtimes)",
    })
    thinking?: string,
    @Option({
      flags: "--session <nameOrKey>",
      description: "Explicit initiating session (defaults to current session)",
    })
    sessionOverride?: string,
    @Option({ flags: "--json", description: "Print raw JSON result" })
    asJson?: boolean,
    @Option({
      flags: "--idempotency-key <key>",
      description:
        "Stable key for this thread request: sending it again returns the request it created instead of creating another thread, whatever state that thread is in now. Without it, the same message and options from the same session within 2 minutes count as a repeat only while that request is still queued, root_delivered, starting or open; one that failed or was closed is not repeated",
    })
    idempotencyKey?: string,
    @Option({
      flags: "--from <thread>",
      description:
        "Earlier thread of this session that the new one follows from: its title and the command to read its result are added to the first message as context (session name, request id or Slack thread ts)",
    })
    from?: string,
    @Option({
      flags: "--clean-context",
      description:
        "Start the child without the workspace's instruction files (AGENTS.md, CLAUDE.md, MEMORY.md, .ravi/rules): it gets the first message, the runtime's sections and the agent's own configured instructions. For reviewers and executors that must not inherit the parent's role. Not with --agent",
    })
    cleanContext?: boolean,
    @Option({
      flags: "--agent <agent>",
      description:
        "Run the child as this agent: its working directory, AGENTS.md, CLAUDE.md, MEMORY.md, .ravi/rules, skills, instructions, default provider/model/effort (--provider/--model/--effort still override) and its own identity and permissions. Refused unless the caller sees the agent and already holds every capability it has: opening a thread never gives more power. Not with --clean-context",
    })
    childAgent?: string,
  ) {
    const queued = await this.queueThread({
      message,
      model,
      provider,
      effort,
      thinking,
      sessionOverride,
      idempotencyKey,
      from,
      cleanContext: cleanContext === true,
      childAgent,
    });
    if (!queued) return;
    const { payload } = queued;
    if (asJson) printJson(payload);
    else {
      // A receipt, not a status line: the caller needs the request id to follow the thread, and to
      // know whether repeating the command is safe. Without it a lost answer looked like a lost thread.
      console.log(
        payload.replayed
          ? `Slack thread already requested in ${queued.chatId} (${queued.status}): ${payload.requestId}`
          : `Queued Slack thread creation in ${queued.chatId}`,
      );
      console.log(formatCreateThreadReceipt(payload, queued.status, idempotencyKey));
    }
    return payload;
  }

  /** The body of create-thread without printing: also used to open the reviewer's thread from a report. */
  private async queueThread({
    message,
    model,
    provider,
    effort,
    thinking,
    sessionOverride,
    idempotencyKey,
    from,
    cleanContext,
    childAgent,
    childAgentCeiling,
    initiatorContextId,
    requestedBy: requestedByOverride,
  }: {
    message: string;
    model?: string;
    provider?: string;
    effort?: string;
    thinking?: string;
    sessionOverride?: string;
    idempotencyKey?: string;
    /** Earlier thread the new one follows from; its context is appended to the first message. */
    from?: string;
    /** The child starts without the workspace's instruction files (`--clean-context`). */
    cleanContext?: boolean;
    /** Agent the child runs as (`--agent`): its workspace, skills, runtime defaults and permissions. */
    childAgent?: string;
    /** The ceiling of a thread this one replaces: a reopened review never takes the agent's grants again. */
    childAgentCeiling?: ContextCapability[];
    /** A thread reopened by the daemon carries the origin of the one it replaces (no turn is running to ask). */
    initiatorContextId?: string;
    requestedBy?: string;
  }) {
    let initialMessage = decodeLiteralLineBreaks(message).trim();
    if (!initialMessage) {
      fail("Initial thread message is required");
      return;
    }
    const explicitKey = idempotencyKey?.trim() || undefined;
    if (explicitKey && explicitKey.length > SLACK_THREAD_IDEMPOTENCY_KEY_MAX_LENGTH) {
      throw new CliExpectedError(
        `--idempotency-key must be at most ${SLACK_THREAD_IDEMPOTENCY_KEY_MAX_LENGTH} characters`,
        "USAGE_ERROR",
        2,
      );
    }
    const target = sessionOverride?.trim() || resolveCurrentSessionRef();
    if (!target) {
      fail(
        "No current session context found. Use ravi sessions create-thread <message> inside a session, or pass --session <name> outside one.",
      );
      return;
    }
    const session = this.resolveTarget(target);
    if (!session) return;
    const scopeCtx = getScopeContext();
    if (isScopeEnforced(scopeCtx) && !canModifySession(scopeCtx, sessionActionRef(session))) {
      fail(`Session not found: ${target}`);
      return;
    }

    const creationTarget = resolveSlackThreadCreationTarget(session);
    // `--from`: the new thread starts knowing which earlier thread it follows, so the follow-up never
    // has to reopen it. Only a thread of the same parent: its card is in this chat. The appended text
    // holds only what never changes about the earlier thread, so a retry replays to the same request.
    const fromRef = from?.trim();
    if (fromRef) {
      const parentKey = slackThreadParentSessionKey(creationTarget.parentSession.sessionKey);
      const earlier = findSlackThreadForParent(parentKey, fromRef);
      if (!earlier) {
        throw slackThreadError(
          "THREAD_NOT_FOUND",
          `--from: thread not found for this session: ${fromRef}`,
          "List this session's threads with: ravi sessions threads --all",
        );
      }
      // The context names the earlier thread by its session key, which a thread gets when it opens and
      // never changes (a rename changes the name, not the key). A thread still being created has none
      // yet; naming it one way now and another on a retry would change the request text, the replay
      // identity.
      if (!earlier.childSessionKey) {
        throw slackThreadError(
          "THREAD_NOT_STARTED",
          `--from: the thread has not started yet: ${fromRef}`,
          "Retry once it is open: ravi sessions threads --all",
        );
      }
      initialMessage = `${initialMessage}\n\n${buildThreadFromContext({
        threadRef: earlier.childSessionKey,
        title: slackThreadTitle(earlier),
      })}`;
    }
    const normalizedModel = model?.trim() || undefined;
    const normalizedProvider = provider?.trim().toLowerCase() || undefined;
    if (normalizedProvider && !listRegisteredRuntimeProviderIds().includes(normalizedProvider as RuntimeProviderId)) {
      fail(`Invalid provider: ${provider}. Valid providers: ${listRegisteredRuntimeProviderIds().join(", ")}`);
      return;
    }
    const normalizedEffort = effort?.trim() ? parseRuntimeEffort(effort) : undefined;
    const normalizedThinking = thinking?.trim().toLowerCase() || undefined;
    if (normalizedThinking && !(SLACK_THREAD_THINKING_LEVELS as readonly string[]).includes(normalizedThinking)) {
      fail(`Invalid thinking level: ${thinking}. Valid values: ${SLACK_THREAD_THINKING_LEVELS.join(", ")}`);
      return;
    }
    // A thread is a fork of the parent's intent: an explicit provider override on
    // the parent travels with it. Without this the child silently ran on the
    // agent default while `--model` was measured against a different runtime.
    // A child that runs as another agent takes that agent's runtime defaults, not the parent's override.
    const inheritedProvider = childAgent?.trim()
      ? undefined
      : creationTarget.parentSession.runtimeProviderOverride?.trim() || undefined;
    const resolvedProvider = normalizedProvider ?? inheritedProvider;
    const requestedBy = requestedByOverride ?? resolveSlackThreadRequester();
    if (cleanContext && childAgent?.trim()) {
      // The two say opposite things about the child's instructions: none (`--clean-context`) or the chosen agent's
      // whole workspace (`--agent`).
      // Invalid usage, not a failure: exit 2, like any other usage error.
      throw new CliExpectedError(
        "--clean-context and --agent cannot be used together: one starts the child without workspace instructions, the other runs it as another agent with that agent's workspace",
        "THREAD_AGENT_OPTIONS_CONFLICT",
        2,
        "Pick one: --agent <agent> to run the child as that agent, or --clean-context for the parent's agent without workspace instructions",
      );
    }
    const childAgentId = resolveThreadChildAgent(childAgent, scopeCtx);

    // A call whose outcome the caller lost (a timeout, an interrupted turn, a retry after an error) repeats
    // itself. The same request must then come back, not a second thread: with a key it is the request that key
    // created, and without one it is the same asker's identical request from the last two minutes.
    const identity: SlackThreadRequestIdentity = {
      initialPrompt: initialMessage,
      ...(normalizedModel ? { modelOverride: normalizedModel } : {}),
      ...(resolvedProvider ? { providerOverride: resolvedProvider } : {}),
      ...(normalizedEffort ? { effortOverride: normalizedEffort } : {}),
      ...(normalizedThinking ? { thinkingLevel: normalizedThinking } : {}),
      ...(cleanContext ? { workspaceInstructions: "skip" as const } : {}),
      ...(childAgentId ? { childAgentId } : {}),
    };
    const keyReused = () =>
      slackThreadError(
        "THREAD_IDEMPOTENCY_KEY_REUSED",
        "This idempotency key already created a thread with a different message or runtime.",
        "Repeat the original message and options to get the existing request back, or pass a new --idempotency-key.",
      );
    // A provider the caller did not pass is the parent's: it is not part of what a key names.
    const matchesKey = (record: Parameters<typeof slackThreadRequestMatches>[0]) =>
      slackThreadRequestMatches(record, identity, { providerFromParent: !normalizedProvider });
    let requestId: string;
    let replayed: boolean;
    if (explicitKey) {
      requestId = slackThreadRequestIdForKey(creationTarget.parentSession.sessionKey, explicitKey);
      const stored = getSlackThreadLifecycle(requestId);
      if (stored && !matchesKey(stored)) throw keyReused();
      replayed = stored !== null;
    } else {
      const recent = findRecentSlackThreadRequest({
        parentSessionKey: creationTarget.parentSession.sessionKey,
        initiatorSessionKey: session.sessionKey,
        identity,
        since: Date.now() - SLACK_THREAD_REPLAY_WINDOW_MS,
      });
      requestId = recent?.requestId ?? `slack-thread:${randomUUID()}`;
      replayed = recent !== null;
    }

    // A repeat is answered from what was accepted: its runtime was checked then, and the provider the parent lends
    // may have changed since, so checking it again would refuse a retry that changed nothing the caller passed.
    // Only a request this call creates has to fit the runtime it resolves now.
    if (!replayed) {
      // Mirror child materialization: only explicit overrides travel, while the
      // model and unpinned provider come from the agent/defaults, not parent history.
      const childRuntime = resolveEffectiveSessionRuntime({
        session: {
          agentId: creationTarget.parentSession.agentId,
          runtimeProviderOverride: resolvedProvider as RuntimeProviderId | undefined,
          modelOverride: normalizedModel,
        },
        agent:
          getAgent(creationTarget.parentSession.agentId) ??
          loadRouterConfig().agents[creationTarget.parentSession.agentId] ??
          null,
      });
      if (childRuntime.model.value && childRuntime.model.source !== "runtime_default") {
        const validation = validateRuntimeModelSelector(childRuntime.provider.value, childRuntime.model.value);
        if (!validation.ok) {
          throw slackThreadError("THREAD_MODEL_INVALID", validation.error ?? "Invalid thread model.");
        }
      }
    }

    // For a request that already exists this changes nothing and returns what was stored, so the job and the
    // answer below describe what was accepted the first time, not what this repeat carried.
    const {
      lifecycle,
      idempotencyKey: rootKey,
      job,
    } = acceptSlackThreadRoot({
      requestId,
      parentSessionKey: creationTarget.parentSession.sessionKey,
      parentSessionName: sessionActionRef(creationTarget.parentSession),
      initiatorSessionKey: session.sessionKey,
      initiatorSessionName: sessionActionRef(session),
      accountId: creationTarget.accountId,
      instanceId: creationTarget.instanceId,
      platformChatId: creationTarget.platformChatId,
      rootCanonicalChatId: creationTarget.rootCanonicalChatId,
      initialPrompt: initialMessage,
      requestedBy,
      initiatorContextId: initiatorContextId ?? getContext()?.contextId,
      ...(creationTarget.origin ? { origin: creationTarget.origin } : {}),
      modelOverride: normalizedModel,
      providerOverride: resolvedProvider,
      effortOverride: normalizedEffort,
      thinkingLevel: normalizedThinking,
      ...(cleanContext ? { workspaceInstructions: "skip" as const } : {}),
      ...(childAgentId ? { childAgentId } : {}),
      ...(childAgentId && childAgentCeiling ? { childAgentCeiling } : {}),
    });
    // Two first calls with one key can both find no row: the insert keeps the first and answers with it. When that
    // row is another message or runtime, this call asked for what the key already refused, so it gets the same
    // refusal as a retry that arrives later, not the success of a thread that is not the one it asked for.
    if (explicitKey && !replayed && !matchesKey(lifecycle)) throw keyReused();
    const published = job ? await publishChannelOutboundJobDurably(job) : null;
    // `satisfies` ties this literal to the declared return schema: a key added here and not declared there is a
    // compile error, not a 500 (or a field the gateway silently drops) after the thread already exists.
    const payload = {
      status: "queued",
      queued: true,
      actionId: "thread.create",
      executionMode: "durable",
      requestId: lifecycle.requestId,
      title: slackThreadTitle({ initialPrompt: lifecycle.initialPrompt }) ?? null,
      idempotencyKey: rootKey,
      publishedNow: published?.ok === true && published.publishedNow,
      publishPending: published !== null && !published.ok,
      ...(published && !published.ok ? { nextAttemptAt: published.nextAttemptAt } : {}),
      replayed,
      parentSession: {
        sessionKey: creationTarget.parentSession.sessionKey,
        sessionName: creationTarget.parentSession.name ?? null,
      },
      initiatorSession: {
        sessionKey: session.sessionKey,
        sessionName: session.name ?? null,
      },
      slack: {
        accountId: lifecycle.accountId,
        instanceId: lifecycle.instanceId,
        channelId: lifecycle.platformChatId,
        canonicalChatId: lifecycle.rootCanonicalChatId ?? creationTarget.rootCanonicalChatId,
      },
      origin: lifecycle.origin
        ? { channel: lifecycle.origin.channel, canonicalChatId: lifecycle.origin.canonicalChatId ?? null }
        : null,
      child: {
        status: "pending_root_delivery",
        modelOverride: lifecycle.modelOverride ?? null,
        providerOverride: lifecycle.providerOverride ?? null,
        effortOverride: lifecycle.effortOverride ?? null,
        thinkingLevel: lifecycle.thinkingLevel ?? null,
        cleanContext: lifecycle.workspaceInstructions === "skip",
        agentId: lifecycle.childAgentId ?? null,
      },
    } satisfies z.input<typeof sessionCreateThreadReturnSchema>;
    return { payload, status: lifecycle.status, chatId: creationTarget.platformChatId };
  }

  @Command({
    name: "close-thread",
    description: "Close the current Slack thread session, optionally returning a result to its parent",
  })
  @CommandAccess({
    kind: "mutate",
    resource: "sessions",
    action: "close-thread",
    risk: "medium",
  })
  async closeThread(
    @Option({
      flags: "--return <result>",
      description: "Completion result to deliver once to the parent session",
    })
    returnResult?: string,
    @Option({
      flags: "--session <nameOrKey>",
      description: "Explicit Slack thread session (defaults to current session)",
    })
    sessionOverride?: string,
    @Option({ flags: "--json", description: "Print raw JSON result" })
    asJson?: boolean,
    // Last in the parameter list so callers keep the (return, session, json) order; the registry
    // delivers by parameter index. Its own name (not `session`) keeps the two values apart in the
    // flat gateway body, where an arg that shares an option's name would swallow the option.
    @Arg("thread", {
      required: false,
      description: "Slack thread session to close (same as --session; defaults to the current session)",
    })
    threadArg?: string,
  ) {
    const flagRef = sessionOverride?.trim() || undefined;
    const positionalRef = threadArg?.trim() || undefined;
    if (flagRef && positionalRef && flagRef !== positionalRef) {
      failSessionUsage(
        "sessions close-thread",
        `Conflicting thread: "${positionalRef}" as an argument and "${flagRef}" in --session. Pass one.`,
        "Pass the thread once: ravi sessions close-thread <thread> or --session <thread>.",
        asJson,
      );
    }
    const target = flagRef ?? positionalRef ?? resolveCurrentSessionRef();
    if (!target) {
      fail(
        "No current session context found. Use ravi sessions close-thread inside a Slack thread, or pass the thread (ravi sessions close-thread <thread>, or --session <name>) outside one.",
      );
      return;
    }
    const session = resolveSession(target);
    const orphan = session ? null : findSlackThreadLifecycleByChildRef(target);
    const scopeCtx = getScopeContext();
    // The session that opened the thread owns it: it closes it the way it sends to it (`thread-send`
    // authorizes on the parent), without a grant on the child session itself.
    const lifecycle = session ? findSlackThreadLifecycleByChildRef(session.sessionKey) : orphan;
    const callerOwnsThread = callerIsThreadParent(scopeCtx, lifecycle);
    const authorized = session
      ? !isScopeEnforced(scopeCtx) || callerOwnsThread || canModifySession(scopeCtx, sessionActionRef(session))
      : orphan &&
        (!isScopeEnforced(scopeCtx) ||
          callerOwnsThread ||
          canModifySession(scopeCtx, orphan.childSessionName ?? orphan.childSessionKey ?? target) ||
          canModifySession(scopeCtx, orphan.parentSessionName));
    if ((!session && !orphan) || !authorized) {
      failSessionNotFound("sessions close-thread", target, asJson);
    }
    const normalizedReturn = returnResult ? decodeLiteralLineBreaks(returnResult).trim() || undefined : undefined;
    // An automation run in its own child session closes through the same command, on any channel.
    const childRun = session ? findChildRunByChildSession(session.sessionKey) : null;
    if (childRun) return this.closeAutomationRun(childRun, normalizedReturn, asJson);
    if (session) assertSlackThreadChildSession("thread.close", session);
    let result: Awaited<ReturnType<typeof closeSlackThread>>;
    try {
      result = session
        ? await closeSlackThread(session, normalizedReturn)
        : await closeSlackThreadRecord(orphan!, normalizedReturn);
    } catch (error) {
      rethrowSlackThreadError(error);
    }
    // Never report a return as delivered when this call dropped it: a thread that was already closed keeps
    // the return of the close that closed it. Only a retry of that very return is the same close. The same
    // rule the automation-run path applies above (THREAD_CLOSED). The check is about the `--return` promise
    // only: by now the close already ran its idempotent side effects (pending-return retry, handoff
    // acknowledgement), which a repeated close performs the same way.
    if (normalizedReturn !== undefined && !result.changed && result.record.closeResult !== normalizedReturn) {
      throw new CliExpectedError(
        `Thread ${result.record.childSessionName ?? target} was already closed; this return was not delivered to ${result.record.parentSessionName}`,
        "THREAD_CLOSED",
        1,
        `Send it with ravi sessions report --session ${result.record.childSessionName ?? target} "<result>", or ask the parent session to relay it.`,
      );
    }
    const payload = {
      status: result.record.status,
      actionId: "thread.close",
      closed: true,
      changed: result.changed,
      requestId: result.record.requestId,
      closeSequence: result.record.closeSequence,
      parentReturn: closeParentReturnStatus(result),
      parentSession: {
        sessionKey: result.record.parentSessionKey,
        sessionName: result.record.parentSessionName,
      },
      childSession: {
        sessionKey: result.record.childSessionKey ?? session?.sessionKey ?? null,
        sessionName: result.record.childSessionName ?? session?.name ?? null,
      },
      slack: {
        channelId: result.record.platformChatId,
        threadTs: result.record.providerThreadId ?? null,
      },
    };
    if (asJson) printJson(payload);
    else {
      console.log(
        result.changed
          ? `Closed Slack thread ${result.record.providerThreadId ?? target}`
          : `Slack thread ${result.record.providerThreadId ?? target} was already closed`,
      );
    }
    return payload;
  }

  /** `close-thread` inside an automation run's child session: close it, returning once when asked. */
  private async closeAutomationRun(run: AutomationChildRun, returnText: string | undefined, asJson?: boolean) {
    const result = await closeChildRun(run, returnText ? { kind: "result", text: returnText } : null, {
      callerContextId: getContext({ localOnly: true })?.contextId,
    });
    // Never report a return as sent when it was dropped: a closed run takes no new return, only a retry
    // of the very return still pending. Decided against the stored run, not the snapshot read above.
    if (result.refused) {
      throw new CliExpectedError(
        `Run ${run.childSessionName} is already closed; this return was not delivered to ${run.parentSessionName}`,
        "THREAD_CLOSED",
        1,
      );
    }
    const pending = result.run.returnState === "pending";
    const payload = {
      status: result.run.status,
      actionId: "thread.close",
      closed: true,
      changed: result.changed,
      runId: result.run.id,
      surface: result.run.surface,
      parentReturn: {
        requested: result.run.returnKind !== undefined,
        delivered: result.parentReturnDelivered || result.run.parentNotifiedAt !== undefined,
        pending,
      },
      parentSession: { sessionKey: result.run.parentSessionKey, sessionName: result.run.parentSessionName },
      childSession: { sessionKey: result.run.childSessionKey, sessionName: result.run.childSessionName },
    };
    if (asJson) printJson(payload);
    else {
      console.log(
        result.changed
          ? `Closed run ${result.run.childSessionName}${result.parentReturnDelivered ? ` and returned to ${result.run.parentSessionName}` : ""}`
          : `Run ${result.run.childSessionName} was already closed`,
      );
    }
    return payload;
  }

  /** `report` inside an automation run's child session: progress to the parent, the run stays open. */
  private async reportAutomationRun(run: AutomationChildRun, message: string, asJson?: boolean) {
    const { messageId } = await reportChildRunProgress(run, message, {
      callerContextId: getContext({ localOnly: true })?.contextId,
    });
    const payload = {
      status: "published",
      actionId: "thread.report",
      runId: run.id,
      messageId,
      parentSession: { sessionKey: run.parentSessionKey, sessionName: run.parentSessionName },
    };
    if (asJson) printJson(payload);
    else console.log(`Reported to ${run.parentSessionName}`);
    return payload;
  }

  @Command({
    name: "queue",
    description:
      "Show the runtime pool and every session that is running, queued (no slot, no credential, behind its own turn) or waiting (CI, review, decision, parent). Read-only",
  })
  @CommandAccess({
    kind: "read",
    resource: "sessions",
    action: "queue",
    risk: "low",
  })
  async queue(
    @Arg("session", {
      description:
        "Show only this session. Without it: the whole queue, with the current session (the one this command runs in) highlighted",
      required: false,
    })
    sessionRef?: string,
    @Option({ flags: "--json", description: "Print raw JSON result" })
    asJson?: boolean,
  ) {
    // An explicit session must exist and be visible (generic not-found otherwise); without one, the
    // current session is only highlighted, never required: the whole queue is still shown.
    // A missing session and one the caller may not read get the same typed answer (no enumeration).
    let explicit: SessionEntry | null = null;
    if (sessionRef?.trim()) {
      const ref = sessionRef.trim();
      const found = resolveSession(ref) ?? findSessionByChatId(ref);
      const queueScope = getScopeContext();
      if (
        !found ||
        !isListableSessionRef(found.name ?? found.sessionKey) ||
        (isScopeEnforced(queueScope) && !canAccessSession(queueScope, found.name ?? found.sessionKey))
      ) {
        failSessionNotFound("sessions queue", ref, asJson);
      }
      explicit = found;
    }
    const currentRef = explicit ? null : resolveCurrentSessionRef();
    const current = currentRef ? resolveSession(currentRef) : null;
    const focusSession = explicit ?? current;
    const focusName = focusSession ? (focusSession.name ?? focusSession.sessionKey) : null;
    const read = await readSessionQueue();
    // Private bridge conversations are not listed, for any caller, and are not counted as hidden:
    // the same rule as `sessions list` (session-targets).
    const result = { ...read, states: read.states.filter((state) => isListableSessionRef(state.sessionName)) };
    const scopeCtx = getScopeContext();
    const enforced = isScopeEnforced(scopeCtx);
    // A caller sees only the sessions it may read; the pool numbers are aggregate.
    const visible = sortSessionQueueStates(
      result.states.filter((state) => !enforced || canAccessSession(scopeCtx, state.sessionName)),
    ).filter((state) => !isQuietSessionQueueState(state));
    const hiddenSessions = enforced
      ? result.states.filter(
          (state) => !isQuietSessionQueueState(state) && !canAccessSession(scopeCtx, state.sessionName),
        ).length
      : 0;
    const focusState = focusName
      ? (result.states.find((state) => state.sessionName === focusName) ??
        // In no source: derived from an empty view of it (idle when the host answered, unknown when not).
        deriveSessionQueueState(
          focusName,
          indexSessionQueueSources({ live: result.live, liveError: result.liveError, retained: [], threadWaits: [] }),
        ))
      : null;
    const payload = {
      readAt: result.readAt,
      observedAt: result.observedAt,
      live: {
        known: result.live !== null,
        error: result.liveError,
        pool: result.live?.pool ?? null,
      },
      retained: result.retained,
      // Which sources answered: an unavailable source is not an empty queue.
      coverage: {
        live: { status: result.live ? ("ok" as const) : ("unavailable" as const), error: result.liveError },
        retained: result.coverage.retained,
        waits: result.coverage.waits,
      },
      // `explicit`: the session asked for; `current`: the session this command runs in; null without either.
      focus: focusState
        ? {
            source: explicit ? ("explicit" as const) : ("current" as const),
            ...queueStatePayload(focusState, result.readAt),
          }
        : null,
      sessions: explicit ? [] : visible.map((state) => queueStatePayload(state, result.readAt)),
      hiddenSessions: explicit ? 0 : hiddenSessions,
    };
    if (asJson) {
      printJson(payload);
      return payload;
    }
    const pool = result.live?.pool;
    // The same count as the agent text: distinct sessions this caller sees (the list and the focus).
    const running = new Set(
      [...visible, ...(focusState ? [focusState] : [])]
        .filter((state) => state.activity === "running")
        .map((state) => state.sessionName),
    ).size;
    if (pool) {
      console.log(
        `pool (observed ${new Date(result.observedAt ?? result.readAt).toISOString().slice(11, 19)}Z): ${pool.active}/${pool.limit} runtimes resident (idle warm ones included), ${running} visible running; background limit ${pool.backgroundLimit}, ${pool.interactiveReserved} reserved for people`,
      );
    } else {
      console.log(
        `live state unknown: ${result.liveError ?? "no answer from the runtime host"}. Shown: saved requests and thread waits only; activity, credential holds and messages behind a turn are unknown`,
      );
    }
    const retained = result.retained;
    console.log(
      `saved requests (no_slot): ${retained.eligible} eligible for the next resume pass, ${retained.claimed} being resumed or uncertain, ${retained.closing} closing${retained.truncated ? "; the listing hit its limit, more exist" : ""}`,
    );
    const unavailable = [
      result.live ? null : "live runtime state",
      result.coverage.retained.status === "ok" ? null : "saved requests",
      result.coverage.waits.status === "ok" ? null : "thread waits",
    ].filter((name): name is string => name !== null);
    if (explicit && focusState) {
      // An unavailable source is said before the state, so a zero from it never reads as confirmed.
      if (unavailable.length > 0) console.log(`incomplete: ${unavailable.join(", ")} unavailable`);
      console.log(`${focusState.sessionName}: ${describeSessionQueueState(focusState, result.readAt)}`);
      return payload;
    }
    if (focusState) {
      console.log(`this session (${focusState.sessionName}): ${describeSessionQueueState(focusState, result.readAt)}`);
    }
    if (visible.length === 0) {
      console.log(
        `no ${enforced ? "visible " : ""}session is running, has a request waiting or waits on someone${unavailable.length ? ` in the sources that answered (unavailable: ${unavailable.join(", ")})` : ""}`,
      );
    } else if (unavailable.length > 0) {
      console.log(`incomplete: ${unavailable.join(", ")} unavailable`);
    }
    for (const state of visible) {
      const marker = state.sessionName === focusName ? "* " : "  ";
      console.log(`${marker}${state.sessionName}: ${describeSessionQueueState(state, result.readAt)}`);
    }
    if (hiddenSessions > 0) console.log(`  (${hiddenSessions} more not visible to this context)`);
    return payload;
  }

  @Command({
    name: "threads",
    description: "List the Slack threads this session opened or owns",
  })
  @CommandAccess({
    kind: "read",
    resource: "sessions",
    action: "threads",
    risk: "low",
  })
  async threads(
    @Option({ flags: "--all", description: "Include closed threads" })
    includeClosed?: boolean,
    @Option({
      flags: "--session <nameOrKey>",
      description: "Explicit session (defaults to current session)",
    })
    sessionOverride?: string,
    @Option({ flags: "--json", description: "Print raw JSON result" })
    asJson?: boolean,
    @Option({
      flags: "--state <state>",
      description: "Which threads to list: open (default), closed or all (--all is all)",
    })
    stateOption?: string,
    @Option({ flags: "--limit <n>", description: "Threads per page, newest first (1-500, default 50)" })
    limitOption?: string,
    @Option({ flags: "--offset <n>", description: "Skip this many threads of the state before the page (default 0)" })
    offsetOption?: string,
    @Option({
      flags: "--audit",
      description:
        "Judge every open thread, all pages, against its PR (the PR and SHA of a review the runtime opened, or else the PR its open wait names): live, pr-ended, head-moved, untied, unread, or target-conflict when a review's wait names another PR. Reads at most 30 PRs within 20 s; changes nothing",
    })
    audit?: boolean,
  ) {
    const target = sessionOverride?.trim() || resolveCurrentSessionRef();
    if (!target) {
      fail(
        "No current session context found. Use ravi sessions threads inside a Slack session, or pass --session <name> outside one.",
      );
      return;
    }
    const state = stateOption?.trim() || (includeClosed ? "all" : "open");
    if (state !== "open" && state !== "closed" && state !== "all")
      throw new CliExpectedError(`--state must be open, closed or all (got ${state})`, "USAGE_ERROR", 2);
    if (stateOption?.trim() && includeClosed && state !== "all")
      throw new CliExpectedError("--all lists every state; use --state alone", "USAGE_ERROR", 2);
    const parseCount = (value: string | undefined, flag: string, min: number, max: number, fallback: number) => {
      if (value === undefined) return fallback;
      const n = Number(value.trim());
      if (!Number.isInteger(n) || n < min || n > max)
        throw new CliExpectedError(`${flag} must be an integer from ${min} to ${max} (got ${value})`, "USAGE_ERROR", 2);
      return n;
    };
    const limit = parseCount(limitOption, "--limit", 1, 500, 50);
    const offset = parseCount(offsetOption, "--offset", 0, Number.MAX_SAFE_INTEGER, 0);
    const session = this.resolveTarget(target);
    if (!session) return;
    const listed = listSlackThreadsForSession(session, { state, limit, offset, withAudit: Boolean(audit) });
    const threadScope = getScopeContext();
    const threadScopeEnforced = isScopeEnforced(threadScope);
    // The live activity of a child is shown only when the caller may read that child, and never for a
    // private bridge conversation.
    const openThreads = listed.threads.filter(
      (thread) =>
        thread.status === "open" &&
        thread.childSessionName &&
        thread.childSessionKey &&
        !thread.childSessionMissing &&
        // The stored child name must still belong to the stored child key: a reused name never lends this
        // thread another session's live activity.
        childNameMatchesKey(thread.childSessionKey, thread.childSessionName) &&
        isListableSessionRef(thread.childSessionName) &&
        isListableSessionRef(thread.childSessionKey) &&
        (!threadScopeEnforced || canAccessSession(threadScope, thread.childSessionName)),
    );
    let queueByRequest = new Map<string, ReturnType<typeof queueStatePayload>>();
    if (openThreads.length > 0) {
      const live = await requestSessionQueueLiveSnapshot();
      const now = Date.now();
      const retainedForThreads = readRetainedStartsForQueue();
      const states = deriveQueueStatesForSessions(
        openThreads.map((thread) => ({
          sessionName: thread.childSessionName as string,
          wait: thread.wait
            ? {
                sessionName: thread.childSessionName as string,
                kind: thread.wait.kind,
                ref: thread.wait.ref,
                since: thread.wait.since,
              }
            : null,
        })),
        live,
        retainedForThreads,
      );
      markQueueUnknownWhenRetainedIncomplete(states, retainedForThreads);
      queueByRequest = new Map(
        openThreads.flatMap((thread) => {
          const state = states.get(thread.childSessionName as string);
          return state ? [[thread.requestId, queueStatePayload(state, now)] as const] : [];
        }),
      );
    }
    const payload = {
      parentSession: {
        sessionKey: listed.parentSessionKey,
        sessionName: listed.parentSessionName,
      },
      // Legacy field: true whenever closed threads can appear (`closed` or `all`); `state` says which.
      includeClosed: state !== "open",
      state,
      limit,
      offset,
      total: listed.total,
      openTotal: listed.openTotal,
      threads: listed.threads.map((thread) => {
        const queue = queueByRequest.get(thread.requestId);
        return queue ? { ...thread, queue } : thread;
      }),
    };
    let auditResult: z.infer<typeof sessionThreadsReturnSchema>["audit"];
    if (audit) {
      const { auditSlackThreadsForSession } = await import("../../channels/slack/thread-lifecycle.js");
      const { readPullLifecycle, reviewGithubRead } = await import("../../handoffs/review-dispatch.js");
      const read = reviewGithubRead();
      const result = await auditSlackThreadsForSession(session, (pr) => readPullLifecycle(pr, read), {
        ...(listed.auditSnapshot ? { snapshot: listed.auditSnapshot } : {}),
      });
      const count = (verdict: string) => result.findings.filter((finding) => finding.verdict === verdict).length;
      auditResult = {
        openTotal: result.openTotal,
        prsRead: result.prsRead,
        readFailures: result.readFailures,
        counts: {
          live: count("live"),
          prEnded: count("pr-ended"),
          headMoved: count("head-moved"),
          untied: count("untied"),
          unread: count("unread"),
          targetConflict: count("target-conflict"),
        },
        findings: result.findings,
      };
    }
    const output = auditResult ? { ...payload, audit: auditResult } : payload;
    const shownFrom = listed.threads.length === 0 ? 0 : offset + 1;
    const header = `${state === "all" ? "" : `${state} `}Slack threads for ${listed.parentSessionName}: ${shownFrom}-${offset + listed.threads.length} of ${listed.total} (${listed.openTotal} open)`;
    if (asJson) printJson(output);
    else if (listed.threads.length === 0) {
      console.log(
        `No ${state === "all" ? "" : `${state} `}Slack threads for ${listed.parentSessionName} in this page (${listed.total} in total, ${listed.openTotal} open)`,
      );
    } else {
      console.log(header);
      for (const thread of payload.threads) {
        const name = thread.childSessionName ?? thread.requestId;
        const title = thread.title ? ` — ${thread.title}` : "";
        const pending = thread.parentReturn.pending ? " (return pending)" : "";
        const root = thread.rootIssue ? `; ${describeRootIssue(thread.rootIssue)}` : "";
        const health = thread.turnHealth ? `; ${thread.turnHealth.reason ?? thread.turnHealth.state}` : "";
        const missing = thread.childSessionMissing ? " (session missing)" : "";
        const decisions = thread.openDecisionCount ? ` (${thread.openDecisionCount} decisions pending)` : "";
        const answers = thread.pendingAnswerCount
          ? ` (${thread.pendingAnswerCount} ${thread.pendingAnswerCount === 1 ? "resposta" : "respostas"} aguardando admissão)`
          : "";
        const uncertain = thread.uncertainAnswerCount
          ? ` (${thread.uncertainAnswerCount} ${thread.uncertainAnswerCount === 1 ? "entrega incerta" : "entregas incertas"})`
          : "";
        const wait = thread.wait
          ? ` (aguardando ${thread.wait.kind}${thread.wait.ref ? ` ${thread.wait.ref}` : ""}, prazo ${new Date(thread.wait.deadlineAt).toISOString().slice(11, 16)}Z${thread.wait.rechecks ? `, ${thread.wait.rechecks} rechecagens` : ""})`
          : "";
        const runtime = [thread.runtime.provider, thread.runtime.model, thread.runtime.effort]
          .filter((value): value is string => Boolean(value))
          .join(" · ");
        const queued = (thread as { queue?: { text: string } }).queue;
        const queue = queued ? ` [${queued.text}]` : "";
        console.log(
          `  [${thread.status}${root}${health}] ${name}${title}${pending}${missing}${decisions}${answers}${uncertain}${wait}${runtime ? ` (${runtime})` : ""}${queue}`,
        );
      }
      if (offset + listed.threads.length < listed.total)
        console.log(
          `  (${listed.total - offset - listed.threads.length} more: --offset ${offset + listed.threads.length})`,
        );
    }
    if (auditResult && !asJson) {
      const { counts } = auditResult;
      console.log(
        `Auditoria de ${auditResult.openTotal} thread(s) aberta(s): ${counts.live} viva(s), ${counts.prEnded} com a PR encerrada, ` +
          `${counts.headMoved} em head antigo, ${counts.untied} sem PR, ${counts.unread} sem leitura, ` +
          `${counts.targetConflict} com conflito de alvo ` +
          `(${auditResult.prsRead} PR lidas de no máximo 30, ${auditResult.readFailures} falha(s) de leitura).`,
      );
      for (const finding of auditResult.findings)
        if (finding.verdict !== "live")
          console.log(
            `- ${finding.childSessionName ?? finding.requestId} ${finding.pr ?? ""} ${finding.verdict}${finding.reason ? `: ${finding.reason}` : ""}`,
          );
    }
    return output;
  }

  @Command({
    name: "report",
    description:
      "Report progress or the result from a Slack thread to its parent session. Without --awaiting, a report that ends the turn with nothing waited on closes the thread by itself about 2 min later",
  })
  @CommandAccess({
    kind: "mutate",
    resource: "sessions",
    action: "report",
    risk: "medium",
  })
  async report(
    @Arg("message", { description: "Progress, blocker or decision the parent session needs now" })
    message: string,
    @Option({
      flags: "--session <nameOrKey>",
      description: "Explicit Slack thread session (defaults to current session)",
    })
    sessionOverride?: string,
    @Option({ flags: "--json", description: "Print raw JSON result" })
    asJson?: boolean,
    @Option({
      flags: "--awaiting <kind>",
      description: `Declare that this thread now waits for the parent: ${HANDOFF_KINDS.join(", ")}. The parent is reminded after 15 min until it acts on this thread; the owner is told once after 45 min only if the parent could not be reminded`,
    })
    awaiting?: string,
    @Option({
      flags: "--ref <ref>",
      description: "What the parent should act on (commit SHA, PR number). Only with --awaiting",
    })
    ref?: string,
    @Option({
      flags: "--pr <owner/repo#number>",
      description:
        "With --awaiting review and --ref <full SHA>: the PR to review. When that SHA is the PR head and its quality gate passed, the runtime opens the independent review itself (reviewer on another model)",
    })
    pr?: string,
    @Option({
      flags: "--ask <question>",
      description:
        "With --awaiting decision: the question in one line (up to 280 characters). The owner reads this, not the report",
    })
    ask?: string,
    @Option({
      // One value split on ";": a variadic option would swallow the positional message written after it.
      flags: "--options <choices>",
      description:
        'With --awaiting decision and --ask: the choices the owner picks from, separated by ";" (up to 6), e.g. --options "vinculado; conversa"',
    })
    optionsText?: string,
    @Option({
      flags: "--recommend <recommendation>",
      description:
        "With --awaiting decision and --ask, copy the exact text of one unique option when there are two or more choices. If a label cannot fit, omit --recommend or use --choice-json with short labels.",
    })
    recommend?: string,
    @Option({
      flags: "--choice-json <json>",
      description:
        'With --awaiting decision, use instead of --ask/--options/--recommend. A recommendation requires optionId. Its text may explain the choice but cannot name a different option verbatim. Risk "none" becomes "unknown" so the owner always confirms. Example: {"kind":"single","question":"Faço o deploy hoje?","options":[{"id":"hoje","label":"Sim, hoje","fullText":"Sim, hoje às 22h","risk":"irreversible"},{"id":"esperar","label":"Esperar","risk":"none"}],"recommendation":{"text":"Esperar a revisão","optionId":"esperar"}}',
    })
    choiceJson?: string,
  ) {
    if (!message.trim()) {
      throw new CliExpectedError("Report message is required", "USAGE_ERROR", 2);
    }
    const awaitingKind = awaiting?.trim().toLowerCase();
    if (awaitingKind !== undefined && !isHandoffKind(awaitingKind)) {
      throw new CliExpectedError(
        `Unknown --awaiting kind: ${awaiting}. Use one of: ${HANDOFF_KINDS.join(", ")}`,
        "USAGE_ERROR",
        2,
      );
    }
    const options = splitDecisionOptions(optionsText);
    if ((ask?.trim() || optionsText?.trim() || recommend?.trim()) && awaitingKind !== "decision") {
      throw new CliExpectedError(
        "--ask, --options and --recommend only apply with --awaiting decision",
        "USAGE_ERROR",
        2,
      );
    }
    if (choiceJson !== undefined && awaitingKind !== "decision")
      throw new CliExpectedError("--choice-json only applies with --awaiting decision", "USAGE_ERROR", 2);
    if (choiceJson !== undefined && (ask !== undefined || optionsText !== undefined || recommend !== undefined))
      throw new CliExpectedError(
        "--choice-json carries the question, the options and the recommendation; do not pass --ask, --options or --recommend with it",
        "USAGE_ERROR",
        2,
      );
    // The question is settled before anything is published: a refused question sends no report and opens no wait.
    let decisionSettled: { text: string; choice: DecisionChoice | null } | null = null;
    if (awaitingKind === "decision") {
      decisionSettled = decisionWaitQuestion({
        ask: ask ?? null,
        options,
        recommend: recommend ?? null,
        optionsRaw: optionsText ?? null,
        report: decodeLiteralLineBreaks(message),
        ...(choiceJson !== undefined ? { choiceJson } : {}),
      });
    }
    if (ref?.trim() && awaitingKind === undefined) {
      throw new CliExpectedError("--ref only applies with --awaiting", "USAGE_ERROR", 2);
    }
    let reviewTarget: ReviewTarget | null = null;
    if (pr?.trim()) {
      const parsed = parsePullRequestRef(pr);
      if (
        (awaitingKind !== "review" && awaitingKind !== "merge") ||
        !parsed ||
        !ref?.trim() ||
        !isFullSha(ref.trim().toLowerCase())
      ) {
        throw new CliExpectedError(
          "--pr <owner/repo#number> needs --awaiting review|merge and --ref <full 40-character SHA>",
          "USAGE_ERROR",
          2,
        );
      }
      reviewTarget = { ...parsed, sha: ref.trim().toLowerCase() };
    }
    const target = sessionOverride?.trim() || resolveCurrentSessionRef();
    if (!target) {
      fail(
        "No current session context found. Use ravi sessions report inside a Slack thread, or pass --session <name> outside one.",
      );
      return;
    }
    const session = this.resolveTarget(target);
    if (!session) return;
    const scopeCtx = getScopeContext();
    if (isScopeEnforced(scopeCtx) && !canModifySession(scopeCtx, sessionActionRef(session))) {
      fail(`Session not found: ${target}`);
      return;
    }
    const childRun = findChildRunByChildSession(session.sessionKey);
    if (childRun) {
      if (awaitingKind !== undefined || ref?.trim() || pr?.trim()) {
        throw new CliExpectedError(
          "--awaiting, --ref and --pr apply to Slack threads; an automation run reports progress or closes with --return",
          "USAGE_ERROR",
          2,
        );
      }
      return this.reportAutomationRun(childRun, decodeLiteralLineBreaks(message), asJson);
    }
    assertSlackThreadChildSession("thread.report", session);
    // A ref that names a decision is checked before anything is published: a refused wait sends no report.
    if (awaitingKind === "decision") asCliError(() => resolveDecisionWaitRef(session.sessionKey, ref));
    // So is its owner (the owner rule of `decisions ask`): with no owner, an unreadable owner set or several owners and
    // a reporter who is none of them, nothing is published and an open wait keeps its decision (#1604 review B2).
    if (awaitingKind === "decision") asCliError(() => assertDecisionWaitOwner());
    let result: Awaited<ReturnType<typeof reportSlackThreadProgress>>;
    let handoff: Awaited<ReturnType<typeof declareHandoff>> | null = null;
    let reportText = decodeLiteralLineBreaks(message);
    // A wait needs a report: the appended wait line would otherwise make a blank message look nonempty.
    if (awaitingKind !== undefined && !reportText.trim()) {
      throw new CliExpectedError("Report message is required", "USAGE_ERROR", 2);
    }
    // A reviewer the runtime opened says "merge" only with a verdict in the lens format for the SHA the parent will
    // merge, and with the record line the parent copies into the PR body. A review opened in the old format does not
    // count. This is the flow's discipline, not a gate: nothing here is a CI check.
    if (awaitingKind === "merge") {
      // Only a review the runtime itself opened is checked: its request id is the one derived from its own brief. A review
      // a person opened by hand (the lens model main uses while the dispatch is still the old one) carries a title and
      // nothing else, and is not refused. Pass the entire wait target so the core checks both PR and SHA
      // (plain or inside `owner/repo#n@<sha>`, the form `handoffs --audit` prints to tie a wait to its PR).
      const reviewRecord = findSlackThreadLifecycleByChildSession(session.sessionKey);
      if (reviewRecord && isRuntimeReviewRecord(reviewRecord, slackThreadRequestIdForKey)) {
        const problem = reviewMergeReportProblem(
          reviewRecord.initialPrompt ?? "",
          reportText,
          reviewTarget ? formatPullRequestHandoffRef(reviewTarget) : ref?.trim() || null,
        );
        if (problem) throw new CliExpectedError(problem, "REVIEW_RECORD_REQUIRED", 2);
      }
    }
    // The wait is written only after the report reached the parent: a report that fails to
    // publish leaves the previous wait (if any) open and untouched.
    let pendingHandoff: Parameters<typeof declareHandoff>[0] | null = null;
    if (awaitingKind !== undefined && isHandoffKind(awaitingKind)) {
      const parentSessionKey = findSlackThreadLifecycleByChildSession(session.sessionKey)?.parentSessionKey;
      if (!parentSessionKey) fail("This session has no parent session to wait for.");
      const now = Date.now();
      // The waits this child has open now, before the report goes out: a wait another report of this child opens while
      // this one is publishing is kept, and this report's wait is not written over it (#1529 review B1).
      const { listHandoffs } = await import("../../handoffs/store.js");
      const observedOpen = listHandoffs({ childSessionKey: session.sessionKey }).map((open) => open.id);
      pendingHandoff = {
        observedOpen,
        id: newHandoffId(),
        childSessionKey: session.sessionKey,
        parentSessionKey: parentSessionKey!,
        kind: awaitingKind,
        // With --pr the ref names the PR too, so the wait closes when the PR is merged or closed.
        ref: reviewTarget ? formatPullRequestHandoffRef(reviewTarget) : ref?.trim() || null,
        // A decision wait's reminder to the owner shows the question, not the report the parent reads.
        note: decisionSettled ? decisionHeadline(decisionSettled.text) : reportText.split("\n")[0]?.trim() || null,
        callerContextId: getContext({ localOnly: true })?.contextId ?? null,
        now,
      };
      const preview: Handoff = {
        id: pendingHandoff.id!,
        childSessionKey: session.sessionKey,
        parentSessionKey: parentSessionKey!,
        kind: awaitingKind,
        ref: pendingHandoff.ref ?? null,
        note: null,
        callerContextId: null,
        status: "open",
        createdAt: now,
        parentNudgedAt: null,
        ownerEscalatedAt: null,
        acknowledgedAt: null,
        ackReason: null,
        decisionId: null,
      };
      reportText = `${reportText}\nAguarda o pai: ${describeHandoff(preview, sessionDisplayName(session.sessionKey), now).replace(/^- /, "")}`;
    }
    // A review of a PR whose head is this SHA, with its gate green, is opened by the runtime itself. It runs
    // before the report so the parent reads that it was dispatched and does not dispatch a second one. It never
    // fails the report: a review it could not open stays an ordinary wait on the parent.
    const candidate =
      reviewTarget && awaitingKind === "review" ? await this.dispatchReview(session, reviewTarget, message) : undefined;
    let reviewDispatch = candidate ? getDb().transaction(() => currentReviewPair(candidate))() : undefined;
    // A PR that already ended before this wait existed sent its merged/closed event to nobody: read it once
    // and record the wait already closed. A failed read leaves the wait open, as before.
    const prClosure =
      reviewTarget &&
      pendingHandoff &&
      reviewDispatch?.status !== "dispatched" &&
      pullRequestFollowedHere(dbListTriggers(), reviewTarget)
        ? await readPullClosure(reviewTarget, reviewGithubRead()).catch((error) => {
            logger.child("cli:sessions").debug("PR state not read when declaring a wait; the wait opens", {
              error: error instanceof Error ? error.message : String(error),
            });
            return null;
          })
        : null;
    if (prClosure) {
      reportText = `${reportText}\nA PR ${reviewTarget!.repo}#${reviewTarget!.pr} já está ${prClosure.merged ? "mergeada" : "fechada"}: a espera nasce fechada.`;
    }
    if (reviewDispatch?.status === "dispatched" && reviewDispatch.replayed) {
      // A repeat report on the same head: the review exists already and no gate was read now, so the
      // parent is told it is the same review, not shown a second dispatch with a gate it never had.
      reportText = `${reportText}\nRevisão deste head já tinha sido aberta pelo runtime: ${reviewDispatch.requestId} (${reviewDispatch.provider}/${reviewDispatch.model}); nada novo despachado.`;
    } else if (reviewDispatch?.status === "dispatched" && reviewDispatch.lenses) {
      const parts = reviewDispatch.lenses.map(
        (entry) =>
          `${entry.lens === "security" ? "segurança" : "correção e spec"}: ${entry.requestId} (${entry.provider}/${entry.model})`,
      );
      reportText = `${reportText}\nRisco ALTO (${(reviewDispatch.riskReasons ?? []).slice(0, 3).join("; ")}): duas revisões despachadas pelo runtime no mesmo SHA, ${parts.join(" e ")}, ${reviewDispatch.gate.name} ${reviewDispatch.gate.checkRunId} success.`;
    } else if (reviewDispatch?.status === "dispatched") {
      reportText = `${reportText}\nRevisão despachada pelo runtime: ${reviewDispatch.requestId} (${reviewDispatch.provider}/${reviewDispatch.model}), ${reviewDispatch.gate.name} ${reviewDispatch.gate.checkRunId} success.`;
    } else if (reviewDispatch?.status === "partial") {
      const queued = reviewDispatch.lenses.map((l) => l.lens + " " + l.requestId).join(", ");
      reportText += `\nRevisão parcial. ${queued ? "Enfileirada " + queued + ". " : ""}${reviewDispatch.uncertain.length ? "Publicação incerta de " + reviewDispatch.uncertain.join(", ") + ". Confira a chave antes de repetir. " : ""}${reviewDispatch.pending.length ? "Pendente " + reviewDispatch.pending.join(", ") + ". " : ""}Use o mesmo SHA após a retomada.`;
    } else if (reviewDispatch) {
      reportText = `${reportText}\nRevisão não despachada pelo runtime: ${reviewDispatch.reason}.`;
    }
    if (reviewDispatch?.status === "dispatched" && reviewDispatch.runtimeNote) {
      reportText = `${reportText}\nRevisor no padrão Claude: ${reviewDispatch.runtimeNote}.`;
    }
    try {
      result = await reportSlackThreadProgress(session, reportText, undefined, { awaiting: Boolean(awaitingKind) });
    } catch (error) {
      rethrowSlackThreadError(error);
    }
    // The report is out: a failed write of the wait must not turn into an error that makes the caller send it
    // again. It is returned instead, and the parent still has the report text.
    let handoffError: string | undefined;
    let decisionError: string | undefined;
    let waitPending = pendingHandoff;
    if (waitPending?.kind === "decision") {
      // A decision wait records its question as a decision, so the answer is recorded (not just a message) and
      // closes the wait. Question and wait are written in one transaction (#1529 review B1): a report that a newer
      // report of this thread overtook changes neither the newer wait nor its decision.
      try {
        // The question is the short one resolved above, never the report: the report is the parent's context.
        handoff = await recordDecisionWait({ ...waitPending, now: waitPending.now ?? Date.now() }, decisionSettled!);
        waitPending = null;
      } catch (error) {
        if (error instanceof DecisionWaitNotRecorded) {
          handoffError = error.message;
          waitPending = null;
        } else if (isDecisionOwnerRefusal(error)) {
          // The owner rule refused at the write (it passed before publishing): no wait replaces the open one, which
          // keeps its decision; the report is out and says so (#1604 review B2).
          decisionError = redactText(error instanceof Error ? error.message : String(error)).value;
          handoffError = "the decision has no owner to go to.";
          waitPending = null;
        } else {
          // A decision that cannot be recorded leaves an ordinary wait, as before.
          logger.child("cli:sessions").warn("Decision wait not recorded as a decision; the wait opens without one", {
            error: error instanceof Error ? error.message : String(error),
          });
          decisionError = redactText(error instanceof Error ? error.message : String(error)).value;
        }
      }
    }
    if (waitPending) {
      try {
        // A dispatched review leaves nothing for the parent: the wait is recorded already closed, so observers
        // never see a wait that did not exist.
        handoff = await declareHandoff({
          ...waitPending,
          ...(candidate?.status === "dispatched"
            ? {
                closedReason: () => {
                  reviewDispatch = currentReviewPair(candidate);
                  return reviewDispatch.status === "dispatched"
                    ? `review dispatched: ${reviewDispatch.requestId}`
                    : null;
                },
              }
            : prClosure
              ? { closedReason: prClosure.merged ? "PR merged" : "PR closed" }
              : {}),
        });
      } catch (error) {
        handoffError = error instanceof Error ? error.message : String(error);
      }
    }
    const payload = {
      status: "published" as const,
      actionId: "thread.report" as const,
      requestId: result.record.requestId,
      messageId: result.messageId,
      parentSession: {
        sessionKey: result.record.parentSessionKey,
        sessionName: result.record.parentSessionName,
      },
      ...(handoff
        ? {
            handoff: {
              id: handoff.id,
              kind: handoff.kind,
              ref: handoff.ref,
              status: handoff.status,
              ...(handoff.decisionId ? { decisionId: handoff.decisionId } : {}),
            },
          }
        : {}),
      ...(handoffError ? { handoffError } : {}),
      ...(decisionError ? { decisionError } : {}),
      ...(reviewDispatch ? { reviewDispatch } : {}),
    };
    if (asJson) printJson(payload);
    else {
      console.log(`Reported to ${result.record.parentSessionName}`);
      if (handoffError) console.log(`The wait was not recorded: ${handoffError}`);
      // "Ordinary wait" only when a wait was actually opened without its decision (#1604 review N2).
      if (decisionError)
        console.log(
          handoff && !handoff.decisionId
            ? `The decision was not recorded (ordinary wait): ${decisionError}`
            : `The decision was not recorded: ${decisionError}`,
        );
      else if (handoff?.decisionId) console.log(`Decision ${handoff.decisionId}: answer with ravi decisions answer`);
    }
    return payload;
  }

  /** Opens the independent review of `target` when the guards hold; returns what happened, never throws. */
  private async dispatchReview(
    session: SessionEntry,
    target: ReviewTarget,
    note: string,
  ): Promise<ReviewDispatchResult> {
    if (isWorkPaused(session.sessionKey)) return { status: "skipped", reason: "work paused" };
    if (!reviewAutoDispatchEnabled()) return { status: "skipped", reason: "auto-dispatch is off" };
    // Opening the reviewer is a thread creation: the caller needs that authority, not only the right to report.
    if (getContext()?.context) {
      const access = enforceCliCommandAccess({
        group: "sessions",
        command: "create-thread",
        access: { kind: "mutate", resource: "sessions", action: "create-thread", risk: "medium" },
        input: {},
        source: "tool",
      });
      if (!access.allowed) return { status: "skipped", reason: "this session may not create threads" };
    }
    try {
      // One review per PR head: a repeat (another note, a gate rerun) returns the review already opened
      // instead of comparing a rebuilt brief against the first one.
      // Only a PR this thread published (and so follows) can be reviewed by the runtime's GitHub credential.
      if (!followsPullRequest(dbListTriggers(), target, { sessionKey: session.sessionKey, name: session.name })) {
        return {
          status: "skipped",
          reason: `this thread does not follow ${target.repo}#${target.pr} (publish it from here with ravi pr publish)`,
        };
      }
      const key = reviewThreadKey(target);
      // A review the runtime reopened on the fallback runtime stands in for the original that never answered.
      const effectiveRow = (row: ReturnType<typeof getSlackThreadLifecycle>) =>
        row
          ? (getSlackThreadLifecycle(
              slackThreadRequestIdForKey(
                slackThreadParentSessionKey(session.sessionKey),
                reviewFallbackKey(row.requestId),
              ),
            ) ?? row)
          : row;
      const reconcileRoot = async (row: ReviewRow, originalKey: string) => {
        const replay = replayedReviewDecision(row.status);
        if (!replay.usable) return replay;
        const receipt = reviewRootReceipt(row);
        if (receipt === "suppressed") return { usable: false as const, reason: "review publication was suppressed" };
        if (receipt) return replay;
        // Recover through the authorized creation path and original stable key.
        const parent = slackThreadParentSessionKey(session.sessionKey);
        const originalId = slackThreadRequestIdForKey(parent, originalKey);
        const stableKey = row.requestId === originalId ? originalKey : reviewFallbackKey(originalId);
        if (
          !row.initialPrompt ||
          row.requestId !== slackThreadRequestIdForKey(parent, stableKey) ||
          row.initiatorSessionKey !== session.sessionKey
        )
          return { usable: false as const, reason: "missing review root receipt" };
        const evidence = await readReviewEvidence(target, reviewGithubRead());
        const gate = decideReviewDispatch(target, evidence);
        if (!gate.dispatch) return { usable: false as const, reason: gate.reason };
        const current = getSlackThreadLifecycle(row.requestId);
        if (
          !current ||
          current.status !== "queued" ||
          isWorkPaused(session.sessionKey) ||
          isWorkPaused(current.parentSessionKey)
        )
          return { usable: false as const, reason: "review changed or paused during reconciliation" };
        if (!reviewRootReceipt(current)) {
          await this.queueThread({
            message: row.initialPrompt,
            model: row.modelOverride,
            provider: row.providerOverride,
            effort: row.effortOverride,
            thinking: row.thinkingLevel,
            sessionOverride: session.sessionKey,
            idempotencyKey: stableKey,
            childAgent: row.childAgentId,
            cleanContext: row.workspaceInstructions === "skip",
            childAgentCeiling: row.childAgentCeiling,
          });
        }
        const saved = getSlackThreadLifecycle(row.requestId);
        const accepted = saved && reviewRootReceipt(saved);
        return saved && accepted && accepted !== "suppressed"
          ? replayedReviewDecision(saved.status)
          : { usable: false as const, reason: "review root not accepted by outbox" };
      };
      const existing = effectiveRow(
        getSlackThreadLifecycle(slackThreadRequestIdForKey(slackThreadParentSessionKey(session.sessionKey), key)),
      );
      if (existing) {
        const replay = await reconcileRoot(existing, key);
        if (!replay.usable) return { status: "skipped", reason: replay.reason };
        return {
          status: "dispatched",
          requestId: existing.requestId,
          replayed: true,
          provider: existing.providerOverride ?? "claude",
          model: existing.modelOverride ?? "unknown",
          // One meaning for both answers: this call's root message was not accepted by the outbox. A replay
          // publishes nothing, so nothing of it is pending.
          publishPending: false,
          gate: { name: reviewGateCheckName(), checkRunId: null, completedAt: null },
        };
      }
      // A high-risk PR has one review per lens. When both already exist for this head (the same report sent again),
      // it is the same review: nothing is read and nothing is opened.
      const parentKey = slackThreadParentSessionKey(session.sessionKey);
      const lensRows = REVIEW_LENSES.map((lens) => ({
        lens,
        row: effectiveRow(
          getSlackThreadLifecycle(slackThreadRequestIdForKey(parentKey, reviewThreadKey(target, lens))),
        ),
      }));
      const confirmed = new Set<ReviewLens>();
      const lenses: Array<{
        lens: ReviewLens;
        requestId: string;
        replayed: boolean;
        provider: string;
        model: string;
        publishPending: boolean;
      }> = [];
      const incomplete = (reason: string, uncertain: ReviewLens[] = []) => {
        const receipts = lenses.map(({ lens, requestId }) => ({ lens, requestId }));
        for (const { lens, row } of lensRows) {
          if (row && confirmed.has(lens) && !receipts.some((sent) => sent.lens === lens))
            receipts.push({ lens, requestId: row.requestId });
        }
        if (!receipts.length && !uncertain.length) return { status: "skipped" as const, reason };
        return {
          status: "partial" as const,
          reason,
          lenses: receipts,
          uncertain,
          pending: lensRows
            .map((row) => row.lens)
            .filter((lens) => !receipts.some((sent) => sent.lens === lens) && !uncertain.includes(lens)),
        };
      };
      const uncertain: ReviewLens[] = [];
      let replayFailure: string | undefined;
      for (const { lens, row } of lensRows) {
        if (!row) continue;
        try {
          const result = await reconcileRoot(row, reviewThreadKey(target, lens));
          if (result.usable) confirmed.add(lens);
          else replayFailure = result.reason;
        } catch (error) {
          logger.child("cli:sessions").warn("Cannot establish review publication", { lens, error });
          uncertain.push(lens);
          replayFailure = "publication uncertain";
        }
      }
      if (replayFailure) return incomplete(replayFailure, uncertain);
      if (confirmed.size === lensRows.length) {
        const first = lensRows[0]!.row!;
        return {
          status: "dispatched",
          requestId: first.requestId,
          replayed: true,
          provider: first.providerOverride ?? "claude",
          model: first.modelOverride ?? "unknown",
          publishPending: false,
          gate: { name: reviewGateCheckName(), checkRunId: null, completedAt: null },
          lenses: lensRows.map((entry) => ({
            lens: entry.lens,
            requestId: entry.row!.requestId,
            replayed: true,
            provider: entry.row!.providerOverride ?? "claude",
            model: entry.row!.modelOverride ?? "unknown",
            publishPending: false,
          })),
        };
      }
      let evidence: Awaited<ReturnType<typeof readReviewEvidence>>;
      try {
        evidence = await readReviewEvidence(target, reviewGithubRead());
      } catch (error) {
        return incomplete(error instanceof Error ? error.message : String(error));
      }
      const decision = decideReviewDispatch(target, evidence);
      if (!decision.dispatch) return incomplete(decision.reason);
      const gate = evidence.gate!;
      const author = resolveSessionRuntimeOptions(session);
      // A runtime default is not the author's model: nothing says which model actually wrote the change.
      const authorModel = author.model.source === "runtime_default" ? null : author.model.value;
      // A PR that touches permissions, credentials, approvals, context, hooks, the network edge or signing, or that
      // removes a check, is read through two lenses by two reviewers on the same SHA. A file list that cannot be
      // read counts as high: the cost is one more review, the alternative is to review the riskiest change once.
      const reviewConfig = readReviewRuntimeConfig();
      const reviewHealth =
        reviewConfig.provider && reviewConfig.provider !== "claude" ? readReviewHealth(reviewConfig.provider) : null;
      const runtimeNotes = new Set<string>();
      const risk = await readReviewRisk(target, reviewGithubRead()).catch((error) => ({
        level: "high" as const,
        reasons: [`file list not read (${error instanceof Error ? error.message : String(error)}); both lenses open`],
      }));
      if (risk.level === "high" || confirmed.size) {
        if (!authorModel) return incomplete("the author's model is unknown, so another model cannot be chosen");
        for (const entry of lensRows) {
          if (entry.row) {
            const replay = replayedReviewDecision(entry.row.status);
            if (!replay.usable) return incomplete(replay.reason);
            lenses.push({
              lens: entry.lens,
              requestId: entry.row.requestId,
              replayed: true,
              provider: entry.row.providerOverride ?? "claude",
              model: entry.row.modelOverride ?? "unknown",
              publishPending: false,
            });
            continue;
          }
          const lensReviewer = pickConfiguredReviewerRuntime({
            author: { provider: author.provider.value, model: authorModel },
            lens: entry.lens,
            config: reviewConfig,
            health: reviewHealth,
            now: Date.now(),
          });
          if (!lensReviewer) return incomplete("the author's model is unknown, so another model cannot be chosen");
          if (isWorkPaused(session.sessionKey)) return incomplete("work paused");
          let queuedLens;
          try {
            queuedLens = await this.queueThread({
              message: buildReviewerBrief({
                target,
                gate,
                authorSessionName: sessionDisplayName(session.sessionKey),
                authorModel,
                note: decodeLiteralLineBreaks(note).split("\n")[0]?.trim() || null,
                lens: entry.lens,
              }),
              model: lensReviewer.model,
              provider: lensReviewer.provider,
              effort: lensReviewer.effort,
              sessionOverride: session.sessionKey,
              idempotencyKey: reviewThreadKey(target, entry.lens),
              ...reviewerThreadOptions(),
            });
          } catch (error) {
            logger.child("cli:sessions").warn("Review queue outcome unknown", { lens: entry.lens, error });
            return incomplete("publication uncertain", [entry.lens]);
          }
          if (!queuedLens) return incomplete("the review thread could not be queued");
          lenses.push({
            lens: entry.lens,
            requestId: queuedLens.payload.requestId,
            replayed: queuedLens.payload.replayed,
            provider: lensReviewer.provider,
            model: lensReviewer.model,
            publishPending: queuedLens.payload.publishPending,
          });
          if (lensReviewer.reason) runtimeNotes.add(lensReviewer.reason);
        }
        const first = lenses[0]!;
        return {
          status: "dispatched",
          requestId: first.requestId,
          replayed: lenses.every((entry) => entry.replayed),
          provider: first.provider,
          model: first.model,
          publishPending: lenses.some((entry) => entry.publishPending),
          gate: { name: gate.name, checkRunId: gate.checkRunId, completedAt: gate.completedAt },
          lenses,
          riskReasons: risk.reasons,
          ...(runtimeNotes.size ? { runtimeNote: [...runtimeNotes].join("; ") } : {}),
        };
      }
      const reviewer = pickConfiguredReviewerRuntime({
        author: { provider: author.provider.value, model: authorModel },
        config: reviewConfig,
        health: reviewHealth,
        now: Date.now(),
      });
      if (!reviewer)
        return { status: "skipped", reason: "the author's model is unknown, so another model cannot be chosen" };
      if (isWorkPaused(session.sessionKey)) return { status: "skipped", reason: "work paused" };
      const queued = await this.queueThread({
        message: buildReviewerBrief({
          target,
          gate,
          authorSessionName: sessionDisplayName(session.sessionKey),
          authorModel,
          note: decodeLiteralLineBreaks(note).split("\n")[0]?.trim() || null,
        }),
        model: reviewer.model,
        provider: reviewer.provider,
        effort: reviewer.effort,
        // From the author's session, whatever session runs this command (`report --session`).
        sessionOverride: session.sessionKey,
        idempotencyKey: key,
        ...reviewerThreadOptions(),
      });
      if (!queued) return { status: "skipped", reason: "the review thread could not be queued" };
      return {
        status: "dispatched",
        requestId: queued.payload.requestId,
        replayed: queued.payload.replayed,
        provider: reviewer.provider,
        model: reviewer.model,
        publishPending: queued.payload.publishPending,
        gate: { name: gate.name, checkRunId: gate.checkRunId, completedAt: gate.completedAt },
        ...(reviewer.reason ? { runtimeNote: reviewer.reason } : {}),
      };
    } catch (error) {
      return { status: "skipped", reason: error instanceof Error ? error.message : String(error) };
    }
  }

  @Command({
    name: "handoffs",
    description: "List what threads are waiting for their parent session to do (open handoffs)",
  })
  @CommandAccess({
    kind: "read",
    resource: "sessions",
    action: "handoffs",
    risk: "low",
  })
  async handoffs(
    @Option({
      flags: "--session <nameOrKey>",
      description: "Only handoffs waiting on this parent session (defaults to all)",
    })
    sessionOverride?: string,
    @Option({ flags: "--json", description: "Print raw JSON result" })
    asJson?: boolean,
    @Option({
      flags: "--all",
      description:
        "Also list closed handoffs (acknowledged, superseded, expired), newest 100, to audit how each wait ended",
    })
    includeClosed?: boolean,
    @Option({
      flags: "--audit",
      description:
        "Read the PR of each open wait (at most 30 PRs within 20 s) and report the waits that outlived it: PR merged or closed, or a head the PR no longer has. Reads only and closes nothing: the parent closes a wait (handoff-ack); the reconciler closes only a review or merge wait whose PR ended",
    })
    audit?: boolean,
  ) {
    let parentSessionKey: string | undefined;
    if (sessionOverride?.trim()) {
      const parent = this.resolveTarget(sessionOverride.trim());
      if (!parent) return;
      parentSessionKey = parent.sessionKey;
    }
    const scopeCtx = getScopeContext();
    const now = Date.now();
    // Scope first, then the cap: rows the caller cannot see must not use up its history.
    const visible = (
      includeClosed ? listHandoffs({ parentSessionKey, includeClosed: true }) : listOpenHandoffs(parentSessionKey)
    ).filter((handoff) => {
      if (!isScopeEnforced(scopeCtx)) return true;
      const parent = getSession(handoff.parentSessionKey);
      return parent ? canAccessSession(scopeCtx, sessionActionRef(parent)) : false;
    });
    const handoffs = includeClosed ? visible.slice(-100) : visible;
    const payload = {
      handoffs: handoffs.map((handoff) => ({
        id: handoff.id,
        thread: { sessionKey: handoff.childSessionKey, sessionName: sessionDisplayName(handoff.childSessionKey) },
        parentSession: {
          sessionKey: handoff.parentSessionKey,
          sessionName: sessionDisplayName(handoff.parentSessionKey),
        },
        kind: handoff.kind,
        ref: handoff.ref,
        note: handoff.note,
        since: handoff.createdAt,
        ageMin: Math.max(0, Math.floor((now - handoff.createdAt) / 60_000)),
        parentNudgedAt: handoff.parentNudgedAt,
        ownerEscalatedAt: handoff.ownerEscalatedAt,
        status: handoff.status,
        acknowledgedAt: handoff.acknowledgedAt,
        ackReason: handoff.ackReason,
        decisionId: handoff.decisionId ?? null,
      })),
    };
    let auditResult: z.infer<typeof sessionHandoffsReturnSchema>["audit"];
    if (audit) {
      const { auditHandoffPullRequests } = await import("../../handoffs/audit.js");
      const { readPullLifecycle, reviewGithubRead } = await import("../../handoffs/review-dispatch.js");
      const read = reviewGithubRead();
      // Every open wait the caller can see, before the 100-row cut of the history listing (review of #1435, B5).
      const result = await auditHandoffPullRequests(
        visible.filter((handoff) => handoff.status === "open"),
        (target) => readPullLifecycle(target, read),
      );
      const count = (verdict: string) => result.findings.filter((finding) => finding.verdict === verdict).length;
      auditResult = {
        prsRead: result.prsRead,
        readFailures: result.readFailures,
        counts: {
          live: count("live"),
          prEnded: count("pr-ended"),
          headMoved: count("head-moved"),
          untied: count("untied"),
          unread: count("unread"),
        },
        findings: result.findings,
      };
    }
    const output = auditResult ? { ...payload, audit: auditResult } : payload;
    if (asJson) printJson(output);
    else if (handoffs.length === 0) console.log(includeClosed ? "No handoffs" : "No open handoffs");
    else
      for (const handoff of handoffs) {
        const line = describeHandoff(handoff, sessionDisplayName(handoff.childSessionKey), now);
        console.log(handoff.status === "open" ? line : `${line} — ${handoff.status}: ${handoff.ackReason ?? ""}`);
      }
    if (auditResult && !asJson) {
      const { counts } = auditResult;
      console.log(
        `Auditoria: ${counts.live} viva(s), ${counts.prEnded} com a PR encerrada, ${counts.headMoved} em head antigo, ` +
          `${counts.untied} sem PR identificável, ${counts.unread} sem leitura (${auditResult.prsRead} PR lidas de no máximo 30, ` +
          `${auditResult.readFailures} falha(s) de leitura).`,
      );
      // Every finding with something to act on is printed: an untied wait with a reason carries the command
      // that ties it (review of #1435, B9).
      for (const finding of auditResult.findings)
        if (finding.verdict !== "live")
          console.log(
            `- ${finding.handoffId} ${finding.pr ?? ""} ${finding.verdict}${finding.reason ? `: ${finding.reason}` : ""}`,
          );
    }
    return output;
  }

  /**
   * Opens the thread of a review the runtime reopens on the fallback runtime (no command: the daemon's review
   * liveness rule calls it). Same machinery as `create-thread`, from the author's session, with a key that makes
   * the reopening happen once however many ticks see the failure.
   */
  async openReviewFallbackThread(input: {
    authorSessionKey: string;
    message: string;
    provider: string;
    model: string;
    effort: string;
    idempotencyKey: string;
    /** The original review's own origin: the reopened review never has more authority than the one it replaces. */
    initiatorContextId?: string;
    requestedBy?: string;
    /**
     * The agent the replaced review ran as. The daemon reopens it without the author's scope, so the choice is not
     * made again: the same agent, or a clean context when the replaced one had none.
     */
    childAgent?: string;
    /** The replaced review's ceiling: the reopened one never holds a grant the reviewer gained since. */
    childAgentCeiling?: ContextCapability[];
  }): Promise<{ requestId: string } | null> {
    const queued = await this.queueThread({
      initiatorContextId: input.initiatorContextId,
      requestedBy: input.requestedBy,
      message: input.message,
      provider: input.provider,
      model: input.model,
      effort: input.effort,
      sessionOverride: input.authorSessionKey,
      idempotencyKey: input.idempotencyKey,
      ...(input.childAgent?.trim()
        ? { childAgent: input.childAgent.trim(), childAgentCeiling: input.childAgentCeiling ?? [] }
        : { cleanContext: true }),
    });
    return queued ? { requestId: queued.payload.requestId } : null;
  }

  @Command({
    name: "handoff-ack",
    description: "Mark a thread's open handoff as handled by the parent (for actions that do not message the thread)",
  })
  @CommandAccess({
    kind: "mutate",
    resource: "sessions",
    action: "handoff-ack",
    risk: "low",
  })
  async handoffAck(
    @Arg("handoff", { description: "Handoff id (see ravi sessions handoffs)" })
    handoffId: string,
    @Option({ flags: "--reason <text>", description: "What the parent did (for example: review dispatched)" })
    reason?: string,
    @Option({ flags: "--json", description: "Print raw JSON result" })
    asJson?: boolean,
    @Option({
      flags: "--redundant-with <decision>",
      description:
        "Close a decision wait whose question another decision of the same thread already carries (open or answered). Nothing is answered and nothing reaches the thread; the reason recorded is fixed, so --reason is refused with it",
    })
    redundantWith?: string,
  ) {
    const id = handoffId.trim();
    if (!id) throw new CliExpectedError("Handoff id is required", "USAGE_ERROR", 2);
    if (redundantWith !== undefined && reason !== undefined)
      throw new CliExpectedError(
        "--redundant-with records a fixed reason; do not pass --reason with it",
        "USAGE_ERROR",
        2,
      );
    if (redundantWith !== undefined && !redundantWith.trim())
      throw new CliExpectedError("--redundant-with needs a decision id", "USAGE_ERROR", 2);
    const { getHandoff } = await import("../../handoffs/store.js");
    const existing = getHandoff(id);
    const scopeCtx = getScopeContext();
    const parent = existing ? getSession(existing.parentSessionKey) : null;
    if (
      !existing ||
      (isScopeEnforced(scopeCtx) && (!parent || !canModifySession(scopeCtx, sessionActionRef(parent))))
    ) {
      throw new CliExpectedError(`Handoff not found: ${id}`, "NOT_FOUND", 1);
    }
    // The wait is closed by the one it waits on: a thread cannot mark its own wait as handled.
    const callerCtx = getContext();
    const callerRef = callerCtx?.sessionKey?.trim() || callerCtx?.sessionName?.trim();
    const callerSession = callerRef ? resolveSession(callerRef) : null;
    if (callerSession && callerSession.sessionKey === existing.childSessionKey) {
      throw new CliExpectedError(
        "A thread cannot acknowledge its own handoff; the parent does, or the thread reports a new one",
        "HANDOFF_SELF_ACK",
        1,
      );
    }
    const other = redundantWith?.trim();
    const acked = await asCliErrorAsync(() =>
      acknowledgeHandoffById(
        id,
        other ? `redundant with ${other}` : reason?.trim() || "acknowledged by parent",
        Date.now(),
        other
          ? {
              guard: (open) => {
                assertRedundantDecisionWait(open, other);
              },
              retirementDetail: { redundantWith: other },
            }
          : {},
      ),
    );
    const payload = {
      id,
      changed: acked !== null,
      status: acked ? acked.status : existing.status,
    };
    if (asJson) printJson(payload);
    else console.log(acked ? `Acknowledged ${id}` : `Already closed: ${id}`);
    return payload;
  }

  @Command({
    name: "thread-send",
    description: "Send new instructions to one of this session's Slack threads",
  })
  @CommandAccess({
    kind: "mutate",
    resource: "sessions",
    action: "thread-send",
    risk: "medium",
  })
  async threadSend(
    @Arg("thread", { description: "Thread session name, request id or Slack thread ts (see ravi sessions threads)" })
    thread: string,
    @Arg("message", { description: "Instructions for the thread session" })
    message: string,
    @Option({
      flags: "--session <nameOrKey>",
      description: "Explicit owning session (defaults to current session)",
    })
    sessionOverride?: string,
    @Option({ flags: "--json", description: "Print raw JSON result" })
    asJson?: boolean,
    @Option({
      flags: "--barrier <barrier>",
      description:
        "Delivery barrier: followup|steer|p0|p1|p2|p3 (default followup: queued behind the thread's current turn)",
    })
    barrier?: string,
    @Option({
      flags: "--steer",
      description: "Steer the thread's active turn after a safe tool barrier (a long turn may be aborted)",
    })
    steer?: boolean,
    @Option({
      flags: "--immediate",
      description: "Interrupt the thread's active turn now instead of queueing behind it",
    })
    immediate?: boolean,
    @Option({
      flags: "--continue",
      description:
        "The message continues this thread's own objective. Needed to send to a closed thread (it reopens) or one idle for 72 h; new work goes to a new thread (create-thread --from)",
    })
    continueThread?: boolean,
    @Option({
      flags: "--idempotency-key <key>",
      description:
        "Makes a repeated send safe: the same key for the same thread queues the instruction once (default: the message content, within 60 s)",
    })
    idempotencyKey?: string,
  ) {
    if (!message.trim()) {
      throw new CliExpectedError("Thread message is required", "USAGE_ERROR", 2);
    }
    // Queue behind the thread's turn unless the caller explicitly steers or interrupts it.
    const delivery = resolveDeliveryBarrierOptionWithDefault(barrier, "after_response", {
      steer: Boolean(steer),
      immediate: Boolean(immediate),
      op: "sessions thread-send",
      asJson,
    });
    const target = sessionOverride?.trim() || resolveCurrentSessionRef();
    if (!target) {
      fail(
        "No current session context found. Use ravi sessions thread-send inside a Slack session, or pass --session <name> outside one.",
      );
      return;
    }
    const session = this.resolveTarget(target);
    if (!session) return;
    const scopeCtx = getScopeContext();
    if (isScopeEnforced(scopeCtx) && !canModifySession(scopeCtx, sessionActionRef(session))) {
      fail(`Session not found: ${target}`);
      return;
    }
    let result: Awaited<ReturnType<typeof sendSlackThreadMessage>>;
    const sendStartedAt = Date.now();
    try {
      result = await sendSlackThreadMessage({
        parentSession: session,
        ref: thread,
        message: decodeLiteralLineBreaks(message),
        origin: getContext() ?? {},
        deliveryBarrier: delivery.barrier,
        deliveryBarrierSource: delivery.source,
        ...(continueThread ? { continueRequested: true } : {}),
        ...(idempotencyKey?.trim() ? { idempotencyKey } : {}),
        deadlineAt: sendStartedAt + THREAD_SEND_BUDGET_MS,
      });
    } catch (error) {
      if (isPromptPublishTimeout(error)) throw threadSendPublishTimeoutError(error);
      rethrowSlackThreadError(error);
    }
    if (result.record.childSessionKey) {
      await acknowledgeChildHandoffs(
        result.record.childSessionKey,
        "parent sent instructions",
        Date.now(),
        HANDOFF_KINDS_ANSWERED_BY_MESSAGE,
      );
    }
    // A message does not answer a recorded decision: say so, instead of letting its wait remind everyone later.
    const openDecisionWaits = result.record.childSessionKey
      ? listHandoffs({ childSessionKey: result.record.childSessionKey })
          .filter((h) => h.kind === "decision" && h.decisionId)
          .map((h) => ({ handoffId: h.id, decisionId: h.decisionId! }))
      : [];
    const payload = {
      status: "published" as const,
      actionId: "thread.send" as const,
      requestId: result.record.requestId,
      messageId: result.messageId,
      reopened: result.reopened,
      ...(typeof result.continued === "boolean" ? { continued: result.continued } : {}),
      thread: summarizeSlackThread(result.record),
      delivery: { barrier: delivery.barrier, barrierSource: delivery.source },
      receipt: {
        state: result.duplicate ? ("duplicate" as const) : ("queued" as const),
        messageId: result.messageId,
        deduplicatedBy: result.deduplicatedBy,
        idempotencyKey: idempotencyKey?.trim() || null,
        dedupeWindowSeconds: THREAD_SEND_DEDUPE_WINDOW_SECONDS,
        ...(result.confirmedAfterTimeout ? { confirmedAfterTimeout: true as const } : {}),
      },
      ...(openDecisionWaits.length ? { openDecisionWaits } : {}),
    };
    if (asJson) printJson(payload);
    else {
      const name = result.record.childSessionName ?? result.record.requestId;
      const explicitBarrier = delivery.source === "explicit" ? ` (${delivery.barrier})` : "";
      console.log(`Sent to ${name}${result.reopened ? " (reopened)" : ""}${explicitBarrier}`);
      console.log(
        result.duplicate
          ? `Receipt: duplicate. An identical send (same ${result.deduplicatedBy === "key" ? "--idempotency-key" : "message"}) already queued it within the last ${THREAD_SEND_DEDUPE_WINDOW_SECONDS} s; nothing new was queued. Message ${result.messageId}`
          : `Receipt: queued. Message ${result.messageId}. Repeating this exact command within ${THREAD_SEND_DEDUPE_WINDOW_SECONDS} s is safe: it reports duplicate instead of queueing it twice.`,
      );
      // The retry found it already in the stream: queued once, but from this send's lost attempt or an identical one.
      if (result.confirmedAfterTimeout)
        console.log(
          `The first attempt timed out and the retry found the instruction already queued: it is in the queue once, either from that attempt or from an identical send within the last ${THREAD_SEND_DEDUPE_WINDOW_SECONDS} s.`,
        );
      for (const wait of openDecisionWaits)
        console.log(
          `Decision ${wait.decisionId} is still open: a message does not answer it. Record the answer with ravi decisions answer ${wait.decisionId} --text "..." --execute`,
        );
    }
    return payload;
  }

  @Command({
    name: "thread-configure",
    description: "Configure runtime options for a Slack thread owned by this parent session",
    requiredAnyOfOptions: ["provider", "model", "effort", "thinking"],
  })
  @CommandAccess(THREAD_CONFIGURE_COMMAND_ACCESS)
  threadConfigure(
    @Arg("thread", { description: "Owned thread session name, key, request id or Slack thread ts" })
    thread: string,
    @Option({ flags: "--provider <provider>", description: "Runtime provider id, or clear to use the agent default" })
    provider?: string,
    @Option({ flags: "--model <model>", description: "Runtime model selector, or clear to remove the override" })
    model?: string,
    @Option({ flags: "--effort <level>", description: "Reasoning effort, or clear to remove the override" })
    effort?: string,
    @Option({
      flags: "--thinking <level>",
      description: "Thinking level (off|normal|verbose|clear); case-insensitive with surrounding whitespace ignored",
      schema: z
        .string()
        .regex(/^\s*(?:[oO][fF][fF]|[nN][oO][rR][mM][aA][lL]|[vV][eE][rR][bB][oO][sS][eE]|[cC][lL][eE][aA][rR])\s*$/)
        .optional(),
    })
    thinking?: string,
    @Option({ flags: "--session <nameOrKey>", description: "Explicit authorized parent (defaults to current session)" })
    sessionOverride?: string,
    @Option({ flags: "--json", description: "Print raw JSON result" })
    asJson?: boolean,
  ) {
    const target = sessionOverride?.trim() || resolveCurrentSessionRef();
    if (!target) {
      throw new CliExpectedError(
        "No current parent session found. Run inside the owning Slack session or pass --session <parent>.",
        "USAGE_ERROR",
        2,
      );
    }
    const session = this.resolveTarget(target);
    if (!session) return;
    const scopeCtx = getScopeContext();
    if (isScopeEnforced(scopeCtx) && !canModifySession(scopeCtx, sessionActionRef(session))) {
      failSessionNotFound("sessions thread-configure", target, asJson);
    }
    let payload: ReturnType<typeof configureSlackThreadRuntime>;
    try {
      payload = configureSlackThreadRuntime(
        { parentSession: session, ref: thread, provider, model, effort, thinking },
        assertSessionProviderSelectionAuthorized,
      );
    } catch (error) {
      rethrowSlackThreadError(error);
    }
    if (shouldReturnStructuredResult(asJson)) return returnStructuredResult(payload, asJson);
    console.log(
      `Runtime ${payload.changed ? "configured" : "unchanged"} for ${payload.thread.childSessionName ?? payload.thread.requestId}. Applies on the next turn.`,
    );
    return payload;
  }

  @Command({
    name: "delete-message",
    description: "Delete one of this session agent's own channel messages",
  })
  @CommandAccess({
    kind: "mutate",
    resource: "sessions",
    action: "delete-message",
    risk: "destructive",
    requiresConfirmation: true,
  })
  async deleteMessage(
    @Arg("sessionOrMessage", {
      description: "Session name/key, or message id when running inside a session",
    })
    sessionOrMessage: string,
    @Arg("messageRef", {
      description: "Canonical or provider message id",
      required: false,
    })
    messageRef?: string,
    @Option({ flags: "--json", description: "Print raw JSON result" })
    asJson?: boolean,
    @Option({
      flags: "--execute",
      description: "Actually delete the message; default is a dry-run that only shows the plan (exit 3)",
    })
    execute?: boolean,
  ) {
    const inferredSession = !messageRef?.trim();
    const target = messageRef?.trim() ? sessionOrMessage.trim() : resolveCurrentSessionRef();
    const ref = messageRef?.trim() || sessionOrMessage.trim();
    if (!target) {
      fail(
        "No current session context found. Use ravi sessions delete-message <message-id> --execute inside a session, or ravi sessions delete-message <session> <message-id> --execute outside one.",
      );
      return;
    }
    if (!ref) {
      fail("Message id is required");
      return;
    }

    const session = this.resolveTarget(target);
    if (!session) return;

    const scopeCtx = getScopeContext();
    const sessionRef = sessionActionRef(session);
    if (isScopeEnforced(scopeCtx) && !canModifySession(scopeCtx, sessionRef)) {
      failSessionNotFound("sessions delete-message", target, asJson);
    }

    const message = dbFindAgentChatMessageByRef({
      agentId: session.agentId,
      messageRef: ref,
      chatIds: sessionActionChatIds(session),
      originSessionKey: session.sessionKey,
    });
    if (!message) {
      contractFail(
        "sessions delete-message",
        "MESSAGE_NOT_FOUND",
        `Message not found or is not an own message for session: ${ref}`,
        {
          ...{
            asJson,
            details: { suggestedAction: `List recent own messages with: ravi sessions actions ${sessionRef} --json` },
          },
          diagnostic: errorDiagnostic(`Message not found or is not an own message for session: ${ref}`, {
            operation: "sessions delete-message",
          }),
        },
      );
    }

    if (execute !== true) {
      // Write brake (Manual v2 7.8): the provider deletion is irreversible, so
      // dry-run by default and exit 3 before any queue/provider call.
      contractDryRun(
        "sessions delete-message",
        {
          session: sessionRef,
          messageId: message.id,
          providerMessageId: message.providerMessageId ?? null,
          channel: message.channel,
        },
        { asJson },
      );
    }

    if (message.channel.toLowerCase() === "slack") {
      const slackProviderMessageId = resolveSlackActionProviderMessageId(message);
      if (!slackProviderMessageId) failUnresolvedSlackProviderMessageId("sessions delete-message", message, asJson);
      const queued = await queueSlackChatAction(session, message, {
        type: "chat_action",
        actionId: "message.delete",
        canonicalMessageId: message.id,
        providerMessageId: slackProviderMessageId,
      });
      const payload = {
        deleted: false,
        ...queued,
        session: {
          ref: sessionRef,
          sessionKey: session.sessionKey,
          sessionName: session.name ?? null,
          agentId: session.agentId,
        },
        message: serializeSessionActionMessage(session, message),
        hints: {
          actions: inferredSession ? buildCurrentSessionActionsCommand() : buildSessionActionsCommand(sessionRef),
        },
      };
      if (asJson) {
        printJson(payload);
        return payload;
      }
      console.log(`Queued deletion of message ${message.providerMessageId} for session ${sessionRef}`);
      return payload;
    }

    const reply = await requestReply<{
      success?: boolean;
      messageId?: string;
      canonicalMessageId?: string;
      deletedRecord?: unknown;
      target?: Record<string, unknown>;
    }>(
      MESSAGE_DELETE_TOPIC,
      {
        channel: message.channel,
        accountId: message.instanceId,
        chatId: message.rawChatId,
        messageId: message.providerMessageId,
        canonicalMessageId: message.id,
      },
      MESSAGE_DELETE_TIMEOUT_MS,
    );

    if (reply.success === false) {
      fail("Message delete failed");
      return;
    }

    const payload = {
      deleted: true,
      session: {
        ref: sessionRef,
        sessionKey: session.sessionKey,
        sessionName: session.name ?? null,
        agentId: session.agentId,
      },
      message: serializeSessionActionMessage(session, {
        ...message,
        deletedAt: Date.now(),
      }),
      reply,
      hints: {
        actions: inferredSession ? buildCurrentSessionActionsCommand() : buildSessionActionsCommand(sessionRef),
      },
    };

    if (asJson) {
      printJson(payload);
      return payload;
    }

    console.log(`Deleted message ${message.providerMessageId} for session ${sessionRef}`);
    console.log(
      `Actions: ${inferredSession ? buildCurrentSessionActionsCommand() : buildSessionActionsCommand(sessionRef)}`,
    );
    return payload;
  }

  @Command({
    name: "edit-message",
    description: "Edit one of this session agent's own text channel messages",
  })
  @CommandAccess({
    kind: "mutate",
    resource: "sessions",
    action: "edit-message",
    risk: "high",
    requiresConfirmation: true,
  })
  async editMessage(
    @Arg("sessionOrMessage", {
      description: "Session name/key, or message id when running inside a session",
    })
    sessionOrMessage: string,
    @Arg("messageOrText", {
      description: "Message id, or new text when running inside a session",
      required: false,
    })
    messageOrText?: string,
    @Arg("textArg", {
      description: "New text for explicit session mode",
      required: false,
    })
    textArg?: string,
    @Option({ flags: "--text <text>", description: "New text content" })
    textOption?: string,
    @Option({ flags: "--json", description: "Print raw JSON result" })
    asJson?: boolean,
    @Option({
      flags: "--execute",
      description: "Actually edit the message; default is a dry-run that only shows the plan (exit 3)",
    })
    execute?: boolean,
  ) {
    const explicitText = textOption !== undefined;
    const inferredSession = !textArg?.trim() && (!explicitText || !messageOrText?.trim());
    const target = inferredSession ? resolveCurrentSessionRef() : sessionOrMessage.trim();
    const ref = inferredSession ? sessionOrMessage.trim() : messageOrText?.trim();
    const nextText = (explicitText ? textOption : inferredSession ? messageOrText : textArg)?.trim();

    if (!target) {
      fail(
        'No current session context found. Use ravi sessions edit-message <message-id> "new text" --execute inside a session, or ravi sessions edit-message <session> <message-id> "new text" --execute outside one.',
      );
      return;
    }
    if (!ref) {
      fail("Message id is required");
      return;
    }
    if (!nextText) {
      fail("New text is required");
      return;
    }

    const session = this.resolveTarget(target);
    if (!session) return;

    const scopeCtx = getScopeContext();
    const sessionRef = sessionActionRef(session);
    if (isScopeEnforced(scopeCtx) && !canModifySession(scopeCtx, sessionRef)) {
      failSessionNotFound("sessions edit-message", target, asJson);
    }

    const message = dbFindAgentChatMessageByRef({
      agentId: session.agentId,
      messageRef: ref,
      chatIds: sessionActionChatIds(session),
      originSessionKey: session.sessionKey,
    });
    if (!message) {
      contractFail(
        "sessions edit-message",
        "MESSAGE_NOT_FOUND",
        `Message not found or is not an own message for session: ${ref}`,
        {
          ...{
            asJson,
            details: { suggestedAction: `List recent own messages with: ravi sessions actions ${sessionRef} --json` },
          },
          diagnostic: errorDiagnostic(`Message not found or is not an own message for session: ${ref}`, {
            operation: "sessions edit-message",
          }),
        },
      );
    }

    if (execute !== true) {
      // Write brake (Manual v2 7.8): rewriting a delivered message is a live
      // channel mutation, so dry-run by default and exit 3 before any call.
      contractDryRun(
        "sessions edit-message",
        {
          session: sessionRef,
          messageId: message.id,
          providerMessageIdPresent: Boolean(message.providerMessageId),
          channel: message.channel,
          newTextChars: nextText.length,
        },
        { asJson },
      );
    }

    if (message.channel.toLowerCase() === "slack") {
      const slackProviderMessageId = resolveSlackActionProviderMessageId(message);
      if (!slackProviderMessageId) failUnresolvedSlackProviderMessageId("sessions edit-message", message, asJson);
      const queued = await queueSlackChatAction(session, message, {
        type: "chat_action",
        actionId: "message.edit",
        canonicalMessageId: message.id,
        providerMessageId: slackProviderMessageId,
        text: nextText,
      });
      const payload = {
        edited: false,
        ...queued,
        session: {
          ref: sessionRef,
          sessionKey: session.sessionKey,
          sessionName: session.name ?? null,
          agentId: session.agentId,
        },
        message: serializeSessionActionMessage(session, message),
        pendingText: nextText,
        hints: {
          actions: inferredSession ? buildCurrentSessionActionsCommand() : buildSessionActionsCommand(sessionRef),
        },
      };
      if (asJson) {
        printJson(payload);
        return payload;
      }
      console.log(`Queued edit of message ${message.providerMessageId} for session ${sessionRef}`);
      return payload;
    }

    const reply = await requestReply<{
      success?: boolean;
      messageId?: string;
      canonicalMessageId?: string;
      editedRecord?: ChatMessageRecord | null;
      target?: Record<string, unknown>;
      error?: string;
    }>(
      MESSAGE_EDIT_TOPIC,
      {
        channel: message.channel,
        accountId: message.instanceId,
        chatId: message.rawChatId,
        messageId: message.providerMessageId,
        canonicalMessageId: message.id,
        text: nextText,
      },
      MESSAGE_EDIT_TIMEOUT_MS,
    );

    if (reply.success === false) {
      fail(`Message edit failed${reply.error ? `: ${reply.error}` : ""}`);
      return;
    }

    const editedMessage = reply.editedRecord ?? {
      ...message,
      content: { ...(message.content ?? {}), text: nextText },
      editedAt: Date.now(),
    };
    const payload = {
      edited: true,
      session: {
        ref: sessionRef,
        sessionKey: session.sessionKey,
        sessionName: session.name ?? null,
        agentId: session.agentId,
      },
      message: serializeSessionActionMessage(session, editedMessage),
      reply,
      hints: {
        actions: inferredSession ? buildCurrentSessionActionsCommand() : buildSessionActionsCommand(sessionRef),
      },
    };

    if (asJson) {
      printJson(payload);
      return payload;
    }

    console.log(`Edited message ${message.providerMessageId} for session ${sessionRef}`);
    console.log(
      `Actions: ${inferredSession ? buildCurrentSessionActionsCommand() : buildSessionActionsCommand(sessionRef)}`,
    );
    return payload;
  }

  @Command({
    name: "subscriptions",
    description: "List chats attached to a session",
  })
  @CommandAccess({
    kind: "read",
    resource: "sessions",
    action: "subscriptions",
    risk: "low",
  })
  subscriptions(
    @Arg("nameOrKey", { description: "Session name or key" }) nameOrKey: string,
    @Option({ flags: "--json", description: "Print raw JSON result" })
    asJson?: boolean,
  ) {
    const session = resolveSession(nameOrKey);
    const scopeCtx = getScopeContext();
    if (!session || (isScopeEnforced(scopeCtx) && !canAccessSession(scopeCtx, session.name ?? session.sessionKey))) {
      fail(`Session not found: ${nameOrKey}`);
      return;
    }
    const subs = listSessionSubscriptions(session.sessionKey);
    if (shouldReturnStructuredResult(asJson)) {
      const enriched = subs.map((s) => {
        const chat = dbGetChat(s.chatId);
        return {
          ...s,
          chat: chat
            ? {
                id: chat.id,
                title: chat.title,
                channel: chat.channel,
                instanceId: chat.instanceId,
              }
            : null,
        };
      });
      return returnStructuredResult(
        {
          sessionKey: session.sessionKey,
          sessionName: session.name,
          subscriptions: enriched,
        },
        asJson,
      );
    }
    if (subs.length === 0) {
      console.log(`No subscriptions for session ${session.name ?? session.sessionKey}`);
      return;
    }
    console.log(`Subscriptions for ${session.name ?? session.sessionKey}:`);
    for (const sub of subs) {
      const chat = dbGetChat(sub.chatId);
      const title = chat?.title ?? "(no title)";
      const channel = chat?.channel ?? "?";
      const outputMarker = sub.outputAttachedAt ? " output" : "";
      console.log(`  [${sub.role}${outputMarker}] ${sub.chatId} — ${title} (${channel})`);
    }
  }
}

declareCommandReturns(SessionCommands, {
  actions: commandEnvelopeReturnSchema,
  answer: commandEnvelopeReturnSchema,
  ask: commandEnvelopeReturnSchema,
  attach: commandEnvelopeReturnSchema,
  clone: sessionCloneReturnSchema,
  closeThread: sessionCloseThreadReturnSchema,
  createThread: sessionCreateThreadReturnSchema,
  delete: commandEnvelopeReturnSchema,
  deleteMessage: commandEnvelopeReturnSchema,
  detach: commandEnvelopeReturnSchema,
  editMessage: commandEnvelopeReturnSchema,
  execute: commandEnvelopeReturnSchema,
  extend: commandEnvelopeReturnSchema,
  goal: sessionGoalReturnSchema,
  info: commandEnvelopeReturnSchema,
  inform: commandEnvelopeReturnSchema,
  keep: commandEnvelopeReturnSchema,
  observe: sessionObserveReturnSchema,
  observing: sessionObservingReturnSchema,
  unobserve: sessionUnobserveReturnSchema,
  list: pagedItemsReturnSchema,
  prune: commandEnvelopeReturnSchema,
  read: sessionReadReturnSchema,
  recap: sessionRecapReturnSchema,
  report: sessionReportReturnSchema,
  handoffs: sessionHandoffsReturnSchema,
  handoffAck: sessionHandoffAckReturnSchema,
  rename: commandEnvelopeReturnSchema,
  reset: commandEnvelopeReturnSchema,
  send: sessionSendReturnSchema,
  setDisplay: commandEnvelopeReturnSchema,
  setProvider: sessionSetProviderReturnSchema,
  setModel: sessionSetModelReturnSchema,
  setEffort: sessionSetEffortReturnSchema,
  setThinking: commandEnvelopeReturnSchema,
  setTtl: commandEnvelopeReturnSchema,
  subscriptions: commandEnvelopeReturnSchema,
  threadConfigure: sessionThreadConfigureReturnSchema,
  threadSend: sessionThreadSendReturnSchema,
  threads: sessionThreadsReturnSchema,
  queue: sessionQueueReturnSchema,
  trace: commandEnvelopeReturnSchema,
  update: sessionRuntimeUpdateReturnSchema,
  visibility: commandEnvelopeReturnSchema,
});

function assertSessionProviderSelectionAuthorized(session: SessionEntry, providerOverride: string | null): void {
  const configuredAgent = getAgent(session.agentId) ?? loadRouterConfig().agents[session.agentId];
  let configuredProvider: string;
  try {
    configuredProvider = resolveAgentRuntimeDefaultProvider(configuredAgent ?? {});
  } catch (error) {
    logger.child("cli:sessions").warn("Could not resolve the default provider for session authorization", {
      diagnostic: errorDiagnostic(error, { operation: "session_provider_selection_authorization" }),
    });
    configuredProvider = configuredAgent?.provider ?? DEFAULT_RUNTIME_PROVIDER_ID;
  }
  if (
    providerOverride &&
    providerOverride !== session.runtimeProviderOverride &&
    providerOverride !== configuredProvider
  ) {
    assertAgentDefaultsWriteAuthorized(session.agentId, {
      message: `Permission denied: the runtime provider decides which tool gate applies to ${session.name ?? session.sessionKey} and needs the authority of 'ravi agents set'`,
      suggestedAction: "Ask an operator to set the provider",
    });
  }
}

/**
 * `--propagate` rewrites the agent's defaults and moves every sibling session,
 * so an agent turn needs the authority `ravi agents set` asks for, plus mutate
 * on that agent, not just the right to change its own session.
 */
function assertAgentDefaultsWriteAuthorized(
  agentId: string,
  denial = {
    message: `Permission denied: --propagate changes agent ${agentId}'s defaults and needs the authority of 'ravi agents set'`,
    suggestedAction: "Drop --propagate to change only this session, or ask an operator to run ravi agents set",
  },
): void {
  if (!getContext()?.context) return;
  const access = enforceCliCommandAccess({
    group: "agents",
    command: "set",
    access: { kind: "mutate", resource: "agents", action: "set", risk: "medium" },
    input: { id: agentId },
    source: "tool",
  });
  const scopeCtx = getScopeContext();
  if (!access.allowed || (isScopeEnforced(scopeCtx) && !canAccessResource(scopeCtx, agentId, "mutate"))) {
    throw new CliExpectedError(denial.message, "PERMISSION_DENIED", 1, denial.suggestedAction);
  }
}

function sessionTalksToChat(session: SessionEntry, channel: string, chatId: string): boolean {
  if (session.lastChannel === channel && session.lastTo === chatId) return true;
  return listSessionSubscriptions(session.sessionKey).some((subscription) => {
    const chat = dbGetChat(subscription.chatId);
    return chat?.channel === channel && chat.platformChatId === chatId;
  });
}

/**
 * `--thread` reads a thread's brief into the target session and appends the
 * prompt to it, so an agent turn needs the same authority as `ravi threads
 * brief` and `ravi threads comment` (and `create` when it may create one).
 */
function assertThreadHandoffAuthorized(mayCreate: boolean, asJson?: boolean): void {
  if (!getContext()?.context) return;
  const actions: Array<{ kind: "read" | "mutate"; action: string }> = [
    { kind: "read", action: "brief" },
    { kind: "mutate", action: "comment" },
    ...(mayCreate ? [{ kind: "mutate" as const, action: "create" }] : []),
  ];
  for (const { kind, action } of actions) {
    const access = enforceCliCommandAccess({
      group: "threads",
      command: action,
      access: { kind, resource: "threads", action, risk: kind === "read" ? "low" : "medium" },
      input: {},
      source: "tool",
    });
    if (!access.allowed) {
      contractFail("sessions send", "PERMISSION_DENIED", access.errorMessage, {
        ...{
          asJson,
          details: { ...(access.denialDetails ?? {}) },
        },
        diagnostic: errorDiagnostic(access.errorMessage, { operation: "sessions send" }),
      });
    }
  }
}

/** `set-provider --model` writes a model override too, so the caller needs the authority of `sessions set-model`. */
function assertSessionModelWriteAuthorized(nameOrKey: string): void {
  if (!getContext()?.context) return;
  const access = enforceCliCommandAccess({
    group: "sessions",
    command: "set-model",
    access: {
      kind: "mutate",
      resource: "sessions",
      action: "set-model",
      risk: "medium",
      consoleScope: "session",
      resourceId: "nameOrKey",
    },
    input: { nameOrKey },
    source: "tool",
  });
  if (!access.allowed) {
    throw new CliExpectedError(
      `Permission denied: --model changes the session model and needs the authority of 'ravi sessions set-model'`,
      "PERMISSION_DENIED",
      1,
      "Drop --model to change only the provider, or ask an operator to run ravi sessions set-model",
    );
  }
}

function assertModelValidForProvider(providerId: string | undefined, model: string, hint?: string): void {
  const result = validateRuntimeModelSelector(providerId ?? DEFAULT_RUNTIME_PROVIDER_ID, model);
  if (!result.ok) fail(`${result.error ?? `Invalid model: ${model}`}${hint ? ` ${hint}` : ""}`);
}

/**
 * An agent may attach a chat only when every session that already owns it
 * (its active subscription, the session that last replied to it) is one the
 * caller may modify, and every route naming it targets an agent the caller may
 * mutate. Otherwise attach would redirect another agent's conversation.
 */
function callerCanTakeChat(
  scopeCtx: ScopeContext,
  chat: NonNullable<ReturnType<typeof dbGetChat>>,
  targetSessionKey: string,
): boolean {
  const ownerKeys = new Set<string>();
  const subscription = findSessionByAttachedChat(chat.id);
  if (subscription) ownerKeys.add(subscription.sessionKey);
  const lastReplied = findSessionByChatId(chat.platformChatId);
  if (lastReplied) ownerKeys.add(lastReplied.sessionKey);
  ownerKeys.delete(targetSessionKey);
  for (const key of ownerKeys) {
    const owner = getSession(key);
    const ref = owner?.name ?? key;
    if (!canModifySession(scopeCtx, ref) && !canModifySession(scopeCtx, key)) return false;
  }

  const platformChatId = chat.platformChatId.trim().toLowerCase();
  const patterns = new Set([platformChatId, `group:${platformChatId}`]);
  for (const route of loadRouterConfig().routes) {
    if (!patterns.has(route.pattern.trim().toLowerCase())) continue;
    if (route.channel && route.channel !== chat.channel) continue;
    if (!canAccessResource(scopeCtx, route.agent, "mutate")) return false;
  }
  return true;
}

function resolveAttachChat(ref: string): ReturnType<typeof dbGetChat> {
  const direct = dbGetChat(ref);
  if (direct) return direct;
  return dbFindChatByRef({ ref });
}

/**
 * A routed Slack channel that has not received a message yet has no canonical
 * chat. Seed it with the identity the Slack inbound will use, so the first
 * message lands on the chat this attach created.
 */
function seedRoutedSlackChat(ref: string, sessionKey: string): ReturnType<typeof dbGetChat> {
  const seed = resolveRouteSeededSlackChat(loadRouterConfig(), ref);
  if (!seed) return null;
  return (
    dbFindChat({ channel: "slack", instanceId: seed.instanceId, platformChatId: seed.platformChatId }) ??
    dbUpsertChat({
      channel: "slack",
      instanceId: seed.instanceId,
      platformChatId: seed.platformChatId,
      chatType: seed.chatType,
      title: seed.platformChatId,
      rawProvenance: { source: "ravi.sessions.attach", sessionKey },
    })
  );
}

export interface NormalizedTranscriptMessage {
  role: "user" | "assistant";
  text: string;
  time: string;
  id?: number;
  createdAt?: string;
  source?: {
    agentId: string | null;
    channel: string | null;
    accountId: string | null;
    chatId: string | null;
    sourceMessageId: string | null;
  };
}

export function extractNormalizedTranscriptMessages(
  raw: string,
  runtimeProvider?: RuntimeProviderId,
): NormalizedTranscriptMessage[] {
  if (runtimeProvider === "codex") {
    const messages = extractCodexTranscriptMessages(raw);
    if (messages.length > 0) {
      return messages;
    }
  }

  return extractClaudeTranscriptMessages(raw);
}

function extractClaudeTranscriptMessages(raw: string): NormalizedTranscriptMessage[] {
  const lines = raw.trim().split("\n").filter(Boolean);
  const messages: NormalizedTranscriptMessage[] = [];

  for (const line of lines) {
    try {
      const entry = JSON.parse(line);

      if (entry.type === "user" && entry.message?.content) {
        const content =
          typeof entry.message.content === "string"
            ? entry.message.content
            : Array.isArray(entry.message.content)
              ? entry.message.content
                  .filter((p: { type: string }) => p.type === "text")
                  .map((p: { text?: string }) => p.text ?? "")
                  .join(" ")
              : "";
        if (!content.trim()) continue;
        messages.push({
          role: "user",
          text: content.trim(),
          time: toIsoTimestamp(entry.timestamp),
          ...(entry.timestamp ? { createdAt: toIsoTimestamp(entry.timestamp) } : {}),
        });
      } else if (entry.type === "assistant" && entry.message?.content) {
        const parts = entry.message.content as Array<{
          type: string;
          text?: string;
        }>;
        const text = parts
          .filter((p) => p.type === "text")
          .map((p) => p.text ?? "")
          .join(" ")
          .trim();
        if (!text || text === "@@SILENT@@") continue;
        messages.push({
          role: "assistant",
          text,
          time: toIsoTimestamp(entry.timestamp),
          ...(entry.timestamp ? { createdAt: toIsoTimestamp(entry.timestamp) } : {}),
        });
      }
    } catch {
      // skip malformed
    }
  }

  return messages;
}

function extractCodexTranscriptMessages(raw: string): NormalizedTranscriptMessage[] {
  const lines = raw.trim().split("\n").filter(Boolean);
  const messages: NormalizedTranscriptMessage[] = [];

  for (const line of lines) {
    try {
      const entry = JSON.parse(line) as {
        timestamp?: string;
        type?: string;
        payload?: { type?: string; message?: string };
      };

      if (entry.type !== "event_msg") {
        continue;
      }

      const payloadType = entry.payload?.type;
      const text = entry.payload?.message?.trim();
      if (!text || text === "@@SILENT@@") {
        continue;
      }

      if (payloadType === "user_message") {
        messages.push({
          role: "user",
          text,
          time: toIsoTimestamp(entry.timestamp),
          ...(entry.timestamp ? { createdAt: toIsoTimestamp(entry.timestamp) } : {}),
        });
      } else if (payloadType === "agent_message") {
        messages.push({
          role: "assistant",
          text,
          time: toIsoTimestamp(entry.timestamp),
          ...(entry.timestamp ? { createdAt: toIsoTimestamp(entry.timestamp) } : {}),
        });
      }
    } catch {
      // skip malformed
    }
  }

  return messages;
}

/** A decisions refusal keeps its code, exit code and suggested action through the sessions commands. */
function asCliError<T>(fn: () => T): T {
  try {
    return fn();
  } catch (error) {
    if (error instanceof DecisionError)
      throw new CliExpectedError(error.message, error.code, error.exitCode, error.suggestedAction);
    throw error;
  }
}

async function asCliErrorAsync<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof DecisionError)
      throw new CliExpectedError(error.message, error.code, error.exitCode, error.suggestedAction);
    throw error;
  }
}

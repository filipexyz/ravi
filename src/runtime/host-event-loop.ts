import { beginQuotaEpisode, finishQuotaEpisode } from "./credential-episode.js";
import { blockingPause } from "./work-pause.js";
import { fireAppToolAfterHooks } from "../apps/hooks/tool-after.js";
import { syncRuntimeSessionGoal } from "./session-goals.js";
import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  GeneratedMediaAllocationError,
  generatedMediaAllocations,
  type AllocatedGeneratedMedia,
} from "./generated-media-allocation.js";
import { calculateCost, prewarmPricingCatalog } from "../costs/pricing-catalog.js";
import { projectChannelRuntimeEvent } from "../channels/runtime-events.js";
import {
  getSlackAutomaticPendingReply,
  type SlackAutomaticPendingReply as AutomaticSlackReply,
} from "../channels/slack/automatic-pending-reply.js";
import { prepareSlackAutomaticTerminalManifest } from "../channels/slack/automatic-terminal-manifest.js";
import { renderSlackBackendOutput } from "../channels/slack/driver.js";
import { backfillProviderSessionId, getRecentHistory, saveMessage } from "../db.js";
import { executeWrite } from "../db/write-retry.js";
import { expectCronDelivery } from "../cron/run-db.js";
import type { CronDeliveryIssue } from "../cron/turn-outcome.js";
import { getDb } from "../router/router-db.js";
import { isCommentaryMetadata, isFinalAssistantMessage, type UtteranceClass } from "./utterance-class.js";
import { HEARTBEAT_OK } from "../heartbeat/index.js";
import { createGhCreationObserver } from "./gh-creation-result.js";
import { getToolSafety } from "../hooks/tool-safety.js";
import { nats } from "../nats.js";
import { isSilentTokenText, stripLeadingSilentMarker } from "../silent-token.js";
import {
  dbInsertCostEvent,
  deleteSession,
  getAnnounceCompaction,
  getAgent,
  getSession,
  resetSession,
  updateProviderSession,
  updateRuntimeProviderState,
  updateTokens,
  type AgentConfig,
  type SessionEntry,
} from "../router/index.js";
import { getSessionTraceBlob, getSessionTurn, listSessionEventsByTurn } from "../session-trace/session-trace-db.js";
import { recordRuntimeTraceEvent, recordTerminalTurnTrace } from "../session-trace/runtime-trace.js";
import { applyTaskSessionTtlForAgent, shouldRefreshTaskSessionTtlOnTurnComplete } from "../tasks/session-retention.js";
import { logger } from "../utils/logger.js";
import { resolveEffectiveSessionRuntime } from "./runtime-selection.js";
import { classifyVisibleAssistantUtterances } from "./assistant-transcript.js";
import { revokeAgentRuntimeContextsForSession } from "./context-registry.js";
import {
  buildRuntimeContextRecoveryPrompt,
  classifyRuntimeSessionRecoveryFailure,
  RUNTIME_CONTEXT_WINDOW_RECOVERY_REASON,
  RUNTIME_PROVIDER_SESSION_MISSING_RECOVERY_REASON,
  type RuntimeSessionRecoveryFailure,
} from "./context-window-recovery.js";
import { compactionAnnouncementForTurn } from "./compaction-announcement.js";
import { countCompactionEntry } from "./compaction-epoch.js";
import {
  buildInactivityRecoveryCheckpoint,
  inactivityRecoveryCompletionHasProgress,
} from "./inactivity-recovery-checkpoint.js";
import { piContextSaturationUserNotice, readPiContextSaturationNotice } from "./pi-context-saturation.js";
import { classifyRuntimeCredentialFailure, isAccountWindow } from "./credential-classifier.js";
import {
  decideProviderCapacityRetry,
  PROVIDER_CAPACITY_EXHAUSTED_MESSAGE,
  PROVIDER_CAPACITY_EXHAUSTED_REASON,
  PROVIDER_CAPACITY_MAX_ELAPSED_MS,
  PROVIDER_CAPACITY_UNSAFE_MESSAGE,
} from "./provider-capacity-retry.js";
import { explainRuntimeCredentialProviderFailure } from "./credential-secret-shape.js";
import { isRuntimeProviderLoginStub } from "./provider-login-stub.js";
import {
  reportRuntimeModelBrokerAttempt,
  type ModelBrokerAttemptFeedbackResult,
  type RuntimeModelBrokerEffectState,
} from "./model-broker.js";
import { createModelBroker } from "./model-broker-registry.js";
import { releaseRuntimeModelBrokerPlanForAdvance } from "./model-broker-planning.js";
import { mergeRuntimeCredentialSessionMetadata } from "./credential-resolver.js";
import { refreshRuntimeCredential } from "./credential-refresh.js";
import {
  completeRuntimeCredentialAttempt,
  recordRuntimeCredentialFailure,
  recordRuntimeCredentialSuccess,
} from "./credential-store.js";
import type { RuntimeCredentialFailureSignal } from "./credential-types.js";
import type { RuntimeProviderLimitRejection } from "./types.js";
import type { RuntimeCrashRecoveryCoordinator } from "./crash-recovery.js";
import { hasRuntimeTurnAttemptInputMutation, type RuntimeTurnAttemptTerminalStatus } from "./crash-recovery-store.js";
import { createQueuedRuntimeUserMessage, owedActiveRestartAtoms, withoutTriggerAuthority } from "./delivery-queue.js";
import { acknowledgeRestartHandoffs } from "./restart-handoff.js";
import {
  acknowledgeRuntimeRestartNotice,
  dropRuntimeRestartNotices,
  type RuntimeRestartNotices,
  runtimeEventAcknowledgesTurn,
} from "./restart-notice.js";
import {
  canRetainDirectInterruptedRequest,
  captureDirectInterruptedRequest,
  mayProjectDirectInterruptedRequest,
} from "./direct-interrupted-retention.js";
import { classifyFatalToolFailure, FATAL_TOOL_FAILURE_REASON, type FatalToolFailure } from "./fatal-tool-failure.js";
import {
  BACKGROUND_TASK_LOST_REASON,
  buildBackgroundTaskLostPrompt,
  buildNativeBackgroundTaskOutcomePrompt,
  decideIdleEviction,
  observeNativeBackgroundTaskEvent,
  deliverBackgroundWake,
  groupNativeTasksByOrigin,
  nativeTaskOwnerOf,
  nativeTaskWakeMeta,
  originGuardedWakePublisher,
  resolveNativeTaskOrigin,
  resolveRuntimeBackgroundTaskTtlMs,
  type BackgroundWakeMeta,
  type NativeBackgroundTask,
  type NativeTaskOrigin,
} from "./background-work.js";
import {
  decideSilentTurnReplay,
  describeSilentTurnReplayRefusal,
  isModelOutputEvent,
  resolveProviderTurnInactivityDeadline,
} from "./turn-liveness.js";
import {
  LEGACY_RUNTIME_PROVIDER_ID,
  countSilentTurnReplays,
  currentTurnInputIds,
  getCrashRecoveryReplayablePendingRuntimeMessages,
  getPendingRuntimeTurnSuccessors,
  getRuntimeTurnReplaySafety,
  isExplicitLocalRuntimeAbort,
  isProviderEndedAfterCompletedTools,
  runtimeTurnAttemptTerminalEventType,
  shutdownRuntimeStreamingSession,
  markUnhandedAfterFailure,
  bindQueueOwner,
  stashCurrentTurnRuntimeMessages,
  stashPendingRuntimeMessages,
  type RuntimeHostStreamingSession,
  type RuntimeUserMessage,
} from "./host-session.js";
import { resolveSessionOutputTargetPreserving } from "./session-output-target.js";
import {
  isObserverRuntimeSessionName,
  resolveRuntimeIdleSessionTtlMs,
  resolveRuntimeTurnInactivityMs,
} from "./session-pool.js";
import { markRuntimeLiveIdle, noteRuntimeTurnSignal, updateRuntimeLiveState } from "./live-state.js";
import { createRuntimeTurnProgressRecorder } from "./turn-progress.js";
import {
  formatUserFacingTurnFailure,
  isOpenToolsTurnFailure,
  isRecoverableOpenToolsOrInterruptFailure,
  PROVIDER_ENDED_AFTER_TOOLS_USER_MESSAGE,
  operatorRuntimeFailureDetail,
  shouldEmitUserFacingTurnFailure,
} from "./public-failure.js";
import {
  createFailureNotice,
  failureNoticeSource,
  publishFailureNotice,
  trackFailureRecovery,
  settleFailureRecovery,
} from "./failure-notice.js";
import {
  createTurnToolContinuationLedger,
  listOpenTurnToolNames,
  noteTurnPostToolAssistant,
  noteTurnToolStarted,
  noteTurnToolTerminal,
  resetTurnToolContinuationLedger,
  resolveHostTurnCompleteAfterTools,
} from "./turn-tool-continuation.js";
import {
  createObservationEvent,
  deliverObservationEvents,
  observedUserPreview,
  truncateObservationText,
  getObservationDebounceMs,
  getObservationPulseMs,
  logObservationDeliveryFailure,
  type ObservationDeliveryPolicy,
  type ObservationEvent,
} from "./observation-plane.js";
import {
  diffLoadedSkills,
  markLoadedFromRaviSkillToolCall,
  mergeSkillVisibilitySnapshots,
  readSkillVisibilityFromParams,
  resetLoadedSkillVisibilitySnapshot,
  skillIdentifiersMatch,
} from "./skill-visibility.js";
import type {
  RuntimeCapabilities,
  RuntimeEvent,
  RuntimeEventMetadata,
  RuntimeProviderId,
  RuntimeSessionHandle,
  RuntimeSkillVisibilitySnapshot,
} from "./types.js";
import { classifyTurnProvenance, isObserverOriginated } from "./turn-provenance.js";
import { buildRuntimeToolPresentation } from "./tool-presentation.js";
import { recoveryTarget } from "./message-types.js";
import type {
  ChannelBackendPromptMetadata,
  ResponseContentPart,
  ResponseMediaAttachment,
  RuntimeLaunchPrompt,
} from "./message-types.js";
import {
  createApprovalWaitLeaseTracker,
  createToolLivenessLease,
  DEFAULT_TOOL_INACTIVITY_TIMEOUT_MS,
  resolveToolInactivityTimeoutMs,
} from "./tool-liveness.js";
import {
  buildSlowToolLivePatch,
  resolveSlowToolWatchConfig,
  shouldPublishSlowToolLiveState,
} from "./slow-tool-notice.js";

const log = logger.child("bot");

const MAX_OUTPUT_LENGTH = 1000;
const MAX_TURN_FAILURE_LOG_DETAIL = 1800;
const PROVIDER_INACTIVE_AFTER_TOOL_REASON = "provider_inactive";
const PROVIDER_TURN_INACTIVITY_REASON = "provider_turn_inactive";
const PROVIDER_TRANSPORT_FAILURE_REASON = "provider_transport_failure";
const OPEN_TOOLS_RECOVERABLE_FAILURE_REASON = "open_tools_recoverable_failure";
const TOOL_INACTIVITY_REASON = "tool_inactive";
const IDLE_SESSION_TTL_REASON = "idle_session_ttl";

/**
 * How many times one session may be recovered from inactivity before the runtime
 * stops retrying and says so out loud.
 *
 * "Never end the turn in the dark" cannot mean "retry forever": a provider that
 * is genuinely gone would loop without ever producing anything. Past this budget
 * the turn ends as failed with a reason a human can read, which is still not a
 * silent death.
 */
export const MAX_INACTIVITY_RECOVERIES = 3;

/**
 * Consecutive inactivity recoveries per session.
 *
 * Module scope on purpose: a recovery restarts the runtime, so a counter kept on
 * the streaming session would reset on every attempt and could never bound the
 * loop. It is cleared only when a turn completes with visible task progress.
 * A silent, empty, or @@SILENT@@ completion leaves the counter in place.
 */
const inactivityRecoveryAttempts = new Map<string, number>();

export function resetInactivityRecoveryBudget(sessionName: string): void {
  inactivityRecoveryAttempts.delete(sessionName);
}
const RUNTIME_SESSION_CLOSE_TIMEOUT_MS = 5_000;
const GENERATED_IMAGE_ITEM_TYPE = "imageGeneration";
const GENERATED_MEDIA_FILE_PREFIX = "ravi-generated-media";
const MAX_GENERATED_MEDIA_BYTES = 50 * 1024 * 1024;

interface RuntimeSessionRecoveryPlan {
  reason: string;
  traceEventType: string;
  liveSummary: string;
  logMessage: string;
}

function resolveRuntimeSessionRecoveryPlan(failure: RuntimeSessionRecoveryFailure): RuntimeSessionRecoveryPlan {
  if (failure.kind === "provider_session_missing") {
    return {
      reason: RUNTIME_PROVIDER_SESSION_MISSING_RECOVERY_REASON,
      traceEventType: "session.provider_session_missing",
      liveSummary: "recreating provider session",
      logMessage: "Recovering runtime after missing provider session",
    };
  }
  return {
    reason: RUNTIME_CONTEXT_WINDOW_RECOVERY_REASON,
    traceEventType: "session.context_window_exhausted",
    liveSummary: "recovering context",
    logMessage: "Recovering runtime after context window exhaustion",
  };
}

// A terminal transition can outlive the old slot. Capture its owner before
// cleanup, even when no provider is available to take the next turn yet.
export function copyTerminalQueue(streaming: RuntimeHostStreamingSession, pending: RuntimeUserMessage[]) {
  const copies = pending.map((message) => ({ ...message }));
  return bindQueueOwner(streaming, copies);
}

/**
 * Whether the session carried a stored provider session id into this run.
 * Session ids are only written back on `turn.completed`, so during a failed
 * turn this reflects what the provider was asked to resume. Missing-session
 * recovery clears it, so a fresh start that reports the same error is not
 * retried again.
 */
function hasStoredProviderSessionId(session: SessionEntry): boolean {
  const paramsSessionId = session.runtimeSessionParams?.sessionId;
  return Boolean(
    session.runtimeSessionDisplayId ||
      session.providerSessionId ||
      session.sdkSessionId ||
      (typeof paramsSessionId === "string" && paramsSessionId.trim()),
  );
}

export type RuntimeSafeEmit = (topic: string, data: Record<string, unknown>) => Promise<void>;

function truncateOutput(output: unknown): unknown {
  if (typeof output === "string" && output.length > MAX_OUTPUT_LENGTH) {
    return output.slice(0, MAX_OUTPUT_LENGTH) + `... [truncated]`;
  }
  if (Array.isArray(output)) {
    return output.map((item) => {
      if (item?.type === "text" && typeof item?.text === "string" && item.text.length > MAX_OUTPUT_LENGTH) {
        return {
          ...item,
          text: item.text.slice(0, MAX_OUTPUT_LENGTH) + `... [truncated]`,
        };
      }
      return item;
    });
  }
  return output;
}

function truncateLogDetail(value: unknown, maxLength = MAX_TURN_FAILURE_LOG_DETAIL): string | undefined {
  if (value === undefined || value === null) return undefined;

  let text: string;
  if (typeof value === "string") {
    text = value;
  } else {
    try {
      text = JSON.stringify(value);
    } catch {
      text = String(value);
    }
  }

  return text.length > maxLength ? `${text.slice(0, maxLength - 15)}... [truncated]` : text;
}

function truncateLiveSummary(value: unknown, maxLength = 180): string | undefined {
  const text = truncateLogDetail(value, maxLength)?.replace(/\s+/g, " ").trim();
  return text || undefined;
}

function appendAssistantResponse(current: string, next: string): string {
  const trimmed = next.trim();
  if (!trimmed) return current;
  return current ? `${current}\n\n${trimmed}` : trimmed;
}

function isCommentaryResponse(metadata: RuntimeEventMetadata | undefined): boolean {
  return isCommentaryMetadata(metadata);
}

/** Upper bound for the full assistant text carried to observers that read detail. */
const OBSERVATION_DETAIL_TEXT_MAX = 12_000;
const OBSERVATION_TOOL_INPUT_MAX = 200;

/** One line about what a tool was asked to do: enough for an observer, never the whole payload. */
function summarizeObservedToolInput(input: unknown): string {
  if (input === undefined || input === null) return "";
  let text: string;
  if (typeof input === "string") {
    text = input;
  } else if (typeof input === "object" && !Array.isArray(input)) {
    const record = input as Record<string, unknown>;
    const preferred = ["command", "file_path", "path", "pattern", "url", "query", "description", "prompt"];
    const key = preferred.find((name) => typeof record[name] === "string" && (record[name] as string).trim());
    text = key ? `${key}: ${record[key] as string}` : JSON.stringify(record);
  } else {
    text = JSON.stringify(input);
  }
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > OBSERVATION_TOOL_INPUT_MAX ? `${line.slice(0, OBSERVATION_TOOL_INPUT_MAX - 3)}...` : line;
}

function summarizeRuntimeFailureRawEvent(rawEvent?: Record<string, unknown>): Record<string, unknown> | undefined {
  if (!rawEvent) return undefined;

  const summary: Record<string, unknown> = {};
  for (const key of ["type", "subtype", "status", "error", "errors", "message", "result", "exitCode", "signal"]) {
    if (rawEvent[key] !== undefined) {
      summary[key] = truncateLogDetail(rawEvent[key]);
    }
  }

  return Object.keys(summary).length > 0 ? summary : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function firstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.trim().length > 0) return value.trim();
  }
  return undefined;
}

function firstNumber(...values: unknown[]): number | undefined {
  for (const value of values) {
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (typeof value === "string" && value.trim()) {
      const parsed = Number(value);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return undefined;
}

function isGeneratedImageToolCompletion(event: Extract<RuntimeEvent, { type: "tool.completed" }>): boolean {
  return event.isError !== true && event.metadata?.item?.type === GENERATED_IMAGE_ITEM_TYPE;
}

function extractGeneratedImagePayload(content: unknown): { id?: string; base64: string } | null {
  if (typeof content === "string" && content.trim()) {
    return { base64: content.trim() };
  }

  const record = asRecord(content);
  if (!record) return null;

  const base64 = firstString(record.result, record.image, record.base64, record.b64_json, record.data);
  if (!base64) return null;

  return {
    base64,
    ...(firstString(record.id, record.imageId, record.itemId)
      ? { id: firstString(record.id, record.imageId, record.itemId) }
      : {}),
  };
}

function decodeBase64ImagePayload(value: string): Buffer | null {
  const trimmed = value.trim();
  const dataUrlMatch = /^data:[^;,]+;base64,(.*)$/s.exec(trimmed);
  if (trimmed.startsWith("data:") && !dataUrlMatch) return null;
  const payload = dataUrlMatch?.[1] ?? trimmed;
  const normalized = payload.replace(/\s+/g, "");
  if (!normalized) return null;

  const estimatedBytes = Math.floor((normalized.length * 3) / 4);
  if (estimatedBytes > MAX_GENERATED_MEDIA_BYTES) return null;

  const bytes = Buffer.from(normalized, "base64");
  return bytes.byteLength > 0 && bytes.byteLength <= MAX_GENERATED_MEDIA_BYTES ? bytes : null;
}

function inferImageFormat(bytes: Buffer): { mimeType: string; extension: string } | null {
  if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return { mimeType: "image/png", extension: "png" };
  }
  if (bytes.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) {
    return { mimeType: "image/jpeg", extension: "jpg" };
  }
  if (
    bytes.byteLength >= 12 &&
    bytes.subarray(0, 4).toString("ascii") === "RIFF" &&
    bytes.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return { mimeType: "image/webp", extension: "webp" };
  }
  const gifHeader = bytes.subarray(0, 6).toString("ascii");
  if (gifHeader === "GIF87a" || gifHeader === "GIF89a") {
    return { mimeType: "image/gif", extension: "gif" };
  }
  return null;
}

function safeFileComponent(value: unknown, fallback: string): string {
  const normalized = String(value ?? "")
    .replace(/[^a-zA-Z0-9_.-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 80);
  return normalized || fallback;
}

/**
 * Validates generated image bytes and returns their exclusive private allocation.
 * The caller must adopt an accepted member or dispose the fresh rejected one;
 * its semantic deduplication key does not depend on the unique physical path.
 */
async function materializeGeneratedImageAttachment(input: {
  sessionKey: string;
  sessionName: string;
  provider: RuntimeProviderId;
  toolUseId?: string;
  content: unknown;
  metadata?: RuntimeEventMetadata;
}): Promise<AllocatedGeneratedMedia | null> {
  const payload = extractGeneratedImagePayload(input.content);
  if (!payload) return null;

  const bytes = decodeBase64ImagePayload(payload.base64);
  if (!bytes) return null;

  const format = inferImageFormat(bytes);
  if (!format) return null;

  const hash = createHash("sha256").update(bytes).digest("hex").slice(0, 16);
  const itemId = payload.id ?? input.metadata?.item?.id ?? input.toolUseId ?? "image";
  const filename = `${GENERATED_MEDIA_FILE_PREFIX}-${safeFileComponent(input.sessionName, "session")}-${safeFileComponent(itemId, "image")}-${hash}.${format.extension}`;
  return generatedMediaAllocations.allocate({
    bytes,
    attachment: {
      type: "image",
      filename,
      mimeType: format.mimeType,
      idempotencyKey: `runtime.generated_media:${input.sessionKey}:${itemId}:${hash}`,
      source: "runtime.generated_media",
      metadata: {
        provider: input.provider,
        ...(input.toolUseId ? { toolUseId: input.toolUseId } : {}),
        ...(payload.id ? { providerOutputId: payload.id } : {}),
        ...(input.metadata?.item?.id ? { providerItemId: input.metadata.item.id } : {}),
      },
    },
  });
}

function summarizeGeneratedImageToolOutput(input: {
  content: unknown;
  attachment?: ResponseMediaAttachment | null;
  metadata?: RuntimeEventMetadata;
}): Record<string, unknown> {
  const payload = extractGeneratedImagePayload(input.content);
  return {
    type: "generated_image",
    ...(input.attachment !== undefined ? { materialized: input.attachment !== null } : {}),
    ...(input.attachment
      ? {
          filename: input.attachment.filename,
          mimeType: input.attachment.mimeType,
          idempotencyKey: input.attachment.idempotencyKey,
        }
      : {}),
    ...(payload?.id ? { providerOutputId: payload.id } : {}),
    ...(input.metadata?.item?.id ? { providerItemId: input.metadata.item.id } : {}),
  };
}

function redactGeneratedImageProviderRawEvent(
  rawEvent: Record<string, unknown>,
  metadata: RuntimeEventMetadata | undefined,
): Record<string, unknown> {
  if (metadata?.item?.type !== GENERATED_IMAGE_ITEM_TYPE) return rawEvent;

  const payloadKeys = new Set(["result", "image", "base64", "b64_json", "data"]);
  const redact = (value: unknown, key?: string): unknown => {
    if (key && payloadKeys.has(key) && typeof value === "string") {
      return "[generated image payload redacted]";
    }
    if (Array.isArray(value)) return value.map((item) => redact(item));
    const record = asRecord(value);
    if (!record) return value;
    return Object.fromEntries(
      Object.entries(record).map(([nestedKey, nestedValue]) => [nestedKey, redact(nestedValue, nestedKey)]),
    );
  };

  return redact(rawEvent) as Record<string, unknown>;
}

function headerValue(value: unknown): string | number | undefined {
  if (typeof value === "string" && value.trim()) return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (Array.isArray(value)) {
    for (const item of value) {
      const resolved = headerValue(item);
      if (resolved !== undefined) return resolved;
    }
  }
  return undefined;
}

function readHeaderSource(value: unknown): Record<string, string | number | undefined> | undefined {
  if (!value) return undefined;
  const out: Record<string, string | number | undefined> = {};
  const maybeIterable = value as { entries?: unknown };
  if (typeof maybeIterable.entries === "function") {
    for (const [key, raw] of maybeIterable.entries() as Iterable<[unknown, unknown]>) {
      if (typeof key !== "string") continue;
      const resolved = headerValue(raw);
      if (resolved !== undefined) out[key] = resolved;
    }
    return Object.keys(out).length > 0 ? out : undefined;
  }
  const maybeForEach = value as { forEach?: unknown };
  if (typeof maybeForEach.forEach === "function") {
    (maybeForEach.forEach as (callback: (raw: unknown, key: unknown) => void) => void)((raw, key) => {
      if (typeof key !== "string") return;
      const resolved = headerValue(raw);
      if (resolved !== undefined) out[key] = resolved;
    });
    return Object.keys(out).length > 0 ? out : undefined;
  }
  const record = asRecord(value);
  if (!record) return undefined;
  for (const [key, raw] of Object.entries(record)) {
    const resolved = headerValue(raw);
    if (resolved !== undefined) out[key] = resolved;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function extractRuntimeFailureHeaders(
  rawEvent?: Record<string, unknown>,
): Record<string, string | number | undefined> | undefined {
  if (!rawEvent) return undefined;
  const rawError = asRecord(rawEvent.error);
  const rawResponse = asRecord(rawEvent.response);
  const rawErrorResponse = asRecord(rawError?.response);
  const merged: Record<string, string | number | undefined> = {};
  for (const source of [
    readHeaderSource(rawEvent.headers),
    readHeaderSource(rawResponse?.headers),
    readHeaderSource(rawError?.headers),
    readHeaderSource(rawErrorResponse?.headers),
  ]) {
    if (!source) continue;
    Object.assign(merged, source);
  }
  return Object.keys(merged).length > 0 ? merged : undefined;
}

async function recordRuntimeCredentialTurnSuccess(
  streaming: RuntimeHostStreamingSession,
  effectState: RuntimeModelBrokerEffectState,
): Promise<void> {
  const credential = streaming.currentRuntimeCredential;
  const credentialId = credential?.credentialId;
  if (!credentialId) return;
  try {
    if (credential.authMethod === "model-broker") {
      await reportModelBrokerFeedback(credential, streaming.agentId, "succeeded", effectState);
      credential.modelBrokerAttemptTerminal = true;
      return;
    }
    recordRuntimeCredentialSuccess(credentialId);
    completeRuntimeCredentialAttempt(credential?.attemptId, {
      status: "succeeded",
    });
  } catch (error) {
    log.warn("Failed to record runtime credential success", {
      credentialId,
      error,
    });
  }
}

function clearRuntimeCredentialAttempt(streaming: RuntimeHostStreamingSession, attemptId: string | undefined): void {
  if (!attemptId) return;
  if (streaming.currentRuntimeCredential?.authMethod === "model-broker") return;
  if (streaming.currentRuntimeCredential?.attemptId === attemptId) {
    streaming.currentRuntimeCredential.attemptId = undefined;
  }
}

async function recordRuntimeCredentialTurnFailure(input: {
  streaming: RuntimeHostStreamingSession;
  provider: RuntimeProviderId;
  model: string;
  error: string;
  rawEvent?: Record<string, unknown>;
  providerLimit?: RuntimeProviderLimitRejection;
  effectState: RuntimeModelBrokerEffectState;
}): Promise<
  | {
      signal: RuntimeCredentialFailureSignal;
      modelBrokerFeedback?: ModelBrokerAttemptFeedbackResult;
    }
  | undefined
> {
  const credential = input.streaming.currentRuntimeCredential;
  const rawError = asRecord(input.rawEvent?.error);
  const headers = extractRuntimeFailureHeaders(input.rawEvent);
  const signal = classifyRuntimeCredentialFailure({
    runtimeProvider: input.provider,
    upstreamProvider: credential?.upstreamProvider,
    model: input.model,
    credentialId: credential?.credentialId,
    // Claude SDK frames carry the HTTP status as `api_error_status` (result) or
    // `error_status` (api_retry) and the provider code as a string `error`.
    httpStatus: firstNumber(
      input.rawEvent?.status,
      input.rawEvent?.statusCode,
      input.rawEvent?.api_error_status,
      input.rawEvent?.error_status,
      rawError?.status,
      rawError?.statusCode,
    ),
    providerCode: firstString(input.rawEvent?.code, input.rawEvent?.error, rawError?.code),
    providerType: firstString(
      rawError?.type,
      input.rawEvent?.providerType,
      input.rawEvent?.type,
      input.rawEvent?.subtype,
    ),
    message: input.error,
    ...(headers ? { headers } : {}),
    requestId: firstString(
      input.rawEvent?.requestId,
      input.rawEvent?.request_id,
      rawError?.requestId,
      rawError?.request_id,
    ),
    ...(input.providerLimit?.resetAt !== undefined ? { resetAt: input.providerLimit.resetAt } : {}),
    ...(input.providerLimit?.limitType ? { limitType: input.providerLimit.limitType } : {}),
    source: "sdk-error",
  });

  if (!credential) return { signal };
  try {
    if (credential.authMethod === "model-broker") {
      const modelBrokerFeedback = await reportModelBrokerFeedback(
        credential,
        input.streaming.agentId,
        signal.retryableByCredential ? "credential_failed" : "provider_failed",
        input.effectState,
        signal.kind,
      );
      credential.modelBrokerAttemptTerminal = true;
      return { signal, modelBrokerFeedback };
    }
    recordRuntimeCredentialFailure(credential.credentialId, signal, undefined, {
      ...(credential.secretRevision !== undefined ? { secretRevision: credential.secretRevision } : {}),
    });
    completeRuntimeCredentialAttempt(credential.attemptId, { status: "failed", signal });
  } catch (error) {
    log.warn("Failed to record runtime credential failure", {
      credentialId: credential.credentialId,
      kind: signal.kind,
      error,
    });
  }
  return { signal };
}

async function reportModelBrokerFeedback(
  credential: NonNullable<RuntimeHostStreamingSession["currentRuntimeCredential"]>,
  agentId: string,
  outcome: "succeeded" | "credential_failed" | "provider_failed",
  effectState: RuntimeModelBrokerEffectState,
  failureKind?: string,
): Promise<ModelBrokerAttemptFeedbackResult> {
  if (
    !credential.attemptId ||
    !credential.modelBrokerId ||
    !credential.modelBrokerLeaseId ||
    !credential.modelBrokerRuntimeId ||
    !credential.modelBrokerSessionKey ||
    !credential.modelBrokerTurnId
  ) {
    throw new Error("Model-broker attempt is missing authoritative feedback metadata.");
  }
  const result = await reportRuntimeModelBrokerAttempt(createModelBroker(credential.modelBrokerId), {
    attemptId: credential.attemptId,
    turnId: credential.modelBrokerTurnId,
    leaseId: credential.modelBrokerLeaseId,
    runtimeId: credential.modelBrokerRuntimeId,
    sessionKey: credential.modelBrokerSessionKey,
    outcome,
    effectState,
    ...(failureKind ? { failureKind } : {}),
  });
  if (result.nextAction === "advance") {
    releaseRuntimeModelBrokerPlanForAdvance({
      brokerId: credential.modelBrokerId,
      runtimeId: credential.modelBrokerRuntimeId,
      agentId,
      sessionKey: credential.modelBrokerSessionKey,
      turnId: credential.modelBrokerTurnId,
      leaseId: credential.modelBrokerLeaseId,
      attemptId: credential.attemptId,
    });
  }
  return result;
}

function resolveModelBrokerEffectState(safety: {
  inputMutated: boolean;
  startedTool: boolean;
  materializedOutput: boolean;
}): RuntimeModelBrokerEffectState {
  if (safety.materializedOutput) return "output_materialized";
  if (safety.startedTool) return "tool_started";
  if (safety.inputMutated) return "input_mutated";
  return "none";
}

function buildProviderRawRuntimeEvent(
  provider: RuntimeProviderId,
  rawEvent: Record<string, unknown>,
  metadata?: RuntimeEventMetadata,
): Record<string, unknown> {
  const rawThread = asRecord(rawEvent.thread);
  const rawTurn = asRecord(rawEvent.turn);
  const rawItem = asRecord(rawEvent.item);
  const nativeEvent = firstString(metadata?.nativeEvent, rawEvent.type);
  const model = firstString(rawEvent.model, rawEvent.modelId, rawEvent.model_id);
  const modelProvider = firstString(rawEvent.modelProvider, rawEvent.model_provider);
  const threadId = firstString(metadata?.thread?.id, rawEvent.thread_id, rawEvent.threadId, rawThread?.id);
  const turnId = firstString(metadata?.turn?.id, rawEvent.turn_id, rawEvent.turnId, rawTurn?.id);
  const itemId = firstString(metadata?.item?.id, rawEvent.item_id, rawEvent.itemId, rawItem?.id);

  return {
    type: "provider.raw",
    provider,
    ...(nativeEvent ? { nativeEvent } : {}),
    ...(model ? { model } : {}),
    ...(modelProvider ? { modelProvider } : {}),
    ...(threadId ? { threadId } : {}),
    ...(turnId ? { turnId } : {}),
    ...(itemId ? { itemId } : {}),
    ...(metadata ? { metadata } : {}),
  };
}

function stripRuntimeRawEvent<T extends RuntimeEvent>(event: T): T {
  const safeEvent: Record<string, unknown> = { ...event };
  delete safeEvent.rawEvent;
  if (event.type === "tool.completed" && isGeneratedImageToolCompletion(event)) {
    safeEvent.content = summarizeGeneratedImageToolOutput({
      content: event.content,
      metadata: event.metadata,
    });
  }
  return safeEvent as T;
}

function formatRuntimeFailureDetails(event: { error: string; rawEvent?: Record<string, unknown> }): string | undefined {
  const parts: string[] = [];
  const rawEvent = event.rawEvent;

  if (rawEvent?.type !== undefined) parts.push(`raw.type=${String(rawEvent.type)}`);
  if (rawEvent?.subtype !== undefined) parts.push(`raw.subtype=${String(rawEvent.subtype)}`);
  if (rawEvent?.status !== undefined) parts.push(`raw.status=${String(rawEvent.status)}`);

  for (const key of ["error", "errors", "message", "result"]) {
    const detail = truncateLogDetail(rawEvent?.[key]);
    if (detail) parts.push(`raw.${key}=${detail}`);
  }

  return parts.length > 0 ? parts.join(" ") : undefined;
}

function runtimeEventLogLevel(eventType: string): "debug" | "info" {
  return eventType === "text.delta" ||
    eventType === "provider.raw" ||
    eventType === "status" ||
    eventType === "tool.progress"
    ? "debug"
    : "info";
}

function isAlreadyProcessingFailure(event: { error?: string; rawEvent?: Record<string, unknown> }): boolean {
  const details = [event.error, event.rawEvent?.error, event.rawEvent?.message]
    .filter((value) => value !== undefined && value !== null)
    .map((value) => (typeof value === "string" ? value : JSON.stringify(value)))
    .join("\n")
    .toLowerCase();
  return details.includes("already processing");
}

function resolveCostTrackingModel(
  runtimeProvider: RuntimeProviderId,
  executionModel: string | null | undefined,
  configuredModel: string,
): string | null {
  const explicitModel = executionModel?.trim();
  if (explicitModel) {
    return explicitModel;
  }

  // Only the legacy Claude provider backfills the agent's configured model when
  // execution metadata omits one. Subscription-billed providers (codex) report
  // no per-token model and must not be priced against an assumed model.
  return runtimeProvider === LEGACY_RUNTIME_PROVIDER_ID ? configuredModel : null;
}

export interface RunRuntimeEventLoopOptions {
  runId: string;
  sessionName: string;
  session: SessionEntry;
  agent: AgentConfig;
  streaming: RuntimeHostStreamingSession;
  runtimeSession: RuntimeSessionHandle;
  runtimeCapabilities: RuntimeCapabilities;
  crashRecovery?: RuntimeCrashRecoveryCoordinator;
  model: string;
  instanceId: string;
  defaultRuntimeProviderId: RuntimeProviderId;
  streamingSessions: Map<string, RuntimeHostStreamingSession>;
  stashedMessages: Map<string, RuntimeUserMessage[]>;
  /** Notices of restarts that cut a turn; a session reset drops the session's. */
  restartNotices?: RuntimeRestartNotices;
  safeEmit: RuntimeSafeEmit;
  drainPendingStarts(): void;
  /**
   * Someone is on a live call with this session (see `RuntimeSessionDispatcherOptions.isRuntimeSessionHeld`).
   * The idle eviction timer re-checks it when it fires and, while held, waits another idle TTL instead of
   * evicting. A check that throws holds nothing.
   */
  isRuntimeSessionHeld?(sessionName: string): boolean;
  restartStashedSession?(input: {
    sessionName: string;
    reason: string;
    cutProvider: RuntimeProviderId;
    /** The surface of the turn the runtime cut, so the restart notice reaches only that surface. */
    cutSource?: RuntimeLaunchPrompt["source"];
    /** The tool that was running when the runtime cut the turn. */
    cutToolName?: string;
  }): void | Promise<void>;
  onToolBarrierReleased?(sessionName: string): void | Promise<void>;
  /** Injectable scheduling dependencies for deterministic capacity-retry tests. */
  capacityRetryRuntime?: {
    now?: () => number;
    random?: () => number;
    wait?: (delayMs: number, signal: AbortSignal) => Promise<void>;
  };
}

/** Backoff belongs to the active turn and must yield promptly to abort or supersession. */
async function waitForProviderCapacityRetry(
  delayMs: number,
  streaming: RuntimeHostStreamingSession,
  wait?: (delayMs: number, signal: AbortSignal) => Promise<void>,
): Promise<boolean> {
  const cancelled = () =>
    streaming.done ||
    streaming.abortController.signal.aborted ||
    streaming.currentTurnSuperseded === true ||
    streaming.pendingAbort ||
    Boolean(streaming.internalAbortReason);
  if (cancelled()) return false;
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  streaming.abortController.signal.addEventListener("abort", onAbort, { once: true });
  const poll = setInterval(() => {
    if (cancelled()) controller.abort();
  }, 25);
  try {
    if (wait) {
      await wait(delayMs, controller.signal);
    } else {
      await new Promise<void>((resolve, reject) => {
        const onCancel = () => {
          clearTimeout(timer);
          reject(new Error("Capacity backoff cancelled"));
        };
        const timer = setTimeout(() => {
          controller.signal.removeEventListener("abort", onCancel);
          resolve();
        }, delayMs);
        controller.signal.addEventListener("abort", onCancel, { once: true });
      });
    }
    return !cancelled();
  } catch (error) {
    if (controller.signal.aborted) return false;
    throw error;
  } finally {
    clearInterval(poll);
    streaming.abortController.signal.removeEventListener("abort", onAbort);
  }
}

/**
 * Processes a physical provider attempt while preserving the accepted logical
 * channel request across authorized continuations. Physical trace/accounting is
 * separate from logical terminal projection and its owner fences across awaits.
 * Automatic Slack terminals commit with their manifest before output is released;
 * pending media survives in-process handoff, not process loss. Publication does
 * not establish remote delivery or exactly-once execution.
 */
export async function runRuntimeEventLoop(options: RunRuntimeEventLoopOptions): Promise<void> {
  // The loop owns its slot until its own cleanup settles it, including the
  // window after `done` is set while the provider is still closing. Slot
  // sweepers read this flag instead of treating `done` alone as abandoned.
  options.streaming.eventLoopActive = true;
  const {
    runId,
    sessionName,
    session,
    agent,
    streaming,
    runtimeSession,
    runtimeCapabilities,
    crashRecovery,
    model,
    instanceId,
    streamingSessions,
    stashedMessages,
    restartNotices,
    safeEmit,
    drainPendingStarts,
    restartStashedSession,
    onToolBarrierReleased,
  } = options;
  const ownsRuntimeSlot = () => streamingSessions.get(sessionName) === streaming;
  const noticeSource = () => {
    if (streaming.suppressChatEmit || streaming.agentMode === "sentinel") return;
    // The queue lane can be a task inherited after the person wrote.
    if (streaming.failureNoticeSource !== undefined) return streaming.failureNoticeSource ?? undefined;
    if (streaming.currentTurnProvenance?.background) return;
    return failureNoticeSource({ prompt: "", ...streaming.currentTurnAuthority, source: streaming.currentSource });
  };

  // Preserve the distinction between an inbound address and an output fallback
  // for every host-built continuation. A task inherited by a human stays inherited.
  const continuationSource = () => {
    const inbound = noticeSource();
    const taskBarrierTaskId = streaming.currentTaskBarrierTaskId;
    if (!inbound) return { source: streaming.currentSource, taskBarrierTaskId, _suppressFailureNotice: true };
    return { source: inbound, taskBarrierTaskId, _inheritedTaskBarrierTaskId: taskBarrierTaskId };
  };
  const recordTurnProgress = createRuntimeTurnProgressRecorder();
  let progressWarningAt = 0;
  const updateOwnedLiveState = (input: Parameters<typeof updateRuntimeLiveState>[1]) => {
    if (ownsRuntimeSlot()) updateRuntimeLiveState(sessionName, input);
  };
  const markOwnedLiveIdle = (summary: string) => {
    if (ownsRuntimeSlot()) markRuntimeLiveIdle(sessionName, summary);
  };
  const stashOwnedPendingMessages = (options: Parameters<typeof stashPendingRuntimeMessages>[3]) =>
    ownsRuntimeSlot() ? stashPendingRuntimeMessages(sessionName, streaming, stashedMessages, options) : 0;
  const stashOwnedCurrentTurnMessages = (options: Parameters<typeof stashCurrentTurnRuntimeMessages>[3]) =>
    ownsRuntimeSlot() ? stashCurrentTurnRuntimeMessages(sessionName, streaming, stashedMessages, options) : 0;
  // A restart may carry only successors. Require the full input of this turn.
  const stashedTurnInput = (ids: readonly string[] | undefined) => {
    if (!ids?.length) return false;
    const retained = new Set(stashedMessages.get(sessionName)?.map((message) => message.pendingId));
    return ids.every((id) => retained.has(id));
  };
  let lastPersistedProvider = session.runtimeProvider;
  let lastPersistedOverride = session.runtimeProviderOverride;
  let providerConfigurationRevision = session.runtimeProviderConfigRevision ?? 0;
  prewarmPricingCatalog();
  const recordTraceEvent = (
    input: Omit<Parameters<typeof recordRuntimeTraceEvent>[0], "sessionKey" | "sessionName" | "agentId" | "runId">,
  ) => {
    const source = Object.prototype.hasOwnProperty.call(input, "source") ? input.source : streaming.currentSource;
    recordRuntimeTraceEvent({
      sessionKey: session.sessionKey,
      sessionName,
      agentId: agent.id,
      runId,
      ...input,
      source,
    });
  };
  const terminalizeCurrentCrashRecoveryAttempt = (
    status: RuntimeTurnAttemptTerminalStatus,
    requestedCompletedAt?: number,
  ) => {
    if (streaming.currentCrashRecoveryTerminal) {
      return streaming.currentCrashRecoveryTerminal;
    }

    const completedAt = requestedCompletedAt ?? Date.now();
    const crashRecoveryAttemptId = streaming.currentCrashRecoveryAttemptId;
    const activeAttempt =
      crashRecoveryAttemptId && crashRecovery ? crashRecovery.getActiveTurnAttempt?.(crashRecoveryAttemptId) : null;
    let terminalAttempt = activeAttempt;
    if (!crashRecoveryAttemptId && crashRecovery?.ownershipFailure) {
      // Ownership loss means this process cannot prove a first-terminal ledger
      // write. Do not fabricate an in-memory terminal latch that could later be
      // projected or recorded as though durability had succeeded.
      return undefined;
    }
    if (!crashRecoveryAttemptId && streaming.currentTraceTurnId && crashRecovery && !crashRecovery.ownershipFailure) {
      throw new Error("Crash recovery attempt binding missing before terminal provider state");
    }
    if (crashRecoveryAttemptId) {
      if (!crashRecovery) {
        throw new Error(`Crash recovery coordinator missing for active attempt ${crashRecoveryAttemptId}`);
      }
      terminalAttempt = crashRecovery.terminalizeTurnAttempt({
        attemptId: crashRecoveryAttemptId,
        status,
        completedAt,
      });
      if (terminalAttempt.status !== status || terminalAttempt.completedAt !== completedAt) {
        throw new Error(
          `Crash recovery attempt ${crashRecoveryAttemptId} terminalized with an unexpected first-terminal state`,
        );
      }
      // Release the in-memory binding only after the terminal ledger write is durable.
      streaming.currentCrashRecoveryAttemptId = undefined;
    }
    const terminal = {
      attemptId: crashRecoveryAttemptId,
      status,
      completedAt,
      startedTool: terminalAttempt?.startedTool === true || streaming.currentTurnToolStarted === true,
      materializedOutput: terminalAttempt?.materializedOutput === true,
      inputMutated:
        (terminalAttempt ? hasRuntimeTurnAttemptInputMutation(terminalAttempt) : false) ||
        streaming.currentTurnInputMutated === true,
    };
    streaming.currentCrashRecoveryTerminal = terminal;
    return terminal;
  };
  const recordTerminalTraceOnce = (
    input: Omit<
      Parameters<typeof recordTerminalTurnTrace>[0],
      "sessionKey" | "sessionName" | "agentId" | "runId" | "turnId" | "provider" | "model" | "startedAt"
    >,
  ) => {
    const terminal = terminalizeCurrentCrashRecoveryAttempt(input.status, input.completedAt);
    if (!terminal) return;

    if (!streaming.currentTraceTurnId || streaming.currentTraceTurnTerminalRecorded) {
      return;
    }
    recordTerminalTurnTrace({
      sessionKey: session.sessionKey,
      sessionName,
      agentId: agent.id,
      runId,
      turnId: streaming.currentTraceTurnId,
      provider: runtimeSession.provider,
      model,
      startedAt: streaming.currentTraceTurnStartedAt,
      // A turn that kept commentary but never produced a final utterance is
      // `incomplete`, so readers never conclude no work happened.
      outputState:
        turnOutputCounts.final > 0
          ? "final"
          : terminal.status === "complete" && intentionalSilence
            ? "silent"
            : turnOutputCounts.commentary > 0
              ? "incomplete"
              : null,
      usage: reportedTerminalUsage,
      ...input,
      status: terminal.status,
      eventType: runtimeTurnAttemptTerminalEventType(terminal.status),
      abortReason: terminal.status === "complete" ? null : input.abortReason,
      completedAt: terminal.completedAt,
    });
    streaming.currentTraceTurnTerminalRecorded = true;
  };
  const clearTraceTurnState = () => {
    if (streaming.currentCrashRecoveryAttemptId) {
      throw new Error(
        `Cannot clear trace state while crash recovery attempt ${streaming.currentCrashRecoveryAttemptId} is running`,
      );
    }
    streaming.currentTraceTurnId = undefined;
    streaming.currentTraceTurnStartedAt = undefined;
    streaming.currentTraceUserPromptSha256 = undefined;
    streaming.currentTraceSystemPromptSha256 = undefined;
    streaming.currentTraceRequestBlobSha256 = undefined;
    streaming.currentTraceTurnTerminalRecorded = false;
    streaming.currentTraceStatusRecorded = undefined;
    turnOutputCounts.final = 0;
    turnOutputCounts.commentary = 0;
    intentionalSilence = false;
    reportedTerminalUsage = undefined;
  };
  const markCurrentTurnAttemptSafety = (input: { startedTool?: true; materializedOutput?: true }) => {
    const attemptId = streaming.currentCrashRecoveryAttemptId;
    if (!crashRecovery) {
      if (!attemptId) return;
      throw new Error(`Crash recovery coordinator missing for active attempt ${attemptId}`);
    }
    if (!attemptId) {
      throw new Error("Crash recovery attempt binding missing before provider side effect");
    }
    crashRecovery.markTurnAttemptSafety({ attemptId, ...input });
  };

  let providerRawEventCount = 0;
  let responseText = "";
  let channelResponseText = "";
  const deliveredVisibleThisTurn: string[] = [];
  // sessions/turn-output: utterances materialized by the current trace turn, per class.
  const turnOutputCounts = { final: 0, commentary: 0 };
  let intentionalSilence = false;
  let reportedTerminalUsage: Extract<RuntimeEvent, { type: "turn.complete" }>["usage"] | undefined;
  const turnToolContinuation = createTurnToolContinuationLedger();
  const observeGhCreation = createGhCreationObserver(session.sessionKey);
  /** Resolves or creates the pending reply for this logical binding, rejecting identity reuse after closure. */
  const automaticSlackReply = (
    metadata: ChannelBackendPromptMetadata | undefined = streaming.currentChannelBackend,
  ): AutomaticSlackReply | undefined => getSlackAutomaticPendingReply(metadata);
  /**
   * Releases members only from a frozen final manifest to its authorized destination.
   * mediaReleased records that core NATS emit returned, not an upload receipt or
   * remote delivery; attachment payloads are not persisted here for crash replay.
   */
  const releaseAutomaticSlackMedia = async (
    reply: AutomaticSlackReply,
    metadata?: RuntimeEventMetadata,
    traceTurnId?: string,
  ) => {
    const manifest = reply.manifest;
    if (!manifest || manifest.kind !== "final_answer" || reply.mediaReleased || reply.media.length === 0) return;
    // No attach/latest-source resolution: text and every attachment retain the
    // same authorized ingress destination and one immutable terminal manifest.
    await nats.emit(`ravi.session.${sessionName}.response`, {
      traceTurnId,
      response: "",
      content: reply.media.map((media) => ({ type: "media", media })),
      target: manifest.target,
      metadata: { ...metadata, item: { ...metadata?.item, phase: "final_answer" } },
      _automaticOutputOrigin: reply.origin,
      _automaticTerminalResponseId: manifest.responseId,
      _emitId: `${manifest.responseId}:media`,
      _instanceId: instanceId,
      _pid: process.pid,
      _v: 2,
    });
    reply.mediaReleased = true;
  };
  let pendingGeneratedMedia: ResponseMediaAttachment[] = [];
  const generatedMediaKeys = new Set<string>();
  const clearPendingGeneratedMedia = () => {
    pendingGeneratedMedia = [];
    generatedMediaKeys.clear();
  };
  /**
   * Deduplicates generated attachments by key within the logical bot reply, or
   * the existing per-attempt queue for other turns. Bot members remain in memory
   * until terminal preparation; additions after a manifest exists are rejected.
   * Accepted allocations acquire this collector's private ownership. The caller
   * disposes only fresh allocations rejected before adoption.
   */
  const queueGeneratedMedia = (allocated: AllocatedGeneratedMedia): boolean => {
    const { attachment, allocation } = allocated;
    const key = attachment.idempotencyKey ?? attachment.filePath;
    const automaticReply = automaticSlackReply();
    if (automaticReply) {
      if (automaticReply.manifest) throw new Error("Generated media arrived after the Slack terminal was frozen");
      if (automaticReply.mediaKeys.has(key)) return false;
      generatedMediaAllocations.adopt(allocated, automaticReply);
      automaticReply.mediaKeys.add(key);
      automaticReply.media.push(attachment);
      automaticReply.ownedMediaAllocations.add(allocation);
      return true;
    }
    if (generatedMediaKeys.has(key)) return false;
    generatedMediaAllocations.adopt(allocated, generatedMediaKeys);
    generatedMediaAllocations.retain(allocation, generatedMediaKeys);
    generatedMediaKeys.add(key);
    pendingGeneratedMedia.push(attachment);
    return true;
  };
  let observationSequence = 0;
  let observedUserTurnId: string | undefined;
  let restartStashedReason: string | undefined;
  const observationEvents: ObservationEvent[] = [];
  const debouncedObservationEvents: ObservationEvent[] = [];
  let debounceObservationTimer: ReturnType<typeof setTimeout> | undefined;
  const truncateObservationPreview = truncateObservationText;
  let pulseObservationTimer: ReturnType<typeof setInterval> | undefined;
  let pulseCheckedTurnId: string | undefined;
  const clearObservationPulse = () => {
    if (pulseObservationTimer !== undefined) clearInterval(pulseObservationTimer);
    pulseObservationTimer = undefined;
    pulseCheckedTurnId = undefined;
  };

  const deliverObservationBatch = (
    events: ObservationEvent[],
    deliveryPolicies: ObservationDeliveryPolicy[],
    reason: string,
  ) => {
    if (events.length === 0) return;
    deliverObservationEvents({
      sourceSessionName: sessionName,
      sourceSession: session,
      agentId: agent.id,
      events,
      deliveryPolicies,
      runId,
    }).catch((error) =>
      logObservationDeliveryFailure(error, {
        sessionName,
        sessionKey: session.sessionKey,
        runId,
        eventCount: events.length,
        deliveryPolicies,
        reason,
      }),
    );
  };

  const drainDebouncedObservationEvents = () => {
    debounceObservationTimer = undefined;
    const batch = debouncedObservationEvents.splice(0, debouncedObservationEvents.length);
    deliverObservationBatch(batch, ["debounce"], "debounce");
  };

  const scheduleDebouncedObservationEvent = (event: ObservationEvent) => {
    const debounceMs = getObservationDebounceMs({
      sourceSessionName: sessionName,
      sourceSession: session,
      agentId: agent.id,
      eventTypes: [event.type],
    });
    if (debounceMs === null) return;
    debouncedObservationEvents.push(event);
    if (debounceObservationTimer !== undefined) {
      clearTimeout(debounceObservationTimer);
    }
    debounceObservationTimer = setTimeout(drainDebouncedObservationEvents, debounceMs);
    debounceObservationTimer.unref?.();
  };

  const pushObservationEvent = (
    type: string,
    input: {
      payload?: Record<string, unknown>;
      preview?: string;
      turnId?: string;
    } = {},
  ) => {
    const turnProvenance =
      streaming.currentTurnProvenance ?? classifyTurnProvenance({ source: streaming.currentSource });
    // Anti-loop: a turn caused by an observation delivery must not produce new observations.
    // Without this, the chain observer -> source session -> observer only stops when the receiving
    // session goes silent.
    if (isObserverOriginated(turnProvenance)) {
      log.debug("Skipping observation event for observer-originated turn", { type, sessionName, runId });
      return;
    }
    const event = createObservationEvent({
      runId,
      sequence: ++observationSequence,
      type,
      turnId: input.turnId ?? streaming.currentTraceTurnId,
      preview: input.preview,
      payload: input.payload,
      turn: turnProvenance,
    });
    observationEvents.push(event);
    deliverObservationBatch([event], ["realtime"], "realtime");
    scheduleDebouncedObservationEvent(event);
    armObservationPulse();
  };
  // A long turn is read while it runs: bindings with a pulse get the events gathered so
  // far every pulse, and the end-of-turn delivery then carries only what is new.
  const armObservationPulse = () => {
    const turnId = streaming.currentTraceTurnId;
    if (pulseObservationTimer !== undefined || !turnId || pulseCheckedTurnId === turnId) return;
    pulseCheckedTurnId = turnId;
    const pulseMs = getObservationPulseMs({
      sourceSessionName: sessionName,
      sourceSession: session,
      agentId: agent.id,
    });
    if (pulseMs === null) return;
    pulseObservationTimer = setInterval(() => {
      if (observationEvents.length === 0) return;
      deliverObservationEvents({
        sourceSessionName: sessionName,
        sourceSession: session,
        agentId: agent.id,
        events: [...observationEvents],
        deliveryPolicies: ["end_of_turn"],
        runId,
        pulse: true,
      }).catch((error) =>
        logObservationDeliveryFailure(error, {
          sessionName,
          sessionKey: session.sessionKey,
          runId,
          eventCount: observationEvents.length,
          reason: "pulse",
        }),
      );
    }, pulseMs);
    pulseObservationTimer.unref?.();
  };
  const currentTurnPromptText = (): string | undefined => {
    const pendingIds = new Set(streaming.currentTurnPendingIds ?? []);
    if (pendingIds.size === 0) return undefined;
    const messages = streaming.pendingMessages.filter(
      (message) => message.pendingId && pendingIds.has(message.pendingId),
    );
    const text = messages
      .map((message) => message.message.content)
      .join("\n\n")
      .trim();
    return text || undefined;
  };
  const ensureCurrentTurnUserObservation = () => {
    const turnId = streaming.currentTraceTurnId;
    if (!turnId || observedUserTurnId === turnId) return;
    const text = currentTurnPromptText();
    if (!text) return;
    observedUserTurnId = turnId;
    pushObservationEvent("message.user", {
      turnId,
      preview: observedUserPreview(text),
      payload: {
        chars: text.length,
        pendingIds: streaming.currentTurnPendingIds ?? [],
      },
    });
  };
  const flushObservationEvents = (terminalType: string, payload: Record<string, unknown>) => {
    ensureCurrentTurnUserObservation();
    pushObservationEvent(terminalType, {
      payload,
      preview: terminalType,
    });
    clearObservationPulse();
    const batch = observationEvents.splice(0, observationEvents.length);
    deliverObservationBatch(batch, ["end_of_turn"], "end_of_turn");
  };
  // Seed the live view from the persisted vector merged with the provider's
  // start-up catalog. The provider snapshot alone carries an empty
  // `loadedSkills`, and the newer live `updatedAt` outranked the stored one in
  // the visibility payload, so every process restart displayed nothing loaded.
  const initialSkillVisibility = isRecord(session.runtimeSessionParams?.skillVisibility)
    ? mergeSkillVisibilitySnapshots(
        readSkillVisibilityFromParams(session.runtimeSessionParams),
        runtimeSession.skillVisibility,
      )
    : runtimeSession.skillVisibility;
  updateOwnedLiveState({
    activity: "thinking",
    summary: "runtime active",
    agentId: agent.id,
    runId,
    provider: runtimeSession.provider,
    model,
    source: streaming.currentSource,
    skills: initialSkillVisibility?.skills,
    loadedSkills: initialSkillVisibility?.loadedSkills,
  });
  // Tight timeout for the well-known codex bug: after we deliver a tool result,
  // codex's app-server occasionally drops the JSON-RPC callback and never asks
  // the model for the next step. The agent can't make progress until we abort.
  // Compaction is provider work and can legitimately exceed this window, so
  // suspend the watch until the provider leaves compacting status.
  // Override via `RAVI_RUNTIME_PROVIDER_INACTIVITY_MS`.
  const PROVIDER_INACTIVITY_TIMEOUT_MS = Math.max(
    1_000,
    Number(process.env.RAVI_RUNTIME_PROVIDER_INACTIVITY_MS) || 3 * 60 * 1000,
  );
  const PROVIDER_TURN_INACTIVITY_TIMEOUT_MS = Math.max(1_000, resolveRuntimeTurnInactivityMs());
  // Check often enough for the shortest window this provider can be held to.
  const PROVIDER_TURN_INACTIVITY_CHECK_MS = Math.min(
    30_000,
    Math.max(
      1_000,
      Math.floor(
        Math.min(
          PROVIDER_TURN_INACTIVITY_TIMEOUT_MS,
          runtimeCapabilities.turnLiveness?.firstOutputTimeoutMs ?? PROVIDER_TURN_INACTIVITY_TIMEOUT_MS,
        ) / 10,
      ),
    ),
  );
  const IDLE_SESSION_TTL_MS = resolveRuntimeIdleSessionTtlMs();
  const BACKGROUND_TASK_TTL_MS = resolveRuntimeBackgroundTaskTtlMs();
  let providerInactivityTimer: ReturnType<typeof setTimeout> | undefined;
  let providerInactivityWatchArmed = false;
  const readInactivityRecoveryCheckpoint = (): string | undefined => {
    const turnId = streaming.currentTraceTurnId;
    if (!turnId) return undefined;
    try {
      const turn = getSessionTurn(turnId);
      const objective = turn?.userPromptSha256 ? getSessionTraceBlob(turn.userPromptSha256)?.contentText : undefined;
      const events = listSessionEventsByTurn(turnId);
      return (
        buildInactivityRecoveryCheckpoint({
          objective,
          taskId: streaming.currentTaskBarrierTaskId,
          events,
        }) ?? undefined
      );
    } catch (error) {
      log.warn("Failed to build inactivity recovery checkpoint", { runId, sessionName, error });
      return undefined;
    }
  };
  /**
   * Continue the session after an inactivity watchdog fires.
   *
   * Ending the runtime here is what made a silent tool or provider look like a
   * dead agent: the turn died with no message, no reason, and the work in flight
   * was gone. Preserve what was queued, tell the session what happened, and let
   * it carry on.
   *
   * The terminal record MUST come before the teardown: it is what terminalizes
   * the durable crash-recovery attempt, and `clearTraceTurnState` refuses to run
   * while that attempt is still bound.
   */
  const recoverTurnAfterInactivity = (input: {
    reason: string;
    kind: "tool" | "provider";
    name: string;
    timeoutMs: number;
  }): void => {
    if (!ownsRuntimeSlot()) return;
    // A terminal already accepted by the host is settling the explicit abort.
    // A lease firing during its asynchronous emission must not replace that
    // intent with inactivity recovery. Before a terminal, keep the watchdog.
    if (streaming.pendingAbort && streaming.currentCrashRecoveryTerminal) return;
    const seconds = Math.round(input.timeoutMs / 1000);
    const subject = input.kind === "tool" ? `o tool \`${input.name}\`` : "o provider";
    const attempts = (inactivityRecoveryAttempts.get(sessionName) ?? 0) + 1;
    const exhausted = attempts > MAX_INACTIVITY_RECOVERIES;

    const checkpoint = streaming.currentTurnToolStarted === true ? readInactivityRecoveryCheckpoint() : undefined;
    const explain = (lines: string[]): string =>
      [
        `[System] Inatividade: ${subject} ficou ${seconds}s sem produzir evento.`,
        ...lines,
        "Se a tarefa e demorada, rode em background (nohup) e consulte em fatias curtas, declarando `timeout` no comando.",
        ...(checkpoint ? ["", checkpoint] : []),
      ].join("\n");

    const notice = createQueuedRuntimeUserMessage({
      prompt: exhausted
        ? explain([
            `Ja recuperei esta sessao ${attempts - 1} vezes seguidas sem progresso real.`,
            "Nao vou continuar tentando sozinho: preciso de intervencao.",
          ])
        : explain(["O turno nao foi encerrado: ele continua agora, a partir daqui."]),
      deliveryBarrier: "after_tool",
      deliveryBarrierSource: "inferred",
      ...streaming.currentTurnAuthority,
      ...continuationSource(),
      _agentId: streaming.sessionAgentId ?? agent.id,
      _runtimeProviderId: runtimeSession.provider,
    });

    stashOwnedPendingMessages({ crashRecovery });
    const queued = stashedMessages.get(sessionName) ?? [];
    notice.recoveryNotice = true;
    bindQueueOwner(streaming, [notice]);
    const deduped = notice.clientMessageId
      ? queued.filter((message) => message.clientMessageId !== notice.clientMessageId)
      : queued;

    if (exhausted) {
      // Stop retrying, but never silently: the terminal carries a reason a human
      // can act on, and the notice is still delivered to the session.
      inactivityRecoveryAttempts.set(sessionName, attempts);
      stashedMessages.set(sessionName, [notice, ...deduped]);
      log.error("Inactivity recovery budget exhausted", {
        runId,
        sessionName,
        reason: input.reason,
        kind: input.kind,
        name: input.name,
        attempts,
        budget: MAX_INACTIVITY_RECOVERIES,
      });
      recordTerminalTraceOnce({
        status: "failed",
        eventType: "turn.failed",
        abortReason: "inactivity_recovery_exhausted",
        error: `${attempts - 1} tentativas seguidas de recuperacao por inatividade (${input.kind}: ${input.name}) sem progresso real.`,
        payloadJson: {
          autoRecovered: false,
          kind: input.kind,
          name: input.name,
          timeoutMs: input.timeoutMs,
          attempts,
          budget: MAX_INACTIVITY_RECOVERIES,
        },
      });
      void emitHostRuntimeTerminal({
        type: "turn.failed",
        error: `${attempts - 1} tentativas seguidas de recuperacao por inatividade (${input.kind}: ${input.name}) sem progresso real.`,
        reason: "inactivity_recovery_exhausted",
        phase: "runtime.inactivity_recovery",
        autoRecovered: false,
        ...(streaming.currentSource ? { _source: streaming.currentSource } : {}),
      });
    } else {
      inactivityRecoveryAttempts.set(sessionName, attempts);
      stashedMessages.set(sessionName, [notice, ...deduped]);
      restartStashedReason = input.reason;

      log.warn("Continuing session after inactivity instead of ending it", {
        runId,
        sessionName,
        reason: input.reason,
        kind: input.kind,
        name: input.name,
        timeoutMs: input.timeoutMs,
        attempt: attempts,
        budget: MAX_INACTIVITY_RECOVERIES,
        stashedMessages: stashedMessages.get(sessionName)?.length ?? 0,
      });

      recordTerminalTraceOnce({
        status: "interrupted",
        eventType: "turn.interrupted",
        abortReason: input.reason,
        payloadJson: {
          autoRecovered: true,
          kind: input.kind,
          name: input.name,
          timeoutMs: input.timeoutMs,
          attempt: attempts,
          budget: MAX_INACTIVITY_RECOVERIES,
        },
      });
      // The session and its observers must see the interruption; a terminal that
      // only lands in the trace ledger leaves the channel with a dead turn.
      void emitHostRuntimeTerminal({
        type: "turn.interrupted",
        reason: input.reason,
        phase: "runtime.inactivity_recovery",
        autoRecovered: true,
        ...(streaming.currentSource ? { _source: streaming.currentSource } : {}),
      });
    }
    // Observers must see this turn end: the runtime is closed below without a provider terminal, and
    // a turn that dies on inactivity is exactly what an end-of-turn observer exists to catch.
    flushObservationEvents(exhausted ? "turn.failed" : "turn.interrupt", {
      provider: runtimeSession.provider,
      reason: exhausted ? "inactivity_recovery_exhausted" : input.reason,
      kind: input.kind,
      name: input.name,
      timeoutMs: input.timeoutMs,
      autoRecovered: !exhausted,
    });
    recordTraceEvent({
      turnId: streaming.currentTraceTurnId,
      provider: runtimeSession.provider,
      model,
      eventType: "session.inactivity_recovered",
      eventGroup: "session",
      status: "recovering",
      source: streaming.currentSource,
      payloadJson: {
        reason: input.reason,
        kind: input.kind,
        name: input.name,
        timeoutMs: input.timeoutMs,
        stashedMessages: stashedMessages.get(sessionName)?.length ?? 0,
      },
    });
    updateOwnedLiveState({
      activity: "thinking",
      summary: "continuando apos inatividade",
      agentId: agent.id,
      runId,
      provider: runtimeSession.provider,
      model,
      source: streaming.currentSource,
    });

    streaming.currentTurnToolStarted = false;
    resetTurnToolContinuationLedger(turnToolContinuation);
    streaming.currentTurnInputMutated = false;
    streaming.currentTurnProviderAcknowledged = false;
    streaming.internalAbortReason = input.reason;
    streaming.interrupted = true;
    streaming.done = true;
    streaming.currentChannelBackend = undefined;
    if (!streaming.abortController.signal.aborted) {
      streaming.abortController.abort();
    }
    signalTurnComplete();
    clearTraceTurnState();
    void closeRuntimeSession();
  };

  const toolLivenessLease = createToolLivenessLease({
    inactivityTimeoutMs: DEFAULT_TOOL_INACTIVITY_TIMEOUT_MS,
    onInactive: (toolUseId, timeoutMs) => {
      if (!streaming.toolRunning || streaming.currentToolId !== toolUseId) return;
      const inactiveTool = streaming.currentToolName ?? "unknown";
      log.warn("Tool inactive - continuing session", {
        sessionName,
        tool: inactiveTool,
        toolId: toolUseId,
        timeoutMs,
      });
      pushObservationEvent("tool.inactive", {
        preview: inactiveTool,
        payload: {
          toolId: toolUseId,
          toolName: inactiveTool,
          timeoutMs,
        },
      });
      safeEmit(`ravi.session.${sessionName}.runtime`, {
        type: "tool.inactive",
        reason: TOOL_INACTIVITY_REASON,
        tool: inactiveTool,
        toolId: toolUseId,
        timeoutMs,
        sessionName,
      }).catch(() => {});
      // A stuck tool is not an answer, but it is also not a reason to end the
      // session in the dark. Tell the session and keep going.
      recoverTurnAfterInactivity({
        reason: TOOL_INACTIVITY_REASON,
        kind: "tool",
        name: inactiveTool,
        timeoutMs,
      });
    },
  });

  const approvalWaits = createApprovalWaitLeaseTracker({
    lease: toolLivenessLease,
    currentTool: () =>
      streaming.toolRunning && streaming.currentToolId
        ? { id: streaming.currentToolId, name: streaming.currentToolName, input: streaming.currentToolInput }
        : undefined,
  });
  streaming.externalApprovalWait = approvalWaits;

  /**
   * Destino do chat para saída do turno, conforme `.ravi/specs/sessions/attach/SPEC.md`.
   * Attach decide qual chat recebe a saída externa da sessão.
   *
   * Quatro casos distintos, e a diferença importa:
   * - `target`: há chat resolvido.
   * - `sentinel`: agente sentinela observa em silêncio; a emissão acontece sem
   *   destino (comportamento histórico) e o gateway descarta.
   * - `suppressed`: supressão do turno ou sessão observadora: nem emite.
   * - `unresolved`: deveria haver destino e não há: não emite e avisa.
   */
  const resolveChatEmitTarget = ():
    | { kind: "target"; target: NonNullable<ReturnType<typeof resolveSessionOutputTargetPreserving>["target"]> }
    | { kind: "sentinel" | "suppressed" | "unresolved" } => {
    if (streaming.suppressChatEmit || isObserverRuntimeSessionName(sessionName)) {
      log.debug("Chat emit suppressed", {
        sessionName,
        reason: streaming.suppressChatEmit ? "turn_suppress" : "observer_session",
      });
      return { kind: "suppressed" };
    }
    // The main session can have an unrelated attached chat or a previous turn's target.
    if (streaming.currentTurnAuthority?._cronReplyMissing) {
      return { kind: streaming.agentMode === "sentinel" ? "suppressed" : "unresolved" };
    }
    if (streaming.currentReplyTarget) {
      return { kind: "target", target: streaming.currentReplyTarget };
    }
    const resolution = resolveSessionOutputTargetPreserving({
      sessionKey: session.sessionKey,
      fallback: streaming.currentSource,
      previous: streaming.lastBoundReplyTarget,
    });
    if (resolution.target) {
      streaming.currentReplyTarget = { ...resolution.target };
      streaming.lastBoundReplyTarget = { ...resolution.target };
      return { kind: "target", target: resolution.target };
    }
    return { kind: streaming.agentMode === "sentinel" ? "sentinel" : "unresolved" };
  };

  /**
   * Whether an agent reply of this turn lands in a chat: a resolved chat target, or a channel
   * backend the turn answers through. Suppressed turns, sentinels and sessions with no chat at all
   * (a headless worker, a cron or trigger run) do not.
   */
  const replyReachesChat = (): boolean => {
    const emit = resolveChatEmitTarget();
    return emit.kind === "target" || (emit.kind !== "suppressed" && streaming.currentChannelBackend !== undefined);
  };

  const slowToolWatchConfig = resolveSlowToolWatchConfig();
  let slowToolTimer: ReturnType<typeof setTimeout> | undefined;

  const clearSlowToolNotice = () => {
    if (slowToolTimer !== undefined) {
      clearTimeout(slowToolTimer);
      slowToolTimer = undefined;
    }
  };

  /**
   * Enquanto uma tool roda: mantém a presença viva e publica o estado ao vivo.
   *
   * Nada aqui vira mensagem no chat. Estado operacional é estado — contínuo,
   * sobrescrito, visível no UI. Mensagem é discreta e acumula, e foi exatamente
   * isso que transformou "transparência" em spam na primeira versão.
   */
  const armSlowToolNotice = (toolId: string, toolName: string) => {
    clearSlowToolNotice();

    const tick = () => {
      slowToolTimer = undefined;
      if (!streaming.toolRunning || streaming.currentToolId !== toolId || !streaming.turnActive || streaming.done) {
        return;
      }
      const now = Date.now();
      const elapsedMs = now - (streaming.toolStartTime ?? now);

      // Renova a presença: a sessão está ocupada, não morta.
      void safeEmit(`ravi.session.${sessionName}.runtime`, {
        type: "tool.running",
        tool: toolName,
        toolId,
        elapsedMs,
        sessionName,
      }).catch(() => {});

      // Re-check immediately before writing. A turn can complete between the
      // opening guard and this patch; a late write would resurrect busy/blocked
      // after idle.
      if (
        shouldPublishSlowToolLiveState({
          toolRunning: streaming.toolRunning,
          currentToolId: streaming.currentToolId,
          armedToolId: toolId,
          elapsedMs,
          announceAfterMs: slowToolWatchConfig.announceAfterMs,
          turnActive: streaming.turnActive,
          sessionDone: streaming.done,
        })
      ) {
        updateOwnedLiveState({
          ...buildSlowToolLivePatch(toolName, elapsedMs, streaming.pendingMessages.length),
          agentId: agent.id,
          runId,
          provider: runtimeSession.provider,
          model,
        });
      }

      slowToolTimer = setTimeout(tick, slowToolWatchConfig.tickMs);
      slowToolTimer.unref?.();
    };

    slowToolTimer = setTimeout(tick, slowToolWatchConfig.tickMs);
    slowToolTimer.unref?.();
  };
  const clearProviderInactivityWatch = () => {
    providerInactivityWatchArmed = false;
    if (providerInactivityTimer !== undefined) {
      clearTimeout(providerInactivityTimer);
      providerInactivityTimer = undefined;
    }
  };
  const armProviderInactivityWatch = () => {
    clearProviderInactivityWatch();
    if (streaming.done || !streaming.turnActive || streaming.abortController.signal.aborted) return;
    // Keep the watch armed while suspended, including result-delivered events
    // that arrive during compaction. The next non-compacting status starts a
    // fresh inactivity window rather than charging for compaction time.
    providerInactivityWatchArmed = true;
    if (streaming.compacting) return;
    providerInactivityTimer = setTimeout(() => {
      providerInactivityTimer = undefined;
      providerInactivityWatchArmed = false;
      if (streaming.done || !streaming.turnActive || streaming.compacting || streaming.abortController.signal.aborted)
        return;
      // A running tool owns its own window: the provider is not the one being
      // waited on, so tool time must not be charged to the provider.
      if (streaming.toolRunning) {
        armProviderInactivityWatch();
        return;
      }
      log.warn("Provider inactive - continuing session", {
        sessionName,
        timeoutMs: PROVIDER_INACTIVITY_TIMEOUT_MS,
      });
      safeEmit(`ravi.session.${sessionName}.runtime`, {
        type: "provider.inactive",
        timeoutMs: PROVIDER_INACTIVITY_TIMEOUT_MS,
        sessionName,
      }).catch(() => {});
      recoverTurnAfterInactivity({
        reason: PROVIDER_INACTIVE_AFTER_TOOL_REASON,
        kind: "provider",
        name: runtimeSession.provider,
        timeoutMs: PROVIDER_INACTIVITY_TIMEOUT_MS,
      });
    }, PROVIDER_INACTIVITY_TIMEOUT_MS);
  };
  const clearIdleSessionEvictionTimer = () => {
    if (streaming.idleSessionEvictionTimer) {
      clearTimeout(streaming.idleSessionEvictionTimer);
      streaming.idleSessionEvictionTimer = undefined;
    }
  };
  /**
   * Entrega pela fila durável um aviso de background. Se nem a fila aceitar, o
   * motivo fica no trace da sessão: ninguém pode ficar sem resposta em silêncio.
   */
  /**
   * A origem da task (dono persistido e execução de automação) é fixada no início, nunca no fim: depois da
   * poda a conversa visível sobrevive igual, e o executor de contingência não é o dono (B2 e B5 da #1500).
   */
  const nativeTaskOrigin = (capturedAt: NativeTaskOrigin["capturedAt"]) =>
    resolveNativeTaskOrigin(nativeTaskOwnerOf(streaming, session.sessionKey, agent.id), capturedAt);
  const wakeSessionForBackgroundWork = (prompt: string, meta: BackgroundWakeMeta) => {
    // O desfecho de uma task terminada fica pendente na sessão até a fila
    // aceitar; o de uma task perdida sai depois do despejo, sem sessão para segurar.
    void deliverBackgroundWake({
      sessionName,
      prompt,
      meta,
      ...(meta.kind === "native_task_finished" ? { holder: streaming } : {}),
      // Cada tentativa confere que o nome ainda é da chave e do dono da origem: outro dono nunca recebe o
      // desfecho, e a recusa definitiva não é repetida (B5 da #1500).
      ...(meta.originSessionKey ? { publish: originGuardedWakePublisher(meta) } : {}),
      onAttemptFailed: ({ error, attempt, willRetry, retryInMs }) => {
        log.error("Could not wake session for background work", { sessionName, meta, attempt, willRetry, error });
        recordTraceEvent({
          provider: runtimeSession.provider,
          model,
          eventType: willRetry ? "background_task.delivery_retrying" : "background_task.delivery_failed",
          eventGroup: "session",
          status: "failed",
          source: null,
          payloadJson: {
            ...meta,
            prompt,
            attempt,
            ...(retryInMs !== undefined ? { retryInMs } : {}),
            error: error instanceof Error ? error.message : String(error),
          },
        });
      },
    });
  };
  const reportLostBackgroundTasks = (tasks: NativeBackgroundTask[], idleMs: number) => {
    // Uma task de cada execução: o aviso é admitido, ou barrado, pela origem do grupo.
    for (const group of groupNativeTasksByOrigin(tasks))
      wakeSessionForBackgroundWork(
        buildBackgroundTaskLostPrompt({ tasks: group, idleMs }),
        nativeTaskWakeMeta("native_task_lost", group),
      );
  };
  const scheduleIdleSessionEviction = (delayMs = IDLE_SESSION_TTL_MS) => {
    if (!ownsRuntimeSlot() || IDLE_SESSION_TTL_MS <= 0) {
      return;
    }
    clearIdleSessionEvictionTimer();
    const scheduledAt = Date.now();
    streaming.idleSessionEvictionTimer = setTimeout(() => {
      streaming.idleSessionEvictionTimer = undefined;
      if (
        !ownsRuntimeSlot() ||
        streaming.done ||
        streaming.starting ||
        streaming.turnActive ||
        streaming.compacting ||
        streaming.toolRunning ||
        streaming.pendingMessages.length > 0
      ) {
        return;
      }

      let held = false;
      try {
        held = options.isRuntimeSessionHeld?.(sessionName) === true;
      } catch (error) {
        log.warn("Runtime session hold check failed", { sessionName, error });
      }
      if (held) {
        // A call is open: idle between turns is not idle. Look again after another TTL.
        scheduleIdleSessionEviction();
        return;
      }

      const now = Date.now();
      const idleMs = Math.max(now - (streaming.lastActivity || scheduledAt), now - scheduledAt);
      const decision = decideIdleEviction({
        sessionName,
        holder: streaming,
        idleMs: Math.max(idleMs, IDLE_SESSION_TTL_MS),
        idleTtlMs: IDLE_SESSION_TTL_MS,
        backgroundTtlMs: BACKGROUND_TASK_TTL_MS,
      });
      if (!decision.evict) {
        if (decision.reason === "background_work") {
          log.info("Idle session kept alive by pending background work", {
            sessionName,
            idleMs,
            nativeTasks: decision.work.nativeTasks.map((task) => task.taskId),
            jobs: decision.work.jobIds,
          });
          scheduleIdleSessionEviction(decision.retryInMs);
        }
        return;
      }

      const reason = decision.reason === "background_task_ttl" ? BACKGROUND_TASK_LOST_REASON : IDLE_SESSION_TTL_REASON;
      log.info("Evicting idle runtime session", {
        runId,
        sessionName,
        reason,
        timeoutMs: decision.reason === "background_task_ttl" ? BACKGROUND_TASK_TTL_MS : IDLE_SESSION_TTL_MS,
      });
      recordTraceEvent({
        provider: runtimeSession.provider,
        model,
        eventType: "session.idle_evicted",
        eventGroup: "session",
        status: "evicted",
        source: streaming.currentSource,
        payloadJson: {
          reason,
          timeoutMs: decision.reason === "background_task_ttl" ? BACKGROUND_TASK_TTL_MS : IDLE_SESSION_TTL_MS,
          lastActivity: streaming.lastActivity,
          ...(decision.reason === "background_task_ttl"
            ? {
                lostNativeTasks: decision.lostNativeTasks.map((task) => task.taskId),
                pendingJobs: decision.work.jobIds,
              }
            : {}),
        },
      });
      shutdownRuntimeStreamingSession(streaming, reason);
      reportLostBackgroundTasks(decision.lostNativeTasks, idleMs);
    }, delayMs);
    streaming.idleSessionEvictionTimer.unref?.();
  };
  const clearActiveToolState = () => {
    toolLivenessLease.clear();
    clearSlowToolNotice();
    streaming.toolRunning = false;
    streaming.toolResultDeliveryPending = false;
    streaming.currentToolId = undefined;
    streaming.currentToolName = undefined;
    streaming.currentToolInput = undefined;
    streaming.toolStartTime = undefined;
    streaming.currentToolSafety = null;
  };
  const finishActiveToolBarrier = async () => {
    clearActiveToolState();
    if (!ownsRuntimeSlot()) return;

    if (streaming.pendingAbort) {
      if (streaming.pendingMessages.length > 0) {
        log.info("Stashing aborted messages (deferred)", {
          sessionName,
          count: streaming.pendingMessages.length,
        });
        stashOwnedPendingMessages({ crashRecovery });
      }
      log.info("Executing deferred abort after tool barrier released", {
        sessionName,
      });
      streaming.internalAbortReason = streaming.internalAbortReason ?? "deferred_abort";
      recordTraceEvent({
        turnId: streaming.currentTraceTurnId,
        provider: runtimeSession.provider,
        model,
        eventType: "session.abort",
        eventGroup: "session",
        status: "requested",
        source: streaming.currentSource,
        payloadJson: {
          reason: streaming.internalAbortReason,
          deferred: true,
          toolCompleted: true,
        },
      });
      recordTerminalTraceOnce({
        status: "aborted",
        eventType: "turn.interrupted",
        abortReason: streaming.internalAbortReason,
        payloadJson: {
          reason: streaming.internalAbortReason,
          deferred: true,
        },
      });
      revokeAgentRuntimeContextsForSession(session.sessionKey, {
        reason: streaming.internalAbortReason,
      });
      streaming.abortController.abort();
      if (streamingSessions.delete(sessionName)) {
        drainPendingStarts();
      }
      return;
    }

    try {
      await onToolBarrierReleased?.(sessionName);
    } catch (error) {
      log.warn("Failed to release queued prompts after tool completion", {
        sessionName,
        error,
      });
    }
  };
  const terminateTurnAfterFatalTool = (failure: FatalToolFailure) => {
    if (!ownsRuntimeSlot() || streaming.done || streaming.abortController.signal.aborted) {
      return;
    }

    streaming.pendingMessages = getCrashRecoveryReplayablePendingRuntimeMessages(streaming, crashRecovery);
    const stashedCount = stashOwnedPendingMessages({ crashRecovery });
    if (stashedCount > 0) {
      restartStashedReason = FATAL_TOOL_FAILURE_REASON;
    }

    log.warn("Fatal tool failure — closing unterminated turn", {
      runId,
      sessionName,
      tool: streaming.currentToolName ?? failure.summary,
      reason: failure.reason,
      exitCode: failure.exitCode,
      pendingMessages: streaming.pendingMessages.length,
      stashedMessages: stashedCount,
    });
    recordTraceEvent({
      turnId: streaming.currentTraceTurnId,
      provider: runtimeSession.provider,
      model,
      eventType: "session.fatal_tool",
      eventGroup: "session",
      status: "failed",
      source: streaming.currentSource,
      payloadJson: {
        reason: FATAL_TOOL_FAILURE_REASON,
        signal: failure.reason ?? null,
        exitCode: failure.exitCode ?? null,
        toolId: streaming.currentToolId ?? streaming.lastToolFailure?.toolId ?? null,
        toolName: streaming.currentToolName ?? streaming.lastToolFailure?.toolName ?? null,
        pendingMessages: streaming.pendingMessages.length,
        stashedMessages: stashedCount,
        autoRecovered: stashedCount > 0,
      },
      preview: failure.reason ?? FATAL_TOOL_FAILURE_REASON,
    });
    recordTerminalTraceOnce({
      status: "failed",
      eventType: "turn.failed",
      abortReason: FATAL_TOOL_FAILURE_REASON,
      error: failure.summary,
      payloadJson: {
        reason: FATAL_TOOL_FAILURE_REASON,
        signal: failure.reason ?? null,
        exitCode: failure.exitCode ?? null,
        autoRecovered: stashedCount > 0,
      },
    });
    flushObservationEvents("turn.failed", {
      provider: runtimeSession.provider,
      reason: FATAL_TOOL_FAILURE_REASON,
      signal: failure.reason ?? null,
      exitCode: failure.exitCode ?? null,
      autoRecovered: stashedCount > 0,
    });
    void emitHostRuntimeTerminal({
      type: "turn.failed",
      error: failure.summary,
      recoverable: true,
      reason: FATAL_TOOL_FAILURE_REASON,
      signal: failure.reason ?? null,
      exitCode: failure.exitCode ?? null,
    });
    void safeEmit(`ravi.session.${sessionName}.runtime`, {
      type: "tool.fatal",
      reason: FATAL_TOOL_FAILURE_REASON,
      signal: failure.reason ?? null,
      exitCode: failure.exitCode ?? null,
      tool: streaming.currentToolName ?? streaming.lastToolFailure?.toolName ?? null,
      toolId: streaming.currentToolId ?? streaming.lastToolFailure?.toolId ?? null,
      sessionName,
    }).catch(() => {});

    streaming.interrupted = true;
    streaming.turnActive = false;
    streaming.internalAbortReason = FATAL_TOOL_FAILURE_REASON;
    clearActiveToolState();
    markOwnedLiveIdle("fatal tool failure");
    streaming.done = true;
    if (!streaming.abortController.signal.aborted) {
      streaming.abortController.abort();
    }
    signalTurnComplete();
    clearTraceTurnState();
    void closeRuntimeSession();
  };
  const recoveryReplies = new Set<string>();
  const signalTurnComplete = () => {
    for (const reply of recoveryReplies) settleFailureRecovery(reply, "failed");
    recoveryReplies.clear();
    clearProviderInactivityWatch();
    if (streaming.onTurnComplete) {
      streaming.onTurnComplete();
      streaming.onTurnComplete = null;
    }
  };

  // Cancellation is distinct from provider selection: recovery exits must
  // settle an explicit abort without turning it into a new physical delivery.
  const finishPendingTerminalAbort = (pendingAbortBeforeCleanup?: string): boolean => {
    if (!ownsRuntimeSlot()) return false;
    if (!streaming.pendingAbort && !pendingAbortBeforeCleanup) return false;
    stashOwnedPendingMessages({ crashRecovery });
    streaming.internalAbortReason = pendingAbortBeforeCleanup ?? streaming.internalAbortReason ?? "deferred_abort";
    revokeAgentRuntimeContextsForSession(session.sessionKey, { reason: streaming.internalAbortReason });
    restartStashedReason = undefined;
    streaming.done = true;
    streaming.pendingAbort = false;
    markOwnedLiveIdle("turn interrupted");
    return true;
  };

  // Run after terminal accounting and replay decisions, before waking the
  // generator. Existing recovery branches retain their own restart path.
  const finishPendingTerminalTransition = (
    terminal: "complete" | "failed" | "interrupted",
    pendingAbortBeforeCleanup?: string,
  ): boolean => {
    if (finishPendingTerminalAbort(pendingAbortBeforeCleanup)) return true;
    if (!ownsRuntimeSlot() || streaming.done || streaming.abortController.signal.aborted) return false;
    const configuredSession = getSession(session.sessionKey);
    if (
      !configuredSession ||
      (configuredSession.runtimeProviderConfigRevision ?? 0) ===
        (streaming.runtimeProviderConfigRevision ?? session.runtimeProviderConfigRevision ?? 0) ||
      resolveEffectiveSessionRuntime({
        session: configuredSession,
        agent: getAgent(configuredSession.agentId) ?? agent,
      }).provider.value === runtimeSession.provider
    ) {
      return false;
    }
    const successors = getPendingRuntimeTurnSuccessors(streaming);
    if (successors.length === 0) return false;

    // Unexpected interruption may replay A before B. Keep that existing safety
    // decision and its envelope; a completed/failed A is never replayed here.
    const pending =
      terminal === "interrupted"
        ? getCrashRecoveryReplayablePendingRuntimeMessages(streaming, crashRecovery)
        : successors;
    stashedMessages.set(sessionName, copyTerminalQueue(streaming, pending));
    restartStashedReason = "provider_change";
    streaming.internalAbortReason = "provider_change";
    streaming.done = true;
    recordTraceEvent({
      eventType: "dispatch.restart_requested",
      eventGroup: "dispatch",
      status: "requested",
      payloadJson: { reason: "provider_change", queuedSuccessors: successors.length, terminal },
    });
    return true;
  };

  const emitLegacyProviderEvent = async (event: Record<string, unknown>) => {
    const legacyEventTopicSuffix = runtimeCapabilities.legacyEventTopicSuffix;
    if (!legacyEventTopicSuffix) {
      return;
    }

    // Include _source on turn-ending events so any gateway daemon can stop typing.
    // In multi-daemon mode the daemon that processes the prompt may differ from
    // the daemon that received the inbound message (which set activeTargets locally).
    const augmented = {
      ...event,
      ...(streaming.currentTurnProvenance ? { _turnProvenance: streaming.currentTurnProvenance } : {}),
      ...((event.type === "result" || event.type === "silent") && streaming.currentSource
        ? { _source: streaming.currentSource }
        : {}),
    };
    await safeEmit(`ravi.session.${sessionName}.${legacyEventTopicSuffix}`, augmented);
  };

  // An unregistered response has no gateway receipt. Carry the loss on both
  // logical terminal paths, scoped to the admission even when the host is reused.
  let cronIssue: { runId: string; reason: CronDeliveryIssue } | undefined;
  const noteCronIssue = (runId: string, reason: CronDeliveryIssue) => {
    if (cronIssue?.runId !== runId || cronIssue.reason !== "missing_target") cronIssue = { runId, reason };
  };

  const emitRuntimeEvent = async (event: Record<string, unknown>) => {
    let deliveryIssue: CronDeliveryIssue | undefined;
    if (event.type === "turn.complete" || event.type === "turn.failed" || event.type === "turn.interrupted") {
      streaming.runtimeTerminalSseEmitted = true;
      if (cronIssue && cronIssue.runId === streaming.currentTurnProvenance?.cronRunId) {
        deliveryIssue = cronIssue.reason;
        if (event.turnReplayed !== true) cronIssue = undefined;
      }
      // A physical failure can be hidden by a retry. Record only a logical
      // terminal, before best-effort transport, against its winning attempt.
      const terminal = streaming.currentCrashRecoveryTerminal;
      if (
        streaming.currentTurnProvenance?.cronRunId &&
        terminal?.attemptId &&
        streaming.currentTraceTurnId &&
        event.turnReplayed !== true &&
        event.type === runtimeTurnAttemptTerminalEventType(terminal.status)
      ) {
        recordTraceEvent({
          turnId: streaming.currentTraceTurnId,
          eventType: "cron.turn_terminal",
          eventGroup: "turn",
          status: event.type.slice(5),
          timestamp: terminal.completedAt,
          payloadJson: { attemptId: terminal.attemptId, ...(deliveryIssue ? { deliveryIssue } : {}) },
        });
      }
    }
    const augmented = {
      ...event,
      ...(deliveryIssue ? { _cronDeliveryIssue: deliveryIssue } : {}),
      ...(streaming.currentBridgeTurnId ? { _bridgeTurnId: streaming.currentBridgeTurnId } : {}),
      // The waiting producers whose prompts this physical turn carries (voice door ownership).
      _correlationIds: streaming.currentTurnCorrelationIds ?? [],
      ...(streaming.currentSource ? { _source: streaming.currentSource } : {}),
      ...(!streaming.suppressChatEmit && !isObserverRuntimeSessionName(sessionName) && streaming.currentReplyTarget
        ? { _replyTarget: streaming.currentReplyTarget }
        : {}),
      ...(streaming.currentTurnProvenance ? { _turnProvenance: streaming.currentTurnProvenance } : {}),
    };
    await safeEmit(`ravi.session.${sessionName}.runtime`, augmented);
  };
  const emitHostRuntimeTerminal = async (event: Record<string, unknown>) => {
    if (streaming.runtimeTerminalSseEmitted) {
      return;
    }
    await emitRuntimeEvent(event);
  };

  interface PendingProviderRawEvent {
    event: Extract<RuntimeEvent, { type: "provider.raw" }>;
    safetyFenced: boolean;
  }

  const pendingProviderRawEvents: PendingProviderRawEvent[] = [];
  let suppressProviderRawForCurrentTurn = false;
  const canReleaseProviderRawEvent = () =>
    crashRecovery?.acceptingDeliveries === true && !crashRecovery.ownershipFailure;
  const removePendingProviderRawEvent = (pending: PendingProviderRawEvent) => {
    const index = pendingProviderRawEvents.indexOf(pending);
    if (index >= 0) pendingProviderRawEvents.splice(index, 1);
  };
  const releasePendingProviderRawEvent = async (pending: PendingProviderRawEvent | undefined) => {
    if (!pending) return;
    removePendingProviderRawEvent(pending);
    if (suppressProviderRawForCurrentTurn || !pending.safetyFenced || !canReleaseProviderRawEvent()) return;

    await emitLegacyProviderEvent(redactGeneratedImageProviderRawEvent(pending.event.rawEvent, pending.event.metadata));
    await emitRuntimeEvent(
      buildProviderRawRuntimeEvent(runtimeSession.provider, pending.event.rawEvent, pending.event.metadata),
    );
  };
  const settlePreviousProviderRawEvents = async () => {
    const previous = pendingProviderRawEvents.splice(0);
    for (const pending of previous) {
      // Structural lifecycle events such as item.started/item.completed/status
      // do not prove that assistant content or tool arguments crossed a durable
      // replay-safety fence. Drop their raw envelopes fail-closed.
      if (!pending.safetyFenced || suppressProviderRawForCurrentTurn || !canReleaseProviderRawEvent()) continue;
      await emitLegacyProviderEvent(
        redactGeneratedImageProviderRawEvent(pending.event.rawEvent, pending.event.metadata),
      );
      await emitRuntimeEvent(
        buildProviderRawRuntimeEvent(runtimeSession.provider, pending.event.rawEvent, pending.event.metadata),
      );
    }
  };
  const correlatePendingProviderRawEvent = (event: RuntimeEvent): PendingProviderRawEvent | undefined => {
    if (!("rawEvent" in event) || !event.rawEvent) return undefined;
    for (let index = pendingProviderRawEvents.length - 1; index >= 0; index--) {
      const pending = pendingProviderRawEvents[index];
      if (pending?.event.rawEvent !== event.rawEvent) continue;
      return pending;
    }
    return undefined;
  };
  const fencePendingProviderRawEvent = (pending: PendingProviderRawEvent | undefined) => {
    if (pending) pending.safetyFenced = true;
  };

  /**
   * Captures a logical terminal before any stream/diagnostic await. Extra
   * recovery stays with this handle, physical terminal latch and full accepted
   * binding; it never obtains authority from a successor's current source.
   * Initial cancellation projection remains separate from permission to retry.
   */
  const captureChannelTerminalProjection = (event: RuntimeEvent, text?: string) => {
    if (
      !streaming.currentChannelBackend ||
      (event.type !== "turn.complete" && event.type !== "turn.failed" && event.type !== "turn.interrupted")
    )
      return undefined;
    const metadata = structuredClone(streaming.currentChannelBackend);
    const capturedEvent = structuredClone(stripRuntimeRawEvent(event)) as RuntimeEvent;
    const handle = streaming.queryHandle;
    const traceTurnId = streaming.currentTraceTurnId;
    const terminal = streaming.currentCrashRecoveryTerminal;
    const bootEpoch = crashRecovery?.bootEpoch;
    const cancellationAlreadyRequested =
      streaming.pendingAbort || isExplicitLocalRuntimeAbort(streaming.internalAbortReason);
    /** Slot retirement alone never substitutes for the captured request and lease identities. */
    const matchesCapturedIdentity = () =>
      streaming.queryHandle === handle &&
      streaming.currentTraceTurnId === traceTurnId &&
      streaming.currentCrashRecoveryTerminal === terminal &&
      isDeepStrictEqual(streaming.currentChannelBackend, metadata) &&
      (!crashRecovery || (crashRecovery.bootEpoch === bootEpoch && !crashRecovery.ownershipFailure));
    /**
     * An explicit cancellation may retire the slot before its first logical
     * terminal. Permit that initial settlement only while every captured identity
     * still matches and no replacement owns the slot; retries remain stricter.
     */
    const ownsProjection = () =>
      (streamingSessions.get(sessionName) === streaming ||
        (!streamingSessions.get(sessionName) &&
          (cancellationAlreadyRequested ||
            streaming.pendingAbort ||
            isExplicitLocalRuntimeAbort(streaming.internalAbortReason)))) &&
      matchesCapturedIdentity();
    /** No new work after cancellation, handle retirement, accepted yield or lease loss. */
    const mayRecover = () =>
      ownsProjection() &&
      streamingSessions.get(sessionName) === streaming &&
      !cancellationAlreadyRequested &&
      !streaming.done &&
      !streaming.abortController.signal.aborted &&
      !streaming.pendingAbort &&
      !isExplicitLocalRuntimeAbort(streaming.internalAbortReason) &&
      !streaming.currentTurnYieldContinuationId &&
      (!crashRecovery || crashRecovery.acceptingDeliveries);
    return {
      metadata,
      traceTurnId,
      event: capturedEvent,
      responseText: text,
      occurredAt: terminal?.completedAt ?? Date.now(),
      ownsProjection,
      matchesCapturedIdentity,
      mayRecover,
    };
  };
  type CapturedChannelTerminalProjection = NonNullable<ReturnType<typeof captureChannelTerminalProjection>>;

  /**
   * Projects against the supplied request binding and revalidated owner fence.
   * A yielding physical attempt leaves its logical request open. For automatic
   * Slack replies, preparation has no DB/cleanup effects and local readiness
   * changes only after terminal/manifest commit; a later sink failure does not
   * prevent releasing the committed final's media through its separate sink.
   */
  const projectRuntimeEventToChannel = async (
    event: RuntimeEvent,
    projectedResponseText?: string,
    metadata = streaming.currentChannelBackend,
    mayProject: () => boolean = () => true,
    capturedTerminal?: CapturedChannelTerminalProjection,
  ) => {
    if (!metadata || !mayProject()) return [];
    const projectionTraceTurnId = capturedTerminal ? capturedTerminal.traceTurnId : streaming.currentTraceTurnId;
    // The physical turn ends, but its queued continuation still owns this channel request.
    if (
      streaming.currentTurnYieldContinuationId &&
      !streaming.internalAbortReason &&
      (event.type === "turn.interrupted" || event.type === "turn.complete")
    ) {
      return [];
    }
    const toolProjection =
      event.type === "tool.started"
        ? {
            toolPresentation: buildRuntimeToolPresentation(event.toolUse.name, event.toolUse.input),
          }
        : event.type === "tool.completed"
          ? {
              toolPresentation: buildRuntimeToolPresentation(
                streaming.currentToolName ?? event.toolName ?? "tool",
                streaming.currentToolInput,
              ),
              ...(streaming.toolStartTime === undefined
                ? {}
                : {
                    toolDurationMs: Date.now() - streaming.toolStartTime,
                  }),
            }
          : {};
    let automaticReply: AutomaticSlackReply | undefined;
    let terminalManifestReady = false;
    let projected: Awaited<ReturnType<typeof projectChannelRuntimeEvent>> = [];
    try {
      automaticReply = automaticSlackReply(metadata);
      projected = await projectChannelRuntimeEvent({
        metadata: { ...metadata, traceTurnId: projectionTraceTurnId },
        event: stripRuntimeRawEvent(event),
        // Initial running-state sinks can yield to another owner. The pure
        // guard is checked again inside each synchronous DB transaction attempt.
        beforeRecordEvent: mayProject,
        ...(event.type === "turn.complete" && !streaming.interrupted
          ? {
              onAssistantHandoff: (replyId: string) => {
                trackFailureRecovery(runtimeSession.provider, noticeSource(), replyId, true);
              },
            }
          : {}),
        ...(event.type === "turn.failed"
          ? {
              failureNotice: createFailureNotice(noticeSource(), runtimeSession.provider, event.error),
            }
          : {}),
        ...(capturedTerminal
          ? {
              occurredAt: capturedTerminal.occurredAt,
              terminalRecovery: {
                mayRecover: () => mayProject() && capturedTerminal.mayRecover(),
                onState: (state) => {
                  log.debug("Channel terminal persistence recovery", {
                    sessionName,
                    turnId: metadata.binding.turnId,
                    ...state,
                  });
                },
                onOutputState: (state) => {
                  log.debug("Channel terminal text handoff", {
                    sessionName,
                    turnId: metadata.binding.turnId,
                    ...state,
                  });
                },
              },
            }
          : {}),
        ...(projectedResponseText !== undefined ? { responseText: projectedResponseText } : {}),
        ...(automaticReply
          ? {
              /** Prepares terminal identity without DB writes or cleanup; only a final retains media. */
              prepareTerminalManifest: ({ state, output }) => {
                const kind = state === "interrupted" ? "cancelled" : state === "failed" ? "safe_error" : "final_answer";
                return prepareSlackAutomaticTerminalManifest({
                  ...automaticReply!.context,
                  kind,
                  text: output ? renderSlackBackendOutput(output) : "",
                  media: kind === "final_answer" ? automaticReply!.media : [],
                });
              },
              /** Marks local readiness after commit; the projector owns non-final allocation disposal. */
              afterRecordEvent: (_state, manifest) => {
                if (!manifest) return;
                // The DB terminal and complete manifest committed together.
                // No tentative attempt may consume pending media or readiness.
                automaticReply!.manifest = manifest;
                terminalManifestReady = true;
              },
            }
          : {}),
        ...toolProjection,
      });
    } catch (error) {
      log.warn("Channel runtime event projection failed", {
        sessionName,
        turnId: metadata.binding.turnId,
        eventType: event.type,
        errorKind: error instanceof Error ? error.name : typeof error,
      });
    }
    // Runtime notification and text publication have their own failure paths.
    // Once this terminal froze successfully, neither may discard its media.
    if (automaticReply && terminalManifestReady && event.type === "turn.complete") {
      try {
        await releaseAutomaticSlackMedia(automaticReply, event.metadata, projectionTraceTurnId);
      } catch (error) {
        log.warn("Automatic Slack media release failed", {
          sessionName,
          turnId: metadata.binding.turnId,
          errorKind: error instanceof Error ? error.name : typeof error,
        });
      }
    }
    return projected;
  };

  /**
   * A channel-backend turn holds its final answer until the terminal
   * projection, so text the model writes before calling a tool would otherwise
   * stay invisible until the whole turn ends. That text is progress, not the
   * answer: it is projected as commentary before the tool starts, and leaves
   * the terminal buffer only after the projection succeeded, so a sink that is
   * down (e.g. the channel runner restarting) keeps it for the terminal output.
   */
  const flushChannelBackendProgressText = async () => {
    if (!streaming.currentChannelBackend || streaming.agentMode === "sentinel" || streaming.interrupted) return;
    const pending = channelResponseText.trim();
    if (!pending) return;
    const projected = await projectRuntimeEventToChannel({
      type: "assistant.message",
      text: pending,
      metadata: { item: { phase: "commentary" } },
    });
    const delivered = projected.some((projectedEvent) => projectedEvent.kind === "turn.assistant_message");
    if (delivered && channelResponseText.trim() === pending) channelResponseText = "";
  };

  const recordProviderTurnInactivityTimeout = (
    idleMs: number,
    autoRecovered: boolean,
    watch: { timeoutMs: number; phase: "first_output" | "idle"; turnReplayed: boolean },
  ) => {
    const currentTurnId = streaming.currentTraceTurnId;
    const timeoutMs = watch.timeoutMs;
    const timeoutError =
      watch.phase === "first_output"
        ? `Provider produced no model output for ${timeoutMs}ms.`
        : `Provider produced no runtime events for ${timeoutMs}ms.`;
    if ((!currentTurnId || streaming.currentTraceTurnTerminalRecorded) && !streaming.currentCrashRecoveryAttemptId) {
      return;
    }

    log.warn("Provider turn inactive — aborting session", {
      runId,
      sessionName,
      turnId: currentTurnId,
      timeoutMs,
      phase: watch.phase,
      idleMs,
    });
    safeEmit(`ravi.session.${sessionName}.runtime`, {
      type: "provider.inactive",
      reason: PROVIDER_TURN_INACTIVITY_REASON,
      timeoutMs,
      phase: watch.phase,
      idleMs,
      sessionName,
      turnId: currentTurnId,
    }).catch(() => {});
    recordTraceEvent({
      turnId: currentTurnId,
      provider: runtimeSession.provider,
      model,
      eventType: "session.timeout",
      eventGroup: "session",
      status: "timeout",
      source: streaming.currentSource,
      payloadJson: {
        reason: PROVIDER_TURN_INACTIVITY_REASON,
        timeoutMs,
        idleMs,
        pendingMessages: streaming.pendingMessages.length,
        currentTurnPendingIds: streaming.currentTurnPendingIds ?? [],
      },
    });
    recordTerminalTraceOnce({
      status: "timeout",
      eventType: "turn.failed",
      abortReason: PROVIDER_TURN_INACTIVITY_REASON,
      error: timeoutError,
      payloadJson: {
        reason: PROVIDER_TURN_INACTIVITY_REASON,
        timeoutMs,
        idleMs,
        phase: watch.phase,
        autoRecovered,
        turnReplayed: watch.turnReplayed,
      },
    });
    flushObservationEvents("turn.failed", {
      provider: runtimeSession.provider,
      reason: PROVIDER_TURN_INACTIVITY_REASON,
      timeoutMs,
      idleMs,
      autoRecovered,
    });
    void emitHostRuntimeTerminal({
      type: "turn.failed",
      error: timeoutError,
      recoverable: true,
      reason: PROVIDER_TURN_INACTIVITY_REASON,
      timeoutMs,
      phase: watch.phase,
      idleMs,
      // The same input runs again as a new turn: whoever waits for this turn's outcome (a cron run)
      // must wait for that turn instead of recording this one.
      ...(watch.turnReplayed ? { turnReplayed: true } : {}),
    });
  };

  const recordUnterminatedTurnExit = (turnReplayed: boolean) => {
    const currentTurnId = streaming.currentTraceTurnId;
    const acceptedTerminal = streaming.currentCrashRecoveryTerminal;
    // Losing the live lease cannot revoke accounting for a physical failure
    // already accepted by the durable ledger. Without that proof, stay closed.
    const acceptedFailure = acceptedTerminal?.status === "failed" || acceptedTerminal?.status === "interrupted";
    const leaseLostAfterTerminal = crashRecovery?.ownershipFailure && !streaming.currentCrashRecoveryAttemptId;
    if (leaseLostAfterTerminal && !acceptedFailure) {
      return;
    }
    if ((!currentTurnId || streaming.currentTraceTurnTerminalRecorded) && !streaming.currentCrashRecoveryAttemptId) {
      return;
    }

    const reason =
      streaming.internalAbortReason ??
      (streaming.abortController.signal.aborted ? "runtime_aborted" : "runtime_event_loop_closed");
    const timedOut =
      reason === PROVIDER_INACTIVE_AFTER_TOOL_REASON ||
      reason === PROVIDER_TURN_INACTIVITY_REASON ||
      reason === TOOL_INACTIVITY_REASON;
    const status = streaming.currentCrashRecoveryTerminal?.status ?? (timedOut ? "timeout" : "aborted");
    const eventType = runtimeTurnAttemptTerminalEventType(status);

    if (leaseLostAfterTerminal) {
      // This latch proves only the old attempt's durable outcome. Complete its
      // historical usage without authorizing any diagnostic or terminal emit.
      recordTerminalTraceOnce({
        status,
        eventType,
        abortReason: reason,
        completedAt: acceptedTerminal?.completedAt,
        payloadJson: {
          reason,
          phase: "runtime.event_loop.finally",
          providerTerminalRecorded: true,
        },
      });
      return;
    }

    log.warn("Runtime event loop ended with unterminated active turn", {
      runId,
      sessionName,
      turnId: currentTurnId,
      reason,
      status,
      toolRunning: streaming.toolRunning,
      compacting: streaming.compacting,
      pendingMessages: streaming.pendingMessages.length,
      currentTurnPendingIds: streaming.currentTurnPendingIds ?? [],
    });

    recordTraceEvent({
      turnId: currentTurnId,
      provider: runtimeSession.provider,
      model,
      eventType: "session.unterminated_turn",
      eventGroup: "session",
      status,
      source: streaming.currentSource,
      payloadJson: {
        reason,
        phase: "runtime.event_loop.finally",
        activeTurn: streaming.turnActive,
        toolRunning: streaming.toolRunning,
        compacting: streaming.compacting,
        pendingMessages: streaming.pendingMessages.length,
        currentTurnPendingIds: streaming.currentTurnPendingIds ?? [],
      },
    });

    recordTerminalTraceOnce({
      status,
      eventType,
      abortReason: status === "complete" ? null : reason,
      error: timedOut ? `Runtime ended without a terminal provider event after ${reason}.` : null,
      completedAt: streaming.currentCrashRecoveryTerminal?.completedAt,
      payloadJson: {
        reason,
        phase: "runtime.event_loop.finally",
        autoRecovered: Boolean(restartStashedReason),
        providerTerminalRecorded: Boolean(streaming.currentCrashRecoveryTerminal),
      },
    });
    void emitHostRuntimeTerminal({
      type: eventType,
      ...(eventType === "turn.failed"
        ? {
            error: timedOut
              ? `Runtime ended without a terminal provider event after ${reason}.`
              : `Runtime ended without a terminal provider event (${reason}).`,
            recoverable: true,
          }
        : {}),
      reason,
      phase: "runtime.event_loop.finally",
      ...(turnReplayed ? { turnReplayed: true } : {}),
    });
  };

  /**
   * The loop closed between turns (the last turn already has its terminal).
   * Prompts queued behind that turn never reached the provider; without a
   * restart they would stay in this dead session object and be lost.
   */
  const recoverQueueBehindSettledTurn = () => {
    if (!ownsRuntimeSlot()) return;
    const reason =
      streaming.internalAbortReason ??
      (streaming.abortController.signal.aborted ? "runtime_aborted" : "runtime_event_loop_closed");
    if (reason !== "runtime_event_loop_closed" || streaming.toolRunning || !crashRecovery?.acceptingDeliveries) {
      return;
    }
    // Only successors: the finished turn's own prompt is never replayed here,
    // whatever its terminal was.
    const successors = getPendingRuntimeTurnSuccessors(streaming);
    if (successors.length === 0) {
      return;
    }
    stashedMessages.set(sessionName, copyTerminalQueue(streaming, successors));
    restartStashedReason = reason;
    log.warn("Restarting runtime to deliver prompts queued behind a finished turn", {
      runId,
      sessionName,
      reason,
      stashedMessages: successors.length,
    });
  };

  const prepareUnterminatedTurnRecovery = () => {
    if (!ownsRuntimeSlot()) return;
    if (streaming.durableTurnPreparationFailed) {
      if (!restartStashedReason) {
        // The prompt was never yielded to the provider. Preserve it even when
        // the failed attempt write made the coordinator reject new work;
        // shutdown snapshots still need the exact original envelope.
        if (stashOwnedPendingMessages({ crashRecovery })) {
          // A previous pull may have spent the last restart receipt. Carry
          // proof for the remaining inputs, even if a client ID was prepared.
          const stash = stashedMessages.get(sessionName) ?? [];
          markUnhandedAfterFailure(streaming, stash);
          for (const atom of stash) {
            const prompt = atom.launchPrompt;
            if (!prompt || !atom.unhandedAfterFailure) continue;
            atom.launchPrompt = {
              ...prompt,
              [recoveryTarget]: prompt[recoveryTarget] ?? {
                sessionKey: session.sessionKey,
                createdAt: session.createdAt,
              },
            };
          }
        }
      }
      if (restartStashedReason || !crashRecovery?.acceptingDeliveries) {
        return;
      }
      const stashedCount = stashedMessages.get(sessionName)?.length ?? 0;
      if (stashedCount === 0) {
        return;
      }
      restartStashedReason = "runtime_event_loop_closed";
      log.warn("Retrying runtime after durable turn preparation failed", {
        runId,
        sessionName,
        reason: restartStashedReason,
        stashedMessages: stashedCount,
      });
      return;
    }

    const currentTurnId = streaming.currentTraceTurnId;
    if (restartStashedReason) {
      return;
    }
    if (!currentTurnId || streaming.currentTraceTurnTerminalRecorded || streaming.currentCrashRecoveryTerminal) {
      recoverQueueBehindSettledTurn();
      return;
    }

    const reason =
      streaming.internalAbortReason ??
      (streaming.abortController.signal.aborted ? "runtime_aborted" : "runtime_event_loop_closed");

    if (reason !== "runtime_event_loop_closed") {
      return;
    }
    if (streaming.pendingMessages.length === 0 || streaming.toolRunning) {
      return;
    }

    const attemptId = streaming.currentCrashRecoveryAttemptId;
    if (!attemptId || !crashRecovery?.acceptingDeliveries) {
      return;
    }
    const activeAttempt = crashRecovery.getActiveTurnAttempt(attemptId);
    if (!activeAttempt) {
      return;
    }
    const safety = getRuntimeTurnReplaySafety(streaming, crashRecovery);
    const reconcileCurrentTurn = runtimeSession.ambiguousTurnRecoveryStrategy === "reconcile_by_client_message_id";
    const stashedCount = stashOwnedCurrentTurnMessages({
      crashRecovery,
      reconcileCurrentTurn,
    });
    if (stashedCount === 0) {
      return;
    }

    restartStashedReason = reason;
    log.warn("Recovering unterminated runtime turn by replaying pending messages", {
      runId,
      sessionName,
      turnId: currentTurnId,
      reason,
      stashedMessages: stashedCount,
      recoveryStrategy: reconcileCurrentTurn ? "provider_reconciliation" : "safe_replay",
      terminalReplayAllowed: safety.replayable,
    });
    return stashedTurnInput(streaming.currentTurnPendingIds);
  };

  const projectUnterminatedChannelTurn = async (terminalRecordedBeforeFinalization: boolean) => {
    if (
      !streaming.currentChannelBackend ||
      terminalRecordedBeforeFinalization ||
      restartStashedReason ||
      (crashRecovery?.ownershipFailure && !streaming.currentCrashRecoveryAttemptId)
    ) {
      return;
    }
    const reason =
      streaming.internalAbortReason ??
      (streaming.abortController.signal.aborted ? "runtime_aborted" : "runtime_event_loop_closed");
    const timedOut =
      reason === PROVIDER_INACTIVE_AFTER_TOOL_REASON ||
      reason === PROVIDER_TURN_INACTIVITY_REASON ||
      reason === TOOL_INACTIVITY_REASON;
    await projectRuntimeEventToChannel(
      timedOut
        ? {
            type: "turn.failed",
            error: "Runtime ended before a terminal provider event",
            recoverable: true,
          }
        : { type: "turn.interrupted" },
    );
  };

  const patchLiveState = (
    input: Parameters<typeof updateRuntimeLiveState>[1],
    skillVisibility?: RuntimeSkillVisibilitySnapshot,
  ) =>
    updateOwnedLiveState({
      ...input,
      ...(skillVisibility
        ? {
            skills: skillVisibility.skills,
            loadedSkills: skillVisibility.loadedSkills,
          }
        : {}),
    });

  const runtimeSkillVisibilityFromParams = (params: Record<string, unknown> | undefined) => {
    if (isRecord(params?.skillVisibility)) {
      return readSkillVisibilityFromParams(params);
    }
    if (isRecord(session.runtimeSessionParams?.skillVisibility)) {
      return readSkillVisibilityFromParams(session.runtimeSessionParams);
    }
    return runtimeSession.skillVisibility;
  };

  const refreshRuntimeSessionParamsFromDb = () => {
    const freshSession = getSession(session.sessionKey);
    if (freshSession?.runtimeSessionParams) {
      session.runtimeSessionParams = freshSession.runtimeSessionParams;
    }
  };

  const mergeRuntimeSessionParams = (
    params: Record<string, unknown> | undefined,
  ): Record<string, unknown> | undefined => {
    if (!isRecord(session.runtimeSessionParams?.skillVisibility) && !isRecord(params?.skillVisibility)) {
      return params;
    }
    const storedSkillVisibility = isRecord(session.runtimeSessionParams?.skillVisibility)
      ? readSkillVisibilityFromParams(session.runtimeSessionParams)
      : undefined;
    const incomingSkillVisibility = isRecord(params?.skillVisibility)
      ? readSkillVisibilityFromParams(params)
      : undefined;
    const skillVisibility = mergeSkillVisibilitySnapshots(storedSkillVisibility, incomingSkillVisibility);
    return {
      ...(params ?? {}),
      skillVisibility,
    };
  };

  // Configuration can rematerialize the next provider while this handle still
  // owns an active turn. Check under the write lock so a late completion or
  // telemetry write cannot restore that handle's incompatible native state.
  // The revision distinguishes an explicit clear (even of a null override) and
  // ABA from an unchanged launch. Compatible providers can keep continuity.
  const persistCurrentProviderState = (write: () => void): boolean => {
    if (!ownsRuntimeSlot()) return false;
    const saved = executeWrite(
      getDb(),
      () => {
        const current = getSession(session.sessionKey);
        if (!current) return null;
        const unchanged =
          (current.runtimeProviderConfigRevision ?? 0) === providerConfigurationRevision &&
          current.runtimeProvider === lastPersistedProvider &&
          current.runtimeProviderOverride === lastPersistedOverride;
        if (
          !unchanged &&
          resolveEffectiveSessionRuntime({ session: current, agent: getAgent(current.agentId) ?? agent }).provider
            .value !== runtimeSession.provider
        ) {
          return null;
        }
        write();
        return current;
      },
      { label: "runtime_provider_state" },
    );
    if (saved) {
      lastPersistedProvider = runtimeSession.provider;
      lastPersistedOverride = saved.runtimeProviderOverride;
      providerConfigurationRevision = saved.runtimeProviderConfigRevision ?? 0;
    }
    return saved !== null;
  };

  const persistRuntimeSkillVisibility = (skillVisibility: RuntimeSkillVisibilitySnapshot) => {
    const runtimeSessionParams: Record<string, unknown> = {
      ...(isRecord(session.runtimeSessionParams) ? session.runtimeSessionParams : {}),
      skillVisibility,
    };
    const persistedSessionId =
      session.runtimeSessionDisplayId ??
      session.providerSessionId ??
      session.sdkSessionId ??
      (typeof runtimeSessionParams.sessionId === "string" ? runtimeSessionParams.sessionId : undefined);

    session.runtimeSessionParams = runtimeSessionParams;
    runtimeSession.skillVisibility = skillVisibility;
    const lastUsedMatchesCurrent =
      Boolean(session.runtimeProvider) && session.runtimeProvider === runtimeSession.provider;
    if (!lastUsedMatchesCurrent) {
      return runtimeSessionParams;
    }
    persistCurrentProviderState(() => {
      if (persistedSessionId) {
        updateProviderSession(session.sessionKey, runtimeSession.provider, persistedSessionId, {
          runtimeSessionParams,
          runtimeSessionDisplayId: session.runtimeSessionDisplayId ?? persistedSessionId,
        });
      } else {
        updateRuntimeProviderState(session.sessionKey, runtimeSession.provider, {
          runtimeSessionParams,
        });
      }
    });
    return runtimeSessionParams;
  };

  const persistPiContextSaturation = (usedTokens: number, limitTokens: number) => {
    if (!ownsRuntimeSlot()) return;
    const runtimeSessionParams: Record<string, unknown> = {
      ...(isRecord(session.runtimeSessionParams) ? session.runtimeSessionParams : {}),
      contextWindow: limitTokens,
    };
    session.runtimeSessionParams = runtimeSessionParams;
    session.contextTokens = usedTokens;
    updateTokens(session.sessionKey, session.inputTokens ?? 0, session.outputTokens ?? 0, usedTokens);
    const persistedSessionId =
      session.runtimeSessionDisplayId ??
      session.providerSessionId ??
      session.sdkSessionId ??
      (typeof runtimeSessionParams.sessionId === "string" ? runtimeSessionParams.sessionId : undefined);
    const providerUnset = !session.runtimeProvider;
    const lastUsedMatchesCurrent = session.runtimeProvider === runtimeSession.provider;
    if (!lastUsedMatchesCurrent && !providerUnset) return;
    persistCurrentProviderState(() => {
      if (persistedSessionId) {
        updateProviderSession(session.sessionKey, runtimeSession.provider, persistedSessionId, {
          runtimeSessionParams,
          runtimeSessionDisplayId: session.runtimeSessionDisplayId ?? persistedSessionId,
        });
      } else {
        updateRuntimeProviderState(session.sessionKey, runtimeSession.provider, { runtimeSessionParams });
      }
    });
  };

  /**
   * Publish a skill-load observation to the trace ledger and the runtime
   * stream. `skill.visibility.loaded` is the event the telemetry counts; skill
   * gate deliveries used to be persisted without ever reaching it, which is
   * why the metric collapsed once the soft gate replaced `ravi skills show`.
   */
  const announceLoadedSkills = async (
    skillVisibility: RuntimeSkillVisibilitySnapshot,
    payload: Record<string, unknown>,
  ) => {
    recordTraceEvent({
      turnId: streaming.currentTraceTurnId,
      provider: runtimeSession.provider,
      model,
      eventType: "skill.visibility.loaded",
      eventGroup: "runtime",
      status: "complete",
      payloadJson: {
        ...payload,
        loadedSkills: skillVisibility.loadedSkills,
        skillVisibility,
      },
      preview: skillVisibility.loadedSkills.join(", "),
    });
    await emitRuntimeEvent({
      type: "skill.visibility.loaded",
      provider: runtimeSession.provider,
      skillVisibility,
      loadedSkills: skillVisibility.loadedSkills,
      ...payload,
    });
  };

  // The gate already wrote the vector to the DB and refreshed
  // `session.runtimeSessionParams`; this mirrors it into the live view and the
  // telemetry inside the same turn instead of waiting for turn.complete.
  streaming.onSkillGatePersisted = (skillVisibility, info) => {
    runtimeSession.skillVisibility = skillVisibility;
    // The gate names the catalog alias (`ravi-system-routes-manager`) but may
    // have marked the record the provider advertises under the short id
    // (`routes-manager`); report the ids that actually sit in the vector.
    const markedSkills = skillVisibility.loadedSkills.filter((loadedSkill) =>
      skillIdentifiersMatch(loadedSkill, info.skill),
    );
    patchLiveState(
      {
        activity: "thinking",
        summary: `${info.skill} delivered by skill gate for ${info.toolName}`,
        agentId: agent.id,
        runId,
        provider: runtimeSession.provider,
        model,
        toolName: info.toolName,
        source: streaming.currentSource,
      },
      skillVisibility,
    );
    announceLoadedSkills(skillVisibility, {
      origin: "skill-gate",
      toolName: info.toolName,
      skill: info.skill,
      newlyLoaded: markedSkills.length > 0 ? markedSkills : [info.skill],
    }).catch((err) => log.warn("Failed to announce skill-gate load", { sessionName, error: err }));
  };

  // Replay detection compares against final rows only: commentary is history,
  // but it never stood as an answer the provider could mash back in.
  const recentAssistantContents = (): string[] => {
    try {
      return getRecentHistory(sessionName, 48)
        .filter((message) => isFinalAssistantMessage(message))
        .map((message) => message.content);
    } catch (error) {
      log.warn("Assistant history unavailable for delivery cleanup", { sessionName, error });
      return [];
    }
  };

  /**
   * Materialize one utterance with its class (sessions/turn-output inv. 1-2, 8):
   * independent of any chat target, and an exact same-turn replay writes nothing.
   */
  const persistVisibleAssistantMessage = (text: string, utteranceClass: UtteranceClass = "final") => {
    const trimmedVisible = text.trim();
    if (!trimmedVisible) return;
    try {
      const written = saveMessage(
        sessionName,
        "assistant",
        trimmedVisible,
        session.providerSessionId ?? session.sdkSessionId ?? null,
        {
          agentId: streaming.agentId,
          channel: streaming.currentSource?.channel,
          accountId: streaming.currentSource?.accountId,
          chatId: streaming.currentSource?.chatId,
          sourceMessageId: streaming.currentSource?.sourceMessageId,
          utteranceClass,
          turnId: streaming.currentTraceTurnId ?? null,
        },
      );
      // An exact replay proves the row is durable too.
      turnOutputCounts[utteranceClass] += 1;
      if (!written)
        log.info("Skipped same-turn assistant replay", { sessionName, utteranceClass, chars: trimmedVisible.length });
    } catch (error) {
      log.error("Failed to materialize assistant output; continuing delivery", {
        sessionName,
        utteranceClass,
        turnId: streaming.currentTraceTurnId,
        error: String(error),
      });
    }
  };

  const emitResponse = async (
    text: string,
    metadata?: RuntimeEventMetadata,
    traceTurnId = streaming.currentTraceTurnId,
    noticeEmitId?: string,
    assistantReply = false,
  ) => {
    const mediaParts = isCommentaryResponse(metadata) ? [] : pendingGeneratedMedia.splice(0);
    const channelBackendOwnsText = streaming.currentChannelBackend !== undefined;
    if (channelBackendOwnsText && mediaParts.length === 0) {
      log.debug("Channel backend response deferred to terminal projection", {
        sessionName,
        turnId: streaming.currentChannelBackend?.binding.turnId,
      });
      return;
    }
    const responseText = channelBackendOwnsText ? "" : text;
    const emitId =
      noticeEmitId ??
      (mediaParts.length > 0
        ? `media-${createHash("sha256")
            .update(mediaParts.map((media) => media.idempotencyKey ?? media.filePath).join("\n"))
            .digest("hex")
            .slice(0, 16)}`
        : randomUUID());
    // Resolve the target chat per `.ravi/specs/sessions/attach/SPEC.md`.
    // Attach selects the chat that receives this session's external output.
    // Sentinel agents observe silently → no target.
    const chatTarget = resolveChatEmitTarget();
    if (chatTarget.kind === "suppressed") {
      clearPendingGeneratedMedia();
      return;
    }
    const provenance = streaming.currentTurnProvenance;
    const delivery =
      (assistantReply || mediaParts.length > 0) &&
      provenance?.origin === "cron" &&
      provenance.cronRunId &&
      provenance.automationId?.startsWith("cron:")
        ? { runId: provenance.cronRunId, jobId: provenance.automationId.slice(5) }
        : undefined;
    if (chatTarget.kind === "unresolved") {
      if (delivery && (streaming.currentSource || streaming.currentTurnAuthority?._cronReplyExpected)) {
        noteCronIssue(delivery.runId, "missing_target");
      }
      log.warn("Response target unresolved — dropping emit", {
        sessionName,
        source: "unresolved",
      });
      clearPendingGeneratedMedia();
      return;
    }
    const resolvedTarget = chatTarget.kind === "target" ? chatTarget.target : undefined;
    const resolvedSource = chatTarget.kind === "target" ? "resolved" : "sentinel";
    const content =
      mediaParts.length > 0
        ? ([
            ...mediaParts.map((media) => ({ type: "media" as const, media })),
            ...(responseText.trim() ? [{ type: "text" as const, text: responseText }] : []),
          ] satisfies ResponseContentPart[])
        : undefined;
    if (
      assistantReply &&
      resolvedTarget &&
      responseText.trim() &&
      trackFailureRecovery(runtimeSession.provider, noticeSource(), emitId, false)
    ) {
      recoveryReplies.add(emitId);
    }
    log.info("Emitting response", {
      sessionName,
      emitId,
      textLen: responseText.length,
      mediaCount: mediaParts.length,
      targetSource: resolvedSource,
      channelBackendOwnsText,
    });
    let tracked = false;
    if (resolvedTarget && delivery) {
      try {
        tracked = expectCronDelivery(delivery, sessionName, emitId);
      } catch (error) {
        log.warn("Cron delivery registration failed, publishing once without tracking", { error, emitId });
      }
      if (!tracked) noteCronIssue(delivery.runId, "unconfirmed");
    }
    await nats.emit(`ravi.session.${sessionName}.response`, {
      ...(tracked ? { _cronDelivery: delivery } : {}),
      traceTurnId,
      response: responseText,
      ...(content ? { content } : {}),
      target: resolvedTarget,
      ...(metadata ? { metadata } : {}),
      _emitId: emitId,
      _instanceId: instanceId,
      _pid: process.pid,
      _v: 2,
    });
  };

  const emitChunk = async (text: string, metadata?: RuntimeEventMetadata) => {
    await safeEmit(`ravi.session.${sessionName}.stream`, {
      chunk: text,
      ...(streaming.currentSource ? { _source: streaming.currentSource } : {}),
      ...(metadata ? { metadata } : {}),
    });
  };

  let chunkEmitTail: Promise<void> = Promise.resolve();
  const queueChunkEmit = (text: string, metadata?: RuntimeEventMetadata) => {
    chunkEmitTail = chunkEmitTail
      .catch(() => {})
      .then(() => emitChunk(text, metadata))
      .catch((error) => {
        log.warn("Failed to emit stream chunk", { sessionName, error });
      });
  };

  const runtimeEventIterator = runtimeSession.events[Symbol.asyncIterator]();
  let runtimeSessionClosePromise: Promise<void> | null = null;
  const closeRuntimeSession = (): Promise<void> => {
    if (runtimeSessionClosePromise) {
      return runtimeSessionClosePromise;
    }

    const closeResources = async () => {
      if (streaming.internalAbortReason === PROVIDER_TURN_INACTIVITY_REASON) {
        try {
          // Inactivity is a turn-level failure. Give the provider a chance to
          // terminate that turn before releasing its transport so a resumed
          // session does not inherit an ambiguous in-flight operation.
          await runtimeSession.interrupt();
        } catch (error) {
          log.warn("Failed to interrupt inactive provider turn before close", {
            runId,
            sessionName,
            provider: runtimeSession.provider,
            error,
          });
        }
      }
      await Promise.all([
        (async () => {
          try {
            await runtimeSession.close?.();
          } catch (error) {
            log.warn("Failed to close runtime session handle", {
              runId,
              sessionName,
              provider: runtimeSession.provider,
              error,
            });
          }
        })(),
        (async () => {
          try {
            await runtimeEventIterator.return?.();
          } catch (error) {
            log.warn("Failed to close runtime event iterator", {
              runId,
              sessionName,
              provider: runtimeSession.provider,
              error,
            });
          }
        })(),
      ]);
    };

    let timeout: ReturnType<typeof setTimeout> | undefined;
    runtimeSessionClosePromise = Promise.race([
      closeResources(),
      new Promise<void>((resolve) => {
        timeout = setTimeout(() => {
          log.warn("Timed out closing runtime session resources", {
            runId,
            sessionName,
            provider: runtimeSession.provider,
            timeoutMs: RUNTIME_SESSION_CLOSE_TIMEOUT_MS,
          });
          resolve();
        }, RUNTIME_SESSION_CLOSE_TIMEOUT_MS);
        timeout.unref?.();
      }),
    ]).finally(() => {
      if (timeout) clearTimeout(timeout);
    });
    return runtimeSessionClosePromise;
  };
  // Trace turn that last showed model output; the first-output watch applies until it matches.
  let modelOutputTurnId: string | null | undefined;
  const readNextRuntimeEvent = async (): Promise<IteratorResult<RuntimeEvent>> => {
    const nextEvent = runtimeEventIterator.next();
    let interval: ReturnType<typeof setInterval> | undefined;
    let removeAbortListener: (() => void) | undefined;
    let timedOut = false;
    const timeout = new Promise<IteratorResult<RuntimeEvent>>((resolve) => {
      interval = setInterval(() => {
        if (!ownsRuntimeSlot() || timedOut || streaming.done || streaming.abortController.signal.aborted) return;
        if (!streaming.turnActive || streaming.toolRunning || streaming.compacting) return;

        const idleMs = Date.now() - streaming.lastActivity;
        const deadline = resolveProviderTurnInactivityDeadline({
          liveness: runtimeCapabilities.turnLiveness,
          modelOutputSeen:
            modelOutputTurnId !== undefined && modelOutputTurnId === (streaming.currentTraceTurnId ?? null),
          awaitingApproval: approvalWaits.pending() > 0,
          idleTimeoutMs: PROVIDER_TURN_INACTIVITY_TIMEOUT_MS,
        });
        if (idleMs < deadline.timeoutMs) return;

        timedOut = true;
        const safety = getRuntimeTurnReplaySafety(streaming, crashRecovery);
        const reconcileCurrentTurn = runtimeSession.ambiguousTurnRecoveryStrategy === "reconcile_by_client_message_id";
        // A stream that never answered is the common case of a dead provider (see the runtime spec):
        // when every tool passes a durable host gate, "no tool marker" is proof the turn left no
        // effect, so the input runs again once instead of being lost with the turn.
        const replayDecision = decideSilentTurnReplay({
          liveness: runtimeCapabilities.turnLiveness,
          safety,
          volatileToolStarted: streaming.currentTurnToolStarted === true,
          volatileInputMutated: streaming.currentTurnInputMutated === true,
          priorReplays: countSilentTurnReplays(streaming),
        });
        const currentTurnIds = currentTurnInputIds(streaming);
        const stashedCount = stashOwnedPendingMessages({
          crashRecovery,
          reconcileCurrentTurn,
          replaySilentTurn: replayDecision.replay,
        });
        // The turn is re-run only if its own input made it into the stash: a superseded turn stashes
        // only its successors, and whoever waits on this turn (a cron run) must not wait on theirs.
        const stashed = stashedMessages.get(sessionName) ?? [];
        const currentTurnStashed =
          currentTurnIds.size === 0
            ? stashedCount > 0
            : stashed.some((message) => message.pendingId !== undefined && currentTurnIds.has(message.pendingId));
        recordProviderTurnInactivityTimeout(idleMs, stashedCount > 0, {
          timeoutMs: deadline.timeoutMs,
          phase: deadline.phase,
          turnReplayed: replayDecision.replay && currentTurnStashed,
        });
        if (stashedCount > 0) {
          restartStashedReason = PROVIDER_TURN_INACTIVITY_REASON;
          if (reconcileCurrentTurn && !safety.replayable) {
            log.warn("Provider inactivity recovery will reconcile without terminal replay authority", {
              runId,
              sessionName,
              startedTool: safety.startedTool,
              materializedOutput: safety.materializedOutput,
              durableBinding: safety.durableBinding,
            });
          }
        } else {
          log.warn("Provider inactivity left nothing to re-run", {
            runId,
            sessionName,
            reason: replayDecision.reason,
            detail: describeSilentTurnReplayRefusal(replayDecision.reason),
            startedTool: safety.startedTool,
            materializedOutput: safety.materializedOutput,
            durableBinding: safety.durableBinding,
          });
        }
        streaming.interrupted = true;
        streaming.turnActive = false;
        streaming.internalAbortReason = PROVIDER_TURN_INACTIVITY_REASON;
        clearActiveToolState();
        markOwnedLiveIdle("provider turn inactive");
        streaming.done = true;
        if (!streaming.abortController.signal.aborted) {
          streaming.abortController.abort();
        }
        signalTurnComplete();
        clearTraceTurnState();
        void closeRuntimeSession();
        resolve({ done: true, value: undefined as never });
      }, PROVIDER_TURN_INACTIVITY_CHECK_MS);
      interval.unref?.();
    });
    const abort = new Promise<IteratorResult<RuntimeEvent>>((resolve) => {
      const signal = streaming.abortController.signal;
      if (signal.aborted) {
        resolve({ done: true, value: undefined as never });
        return;
      }
      const onAbort = () => resolve({ done: true, value: undefined as never });
      signal.addEventListener("abort", onAbort, { once: true });
      removeAbortListener = () => signal.removeEventListener("abort", onAbort);
    });

    try {
      return await Promise.race([nextEvent, timeout, abort]);
    } finally {
      if (interval) clearInterval(interval);
      removeAbortListener?.();
    }
  };

  try {
    while (!streaming.done) {
      const next = await readNextRuntimeEvent();
      if (next.done) {
        break;
      }
      let event = next.value;
      if (streaming.done) {
        break;
      }
      // An approved edit belongs to the existing call. Never project its arguments
      // into the trace, emit a second start or disturb the pending provider envelope.
      if (event.type === "tool.command_rewritten") {
        observeGhCreation(event);
        continue;
      }

      if (event.type !== "turn.interrupted") streaming.currentTurnProviderAcknowledged = true;
      // The provider took the turn: only now is a restart notice written into it consumed.
      if (runtimeEventAcknowledgesTurn(event.type)) {
        acknowledgeRuntimeRestartNotice(streaming);
        acknowledgeRestartHandoffs(streaming);
      }
      if (event.type === "turn.complete") {
        const blockedComplete = resolveHostTurnCompleteAfterTools({
          provider: runtimeSession.provider,
          issuedTools: turnToolContinuation.issued,
          openToolNames: listOpenTurnToolNames(turnToolContinuation),
          postToolAssistantChars: turnToolContinuation.postToolAssistantChars,
        });
        if (blockedComplete) {
          log.warn("Refusing user-visible turn.complete after tools without continuation", {
            runId,
            sessionName,
            provider: runtimeSession.provider,
            code: blockedComplete.code,
            openTools: listOpenTurnToolNames(turnToolContinuation),
            postToolAssistantChars: turnToolContinuation.postToolAssistantChars,
          });
          event = {
            type: "turn.failed",
            error: blockedComplete.error,
            recoverable: true,
            usage: event.usage,
            rawEvent: event.rawEvent,
            metadata: event.metadata,
          };
        }
      }
      if (
        event.type === "turn.complete" &&
        (streaming._providerAuthFailure ||
          isRuntimeProviderLoginStub(responseText, { provider: runtimeSession.provider }))
      ) {
        const error = streaming._providerAuthFailure ?? responseText.trim();
        streaming._providerAuthFailure = undefined;
        responseText = "";
        channelResponseText = "";
        deliveredVisibleThisTurn.length = 0;
        event = {
          type: "turn.failed",
          error,
          recoverable: false,
          usage: event.usage,
          rawEvent: event.rawEvent,
        };
      }
      const awaitsToolResultDelivery =
        event.type === "tool.completed" &&
        runtimeSession.provider === "codex" &&
        event.metadata?.item?.type === "dynamic_tool_call";
      if (awaitsToolResultDelivery) {
        // Codex queues the synthetic completion before its JSON-RPC callback
        // write resolves. Close every interrupt lane before asynchronous event
        // projection gives another inbound dispatch a chance to run.
        streaming.toolResultDeliveryPending = true;
      }
      providerRawEventCount++;
      streaming.lastActivity = Date.now();
      if (isModelOutputEvent(event)) modelOutputTurnId = streaming.currentTraceTurnId ?? null;
      if (ownsRuntimeSlot()) {
        noteRuntimeTurnSignal(sessionName, streaming.currentTraceTurnId, streaming.lastActivity);
        const attemptId = streaming.currentCrashRecoveryAttemptId;
        const turnId = streaming.currentTraceTurnId;
        const bootEpoch = crashRecovery?.bootEpoch;
        if (attemptId && turnId && bootEpoch) {
          try {
            recordTurnProgress(
              { attemptId, turnId, bootEpoch, sessionKey: session.sessionKey },
              streaming.lastActivity,
            );
          } catch (error) {
            // Observation must not terminate provider work. Keep failures visible
            // without logging every streamed token during a storage incident.
            if (streaming.lastActivity - progressWarningAt >= 60_000) {
              progressWarningAt = streaming.lastActivity;
              log.warn("Failed to persist runtime turn progress", { sessionName, turnId, attemptId, error });
            }
          }
        }
      }
      // Update compaction before asynchronous projection so the after-tool
      // watch cannot expire while handling the compaction-start event itself.
      const wasCompacting = streaming.compacting;
      if (event.type === "status") streaming.compacting = event.status === "compacting";
      countCompactionEntry(streaming, event, wasCompacting);

      // Any event from the provider counts as activity — reset the inactivity watchdog.
      // The watchdog is armed after tool.result_delivered (Codex) or after
      // tool.completed for providers that finish the tool in-process (Grok/Claude/Pi).
      if (providerInactivityWatchArmed && event.type !== "tool.result_delivered") {
        armProviderInactivityWatch();
      }

      // Liveness-only signal: it has already reset the watchdogs above and
      // carries nothing else to project or deliver after the bounded watermark.
      if (event.type === "provider.activity") {
        continue;
      }

      const logLevel = runtimeEventLogLevel(event.type);
      log[logLevel]("Runtime event", {
        runId,
        seq: providerRawEventCount,
        type: event.type,
        sessionName,
      });

      // Provider adapters commonly surface the native envelope before its
      // canonical assistant/tool event. Hold that raw envelope until the
      // canonical event has crossed its durable write-ahead fence.
      if (event.type === "provider.raw") {
        const backgroundTask = observeNativeBackgroundTaskEvent(
          streaming,
          event.rawEvent,
          Date.now(),
          nativeTaskOrigin,
        );
        if (backgroundTask.kind !== "ignored") {
          recordTraceEvent({
            provider: runtimeSession.provider,
            model,
            eventType: backgroundTask.kind === "started" ? "background_task.started" : "background_task.finished",
            eventGroup: "session",
            status: backgroundTask.kind === "started" ? "running" : backgroundTask.status,
            payloadJson: {
              taskId: backgroundTask.task.taskId,
              toolUseId: backgroundTask.task.toolUseId ?? null,
              description: backgroundTask.task.description ?? null,
              turnActive: streaming.turnActive,
              // O boot lê dono e execução daqui, não do agente que gravou o evento (o executor).
              ...(backgroundTask.task.origin
                ? {
                    ownerAgentId: backgroundTask.task.origin.ownerAgentId,
                    automationRunId: backgroundTask.task.origin.automationRunId,
                    originCapturedAt: backgroundTask.task.origin.capturedAt,
                    // Persisted so a restart still refuses an origin that could not be read at start.
                    ...(backgroundTask.task.origin.unresolved ? { originUnresolved: true } : {}),
                  }
                : {}),
            },
          });
          // Dentro de um turno o provider entrega a notificação ao próprio
          // modelo. Fora de turno ninguém começa um turno sozinho: a conclusão
          // entra pela fila durável e acorda a sessão.
          if (backgroundTask.kind === "finished" && !streaming.turnActive && !streaming.done) {
            wakeSessionForBackgroundWork(
              buildNativeBackgroundTaskOutcomePrompt(backgroundTask),
              nativeTaskWakeMeta("native_task_finished", [backgroundTask.task]),
            );
          }
        }
        await settlePreviousProviderRawEvents();
        pendingProviderRawEvents.push({ event, safetyFenced: false });
        continue;
      }
      const correlatedProviderRawEvent = correlatePendingProviderRawEvent(event);

      // Safety markers are write-ahead fences for crash classification. A
      // completed/delivered tool event defensively proves that a tool started
      // even if the provider omitted or Ravi missed the corresponding start.
      if (event.type === "tool.started" || event.type === "tool.completed" || event.type === "tool.result_delivered") {
        markCurrentTurnAttemptSafety({ startedTool: true });
        fencePendingProviderRawEvent(correlatedProviderRawEvent);
      }

      observeGhCreation(event);
      if (event.type === "tool.progress") {
        if (!toolLivenessLease.progress(event.toolUseId)) {
          log.debug("Ignoring progress for inactive tool", {
            sessionName,
            toolId: event.toolUseId,
          });
        }
        continue;
      }

      const receivedFailureClassification =
        event.type === "turn.failed"
          ? (() => {
              const internalAbortReason = streaming.internalAbortReason;
              const openToolsOrInterruptRecoverable = isRecoverableOpenToolsOrInterruptFailure({
                error: event.error,
                recoverable: event.recoverable,
                interrupted: streaming.interrupted,
                internalAbortReason,
              });
              const replayable = getRuntimeTurnReplaySafety(streaming, crashRecovery).replayable;
              const transportRecoverable =
                event.recoverable !== false &&
                replayable &&
                (event.failureKind === "transport" || isAlreadyProcessingFailure(event));
              const openToolsRecoverable = event.recoverable !== false && isOpenToolsTurnFailure(event.error);
              return {
                internalAbortReason,
                suppressedRecoverable: openToolsOrInterruptRecoverable || transportRecoverable,
                recoveryReason: transportRecoverable
                  ? PROVIDER_TRANSPORT_FAILURE_REASON
                  : openToolsRecoverable && !streaming.interrupted && !internalAbortReason
                    ? OPEN_TOOLS_RECOVERABLE_FAILURE_REASON
                    : (internalAbortReason ?? "recoverable_interrupt_failure"),
              };
            })()
          : undefined;

      // Provider terminal events fence the physical delivery before any
      // projection, stream flush, persistence, or other asynchronous work.
      // The richer trace write below reuses this exact completion timestamp.
      const receivedTerminalStatus: RuntimeTurnAttemptTerminalStatus | undefined =
        event.type === "turn.complete"
          ? "complete"
          : event.type === "turn.interrupted"
            ? "interrupted"
            : event.type === "turn.failed"
              ? receivedFailureClassification?.suppressedRecoverable
                ? "interrupted"
                : "failed"
              : undefined;
      if (receivedTerminalStatus) {
        clearProviderInactivityWatch();
        // Closing the physical attempt releases its binding. Fence queued media
        // while it is still live, but only publish after completion wins.
        if (
          receivedTerminalStatus === "complete" &&
          !streaming.currentCrashRecoveryTerminal &&
          !streaming.interrupted &&
          pendingGeneratedMedia.length > 0
        ) {
          markCurrentTurnAttemptSafety({ materializedOutput: true });
        }
        const terminal = terminalizeCurrentCrashRecoveryAttempt(receivedTerminalStatus);
        if (!terminal) {
          log.warn("Ignoring provider terminal event after crash recovery ownership loss", {
            runId,
            sessionName,
            providerEvent: event.type,
            providerStatus: receivedTerminalStatus,
          });
          break;
        }
        if (terminal.status !== receivedTerminalStatus) {
          log.info("Ignoring provider terminal event after another terminal path won", {
            runId,
            sessionName,
            providerEvent: event.type,
            providerStatus: receivedTerminalStatus,
            winningStatus: terminal.status,
            completedAt: terminal.completedAt,
          });
          const winningType = runtimeTurnAttemptTerminalEventType(terminal.status);
          await emitHostRuntimeTerminal({
            type: winningType,
            ...(winningType === "turn.failed"
              ? { error: "Turn already terminalized by another path", recoverable: true }
              : {}),
            reason: "first_terminal_won",
            winningStatus: terminal.status,
          });
          break;
        }
        if (receivedTerminalStatus !== "complete") {
          if (event.type === "turn.failed" || event.type === "turn.interrupted") reportedTerminalUsage = event.usage;
          // Interrupted/failed native envelopes may contain partial assistant
          // content that was never accepted by response policy.
          suppressProviderRawForCurrentTurn = true;
        }
      }

      const capturedChannelTerminal = captureChannelTerminalProjection(
        event,
        event.type === "turn.complete" && streaming.agentMode !== "sentinel" ? channelResponseText : undefined,
      );
      const directInterruptedRequest =
        event.type === "turn.interrupted" ? captureDirectInterruptedRequest(streaming) : undefined;
      const emitDirectCronInterruption =
        event.type === "turn.interrupted" && streaming.currentTurnProvenance?.cronRunId
          ? (replayed: boolean) =>
              emitHostRuntimeTerminal({
                ...stripRuntimeRawEvent(event),
                provider: runtimeSession.provider,
                ...(replayed ? { turnReplayed: true } : {}),
              })
          : undefined;
      const directInterruptedWitness =
        directInterruptedRequest && streaming.currentCrashRecoveryTerminal?.status === "interrupted"
          ? {
              backend: streaming.currentChannelBackend,
              handle: streaming.queryHandle,
              traceTurnId: streaming.currentTraceTurnId,
              terminal: streaming.currentCrashRecoveryTerminal,
              bootEpoch: crashRecovery?.bootEpoch,
            }
          : undefined;
      /**
       * An in-place queue mutation rejects retention without transferring the
       * accepted physical attempt. Only its first canonical cancellation may
       * use this alias witness; added recovery keeps the strict snapshot fence.
       */
      const ownsInitialInterruptedAlias = () =>
        directInterruptedWitness !== undefined &&
        directInterruptedWitness.backend !== undefined &&
        streaming.currentChannelBackend === directInterruptedWitness.backend &&
        streaming.queryHandle === directInterruptedWitness.handle &&
        streaming.currentTraceTurnId === directInterruptedWitness.traceTurnId &&
        streaming.currentCrashRecoveryTerminal === directInterruptedWitness.terminal &&
        directInterruptedWitness.terminal.status === "interrupted" &&
        (!crashRecovery ||
          (crashRecovery.bootEpoch === directInterruptedWitness.bootEpoch &&
            !crashRecovery.ownershipFailure &&
            crashRecovery.acceptingDeliveries));
      /** Project only the accepted request, rechecking the current owner inside the DB boundary. */
      const projectDirectInterruption = async (mayTerminalize: () => boolean = () => true) => {
        if (event.type !== "turn.interrupted" || !directInterruptedRequest?.channelBackend || !capturedChannelTerminal)
          return;
        if (!isDeepStrictEqual(directInterruptedRequest.channelBackend, capturedChannelTerminal.metadata)) return;
        await projectRuntimeEventToChannel(
          capturedChannelTerminal.event,
          undefined,
          capturedChannelTerminal.metadata,
          () =>
            mayProjectDirectInterruptedRequest(
              streaming,
              directInterruptedRequest,
              streamingSessions.get(sessionName),
            ) &&
            mayTerminalize() &&
            (capturedChannelTerminal.ownsProjection() || ownsInitialInterruptedAlias()),
          capturedChannelTerminal,
        );
      };

      if (event.type === "text.delta") {
        // The chunk can be queued for external emission below, so persist the
        // replay-safety fence before any projection or async work.
        markCurrentTurnAttemptSafety({ materializedOutput: true });
        fencePendingProviderRawEvent(correlatedProviderRawEvent);
        if (streaming.agentMode !== "sentinel" && !streaming.interrupted) {
          // Raw deltas arrive before whole-message response policy can classify
          // silent, heartbeat, no-response, or prompt-too-long content. They
          // may advance the externally visible turn to running, but content is
          // projected only after the complete assistant message is authorized.
          await projectRuntimeEventToChannel({
            type: "status",
            status: "thinking",
            metadata: event.metadata,
          });
        }
        updateOwnedLiveState({
          activity: "streaming",
          summary: truncateLiveSummary(event.text) || "streaming",
          agentId: agent.id,
          runId,
          provider: runtimeSession.provider,
          model,
          source: streaming.currentSource,
        });
        queueChunkEmit(event.text, event.metadata);
        continue;
      }

      await chunkEmitTail;

      if (event.type === "tool.started") await flushChannelBackendProgressText();

      if (
        event.type !== "turn.failed" &&
        event.type !== "turn.interrupted" &&
        event.type !== "assistant.message" &&
        (!receivedTerminalStatus || capturedChannelTerminal)
      ) {
        await projectRuntimeEventToChannel(
          capturedChannelTerminal?.event ?? event,
          capturedChannelTerminal?.responseText,
          capturedChannelTerminal?.metadata ?? streaming.currentChannelBackend,
          capturedChannelTerminal?.ownsProjection,
          capturedChannelTerminal,
        );
      }

      try {
        // Media with no assistant text would otherwise be emitted after cron consumed the terminal.
        if (
          event.type === "turn.complete" &&
          streaming.currentTurnProvenance?.cronRunId &&
          !streaming.interrupted &&
          pendingGeneratedMedia.length > 0
        ) {
          await emitResponse("", event.metadata);
        }
        // Cron consumes both this live event and its durable receipt. Wait for
        // the post-interruption queue decision before producing either one.
        if (event.type !== "turn.failed" && event.type !== "assistant.message" && !emitDirectCronInterruption) {
          await emitRuntimeEvent({ ...stripRuntimeRawEvent(event), provider: runtimeSession.provider });
        }

        if (event.type === "turn.complete" || event.type === "turn.interrupted") {
          await releasePendingProviderRawEvent(correlatedProviderRawEvent);
          suppressProviderRawForCurrentTurn = false;
        }
      } catch (error) {
        // No continuation was accepted when physical diagnostics aborted this path.
        if (directInterruptedRequest) {
          if (emitDirectCronInterruption) await emitDirectCronInterruption(false);
          await projectDirectInterruption();
        }
        throw error;
      }

      // Track compaction status - block interrupts while compacting
      if (event.type === "status") {
        const saturationNotice = readPiContextSaturationNotice(event.rawEvent);
        if (saturationNotice) {
          persistPiContextSaturation(saturationNotice.usedTokens, saturationNotice.limitTokens);
          // Warn-band notice only. Critical saturation is a typed turn.failed so
          // the operator sees the refusal instead of a second status line.
          const userNotice = piContextSaturationUserNotice(event.rawEvent);
          if (userNotice && streaming.agentMode !== "sentinel") {
            emitResponse(userNotice).catch(() => {});
          }
        }
        const status = event.status;
        const compactionChanged = streaming.compacting !== wasCompacting;
        // Snapshot whether compaction announcements may be externalized for the
        // turn effectively executing. Falls back to source-only classification
        // if a per-turn snapshot was not recorded (e.g. resumed stashed turn).
        const compactionAnnouncement = compactionAnnouncementForTurn(
          streaming.currentTurnProvenance ?? classifyTurnProvenance({ source: streaming.currentSource }),
        );
        if (status === "compacting" || compactionChanged) {
          log.info("Compaction status", {
            sessionName,
            status,
            compacting: streaming.compacting,
          });
        } else {
          log.debug("Runtime status", {
            sessionName,
            status,
            compacting: streaming.compacting,
          });
        }
        // Persist status transitions, not repeats. Providers emit a `status`
        // event on every internal step: measured ~2.7k identical `thinking`
        // events per turn, 97% of the whole session_events ledger. Each one was
        // a real INSERT across every index on the table, inside the turn's hot
        // loop, so the ledger grew to millions of rows that carried no signal
        // and made every session-scoped read slower. The transition is the
        // observability; the repeat is write amplification.
        const statusTraceKey = `${streaming.currentTraceTurnId ?? ""}\u0000${status}`;
        if (streaming.currentTraceStatusRecorded !== statusTraceKey) {
          streaming.currentTraceStatusRecorded = statusTraceKey;
          recordTraceEvent({
            turnId: streaming.currentTraceTurnId,
            provider: runtimeSession.provider,
            model,
            eventType: "runtime.status",
            eventGroup: "runtime",
            status,
            payloadJson: {
              status,
              wasCompacting,
              compacting: streaming.compacting,
              externalAnnouncementsAllowed: compactionAnnouncement.externalAnnouncementsAllowed,
              announcementOrigin: compactionAnnouncement.origin,
              metadata: event.metadata,
            },
          });
        }
        let statusSkillVisibility: RuntimeSkillVisibilitySnapshot | undefined;
        if (streaming.compacting && !wasCompacting) {
          // Re-read runtimeSessionParams from DB before compaction reset so any skill gate marks
          // written during this turn (by persistSkillGateVisibility) are not lost.
          refreshRuntimeSessionParamsFromDb();
          statusSkillVisibility = resetLoadedSkillVisibilitySnapshot(
            runtimeSkillVisibilityFromParams(session.runtimeSessionParams) ?? readSkillVisibilityFromParams(undefined),
          );
          persistRuntimeSkillVisibility(statusSkillVisibility);
          await emitRuntimeEvent({
            type: "skill.visibility.reset",
            provider: runtimeSession.provider,
            reason: "compact",
            skillVisibility: statusSkillVisibility,
            metadata: event.metadata,
          });
        }

        const liveActivity = status === "idle" ? "idle" : streaming.compacting ? "compacting" : "thinking";
        patchLiveState(
          {
            activity: liveActivity,
            summary: status === "idle" ? "runtime idle" : streaming.compacting ? "compacting" : "runtime active",
            agentId: agent.id,
            runId,
            provider: runtimeSession.provider,
            model,
            source: streaming.currentSource,
          },
          statusSkillVisibility,
        );
        if (status === "idle" && !streaming.turnActive && !streaming.toolRunning && !streaming.compacting) {
          scheduleIdleSessionEviction();
        }

        // External compaction announcements are user-facing runtime responses.
        // They stay off unless announceCompaction is explicitly true, and they
        // are also suppressed for automation-originated turns (cron, trigger,
        // session followup, heartbeat, and other background automation).
        // Human/channel turns keep them only when the setting is enabled and
        // the agent is not in sentinel mode. Internal status/trace/live-state/
        // skill-visibility handling above is preserved for every origin.
        if (
          getAnnounceCompaction() &&
          streaming.currentSource &&
          streaming.agentMode !== "sentinel" &&
          compactionAnnouncement.externalAnnouncementsAllowed
        ) {
          if (streaming.compacting && !wasCompacting) {
            markCurrentTurnAttemptSafety({ materializedOutput: true });
            emitResponse("🧠 Compactando memória... um momento.").catch(() => {});
          } else if (!streaming.compacting && wasCompacting) {
            markCurrentTurnAttemptSafety({ materializedOutput: true });
            emitResponse("🧠 Memória compactada. Pronto pra continuar.").catch(() => {});
          }
        }
      }

      if (event.type === "tool.started") {
        intentionalSilence = false;
        streaming.lastToolFailure = undefined;
        streaming.currentTurnToolStarted = true;
        noteTurnToolStarted(turnToolContinuation, event.toolUse.id, event.toolUse.name);
        streaming.toolRunning = true;
        streaming.currentToolId = event.toolUse.id;
        streaming.currentToolName = event.toolUse.name;
        streaming.currentToolInput = event.toolUse.input;
        streaming.toolStartTime = Date.now();
        log.info("Tool started", {
          sessionName,
          tool: event.toolUse.name,
          toolId: event.toolUse.id,
        });
        // Expire only after a full inactivity window. Provider progress events
        // renew this lease without exposing their output to channels or traces.
        // Tools that declare their own `timeout` keep ownership of it: a long
        // scan or build must not be killed by the generic inactivity window.
        // Tools waiting on a human approval outlast the approval's own timeout.
        toolLivenessLease.start(
          event.toolUse.id,
          approvalWaits.timeoutForStartingTool(resolveToolInactivityTimeoutMs(event.toolUse.name, event.toolUse.input)),
        );
        // O lease cuida da paciência; este aviso cuida do silêncio.
        armSlowToolNotice(event.toolUse.id, event.toolUse.name);
        streaming.currentToolSafety = getToolSafety(
          event.toolUse.name,
          (event.toolUse.input as Record<string, unknown> | undefined) ?? {},
        );
        ensureCurrentTurnUserObservation();
        pushObservationEvent("tool.start", {
          preview: event.toolUse.name,
          payload: {
            toolId: event.toolUse.id,
            toolName: event.toolUse.name,
            safety: streaming.currentToolSafety,
            detail: { input: summarizeObservedToolInput(event.toolUse.input) },
          },
        });
        recordTraceEvent({
          turnId: streaming.currentTraceTurnId,
          provider: runtimeSession.provider,
          model,
          eventType: "tool.start",
          eventGroup: "tool",
          status: "running",
          payloadJson: {
            toolId: event.toolUse.id,
            toolName: event.toolUse.name,
            safety: streaming.currentToolSafety,
            input: truncateOutput(event.toolUse.input),
            metadata: event.metadata,
          },
          preview: event.toolUse.name,
        });

        safeEmit(`ravi.session.${sessionName}.tool`, {
          event: "start",
          toolId: event.toolUse.id,
          toolName: event.toolUse.name,
          safety: streaming.currentToolSafety,
          input: truncateOutput(event.toolUse.input),
          timestamp: new Date().toISOString(),
          sessionName,
          agentId: agent.id,
          metadata: event.metadata,
          ...(streaming.currentTurnProvenance ? { _turnProvenance: streaming.currentTurnProvenance } : {}),
        }).catch((err) => log.warn("Failed to emit tool start", { error: err }));
        updateOwnedLiveState({
          activity: "thinking",
          summary: `${event.toolUse.name} running`,
          agentId: agent.id,
          runId,
          provider: runtimeSession.provider,
          model,
          toolName: event.toolUse.name,
          source: streaming.currentSource,
        });
        continue;
      }

      // Handle assistant messages
      if (event.type === "assistant.message") {
        streaming.lastToolFailure = undefined;
        let messageText = event.text;
        if (messageText) {
          // Silence is a delivery state: a whole-message marker (exact,
          // spaced, truncated, or split across fragments) is suppressed. A
          // leading marker used as a control prefix is removed; a marker cited
          // inside prose is kept verbatim.
          messageText = isSilentTokenText(messageText) ? "" : stripLeadingSilentMarker(messageText);
          log.info("Assistant message", {
            runId,
            interrupted: streaming.interrupted,
            answerChars: messageText.length,
          });

          if (streaming.interrupted) {
            // Turn was interrupted - discard response
            suppressProviderRawForCurrentTurn = true;
            log.info("Discarding interrupted response", {
              sessionName,
              textLen: messageText.length,
            });
          } else if (!messageText) {
            intentionalSilence = true;
            // The whole message was the silence marker after classification
            suppressProviderRawForCurrentTurn = true;
            log.info("Silent response (stripped)", { sessionName });
            await emitLegacyProviderEvent({ type: "silent" });
            await emitRuntimeEvent({
              type: "silent",
              provider: runtimeSession.provider,
            });
          } else {
            const trimmed = messageText.trim().toLowerCase();
            const promptTooLong = trimmed === "prompt is too long";
            const heartbeatResponse = messageText.trim().endsWith(HEARTBEAT_OK);
            const noResponseRequested =
              trimmed === "no response requested." ||
              trimmed === "no response requested" ||
              trimmed === "no response needed." ||
              trimmed === "no response needed";
            const commentaryResponse = isCommentaryResponse(event.metadata);
            const recordAssistantState = (observe: boolean, text = messageText) => {
              if (observe) {
                ensureCurrentTurnUserObservation();
                pushObservationEvent("message.assistant", {
                  preview: truncateObservationPreview(text),
                  payload: {
                    chars: text.length,
                    commentary: commentaryResponse,
                    // Whether this reply reaches a chat: narration only counts what a chat sees.
                    chatEmitted: replyReachesChat(),
                    metadata: event.metadata ?? null,
                    detail: { text: truncateObservationPreview(text, OBSERVATION_DETAIL_TEXT_MAX) },
                  },
                });
              }
              recordTraceEvent({
                turnId: streaming.currentTraceTurnId,
                provider: runtimeSession.provider,
                model,
                eventType: "assistant.message",
                eventGroup: "response",
                status: "received",
                payloadJson: {
                  chars: text.length,
                  metadata: event.metadata,
                },
                preview: text,
              });
              // Only user-visible (observed) non-commentary text accumulates.
              // Silent / heartbeat / no-response / prompt-too-long stay off the
              // persist buffer so they cannot become durable assistant rows.
              if (observe && !commentaryResponse) {
                responseText = appendAssistantResponse(responseText, text);
              }
            };
            if (promptTooLong) {
              suppressProviderRawForCurrentTurn = true;
              // Retain the provider outcome in local history/trace, but do not
              // publish a realtime observation or advance the output fence.
              recordAssistantState(false);
              log.warn("Prompt too long - will auto-reset session", {
                sessionName,
              });
              streaming._promptTooLong = true;
              await emitLegacyProviderEvent({ type: "silent" });
              await emitRuntimeEvent({
                type: "silent",
                provider: runtimeSession.provider,
              });
            } else if (heartbeatResponse) {
              intentionalSilence = true;
              suppressProviderRawForCurrentTurn = true;
              recordAssistantState(false);
              log.info("Heartbeat OK", { sessionName });
              await emitLegacyProviderEvent({ type: "silent" });
              await emitRuntimeEvent({
                type: "silent",
                provider: runtimeSession.provider,
              });
            } else if (noResponseRequested) {
              intentionalSilence = true;
              suppressProviderRawForCurrentTurn = true;
              recordAssistantState(false);
              log.info("Silent response (no response requested)", {
                sessionName,
              });
              await emitLegacyProviderEvent({ type: "silent" });
              await emitRuntimeEvent({
                type: "silent",
                provider: runtimeSession.provider,
              });
            } else if (isRuntimeProviderLoginStub(messageText, { provider: runtimeSession.provider })) {
              suppressProviderRawForCurrentTurn = true;
              streaming._providerAuthFailure = messageText.trim();
              log.warn("Provider login stub classified as auth failure", {
                sessionName,
                provider: runtimeSession.provider,
              });
              await emitLegacyProviderEvent({ type: "silent" });
              await emitRuntimeEvent({
                type: "silent",
                provider: runtimeSession.provider,
              });
            } else {
              // This content will be persisted/projected/emitted. Fence replay
              // before any of those effects; silent and discarded responses do
              // not advance the materialized-output marker.
              const priorAssistantContents = commentaryResponse ? [] : recentAssistantContents();
              markCurrentTurnAttemptSafety({ materializedOutput: true });
              fencePendingProviderRawEvent(correlatedProviderRawEvent);
              // Delivery cleanup must not rewrite or discard the provider utterance in history.
              persistVisibleAssistantMessage(messageText, commentaryResponse ? "commentary" : "final");
              const visibility = commentaryResponse
                ? { utterances: [messageText] }
                : classifyVisibleAssistantUtterances(messageText, priorAssistantContents, {
                    alreadyDeliveredThisTurn: deliveredVisibleThisTurn,
                    structuredTurn: Boolean(streaming.currentBridgeTurnId),
                  });
              const visibleUtterances = visibility.utterances;
              if (!commentaryResponse && visibleUtterances.length === 0) {
                const skipReason = visibility.skipReason ?? "mashed_replay";
                suppressProviderRawForCurrentTurn = true;
                recordAssistantState(false);
                log.warn("Skipping replayed or empty-join mashed assistant history", {
                  sessionName,
                  textLen: messageText.length,
                  reason: skipReason,
                });
                await emitLegacyProviderEvent({ type: "silent" });
                await emitRuntimeEvent({
                  type: "silent",
                  provider: runtimeSession.provider,
                  reason: skipReason,
                });
                continue;
              }
              for (const utterance of visibleUtterances) {
                noteTurnPostToolAssistant(turnToolContinuation, utterance.length);
                recordAssistantState(true, utterance);
                if (!commentaryResponse) {
                  // Commentary does not replace an explicit silent outcome.
                  intentionalSilence = false;
                  channelResponseText = appendAssistantResponse(channelResponseText, utterance);
                  deliveredVisibleThisTurn.push(utterance);
                }
                await emitRuntimeEvent({
                  type: "assistant.message",
                  provider: runtimeSession.provider,
                  text: utterance,
                  ...(event.metadata ? { metadata: event.metadata } : {}),
                });
                if (commentaryResponse && streaming.agentMode !== "sentinel") {
                  await projectRuntimeEventToChannel({
                    ...event,
                    text: utterance,
                  });
                }
                updateOwnedLiveState({
                  activity: "streaming",
                  summary: truncateLiveSummary(utterance) || "response",
                  agentId: agent.id,
                  runId,
                  provider: runtimeSession.provider,
                  model,
                  source: streaming.currentSource,
                });
                await emitResponse(
                  utterance,
                  event.metadata,
                  streaming.currentTraceTurnId,
                  undefined,
                  !commentaryResponse,
                );
              }
              if (
                !commentaryResponse &&
                (visibleUtterances.length > 1 || visibleUtterances[0] !== messageText.trim())
              ) {
                log.info("Split empty-join assistant mash for delivery", {
                  sessionName,
                  incomingLen: messageText.length,
                  utteranceCount: visibleUtterances.length,
                  utteranceLens: visibleUtterances.map((utterance) => utterance.length),
                });
              }
            }
          }
        }
        continue;
      }

      // Handle tool results
      if (event.type === "tool.result_delivered") {
        // Tool handler finished and result was sent to the runtime provider.
        // The provider is now responsible (model thinking). Clear the stuck-tool watchdog.
        toolLivenessLease.clear();
        // Arm provider inactivity watchdog: catches cases where the provider
        // (e.g. codex's API call to OpenAI) hangs silently with no further events.
        armProviderInactivityWatch();
        if (streaming.toolResultDeliveryPending || streaming.toolRunning) {
          await finishActiveToolBarrier();
        }
        const pendingFatal = streaming.lastToolFailure;
        if (pendingFatal?.fatal) {
          terminateTurnAfterFatalTool({
            fatal: true,
            reason: pendingFatal.fatalReason as FatalToolFailure["reason"],
            summary:
              typeof pendingFatal.output === "string" && pendingFatal.output.trim().length > 0
                ? pendingFatal.output
                : `${pendingFatal.toolName ?? "tool"} fatal ${pendingFatal.fatalReason ?? FATAL_TOOL_FAILURE_REASON}`,
          });
        }
        continue;
      }

      if (event.type === "tool.completed") {
        noteTurnToolTerminal(turnToolContinuation, event.toolUseId, event.toolName);
        const durationMs = streaming.toolStartTime ? Date.now() - streaming.toolStartTime : undefined;
        const toolId = streaming.currentToolId ?? event.toolUseId ?? "unknown";
        const toolName = streaming.currentToolName ?? event.toolName ?? "unknown";
        const toolInput = streaming.currentToolInput;
        const generatedImageCompletion = isGeneratedImageToolCompletion(event);
        let generatedImageAttachment: ResponseMediaAttachment | null = null;
        if (generatedImageCompletion) {
          let allocated: AllocatedGeneratedMedia | null = null;
          let queued = false;
          try {
            allocated = await materializeGeneratedImageAttachment({
              sessionKey: session.sessionKey,
              sessionName,
              provider: runtimeSession.provider,
              toolUseId: toolId,
              content: event.content,
              metadata: event.metadata,
            });
            generatedImageAttachment = allocated?.attachment ?? null;
            if (allocated) {
              queued = queueGeneratedMedia(allocated);
              log.info(queued ? "Generated image queued for next response" : "Duplicate generated image ignored", {
                sessionName,
                toolId,
                filename: allocated.attachment.filename,
                idempotencyKey: allocated.attachment.idempotencyKey,
              });
            } else {
              log.warn("Generated image tool completed without materializable image payload", {
                sessionName,
                toolId,
              });
            }
          } catch (error) {
            log.warn("Failed to materialize generated image", {
              sessionName,
              toolId,
              error,
              ...(error instanceof GeneratedMediaAllocationError
                ? {
                    allocationCause: error.cause,
                    allocationCleanup: error.cleanup,
                    allocationCleanupError: "error" in error.cleanup ? error.cleanup.error : undefined,
                    allocationCloseError: error.closeError,
                  }
                : {}),
            });
          } finally {
            // Unique allocations rejected by dedup/enqueue have no delivery owner.
            // An already-adopted allocation never gains disposal authority here.
            const dispose =
              allocated && !queued && generatedMediaAllocations.prepareUnadoptedDiscard(allocated.allocation);
            if (dispose) {
              try {
                const result = await dispose();
                if (result.status === "failed" || result.status === "rejected") {
                  log.warn("Generated image allocation disposal failed", { sessionName, toolId, ...result });
                }
              } catch (error) {
                log.warn("Generated image allocation disposal failed", { sessionName, toolId, error });
              }
            }
          }
        }
        const output = generatedImageCompletion
          ? summarizeGeneratedImageToolOutput({
              content: event.content,
              attachment: generatedImageAttachment,
              metadata: event.metadata,
            })
          : truncateOutput(event.content);
        ensureCurrentTurnUserObservation();
        pushObservationEvent("tool.end", {
          preview: toolName,
          payload: {
            toolId,
            toolName,
            isError: event.isError ?? false,
            durationMs,
          },
        });
        recordTraceEvent({
          turnId: streaming.currentTraceTurnId,
          provider: runtimeSession.provider,
          model,
          eventType: "tool.end",
          eventGroup: "tool",
          status: event.isError ? "failed" : "complete",
          durationMs,
          payloadJson: {
            toolId,
            toolName,
            output,
            isError: event.isError ?? false,
            metadata: event.metadata,
          },
          preview: toolName,
        });

        // App `toolAfter` hooks only observe: scheduled after this step, never awaited (spec apps/hooks).
        fireAppToolAfterHooks({
          sessionKey: session.sessionKey,
          sessionName,
          agentId: agent.id,
          toolId,
          toolName,
          toolInput,
          content: event.content,
          isError: event.isError ?? false,
          durationMs,
          source: streaming.currentSource,
          provenance: streaming.currentTurnProvenance ?? classifyTurnProvenance({ source: streaming.currentSource }),
          at: Date.now(),
        });

        safeEmit(`ravi.session.${sessionName}.tool`, {
          event: "end",
          toolId,
          toolName,
          output,
          isError: event.isError ?? false,
          durationMs,
          timestamp: new Date().toISOString(),
          sessionName,
          agentId: agent.id,
          metadata: event.metadata,
          ...(streaming.currentTurnProvenance ? { _turnProvenance: streaming.currentTurnProvenance } : {}),
        }).catch((err) => log.warn("Failed to emit tool end", { error: err }));

        updateOwnedLiveState({
          activity: event.isError ? "blocked" : "thinking",
          summary: event.isError ? `${toolName} failed` : `${toolName} completed`,
          agentId: agent.id,
          runId,
          provider: runtimeSession.provider,
          model,
          toolName,
          source: streaming.currentSource,
        });

        if (!event.isError) {
          const previousSkillVisibility =
            runtimeSkillVisibilityFromParams(session.runtimeSessionParams) ?? readSkillVisibilityFromParams(undefined);
          const nextSkillVisibility = markLoadedFromRaviSkillToolCall(previousSkillVisibility, {
            provider: runtimeSession.provider,
            toolName,
            toolInput,
            output: event.content,
            metadata: event.metadata,
          });
          if (nextSkillVisibility !== previousSkillVisibility) {
            persistRuntimeSkillVisibility(nextSkillVisibility);
            patchLiveState(
              {
                activity: "thinking",
                summary: `${toolName} completed`,
                agentId: agent.id,
                runId,
                provider: runtimeSession.provider,
                model,
                toolName,
                source: streaming.currentSource,
              },
              nextSkillVisibility,
            );
            await announceLoadedSkills(nextSkillVisibility, {
              origin: "ravi-skills-show",
              toolId,
              toolName,
              newlyLoaded: diffLoadedSkills(previousSkillVisibility, nextSkillVisibility),
              metadata: event.metadata,
            });
          }
        }

        const fatalToolFailure = classifyFatalToolFailure({
          isError: event.isError,
          content: event.content,
          metadata: event.metadata,
          toolName,
        });
        streaming.lastToolFailure = event.isError
          ? {
              at: Date.now(),
              toolId,
              toolName,
              output,
              metadata: event.metadata,
              fatal: fatalToolFailure.fatal,
              ...(fatalToolFailure.reason ? { fatalReason: fatalToolFailure.reason } : {}),
            }
          : undefined;
        // Dynamic Codex callbacks finish on the later result-delivered marker.
        if (!awaitsToolResultDelivery) {
          await finishActiveToolBarrier();
          if (fatalToolFailure.fatal) {
            terminateTurnAfterFatalTool(fatalToolFailure);
            continue;
          }
          // Grok/Claude/Pi do not emit tool.result_delivered. After a mid-turn
          // utterance plus an in-process tool, session/prompt can stall with no
          // further events. Arm the after-tool inactivity watch so the turn
          // still reaches a SPEC terminal instead of sitting on only the mid row.
          armProviderInactivityWatch();
        }
        continue;
      }

      // Handle result (turn complete - save and wait for next message)
      if (event.type === "turn.complete") {
        const inputTokens = event.usage.inputTokens;
        const outputTokens = event.usage.outputTokens;
        const cacheRead = event.usage.cacheReadTokens ?? 0;
        const cacheCreation = event.usage.cacheCreationTokens ?? 0;

        log.info("Turn complete", {
          runId,
          interrupted: streaming.interrupted,
          total: inputTokens + cacheRead + cacheCreation,
          new: inputTokens,
          cached: cacheRead,
          written: cacheCreation,
          output: outputTokens,
          sessionId: event.session?.displayId ?? event.providerSessionId,
        });
        const completedCredentialAttemptId = streaming.currentRuntimeCredential?.attemptId;
        // Visible assistant text is real progress. A silent, empty, or @@SILENT@@
        // completion — including a recovery that produced nothing — keeps the
        // consecutive inactivity budget so repeated silence reaches the cap.
        if (ownsRuntimeSlot() && inactivityRecoveryCompletionHasProgress(responseText)) {
          resetInactivityRecoveryBudget(sessionName);
          if (!streaming.interrupted) {
            for (const reply of recoveryReplies) settleFailureRecovery(reply, "completed");
            recoveryReplies.clear();
          }
        }
        if (streaming.quotaEpisodeId && ownsRuntimeSlot()) {
          try {
            finishQuotaEpisode(streaming.quotaEpisodeId);
          } catch (error) {
            log.warn("Could not expire the quota notice after success", { sessionName, error });
          }
          streaming.quotaEpisodeId = undefined;
        }
        await recordRuntimeCredentialTurnSuccess(
          streaming,
          resolveModelBrokerEffectState(getRuntimeTurnReplaySafety(streaming, crashRecovery)),
        );

        const runtimeSessionDisplayId = event.session?.displayId ?? event.providerSessionId;
        // Skill gates can be persisted by the Codex Bash hook in a separate process.
        // Refresh before merging the provider's terminal snapshot so those marks survive turn.complete.
        const announcedSkillVisibility = runtimeSkillVisibilityFromParams(session.runtimeSessionParams);
        refreshRuntimeSessionParamsFromDb();
        const runtimeSessionParams = mergeRuntimeCredentialSessionMetadata(
          mergeRuntimeSessionParams(event.session?.params ?? undefined),
          streaming.currentRuntimeCredential,
        );
        const terminalSkillVisibility = runtimeSkillVisibilityFromParams(runtimeSessionParams);
        // Loads this loop never saw (out-of-process gate, provider-reported
        // instruction sources) still need their telemetry row.
        const externallyLoadedSkills = terminalSkillVisibility
          ? diffLoadedSkills(announcedSkillVisibility, terminalSkillVisibility)
          : [];
        if (terminalSkillVisibility && externallyLoadedSkills.length > 0) {
          await announceLoadedSkills(terminalSkillVisibility, {
            origin: "turn-complete",
            newlyLoaded: externallyLoadedSkills,
            metadata: event.metadata,
          });
        }
        const persistedSessionId =
          runtimeSessionDisplayId ??
          (typeof runtimeSessionParams?.sessionId === "string" ? runtimeSessionParams.sessionId : undefined);

        if (
          persistedSessionId &&
          persistCurrentProviderState(() => {
            updateProviderSession(session.sessionKey, runtimeSession.provider, persistedSessionId, {
              runtimeSessionParams,
              runtimeSessionDisplayId,
            });
          })
        ) {
          backfillProviderSessionId(sessionName, persistedSessionId);
          session.runtimeSessionParams = runtimeSessionParams;
          session.runtimeSessionDisplayId = runtimeSessionDisplayId ?? persistedSessionId;
          session.providerSessionId = runtimeSessionDisplayId ?? persistedSessionId;
          session.sdkSessionId = runtimeSessionDisplayId ?? persistedSessionId;
          session.runtimeProvider = runtimeSession.provider;
        }
        clearRuntimeCredentialAttempt(streaming, completedCredentialAttemptId);
        // Totals belong to the completed turn; context is the current handle's snapshot.
        updateTokens(
          session.sessionKey,
          inputTokens,
          outputTokens,
          ownsRuntimeSlot() ? inputTokens + cacheRead + cacheCreation : null,
        );

        const executionModel = resolveCostTrackingModel(runtimeSession.provider, event.execution?.model, model);
        const cost = executionModel
          ? calculateCost(executionModel, {
              inputTokens,
              outputTokens,
              cacheRead,
              cacheCreation,
            })
          : null;
        const resolvedCost = cost ? await cost : null;
        if (resolvedCost && executionModel) {
          dbInsertCostEvent({
            sessionKey: session.sessionKey,
            agentId: agent.id,
            model: executionModel,
            inputTokens,
            outputTokens,
            cacheReadTokens: cacheRead,
            cacheCreationTokens: cacheCreation,
            inputCostUsd: resolvedCost.inputCost,
            outputCostUsd: resolvedCost.outputCost,
            cacheCostUsd: resolvedCost.cacheCost,
            totalCostUsd: resolvedCost.totalCost,
            pricingStatus: resolvedCost.pricingStatus,
            pricingSource: resolvedCost.pricing?.source ?? null,
            pricingSourceUrl: resolvedCost.pricing?.sourceUrl ?? null,
            pricingSourceVersion: resolvedCost.pricing?.sourceVersion ?? null,
            pricingFetchedAt: resolvedCost.pricing?.fetchedAt ?? null,
            pricingModel: resolvedCost.pricing?.model ?? null,
            pricingError: resolvedCost.pricingError ?? null,
            createdAt: Date.now(),
          });
        }
        const providerSessionIdAfter = getSession(session.sessionKey)?.providerSessionId ?? null;
        recordTerminalTraceOnce({
          status: "complete",
          eventType: "turn.complete",
          providerSessionIdAfter,
          usage: event.usage,
          costUsd: resolvedCost?.totalCost ?? null,
          responseChars: responseText.trim().length,
          payloadJson: {
            execution: event.execution ?? null,
            session: event.session
              ? { ...event.session, params: runtimeSessionParams ?? event.session.params }
              : runtimeSessionParams
                ? { displayId: runtimeSessionDisplayId, params: runtimeSessionParams }
                : null,
            metadata: event.metadata ?? null,
            pricing:
              resolvedCost?.pricingStatus === "priced"
                ? {
                    status: resolvedCost.pricingStatus,
                    source: resolvedCost.pricing?.source ?? null,
                    model: resolvedCost.pricing?.model ?? null,
                    sourceVersion: resolvedCost.pricing?.sourceVersion ?? null,
                    fetchedAt: resolvedCost.pricing?.fetchedAt ?? null,
                    stale: resolvedCost.pricing?.stale ?? null,
                  }
                : {
                    status: resolvedCost?.pricingStatus ?? "skipped",
                    error: resolvedCost?.pricingError ?? null,
                  },
            promptTooLongReset: streaming._promptTooLong ?? false,
          },
        });
        flushObservationEvents("turn.complete", {
          provider: runtimeSession.provider,
          usage: event.usage,
          costUsd: resolvedCost?.totalCost ?? null,
          responseChars: responseText.trim().length,
          // An intentional silence (@@SILENT@@, heartbeat, no response requested) is not a missing reply.
          silent: intentionalSilence,
          providerSessionIdAfter,
          promptTooLongReset: streaming._promptTooLong ?? false,
        });
        if (
          ownsRuntimeSlot() &&
          shouldRefreshTaskSessionTtlOnTurnComplete({
            sessionName,
            taskBarrierTaskId: streaming.currentTaskBarrierTaskId,
          })
        ) {
          applyTaskSessionTtlForAgent(session, agent.id, {
            source: "runtime.turn.complete",
          });
        }

        // Auto-reset session when prompt is too long (compact failed)
        if (ownsRuntimeSlot() && streaming._promptTooLong) {
          log.warn("Auto-resetting session due to 'Prompt is too long'", {
            sessionName,
          });
          revokeAgentRuntimeContextsForSession(session.sessionKey, {
            reason: "prompt_too_long_reset",
          });
          deleteSession(session.sessionKey);
          // The new history has no cut in it: a notice still waiting would describe nothing.
          dropRuntimeRestartNotices(restartNotices, sessionName);
          streaming._promptTooLong = false;

          // Notify the user that the session was reset (skip for sentinel)
          if (streaming.currentSource && streaming.agentMode !== "sentinel") {
            nats
              .emit("ravi.outbound.deliver", {
                channel: streaming.currentSource.channel,
                accountId: streaming.currentSource.accountId,
                to: streaming.currentSource.chatId,
                text: "⚠️ Sessão resetada (contexto estourou). Pode mandar de novo.",
              })
              .catch((err) => log.warn("Failed to notify session reset", { error: err }));
          }

          // Abort the streaming session so next message creates a fresh one
          streaming.internalAbortReason = "prompt_too_long_reset";
          streaming.abortController.abort();
        }

        if (!streaming.interrupted && pendingGeneratedMedia.length > 0) {
          await emitResponse("", event.metadata);
        }

        // Visible assistant rows are INSERTed per assistant.message. turn.complete
        // only closes the in-memory buffer so the next turn cannot mash into it.
        responseText = "";
        channelResponseText = "";
        deliveredVisibleThisTurn.length = 0;
        clearPendingGeneratedMedia();
        clearActiveToolState();
        streaming.compacting = false;
        streaming.lastToolFailure = undefined;
        const pendingAbortBeforeCleanup = streaming.pendingAbort
          ? (streaming.internalAbortReason ?? "deferred_abort")
          : undefined;
        streaming.pendingAbort = false;
        streaming.currentTurnToolStarted = false;
        resetTurnToolContinuationLedger(turnToolContinuation);
        streaming.currentTurnInputMutated = false;
        streaming.turnActive = false;
        streaming.currentChannelBackend = undefined;
        clearTraceTurnState();
        patchLiveState(
          {
            activity: "idle",
            summary: "turn complete",
            agentId: agent.id,
            runId,
            provider: runtimeSession.provider,
            model,
            source: streaming.currentSource,
          },
          terminalSkillVisibility,
        );

        if (finishPendingTerminalTransition("complete", pendingAbortBeforeCleanup)) {
          signalTurnComplete();
          break;
        }

        // Signal generator to continue (it will clear or keep queue based on interrupted flag)
        signalTurnComplete();
        scheduleIdleSessionEviction();
        continue;
      }

      if (event.type === "goal.updated") {
        if (ownsRuntimeSlot()) syncRuntimeSessionGoal(session.sessionKey, event.goal);
        await emitRuntimeEvent({ type: "goal.updated", goal: event.goal });
        continue;
      }

      if (event.type === "turn.interrupted") {
        try {
          log.info("Turn interrupted", { runId, sessionName });
          const interruptedReplaySafety = getRuntimeTurnReplaySafety(streaming, crashRecovery);
          const interruptedCredential = streaming.currentRuntimeCredential;
          if (
            interruptedCredential?.authMethod === "model-broker" &&
            interruptedCredential.attemptId &&
            interruptedCredential.modelBrokerAttemptTerminal !== true
          ) {
            try {
              await reportModelBrokerAbandoned(
                interruptedCredential,
                resolveModelBrokerEffectState(interruptedReplaySafety),
              );
              interruptedCredential.modelBrokerAttemptTerminal = true;
            } catch (error) {
              log.warn("Failed to terminalize model-broker attempt after provider interruption", {
                runId,
                sessionName,
                attemptId: interruptedCredential.attemptId,
                error,
              });
            }
          }
          recordTerminalTraceOnce({
            status: "interrupted",
            eventType: "turn.interrupted",
            abortReason: streaming.internalAbortReason ?? "provider_interrupted",
            payloadJson: {
              metadata: event.metadata ?? null,
              rawEvent: summarizeRuntimeFailureRawEvent(event.rawEvent) ?? null,
            },
          });
          flushObservationEvents("turn.interrupt", {
            provider: runtimeSession.provider,
            reason: streaming.internalAbortReason ?? "provider_interrupted",
            metadata: event.metadata ?? null,
          });
          const leftoverResponse = responseText.trim();
          const providerEndedAfterCompletedTools = isProviderEndedAfterCompletedTools(
            streaming,
            interruptedReplaySafety,
          );
          if (providerEndedAfterCompletedTools) {
            // Provider closed the prompt after tools already finished. Do not
            // mark the generator interrupted (that logs a silent unexpected
            // death). Keep successors and emit leftover text or a recovery hint.
            streaming.interrupted = false;
            streaming.pendingMessages = getCrashRecoveryReplayablePendingRuntimeMessages(streaming, crashRecovery);
            log.info("Provider ended turn after completed tools; keeping session recoverable", {
              runId,
              sessionName,
              remaining: streaming.pendingMessages.length,
              startedTool: interruptedReplaySafety.startedTool,
              materializedOutput: interruptedReplaySafety.materializedOutput,
              durableBinding: interruptedReplaySafety.durableBinding,
              toolRunning: streaming.toolRunning,
            });
            if (streaming.agentMode !== "sentinel") {
              await emitResponse(
                leftoverResponse || formatUserFacingTurnFailure(PROVIDER_ENDED_AFTER_TOOLS_USER_MESSAGE),
              );
            }
          } else {
            streaming.interrupted = true;
            if (!interruptedReplaySafety.replayable) {
              const queuedBefore = streaming.pendingMessages.length;
              streaming.pendingMessages = getCrashRecoveryReplayablePendingRuntimeMessages(streaming, crashRecovery);
              log.info("Discarding unsafe interrupted turn while preserving queued successors", {
                runId,
                sessionName,
                discarded: queuedBefore - streaming.pendingMessages.length,
                remaining: streaming.pendingMessages.length,
                startedTool: interruptedReplaySafety.startedTool,
                materializedOutput: interruptedReplaySafety.materializedOutput,
                durableBinding: interruptedReplaySafety.durableBinding,
              });
            }
          }
          // Consult the same selection the generator will consume, after all
          // replay-safety pruning and awaited diagnostics. A true decision has
          // no await before cleanup and signalTurnComplete below.
          const retainsAcceptedRequest = () =>
            Boolean(
              directInterruptedRequest &&
                canRetainDirectInterruptedRequest(
                  streaming,
                  directInterruptedRequest,
                  streamingSessions.get(sessionName),
                ),
            );
          if (!retainsAcceptedRequest()) {
            await projectDirectInterruption(() => !retainsAcceptedRequest());
          }
          // No yield between the retention witness and generator notification.
          void emitDirectCronInterruption?.(retainsAcceptedRequest());
        } catch (error) {
          // Replay was never released. Record the terminal before another fallible projection.
          if (emitDirectCronInterruption) await emitDirectCronInterruption(false);
          await projectDirectInterruption();
          throw error;
        }
        responseText = "";
        channelResponseText = "";
        deliveredVisibleThisTurn.length = 0;
        clearPendingGeneratedMedia();
        clearActiveToolState();
        streaming.compacting = false;
        streaming.lastToolFailure = undefined;
        streaming.currentTurnToolStarted = false;
        resetTurnToolContinuationLedger(turnToolContinuation);
        streaming.currentTurnInputMutated = false;
        streaming.currentChannelBackend = undefined;
        streaming.turnActive = false;
        clearTraceTurnState();
        markOwnedLiveIdle("turn interrupted");
        if (finishPendingTerminalTransition("interrupted")) {
          signalTurnComplete();
          break;
        }
        signalTurnComplete();
        continue;
      }

      if (event.type === "turn.failed") {
        const saturationFailure = readPiContextSaturationNotice(event.rawEvent);
        if (saturationFailure) {
          persistPiContextSaturation(saturationFailure.usedTokens, saturationFailure.limitTokens);
        }
        const internalAbortReason = receivedFailureClassification?.internalAbortReason;
        const recoveryReason = receivedFailureClassification?.recoveryReason;
        const suppressedRecoverable = receivedFailureClassification?.suppressedRecoverable ?? false;
        // Snapshot the accepted request before diagnostics can yield to a new
        // owner or mutate queued envelopes. Only this exact request may defer
        // its logical terminal when the existing recovery path actually stashes it.
        const interruptedChannelBackend = capturedChannelTerminal?.metadata;
        let interruptedRecoveryCancelled =
          streaming.pendingAbort ||
          isExplicitLocalRuntimeAbort(internalAbortReason) ||
          isExplicitLocalRuntimeAbort(streaming.internalAbortReason);
        /**
         * Rechecks logical projection ownership. An absent slot is sufficient
         * only with a positive explicit-cancellation witness; physical closure
         * or a replacement owner does not authorize this request's terminal.
         */
        const mayProjectInterruptedRequest = () => {
          const owner = streamingSessions.get(sessionName);
          return (
            owner === streaming ||
            (!owner &&
              (interruptedRecoveryCancelled ||
                streaming.pendingAbort ||
                isExplicitLocalRuntimeAbort(streaming.internalAbortReason)))
          );
        };
        /** Projects interruption for the captured accepted binding under the live owner fence. */
        const projectInterruptedRequest = async () => {
          if (!interruptedChannelBackend) return;
          await projectRuntimeEventToChannel(
            { type: "turn.interrupted", metadata: event.metadata },
            undefined,
            interruptedChannelBackend,
            () => mayProjectInterruptedRequest() && capturedChannelTerminal?.matchesCapturedIdentity() === true,
            capturedChannelTerminal,
          );
        };
        const rawEventSummary = summarizeRuntimeFailureRawEvent(event.rawEvent);
        const currentTurnReplaySafety = getRuntimeTurnReplaySafety(streaming, crashRecovery);
        const currentTurnHadToolStarted = currentTurnReplaySafety.startedTool;
        const currentTurnHadMaterializedOutput = currentTurnReplaySafety.materializedOutput;
        // One provider process can serve different models on successive turns.
        const failedModel = streaming.currentModel ?? model;
        const credentialFailureRecord = !suppressedRecoverable
          ? await recordRuntimeCredentialTurnFailure({
              streaming,
              provider: runtimeSession.provider,
              model: failedModel,
              error: event.error,
              rawEvent: event.rawEvent,
              ...(event.providerLimit ? { providerLimit: event.providerLimit } : {}),
              effectState: resolveModelBrokerEffectState(currentTurnReplaySafety),
            })
          : undefined;
        const credentialFailureSignal = credentialFailureRecord?.signal;
        const failedCredentialAttemptId = streaming.currentRuntimeCredential?.attemptId;
        const currentPendingIds = new Set(streaming.currentTurnPendingIds ?? []);
        const ownMessages = streaming.pendingMessages.filter(
          (message) => message.pendingId && currentPendingIds.has(message.pendingId),
        );
        // Coalescing inputs must never reset a budget already spent by one of them.
        const capacityState = ownMessages
          .map((message) => message.providerCapacityRetry)
          .filter((state) => state !== undefined)
          .reduce<(typeof ownMessages)[number]["providerCapacityRetry"]>(
            (state, next) =>
              state
                ? {
                    startedAt: Math.min(state.startedAt, next.startedAt),
                    retries: Math.max(state.retries, next.retries),
                  }
                : next,
            undefined,
          );
        const accountLimit =
          !!credentialFailureSignal &&
          isAccountWindow(credentialFailureSignal) &&
          streaming.currentRuntimeCredential?.authMethod !== "model-broker" &&
          !!streaming.currentRuntimeCredential;
        const capacityDecision =
          suppressedRecoverable || accountLimit
            ? { action: "not_capacity" as const }
            : decideProviderCapacityRetry({
                signal: credentialFailureSignal,
                state: capacityState,
                now: options.capacityRetryRuntime?.now?.(),
                random: options.capacityRetryRuntime?.random,
              });
        let capacityTerminalReason: string | undefined;
        // The provider's own failure text when capacity retries run out: the chat gets the capacity
        // sentence, agents and the operator keep this cause (operatorCause below).
        let capacityProviderError: string | undefined;
        if (capacityDecision.action !== "not_capacity") {
          // A failed first turn still owns a valid provider thread. Persist its
          // opaque state exactly as on success, without resetting prior context.
          if (event.session || event.providerSessionId) {
            refreshRuntimeSessionParamsFromDb();
            const runtimeSessionParams = mergeRuntimeCredentialSessionMetadata(
              mergeRuntimeSessionParams(event.session?.params ?? undefined),
              streaming.currentRuntimeCredential,
            );
            const providerSessionId =
              event.session?.displayId ??
              event.providerSessionId ??
              (typeof runtimeSessionParams?.sessionId === "string" ? runtimeSessionParams.sessionId : undefined);
            if (
              providerSessionId &&
              persistCurrentProviderState(() => {
                updateProviderSession(session.sessionKey, runtimeSession.provider, providerSessionId, {
                  runtimeSessionParams,
                  runtimeSessionDisplayId: providerSessionId,
                });
              })
            ) {
              backfillProviderSessionId(sessionName, providerSessionId);
              session.runtimeSessionParams = runtimeSessionParams;
              session.runtimeSessionDisplayId = providerSessionId;
              session.providerSessionId = providerSessionId;
              session.sdkSessionId = providerSessionId;
              session.runtimeProvider = runtimeSession.provider;
            }
          }
          const terminalAttemptHasNoEffects =
            currentTurnReplaySafety.durableBinding === "terminal" &&
            !currentTurnReplaySafety.startedTool &&
            !currentTurnReplaySafety.materializedOutput &&
            !currentTurnReplaySafety.inputMutated;
          const durablePreExecutionRejection = event.preExecutionRejected === true && terminalAttemptHasNoEffects;
          const safeToRetry =
            (currentTurnReplaySafety.replayable && currentTurnReplaySafety.durableBinding === "terminal") ||
            durablePreExecutionRejection;
          // Broker feedback controls advancing an attempt; the host cannot
          // reuse a terminal broker lease or choose a different model itself.
          const brokerAllowsRetry =
            streaming.currentRuntimeCredential?.authMethod !== "model-broker" ||
            credentialFailureRecord?.modelBrokerFeedback?.nextAction === "advance";
          if (
            capacityDecision.action === "retry" &&
            safeToRetry &&
            ownMessages.length > 0 &&
            brokerAllowsRetry &&
            ownsRuntimeSlot()
          ) {
            for (const message of ownMessages) message.providerCapacityRetry = capacityDecision.state;
            // The failed physical attempt stays terminal. Only this separately
            // authorized next attempt may survive a restart during its wait.
            streaming.pendingCapacityRetry = {
              pendingIds: ownMessages.map((message) => message.pendingId!),
              state: { ...capacityDecision.state },
              notBefore: (options.capacityRetryRuntime?.now?.() ?? Date.now()) + capacityDecision.delayMs,
            };
            updateOwnedLiveState({
              activity: "thinking",
              summary: "model busy; retrying shortly",
              agentId: agent.id,
              runId,
              provider: runtimeSession.provider,
              model,
              source: streaming.currentSource,
            });
            const continueRetry =
              (await waitForProviderCapacityRetry(
                capacityDecision.delayMs,
                streaming,
                options.capacityRetryRuntime?.wait,
              )) &&
              ownsRuntimeSlot() &&
              ownMessages.every(
                (message) =>
                  !blockingPause(streaming.sessionKey, message.launchPrompt ?? { prompt: message.message.content }),
              );
            const budgetExpired =
              (options.capacityRetryRuntime?.now?.() ?? Date.now()) - capacityDecision.state.startedAt >=
              PROVIDER_CAPACITY_MAX_ELAPSED_MS;
            if (continueRetry && budgetExpired) {
              streaming.pendingCapacityRetry = undefined;
              capacityTerminalReason = PROVIDER_CAPACITY_EXHAUSTED_REASON;
            } else {
              if (!continueRetry) streaming.pendingCapacityRetry = undefined;
              recordTerminalTraceOnce({
                status: "failed",
                eventType: "turn.failed",
                abortReason: continueRetry ? "provider_capacity_retry" : "provider_capacity_retry_cancelled",
                error: truncateLogDetail(event.error),
                providerSessionIdAfter: session.providerSessionId ?? null,
                payloadJson: {
                  autoRecovered: continueRetry,
                  capacityRetry: capacityDecision.state.retries,
                  delayMs: capacityDecision.delayMs,
                  preExecutionRejected: event.preExecutionRejected === true,
                  providerSessionIdAfter: session.providerSessionId ?? null,
                },
              });
              if (!continueRetry) {
                if (
                  streaming.internalAbortReason === "shutdown_all" &&
                  streaming.capacityRetrySnapshotSaved &&
                  !streaming.currentTurnSuperseded
                ) {
                  // The snapshot owns the pending logical retry now. Closing
                  // its channel binding here would poison the resumed request.
                  streaming.currentChannelBackend = undefined;
                } else {
                  await projectInterruptedRequest();
                  await emitRuntimeEvent({
                    type: "turn.interrupted",
                    provider: runtimeSession.provider,
                    reason: streaming.internalAbortReason ?? "provider_capacity_retry_cancelled",
                    metadata: event.metadata,
                  });
                }
              }
              await releasePendingProviderRawEvent(correlatedProviderRawEvent);
              suppressProviderRawForCurrentTurn = false;
              clearRuntimeCredentialAttempt(streaming, failedCredentialAttemptId);
              clearTraceTurnState();
              responseText = "";
              channelResponseText = "";
              deliveredVisibleThisTurn.length = 0;
              clearPendingGeneratedMedia();
              clearActiveToolState();
              streaming.turnActive = false;
              // The existing generator retains this input on interruption and
              // creates a new durable attempt before the provider consumes it.
              streaming.interrupted = true;
              if (!continueRetry && !streaming.currentTurnSuperseded) streaming.done = true;
              signalTurnComplete();
              continue;
            }
          }
          // Exhausting the budget cannot make a side-effecting or unbound
          // attempt safe to repeat, including the final allowed attempt.
          if (!terminalAttemptHasNoEffects) {
            capacityTerminalReason = "provider_capacity_retry_unsafe";
          } else {
            capacityTerminalReason ??=
              capacityDecision.action === "exhausted"
                ? PROVIDER_CAPACITY_EXHAUSTED_REASON
                : "provider_capacity_retry_unsafe";
          }
          capacityProviderError = event.error;
          event = {
            ...event,
            error:
              capacityTerminalReason === PROVIDER_CAPACITY_EXHAUSTED_REASON
                ? PROVIDER_CAPACITY_EXHAUSTED_MESSAGE
                : PROVIDER_CAPACITY_UNSAFE_MESSAGE,
            recoverable: false,
            failureKind:
              capacityTerminalReason === PROVIDER_CAPACITY_EXHAUSTED_REASON
                ? "provider_capacity_exhausted"
                : "provider_capacity_retry_unsafe",
            rawEvent: { ...event.rawEvent, failureReason: capacityTerminalReason },
          };
        }
        log[suppressedRecoverable ? "info" : "warn"](
          suppressedRecoverable ? "Turn interrupted by recoverable runtime failure" : "Turn failed",
          {
            runId,
            sessionName,
            recoverable: event.recoverable ?? true,
            internalAbortReason,
            error: event.error,
            failureDetails: formatRuntimeFailureDetails(event),
            rawEvent: rawEventSummary,
          },
        );

        const interruptedEvent = {
          type: "turn.interrupted",
          provider: runtimeSession.provider,
          reason: recoveryReason,
          metadata: event.metadata,
        };
        const deferCronInterruption = suppressedRecoverable && streaming.currentTurnProvenance?.cronRunId;
        if (suppressedRecoverable) {
          try {
            if (!deferCronInterruption) await emitRuntimeEvent(interruptedEvent);
            await releasePendingProviderRawEvent(correlatedProviderRawEvent);
            suppressProviderRawForCurrentTurn = false;
            recordTerminalTraceOnce({
              status: "interrupted",
              eventType: "turn.interrupted",
              abortReason: recoveryReason,
              error: null,
              payloadJson: {
                recoverable: event.recoverable ?? true,
                suppressedRecoverable,
                failureDetails: formatRuntimeFailureDetails(event) ?? null,
                rawEvent: rawEventSummary ?? null,
                metadata: event.metadata ?? null,
              },
            });
            flushObservationEvents("turn.interrupt", {
              provider: runtimeSession.provider,
              recoverable: event.recoverable ?? true,
              suppressedRecoverable,
              error: null,
              abortReason: recoveryReason,
            });
          } catch (error) {
            if (deferCronInterruption) await emitHostRuntimeTerminal(interruptedEvent);
            // A failed physical diagnostic must not leave an open logical
            // request when no continuation was committed to the restart stash.
            await projectInterruptedRequest();
            throw error;
          }
        }
        interruptedRecoveryCancelled ||=
          streaming.pendingAbort || isExplicitLocalRuntimeAbort(streaming.internalAbortReason);

        responseText = "";

        channelResponseText = "";
        deliveredVisibleThisTurn.length = 0;
        clearPendingGeneratedMedia();
        clearActiveToolState();
        streaming.compacting = false;
        streaming.lastToolFailure = undefined;
        const pendingAbortBeforeCleanup = streaming.pendingAbort
          ? (streaming.internalAbortReason ?? "deferred_abort")
          : undefined;
        // Keep explicit cancellation latched until it is consumed, including
        // if terminal projection/feedback throws before the normal tail.
        streaming.turnActive = false;
        streaming.internalAbortReason = pendingAbortBeforeCleanup;
        const mayRecoverCurrentTurn = () =>
          ownsRuntimeSlot() &&
          !streaming.done &&
          !streaming.abortController.signal.aborted &&
          !pendingAbortBeforeCleanup &&
          !streaming.pendingAbort;

        if (suppressedRecoverable) {
          // Its interrupted terminal and usage were already recorded above.
          // An explicit abort wins over the physical recovery restart.
          if (finishPendingTerminalAbort(pendingAbortBeforeCleanup)) {
            if (deferCronInterruption) await emitHostRuntimeTerminal(interruptedEvent);
            // Retiring the physical attempt must also settle the captured
            // logical request before cleanup removes its projection identity.
            await projectInterruptedRequest();
            clearTraceTurnState();
            streaming.currentChannelBackend = undefined;
            signalTurnComplete();
            break;
          }
          const restartReason = recoveryReason ?? "recoverable_interrupt_failure";
          markOwnedLiveIdle("turn interrupted");
          log.info("Suppressing recoverable interrupted turn failure", {
            runId,
            sessionName,
            internalAbortReason: restartReason,
            error: event.error,
          });
          // End the session instead of `continue`: claude-code can wedge after
          // an interrupt-during-tool_use (`[ede_diagnostic] stop_reason=tool_use`).
          // Subsequent prompts to the wedged subprocess silently no-op while the
          // dispatch queue keeps growing. Closing here forces a fresh SDK spawn
          // immediately; preserve queued/current messages so the next session
          // can drain them instead of losing the interrupted turn.
          // A physically closed/aborted handle is not evidence of an explicit
          // cancel request. Retain the existing replay fences and require the
          // current owner plus a positive cancellation check at the stash boundary.
          /**
           * Allows stashing only for the exact owner with no explicit cancellation.
           * Physical done/abort flags are not cancellation witnesses; existing
           * replay fences still govern stash acceptance, and callers must prove
           * that the stash contains this full binding before deferring its terminal.
           */
          const mayContinueInterruptedRequest = () =>
            streamingSessions.get(sessionName) === streaming &&
            !interruptedRecoveryCancelled &&
            !streaming.pendingAbort &&
            !isExplicitLocalRuntimeAbort(streaming.internalAbortReason);
          let stashedCount = 0;
          let logicalRequestContinues = false;
          try {
            if (mayContinueInterruptedRequest()) {
              stashedCount = stashPendingRuntimeMessages(sessionName, streaming, stashedMessages, {
                crashRecovery,
                keepSupersededTurnWithoutEffects: true,
                owedSupersededInputs: (successors) => owedActiveRestartAtoms(streaming, successors),
              });
              if (stashedCount > 0) {
                // Selection, stash inspection and restart arming are synchronous.
                // Successors alone do not continue the failed logical request.
                restartStashedReason = restartReason;
                logicalRequestContinues = Boolean(
                  interruptedChannelBackend &&
                    stashedMessages
                      .get(sessionName)
                      ?.some((message) =>
                        isDeepStrictEqual(message.launchPrompt?._channelBackend, interruptedChannelBackend),
                      ),
                );
              }
            }
          } finally {
            if (!logicalRequestContinues) {
              await projectInterruptedRequest();
              // Terminal sinks may yield to cancellation or a replacement owner.
              if (!mayContinueInterruptedRequest()) restartStashedReason = undefined;
            }
            if (deferCronInterruption) {
              const replay = restartStashedReason && stashedCount > 0 && stashedTurnInput([...currentPendingIds]);
              await emitHostRuntimeTerminal({ ...interruptedEvent, ...(replay ? { turnReplayed: true } : {}) });
            }
          }
          if (stashedCount === 0) {
            log.info("Skipping recoverable interrupt replay because the current turn is not replay-safe", {
              runId,
              sessionName,
              startedTool: currentTurnHadToolStarted,
              materializedOutput: currentTurnHadMaterializedOutput,
              durableBinding: currentTurnReplaySafety.durableBinding,
            });
          }
          streaming.done = true;
          streaming.currentChannelBackend = undefined;
          if (!streaming.abortController.signal.aborted) streaming.abortController.abort();
          signalTurnComplete();
          clearTraceTurnState();
          break;
        }

        const modelBrokerRetryApproved =
          streaming.currentRuntimeCredential?.authMethod !== "model-broker" ||
          credentialFailureRecord?.modelBrokerFeedback?.nextAction === "advance";
        if (
          !capacityTerminalReason &&
          credentialFailureSignal?.retryableByCredential &&
          modelBrokerRetryApproved &&
          streaming.currentRuntimeCredential?.credentialId &&
          mayRecoverCurrentTurn() &&
          // The stash also contains queued successors. Their presence cannot
          // justify suppressing this turn's failure or replaying partial input.
          currentTurnReplaySafety.replayable &&
          !streaming.currentTurnSuperseded &&
          currentPendingIds.size > 0 &&
          new Set(ownMessages.map((message) => message.pendingId)).size === currentPendingIds.size &&
          (!accountLimit ||
            (currentTurnReplaySafety.durableBinding === "terminal" &&
              !streaming.interrupted &&
              !!streaming.currentTraceTurnId &&
              beginQuotaEpisode(
                {
                  sessionKey: session.sessionKey,
                  agentId: agent.id,
                  runtimeProvider: runtimeSession.provider,
                  model: failedModel,
                },
                streaming.currentRuntimeCredential.credentialId,
                streaming.currentTraceTurnId,
              )))
        ) {
          const restartReason = `runtime_credential_${credentialFailureSignal.kind}`;
          const stashedCount = stashOwnedCurrentTurnMessages({
            crashRecovery,
          });
          if (stashedCount > 0 && streaming.currentRuntimeCredential?.credentialId) {
            // This physical delivery is terminal even when the failure is
            // hidden from user-facing channels and retried on a fresh runtime.
            // Close the canonical trace with the attempt's first-terminal
            // status/timestamp before starting the replacement delivery.
            recordTerminalTraceOnce({
              status: "failed",
              eventType: "turn.failed",
              abortReason: restartReason,
              error: truncateLogDetail(event.error),
              payloadJson: {
                recoverable: true,
                autoRecovered: true,
                credentialRetry: true,
                credentialFailureKind: credentialFailureSignal.kind,
                failureDetails: formatRuntimeFailureDetails(event) ?? null,
                rawEvent: rawEventSummary ?? null,
                metadata: event.metadata ?? null,
              },
            });
            if (!accountLimit && streaming.currentRuntimeCredential.authMethod !== "model-broker") {
              try {
                await refreshRuntimeCredential(streaming.currentRuntimeCredential.credentialId, {
                  reason: "retryable_failure",
                });
              } catch (error) {
                log.warn("Runtime credential refresh after failure failed", {
                  runId,
                  sessionName,
                  credentialId: streaming.currentRuntimeCredential.credentialId,
                  error,
                });
              }
            }
            // Refresh can yield to an explicit abort or a replacement handle.
            // Do not arm a retry from the old ownership snapshot.
            if (!mayRecoverCurrentTurn()) {
              finishPendingTerminalAbort(pendingAbortBeforeCleanup);
              clearTraceTurnState();
              streaming.currentChannelBackend = undefined;
              streaming.done = true;
              signalTurnComplete();
              break;
            }
            restartStashedReason = restartReason;
            log.info("Closing runtime after retryable credential failure", {
              runId,
              sessionName,
              credentialId: streaming.currentRuntimeCredential.credentialId,
              kind: credentialFailureSignal.kind,
              pendingMessages: streaming.pendingMessages.length,
              stashedMessages: stashedCount,
            });
            streaming.currentTurnToolStarted = false;
            resetTurnToolContinuationLedger(turnToolContinuation);
            streaming.currentTurnInputMutated = false;
            streaming.done = true;
            if (!streaming.abortController.signal.aborted) streaming.abortController.abort();
            signalTurnComplete();
            clearTraceTurnState();
            break;
          }
          log.warn("Skipping runtime credential retry because no replay-safe turn messages are available", {
            runId,
            sessionName,
            credentialId: streaming.currentRuntimeCredential?.credentialId,
            kind: credentialFailureSignal.kind,
            startedTool: currentTurnHadToolStarted,
            materializedOutput: currentTurnHadMaterializedOutput,
            durableBinding: currentTurnReplaySafety.durableBinding,
          });
        }

        if (!capacityTerminalReason && credentialFailureSignal?.retryableByCredential && !modelBrokerRetryApproved) {
          log.warn("Skipping model-broker failover without authoritative pre-effect advance", {
            runId,
            sessionName,
            attemptId: streaming.currentRuntimeCredential?.attemptId,
            effectState: resolveModelBrokerEffectState(currentTurnReplaySafety),
          });
        }

        const sessionRecoveryFailure = classifyRuntimeSessionRecoveryFailure({
          runtimeProvider: runtimeSession.provider,
          error: event.error,
          rawEvent: event.rawEvent,
        });
        const sessionRecoveryHasStateToClear =
          sessionRecoveryFailure?.kind !== "provider_session_missing" || hasStoredProviderSessionId(session);
        const canRecoverSession = () =>
          mayRecoverCurrentTurn() && sessionRecoveryHasStateToClear && currentTurnReplaySafety.replayable;
        if (sessionRecoveryFailure && canRecoverSession()) {
          const recoveryPlan = resolveRuntimeSessionRecoveryPlan(sessionRecoveryFailure);
          // Recovery continues this same logical channel request. Record the
          // failed physical attempt below, but defer its channel terminal output
          // until the recovered request completes or fails without recovery.
          const history = getRecentHistory(sessionName, 48).filter(
            (message) => message.id > (session.historyResetAfterId ?? 0),
          );
          // The restated request is this turn's own input, not the newest history
          // row, which may be another sender's queued message.
          const ownPendingIds = new Set(streaming.currentTurnPendingIds ?? []);
          const recovery = buildRuntimeContextRecoveryPrompt({
            sessionName,
            runtimeProvider: runtimeSession.provider,
            model,
            error: event.error,
            recoveryKind: sessionRecoveryFailure.kind,
            history,
            latestUserRequest: currentTurnPromptText(),
          });
          const queuedSuccessors = streaming.pendingMessages
            .filter((message) => !message.pendingId || !ownPendingIds.has(message.pendingId))
            .map((message) => ({ ...message }));
          let resetApplied: boolean;
          try {
            resetApplied = resetSession(session.sessionKey, { preserveHistoryContext: true });
          } catch (error) {
            // The physical attempt is already terminal. Without a successful
            // reset there is no recovery handoff to settle this logical request.
            try {
              if (capturedChannelTerminal) {
                await projectRuntimeEventToChannel(
                  capturedChannelTerminal.event,
                  undefined,
                  capturedChannelTerminal.metadata,
                  () =>
                    capturedChannelTerminal.ownsProjection() && (!crashRecovery || crashRecovery.acceptingDeliveries),
                  capturedChannelTerminal,
                );
              }
            } catch (projectionError) {
              log.warn("Failed to settle channel request after provider-state reset failure", {
                sessionName,
                errorKind: projectionError instanceof Error ? projectionError.name : typeof projectionError,
              });
            }
            throw error;
          }
          session.sdkSessionId = undefined;
          session.providerSessionId = undefined;
          session.runtimeProvider = undefined;
          session.runtimeSessionDisplayId = undefined;
          session.runtimeSessionParams = undefined;
          revokeAgentRuntimeContextsForSession(session.sessionKey, {
            reason: recoveryPlan.reason,
          });
          const recoveredMessage = createQueuedRuntimeUserMessage({
            prompt: recovery.prompt,
            deliveryBarrier: "after_tool",
            deliveryBarrierSource: "inferred",
            // The recovery prompt restates the session's recent history, other
            // senders' queued messages included: it is no longer the trigger
            // fire's own text, so the recovered turn carries no trigger owner.
            ...withoutTriggerAuthority(streaming.currentTurnAuthority ?? {}),
            _channelBackend: streaming.currentChannelBackend,
            ...continuationSource(),
            _agentId: streaming.sessionAgentId ?? agent.id,
            _runtimeProviderId: runtimeSession.provider,
          });
          // Messages queued behind the failed turn keep their own sender's envelope.
          recoveredMessage.recoveryNotice = true;
          stashedMessages.set(sessionName, copyTerminalQueue(streaming, [recoveredMessage, ...queuedSuccessors]));
          restartStashedReason = recoveryPlan.reason;

          log.warn(recoveryPlan.logMessage, {
            runId,
            sessionName,
            provider: runtimeSession.provider,
            model,
            kind: sessionRecoveryFailure.kind,
            matched: sessionRecoveryFailure.matched,
            confidence: sessionRecoveryFailure.confidence,
            resetApplied,
            historyMessages: history.length,
            recoveryPromptChars: recovery.chars,
          });
          recordTerminalTraceOnce({
            status: "failed",
            eventType: "turn.failed",
            abortReason: recoveryPlan.reason,
            error: truncateLogDetail(event.error),
            payloadJson: {
              recoverable: event.recoverable ?? true,
              autoRecovered: true,
              recoveryKind: sessionRecoveryFailure.kind,
              matched: sessionRecoveryFailure.matched,
              confidence: sessionRecoveryFailure.confidence,
              failureDetails: formatRuntimeFailureDetails(event) ?? null,
              rawEvent: rawEventSummary ?? null,
              metadata: event.metadata ?? null,
            },
          });
          recordTraceEvent({
            turnId: streaming.currentTraceTurnId,
            provider: runtimeSession.provider,
            model,
            eventType: recoveryPlan.traceEventType,
            eventGroup: "session",
            status: "recovering",
            source: streaming.currentSource,
            payloadJson: {
              reason: recoveryPlan.reason,
              recoveryKind: sessionRecoveryFailure.kind,
              resetApplied,
              matched: sessionRecoveryFailure.matched,
              confidence: sessionRecoveryFailure.confidence,
              historyMessages: history.length,
              recoveryPromptChars: recovery.chars,
              recoveryMessageCount: recovery.messageCount,
              recoveryTruncated: recovery.truncated,
              currentTurnHadToolStarted,
            },
          });
          updateOwnedLiveState({
            activity: "thinking",
            summary: recoveryPlan.liveSummary,
            agentId: agent.id,
            runId,
            provider: runtimeSession.provider,
            model,
            source: streaming.currentSource,
          });
          streaming.currentTurnToolStarted = false;
          resetTurnToolContinuationLedger(turnToolContinuation);
          streaming.currentTurnInputMutated = false;
          streaming.internalAbortReason = recoveryPlan.reason;
          streaming.interrupted = true;
          clearRuntimeCredentialAttempt(streaming, failedCredentialAttemptId);
          signalTurnComplete();
          clearTraceTurnState();
          streaming.done = true;
          streaming.currentChannelBackend = undefined;
          break;
        }
        if (sessionRecoveryFailure && !sessionRecoveryHasStateToClear) {
          log.warn("Skipping missing provider session recovery because no stored session id was resumed", {
            runId,
            sessionName,
            provider: runtimeSession.provider,
            matched: sessionRecoveryFailure.matched,
          });
        } else if (sessionRecoveryFailure) {
          log.warn("Skipping runtime session auto-recovery because the current turn is not replay-safe", {
            runId,
            sessionName,
            kind: sessionRecoveryFailure.kind,
            startedTool: currentTurnHadToolStarted,
            materializedOutput: currentTurnHadMaterializedOutput,
            durableBinding: currentTurnReplaySafety.durableBinding,
          });
        }

        const channelBackendFailure = streaming.currentChannelBackend !== undefined;
        const loginStubFailure = isRuntimeProviderLoginStub(event.error, { provider: runtimeSession.provider });
        const operatorError = explainRuntimeCredentialProviderFailure(event.error, streaming.currentRuntimeCredential);
        if (operatorError !== event.error) {
          // Credential label and auth method stay in logs/trace/observation;
          // the chat channel keeps the provider's original failure text.
          log.warn("Runtime credential provider failure", { runId, sessionName, error: operatorError });
        }
        // Retries that ran out replace the provider's text with the capacity sentence for the chat.
        // Agents and the operator keep the retry outcome and the provider's own cause.
        const operatorCause =
          capacityProviderError !== undefined && capacityTerminalReason
            ? `${capacityTerminalReason}: ${explainRuntimeCredentialProviderFailure(capacityProviderError, streaming.currentRuntimeCredential)}`
            : operatorError;
        if (!loginStubFailure && capturedChannelTerminal) {
          // Capacity classification happens after broker feedback. Keep the
          // original request, timestamp and fences while projecting its final
          // safe message; intermediate retries never prepare a terminal manifest.
          const channelFailureEvent =
            capacityTerminalReason && capturedChannelTerminal.event.type === "turn.failed"
              ? {
                  ...capturedChannelTerminal.event,
                  error: event.error,
                  recoverable: event.recoverable,
                  failureKind: event.failureKind,
                }
              : capturedChannelTerminal.event;
          await projectRuntimeEventToChannel(
            channelFailureEvent,
            undefined,
            capturedChannelTerminal?.metadata,
            capturedChannelTerminal?.ownsProjection,
            capturedChannelTerminal,
          );
        }
        await emitRuntimeEvent({
          ...stripRuntimeRawEvent(event),
          provider: runtimeSession.provider,
        });
        await releasePendingProviderRawEvent(correlatedProviderRawEvent);
        suppressProviderRawForCurrentTurn = false;
        recordTerminalTraceOnce({
          status: "failed",
          eventType: "turn.failed",
          abortReason: capacityTerminalReason ?? null,
          error: event.error,
          providerSessionIdAfter: session.providerSessionId ?? session.sdkSessionId ?? null,
          payloadJson: {
            recoverable: event.recoverable ?? true,
            suppressedRecoverable,
            failureDetails: formatRuntimeFailureDetails(event) ?? null,
            rawEvent: rawEventSummary ?? null,
            metadata: event.metadata ?? null,
            credentialLabel: streaming.currentRuntimeCredential?.label ?? null,
            authMethod: streaming.currentRuntimeCredential?.authMethod ?? null,
          },
        });
        flushObservationEvents("turn.failed", {
          provider: runtimeSession.provider,
          recoverable: event.recoverable ?? true,
          suppressedRecoverable,
          // Observers are agents and operators: they read the cause, not the chat sentence.
          error: operatorRuntimeFailureDetail(operatorCause),
          abortReason: capacityTerminalReason ?? null,
        });
        const failedTraceTurnId = streaming.currentTraceTurnId;
        clearTraceTurnState();

        streaming.currentTurnToolStarted = false;
        resetTurnToolContinuationLedger(turnToolContinuation);
        streaming.currentTurnInputMutated = false;
        streaming.currentChannelBackend = undefined;
        clearRuntimeCredentialAttempt(streaming, failedCredentialAttemptId);

        if (streaming.agentMode !== "sentinel" && !channelBackendFailure && !loginStubFailure) {
          // Defense in depth: open-tools / interrupt-class recoverables are
          // folded into suppressedRecoverable above (stash + restart, no chat
          // Error). Channel-backend already projects an opaque safe error.
          if (
            !shouldEmitUserFacingTurnFailure({
              error: event.error,
              recoverable: event.recoverable,
              suppressedRecoverable,
              interrupted: streaming.interrupted,
              internalAbortReason,
            })
          ) {
            log.info("Suppressing user-facing recoverable open-tool or interrupt failure", {
              runId,
              sessionName,
              recoverable: event.recoverable ?? true,
              interrupted: streaming.interrupted,
              internalAbortReason,
              error: event.error,
            });
          } else {
            const operatorNote = streaming.currentTurnAuthority?._operatorPrivateReader
              ? { cause: operatorRuntimeFailureDetail(operatorCause), reference: failedTraceTurnId }
              : undefined;
            const source = noticeSource();
            const failure = event.error;
            await publishFailureNotice(createFailureNotice(source, runtimeSession.provider, failure), async (emitId) =>
              emitResponse(
                formatUserFacingTurnFailure(failure, Date.now(), operatorNote),
                undefined,
                failedTraceTurnId,
                emitId,
              ),
            ).catch((error) => log.warn("Failed to publish turn failure notice", { sessionName, error }));
          }
        }
        updateOwnedLiveState({
          activity: "blocked",
          summary: truncateLiveSummary(operatorRuntimeFailureDetail(operatorCause)) || "turn failed",
          agentId: agent.id,
          runId,
          provider: runtimeSession.provider,
          model,
          source: streaming.currentSource,
        });

        if (finishPendingTerminalTransition("failed", pendingAbortBeforeCleanup)) {
          signalTurnComplete();
          break;
        }
        signalTurnComplete();
      }
    }
  } finally {
    // Never let an exceptional/ownership-loss path externalize a raw envelope
    // that did not reach its canonical write-ahead boundary.
    pendingProviderRawEvents.length = 0;
    clearObservationPulse();
    log.info("Streaming session ended", { runId, sessionName });

    try {
      // An awaited terminal sink can fail before its normal cancellation tail.
      // Preserve the pending queue without arming recovery on that exit too.
      finishPendingTerminalAbort();
      const terminalRecordedBeforeFinalization = Boolean(
        streaming.currentCrashRecoveryTerminal || streaming.currentTraceTurnTerminalRecorded,
      );
      const turnReplayed = prepareUnterminatedTurnRecovery() === true;
      recordUnterminatedTurnExit(turnReplayed);
      await projectUnterminatedChannelTurn(terminalRecordedBeforeFinalization);
    } catch (error) {
      // A lost crash-recovery fence has already made the coordinator reject
      // new work. It must not prevent provider/process cleanup below.
      log.error("Failed to finalize runtime turn before session cleanup", {
        runId,
        sessionName,
        error,
      });
    }
    streaming.currentChannelBackend = undefined;
    if (streaming.currentCrashRecoveryAttemptId && crashRecovery?.ownershipFailure) {
      log.warn("Detaching crash recovery attempt after ownership loss", {
        runId,
        sessionName,
        attemptId: streaming.currentCrashRecoveryAttemptId,
      });
      streaming.currentCrashRecoveryAttemptId = undefined;
    }
    try {
      clearTraceTurnState();
    } catch (error) {
      log.error("Failed to clear runtime trace state during cleanup", {
        runId,
        sessionName,
        error,
      });
    }
    streaming.durableTurnPreparationFailed = false;
    streaming.onSkillGatePersisted = undefined;
    clearProviderInactivityWatch();
    clearIdleSessionEvictionTimer();
    toolLivenessLease.clear();
    streaming.done = true;
    streaming.starting = false;
    streaming.turnActive = false;
    streaming.compacting = false;

    // Cascade authority revocation before terminal cleanup releases the lease.
    if (!streaming.abortController.signal.aborted) {
      streaming.abortController.abort();
    }

    // Unblock generator if it is waiting (between turns or waiting for turn complete)
    if (streaming.pushMessage) {
      streaming.pushMessage(null);
      streaming.pushMessage = null;
    }
    if (streaming.onTurnComplete) {
      streaming.onTurnComplete();
      streaming.onTurnComplete = null;
    }

    await closeRuntimeSession();

    try {
      const finalCredential = streaming.currentRuntimeCredential;
      if (
        finalCredential?.authMethod === "model-broker" &&
        finalCredential.attemptId &&
        finalCredential.modelBrokerAttemptTerminal !== true
      ) {
        await reportModelBrokerAbandoned(
          finalCredential,
          resolveModelBrokerEffectState(getRuntimeTurnReplaySafety(streaming, crashRecovery)),
        );
        finalCredential.modelBrokerAttemptTerminal = true;
      } else if (finalCredential?.authMethod !== "model-broker") {
        completeRuntimeCredentialAttempt(finalCredential?.attemptId, {
          status: "abandoned",
          metadata: { phase: "runtime.event_loop.finally" },
        });
      }
    } catch (error) {
      log.warn("Failed to abandon runtime credential attempt during cleanup", {
        runId,
        sessionName,
        error,
      });
    }
    // Feedback can yield to a replacement. Decide ownership only after every
    // cleanup await, immediately before releasing the slot and its queued work.
    try {
      if (ownsRuntimeSlot()) {
        streamingSessions.delete(sessionName);
        try {
          if (restartStashedReason && restartStashedSession) {
            await restartStashedSession({
              sessionName,
              reason: restartStashedReason,
              cutProvider: runtimeSession.provider,
              cutSource: streaming.currentSource,
              cutToolName: streaming.currentToolName,
            });
          }
        } finally {
          drainPendingStarts();
        }
      } else if (restartStashedReason) {
        // Someone else released the slot before this cleanup finished. A live
        // replacement re-injects the stash when it starts; with no replacement
        // the stash waits for the next prompt. Never skip that restart silently.
        const replacementOwnsSlot = streamingSessions.has(sessionName);
        const stashedQueueSize = stashedMessages.get(sessionName)?.length ?? 0;
        log.warn("Skipping stashed recovery restart: the runtime slot was released before cleanup finished", {
          runId,
          sessionName,
          reason: restartStashedReason,
          stashedQueueSize,
          replacementOwnsSlot,
        });
        recordTraceEvent({
          provider: runtimeSession.provider,
          model,
          eventType: "dispatch.restart_skipped",
          eventGroup: "dispatch",
          status: "skipped",
          payloadJson: {
            reason: restartStashedReason,
            skippedReason: "runtime_slot_released",
            stashedQueueSize,
            replacementOwnsSlot,
          },
        });
      }
    } finally {
      streaming.eventLoopActive = false;
    }
  }
}

async function reportModelBrokerAbandoned(
  credential: NonNullable<RuntimeHostStreamingSession["currentRuntimeCredential"]>,
  effectState: RuntimeModelBrokerEffectState,
): Promise<ModelBrokerAttemptFeedbackResult> {
  if (
    !credential.attemptId ||
    !credential.modelBrokerId ||
    !credential.modelBrokerLeaseId ||
    !credential.modelBrokerRuntimeId ||
    !credential.modelBrokerSessionKey ||
    !credential.modelBrokerTurnId
  ) {
    throw new Error("Model-broker attempt is missing authoritative abandonment metadata.");
  }
  return reportRuntimeModelBrokerAttempt(createModelBroker(credential.modelBrokerId), {
    attemptId: credential.attemptId,
    turnId: credential.modelBrokerTurnId,
    leaseId: credential.modelBrokerLeaseId,
    runtimeId: credential.modelBrokerRuntimeId,
    sessionKey: credential.modelBrokerSessionKey,
    outcome: "abandoned",
    effectState,
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

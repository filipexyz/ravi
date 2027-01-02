import { TrackedWorkDrain, type WorkDrainProof, type WorkDrainStatus } from "./runtime/work-drain.js";
/**
 * Channel Gateway (omni-backed)
 *
 * Routes bot responses back to channel instances via OmniSender.
 * Inbound message handling is done by OmniConsumer.
 *
 * Subscriptions maintained here:
 *   ravi.session.*.response    → send via omni HTTP
 *   ravi.session.*.claude      → typing heartbeat (Claude compatibility)
 *   ravi.session.*.runtime     → typing heartbeat (provider-neutral)
 *   ravi.session.*.stream      → typing heartbeat renewal on streamed chunks
 *   ravi.session.*.delivery    → native delivery observation for presence renewal
 *   ravi.outbound.deliver      → direct channel delivery
 *   ravi.outbound.reaction     → emoji reactions
 *   ravi.outbound.message.delete → delete own channel messages
 *   ravi.outbound.message.edit → edit own channel messages
 *   ravi.media.send            → media files
 *   ravi.tts                   → generate extension-playback TTS audio
 *   ravi.stickers.send         → WhatsApp stickers
 *   ravi.channel.presence.*    → native channel presence indicators
 *   ravi.config.changed        -> reload router config
 */

import { deliverVoiceApprovalRequest, VOICE_CHANNEL } from "./voice/approvals.js";
import { LIBRARY_REQUEST_CHANNEL } from "./library/request-channel.js";
import {
  type GuardedSession,
  guardedSessionForChat,
  guardedSessionForChatStrict,
  guardTextForChat,
  guardTextForGuardedSession,
  isGuardedSession,
  normalizeOutboundJid,
} from "./knowledge/egress/guard.js";
import { extractKnowledgeMarkers, handleKnowledgeMarkers } from "./knowledge/markers.js";
import { KNOWLEDGE_CURATOR_CHANNEL } from "./knowledge/types.js";
import { isEmptyOrExactSilentText, isExactSilentTokenText, isSilentTokenText, SILENT_TOKEN } from "./silent-token.js";
import { unlink } from "node:fs/promises";
import { nats, flushNats as flushNatsConnection } from "./nats.js";
import type { ResponseContentPart, ResponseMediaAttachment, ResponseMessage } from "./runtime/message-types.js";
import { configStore } from "./config-store.js";
import { trackCronDelivery } from "./cron/delivery.js";
import { observeFailureNoticeDelivery } from "./runtime/failure-notice.js";
import { recordDeliveryTrace, recordPresenceTrace, recordResponseEmittedTrace } from "./session-trace/channel-trace.js";
import { listRecentSessionEventsByType } from "./session-trace/session-trace-db.js";
import { logger } from "./utils/logger.js";
import { errorDiagnostic } from "./utils/error-diagnostic.js";
import { reportErrorDiagnostic } from "./utils/error-reporting.js";
import type { OmniSender } from "./omni/sender.js";
import type { OmniConsumer } from "./omni/consumer.js";
import { getAgentPlatformIdentity, recordOutbound } from "./contacts.js";
import {
  NO_INSTANCE_FOR_ACCOUNT,
  isNativeOnlyProvider,
  nativeOwnsAccount,
  resolveOutboundAccount,
  type OutboundAccountResolution,
} from "./channels/account-resolution.js";
import { assertChannelSupportsStickers } from "./channels/capabilities.js";
import type { ChannelChatActionContent } from "./channels/chat-actions.js";
import {
  OutboundMediaRouteError,
  describeNativeMediaPublish,
  enqueueNativeMedia,
} from "./channels/outbound-media-router.js";
import {
  ChannelOutboundPublishHandoffError,
  getChannelOutboundPublishJob,
  publishChannelOutboundJobDurably,
} from "./channels/outbound-publish-outbox.js";
import { warnIfNativeOutboundUndeliverable } from "./channels/native-readiness.js";
import { buildChannelChatActionJob, buildChannelOutboundJobFromResponse } from "./channels/outbound-stream.js";
import { subjectForChannelPresence } from "./channels/presence-consumer.js";
import type { StickerSendEvent } from "./stickers/send.js";
import { getSessionByName } from "./router/index.js";
import {
  dbGetChat,
  dbGetSessionDefaultChatId,
  dbMarkChatMessageDeleted,
  dbMarkChatMessageEdited,
  dbSaveMessageMeta,
  dbUpsertChatMessage,
} from "./router/router-db.js";
import { prepareOmniMentionMessage, type OmniUserMention } from "./omni/mentions.js";
import { resolveOmniConnection } from "./omni-config.js";
import { resolveOmniGroupMetadata } from "./omni/group-metadata-cache.js";
import { buildRaviTtsRequest, handleRaviTtsRequest, RAVI_TTS_TOPIC, shouldAutoTtsForAgent } from "./audio/tts.js";
import {
  handleSlackThreadCreationDelivery,
  reconcileSlackThreadLifecycle,
  refreshSlackThreadCards,
  isThreadCardRefreshHint,
  type SlackThreadLifecycleDependencies,
} from "./channels/slack/thread-lifecycle.js";
import { reconcileHandoffs } from "./handoffs/reconcile.js";
import { sendSlackMedia } from "./channels/slack/media.js";
import { deliverSlackAutomaticMedia } from "./channels/slack/automatic-media-output.js";
import { attachApprovalRequestMessageId, getApprovalRequest, recordApprovalDeliveries } from "./approval/store.js";
import { finalizeStoredSlackApprovalDelivery } from "./approval/service.js";
import { sendSlackPrivateCards, sendSlackText } from "./channels/slack/text-send.js";
import { SessionResponseQueue } from "./gateway-response-order.js";

const log = logger.child("gateway");

/** How long the gateway remembers the outcome of a keyed direct send. */
const DIRECT_SEND_KEY_TTL_MS = 60 * 60_000;
const PRESENCE_RENEW_THROTTLE_MS = 4_000;
/**
 * Waits before each post-delivery renewal attempt. The platform clears the indicator when a message is posted:
 * the first attempt re-asserts it right away, the second (1 s after the delivery) covers a clear that landed
 * after the first.
 */
const POST_DELIVERY_RENEW_DELAYS_MS = [100, 900] as const;
const INTERRUPTED_PRESENCE_GRACE_MS = 15_000;
/**
 * How long a queued prompt keeps its indicator after the earlier turn ended without the runtime
 * picking it up. Past this, the indicator stops: it never outlives the real end of work by more.
 */
const QUEUED_PROMPT_GRACE_MS = 30_000;
/**
 * A running turn kept on after an earlier turn's end (see `terminalNamesEarlierTurn`) stops on its own
 * end. If that end never arrives, the indicator is stopped after this long with no runtime activity.
 */
const RUNNING_TURN_SILENCE_STOP_MS = 5 * 60_000;
/**
 * A native status (Slack `assistant.threads.setStatus`) already set on the same anchor is not set again
 * by runtime activity within this window unless the app posted in the conversation since. Each call
 * restarts the status animation; the platform keeps the status between posts (measured 2026-12-04: the
 * longest gap between renewals inside an active turn was 68 s with no loss). Renewals after a post are
 * never skipped.
 */
const NATIVE_STATUS_REFRESH_MS = 60_000;
const SLACK_THREAD_RECONCILIATION_INTERVAL_MS = 30_000;
type ObserveDelivery = (data: Record<string, unknown>) => void;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A response that does not reach a chat must say so in the log. Only the
 * delivered path logs `Sending response`/`Response delivered`; every other
 * outcome used to be visible only in the delivery trace, so a dropped reply
 * looked like a missing log line (2a728cd4).
 */
/**
 * Omni instance for an outbound target. A target can carry an empty
 * `accountId` (a source-less trigger turn on a session whose last account
 * was never recorded) while its canonical chat still names the instance;
 * use that instead of dropping the reply as `missing_instance` (2a728cd4).
 */
export function resolveTargetInstanceId(target: { accountId?: string; instanceId?: string }): string | undefined {
  if (!target.accountId?.trim() && target.instanceId?.trim()) {
    return configStore.resolveInstanceId(target.instanceId.trim());
  }
  return configStore.resolveInstanceId(target.accountId ?? "");
}

// Outcomes that are intended, or already logged where they happen.
const QUIET_DELIVERY_REASONS = new Set([
  "silent",
  "silent_response",
  "duplicate_media",
  "send_error",
  "library_request",
  "knowledge_curator",
  "knowledge_egress",
]);

/** Keep diagnostics on the delivery trace. A lost acknowledgement can follow a committed job. */
function nativeTextHandoffFailure(error: unknown) {
  const handoffDisposition =
    error instanceof ChannelOutboundPublishHandoffError ? error.evidence.disposition : "unknown";
  return {
    status: handoffDisposition === "finished_pre_save_missing" ? "failed" : "unknown",
    handoffDisposition,
    reason: "local_outbox_error",
    error: errorDiagnostic(error, { operation: "native_text_handoff" }).cause,
    retryable: false,
  } as const;
}

export function logUndeliveredResponse(delivery: Record<string, unknown>): void {
  const target = delivery.target as { channel?: string } | undefined;
  const fields = {
    sessionName: delivery.sessionName,
    emitId: delivery.emitId,
    reason: delivery.reason,
    ...(target?.channel ? { channel: target.channel } : {}),
    ...(typeof delivery.jobId === "string" ? { jobId: delivery.jobId } : {}),
    ...(typeof delivery.error === "string" ? { error: delivery.error } : {}),
  };
  if (delivery.status === "queued") {
    log.info("Response queued for native outbound", fields);
    return;
  }
  if (typeof delivery.reason === "string" && QUIET_DELIVERY_REASONS.has(delivery.reason)) return;
  if (delivery.status === "dropped") {
    log.warn("Response dropped", fields);
  } else if (delivery.status === "unknown") {
    log.warn("Response delivery unconfirmed", fields);
  } else if (delivery.status === "failed") {
    log.warn("Response delivery failed", fields);
  }
}

/** Strips the Knowledge reply markers (⟦gap⟧, ⟦forget⟧) from every text of a response. */
function stripKnowledgeMarkers(response: ResponseMessage): {
  response: ResponseMessage;
  gap: boolean;
  forget: boolean;
} {
  let gap = false;
  let forget = false;
  const strip = (text: string): string => {
    const extracted = extractKnowledgeMarkers(text);
    gap ||= extracted.gap;
    forget ||= extracted.forget;
    return extracted.text;
  };
  const next: ResponseMessage = { ...response };
  if (typeof response.response === "string") next.response = strip(response.response);
  if (Array.isArray(response.content)) {
    next.content = response.content.map((part) =>
      part && typeof part === "object" && part.type === "text" && typeof part.text === "string"
        ? { ...part, text: strip(part.text) }
        : part,
    );
  }
  return { response: gap || forget ? next : response, gap, forget };
}

function isWhatsAppGroupJid(chatId: string): boolean {
  return chatId.endsWith("@g.us");
}

function mergeMentions(...lists: Array<readonly OmniUserMention[] | undefined>): OmniUserMention[] | undefined {
  const byId = new Map<string, OmniUserMention>();
  for (const list of lists) {
    for (const mention of list ?? []) {
      byId.set(mention.id, mention);
    }
  }
  const mentions = Array.from(byId.values());
  return mentions.length ? mentions : undefined;
}

function isResponseMediaType(value: unknown): value is ResponseMediaAttachment["type"] {
  return value === "image" || value === "video" || value === "audio" || value === "document";
}

function normalizeResponseMediaAttachment(value: unknown): ResponseMediaAttachment | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (
    !isResponseMediaType(record.type) ||
    typeof record.filePath !== "string" ||
    !record.filePath.trim() ||
    typeof record.filename !== "string" ||
    !record.filename.trim()
  ) {
    return null;
  }

  return {
    type: record.type,
    filePath: record.filePath,
    filename: record.filename,
    ...(typeof record.mimeType === "string" ? { mimeType: record.mimeType } : {}),
    ...(typeof record.caption === "string" ? { caption: record.caption } : {}),
    ...(record.voiceNote === true ? { voiceNote: true } : {}),
    ...(typeof record.idempotencyKey === "string" ? { idempotencyKey: record.idempotencyKey } : {}),
    ...(typeof record.source === "string" ? { source: record.source } : {}),
    ...(record.metadata && typeof record.metadata === "object" && !Array.isArray(record.metadata)
      ? { metadata: record.metadata as Record<string, unknown> }
      : {}),
  };
}

function normalizeResponseContentParts(
  response: ResponseMessage,
  fallbackText: string | undefined,
): ResponseContentPart[] {
  const explicitParts = Array.isArray(response.content)
    ? response.content.flatMap((part): ResponseContentPart[] => {
        if (!part || typeof part !== "object" || Array.isArray(part)) return [];
        const record = part as Record<string, unknown>;
        if (record.type === "text" && typeof record.text === "string") {
          return [{ type: "text", text: record.text }];
        }
        if (record.type === "media") {
          const media = normalizeResponseMediaAttachment(record.media);
          return media ? [{ type: "media", media }] : [];
        }
        return [];
      })
    : [];

  const text = fallbackText?.trim() ? fallbackText : undefined;
  if (explicitParts.length === 0) {
    return text ? [{ type: "text", text }] : [];
  }
  if (text && !explicitParts.some((part) => part.type === "text")) {
    return [...explicitParts, { type: "text", text }];
  }
  return explicitParts;
}

function parsePresenceTarget(value: unknown): PresenceTarget | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (typeof record.channel !== "string" || typeof record.accountId !== "string" || typeof record.chatId !== "string") {
    return null;
  }

  return {
    channel: record.channel,
    accountId: record.accountId,
    chatId: record.chatId,
    ...(typeof record.instanceId === "string" ? { instanceId: record.instanceId } : {}),
    ...(typeof record.threadId === "string" ? { threadId: record.threadId } : {}),
    ...(typeof record.sourceMessageId === "string" ? { sourceMessageId: record.sourceMessageId } : {}),
    ...(typeof record.statusAnchorMessageId === "string"
      ? { statusAnchorMessageId: record.statusAnchorMessageId }
      : {}),
    ...(isStatusAnchorKind(record.statusAnchorKind) ? { statusAnchorKind: record.statusAnchorKind } : {}),
    ...(typeof record.canonicalChatId === "string" ? { canonicalChatId: record.canonicalChatId } : {}),
    ...(record.suppressPresence === true ? { suppressPresence: true } : {}),
  };
}

function isStatusAnchorKind(value: unknown): value is NonNullable<PresenceTarget["statusAnchorKind"]> {
  return (
    value === "last_outbound_message" ||
    value === "chat_thread_transient" ||
    value === "draft_outbound_message" ||
    value === "none"
  );
}

function deliveryAnchorMessageId(data: Record<string, unknown>): string | undefined {
  if (typeof data.platformMessageId === "string" && data.platformMessageId) return data.platformMessageId;
  if (typeof data.messageId === "string" && data.messageId) return data.messageId;
  if (typeof data.deliveryMessageId === "string" && data.deliveryMessageId) return data.deliveryMessageId;
  return undefined;
}

function withoutSourceMessageId<T extends { sourceMessageId?: string }>(source: T | undefined): T | undefined {
  if (!source) return source;
  const { sourceMessageId: _ignored, ...rest } = source;
  return rest as T;
}

function deliveryResponsePhase(data: Record<string, unknown>): string | undefined {
  return typeof data.responsePhase === "string" && data.responsePhase ? data.responsePhase : undefined;
}

function slackMessageTs(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const ts = Number(value);
  return Number.isFinite(ts) ? ts : undefined;
}

function withOutboundStatusAnchor(target: PresenceTarget, data: Record<string, unknown>): PresenceTarget {
  const anchorMessageId = deliveryAnchorMessageId(data);
  if (!anchorMessageId) return target;
  return {
    ...target,
    statusAnchorMessageId: anchorMessageId,
    statusAnchorKind: "last_outbound_message",
  };
}

/** Silent reply token — a response that is only this marker is not sent. */
export { SILENT_TOKEN };

export interface GatewayOptions {
  logLevel?: "debug" | "info" | "warn" | "error";
  omniSender: OmniSender;
  omniConsumer: OmniConsumer;
  emitEvent?: typeof nats.emit;
  /** Slack thread card wiring (thread.create finalization and root card refresh); defaults to the live runtime. */
  slackThreads?: {
    dependencies?: SlackThreadLifecycleDependencies;
    snapshot?: Parameters<typeof refreshSlackThreadCards>[3];
    retained?: Parameters<typeof refreshSlackThreadCards>[4];
  };
}

type PresenceTarget = {
  channel: string;
  accountId: string;
  instanceId?: string;
  chatId: string;
  threadId?: string;
  sourceMessageId?: string;
  statusAnchorMessageId?: string;
  statusAnchorKind?: "last_outbound_message" | "chat_thread_transient" | "draft_outbound_message" | "none";
  canonicalChatId?: string;
  suppressPresence?: boolean;
};

type NativePresenceTurnState = {
  inboundTarget?: PresenceTarget;
  outboundTarget?: PresenceTarget;
  activeTarget?: PresenceTarget;
  terminal: boolean;
};

type MessageDeleteRequest = {
  channel?: string;
  accountId: string;
  chatId: string;
  messageId: string;
  canonicalMessageId?: string;
  replyTopic?: string;
};

type MessageEditRequest = {
  channel?: string;
  accountId: string;
  chatId: string;
  messageId: string;
  text: string;
  canonicalMessageId?: string;
  replyTopic?: string;
};

type DirectSendRequest = {
  channel: string;
  accountId: string;
  to: string;
  text?: string;
  mentions?: OmniUserMention[];
  poll?: { name: string; values: string[]; selectableCount?: number };
  typingDelayMs?: number;
  pauseMs?: number;
  replyTopic?: string;
  threadId?: string;
  blocks?: readonly Record<string, unknown>[];
  /**
   * Slack only: send the card privately to these people (ephemeral in `to`, or
   * their DM with the app when they are not in it) instead of posting it.
   */
  privateTo?: readonly string[];
  /** Set by the approval service: the approval request this message shows. */
  approvalRequestId?: string;
  /**
   * Delivered once: a request with a key the gateway already delivered, or is still delivering, is answered with that
   * outcome and not sent again. Kept in memory for an hour (a gateway restart forgets it).
   */
  idempotencyKey?: string;
};

type MediaSendRequest = {
  channel: string;
  accountId: string;
  chatId: string;
  filePath: string;
  mimetype: string;
  type: "image" | "video" | "audio" | "document";
  filename: string;
  caption?: string;
  voiceNote?: boolean;
};

type ReactionRequest = {
  channel: string;
  accountId: string;
  chatId: string;
  messageId: string;
  emoji: string;
};

export class Gateway {
  private running = false;
  private omniSender: OmniSender;
  private omniConsumer: OmniConsumer;
  private emitEvent: typeof nats.emit;
  private readonly directSendReplyCapture = new Map<string, (payload: Record<string, unknown>) => void>();
  private readonly directSendOutcomes = new Map<
    string,
    { at: number; outcome: Promise<Record<string, unknown> | null> }
  >();
  private activeSubscriptions = new Set<string>();
  private responseQueue = new SessionResponseQueue();
  private presenceRenewedAt = new Map<string, number>();
  /**
   * Sessions where a background notice was taken in (`prompt.received`) after the last person's message was
   * taken in: that notice sits behind the person, so a notice's end may close a batch that includes the
   * person. The next person's receipt clears it.
   */
  private noticeBehindPersonTurn = new Map<string, Set<string | undefined>>();
  /**
   * Sessions whose running-turn silence deadline was armed by a kept notice end: that deadline belongs to the
   * person's turn running at that moment and is dropped when that turn ends.
   */
  private noticeKeptSilenceStop = new Set<string>();
  /**
   * Per session, the inbound messages whose prompts were published (queued) but not yet received by
   * the runtime, in a burst possibly more than one. While any waits, a terminal event that names none
   * of them ends an earlier turn and must not clear their indicator. Channel-free: message ids only.
   */
  private queuedPromptMessages = new Map<string, Set<string>>();
  /** Last inbound message the runtime picked up, per session (a late `prompt.published` for it is not queued). */
  private receivedPromptMessages = new Map<string, string>();
  /** Deadline that stops a queued prompt's indicator when the runtime never picks the prompt up. */
  private queuedPromptStops = new Map<string, ReturnType<typeof setTimeout>>();
  private queuedPromptGraceMs = QUEUED_PROMPT_GRACE_MS;
  /** Messages the runtime took (prompt.received / turn.started), presence-suppressed ones included, since the last stop. */
  private seenPromptMessages = new Map<string, Set<string>>();
  private lastRuntimeActivityAt = new Map<string, number>();
  private runningTurnSilenceStops = new Map<string, ReturnType<typeof setTimeout>>();
  private runningTurnSilenceMs = RUNNING_TURN_SILENCE_STOP_MS;
  /** Last native status set active per session: the anchor it went to and when. */
  private nativeStatusSetAt = new Map<string, { key: string; at: number }>();
  /** Last time the app posted or edited a message in the session's conversation. */
  private conversationPostedAt = new Map<string, number>();
  private nativeStatusRefreshMs = NATIVE_STATUS_REFRESH_MS;
  /**
   * Sessions with a turn the runtime picked up and has not ended, with that turn's message id (null
   * for a turn without one). `activeRuntimeSessions` is not enough: a published (queued) prompt also
   * marks it.
   */
  private runningPromptTurns = new Map<string, string | null>();
  private activeRuntimeSessions = new Set<string>();
  private runtimeActivitySequences = new Map<string, number>();
  private terminalRuntimeSessions = new Set<string>();
  private nativePresenceTargets = new Map<string, PresenceTarget>();
  private nativeStatusAnchors = new Map<string, PresenceTarget>();
  private nativePresenceTurns = new Map<string, NativePresenceTurnState>();
  private terminalPresenceStopped = new Set<string>();
  private postDeliveryRenewals = new Map<string, ReturnType<typeof setTimeout>>();
  private presenceTransitions = new Map<string, { active: boolean; at: number }>();
  private interruptedPresenceStops = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly cardSessions = new Set<string>();
  private cardSweep = false;
  private cardRefresh?: ReturnType<typeof setTimeout>;
  private cardBusy = false;
  /** Runtime notifications for one root arrive in bursts: they are batched into one refresh after this delay. */
  private cardRefreshDelayMs = 1500;
  private readonly slackThreads: NonNullable<GatewayOptions["slackThreads"]>;

  private scheduleCardRefresh(name?: string): void {
    if (!this.running) return;
    if (name) this.cardSessions.add(name);
    else this.cardSweep = true;
    this.flushCardRefreshSoon();
  }

  private flushCardRefreshSoon(): void {
    if (!this.running || this.cardRefresh || this.cardBusy) return;
    this.cardRefresh = setTimeout(() => {
      this.cardRefresh = undefined;
      if (!this.running) return;
      this.cardBusy = true;
      // Tracked before the first await: a drain that starts while the refresh runs waits for it.
      this.workDrain
        .run("slack-card-refresh", async () => {
          const sweep = this.cardSweep;
          const sessions = [...this.cardSessions];
          this.cardSessions.clear();
          this.cardSweep = false;
          try {
            const keys = sessions.flatMap((session) => {
              const key = getSessionByName(session)?.sessionKey;
              return key ? [key] : [];
            });
            await refreshSlackThreadCards(
              keys,
              sweep,
              this.slackThreads.dependencies,
              this.slackThreads.snapshot,
              this.slackThreads.retained,
            );
          } catch (error) {
            log.warn("Slack card refresh failed", { error });
          }
        })
        .catch((error) => log.debug("Slack card refresh not admitted", { error }))
        .finally(() => {
          this.cardBusy = false;
          if (this.cardSweep || this.cardSessions.size) this.flushCardRefreshSoon();
        });
    }, this.cardRefreshDelayMs);
    this.cardRefresh.unref?.();
  }

  private slackThreadReconciliationTimer?: ReturnType<typeof setInterval>;
  /** The reconciliation run in flight; a timer tick that finds one joins it instead of overlapping. */
  private slackThreadReconciliationInFlight: Promise<void> | null = null;
  private slackThreadReconciliationJoinedTicks = 0;
  private readonly workDrain = new TrackedWorkDrain("gateway.handlers-and-slack-reconciliation");

  constructor(options: GatewayOptions) {
    this.omniSender = options.omniSender;
    this.omniConsumer = options.omniConsumer;
    const baseEmit = options.emitEvent ?? nats.emit;
    // Lets a keyed direct send read the answer it gives, so a retry with the same key can reuse it.
    this.emitEvent = ((topic: string, data: unknown, ...rest: unknown[]) => {
      this.directSendReplyCapture.get(topic)?.(data as Record<string, unknown>);
      return (baseEmit as (...args: unknown[]) => Promise<void>)(topic, data, ...rest);
    }) as typeof nats.emit;
    this.slackThreads = options.slackThreads ?? {};
    if (options.logLevel) {
      logger.setLevel(options.logLevel);
    }
  }

  async start(): Promise<void> {
    if (this.workDrain.status().phase !== "accepting") throw new Error("WORK_DRAIN_ADMISSION_CLOSED");
    log.info("Starting gateway...");
    this.running = true;

    this.subscribeToResponses();
    this.subscribeToRuntimeEvents();
    this.subscribeToDeliveryObservations();
    this.subscribeToDirectSend();
    this.subscribeToApprovalFinalization();
    this.subscribeToReactions();
    this.subscribeToMessageDelete();
    this.subscribeToMessageEdit();
    this.subscribeToMediaSend();
    this.subscribeToTts();
    this.subscribeToStickerSend();
    this.subscribeToConfigChanges();
    await this.reconcileSlackThreads().catch((error) => {
      log.warn("Initial Slack thread lifecycle reconciliation failed", { error });
    });
    if (!this.running) return;
    this.slackThreadReconciliationTimer = setInterval(() => {
      this.reconcileSlackThreads().catch((error) => {
        log.warn("Slack thread lifecycle reconciliation failed", { error });
      });
    }, SLACK_THREAD_RECONCILIATION_INTERVAL_MS);
    this.slackThreadReconciliationTimer.unref?.();

    log.info("Gateway started");
  }

  drainStatus(): WorkDrainStatus {
    return this.workDrain.status();
  }

  requestDrain(timeoutMs?: number): Promise<WorkDrainProof> {
    this.running = false;
    this.workDrain.beginDrain();
    this.clearPostDeliveryRenewals();
    this.clearInterruptedPresenceStops();
    if (this.cardRefresh) clearTimeout(this.cardRefresh);
    this.cardRefresh = undefined;
    this.cardSessions.clear();
    this.cardSweep = false;
    if (this.slackThreadReconciliationTimer) {
      clearInterval(this.slackThreadReconciliationTimer);
      this.slackThreadReconciliationTimer = undefined;
    }
    return this.workDrain.waitForDrain(timeoutMs);
  }

  async stop(): Promise<void> {
    log.info("Stopping gateway...");
    await this.requestDrain();
    this.presenceRenewedAt.clear();
    this.noticeBehindPersonTurn.clear();
    this.noticeKeptSilenceStop.clear();
    this.queuedPromptMessages.clear();
    this.receivedPromptMessages.clear();
    this.seenPromptMessages.clear();
    this.lastRuntimeActivityAt.clear();
    this.nativeStatusSetAt.clear();
    this.conversationPostedAt.clear();
    for (const timer of this.runningTurnSilenceStops.values()) clearTimeout(timer);
    this.runningTurnSilenceStops.clear();
    this.runningPromptTurns.clear();
    for (const timer of this.queuedPromptStops.values()) clearTimeout(timer);
    this.queuedPromptStops.clear();
    this.activeRuntimeSessions.clear();
    this.runtimeActivitySequences.clear();
    this.terminalRuntimeSessions.clear();
    this.nativePresenceTargets.clear();
    this.nativeStatusAnchors.clear();
    this.nativePresenceTurns.clear();
    this.terminalPresenceStopped.clear();
    this.clearPostDeliveryRenewals();
    this.clearInterruptedPresenceStops();
    if (this.cardRefresh) clearTimeout(this.cardRefresh);
    this.cardRefresh = undefined;
    this.cardSessions.clear();
    this.cardSweep = false;
    if (this.slackThreadReconciliationTimer) {
      clearInterval(this.slackThreadReconciliationTimer);
      this.slackThreadReconciliationTimer = undefined;
    }
    log.info("Gateway stopped");
  }

  private async sendTyping(
    target: PresenceTarget,
    active: boolean,
    metadata?: { sessionName?: string; reason?: string },
  ): Promise<void> {
    if (active && this.isPresenceSuppressed(target)) return;
    const sessionName = metadata?.sessionName;
    const reason = metadata?.reason ?? "direct-send";

    if (this.shouldUseNativePresence(target)) {
      await this.sendNativePresence(target, active, { sessionName, reason });
      return;
    }

    const iid = configStore.resolveInstanceId(target.accountId);
    if (!iid) {
      if (sessionName) {
        await this.emitPresenceDiagnostic(sessionName, {
          active,
          status: "skipped",
          reason: `${reason}:missing-instance`,
          target,
        });
      }
      return;
    }
    try {
      await this.omniSender.sendTyping(iid, normalizeOutboundJid(target.chatId), active);
      if (sessionName) {
        await this.emitPresenceDiagnostic(sessionName, {
          active,
          status: active ? "active" : "inactive",
          reason,
          target: { ...target, instanceId: target.instanceId ?? iid },
        });
      }
    } catch (error) {
      if (sessionName) {
        await this.emitPresenceDiagnostic(sessionName, {
          active,
          status: "failed",
          reason,
          target: { ...target, instanceId: target.instanceId ?? iid },
          error: error instanceof Error ? error.message : String(error),
        });
      }
      throw error;
    }
  }

  private nativeStatusKey(target: PresenceTarget): string {
    const anchor = target.threadId ?? target.statusAnchorMessageId ?? target.sourceMessageId ?? "";
    return `${this.presenceSurfaceKey(target) ?? target.chatId}|${anchor}`;
  }

  /**
   * True when runtime activity would set the same native status again with nothing in between: same
   * anchor, set within the refresh window, and no post by the app since.
   */
  private nativeStatusStillShown(sessionName: string, target: PresenceTarget): boolean {
    if (!this.shouldUseNativePresence(target)) return false;
    const last = this.nativeStatusSetAt.get(sessionName);
    if (!last || last.key !== this.nativeStatusKey(target)) return false;
    if ((this.conversationPostedAt.get(sessionName) ?? 0) >= last.at) return false;
    return Date.now() - last.at < this.nativeStatusRefreshMs;
  }

  private async sendNativePresence(
    target: PresenceTarget,
    active: boolean,
    metadata: { sessionName?: string; reason: string },
  ): Promise<void> {
    if (metadata.sessionName) {
      if (active)
        this.nativeStatusSetAt.set(metadata.sessionName, { key: this.nativeStatusKey(target), at: Date.now() });
      else this.nativeStatusSetAt.delete(metadata.sessionName);
    }
    const sessionName = metadata.sessionName;
    const payload = {
      channelId: target.channel,
      sessionName: sessionName ?? "unknown",
      target,
      active,
      reason: metadata.reason,
      timestamp: Date.now(),
    };

    try {
      await this.emitEvent(subjectForChannelPresence(target.channel), payload);
      if (sessionName) {
        this.logPresenceTransition(sessionName, active, metadata.reason);
        this.rememberNativePresenceTarget(sessionName, target, active);
        await this.emitPresenceDiagnostic(sessionName, {
          active,
          status: active ? "active" : "inactive",
          reason: `native:${metadata.reason}`,
          target,
        });
      }
    } catch (error) {
      if (sessionName) {
        await this.emitPresenceDiagnostic(sessionName, {
          active,
          status: "failed",
          reason: `native:${metadata.reason}`,
          target,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      throw error;
    }
  }

  /**
   * One line per indicator transition (cleared, or set again after a clear, with the gap between them), not per
   * renewal: it measures how long the person saw no indicator without flooding the log.
   */
  private logPresenceTransition(sessionName: string, active: boolean, reason: string): void {
    const now = Date.now();
    const previous = this.presenceTransitions.get(sessionName);
    if (!active && previous?.active !== false) {
      log.info("Presence indicator cleared", { sessionName, reason });
    } else if (active && previous?.active === false) {
      log.info("Presence indicator set after a clear", { sessionName, reason, gapMs: now - previous.at });
    }
    if (active !== previous?.active) this.presenceTransitions.set(sessionName, { active, at: now });
  }

  private async emitPresenceDiagnostic(
    sessionName: string,
    input: {
      active: boolean;
      status: "active" | "inactive" | "skipped" | "failed";
      reason: string;
      target: PresenceTarget;
      error?: string;
    },
  ): Promise<void> {
    const payload = {
      sessionName,
      active: input.active,
      status: input.status,
      reason: input.reason,
      source: "gateway.presence",
      target: input.target,
      timestamp: Date.now(),
      ...(input.error ? { error: input.error } : {}),
    };

    try {
      recordPresenceTrace({
        sessionName,
        status: input.status,
        reason: input.reason,
        target: input.target,
        error: input.error,
        payloadJson: payload,
      });
    } catch (error) {
      this.workDrain.recordFailure("presence-trace");
      log.debug("Failed to record gateway presence trace", { sessionName, error });
    }

    await this.emitEvent("ravi.presence.typing", payload).catch((error) => {
      this.workDrain.recordFailure("presence-event");
      log.debug("Failed to emit gateway presence event", { sessionName, error });
    });
  }

  private async prepareOutboundMentionMessage(input: {
    accountId: string;
    instanceId: string;
    chatId: string;
    channel: string;
    text: string;
    mentions?: readonly OmniUserMention[];
  }): Promise<{ text: string; mentions?: OmniUserMention[] }> {
    if (!input.text.includes("@") || !isWhatsAppGroupJid(input.chatId)) {
      return { text: input.text, mentions: mergeMentions(input.mentions) };
    }

    const connection = resolveOmniConnection();
    if (!connection) {
      return { text: input.text, mentions: mergeMentions(input.mentions) };
    }

    const metadata = await resolveOmniGroupMetadata({
      omniApiUrl: connection.apiUrl,
      omniApiKey: connection.apiKey,
      accountId: input.accountId,
      instanceId: input.instanceId,
      chatId: input.chatId,
      channel: input.channel,
    });

    const prepared = prepareOmniMentionMessage({
      text: input.text,
      participants: metadata?.participants,
      autoResolvePhoneNumbers: true,
      placeholderMode: "native",
    });

    return {
      text: prepared.text,
      mentions: mergeMentions(input.mentions, prepared.mentions),
    };
  }

  private resolvePresenceInstanceId(target: PresenceTarget): string | undefined {
    if (target.instanceId) return target.instanceId;
    if (!target.accountId) return undefined;

    const config = configStore.getConfig();
    if (UUID_RE.test(target.accountId)) return target.accountId;

    for (const [instanceId, accountName] of Object.entries(config.instanceToAccount)) {
      if (accountName === target.accountId) return instanceId;
    }
    return undefined;
  }

  private normalizePresenceChannel(channel: string): string {
    return channel === "whatsapp-baileys" ? "whatsapp" : channel;
  }

  private presenceTargetKey(target: PresenceTarget | undefined): string | undefined {
    if (!target) return undefined;
    const instanceId = this.resolvePresenceInstanceId(target);
    const channel = this.normalizePresenceChannel(target.channel);
    const accountKey = instanceId ? `instance:${instanceId}` : `account:${target.accountId}`;
    return [
      channel,
      accountKey,
      normalizeOutboundJid(target.chatId),
      target.threadId ?? "",
      target.statusAnchorMessageId ?? "",
    ].join(":");
  }

  private presenceSurfaceKey(target: PresenceTarget | undefined): string | undefined {
    if (!target) return undefined;
    const instanceId = this.resolvePresenceInstanceId(target);
    const channel = this.normalizePresenceChannel(target.channel);
    const accountKey = instanceId ? `instance:${instanceId}` : `account:${target.accountId}`;
    return [channel, accountKey, normalizeOutboundJid(target.chatId), target.threadId ?? ""].join(":");
  }

  private targetsMatch(left: PresenceTarget | undefined, right: PresenceTarget | undefined): boolean {
    const leftKey = this.presenceTargetKey(left);
    const rightKey = this.presenceTargetKey(right);
    return !!leftKey && leftKey === rightKey;
  }

  private presenceSurfacesMatch(left: PresenceTarget | undefined, right: PresenceTarget | undefined): boolean {
    const leftKey = this.presenceSurfaceKey(left);
    const rightKey = this.presenceSurfaceKey(right);
    return !!leftKey && leftKey === rightKey;
  }

  private recordSeenPrompt(sessionName: string, type: string | undefined, source: PresenceTarget | undefined): void {
    const id = source?.sourceMessageId;
    if (!id || (type !== "prompt.received" && type !== "turn.started")) return;
    const seen = this.seenPromptMessages.get(sessionName) ?? new Set<string>();
    seen.add(id);
    this.seenPromptMessages.set(sessionName, seen);
  }

  private clearRunningTurnSilenceStop(sessionName: string): void {
    const timer = this.runningTurnSilenceStops.get(sessionName);
    if (timer) clearTimeout(timer);
    this.runningTurnSilenceStops.delete(sessionName);
  }

  /**
   * After an earlier turn's end left the running turn's indicator on, stop it if the running turn goes
   * silent for `runningTurnSilenceMs` (its own end never arrived). Any runtime activity pushes it back.
   */
  private armRunningTurnSilenceStop(sessionName: string, source: PresenceTarget | undefined): void {
    this.clearRunningTurnSilenceStop(sessionName);
    const check = () => {
      this.runningTurnSilenceStops.delete(sessionName);
      if (!this.running || this.terminalRuntimeSessions.has(sessionName)) return;
      const idleFor = Date.now() - (this.lastRuntimeActivityAt.get(sessionName) ?? 0);
      if (idleFor < this.runningTurnSilenceMs) {
        const timer = setTimeout(check, this.runningTurnSilenceMs - idleFor);
        timer.unref?.();
        this.runningTurnSilenceStops.set(sessionName, timer);
        return;
      }
      if (this.noticeKeptSilenceStop.delete(sessionName) && this.queuedPromptMessages.get(sessionName)?.size) {
        // The silent turn kept after a notice ended is given up, but a person's message queued behind it still
        // waits: its indicator stays, bounded by the queue deadline, as when a turn ends with a queue.
        log.debug("Silent kept turn given up; presence stays for the queued prompt", { sessionName });
        this.runningPromptTurns.delete(sessionName);
        this.scheduleQueuedPromptStop(sessionName, source);
        return;
      }
      this.workDrain
        .runContinuation("presence-running-turn-silence-stop", () => this.stopPresenceForSession(sessionName, source))
        .catch((error) => {
          this.workDrain.recordFailure("presence-running-turn-silence-stop");
          log.debug("Running turn silence presence stop failed", { sessionName, error });
        });
    };
    const timer = setTimeout(check, this.runningTurnSilenceMs);
    timer.unref?.();
    this.runningTurnSilenceStops.set(sessionName, timer);
  }

  private markRuntimeActivity(sessionName: string): void {
    this.lastRuntimeActivityAt.set(sessionName, Date.now());
    this.runtimeActivitySequences.set(sessionName, (this.runtimeActivitySequences.get(sessionName) ?? 0) + 1);
  }

  private rememberNativePresenceTarget(sessionName: string, target: PresenceTarget, active: boolean): void {
    if (active) {
      this.nativePresenceTargets.set(sessionName, target);
      this.activateNativePresenceTurnTarget(sessionName, target);
      this.rememberNativeStatusAnchor(sessionName, target);
      return;
    }

    const currentTarget = this.nativePresenceTargets.get(sessionName);
    if (!currentTarget || this.presenceSurfacesMatch(currentTarget, target)) {
      this.nativePresenceTargets.delete(sessionName);
    }
    const state = this.nativePresenceTurns.get(sessionName);
    if (state?.activeTarget && this.presenceSurfacesMatch(state.activeTarget, target)) {
      state.activeTarget = undefined;
    }
  }

  private rememberNativeStatusAnchor(sessionName: string, target: PresenceTarget): void {
    if (target.statusAnchorKind !== "last_outbound_message" || !target.statusAnchorMessageId) return;
    this.nativeStatusAnchors.set(sessionName, target);
  }

  private nativePresenceTurn(sessionName: string): NativePresenceTurnState {
    let state = this.nativePresenceTurns.get(sessionName);
    if (!state) {
      state = { terminal: false };
      this.nativePresenceTurns.set(sessionName, state);
    }
    return state;
  }

  private beginNativePresenceTurn(sessionName: string, target: PresenceTarget): void {
    if (!this.shouldUseNativePresence(target)) return;
    const state = this.nativePresenceTurn(sessionName);
    state.inboundTarget = target;
    state.outboundTarget = undefined;
    state.activeTarget = target;
    state.terminal = false;
    this.nativePresenceTargets.set(sessionName, target);
  }

  /**
   * `prompt.published` means the message is queued; `prompt.received` or `turn.started` means the
   * runtime picked a message up. Queued message ids are remembered until each is picked up.
   */
  private trackQueuedPrompt(sessionName: string, type: string | undefined, source: PresenceTarget | undefined): void {
    const sourceMessageId = source?.sourceMessageId;
    if (type === "prompt.published") {
      // The publish event is fire-and-forget: on an idle session it can arrive after the runtime
      // already received the same message. That message is running, not queued.
      if (!sourceMessageId || this.receivedPromptMessages.get(sessionName) === sourceMessageId) return;
      const queued = this.queuedPromptMessages.get(sessionName) ?? new Set<string>();
      queued.add(sourceMessageId);
      this.queuedPromptMessages.set(sessionName, queued);
      return;
    }
    if (type === "prompt.received" || type === "turn.started") {
      if (type === "prompt.received") this.noticeBehindPersonTurn.delete(sessionName);
      this.runningPromptTurns.set(sessionName, sourceMessageId ?? null);
      if (sourceMessageId) this.receivedPromptMessages.set(sessionName, sourceMessageId);
      // The runtime picked a turn up: it is running, so the queue deadline no longer applies. Any
      // message still queued behind it is decided by this turn's own end.
      this.cancelQueuedPromptStop(sessionName);
      const queued = this.queuedPromptMessages.get(sessionName);
      if (sourceMessageId && queued?.delete(sourceMessageId) && queued.size === 0) {
        this.queuedPromptMessages.delete(sessionName);
      }
    }
  }

  private cancelQueuedPromptStop(sessionName: string): void {
    const timer = this.queuedPromptStops.get(sessionName);
    if (timer) clearTimeout(timer);
    this.queuedPromptStops.delete(sessionName);
  }

  private clearQueuedPrompt(sessionName: string): void {
    this.queuedPromptMessages.delete(sessionName);
    this.cancelQueuedPromptStop(sessionName);
  }

  /**
   * The earlier turn ended while prompts wait in the queue and no turn is running. Keep the
   * indicator, but only for QUEUED_PROMPT_GRACE_MS: if the runtime picks nothing up by then (prompts
   * dropped by a reset, an abort or a timeout), stop it. Any pickup cancels this deadline, so it never
   * stops the indicator of a running turn. The grace is a floor on waiting, not a guarantee: a cold
   * runtime start slower than it shows a short off/on.
   */
  private scheduleQueuedPromptStop(sessionName: string, source: PresenceTarget | undefined): void {
    if (!this.queuedPromptMessages.get(sessionName)?.size || this.queuedPromptStops.has(sessionName)) return;
    // The deadline is only for "nothing is running": a running turn keeps the indicator.
    if (this.runningPromptTurns.has(sessionName)) return;
    const timer = setTimeout(() => {
      this.queuedPromptStops.delete(sessionName);
      if (!this.queuedPromptMessages.get(sessionName)?.size) return;
      if (this.runningPromptTurns.has(sessionName)) return;
      this.queuedPromptMessages.delete(sessionName);
      this.workDrain
        .runContinuation("presence-queued-prompt-stop", () => this.stopPresenceForSession(sessionName, source))
        .catch((error) => {
          this.workDrain.recordFailure("presence-queued-prompt-stop");
          log.debug("Queued prompt presence stop failed", { sessionName, error });
        });
    }, this.queuedPromptGraceMs);
    timer.unref?.();
    this.queuedPromptStops.set(sessionName, timer);
  }

  /**
   * A terminal event ends the running turn only when it is that turn's: same message, or the running
   * turn had no message. A duplicate or late terminal of an earlier turn (another message, or none
   * while a turn with a message runs) leaves the running turn marked.
   */
  private endRunningPromptTurn(sessionName: string, source: PresenceTarget | undefined): void {
    if (!this.runningPromptTurns.has(sessionName)) return;
    const runningId = this.runningPromptTurns.get(sessionName);
    if (runningId === null || runningId === source?.sourceMessageId) {
      this.runningPromptTurns.delete(sessionName);
      // A deadline armed for this turn by a kept notice end must not outlive it and stop the next turn.
      if (this.noticeKeptSilenceStop.delete(sessionName)) this.clearRunningTurnSilenceStop(sessionName);
    }
  }

  /**
   * True when a terminal event names a message other than the running one. `prompt.received` is
   * emitted when the runtime takes a message, including when it is pushed into a live session behind
   * a turn still running; that earlier turn's own end then names its own message. A terminal event
   * with no message keeps the old rule (it stops), so a turn whose end carries no source cannot leave
   * the indicator on.
   */
  private terminalNamesEarlierTurn(sessionName: string, source: PresenceTarget | undefined): boolean {
    const endedId = source?.sourceMessageId;
    if (!endedId || !this.runningPromptTurns.has(sessionName)) return false;
    // Only a message the runtime is known to have taken counts as an earlier turn. A terminal event that
    // names a message never seen here (a merged batch ending under another id) is the running turn's.
    if (!this.seenPromptMessages.get(sessionName)?.has(endedId)) return false;
    const runningId = this.runningPromptTurns.get(sessionName);
    return typeof runningId === "string" && runningId !== endedId;
  }

  /**
   * A background notice (presence suppressed) ended, was interrupted or answered silently while a person's
   * turn is running or queued, and the notice was taken in before the person's message. Its end is not the
   * person's: keep the person's indicator on, bounded by the running turn's silence deadline (armed once,
   * never pushed back by a later notice end) or by the queue deadline. Returns true when kept.
   *
   * Seen on 2026-12-05 11:30:17Z in session main: a thread notice (no message id, presence suppressed)
   * was running, Luís's message reached the live runtime (indicator set), the runtime interrupted the
   * notice to take it, and the notice's `turn.interrupted` stopped the indicator 28 ms after it was set;
   * the runtime then answered him for 30 s with no indicator.
   */
  private keepPersonTurnAfterNoticeEnd(sessionName: string, source: PresenceTarget | undefined): boolean {
    if (this.runningPromptTurns.has(sessionName)) {
      // A notice taken in after the person's message may have run in the same batch, whose end carries the
      // last message's source. A notice's end names no turn, so once any notice sits behind the person every
      // notice end is treated as the person's, as before (even one from a notice taken in earlier).
      if (this.noticeBehindPersonTurn.has(sessionName)) return false;
      log.debug("Keeping presence for the person's turn after a background notice ended", { sessionName });
      if (!this.runningTurnSilenceStops.has(sessionName)) {
        this.armRunningTurnSilenceStop(sessionName, source);
        this.noticeKeptSilenceStop.add(sessionName);
      }
      return true;
    }
    if (this.queuedPromptMessages.get(sessionName)?.size) {
      log.debug("Keeping presence for the queued prompt after a background notice ended", { sessionName });
      this.scheduleQueuedPromptStop(sessionName, source);
      return true;
    }
    return false;
  }

  private noticeNamesQueuedPrompt(sessionName: string, source: PresenceTarget | undefined): boolean {
    const id = source?.sourceMessageId;
    return !!id && this.queuedPromptMessages.get(sessionName)?.has(id) === true;
  }

  /**
   * A terminal event that names a queued prompt (it failed before the runtime picked it up) removes
   * only that prompt. Returns true when it did.
   */
  private removeFailedQueuedPrompt(sessionName: string, source: PresenceTarget | undefined): boolean {
    const id = source?.sourceMessageId;
    const queued = this.queuedPromptMessages.get(sessionName);
    if (!id || !queued?.delete(id)) return false;
    if (queued.size === 0) this.queuedPromptMessages.delete(sessionName);
    return true;
  }

  /**
   * True when a terminal event ends a turn that started before the queued message: the queued
   * message is waiting for the runtime and the terminal event does not name it.
   */
  private terminalBelongsToEarlierTurn(sessionName: string, source: PresenceTarget | undefined): boolean {
    const queued = this.queuedPromptMessages.get(sessionName);
    if (!queued?.size) return false;
    return !source?.sourceMessageId || !queued.has(source.sourceMessageId);
  }

  private activateNativePresenceTurnTarget(sessionName: string, target: PresenceTarget): void {
    if (!this.shouldUseNativePresence(target)) return;
    const state = this.nativePresenceTurn(sessionName);
    if (!state.inboundTarget || this.presenceSurfacesMatch(state.inboundTarget, target)) {
      state.activeTarget = target;
    }
  }

  private rememberNativeOutboundTurnAnchor(sessionName: string, target: PresenceTarget): void {
    if (!this.shouldUseNativePresence(target)) return;
    this.rememberNativeStatusAnchor(sessionName, target);
    const state = this.nativePresenceTurn(sessionName);
    state.outboundTarget = target;
    if (!state.terminal && this.activeRuntimeSessions.has(sessionName)) {
      state.activeTarget = target;
      this.nativePresenceTargets.set(sessionName, target);
    }
  }

  private nativeStatusAnchorTarget(sessionName: string, sourceTarget: PresenceTarget): PresenceTarget | undefined {
    const anchorTarget = this.nativeStatusAnchors.get(sessionName);
    if (!anchorTarget || !this.presenceSurfacesMatch(anchorTarget, sourceTarget)) return undefined;
    return {
      ...sourceTarget,
      statusAnchorKind: anchorTarget.statusAnchorKind,
      statusAnchorMessageId: anchorTarget.statusAnchorMessageId,
    };
  }

  private restoreNativeOutboundAnchorFromTrace(
    sessionName: string,
    sourceTarget: PresenceTarget,
  ): PresenceTarget | undefined {
    if (this.normalizePresenceChannel(sourceTarget.channel) !== "slack") return undefined;
    const inboundTs = slackMessageTs(sourceTarget.sourceMessageId);
    if (inboundTs === undefined) return undefined;

    const session = getSessionByName(sessionName);
    if (!session) return undefined;

    for (const event of listRecentSessionEventsByType(session.sessionKey, "delivery.delivered")) {
      const payload = event.payloadJson;
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) continue;

      const payloadRecord = payload as Record<string, unknown>;
      if (deliveryResponsePhase(payloadRecord) === "chat_action") continue;
      const anchorMessageId = deliveryAnchorMessageId(payloadRecord);
      const deliveryTs = slackMessageTs(anchorMessageId);
      if (deliveryTs === undefined || deliveryTs <= inboundTs) continue;

      const target = parsePresenceTarget(payloadRecord.target);
      const candidate = target ? withOutboundStatusAnchor(target, payloadRecord) : undefined;
      if (candidate && !this.presenceSurfacesMatch(candidate, sourceTarget)) continue;

      const restoredTarget: PresenceTarget = {
        ...sourceTarget,
        statusAnchorKind: "last_outbound_message",
        statusAnchorMessageId: anchorMessageId,
      };
      this.rememberNativeOutboundTurnAnchor(sessionName, restoredTarget);
      return restoredTarget;
    }

    return undefined;
  }

  private runtimePresenceTarget(
    sessionName: string,
    sourceTarget: PresenceTarget | undefined,
  ): PresenceTarget | undefined {
    if (!sourceTarget || !this.shouldUseNativePresence(sourceTarget)) return sourceTarget;
    const turnState = this.nativePresenceTurns.get(sessionName);
    if (turnState?.activeTarget && this.presenceSurfacesMatch(turnState.activeTarget, sourceTarget)) {
      return turnState.activeTarget;
    }
    const activeTarget = this.nativePresenceTargets.get(sessionName);
    if (activeTarget && this.presenceSurfacesMatch(activeTarget, sourceTarget)) return activeTarget;
    if (sourceTarget.statusAnchorKind === "last_outbound_message" && sourceTarget.statusAnchorMessageId) {
      return sourceTarget;
    }
    if (sourceTarget.sourceMessageId) {
      const restoredTarget = this.restoreNativeOutboundAnchorFromTrace(sessionName, sourceTarget);
      return restoredTarget ?? sourceTarget;
    }
    const anchorTarget = this.nativeStatusAnchorTarget(sessionName, sourceTarget);
    if (anchorTarget) return anchorTarget;
    return sourceTarget;
  }

  private getOmniActiveTarget(sessionName: string): PresenceTarget | undefined {
    const getter = this.omniConsumer?.getActiveTarget;
    if (typeof getter !== "function") {
      log.warn("Omni consumer missing getActiveTarget; treating as no active target", { sessionName });
      return undefined;
    }
    try {
      return getter.call(this.omniConsumer, sessionName) as PresenceTarget | undefined;
    } catch (error) {
      this.workDrain.recordFailure("presence-active-target-read");
      log.warn("Omni consumer getActiveTarget failed", { sessionName, error });
      return undefined;
    }
  }

  private async renewOmniActiveTarget(sessionName: string): Promise<boolean> {
    const renew = this.omniConsumer?.renewActiveTarget;
    if (typeof renew !== "function") {
      log.warn("Omni consumer missing renewActiveTarget; skipping presence renew", { sessionName });
      return false;
    }
    try {
      return await renew.call(this.omniConsumer, sessionName);
    } catch (error) {
      this.workDrain.recordFailure("presence-active-target-renew");
      log.warn("Omni consumer renewActiveTarget failed", { sessionName, error });
      return false;
    }
  }

  private async clearOmniActiveTarget(sessionName: string): Promise<void> {
    const clear = this.omniConsumer?.clearActiveTarget;
    if (typeof clear !== "function") {
      log.warn("Omni consumer missing clearActiveTarget; skipping active target clear", { sessionName });
      return;
    }
    try {
      await clear.call(this.omniConsumer, sessionName);
    } catch (error) {
      this.workDrain.recordFailure("presence-active-target-clear");
      log.warn("Omni consumer clearActiveTarget failed", { sessionName, error });
    }
  }

  private async renewActiveTargetIfCurrent(sessionName: string, expectedTarget: PresenceTarget): Promise<boolean> {
    const activeTarget = this.getOmniActiveTarget(sessionName);
    if (!activeTarget) return false;
    if (!this.targetsMatch(activeTarget, expectedTarget)) {
      if (this.shouldUseNativePresence(expectedTarget) && this.presenceSurfacesMatch(activeTarget, expectedTarget)) {
        return false;
      }
      log.warn("Presence active target mismatch; using event target", {
        sessionName,
        activeTarget: this.presenceTargetKey(activeTarget),
        expectedTarget: this.presenceTargetKey(expectedTarget),
      });
      return false;
    }
    return this.renewOmniActiveTarget(sessionName);
  }

  private async forceRenewTyping(sessionName: string, target: PresenceTarget, reason = "fallback-renew") {
    if (this.terminalRuntimeSessions.has(sessionName)) return;
    const renewed = await this.renewActiveTargetIfCurrent(sessionName, target);
    if (!renewed) {
      await this.sendTyping(target, true, { sessionName, reason });
    }
    this.presenceRenewedAt.set(sessionName, Date.now());
  }

  private clearPostDeliveryRenewals(): void {
    for (const timer of this.postDeliveryRenewals.values()) {
      clearTimeout(timer);
    }
    this.postDeliveryRenewals.clear();
  }

  private clearPostDeliveryRenewal(sessionName: string): void {
    const timer = this.postDeliveryRenewals.get(sessionName);
    if (!timer) return;
    clearTimeout(timer);
    this.postDeliveryRenewals.delete(sessionName);
  }

  private clearInterruptedPresenceStops(): void {
    for (const timer of this.interruptedPresenceStops.values()) {
      clearTimeout(timer);
    }
    this.interruptedPresenceStops.clear();
  }

  private clearInterruptedPresenceStop(sessionName: string): void {
    const timer = this.interruptedPresenceStops.get(sessionName);
    if (!timer) return;
    clearTimeout(timer);
    this.interruptedPresenceStops.delete(sessionName);
  }

  private scheduleInterruptedPresenceStop(sessionName: string, target: PresenceTarget | undefined): void {
    this.clearInterruptedPresenceStop(sessionName);
    const timer = setTimeout(() => {
      this.interruptedPresenceStops.delete(sessionName);
      if (!this.running) return;
      this.workDrain
        .runContinuation("presence-interrupted-cleanup", () => this.stopPresenceForSession(sessionName, target))
        .catch((error) => {
          this.workDrain.recordFailure("presence-interrupted-cleanup");
          log.debug("Interrupted presence cleanup failed", { sessionName, error });
        });
    }, INTERRUPTED_PRESENCE_GRACE_MS);
    timer.unref?.();
    this.interruptedPresenceStops.set(sessionName, timer);
  }

  private async stopPresenceForSession(sessionName: string, target?: PresenceTarget): Promise<void> {
    const alreadyStopped = this.terminalPresenceStopped.has(sessionName);
    this.activeRuntimeSessions.delete(sessionName);
    this.terminalRuntimeSessions.add(sessionName);
    this.presenceRenewedAt.delete(sessionName);
    this.noticeBehindPersonTurn.delete(sessionName);
    this.noticeKeptSilenceStop.delete(sessionName);
    this.runtimeActivitySequences.delete(sessionName);
    this.clearPostDeliveryRenewal(sessionName);
    this.clearInterruptedPresenceStop(sessionName);
    this.clearRunningTurnSilenceStop(sessionName);
    this.seenPromptMessages.delete(sessionName);
    this.lastRuntimeActivityAt.delete(sessionName);
    this.nativeStatusSetAt.delete(sessionName);

    const turnState = this.nativePresenceTurns.get(sessionName);
    const preferredTarget =
      turnState?.activeTarget ?? (target ? (this.runtimePresenceTarget(sessionName, target) ?? target) : undefined);
    if (turnState) {
      turnState.activeTarget = undefined;
      turnState.terminal = true;
    }
    this.clearQueuedPrompt(sessionName);
    this.runningPromptTurns.delete(sessionName);
    const localTarget = this.getOmniActiveTarget(sessionName);
    if (alreadyStopped && !localTarget) return;

    if (localTarget) {
      const localStopTarget = this.shouldUseNativePresence(localTarget)
        ? (this.runtimePresenceTarget(sessionName, localTarget) ?? localTarget)
        : localTarget;
      if (this.shouldUseNativePresence(localStopTarget)) {
        await this.sendTyping(localStopTarget, false, { sessionName, reason: "terminal-clear-active-target" });
      } else {
        await this.sendTyping(localStopTarget, false, { sessionName, reason: "terminal-clear-active-target" });
      }
      await this.clearOmniActiveTarget(sessionName);
      this.terminalPresenceStopped.add(sessionName);
      if (preferredTarget && !this.targetsMatch(localStopTarget, preferredTarget)) {
        await this.sendTyping(preferredTarget, false, { sessionName, reason: "terminal-fallback-stop" });
      }
      return;
    }

    if (alreadyStopped) return;

    if (preferredTarget) {
      if (this.shouldUseNativePresence(preferredTarget)) {
        await this.sendTyping(preferredTarget, false, { sessionName, reason: "terminal-stop" });
      } else {
        await this.sendTyping(preferredTarget, false, { sessionName, reason: "terminal-stop" });
      }
      this.terminalPresenceStopped.add(sessionName);
    }
  }

  private schedulePostDeliveryPresenceRenewal(
    sessionName: string,
    target: PresenceTarget,
    reason = "post-delivery-renew",
    resolveTargetAtFire?: () => PresenceTarget | undefined,
  ): void {
    if (this.isPresenceSuppressed(target)) return;
    if (!this.activeRuntimeSessions.has(sessionName)) return;
    if (this.terminalRuntimeSessions.has(sessionName)) return;
    this.clearPostDeliveryRenewal(sessionName);
    this.armPostDeliveryPresenceRenewal(sessionName, target, reason, resolveTargetAtFire, 0);
  }

  private armPostDeliveryPresenceRenewal(
    sessionName: string,
    target: PresenceTarget,
    reason: string,
    resolveTargetAtFire: (() => PresenceTarget | undefined) | undefined,
    attempt: number,
  ): void {
    const delay = POST_DELIVERY_RENEW_DELAYS_MS[attempt];
    if (delay === undefined) return;
    const timer = setTimeout(() => {
      this.postDeliveryRenewals.delete(sessionName);
      if (!this.running || !this.activeRuntimeSessions.has(sessionName)) return;
      if (this.terminalRuntimeSessions.has(sessionName)) return;
      // No runtime event is needed to renew: the platform clears the indicator when the message is posted, and a
      // quiet stretch of work (a long tool, the model thinking) sends no event for seconds (2026-12-01: ~6 s gap
      // on the main session). The checks above and the terminal check keep a finished turn from lighting it again.
      const renewTarget = resolveTargetAtFire ? resolveTargetAtFire() : target;
      if (!renewTarget) return;
      this.armPostDeliveryPresenceRenewal(sessionName, target, reason, resolveTargetAtFire, attempt + 1);
      this.workDrain
        .runContinuation("presence-post-delivery-renew", () => this.forceRenewTyping(sessionName, renewTarget, reason))
        .catch((error) => {
          this.workDrain.recordFailure("presence-post-delivery-renew");
          log.debug("Post-delivery presence renewal failed", { sessionName, error });
        });
    }, delay);
    timer.unref?.();
    this.postDeliveryRenewals.set(sessionName, timer);
  }

  private async renewTypingForRuntimeActivity(
    sessionName: string,
    data: { type?: string; _source?: PresenceTarget },
  ): Promise<void> {
    if (this.isPresenceSuppressed(data._source)) return;
    if (this.terminalRuntimeSessions.has(sessionName)) return;
    const now = Date.now();
    const lastRenewedAt = this.presenceRenewedAt.get(sessionName) ?? 0;
    if (now - lastRenewedAt < PRESENCE_RENEW_THROTTLE_MS) return;

    const target = this.runtimePresenceTarget(sessionName, data._source);
    if (target && this.nativeStatusStillShown(sessionName, target)) {
      this.presenceRenewedAt.set(sessionName, now);
      return;
    }
    const renewed = target
      ? await this.renewActiveTargetIfCurrent(sessionName, target)
      : await this.renewOmniActiveTarget(sessionName);
    if (!renewed && target) {
      await this.sendTyping(target, true, { sessionName, reason: `runtime-${data.type ?? "activity"}` });
    }

    if (renewed || target) {
      this.presenceRenewedAt.set(sessionName, now);
    }
  }

  private async handleDeliveryObservationEvent(sessionName: string, data: Record<string, unknown>): Promise<void> {
    if (data.status !== "delivered") return;
    // Any post or edit by the app may have cleared the native status: the next renewal is never skipped.
    this.conversationPostedAt.set(sessionName, Date.now());

    if (data.actionId === "thread.create") {
      const opened = await handleSlackThreadCreationDelivery(data, this.slackThreads.dependencies).catch((error) => {
        this.workDrain.recordFailure("thread-create-delivery-callback");
        log.warn("Failed to finalize Slack thread create delivery", {
          sessionName,
          requestId: data.requestId ?? data.jobId,
          error,
        });
      });
      if (opened?.childSessionName) this.scheduleCardRefresh(opened.childSessionName);
    }

    const target = parsePresenceTarget(data.target);
    if (!target) return;
    if (!this.shouldUseNativePresence(target)) return;
    if (this.isPresenceSuppressed(target)) return;
    // A chat action (thread card created or updated, card edit) is not this turn's reply: the
    // indicator stays where the person is waiting instead of jumping onto the card.
    if (deliveryResponsePhase(data) === "chat_action") {
      // Still renew on the person's message after the card is posted, as any delivery did.
      const turnTarget = this.nativePresenceTurns.get(sessionName)?.activeTarget;
      if (turnTarget) {
        // Resolve the turn's target again when the renewal fires: if a newer message took over the
        // indicator meanwhile, renewing the captured one would turn the old anchor back on.
        this.schedulePostDeliveryPresenceRenewal(sessionName, turnTarget, "native-chat-action-renew", () => {
          const current = this.nativePresenceTurns.get(sessionName)?.activeTarget;
          return current && this.targetsMatch(current, turnTarget) ? current : undefined;
        });
      }
      return;
    }
    const outboundTarget = withOutboundStatusAnchor(target, data);
    this.rememberNativeOutboundTurnAnchor(sessionName, outboundTarget);

    const responsePhase = deliveryResponsePhase(data);
    if (responsePhase === "commentary") {
      if (!this.activeRuntimeSessions.has(sessionName)) return;
      if (this.terminalRuntimeSessions.has(sessionName)) return;
      this.clearPostDeliveryRenewal(sessionName);
      await this.forceRenewTyping(sessionName, outboundTarget, "native-delivery-commentary");
      return;
    }
    if (responsePhase === "final_answer") {
      this.clearPostDeliveryRenewal(sessionName);
      return;
    }

    this.schedulePostDeliveryPresenceRenewal(sessionName, outboundTarget, "native-delivery-renew");
  }

  /**
   * One reconciliation at a time. `setInterval` fires every 30 s whether or not the last run ended, so
   * under load runs piled up and overlapped (two completions 7 s apart on 2026-12-01), each re-reading
   * the same threads. A tick that finds a run in flight joins it; a run that outlasts the interval is
   * logged with its duration and how many ticks it absorbed.
   */
  private reconcileSlackThreads(): Promise<void> {
    if (this.slackThreadReconciliationInFlight) {
      this.slackThreadReconciliationJoinedTicks += 1;
      return this.slackThreadReconciliationInFlight;
    }
    const startedAt = Date.now();
    const run = this.runSlackThreadReconciliation().finally(() => {
      const durationMs = Date.now() - startedAt;
      const joinedTicks = this.slackThreadReconciliationJoinedTicks;
      this.slackThreadReconciliationInFlight = null;
      this.slackThreadReconciliationJoinedTicks = 0;
      if (durationMs > SLACK_THREAD_RECONCILIATION_INTERVAL_MS) {
        log.warn("Slack thread reconciliation outlasted its interval", {
          durationMs,
          intervalMs: SLACK_THREAD_RECONCILIATION_INTERVAL_MS,
          joinedTicks,
        });
      }
    });
    this.slackThreadReconciliationInFlight = run;
    return run;
  }

  private runSlackThreadReconciliation(): Promise<void> {
    return this.workDrain.run("slack-thread-reconciliation", async () => {
      // The channel-free handoff reconciler runs even when the Slack one throws, and its failure never
      // hides the Slack result: each is caught on its own.
      let slackError: unknown;
      try {
        this.scheduleCardRefresh();
        const result = await reconcileSlackThreadLifecycle();
        if (result.failures > 0) this.workDrain.recordFailure("slack-thread-reconciliation-record");
        if (result.creations > 0 || result.parentReturns > 0 || result.failures > 0) {
          log.info("Reconciled Slack thread lifecycle", result);
        }
      } catch (error) {
        slackError = error;
      }
      try {
        const handoffs = await reconcileHandoffs();
        if (handoffs.failures > 0) this.workDrain.recordFailure("handoff-reconciliation-record");
        if (handoffs.nudged > 0 || handoffs.escalated > 0 || handoffs.expired > 0 || handoffs.prClosed) {
          log.info("Reconciled handoffs", handoffs);
        }
      } catch (error) {
        this.workDrain.recordFailure("handoff-reconciliation-record");
        log.warn("Handoff reconciliation failed", { error: error instanceof Error ? error.message : String(error) });
      }
      if (slackError !== undefined) throw slackError;
    });
  }

  private isTerminalRuntimeEvent(type: string | undefined, _status?: string, nativeEvent?: string): boolean {
    if (type === "provider.raw" || type === "status") return false;
    return (
      type === "result" ||
      type === "silent" ||
      type === "turn.complete" ||
      type === "turn.completed" ||
      type === "turn.failed" ||
      type === "session.timeout" ||
      // The dispatcher gave up on this turn (recovery exhausted or start
      // dropped); no further runtime event will arrive to end it.
      type === "dispatch.restart_suppressed" ||
      type === "dispatch.dropped" ||
      type === "dispatch.start_rejected" ||
      (!type &&
        (nativeEvent === "turn.complete" ||
          nativeEvent === "turn.completed" ||
          nativeEvent === "turn.failed" ||
          nativeEvent === "turn/completed" ||
          nativeEvent === "turn/failed"))
    );
  }

  private isPresenceActivityEvent(type: string | undefined, status?: string, nativeEvent?: string): boolean {
    if (!type || this.isTerminalRuntimeEvent(type, status, nativeEvent)) return false;
    if (type === "provider.raw") return false;
    if (type === "status") return status === "queued" || status === "thinking" || status === "compacting";
    return true;
  }

  private isPresenceStartEvent(type: string | undefined, nativeEvent?: string): boolean {
    if (
      type === "prompt.received" ||
      type === "prompt.published" ||
      type === "turn.started" ||
      type === "thread.started"
    )
      return true;
    if (nativeEvent === "turn.started" || nativeEvent === "thread.started") return true;
    return false;
  }

  private isPresenceSuppressed(target: PresenceTarget | undefined): boolean {
    return target?.suppressPresence === true;
  }

  private recordResponseTrace(sessionName: string, response: ResponseMessage): void {
    try {
      recordResponseEmittedTrace({ sessionName, response });
    } catch (error) {
      this.workDrain.recordFailure("response-trace");
      log.warn("Failed to record response emitted trace", { sessionName, error });
    }
  }

  private async emitDeliveryEvent(
    sessionName: string,
    response: ResponseMessage,
    data: Record<string, unknown>,
  ): Promise<void> {
    const delivery = {
      emitId: response._emitId,
      sessionName,
      timestamp: Date.now(),
      ...data,
    };
    logUndeliveredResponse(delivery);

    try {
      recordDeliveryTrace({ sessionName, response, delivery });
    } catch (error) {
      this.workDrain.recordFailure("delivery-trace");
      log.warn("Failed to record delivery trace", { sessionName, status: data.status, error });
    }

    await this.emitEvent(`ravi.session.${sessionName}.delivery`, delivery);
  }

  /** The session's Knowledge guard row (packet conversations only); lookup errors read as unguarded. */
  private knowledgeGuardForSession(sessionName: string): GuardedSession | null {
    try {
      return isGuardedSession(sessionName);
    } catch (error) {
      this.workDrain.recordFailure("response-knowledge-guard");
      log.warn("Knowledge guard lookup failed", { sessionName, error });
      return null;
    }
  }

  /**
   * Traces a response, handles Knowledge markers and attempts its deliverable
   * parts sequentially. Non-chat destinations, missing target/emit identity,
   * silence and empty content produce dropped observations rather than sends.
   * Original media descriptors and media-only ordinals survive normalization
   * for frozen-manifest validation. Automatic generated files are cleaned only
   * when every media part returns a cleanup candidate, preserving shared paths
   * when a member remains pending, unknown or failed. Part delivery is not a
   * transaction: a later failure cannot undo earlier remote output, and this
   * handler supplies no durable publication/replay queue for media.
   */
  private async handleResponseEvent(sessionName: string, response: ResponseMessage): Promise<void> {
    const tracker =
      response._cronDelivery && response._emitId
        ? trackCronDelivery(response._cronDelivery, sessionName, response._emitId)
        : undefined;
    if (!tracker) return this.deliverResponse(sessionName, response);
    try {
      await this.deliverResponse(sessionName, response, tracker.observe);
    } catch (error) {
      tracker.observe({ status: "unknown" });
      throw error;
    } finally {
      try {
        await tracker.finish();
      } catch (error) {
        this.workDrain.recordFailure("cron-delivery");
        log.error("Failed to settle cron delivery", { sessionName, error });
      }
    }
  }

  private async deliverResponse(
    sessionName: string,
    response: ResponseMessage,
    observe?: ObserveDelivery,
  ): Promise<void> {
    this.recordResponseTrace(sessionName, response);

    const target = response.target;
    const emitDelivery = (data: Record<string, unknown>, deliveryResponse: ResponseMessage = response) => {
      observe?.(data);
      return this.emitDeliveryEvent(sessionName, deliveryResponse, data);
    };
    if (!target) {
      await emitDelivery({ status: "dropped", reason: "missing_target" });
      return;
    }
    if (target.channel === LIBRARY_REQUEST_CHANNEL) {
      // The Library request runner reads this reply from the session's events
      // and returns it through the Console; there is no chat to deliver to.
      await emitDelivery({ status: "dropped", reason: "library_request", target });
      return;
    }
    if (target.channel === KNOWLEDGE_CURATOR_CHANNEL) {
      // The curator reads its JSON reply from the session; nothing goes to a chat.
      await emitDelivery({ status: "dropped", reason: "knowledge_curator", target });
      return;
    }

    // Packet conversations (Knowledge contact memory): strip the reply
    // markers and run them, before the reply is split into parts.
    const guarded = this.knowledgeGuardForSession(sessionName);
    if (guarded) {
      const stripped = stripKnowledgeMarkers(response);
      response = stripped.response;
      if (stripped.gap || stripped.forget) {
        await handleKnowledgeMarkers({ sessionName, target, gap: stripped.gap, forget: stripped.forget });
      }
    }

    const fallbackText = response.error ? `Error: ${response.error}` : response.response;
    const parts = normalizeResponseContentParts(response, fallbackText);
    const hasMedia = parts.some((part) => part.type === "media");
    const textLen = parts
      .filter((part): part is Extract<ResponseContentPart, { type: "text" }> => part.type === "text")
      .reduce((total, part) => total + part.text.length, 0);

    const textParts = parts.filter(
      (part): part is Extract<ResponseContentPart, { type: "text" }> => part.type === "text",
    );
    // Silence is a delivery state, not a substring edit: drop the delivery when
    // every text part is the marker/empty, or when the parts joined together
    // form the marker (a marker split across content parts). A sentence that
    // cites the marker stays deliverable.
    const allTextPartsSilent =
      parts.length > 0 &&
      textParts.length === parts.length &&
      textParts.every((part) => isEmptyOrExactSilentText(part.text));
    const joinedPartsSilent = textParts.length > 0 && isSilentTokenText(textParts.map((part) => part.text).join(""));
    if (!hasMedia && (allTextPartsSilent || joinedPartsSilent)) {
      log.debug("Silent response, not sending to channel", { sessionName });
      // A background notice answering silently ends only the notice, never the person's turn.
      if (!(this.isPresenceSuppressed(target) && this.keepPersonTurnAfterNoticeEnd(sessionName, target))) {
        await this.stopPresenceForSession(sessionName, target);
      }
      await emitDelivery({ status: "dropped", reason: "silent", target });
      return;
    }

    const deliverableParts = parts.filter(
      (part) => part.type === "media" || (!joinedPartsSilent && part.text.trim() && !isExactSilentTokenText(part.text)),
    );
    if (deliverableParts.length === 0) {
      await emitDelivery({ status: "dropped", reason: "empty_response", target });
      return;
    }

    if (!response._emitId) {
      log.warn("GHOST RESPONSE DROPPED", {
        sessionName,
        textPreview: String(fallbackText ?? "").slice(0, 200),
      });
      await emitDelivery({ status: "dropped", reason: "missing_emit_id", target, textLen });
      return;
    }

    // Native bot manifests fingerprint the host's exact descriptors. Keep
    // optional fields (for example voiceNote:false) across normalization.
    const originalMediaParts =
      response._automaticOutputOrigin && Array.isArray(response.content)
        ? response.content.flatMap((part) =>
            part?.type === "media" && normalizeResponseMediaAttachment(part.media) ? [part.media] : [],
          )
        : [];
    let mediaIndex = 0;
    const automaticMediaCleanup: ResponseMediaAttachment[] = [];
    for (let index = 0; index < deliverableParts.length; index++) {
      const part = deliverableParts[index]!;
      if (part.type === "media") {
        const ordinal = mediaIndex++;
        const originalMedia = originalMediaParts[ordinal] ?? part.media;
        const media =
          guarded && part.media.caption
            ? { ...part.media, caption: guardTextForGuardedSession(part.media.caption, guarded).text }
            : part.media;
        const cleanup = await this.deliverResponseMediaPart(
          sessionName,
          response,
          target,
          media,
          index,
          originalMedia,
          ordinal,
          observe,
        );
        if (cleanup) automaticMediaCleanup.push(cleanup);
      } else {
        await this.deliverResponseTextPart(
          sessionName,
          response,
          target,
          part.text,
          index,
          deliverableParts.length,
          guarded,
          observe,
        );
      }
    }
    // A complete manifest may contain distinct parts referencing the same
    // local file. Keep bytes until every part is settled; retryable/unknown
    // bundles retain their files, while confirmed receipts never upload again.
    if (automaticMediaCleanup.length === mediaIndex) {
      const paths = new Set<string>();
      for (const media of automaticMediaCleanup) {
        if (paths.has(media.filePath)) continue;
        paths.add(media.filePath);
        await this.cleanupResponseMediaFile(media);
      }
    }
  }

  private buildTextPartResponse(
    response: ResponseMessage,
    text: string,
    partIndex: number,
    totalParts: number,
  ): ResponseMessage {
    if (!response.content && totalParts === 1) {
      return response;
    }
    if (totalParts === 1) {
      return {
        ...response,
        response: text,
        error: undefined,
        content: undefined,
      };
    }
    return {
      ...response,
      response: text,
      error: undefined,
      content: undefined,
      _emitId: `${response._emitId}:text:${partIndex}`,
    };
  }

  /**
   * Applies the Knowledge egress guard before constructing a part response or
   * publishing/sending text. Native output enters the durable outbox and reports
   * queued, policy-suppressed or failed publication separately; queued is not
   * provider acceptance. A deferred publication reports its retry time, while
   * only proven absence before persistence establishes a failed handoff.
   * Other transports send through Omni and schedule TTS after delivery telemetry.
   * Drops and caught failures are observations, not a successful-send return value.
   */
  private async deliverResponseTextPart(
    sessionName: string,
    response: ResponseMessage,
    target: NonNullable<ResponseMessage["target"]>,
    text: string,
    partIndex: number,
    totalParts: number,
    knowledgeGuard?: GuardedSession | null,
    observe?: ObserveDelivery,
  ): Promise<void> {
    // Knowledge egress guard, first: before the native queue and before TTS.
    const guarded = knowledgeGuard !== undefined ? knowledgeGuard : this.knowledgeGuardForSession(sessionName);
    const unguardedText = text;
    if (guarded) text = guardTextForGuardedSession(text, guarded).text;
    const builtPart = this.buildTextPartResponse(response, text, partIndex, totalParts);
    const partResponse = text === unguardedText ? builtPart : { ...builtPart, response: text, error: undefined };
    const emitDelivery = (data: Record<string, unknown>) => {
      observe?.(data);
      if (data.reason === "local_outbox_error" || (data.status === "failed" && data.reason === "queue_error")) {
        this.workDrain.recordFailure("response-native-outbox");
      } else if (data.status === "failed" && data.reason === "send_error") {
        this.workDrain.recordFailure("response-text-send");
      }
      return this.emitDeliveryEvent(sessionName, partResponse, {
        ...data,
        contentType: "text",
        partIndex,
        partCount: totalParts,
      });
    };

    if (guarded && !text.trim()) {
      await emitDelivery({ status: "dropped", reason: "knowledge_egress", target });
      return;
    }

    if (this.shouldQueueNativeOutbound(target)) {
      // Queue even when nothing can deliver yet (the job waits for the
      // channel), but say so at warn level instead of only "queued" at info.
      warnIfNativeOutboundUndeliverable(target);
      const built = buildChannelOutboundJobFromResponse(sessionName, partResponse);
      if (!built.ok) {
        await emitDelivery({ status: "dropped", reason: built.reason, target, textLen: text.length });
        return;
      }
      try {
        const published = await publishChannelOutboundJobDurably(built.job);
        if (published.ok && published.disposition === "suppressed") {
          await emitDelivery({
            status: "dropped",
            reason: published.record.suppressionReason ?? "outbound_policy",
            policyDisposition: "suppressed",
            jobId: built.job.jobId,
            target,
          });
        } else if (published.ok) {
          await emitDelivery({
            status: "queued",
            reason: "native_channel_outbound",
            jobId: built.job.jobId,
            target,
            textLen: text.length,
          });
        } else {
          await emitDelivery({
            status: "failed",
            reason: "queue_error",
            jobId: built.job.jobId,
            target,
            textLen: text.length,
            error: published.error instanceof Error ? published.error.message : String(published.error),
            retryable: true,
            nextAttemptAt: published.nextAttemptAt,
          });
        }
      } catch (error) {
        await emitDelivery({
          ...nativeTextHandoffFailure(error),
          jobId: built.job.jobId,
          target,
          textLen: text.length,
        });
      }
      return;
    }

    const instanceId = resolveTargetInstanceId(target);
    if (!instanceId) {
      await emitDelivery({ status: "dropped", reason: "missing_instance", target });
      return;
    }
    const chatId = normalizeOutboundJid(target.chatId);

    const t0 = Date.now();
    log.info("Sending response", {
      sessionName,
      instanceId,
      chatId,
      textLen: text.length,
      emitId: response._emitId,
    });

    try {
      const prepared = await this.prepareOutboundMentionMessage({
        accountId: target.accountId,
        instanceId,
        chatId,
        channel: target.channel,
        text,
      });
      const sendOptions =
        prepared.mentions?.length || target.threadId
          ? { threadId: target.threadId, mentions: prepared.mentions }
          : undefined;
      const delivered = await this.omniSender.send(instanceId, chatId, prepared.text, sendOptions);
      this.saveOutboundMessageActorMetadata(
        sessionName,
        target,
        instanceId,
        chatId,
        delivered.messageId,
        prepared.text,
      );
      this.recordOutboundContactInteraction(sessionName, target);
      this.schedulePostDeliveryPresenceRenewal(sessionName, target);
      await emitDelivery({
        status: "delivered",
        messageId: delivered.messageId,
        target,
        deliveredAt: Date.now(),
        durationMs: Date.now() - t0,
        textLen: prepared.text.length,
      });
      this.workDrain
        .runContinuation("response-tts-publication", () =>
          this.emitTtsForResponse(sessionName, response, prepared.text, target),
        )
        .catch((error) => {
          log.warn("Failed to emit response TTS event", { sessionName, emitId: response._emitId, error });
        });
      log.info("Response delivered", { sessionName, durationMs: Date.now() - t0 });
    } catch (err) {
      log.error("Failed to send response", { instanceId, chatId, error: err });
      await emitDelivery({
        status: "failed",
        reason: "send_error",
        target,
        instanceId,
        chatId,
        textLen: text.length,
        error: err instanceof Error ? err.message : String(err),
        durationMs: Date.now() - t0,
      });
    }
  }

  /**
   * Routes automatic Slack media through manifest admission and durable receipt
   * recovery before the ordinary event-deduplicated Slack/Omni send path.
   * Returns a cleanup candidate only for automatic delivered or policy-suppressed
   * outcomes, including a previously persisted delivery; this does not imply a
   * fresh upload. Pending, unknown and failed outcomes retain their source files.
   * Ordinary sends clean generated files per part after delivery telemetry.
   *
   * @param originalMedia Descriptor frozen before any Knowledge caption filtering.
   * @param mediaIndex Ordinal within the complete media set, unlike partIndex,
   * which also counts text parts in the deliverable response.
   */
  private async deliverResponseMediaPart(
    sessionName: string,
    response: ResponseMessage,
    target: NonNullable<ResponseMessage["target"]>,
    media: ResponseMediaAttachment,
    partIndex: number,
    originalMedia: ResponseMediaAttachment = media,
    mediaIndex = 0,
    observe?: ObserveDelivery,
  ): Promise<ResponseMediaAttachment | undefined> {
    /**
     * Adds normalized media metadata and the visible part index to observations,
     * preserving a canonical receipt key supplied by automatic delivery instead
     * of replacing it with the attachment's optional idempotency key.
     */
    const emitDelivery = (data: Record<string, unknown>) => {
      observe?.(data);
      if (data.status === "failed" || data.status === "unknown") {
        this.workDrain.recordFailure("response-media-send");
      }
      return this.emitDeliveryEvent(sessionName, response, {
        ...data,
        contentType: "media",
        mediaType: media.type,
        filename: media.filename,
        mimeType: media.mimeType,
        idempotencyKey: data.idempotencyKey ?? media.idempotencyKey,
        partIndex,
      });
    };
    const channel = target.channel.toLowerCase();
    const t0 = Date.now();

    if (response._automaticOutputOrigin || response._automaticTerminalResponseId) {
      const automatic = await deliverSlackAutomaticMedia(
        { sessionName, response, target, media: { ...originalMedia, ...media }, originalMedia, mediaIndex },
        {
          /**
           * Uploads to the destination authorized by the automatic-media helper,
           * passing its verified Buffer intact so the mutable path is not reread.
           */
          send: ({ target: authorizedTarget, media: authorizedMedia, fileBytes }) =>
            sendSlackMedia(
              {
                accountId: authorizedTarget.accountId,
                chatId: authorizedTarget.chatId,
                threadId: authorizedTarget.threadId,
                filePath: authorizedMedia.filePath,
                fileBytes,
                filename: authorizedMedia.filename,
                caption: authorizedMedia.caption,
              },
              { authority: { kind: "internal-service", service: "slack-delivery" } },
            ),
          /**
           * Adds elapsed time to the receipt helper's observation. Connection
           * flush confirmation remains the separate flushTelemetry callback.
           */
          emitDelivery: (data) => emitDelivery({ ...data, durationMs: Date.now() - t0 }),
          flushTelemetry: flushNatsConnection,
          onFailure: () => this.workDrain.recordFailure("response-media-send"),
        },
      );
      if (automatic.handled) {
        // The receipt helper can capture upload/bookkeeping/telemetry failures
        // and return normally. Its result must still invalidate drain proof.
        if (automatic.status === "failed" || automatic.status === "unknown") {
          this.workDrain.recordFailure("response-media-send");
        }
        if (automatic.status === "delivered") {
          if (automatic.newlySent) {
            this.recordOutboundContactInteraction(sessionName, target);
            this.schedulePostDeliveryPresenceRenewal(sessionName, target);
          }
          return media;
        } else if (automatic.status === "suppressed") {
          return media;
        }
        return;
      }
    }

    if (this.wasResponseMediaDelivered(sessionName, media.idempotencyKey, target)) {
      log.info("Skipping already delivered response media", {
        sessionName,
        channel,
        filename: media.filename,
        idempotencyKey: media.idempotencyKey,
      });
      await emitDelivery({
        status: "dropped",
        reason: "duplicate_media",
        target,
        durationMs: Date.now() - t0,
      });
      return;
    }

    try {
      if (channel === "slack") {
        const delivered = await sendSlackMedia(
          {
            accountId: target.accountId,
            chatId: target.chatId,
            threadId: target.threadId,
            filePath: media.filePath,
            filename: media.filename,
            caption: media.caption,
          },
          { authority: { kind: "internal-service", service: "slack-delivery" } },
        );
        this.recordOutboundContactInteraction(sessionName, target);
        this.schedulePostDeliveryPresenceRenewal(sessionName, target);
        await emitDelivery({
          status: "delivered",
          target,
          deliveredAt: Date.now(),
          durationMs: Date.now() - t0,
          transport: delivered.transport,
          provider: delivered.provider,
          fileId: delivered.fileId,
          ...(delivered.messageId ? { messageId: delivered.messageId } : {}),
        });
        await this.cleanupResponseMediaFile(media);
        return;
      }

      if (this.deliversNatively(channel, target.accountId)) {
        // The same rule that decides the text of the account: a native channel that owns it sends its media too. The
        // file is copied into the outbound media area before this resolves, so the generated original can go.
        if (media.idempotencyKey && getChannelOutboundPublishJob(media.idempotencyKey)) {
          // A response redelivered after the file was queued (and its generated original deleted): the job exists.
          await emitDelivery({ status: "dropped", reason: "duplicate_media", target, durationMs: Date.now() - t0 });
          await this.cleanupResponseMediaFile(media);
          return;
        }
        // A file the producer refuses (outside the media rules, missing, too big) throws: the catch below reports it
        // as a failed delivery with the producer's message.
        const queued = await enqueueNativeMedia({
          sessionName,
          target,
          filePath: media.filePath,
          kind: media.type,
          filename: media.filename,
          ...(media.mimeType ? { mimeType: media.mimeType } : {}),
          ...(media.caption ? { caption: media.caption } : {}),
          ...(media.voiceNote ? { voiceNote: true } : {}),
          ...(media.idempotencyKey ? { idempotencyKey: media.idempotencyKey } : {}),
          ...(response._emitId ? { emitId: response._emitId } : {}),
        });
        const warning = queued.warnings[0];
        if (queued.publish.ok && queued.publish.disposition === "suppressed") {
          await emitDelivery({
            status: "dropped",
            reason: queued.publish.record.suppressionReason ?? "outbound_policy",
            policyDisposition: "suppressed",
            jobId: queued.job.jobId,
            target,
          });
        } else if (queued.publish.ok) {
          await emitDelivery({
            status: "queued",
            reason: "native_channel_outbound",
            jobId: queued.job.jobId,
            target,
            ...(warning ? { warning } : {}),
          });
        } else {
          await emitDelivery({
            status: "failed",
            reason: "queue_error",
            jobId: queued.job.jobId,
            target,
            error: queued.publish.error instanceof Error ? queued.publish.error.message : String(queued.publish.error),
            retryable: true,
            nextAttemptAt: queued.publish.nextAttemptAt,
          });
        }
        await this.cleanupResponseMediaFile(media);
        return;
      }

      const instanceId = resolveTargetInstanceId(target);
      if (!instanceId) {
        await emitDelivery({ status: "dropped", reason: "missing_instance", target });
        return;
      }

      const chatId = normalizeOutboundJid(target.chatId);
      const delivered = await this.omniSender.sendMedia(
        instanceId,
        chatId,
        media.filePath,
        media.type,
        media.filename,
        media.caption,
        media.voiceNote,
      );
      this.recordOutboundContactInteraction(sessionName, target);
      this.schedulePostDeliveryPresenceRenewal(sessionName, target);
      await emitDelivery({
        status: "delivered",
        target,
        instanceId,
        chatId,
        deliveredAt: Date.now(),
        durationMs: Date.now() - t0,
        ...(delivered.messageId ? { messageId: delivered.messageId } : {}),
      });
      await this.cleanupResponseMediaFile(media);
    } catch (err) {
      log.error("Failed to send response media", {
        target,
        mediaType: media.type,
        filename: media.filename,
        error: err,
      });
      await emitDelivery({
        status: "failed",
        reason: "send_error",
        target,
        textLen: 0,
        error: err instanceof Error ? err.message : String(err),
        durationMs: Date.now() - t0,
      });
    }
  }

  private wasResponseMediaDelivered(
    sessionName: string,
    idempotencyKey: string | undefined,
    target: NonNullable<ResponseMessage["target"]>,
  ): boolean {
    if (!idempotencyKey) return false;
    const session = getSessionByName(sessionName);
    if (!session) return false;

    return listRecentSessionEventsByType(session.sessionKey, "delivery.delivered", { limit: 1000 }).some((event) => {
      const payload = event.payloadJson;
      if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return false;
      const record = payload as Record<string, unknown>;
      if (record.idempotencyKey !== idempotencyKey) return false;
      const deliveredTarget = parsePresenceTarget(record.target);
      return deliveredTarget !== null && this.presenceSurfacesMatch(deliveredTarget, target);
    });
  }

  private async cleanupResponseMediaFile(media: ResponseMediaAttachment): Promise<void> {
    if (media.source !== "runtime.generated_media") return;
    await unlink(media.filePath).catch((error) => {
      this.workDrain.recordFailure("response-media-cleanup");
      log.debug("Failed to clean generated response media file", {
        filePath: media.filePath,
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }

  /**
   * Who delivers an account: a native-only provider (Slack) always goes native; for the others the account's mode
   * decides, an `active` native row owns it and everything else stays on Omni.
   */
  private deliversNatively(channel: string, accountId: string | undefined): boolean {
    return isNativeOnlyProvider(channel) || nativeOwnsAccount(configStore.getConfig(), channel, accountId);
  }

  private shouldQueueNativeOutbound(target: NonNullable<ResponseMessage["target"]>): boolean {
    return this.deliversNatively(target.channel, target.accountId);
  }

  private shouldUseNativePresence(target: PresenceTarget): boolean {
    return this.deliversNatively(target.channel, target.accountId);
  }

  private async emitTtsForResponse(
    sessionName: string,
    response: ResponseMessage,
    text: string,
    target: NonNullable<ResponseMessage["target"]>,
  ): Promise<void> {
    if (response.error) return;
    const session = getSessionByName(sessionName);
    const agentId = session?.agentId;
    const agent = agentId ? configStore.getConfig().agents[agentId] : null;
    if (!shouldAutoTtsForAgent(agent)) return;
    const request = buildRaviTtsRequest({
      text,
      ...(agent ? { agent } : {}),
      ...(agentId ? { agentId } : {}),
      sessionName,
      ...(session?.sessionKey ? { sessionKey: session.sessionKey } : {}),
      ...(response._emitId ? { emitId: response._emitId } : {}),
      target,
      metadata: {
        origin: "gateway.response",
        ...(response.metadata ? { responseMetadata: response.metadata } : {}),
      },
    });
    await this.emitEvent(RAVI_TTS_TOPIC, request as unknown as Record<string, unknown>);
  }

  private saveOutboundMessageActorMetadata(
    sessionName: string,
    target: NonNullable<ResponseMessage["target"]>,
    instanceId: string,
    chatId: string,
    messageId?: string,
    text?: string,
  ): void {
    if (!messageId) return;
    try {
      const session = getSessionByName(sessionName);
      const agentId = session?.agentId;
      const attachedChatId = session?.sessionKey ? dbGetSessionDefaultChatId(session.sessionKey) : null;
      const canonicalChatId = target.canonicalChatId ?? attachedChatId;
      const agentIdentity = agentId
        ? getAgentPlatformIdentity({
            agentId,
            channel: target.channel,
            instanceId,
          })
        : null;
      dbSaveMessageMeta(messageId, chatId, {
        canonicalChatId: canonicalChatId ?? undefined,
        actorType: "agent",
        agentId,
        platformIdentityId: agentIdentity?.id,
        rawSenderId: agentIdentity?.platformUserId,
        normalizedSenderId: agentIdentity?.normalizedPlatformUserId,
        identityConfidence: agentIdentity?.confidence,
        identityProvenance: {
          source: "ravi.gateway.response",
          sessionName,
          originSessionKey: session?.sessionKey ?? null,
          agentId: agentId ?? null,
          accountId: target.accountId,
          instanceId,
          channel: target.channel,
        },
      });
      if (canonicalChatId && agentId) {
        dbUpsertChatMessage({
          chatId: canonicalChatId,
          channel: target.channel,
          instanceId,
          providerMessageId: messageId,
          rawChatId: chatId,
          rawSenderId: agentIdentity?.platformUserId,
          normalizedSenderId: agentIdentity?.normalizedPlatformUserId,
          actorType: "agent",
          agentId,
          originSessionKey: session?.sessionKey,
          platformIdentityId: agentIdentity?.id,
          messageType: "text",
          content: { type: "text", text: text ?? "" },
          rawProvenance: {
            source: "ravi.gateway.response",
            sessionName,
            originSessionKey: session?.sessionKey ?? null,
            agentId,
            accountId: target.accountId,
            instanceId,
            channel: target.channel,
            providerMessageId: messageId,
          },
          providerTimestamp: Date.now(),
        });
      }
    } catch (error) {
      this.workDrain.recordFailure("outbound-actor-metadata");
      log.warn("Failed to save outbound message actor metadata", { sessionName, messageId, error });
    }
  }

  private recordOutboundContactInteraction(sessionName: string, target: NonNullable<ResponseMessage["target"]>): void {
    if (!target.contactId) return;

    try {
      const session = getSessionByName(sessionName);
      const attachedChatId = session?.sessionKey ? dbGetSessionDefaultChatId(session.sessionKey) : null;
      const chatId = target.canonicalChatId ?? attachedChatId;
      if (!chatId) return;

      const chat = dbGetChat(chatId);
      if (chat?.chatType !== "dm") return;

      recordOutbound(target.contactId);
    } catch (error) {
      this.workDrain.recordFailure("outbound-contact-interaction");
      log.warn("Failed to record outbound contact interaction", {
        sessionName,
        contactId: target.contactId,
        error,
      });
    }
  }

  /**
   * Generic subscription helper with auto-reconnect.
   *
   * Pass queue to enable NATS queue group — only one daemon in the group processes each message.
   * Use this for any subscription where duplicate processing across daemons would cause side effects
   * (e.g. sending a message twice to the user).
   */
  private subscribe(
    key: string,
    topics: string[],
    handler: (event: { topic: string; data: unknown }) => Promise<void>,
    opts?: { queue?: string },
  ): void {
    if (!this.running) return;
    if (this.activeSubscriptions.has(key)) {
      log.warn(`${key} subscription already active, skipping duplicate`);
      return;
    }
    this.activeSubscriptions.add(key);

    (async () => {
      try {
        for await (const event of nats.subscribe(...topics, ...((opts?.queue ? [{ queue: opts.queue }] : []) as []))) {
          if (!this.running) break;
          // Fire-and-forget: don't block the subscription loop on slow handlers
          // (e.g. omni sender timeouts shouldn't stall all other events)
          this.workDrain
            .run(`subscription:${key}`, () => handler(event))
            .catch((err) => {
              log.error(`${key} handler error`, { error: err });
            });
        }
      } catch (err) {
        if (this.running) {
          this.workDrain.recordFailure(`subscription-loop:${key}`);
          log.error(`${key} subscription error`, err);
        }
      } finally {
        this.activeSubscriptions.delete(key);
        if (this.running) {
          setTimeout(() => this.subscribe(key, topics, handler, opts), 1000);
        }
      }
    })();
  }

  /**
   * Subscribe to bot responses and send via omni.
   * Queue group: only one gateway daemon sends each response.
   */
  private subscribeToResponses(): void {
    this.subscribe(
      "responses",
      ["ravi.session.*.response"],
      async (event) => {
        const sessionName = event.topic.split(".")[2];
        const response = event.data as unknown as ResponseMessage;
        // One session's parts must reach the chat in emit order.
        await this.responseQueue.run(sessionName, () => this.handleResponseEvent(sessionName, response));
      },
      { queue: "ravi-gateway" },
    );
  }

  /**
   * Subscribe to provider runtime events for typing heartbeat.
   * Keeps the legacy Claude topic for compatibility while new providers emit `.runtime`.
   */
  private subscribeToRuntimeEvents(): void {
    this.subscribe("runtime", ["ravi.session.*.claude", "ravi.session.*.runtime", "ravi.session.*.stream"], (event) =>
      this.handleRuntimeTopicEvent(event),
    );
  }

  /** One event of a session's runtime topics: refresh the session's root card on a phase hint, then presence. */
  private async handleRuntimeTopicEvent(event: { topic: string; data: unknown }): Promise<void> {
    const sessionName = event.topic.split(".")[2];
    const data = event.data as {
      type?: string;
      status?: string;
      nativeEvent?: string;
      _source?: PresenceTarget & { sourceMessageId?: string };
    };

    const eventType = event.topic.endsWith(".stream") ? "stream.chunk" : data.type;
    if (
      sessionName &&
      (this.isPresenceStartEvent(eventType, data.nativeEvent) ||
        this.isTerminalRuntimeEvent(eventType, data.status, data.nativeEvent) ||
        isThreadCardRefreshHint(eventType, data.status))
    )
      this.scheduleCardRefresh(sessionName);
    await this.handleRuntimePresenceEvent(sessionName, { ...data, type: eventType });
  }

  private subscribeToDeliveryObservations(): void {
    this.subscribe("deliveryPresence", ["ravi.session.*.delivery"], async (event) => {
      const sessionName = event.topic.split(".")[2];
      if (!sessionName) return;
      const data =
        event.data && typeof event.data === "object" && !Array.isArray(event.data)
          ? (event.data as Record<string, unknown>)
          : {};
      observeFailureNoticeDelivery(data);
      await this.handleDeliveryObservationEvent(sessionName, data);
    });
  }

  private async handleRuntimePresenceEvent(
    sessionName: string,
    data: {
      type?: string;
      noticeReceiptId?: string;
      status?: string;
      nativeEvent?: string;
      _source?: PresenceTarget & { sourceMessageId?: string };
      _replyTarget?: PresenceTarget;
    },
  ): Promise<void> {
    // Presence follows the bound output for source-less CLI resumes.
    // Keep the original runtime event source/provenance unchanged.
    data = { ...data, _source: data._source ?? data._replyTarget };
    // A rejected notice never joined a batch. Retire only its receipt, even
    // when the notice inherited the person's message ID or has no target.
    const notice = data.noticeReceiptId !== undefined || this.isPresenceSuppressed(data._source);
    if (data.type === "dispatch.start_rejected" && notice) {
      const receipts = this.noticeBehindPersonTurn.get(sessionName);
      if (receipts?.delete(data.noticeReceiptId) && !receipts.size) this.noticeBehindPersonTurn.delete(sessionName);
      // Bound the wait for a missing human terminal without extending an existing deadline.
      this.keepPersonTurnAfterNoticeEnd(sessionName, data._source);
      return;
    }
    if (data.type === "turn.interrupted") {
      if (this.terminalRuntimeSessions.has(sessionName)) return;
      if (this.isPresenceSuppressed(data._source)) {
        if (this.keepPersonTurnAfterNoticeEnd(sessionName, data._source)) return;
        await this.stopPresenceForSession(sessionName, data._source);
        return;
      }
      if (data._source) {
        await this.forceRenewTyping(sessionName, this.runtimePresenceTarget(sessionName, data._source) ?? data._source);
      } else {
        await this.renewOmniActiveTarget(sessionName);
      }
      this.scheduleInterruptedPresenceStop(sessionName, data._source);
      return;
    }

    if (this.isTerminalRuntimeEvent(data.type, data.status, data.nativeEvent)) {
      if (!this.isPresenceSuppressed(data._source) && this.removeFailedQueuedPrompt(sessionName, data._source)) {
        // A queued prompt failed before pickup (dropped, start rejected): only it leaves the queue.
        // Presence stays on while other prompts are queued or a turn is still running; no deadline
        // here, the running turn's own end arms it. With nothing left, presence stops.
        if (this.queuedPromptMessages.has(sessionName) || this.runningPromptTurns.has(sessionName)) {
          log.debug("Queued prompt ended before pickup; presence stays for the rest", { sessionName });
          return;
        }
        await this.stopPresenceForSession(sessionName, data._source);
        return;
      }
      if (this.isPresenceSuppressed(data._source) && this.noticeNamesQueuedPrompt(sessionName, data._source)) {
        // A notice that inherited a queued person's message id: as before, presence stays for the queue and any
        // running turn, but the person's message stays queued (bounded by the queue deadline when nothing runs).
        this.scheduleQueuedPromptStop(sessionName, data._source);
        return;
      }
      // A background notice is never the running turn (its receipt is not tracked), so its end cannot end
      // the person's turn, whether or not it names a message.
      if (this.isPresenceSuppressed(data._source) && this.keepPersonTurnAfterNoticeEnd(sessionName, data._source)) {
        return;
      }
      this.endRunningPromptTurn(sessionName, data._source);
      if (this.terminalNamesEarlierTurn(sessionName, data._source)) {
        // The runtime already took a newer message (pushed into the live session while this turn ran):
        // this terminal event is the earlier turn's, so the newer turn keeps its indicator.
        log.debug("Keeping presence for the running turn after an earlier turn ended", { sessionName });
        this.armRunningTurnSilenceStop(sessionName, data._source);
        return;
      }
      // A notice's message id (inherited from the message that caused it) never names a person's queued message.
      const queueSource = this.isPresenceSuppressed(data._source) ? withoutSourceMessageId(data._source) : data._source;
      if (this.terminalBelongsToEarlierTurn(sessionName, queueSource)) {
        // A message published while this turn ran is queued behind it: keep its indicator on.
        log.debug("Keeping presence for the queued prompt after an earlier turn ended", { sessionName });
        this.scheduleQueuedPromptStop(sessionName, data._source);
        return;
      }
      await this.stopPresenceForSession(sessionName, data._source);
      return;
    }

    if (!this.isPresenceActivityEvent(data.type, data.status, data.nativeEvent)) return;

    // Remembered before the suppression check: a background notice's end must be recognized as an
    // earlier turn's even though its own presence never shows.
    this.recordSeenPrompt(sessionName, data.type, data._source);

    if (notice) {
      if (data.type === "prompt.received" && this.runningPromptTurns.has(sessionName)) {
        const receipts = this.noticeBehindPersonTurn.get(sessionName) ?? new Set<string | undefined>();
        receipts.add(data.noticeReceiptId);
        this.noticeBehindPersonTurn.set(sessionName, receipts);
      }
      // Keep the person's renewal eligible, but reset throttling so a second
      // chat in this session can light up immediately.
      const personActive = this.runningPromptTurns.has(sessionName) || this.queuedPromptMessages.has(sessionName);
      if (data.type !== "prompt.received" || !personActive) this.activeRuntimeSessions.delete(sessionName);
      this.presenceRenewedAt.delete(sessionName);
      this.runtimeActivitySequences.delete(sessionName);
      return;
    }

    if (this.terminalRuntimeSessions.has(sessionName)) {
      if (!this.isPresenceStartEvent(data.type, data.nativeEvent)) return;
      this.terminalRuntimeSessions.delete(sessionName);
      this.terminalPresenceStopped.delete(sessionName);
    }

    if (data._source && this.isPresenceStartEvent(data.type, data.nativeEvent)) {
      this.beginNativePresenceTurn(sessionName, data._source);
    }
    this.trackQueuedPrompt(sessionName, data.type, data._source);

    this.clearInterruptedPresenceStop(sessionName);
    this.activeRuntimeSessions.add(sessionName);
    this.markRuntimeActivity(sessionName);
    await this.renewTypingForRuntimeActivity(sessionName, data);
  }

  /**
   * Subscribe to direct delivery events.
   * Queue group: only one gateway daemon processes each deliver event.
   */
  private subscribeToDirectSend(): void {
    this.subscribe(
      "directSend",
      ["ravi.outbound.deliver"],
      async (event) => {
        await this.handleDirectSendEvent(event.data as DirectSendRequest);
      },
      { queue: "ravi-gateway" },
    );
  }

  private subscribeToApprovalFinalization(): void {
    this.subscribe(
      "approvalFinalization",
      ["ravi.outbound.approval.finalize"],
      async (event) => {
        await this.handleApprovalFinalizationEvent(event.data as Record<string, unknown>);
      },
      { queue: "ravi-gateway" },
    );
  }

  private async handleApprovalFinalizationEvent(data: Record<string, unknown>): Promise<void> {
    // This internal operation cannot choose an account, target or message body.
    // A terminal approval and its durable delivery are its complete authority.
    let response: Record<string, unknown>;
    try {
      if (typeof data.requestId !== "string" || typeof data.messageId !== "string") {
        throw new Error("Invalid approval finalization request.");
      }
      const request = getApprovalRequest(data.requestId);
      if (!request || request.status === "pending") throw new Error("Approval is not terminal.");
      if (request.channel.trim().toLowerCase() === "slack") {
        await finalizeStoredSlackApprovalDelivery({ requestId: data.requestId, messageId: data.messageId });
      } else {
        if (request.messageId !== data.messageId) throw new Error("Approval delivery does not match.");
        const target = resolveOutboundAccount(request.accountId, { channel: request.channel });
        if (target.kind !== "omni") throw new Error("Approval finalization adapter is unavailable.");
        // Fixed product wording only: a human's rejection text never reaches a non-Slack card.
        const closing =
          request.status === "expired"
            ? "O prazo deste pedido terminou."
            : request.decision === "approved"
              ? "Pedido aprovado."
              : "Pedido recusado.";
        const text = `Pedido de aprovação encerrado. ${closing}`;
        await this.omniSender.editMessage(
          target.instanceId,
          normalizeOutboundJid(request.chatId),
          data.messageId,
          text,
        );
      }
      response = { success: true };
    } catch {
      // no-cause: Approval delivery errors may contain provider credentials; emit only the fixed failure notice.
      this.workDrain.recordFailure("approval-finalization");
      response = { success: false, error: "Approval finalization failed." };
    }
    if (typeof data.replyTopic === "string" && /^ravi\._reply\.[A-Za-z0-9-]+$/.test(data.replyTopic)) {
      await this.emitEvent(data.replyTopic, response);
    }
  }

  /** Delivery owns correlation even after the requesting CLI stops listening. */
  private async recordDirectApprovalDelivery(
    data: DirectSendRequest,
    messageId: string | undefined,
    deliveries?: Array<{ userId: string; kind: "dm" | "ephemeral"; chatId: string; messageId: string }>,
  ): Promise<void> {
    if (!data.approvalRequestId || !messageId) return;
    const request = getApprovalRequest(data.approvalRequestId);
    if (
      !request ||
      request.channel !== data.channel ||
      request.accountId !== data.accountId ||
      request.chatId !== data.to ||
      (request.threadId ?? undefined) !== data.threadId
    ) {
      // The card is already out: leave both ids so an operator can find and close it.
      log.warn("Delivered approval card does not match its request and was not recorded", {
        requestId: data.approvalRequestId,
        messageId,
      });
      throw new Error("Approval delivery target does not match its request.");
    }
    if (deliveries?.length)
      recordApprovalDeliveries(
        request.id,
        deliveries.map((delivery) => ({ ...delivery, createdAt: Date.now() })),
      );
    const current = attachApprovalRequestMessageId(request.id, messageId);
    if (current?.status !== "pending") {
      const ids = deliveries?.length
        ? deliveries.filter((delivery) => delivery.kind === "dm").map((delivery) => delivery.messageId)
        : [messageId];
      for (const id of ids) await this.handleApprovalFinalizationEvent({ requestId: request.id, messageId: id });
    }
  }

  /** Preserve existing reply contracts while retaining the original cause in bounded internal diagnostics. */
  private async replyDeliveryFailure(
    replyTopic: string | undefined,
    cause: unknown,
    options: {
      operation: string;
      message: string;
      format?: "string";
      fields?: Record<string, unknown>;
    },
  ): Promise<void> {
    reportErrorDiagnostic({ warn: log.error.bind(log) }, options.message, cause, { operation: options.operation });
    if (!replyTopic) return;
    await this.emitEvent(replyTopic, {
      success: false,
      ...options.fields,
      error: options.format === "string" ? String(cause) : cause instanceof Error ? cause.message : String(cause),
    });
  }

  private async handleDirectSendEvent(data: DirectSendRequest): Promise<void> {
    const key = typeof data.idempotencyKey === "string" ? data.idempotencyKey.trim() : "";
    const replyTopic = data.replyTopic;
    if (!key || !replyTopic) return this.processDirectSend(data);

    const now = Date.now();
    for (const [knownKey, known] of this.directSendOutcomes) {
      if (now - known.at > DIRECT_SEND_KEY_TTL_MS) this.directSendOutcomes.delete(knownKey);
    }
    const prior = this.directSendOutcomes.get(key);
    if (prior) {
      const outcome = await prior.outcome;
      if (outcome?.success === true) {
        await this.emitEvent(replyTopic, outcome);
        return;
      }
      // The earlier attempt failed or gave no answer: this one sends.
      if (this.directSendOutcomes.get(key) === prior) this.directSendOutcomes.delete(key);
    }
    let settle!: (payload: Record<string, unknown> | null) => void;
    const entry = {
      at: now,
      outcome: new Promise<Record<string, unknown> | null>((resolve) => {
        settle = resolve;
      }),
    };
    this.directSendOutcomes.set(key, entry);
    this.directSendReplyCapture.set(replyTopic, (payload) => settle(payload));
    try {
      await this.processDirectSend(data);
    } finally {
      this.directSendReplyCapture.delete(replyTopic);
      settle(null);
    }
  }

  private async processDirectSend(data: DirectSendRequest): Promise<void> {
    // Voice calls are not chats: only approval requests for an open call reach them.
    if (data.channel === VOICE_CHANNEL) {
      let result: { success: boolean; messageId?: string; error?: string };
      try {
        result = await deliverVoiceApprovalRequest(data);
      } catch (error) {
        log.warn("Voice approval delivery failed", { error });
        result = { success: false, error: "Voice approval delivery failed." };
      }
      if (data.replyTopic) await this.emitEvent(data.replyTopic, result);
      return;
    }
    // Knowledge egress guard for packet conversations, text and poll alike. An unreadable store is not "unguarded":
    // the send is refused, so nothing goes out unfiltered.
    let guarded: GuardedSession | null;
    try {
      guarded = guardedSessionForChatStrict(data.channel, data.to);
    } catch (error) {
      this.workDrain.recordFailure("response-knowledge-guard");
      const refusal = {
        success: false,
        error: errorDiagnostic(error, { operation: "knowledge_guard_direct_send" }).cause,
      };
      // Without a replyTopic nobody is waiting for the answer: the refusal is logged as an error, not lost.
      if (data.replyTopic) {
        log.warn("Knowledge guard lookup failed; direct send refused", { channel: data.channel, error });
        await this.emitEvent(data.replyTopic, refusal);
      } else {
        log.error("Knowledge guard lookup failed; direct send refused and nobody was waiting for the answer", {
          channel: data.channel,
          error,
        });
      }
      return;
    }
    if (guarded) {
      const guard = (text: string) => guardTextForGuardedSession(text, guarded).text;
      data = {
        ...data,
        ...(data.text !== undefined ? { text: guard(data.text) } : {}),
        ...(data.poll
          ? { poll: { ...data.poll, name: guard(data.poll.name), values: data.poll.values.map(guard) } }
          : {}),
        blocks: undefined,
      };
    }
    const resolved = resolveOutboundAccount(data.accountId, { channel: data.channel });
    if (resolved.kind === "native") {
      await this.deliverNativeDirectSend(resolved, data, Boolean(guarded));
      return;
    }
    if (resolved.kind !== "omni") {
      if (data.replyTopic) {
        await this.emitEvent(data.replyTopic, { success: false, error: NO_INSTANCE_FOR_ACCOUNT });
      }
      return;
    }
    const instanceId = resolved.instanceId;
    const to = normalizeOutboundJid(data.to);

    try {
      let typingDelayMs = data.typingDelayMs ?? 0;
      let pauseMs = data.pauseMs ?? 0;

      // Auto sentinel humanization
      const isSentinelAuto = !data.typingDelayMs && !data.pauseMs;
      if (isSentinelAuto && data.text) {
        const routerConfig = configStore.getConfig();
        const mappedAgentId = routerConfig.accountAgents[data.accountId];
        const mappedAgent = mappedAgentId ? routerConfig.agents[mappedAgentId] : undefined;
        if (mappedAgent?.mode === "sentinel") {
          const len = data.text.length;
          pauseMs = 3000 + Math.min(len * 15, 2000) + Math.random() * 1000;
          typingDelayMs = Math.max(2000, Math.min(len * 50, 8000)) + Math.random() * 1500;
        }
      }

      if (pauseMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, pauseMs));
      }

      let messageId: string | undefined;

      if (data.poll) {
        // Poll not supported via omni yet — send as text
        const pollText = `${data.poll.name}\n${data.poll.values.map((v, i) => `${i + 1}. ${v}`).join("\n")}`;
        if (typingDelayMs > 0) {
          await this.omniSender.sendTyping(instanceId, to, true);
          await new Promise((resolve) => setTimeout(resolve, typingDelayMs));
          const res = await this.omniSender.send(instanceId, to, pollText);
          messageId = res.messageId;
          await this.omniSender.sendTyping(instanceId, to, false);
        } else {
          const res = await this.omniSender.send(instanceId, to, pollText);
          messageId = res.messageId;
        }
      } else if (data.text) {
        const prepared = await this.prepareOutboundMentionMessage({
          accountId: data.accountId,
          instanceId,
          chatId: to,
          channel: data.channel,
          text: data.text,
          mentions: data.mentions,
        });
        const sendStart = Date.now();
        if (typingDelayMs > 0) {
          await this.omniSender.sendTyping(instanceId, to, true);
          await new Promise((resolve) => setTimeout(resolve, typingDelayMs));
          const res = await this.omniSender.send(instanceId, to, prepared.text, {
            mentions: prepared.mentions,
            // Only an approval card routes to a thread here; other producers keep their previous delivery.
            ...(data.approvalRequestId && data.threadId ? { threadId: data.threadId } : {}),
          });
          messageId = res.messageId;
          await this.omniSender.sendTyping(instanceId, to, false);
        } else {
          const res = await this.omniSender.send(instanceId, to, prepared.text, {
            mentions: prepared.mentions,
            // Only an approval card routes to a thread here; other producers keep their previous delivery.
            ...(data.approvalRequestId && data.threadId ? { threadId: data.threadId } : {}),
          });
          messageId = res.messageId;
        }
        log.info("Send HTTP completed", { to, durationMs: Date.now() - sendStart });
      }

      await this.recordDirectApprovalDelivery(data, messageId);
      log.info("Direct send delivered", { to, instanceId, messageId });

      if (data.replyTopic) {
        await this.emitEvent(data.replyTopic, { success: true, messageId } as unknown as Record<string, unknown>);
      }
    } catch (err) {
      this.workDrain.recordFailure("direct-send");
      await this.replyDeliveryFailure(data.replyTopic, err, {
        operation: "direct_send",
        message: "Failed to deliver direct send",
        format: "string",
      });
    }
  }

  private async deliverNativeDirectSend(
    resolved: Extract<OutboundAccountResolution, { kind: "native" }>,
    data: DirectSendRequest,
    knowledgeGuarded = false,
  ): Promise<void> {
    const reply = async (payload: Record<string, unknown>) => {
      if (!data.replyTopic) return;
      await this.emitEvent(data.replyTopic, payload);
    };

    if (resolved.provider !== "slack") {
      await reply({ success: false, error: `${resolved.provider} native send is not supported` });
      return;
    }
    if (!resolved.credentialConfigured) {
      await reply({ success: false, error: "The Slack channel has no enabled brokered credential connection" });
      return;
    }
    if (data.poll) {
      await reply({ success: false, error: "Polls are not supported on Slack" });
      return;
    }
    const text = data.text?.trim();
    if (!text) {
      await reply({ success: false, error: "Missing send text" });
      return;
    }

    if (data.privateTo) {
      try {
        const result = await sendSlackPrivateCards(
          {
            accountId: resolved.accountId,
            chatId: data.to,
            text,
            userIds: data.privateTo,
            blocks: data.blocks ?? [],
            ...(data.threadId ? { threadId: data.threadId } : {}),
          },
          {
            authority: { kind: "internal-service", service: "slack-delivery" },
            onFailure: () => this.workDrain.recordFailure("native-private-send"),
          },
        );
        log.info("Native private cards delivered", {
          accountId: resolved.accountId,
          delivered: result.deliveries.length,
          failed: result.failures.length,
        });
        if (result.failures.length > 0) {
          this.workDrain.recordFailure("native-private-send");
          log.warn("Some private Slack cards were not delivered", { failures: result.failures });
        }
        if (result.deliveries.length === 0) {
          await reply({
            success: false,
            error: result.failures[0]?.error ?? "No private card could be delivered",
          });
          return;
        }
        await this.recordDirectApprovalDelivery(data, result.deliveries[0]?.messageId, result.deliveries);
        await reply({
          success: true,
          messageId: result.deliveries[0]?.messageId,
          deliveries: result.deliveries,
          failures: result.failures,
        });
      } catch (err) {
        this.workDrain.recordFailure("native-private-send");
        await this.replyDeliveryFailure(data.replyTopic, err, {
          operation: "native_private_send",
          message: "Failed to deliver native private cards",
        });
      }
      return;
    }

    try {
      const delivered = await sendSlackText(
        {
          accountId: resolved.accountId,
          chatId: data.to,
          text,
          ...(data.threadId ? { threadId: data.threadId } : {}),
          ...(data.blocks ? { blocks: data.blocks } : {}),
          ...(knowledgeGuarded ? { unfurlLinks: false } : {}),
        },
        {
          authority: { kind: "internal-service", service: "slack-delivery" },
          onFailure: () => this.workDrain.recordFailure("native-direct-send"),
        },
      );
      await this.recordDirectApprovalDelivery(data, delivered.messageId);
      log.info("Native direct send delivered", {
        accountId: resolved.accountId,
        provider: resolved.provider,
        messageId: delivered.messageId,
      });
      await reply({ success: true, messageId: delivered.messageId });
    } catch (err) {
      this.workDrain.recordFailure("native-direct-send");
      await this.replyDeliveryFailure(data.replyTopic, err, {
        operation: "native_direct_send",
        message: "Failed to deliver native direct send",
      });
    }
  }

  private async queueNativeChatAction(input: {
    channel: string;
    accountId: string;
    instanceId: string;
    chatId: string;
    content: ChannelChatActionContent;
    canonicalChatId?: string;
  }): Promise<Record<string, unknown>> {
    const job = buildChannelChatActionJob({
      sessionName: "gateway",
      target: {
        channel: input.channel,
        accountId: input.accountId,
        instanceId: input.instanceId,
        chatId: input.chatId,
        ...(input.canonicalChatId ? { canonicalChatId: input.canonicalChatId } : {}),
      },
      content: input.content,
    });
    const published = await publishChannelOutboundJobDurably(job);
    if (!published.ok) this.workDrain.recordFailure("native-chat-action-publication");
    return {
      success: true,
      queued: true,
      executionMode: "durable",
      requestId: job.request.requestId,
      idempotencyKey: job.request.idempotencyKey,
      publishedNow: published.ok && published.publishedNow,
      publishPending: !published.ok,
      ...(published.ok ? {} : { nextAttemptAt: published.nextAttemptAt }),
    };
  }

  private nativeActionUnavailable(resolved: OutboundAccountResolution): string | undefined {
    if (resolved.kind === "unresolved") return NO_INSTANCE_FOR_ACCOUNT;
    if (resolved.kind === "native" && !resolved.credentialConfigured) {
      return "The Slack channel has no enabled brokered credential connection";
    }
    if (resolved.kind === "native" && resolved.provider !== "slack") {
      return `${resolved.provider} native chat actions are not supported`;
    }
    return undefined;
  }

  /**
   * Subscribe to emoji reaction events from agents.
   * Queue group: only one gateway daemon sends each reaction.
   */
  private subscribeToReactions(): void {
    this.subscribe(
      "reactions",
      ["ravi.outbound.reaction"],
      async (event) => {
        await this.handleReactionEvent(event.data as ReactionRequest);
      },
      { queue: "ravi-gateway" },
    );
  }

  private async handleReactionEvent(data: ReactionRequest): Promise<void> {
    try {
      const resolved = resolveOutboundAccount(data.accountId, { channel: data.channel });
      if (resolved.kind === "native") {
        const unavailable = this.nativeActionUnavailable(resolved);
        if (unavailable) {
          log.warn("Native reaction skipped", { accountId: data.accountId, error: unavailable });
          return;
        }
        await this.queueNativeChatAction({
          channel: resolved.provider,
          accountId: data.accountId,
          instanceId: resolved.instanceId,
          chatId: data.chatId,
          content: {
            type: "chat_action",
            actionId: "message.react",
            providerMessageId: data.messageId,
            emoji: data.emoji,
            operation: "add",
          },
        });
        log.info("Native reaction queued", { chatId: data.chatId, messageId: data.messageId, emoji: data.emoji });
        return;
      }
      if (resolved.kind !== "omni") return;
      const reactionChatId = normalizeOutboundJid(data.chatId);
      await this.omniSender.sendReaction(resolved.instanceId, reactionChatId, data.messageId, data.emoji);
      log.info("Reaction sent", { chatId: reactionChatId, messageId: data.messageId, emoji: data.emoji });
    } catch (err) {
      this.workDrain.recordFailure("reaction-send");
      log.error("Failed to send reaction", { error: err });
    }
  }

  /**
   * Subscribe to message deletion requests from session tooling.
   * Queue group: only one gateway daemon processes each delete request.
   */
  private subscribeToMessageDelete(): void {
    this.subscribe(
      "messageDelete",
      ["ravi.outbound.message.delete"],
      async (event) => {
        await this.handleMessageDeleteEvent(event.data as MessageDeleteRequest);
      },
      { queue: "ravi-gateway" },
    );
  }

  /**
   * Subscribe to message edit requests from session tooling.
   * Queue group: only one gateway daemon processes each edit request.
   */
  private subscribeToMessageEdit(): void {
    this.subscribe(
      "messageEdit",
      ["ravi.outbound.message.edit"],
      async (event) => {
        await this.handleMessageEditEvent(event.data as MessageEditRequest);
      },
      { queue: "ravi-gateway" },
    );
  }

  private async handleMessageEditEvent(data: MessageEditRequest): Promise<void> {
    const emitReply = async (payload: Record<string, unknown>) => {
      if (!data.replyTopic) return;
      await this.emitEvent(data.replyTopic, payload);
    };

    const messageId = data.messageId?.trim();
    let text: string;
    try {
      text = guardTextForChat(data.channel ?? "", data.chatId, data.text ?? "", { strict: true }).text.trim();
    } catch (error) {
      this.workDrain.recordFailure("edit-knowledge-guard");
      log.warn("Knowledge guard lookup failed; message edit refused", { channel: data.channel, error });
      const refusal = { success: false, error: errorDiagnostic(error, { operation: "knowledge_guard_edit" }).cause };
      await emitReply(refusal);
      return;
    }
    if (!messageId || !text) {
      await emitReply({
        success: false,
        error: !messageId ? "Missing message id" : "Missing edit text",
      });
      return;
    }

    const resolved = resolveOutboundAccount(data.accountId, { channel: data.channel });
    if (resolved.kind === "native") {
      const unavailable = this.nativeActionUnavailable(resolved);
      if (unavailable) {
        await emitReply({ success: false, error: unavailable });
        return;
      }
      const queued = await this.queueNativeChatAction({
        channel: resolved.provider,
        accountId: data.accountId,
        instanceId: resolved.instanceId,
        chatId: data.chatId,
        content: {
          type: "chat_action",
          actionId: "message.edit",
          ...(data.canonicalMessageId ? { canonicalMessageId: data.canonicalMessageId } : {}),
          providerMessageId: messageId,
          text,
        },
      });
      await emitReply({
        ...queued,
        messageId,
        canonicalMessageId: data.canonicalMessageId,
        target: { channel: data.channel, accountId: data.accountId, chatId: data.chatId },
      });
      return;
    }

    const instanceId = resolved.kind === "omni" ? resolved.instanceId : undefined;
    if (!instanceId) {
      await emitReply({
        success: false,
        error: NO_INSTANCE_FOR_ACCOUNT,
      });
      return;
    }

    const chatId = normalizeOutboundJid(data.chatId);
    try {
      await this.omniSender.editMessage(instanceId, chatId, messageId, text);
      let editedRecord: unknown = null;
      if (data.canonicalMessageId) {
        editedRecord = dbMarkChatMessageEdited(data.canonicalMessageId, text);
      }
      log.info("Message edited", {
        channel: data.channel,
        accountId: data.accountId,
        instanceId,
        chatId,
        messageId,
        canonicalMessageId: data.canonicalMessageId,
      });
      await emitReply({
        success: true,
        messageId,
        canonicalMessageId: data.canonicalMessageId,
        editedRecord,
        target: { channel: data.channel, accountId: data.accountId, chatId },
      });
    } catch (err) {
      this.workDrain.recordFailure("message-edit");
      await this.replyDeliveryFailure(data.replyTopic, err, {
        operation: "message_edit",
        message: "Failed to edit message",
        fields: { messageId, canonicalMessageId: data.canonicalMessageId },
      });
    }
  }

  private async handleMessageDeleteEvent(data: MessageDeleteRequest): Promise<void> {
    const emitReply = async (payload: Record<string, unknown>) => {
      if (!data.replyTopic) return;
      await this.emitEvent(data.replyTopic, payload);
    };

    const messageId = data.messageId?.trim();
    if (!messageId) {
      await emitReply({
        success: false,
        error: "Missing message id",
      });
      return;
    }

    const resolved = resolveOutboundAccount(data.accountId, { channel: data.channel });
    if (resolved.kind === "native") {
      const unavailable = this.nativeActionUnavailable(resolved);
      if (unavailable) {
        await emitReply({ success: false, error: unavailable });
        return;
      }
      const queued = await this.queueNativeChatAction({
        channel: resolved.provider,
        accountId: data.accountId,
        instanceId: resolved.instanceId,
        chatId: data.chatId,
        content: {
          type: "chat_action",
          actionId: "message.delete",
          ...(data.canonicalMessageId ? { canonicalMessageId: data.canonicalMessageId } : {}),
          providerMessageId: messageId,
        },
      });
      await emitReply({
        ...queued,
        messageId,
        canonicalMessageId: data.canonicalMessageId,
        target: { channel: data.channel, accountId: data.accountId, chatId: data.chatId },
      });
      return;
    }

    const instanceId = resolved.kind === "omni" ? resolved.instanceId : undefined;
    if (!instanceId) {
      await emitReply({
        success: false,
        error: NO_INSTANCE_FOR_ACCOUNT,
      });
      return;
    }

    const chatId = normalizeOutboundJid(data.chatId);
    try {
      await this.omniSender.deleteMessage(instanceId, chatId, messageId);
      let deletedRecord: unknown = null;
      if (data.canonicalMessageId) {
        deletedRecord = dbMarkChatMessageDeleted(data.canonicalMessageId);
      }
      log.info("Message deleted", {
        channel: data.channel,
        accountId: data.accountId,
        instanceId,
        chatId,
        messageId,
        canonicalMessageId: data.canonicalMessageId,
      });
      await emitReply({
        success: true,
        messageId,
        canonicalMessageId: data.canonicalMessageId,
        deletedRecord,
        target: { channel: data.channel, accountId: data.accountId, chatId },
      });
    } catch (err) {
      this.workDrain.recordFailure("message-delete");
      await this.replyDeliveryFailure(data.replyTopic, err, {
        operation: "message_delete",
        message: "Failed to delete message",
        fields: { messageId, canonicalMessageId: data.canonicalMessageId },
      });
    }
  }

  /**
   * Subscribe to media send events from agents.
   * Queue group: only one gateway daemon sends each media file.
   */
  private subscribeToMediaSend(): void {
    this.subscribe(
      "mediaSend",
      ["ravi.media.send"],
      async (event) => {
        await this.handleMediaSendEvent(event.data as MediaSendRequest);
      },
      { queue: "ravi-gateway" },
    );
  }

  private async handleMediaSendEvent(data: MediaSendRequest): Promise<void> {
    try {
      if (data.caption) {
        data = { ...data, caption: guardTextForChat(data.channel, data.chatId, data.caption, { strict: true }).text };
      }
      const resolved = resolveOutboundAccount(data.accountId, { channel: data.channel });
      if (resolved.kind === "native") {
        if (resolved.provider !== "slack") {
          // A native channel that owns the account sends the file through the channel runner; this used to be dropped
          // without a word.
          const queued = await enqueueNativeMedia({
            target: {
              channel: resolved.provider,
              accountId: data.accountId,
              instanceId: resolved.instanceId,
              chatId: data.chatId,
            },
            filePath: data.filePath,
            kind: data.type,
            filename: data.filename,
            ...(data.mimetype ? { mimeType: data.mimetype } : {}),
            ...(data.caption ? { caption: data.caption } : {}),
            ...(data.voiceNote ? { voiceNote: true } : {}),
          });
          const outcome = describeNativeMediaPublish(queued.publish);
          const detail = { chatId: data.chatId, type: data.type, filename: data.filename, jobId: queued.job.jobId };
          if (outcome === "queued") log.info("Native media queued", detail);
          else if (outcome === "suppressed") log.warn("Native media suppressed by outbound policy; not sent", detail);
          else log.warn("Native media saved, publication pending (the queue was unavailable)", detail);
          for (const warning of queued.warnings) log.warn("Native media warning", { ...detail, warning });
          return;
        }
        if (!resolved.credentialConfigured) return;
        await sendSlackMedia(
          {
            accountId: data.accountId,
            chatId: data.chatId,
            filePath: data.filePath,
            filename: data.filename,
            ...(data.caption ? { caption: data.caption } : {}),
          },
          { authority: { kind: "internal-service", service: "slack-delivery" } },
        );
        log.info("Native media sent", { chatId: data.chatId, type: data.type, filename: data.filename });
        return;
      }
      if (resolved.kind !== "omni") return;
      const mediaChatId = normalizeOutboundJid(data.chatId);
      await this.omniSender.sendMedia(
        resolved.instanceId,
        mediaChatId,
        data.filePath,
        data.type,
        data.filename,
        data.caption,
        data.voiceNote,
      );
      log.info("Media sent", { chatId: mediaChatId, type: data.type, filename: data.filename });
    } catch (err) {
      this.workDrain.recordFailure("media-send");
      log.error("Failed to send media", { error: err });
    }
  }

  /**
   * Subscribe to extension-playback TTS requests.
   * Queue group: only one gateway daemon should generate each audio file.
   */
  private subscribeToTts(): void {
    this.subscribe(
      "tts",
      [RAVI_TTS_TOPIC],
      async (event) => {
        const result = await handleRaviTtsRequest(
          guardKnowledgeTtsRequest(event.data, () => this.workDrain.recordFailure("tts-knowledge-guard")),
          (topic, payload) => this.emitEvent(topic, payload as Record<string, unknown>),
        );
        if (result.status === "failed") this.workDrain.recordFailure("tts-generation");
      },
      { queue: "ravi-tts" },
    );
  }

  private async handleStickerSendEvent(data: StickerSendEvent): Promise<void> {
    const resolved = resolveOutboundAccount(data.accountId, { channel: data.channel });
    if (resolved.kind === "native") {
      if (resolved.provider === "slack") {
        if (data.replyTopic) {
          await this.emitEvent(data.replyTopic, { success: false, error: "Slack does not support Ravi stickers" });
        }
        return;
      }
      // A native channel that owns the account sends the sticker through the channel runner, like any media file. It used
      // to be refused here (or dropped, with no reply topic) while the account looked connected.
      assertChannelSupportsStickers({ channelId: data.channel, channelName: data.channel });
      try {
        const queued = await enqueueNativeMedia({
          target: {
            channel: resolved.provider,
            accountId: data.accountId,
            instanceId: resolved.instanceId,
            chatId: data.chatId,
            ...(data.threadId ? { threadId: data.threadId } : {}),
          },
          filePath: data.filePath,
          kind: "sticker",
          filename: data.filename,
          mimeType: data.mimeType,
        });
        const outcome = describeNativeMediaPublish(queued.publish);
        const detail = { chatId: data.chatId, stickerId: data.stickerId, jobId: queued.job.jobId };
        if (outcome === "queued") log.info("Native sticker queued", detail);
        else if (outcome === "suppressed") log.warn("Native sticker suppressed by outbound policy; not sent", detail);
        else log.warn("Native sticker saved, publication pending (the queue was unavailable)", detail);
        if (data.replyTopic) {
          await this.emitEvent(
            data.replyTopic,
            outcome === "suppressed"
              ? { success: false, error: "The sticker was not sent: outbound policy." }
              : { success: true, queued: true, jobId: queued.job.jobId },
          );
        }
      } catch (error) {
        if (!(error instanceof OutboundMediaRouteError)) throw error;
        // A refused file (not a WebP image, too big, inside the state directory) is final for this sticker: the requester
        // is told why, with the cause kept in the diagnostic.
        await this.replyDeliveryFailure(data.replyTopic, error, {
          operation: "native_sticker_send",
          message: "Native sticker refused",
        });
      }
      return;
    }

    assertChannelSupportsStickers({
      channelId: data.channel,
      channelName: data.channel,
    });

    const stickerInstanceId = resolved.kind === "omni" ? resolved.instanceId : undefined;
    if (!stickerInstanceId) {
      if (data.replyTopic) {
        await this.emitEvent(data.replyTopic, { success: false, error: NO_INSTANCE_FOR_ACCOUNT });
      }
      return;
    }

    const stickerChatId = normalizeOutboundJid(data.chatId);
    const result = await this.omniSender.sendSticker(stickerInstanceId, stickerChatId, data.filePath);
    log.info("Sticker sent", { chatId: stickerChatId, stickerId: data.stickerId, filename: data.filename });

    if (data.replyTopic) {
      await this.emitEvent(data.replyTopic, { success: true, messageId: result.messageId });
    }
  }

  /**
   * Subscribe to sticker send events from agents.
   * Queue group: only one gateway daemon sends each sticker.
   */
  private subscribeToStickerSend(): void {
    this.subscribe(
      "stickerSend",
      ["ravi.stickers.send"],
      async (event) => {
        try {
          await this.handleStickerSendEvent(event.data as StickerSendEvent);
        } catch (err) {
          this.workDrain.recordFailure("sticker-send");
          log.error("Failed to send sticker", { error: err });
        }
      },
      { queue: "ravi-gateway" },
    );
  }

  /**
   * Subscribe to config changes for cache invalidation.
   * Fan-out intentional: all daemons must sync their own config cache.
   */
  private subscribeToConfigChanges(): void {
    this.subscribe("config", ["ravi.config.changed"], async () => {
      log.info("Runtime config change observed");
    });
  }
}

/** Knowledge egress guard on a TTS request bound to a guarded session or chat. */
export function guardKnowledgeTtsRequest(payload: unknown, onFailure?: () => void): unknown {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return payload;
  const request = payload as { text?: unknown; sessionName?: unknown; target?: unknown };
  if (typeof request.text !== "string" || !request.text) return payload;
  try {
    const target = request.target as { channel?: unknown; chatId?: unknown } | undefined;
    const guarded =
      (typeof request.sessionName === "string" ? isGuardedSession(request.sessionName) : null) ??
      (typeof target?.chatId === "string"
        ? guardedSessionForChat(typeof target.channel === "string" ? target.channel : "", target.chatId)
        : null);
    if (!guarded) return payload;
    return { ...request, text: guardTextForGuardedSession(request.text, guarded).text };
  } catch (error) {
    onFailure?.();
    log.warn("Knowledge guard on TTS request failed", { error });
    return payload;
  }
}

export function createGateway(options: GatewayOptions): Gateway {
  return new Gateway(options);
}

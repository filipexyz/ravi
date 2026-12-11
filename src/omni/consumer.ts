/**
 * Omni Consumer
 *
 * Subscribes to JetStream streams published by omni-v2 and translates
 * incoming message events into ravi session prompts.
 *
 * Replaces the channel plugin inbound subscriptions in gateway.ts.
 */

import {
  consumeOwnerClaimAtIngress,
  type OwnerClaimIngressInput,
  type OwnerClaimIngressResult,
} from "../permissions/owner-claim/ingress.js";
import { AckPolicy, DeliverPolicy, StringCodec, type JetStreamClient, type JetStreamManager } from "nats";
import { getNats, publish, nats } from "../nats.js";
import { publishSessionPrompt } from "./session-stream.js";
import {
  abortableDelay,
  INBOUND_PROMPT_NOT_QUEUED_NOTICE,
  INBOUND_PROMPT_UNCONFIRMED_NOTICE,
  InboundFailureNoticeGate,
  InboundPromptPublishError,
  publishInboundPromptWithRetry,
} from "./inbound-prompt-publish.js";
import { answersOpenPersonQuestion } from "../approval/service.js";
import {
  handleLinkingDirectMessage,
  isLinkingDirectMessage,
  type LinkingDirectMessage,
} from "../identity-link/link-dm-flow.js";
import { interceptCloudChatMessage } from "../cloud-agents/chat-routing.js";
import { isNativeOnlyProvider, nativeOwnsMessage } from "../channels/account-resolution.js";
import { isIgnoredOmniInstanceId } from "../router/omni-ignore.js";
import { observeShadowReference } from "./shadow-reference.js";

const CONSUMER_READY_TIMEOUT = 60_000; // Wait up to 60s for streams to appear
const CONSUMER_RETRY_DELAY_MS = 2_000;
const UNREGISTERED_COOLDOWN_MS = 5 * 60_000; // 5 min cooldown per instanceId
const CONSUMER_LAG_WARN_MS = 10_000;
const unregisteredCooldowns = new Map<string, number>();
import { configStore } from "../config-store.js";
import { upsertAgentPlatformIdentity } from "../contacts.js";
import { dbGetMessageMeta } from "../router/router-db.js";
import { recordPresenceTrace } from "../session-trace/channel-trace.js";
import { logger } from "../utils/logger.js";
import { isBroadcastJid } from "../utils/phone.js";
import { resolveMentionDisplayName } from "../channels/whatsapp/semantics/group-labels.js";
import { resolveRoutePeer, resolveSenderPhone, stripJid } from "../channels/whatsapp/semantics/identity.js";
import {
  buildSourceActor,
  recordInboundLedger,
  resolveEffectiveActor,
  resolveInboundChat,
} from "../channels/whatsapp/semantics/inbound-ledger.js";
import {
  extractMessageEditInfo,
  resolveEditedMessageActorMetadata,
} from "../channels/whatsapp/semantics/inbound-edit.js";
import {
  reactionDedupKey,
  reactionTimestampMs,
  recordInboundReaction,
} from "../channels/whatsapp/semantics/inbound-reaction.js";
import {
  cloudChatInterceptInput,
  grantQuoteReplyAnnouncement,
  inboundDedupKey,
  linkingDirectMessage,
} from "../channels/whatsapp/semantics/inbound-guards.js";
import { inboundAlbums, readAlbumEnvelope } from "../channels/whatsapp/semantics/inbound-album.js";
import { dispatchInbound } from "../channels/whatsapp/semantics/inbound-dispatch.js";
import type { MessageTarget } from "../runtime/message-types.js";
import type { OmniSender } from "./sender.js";
import { formatOmniGroupMembersForPrompt, resolveOmniGroupMetadata } from "./group-metadata-cache.js";
import { normalizeInboundMentionText } from "../channels/whatsapp/semantics/mentions.js";
import { TypingPresenceHeartbeat, type TypingPresenceEvent } from "./typing-presence.js";
import { fetchCachedOmniMedia, fetchOmniMedia } from "../utils/media.js";
import { firstProviderTimestampMs, timestampLikeToMs } from "../utils/provider-timestamp.js";
import type { RuntimeAbortProvenance } from "../runtime/session-dispatcher.js";

const log = logger.child("omni:consumer");
const sc = StringCodec();

export function supportsOmniReadReceipts(channelType: string): boolean {
  switch (channelType.toLowerCase()) {
    case "whatsapp":
    case "whatsapp-baileys":
    case "twilio-whatsapp":
    case "gupshup":
      return true;
    default:
      return false;
  }
}

/** Durable consumer names */
const MSG_CONSUMER = "ravi-messages";
const INSTANCE_CONSUMER = "ravi-instances";
const REACTION_CONSUMER = "ravi-reactions";

/** Stream names (must match omni's stream config) */
const MESSAGE_STREAM = "MESSAGE";
const INSTANCE_STREAM = "INSTANCE";
const REACTION_STREAM = "REACTION";

/**
 * Omni event envelope (wraps all events published to JetStream).
 */
interface OmniEvent {
  id: string;
  type: string;
  payload: unknown;
  metadata: {
    instanceId?: string;
    channelType?: string;
    personId?: string;
    source?: string;
    /** Set only by the native driver's LEGACY Omni bridge: the one event that may enter for an account its native row owns. */
    nativeBridge?: boolean;
    ingestMode?: "realtime" | "history-sync";
    pluginReceivedAt?: number | string;
    receivedAt?: number | string;
  };
  timestamp: number;
}

/** Omni message.received payload */
interface MessageReceivedPayload {
  externalId: string;
  chatId: string;
  from: string;
  content: {
    type: string;
    text?: string;
    mediaUrl?: string;
    mimeType?: string;
    localPath?: string;
    isVoiceNote?: boolean;
  };
  replyToId?: string;
  platformTimestamp?: number | string;
  rawPayload?: Record<string, unknown>;
}

/** Omni instance.qr_code payload */
interface InstanceQrCodePayload {
  instanceId: string;
  channelType: string;
  qrCode: string;
  expiresAt: number;
}

/** Omni instance.connected payload */
interface InstanceConnectedPayload {
  instanceId: string;
  channelType: string;
  profileName?: string;
  ownerIdentifier?: string;
}

/** Omni reaction.received payload */
interface ReactionReceivedPayload {
  messageId: string;
  chatId: string;
  from: string;
  emoji: string;
}

/**
 * Provider metadata that says the linked account itself sent this message.
 * It is a strong echo signal: keep the ledger row, never open a turn.
 */
function isProviderSelfEcho(rawPayload: Record<string, unknown> | undefined): boolean {
  if (!rawPayload) return false;
  const asRecord = (value: unknown): Record<string, unknown> | undefined =>
    value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  const key = asRecord(rawPayload.key);
  const messageKey = asRecord(asRecord(rawPayload.message)?.key);
  return [
    rawPayload.fromMe,
    rawPayload.isFromMe,
    key?.fromMe,
    key?.isFromMe,
    messageKey?.fromMe,
    messageKey?.isFromMe,
  ].some((value) => value === true);
}

function resolveMessageProviderTimestampMs(payload: MessageReceivedPayload, envelopeTimestamp: number): number {
  return (
    firstProviderTimestampMs(payload.platformTimestamp, payload.rawPayload?.messageTimestamp, envelopeTimestamp) ??
    Date.now()
  );
}

function resolvePluginReceivedAtMs(event: OmniEvent, payload: MessageReceivedPayload): number | null {
  return (
    timestampLikeToMs(payload.rawPayload?.pluginReceivedAt) ??
    timestampLikeToMs(payload.rawPayload?.plugin_received_at) ??
    timestampLikeToMs(payload.rawPayload?.receivedAt) ??
    timestampLikeToMs(payload.rawPayload?.received_at) ??
    timestampLikeToMs(event.metadata?.pluginReceivedAt) ??
    timestampLikeToMs(event.metadata?.receivedAt) ??
    null
  );
}

/**
 * Parse the NATS subject to get channelType and instanceId.
 * Subject format: {eventType}.{channelType}.{instanceId}
 * e.g., "message.received.whatsapp-baileys.abc-123-uuid"
 */
function parseSubject(subject: string): { channelType: string; instanceId: string } | null {
  const parts = subject.split(".");
  // minimum 4 parts: domain.action.channelType.instanceId
  if (parts.length < 4) return null;
  const channelType = parts[2];
  const instanceId = parts.slice(3).join(".");
  if (!channelType || !instanceId) return null;
  return { channelType, instanceId };
}

export class OmniConsumer {
  private running = false;
  /** Active targets for typing heartbeat: sessionName → MessageTarget */
  private activeTargets = new Map<string, MessageTarget>();
  private readonly typingPresence: TypingPresenceHeartbeat;
  /** Stored JetStreamManager for use inside consume loops */
  private jsm: JetStreamManager | null = null;
  /** Startup timestamp (ms) — messages older than this are history sync, skip them */
  private readonly startedAt = Date.now();
  /** Dedup set for recently processed event IDs (prevents double-processing) */
  private readonly processedEvents = new Set<string>();
  private readonly DEDUP_MAX = 500;
  /** Separate bounded set for inbound message redelivery (kept apart from reaction dedup). */
  private readonly processedInboundMessages = new Set<string>();
  private readonly INBOUND_DEDUP_MAX = 2_000;
  /** In-flight inbound keys: claimed before post-ledger dispatch, completed only on success/final no-turn. */
  private readonly inboundMessagesInFlight = new Map<string, number>();
  /** One failure notice per envelope and per conversation window (see InboundFailureNoticeGate). */
  private inboundFailureNotices = new InboundFailureNoticeGate();
  private readonly INBOUND_IN_FLIGHT_TTL_MS = 600_000;

  constructor(
    private sender: OmniSender,
    private omniApiUrl: string,
    private omniApiKey: string,
    private readonly options: {
      resolveGroupMetadata?: typeof resolveOmniGroupMetadata;
      formatGroupMembers?: typeof formatOmniGroupMembersForPrompt;
      isRuntimeSessionActive?: (sessionName: string) => boolean;
      abortRuntimeSession?: (sessionName: string, provenance: RuntimeAbortProvenance) => boolean;
      /** Answers a private message of a person in the `ravi link` flow; true when it took the message. */
      answerLinkingDm?: (message: LinkingDirectMessage) => Promise<boolean>;
      /** Reads an owner claim code at the first point of the inbound path (spec permissions/owner-claim). */
      consumeOwnerClaim?: (input: OwnerClaimIngressInput) => OwnerClaimIngressResult;
      /** Hands a cloud run's person's reply to the run; true when it took the message. */
      interceptCloudChat?: typeof interceptCloudChatMessage;
      /** Whether a quote-reply answers a question Ravi asked that person and still waits on. */
      answersPersonQuestion?: typeof answersOpenPersonQuestion;
    } = {},
  ) {
    this.typingPresence = new TypingPresenceHeartbeat(
      (target, active) => this.sender.sendTyping(target.instanceId, target.to, active),
      undefined,
      undefined,
      undefined,
      undefined,
      this.options.isRuntimeSessionActive,
      (event) => this.observeTypingPresence(event),
    );
  }

  private async answerLinkingDm(message: LinkingDirectMessage): Promise<boolean> {
    try {
      if (this.options.answerLinkingDm) return await this.options.answerLinkingDm(message);
      if (!isLinkingDirectMessage(message)) return false;
      return await handleLinkingDirectMessage(message);
    } catch (error) {
      log.warn("Link flow failed on a private message", { accountId: message.accountId, error });
      return false;
    }
  }

  /**
   * Start the consumer.
   *
   * Awaits until both JetStream consumers are ready to process messages
   * (i.e. streams exist and consumers are registered). Loops continue
   * running in background after start() resolves.
   */
  async start(): Promise<void> {
    log.info("Starting omni consumer...");
    this.running = true;

    const nc = getNats();
    const js = nc.jetstream();
    this.jsm = await nc.jetstreamManager();

    // Start consume loops and wait until all consumers are ready
    await Promise.all([
      this.consumeLoop(js, MESSAGE_STREAM, MSG_CONSUMER, "message.received.>", (subject, event) =>
        this.handleMessageEvent(subject, event),
      ),
      this.consumeLoop(js, INSTANCE_STREAM, INSTANCE_CONSUMER, "instance.>", (subject, event) =>
        this.handleInstanceEvent(subject, event),
      ),
      this.consumeLoop(js, REACTION_STREAM, REACTION_CONSUMER, "reaction.received.>", (subject, event) =>
        this.handleReactionEvent(subject, event),
      ),
    ]);

    log.info("Omni consumer started");
  }

  async stop(): Promise<void> {
    log.info("Stopping omni consumer...");
    this.running = false;
    await this.typingPresence.stopAll();
    this.activeTargets.clear();
    // Consume loops detect this.running === false and exit gracefully
  }

  /**
   * Ensure a durable pull consumer exists on the given stream.
   * Retries until the stream appears (omni may still be initializing).
   */
  private async ensureConsumer(
    jsm: JetStreamManager,
    stream: string,
    name: string,
    filterSubject: string,
    timeoutMs = CONSUMER_READY_TIMEOUT,
  ): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;

    while (this.running && Date.now() < deadline) {
      try {
        await jsm.streams.info(stream);
      } catch (err) {
        if (!this.running) return false;
        log.debug("JetStream stream not ready yet, retrying in 2s", { stream, name, error: err });
        await this.delay(CONSUMER_RETRY_DELAY_MS);
        continue;
      }

      // Check if consumer already exists
      try {
        await jsm.consumers.info(stream, name);
        log.debug("Consumer already exists", { stream, name });
        return true;
      } catch {
        // Not found — try to create
      }

      // Try to create the consumer
      try {
        await jsm.consumers.add(stream, {
          durable_name: name,
          filter_subject: filterSubject,
          ack_policy: AckPolicy.Explicit,
          deliver_policy: DeliverPolicy.New,
        });
        log.info("Created JetStream consumer", { stream, name, filter: filterSubject });
        return true;
      } catch (err) {
        // Stream may not exist yet (omni still initializing — retry)
        if (!this.running) return false;
        log.debug("JetStream consumer not ready yet, retrying in 2s", { stream, name, error: err });
        await this.delay(CONSUMER_RETRY_DELAY_MS);
      }
    }

    log.error("Timed out waiting for JetStream stream to appear", { stream, name });
    return false;
  }

  private async delay(ms: number): Promise<void> {
    await new Promise((r) => setTimeout(r, ms));
  }

  /** Wait between inbound publish attempts; stops early when the publish deadline aborts. */
  private inboundRetryDelay(ms: number, signal: AbortSignal): Promise<void> {
    return abortableDelay(ms, signal);
  }

  /**
   * Generic consume loop.
   *
   * Returns a Promise that resolves once the consumer is ready (first
   * consumer.consume() call succeeds). The background loop continues
   * running after the promise resolves.
   */
  private consumeLoop(
    js: JetStreamClient,
    stream: string,
    consumerName: string,
    filterSubject: string,
    handler: (subject: string, event: OmniEvent) => Promise<void>,
  ): Promise<void> {
    return new Promise<void>((resolveReady) => {
      let notifiedReady = false;

      const markReady = () => {
        if (!notifiedReady) {
          notifiedReady = true;
          resolveReady();
        }
      };

      // Fallback: unblock start() after timeout even if streams never appear.
      // The loop continues retrying in the background.
      const readyFallback = setTimeout(() => {
        if (!notifiedReady) {
          log.warn("Consumer ready timeout — unblocking start(), will keep retrying in background", { stream });
          markReady();
        }
      }, CONSUMER_READY_TIMEOUT);

      (async () => {
        while (this.running) {
          try {
            // Ensure consumer exists (retries until stream is available)
            if (this.jsm) {
              const ready = await this.ensureConsumer(this.jsm, stream, consumerName, filterSubject);
              if (!ready) {
                if (!this.running) break;
                continue;
              }
            }
            if (!this.running) break;

            const consumer = await js.consumers.get(stream, consumerName);
            const messages = await consumer.consume();
            clearTimeout(readyFallback);
            markReady(); // Consumer is active — unblock start()

            for await (const msg of messages) {
              if (!this.running) {
                msg.nak();
                break;
              }
              try {
                const raw = sc.decode(msg.data);
                const event = JSON.parse(raw) as OmniEvent;
                // Ack immediately so the consume loop is never blocked by slow
                // handlers (e.g. HTTP timeouts to omni sender). Handlers are
                // fire-and-forget — errors are logged but don't stall the stream.
                msg.ack();
                handler(msg.subject, event).catch((err) => {
                  log.error("Error handling event", { stream, subject: msg.subject, error: err });
                });
              } catch (err) {
                log.error("Error parsing event", { stream, subject: msg.subject, error: err });
                msg.nak();
              }
            }
          } catch (err) {
            if (!this.running) break;
            if (this.isJetStreamBootstrapError(err)) {
              log.warn("Consume loop waiting for JetStream bootstrap, retrying in 2s", {
                stream,
                consumerName,
                error: err,
              });
            } else {
              log.error("Consume loop error, restarting in 2s", { stream, consumerName, error: err });
            }
            await this.delay(CONSUMER_RETRY_DELAY_MS);
          }
        }

        clearTimeout(readyFallback);
        markReady(); // Unblock start() even on clean exit without connecting
      })();
    });
  }

  private isJetStreamBootstrapError(err: unknown): boolean {
    const message = err instanceof Error ? err.message.toLowerCase() : String(err).toLowerCase();
    return message.includes("stream not found") || message.includes("consumer not found");
  }

  /** Remember a processed event key with bounded retention. */
  private rememberProcessedEvent(key: string): void {
    this.processedEvents.add(key);
    while (this.processedEvents.size > this.DEDUP_MAX) {
      const first = this.processedEvents.values().next().value;
      if (first === undefined) break;
      this.processedEvents.delete(first);
    }
  }

  /** Remember an already-dispatched inbound message with bounded retention. */
  private rememberProcessedInboundMessage(key: string): void {
    this.processedInboundMessages.add(key);
    while (this.processedInboundMessages.size > this.INBOUND_DEDUP_MAX) {
      const first = this.processedInboundMessages.values().next().value;
      if (first === undefined) break;
      this.processedInboundMessages.delete(first);
    }
  }

  /**
   * Claim an inbound key before post-ledger work. Completed keys stay claimed;
   * concurrent copies see the in-flight entry; stale entries expire so an
   * interrupted handler never blocks a legitimate retry forever.
   */
  private claimInboundMessage(key: string): boolean {
    const now = Date.now();
    for (const [candidate, claimedAt] of this.inboundMessagesInFlight) {
      if (now - claimedAt > this.INBOUND_IN_FLIGHT_TTL_MS) this.inboundMessagesInFlight.delete(candidate);
    }
    if (this.processedInboundMessages.has(key) || this.inboundMessagesInFlight.has(key)) return false;
    this.inboundMessagesInFlight.set(key, now);
    return true;
  }

  /** The inbound reached a terminal outcome (a turn or an intentional no-turn). */
  private completeInboundMessage(key: string | undefined): void {
    if (!key) return;
    this.inboundMessagesInFlight.delete(key);
    this.rememberProcessedInboundMessage(key);
  }

  /**
   * The inbound did not reach a terminal outcome: a provider redelivery of the same message may dispatch it again.
   * The consume loop acks on receipt, so nothing in Ravi redelivers it.
   */
  private releaseInboundMessage(key: string | undefined): void {
    if (!key) return;
    this.inboundMessagesInFlight.delete(key);
  }

  /**
   * Handle message.received event from omni.
   */
  private logQuoteReplyEmitFailure(error: unknown): void {
    log.warn("Could not announce a quote-reply", { error: error instanceof Error ? error.message : String(error) });
  }

  private async handleMessageEvent(subject: string, event: OmniEvent): Promise<void> {
    if (event.type !== "message.received") return;

    const parsed = parseSubject(subject);
    if (!parsed) {
      log.warn("Could not parse subject", { subject });
      return;
    }

    const { channelType, instanceId } = parsed;
    let payload = event.payload as MessageReceivedPayload;

    // Skip reaction messages — these are handled by the REACTION stream consumer
    if (payload.content.type === "reaction") return;

    // A deletion ("Message deleted by sender") is a notice about an earlier
    // message, not a new conversation turn. Publishing it as a prompt woke the
    // agent for nothing and, with a saved provider change pending, retired the
    // turn that was still working (xone-setup, 23/11).
    if (payload.content.type === "delete") {
      log.debug("Skipping deletion notice: not a conversation turn", { subject });
      return;
    }

    // A WhatsApp album arrives as an envelope (`albumMessage`, no media) and then one media message per item. The
    // envelope is not a turn: the gateway forwards it as "Unknown message type: albumMessage", which woke the agent to
    // say nothing had arrived before the photos came (health, 01/12). The native driver drops it too. Remember the
    // expected count so each item can say it belongs to the album.
    if (channelType.replace(/-baileys$/, "") === "whatsapp") {
      const albumEnvelope = readAlbumEnvelope(
        payload.rawPayload as Record<string, unknown> | undefined,
        payload.content,
      );
      if (albumEnvelope) {
        if (payload.externalId) inboundAlbums.recordEnvelope(payload.chatId, payload.externalId, albumEnvelope);
        log.debug("Skipping album envelope: its items arrive as their own messages", {
          subject,
          expectedImages: albumEnvelope.expectedImages,
          expectedVideos: albumEnvelope.expectedVideos,
        });
        return;
      }
    }

    // WhatsApp Status and broadcast-list feeds are not conversations. Treating
    // their shared chat id as a DM makes different authors repeatedly
    // canonicalize the same chat into their own contact history. Besides mixing
    // unrelated histories, that merge is synchronous and can starve daemon
    // heartbeats. Filter before any chat/contact persistence as defense in depth
    // even when the channel plugin emits a broadcast event.
    if (channelType.replace(/-baileys$/, "") === "whatsapp" && isBroadcastJid(payload.chatId)) {
      log.debug("Ignoring WhatsApp broadcast feed", {
        instanceId,
        broadcastKind: payload.chatId.toLowerCase() === "status@broadcast" ? "status" : "broadcast",
      });
      return;
    }

    const handlerStartedAt = Date.now();
    const pluginReceivedAtMs = resolvePluginReceivedAtMs(event, payload);
    const consumerLagMs = pluginReceivedAtMs === null ? null : Math.max(0, handlerStartedAt - pluginReceivedAtMs);
    if (
      consumerLagMs !== null &&
      consumerLagMs >= CONSUMER_LAG_WARN_MS &&
      event.metadata?.ingestMode !== "history-sync"
    ) {
      log.warn("Omni consumer lag detected", {
        eventId: event.id,
        subject,
        consumerLagMs,
        pluginReceivedAtMs,
        handlerStartedAt,
      });
    }

    // Provider timestamps are the source of truth for message ordering.
    // History-sync batches can share one envelope timestamp while each message
    // carries its original platform timestamp in the payload.
    const msgTs = resolveMessageProviderTimestampMs(payload, event.timestamp);
    // History-sync/old messages must still feed the durable chat/contact ledger.
    // They are suppressed only before route/runtime dispatch to avoid replaying prompts.
    const suppressRuntimeReplay = event.metadata?.ingestMode === "history-sync" || msgTs < this.startedAt - 5_000;

    // Derive phone and group status from JIDs
    const rawPayload = payload.rawPayload as Record<string, unknown> | undefined;
    // The provider telling us the linked account sent this is a strong echo
    // signal. It must not depend on us resolving the agent identity first.
    const providerSelfEcho = isProviderSelfEcho(rawPayload);
    let editInfo = extractMessageEditInfo(payload, rawPayload);
    // The text as the event carried it: the shadow comparison hashes it before the mention rewrite below.
    const referenceText = payload.content?.text;
    const normalizedMentionText = normalizeInboundMentionText({
      text: editInfo?.newText ?? payload.content?.text,
      rawPayload,
      resolveName: (id) => resolveMentionDisplayName(id),
    });
    if (
      normalizedMentionText.text !== undefined &&
      normalizedMentionText.text !== (editInfo?.newText ?? payload.content?.text)
    ) {
      payload = { ...payload, content: { ...payload.content, text: normalizedMentionText.text } };
      if (editInfo) editInfo = { ...editInfo, newText: normalizedMentionText.text };
    }
    // isDm: Slack uses lowercase "isDm", Discord/Telegram use "isDM"
    const rawIsDm = rawPayload?.isDm ?? rawPayload?.isDM;
    // rawPayload.isGroup: Telegram sets this explicitly
    const rawIsGroup = rawPayload?.isGroup;
    const isGroup =
      payload.chatId.endsWith("@g.us") ||
      rawIsGroup === true ||
      (rawIsDm === false && (channelType === "slack" || channelType === "discord"));
    const senderPhone = stripJid(payload.from);
    const resolvedSenderPhone = resolveSenderPhone(rawPayload, senderPhone);
    const chatJid = payload.chatId;
    const inboundChannel = channelType.replace(/-baileys$/, "");
    const { routePhone, routePhoneAliases } = resolveRoutePeer({
      isGroup,
      channel: inboundChannel,
      from: payload.from,
      chatJid,
      rawPayload,
      senderPhone,
      resolvedSenderPhone,
    });

    // Channel detection: Slack/Discord non-DM channels use "channel" peerKind.
    // accountId is still included in the session key for full isolation.
    const isNonDmChannel = rawIsDm === false && (channelType === "slack" || channelType === "discord");
    const peerKind = isNonDmChannel ? ("channel" as const) : undefined;
    // Resolve instanceId (UUID) → account name (e.g., "main") for route matching
    const routerConfig = configStore.getConfig();
    const effectiveAccountId = routerConfig.instanceToAccount[instanceId];
    if (!effectiveAccountId) {
      if (isIgnoredOmniInstanceId(routerConfig.ignoredOmniInstanceIds, instanceId)) {
        log.debug("Ignoring unknown omni instanceId configured in ravi", { instanceId, channelType });
        return;
      }

      log.warn("Unknown instanceId — not registered in ravi, skipping", { instanceId, channelType });
      const now = Date.now();
      const lastEmit = unregisteredCooldowns.get(instanceId) ?? 0;
      if (now - lastEmit >= UNREGISTERED_COOLDOWN_MS) {
        unregisteredCooldowns.set(instanceId, now);
        publish("ravi.instances.unregistered", {
          instanceId,
          channelType,
          subject,
          from: senderPhone,
          chatId: chatJid,
          isGroup,
          contentType: payload.content?.type,
          timestamp: event.timestamp,
        }).catch(() => {});
      }
      return;
    }
    // A registered account whose native channel row is `active` is delivered by the native driver: this path only
    // discards the messages the native channel owns, decided by the message's own instant against the instant the mode
    // last changed (`nativeOwnsMessage`), the same rule the native driver applies, so a message has one owner across the
    // switch. (`omni.ignoreInstanceIds` cannot do this: it is read only for an unmapped instance, above.)
    // The native driver's LEGACY bridge hands its own messages back through this path (until the neutral dispatcher exists),
    // flagged `metadata.nativeBridge === true`: those are not discarded. Any other event of the account still is.
    if (
      event.metadata?.nativeBridge !== true &&
      !isNativeOnlyProvider(channelType) &&
      nativeOwnsMessage(routerConfig, channelType, effectiveAccountId, msgTs)
    ) {
      log.debug("Ignoring omni event: account owned by its native channel", {
        instanceId,
        accountId: effectiveAccountId,
        channelType,
      });
      return;
    }
    // An account whose native row is in `shadow` is still delivered by this path; the native driver only observes it.
    // Record what this path saw, for `ravi channels shadow-report`. It never changes what happens next.
    if (event.metadata?.nativeBridge !== true) {
      observeShadowReference({
        config: routerConfig,
        channelType,
        accountId: effectiveAccountId,
        externalId: payload.externalId,
        routePhone,
        senderId: resolvedSenderPhone || senderPhone,
        from: payload.from,
        isGroup,
        contentType: payload.content?.type ?? "",
        text: referenceText,
        replyToId: payload.replyToId,
        fromMe: providerSelfEcho,
        history: event.metadata?.ingestMode === "history-sync",
        isEdit: editInfo !== null,
      });
    }
    const instanceConfig = routerConfig.instances?.[effectiveAccountId];
    if (instanceConfig?.enabled === false) {
      log.info("Instance disabled in ravi, ignoring inbound", {
        instanceId,
        accountId: effectiveAccountId,
        channelType,
      });
      return;
    }

    // Thread detection:
    // - Slack: isThreadReply + threadTs
    // - Discord: isThread + threadId (in rawPayload)
    // - Telegram: threadId (set directly when is_topic_message === true)
    let threadId: string | undefined;
    if (rawPayload?.isThreadReply === true && rawPayload.threadTs) {
      threadId = String(rawPayload.threadTs);
    } else if (rawPayload?.isThread === true && rawPayload.threadId) {
      threadId = String(rawPayload.threadId);
    } else if (rawPayload?.threadId) {
      threadId = String(rawPayload.threadId);
    }

    log.debug("Message received", {
      instanceId,
      channelType,
      from: senderPhone,
      chatId: chatJid,
      isGroup,
      ...(peerKind ? { peerKind } : {}),
      ...(threadId ? { threadId } : {}),
    });

    // Normalize for stable session keys:
    // - Strip channel implementation suffix (whatsapp-baileys → whatsapp)
    // - Strip JID domain suffixes (@g.us, @s.whatsapp.net)
    const sessionChannel = channelType.replace(/-baileys$/, "");
    const sessionGroupId = isGroup ? chatJid.replace(/@.*$/, "") : undefined;
    const normalizedSenderId = resolvedSenderPhone || senderPhone;
    const provenance = {
      source: "omni.message.received",
      eventId: event.id,
      subject,
      channelType,
      ingestMode: event.metadata?.ingestMode ?? null,
    };
    const { canonicalChat, senderPlatformIdentity, senderContact } = resolveInboundChat({
      channel: sessionChannel,
      instanceId,
      accountId: effectiveAccountId,
      chatJid,
      threadId,
      isGroup,
      isNonDmChannel,
      from: payload.from,
      externalId: payload.externalId,
      rawPayload,
      senderPhone,
      resolvedSenderPhone,
      normalizedSenderId,
      providerSelfEcho,
      msgTs,
      provenance,
      intakeMode: instanceConfig?.contactIntakeMode ?? "off",
      defaultContactTags: instanceConfig?.defaultContactTags ?? null,
    });

    const { actorType, actorAgentId, sourceActorMetadata } = buildSourceActor({
      canonicalChatId: canonicalChat.id,
      providerSelfEcho,
      senderPlatformIdentity,
      senderContact,
      senderPhone,
      normalizedSenderId,
      instanceId,
      accountId: effectiveAccountId,
      provenance,
    });
    const editOriginalMessageMeta = editInfo ? dbGetMessageMeta(editInfo.editedMessageId) : null;
    const effectiveActorMetadata = resolveEditedMessageActorMetadata(sourceActorMetadata, editOriginalMessageMeta);
    const {
      actorType: effectiveActorType,
      actorAgentId: effectiveActorAgentId,
      contactId: effectiveContactId,
      platformIdentityId: effectivePlatformIdentityId,
      rawSenderId: effectiveRawSenderId,
      normalizedSenderId: effectiveNormalizedSenderId,
    } = resolveEffectiveActor({
      effectiveActorMetadata,
      actorType,
      actorAgentId,
      senderContact,
      senderPlatformIdentity,
      senderPhone,
      normalizedSenderId,
    });
    recordInboundLedger({
      canonicalChatId: canonicalChat.id,
      channel: sessionChannel,
      instanceId,
      accountId: effectiveAccountId,
      chatJid,
      isGroup,
      from: payload.from,
      externalId: payload.externalId,
      content: payload.content,
      replyToId: payload.replyToId,
      editInfo,
      editOriginalMessageMessageId: editOriginalMessageMeta?.messageId ?? null,
      rawPayload,
      resolvedSenderPhone,
      actor: {
        actorType: effectiveActorType,
        actorAgentId: effectiveActorAgentId,
        contactId: effectiveContactId,
        platformIdentityId: effectivePlatformIdentityId,
        rawSenderId: effectiveRawSenderId,
        normalizedSenderId: effectiveNormalizedSenderId,
      },
      msgTs,
      provenance,
    });

    if (suppressRuntimeReplay) {
      log.debug("Historical inbound captured without runtime replay", {
        instanceId,
        accountId: effectiveAccountId,
        channelType,
        chatId: chatJid,
        canonicalChatId: canonicalChat.id,
        externalId: payload.externalId,
        msgTs,
        startedAt: this.startedAt,
        ingestMode: event.metadata?.ingestMode ?? null,
      });
      return;
    }

    // Provider redelivery (JetStream retry on a producer, or the same provider
    // message id arriving twice) must not open a second turn. The ledger above
    // is idempotent on `providerMessageId`; edits keep their own event ids and
    // bypass this guard.
    const dedupKey = inboundDedupKey({
      instanceId,
      chatJid,
      externalId: payload.externalId,
      isEdit: Boolean(editInfo),
    });
    if (dedupKey) {
      if (!this.claimInboundMessage(dedupKey)) {
        log.debug("Inbound message already dispatched; skipping duplicate turn", {
          instanceId,
          accountId: effectiveAccountId,
          chatId: chatJid,
          externalId: payload.externalId,
          canonicalChatId: canonicalChat.id,
        });
        return;
      }
    }

    const quoteReplyAnnouncement = grantQuoteReplyAnnouncement({
      replyToId: payload.replyToId,
      text: payload.content.text,
      providerSelfEcho,
      actorType: effectiveActorType,
      senderPhone,
      from: payload.from,
      instanceId,
      accountId: effectiveAccountId,
    });
    const announcedQuoteReply = quoteReplyAnnouncement !== null;
    if (quoteReplyAnnouncement) {
      nats
        .emit("ravi.inbound.reply", quoteReplyAnnouncement)
        .catch((error: unknown) => this.logQuoteReplyEmitFailure(error));
    }

    // The owner claim first, before the link flow, the cloud chat, the route, the DM policy and the owner guard: a DM
    // any of those would hold still reaches the code. Only a direct message (not an edit) from a person: an echo of
    // this account's own send, or an identity of an agent, never becomes the owner.
    const ownerClaim = (this.options.consumeOwnerClaim ?? consumeOwnerClaimAtIngress)({
      text: payload.content.text ?? "",
      isDirectMessage: !isGroup,
      verifiedHumanSender:
        !providerSelfEcho && !editInfo && effectiveActorType !== "agent" && payload.content.type === "text",
      sender: {
        channel: sessionChannel,
        senderId: senderPhone,
        senderAliases: [
          ...new Set(
            [effectiveRawSenderId, effectiveNormalizedSenderId, resolvedSenderPhone, payload.from].filter(
              (value): value is string => Boolean(value) && value !== senderPhone,
            ),
          ),
        ],
        accountId: effectiveAccountId,
        instanceId,
      },
    });
    if (ownerClaim.handled) {
      try {
        await this.sender.send(instanceId, chatJid, ownerClaim.reply);
      } catch (error) {
        // The claim is already decided; a reply that did not go out never holds the message.
        log.warn("Owner claim reply did not go out", {
          instanceId,
          error: error instanceof Error ? error.name : "unknown",
        });
      }
      this.completeInboundMessage(dedupKey);
      return;
    }

    const linkingDm = linkingDirectMessage({
      channel: sessionChannel,
      isGroup,
      threadId,
      isEdit: Boolean(editInfo),
      actorType: effectiveActorType,
      contactId: effectiveContactId,
      accountId: effectiveAccountId,
      chatJid,
      routePattern: routePhone,
      platformUserId: effectiveRawSenderId,
      platformIdentityId: effectivePlatformIdentityId,
      rawPayload,
    });
    if (linkingDm && (await this.answerLinkingDm(linkingDm))) {
      log.info("Private message answered by the link flow", {
        accountId: effectiveAccountId,
        canonicalChatId: canonicalChat.id,
      });
      this.completeInboundMessage(dedupKey);
      return;
    }

    const cloudChatInput = cloudChatInterceptInput({
      channel: sessionChannel,
      accountId: effectiveAccountId,
      instanceId,
      chatJid,
      isGroup,
      isEdit: Boolean(editInfo),
      actorType: effectiveActorType,
      contactId: effectiveContactId,
      text: payload.content.text,
      replyToId: payload.replyToId,
    });
    if (
      cloudChatInput &&
      (await (this.options.interceptCloudChat ?? interceptCloudChatMessage)(cloudChatInput, (text) =>
        this.sender.send(instanceId, chatJid, text),
      ))
    ) {
      this.completeInboundMessage(dedupKey);
      return;
    }

    const dispatch = await dispatchInbound(
      {
        routerConfig,
        event: { id: event.id, subject, type: event.type, timestamp: event.timestamp },
        channelType,
        instanceId,
        sessionChannel,
        effectiveAccountId,
        chatJid,
        canonicalChatId: canonicalChat.id,
        isGroup,
        sessionGroupId,
        threadId,
        peerKind,
        routePhone,
        routePhoneAliases,
        senderPhone,
        resolvedSenderPhone,
        externalId: payload.externalId,
        rawPayload,
        msgTs,
        providerSelfEcho,
        actor: {
          metadata: effectiveActorMetadata,
          type: effectiveActorType,
          agentId: effectiveActorAgentId,
          contactId: effectiveContactId,
          platformIdentityId: effectivePlatformIdentityId,
          rawSenderId: effectiveRawSenderId,
          normalizedSenderId: effectiveNormalizedSenderId,
        },
        editedMessageId: editInfo && editOriginalMessageMeta ? editOriginalMessageMeta.messageId : null,
        timing: { pluginReceivedAtMs, handlerStartedAt, consumerLagMs },
        message: payload,
        editInfo,
        quoteReplyAnnounced: announcedQuoteReply,
      },
      {
        resolveGroupMetadata: (groupInput) =>
          (this.options.resolveGroupMetadata ?? resolveOmniGroupMetadata)({
            omniApiUrl: this.omniApiUrl,
            omniApiKey: this.omniApiKey,
            ...groupInput,
          }),
        formatGroupMembers: (metadata) =>
          (this.options.formatGroupMembers ?? formatOmniGroupMembersForPrompt)(metadata),
        loadMedia: ({ instanceId: mediaInstanceId, chatId, externalId, mediaUrl, maxBytes, mimeType }) =>
          mediaUrl?.startsWith("http")
            ? fetchCachedOmniMedia(
                { instanceId: mediaInstanceId, chatExternalId: chatId, externalId },
                this.omniApiUrl,
                this.omniApiKey,
                maxBytes,
                mimeType,
              ).then(
                (cached) => cached ?? fetchOmniMedia(mediaUrl, this.omniApiUrl, this.omniApiKey, maxBytes, mimeType),
              )
            : fetchOmniMedia(mediaUrl as string, this.omniApiUrl, this.omniApiKey, maxBytes, mimeType),
        sendText: async (chatId, text) => {
          await this.sender.send(instanceId, chatId, text);
        },
        abortRuntimeSession: (sessionName, provenance) =>
          this.options.abortRuntimeSession?.(sessionName, provenance) ?? false,
        answersPersonQuestion: (reply) => (this.options.answersPersonQuestion ?? answersOpenPersonQuestion)(reply),
      },
    );

    switch (dispatch.kind) {
      case "pending":
      case "ignored":
        // Held for review, stopped by a gate or answered as a `/slash` command: a terminal outcome.
        this.completeInboundMessage(dedupKey);
        return;
      case "failed":
        this.releaseInboundMessage(dedupKey);
        if (dispatch.reason === "message_meta_save_failed") throw dispatch.error;
        return;
      case "publish":
        break;
    }

    if (dispatch.delivery === "sentinel") {
      // Sentinel: observe silently, no typing indicator, no source
      let sentinelPublished = false;
      try {
        await publishSessionPrompt(dispatch.session.name, dispatch.payload);
        sentinelPublished = true;
      } catch (err) {
        log.error("Failed to publish sentinel prompt", err);
      }
      if (sentinelPublished) this.completeInboundMessage(dedupKey);
      else this.releaseInboundMessage(dedupKey);
      return;
    }

    const sessionName = dispatch.session.name;
    const skipTurn = dispatch.payload._skipTurn === true;

    // Emit inbound reply event when message is a quote-reply (for approval/poll resolution)
    if (dispatch.replyAnnouncement) {
      nats
        .emit("ravi.inbound.reply", dispatch.replyAnnouncement)
        .catch((error: unknown) => this.logQuoteReplyEmitFailure(error));
    }

    if (!skipTurn && dispatch.source) {
      await this.activateTarget(sessionName, dispatch.source, instanceId, chatJid);
    }

    // Read receipts are real only on WhatsApp-compatible channels. Slack,
    // Discord, and Telegram either do not expose a bot read receipt or only
    // expose a token-local cursor, so avoid calling Omni's receipt endpoint.
    if (payload.externalId && supportsOmniReadReceipts(channelType)) {
      this.sender.markRead(instanceId, chatJid, [payload.externalId]).catch(() => {});
    }

    try {
      await publishInboundPromptWithRetry({
        publish: (options) => publishSessionPrompt(sessionName, dispatch.payload, options),
        delay: (ms, signal) => this.inboundRetryDelay(ms, signal),
        onRetry: (attempt, error, waitMs) =>
          log.warn("Prompt stream refused an inbound message before writing; retrying", {
            sessionName,
            instanceId,
            attempt,
            phase: error.phase,
            waitMs,
          }),
      });
      this.completeInboundMessage(dedupKey);
    } catch (err) {
      log.error("Failed to publish prompt", err);
      const notQueued = err instanceof InboundPromptPublishError && err.outcome === "notQueued";
      if (!skipTurn) {
        await this.clearActiveTarget(sessionName);
      }
      // Proven not queued: a provider redelivery may dispatch it again. Otherwise the prompt may be in the stream,
      // so a redelivery must not open it a second time.
      if (notQueued) this.releaseInboundMessage(dedupKey);
      else this.completeInboundMessage(dedupKey);
      // The JetStream event was acked on receipt, so nothing in Ravi redelivers this message: tell the conversation
      // what is known instead of leaving it silent.
      if (!skipTurn && dispatch.source) {
        const threadId = dispatch.source.threadId;
        const notify = this.inboundFailureNotices.claim({
          envelopeKey: `${instanceId}:${event.id}`,
          conversationKey: `${instanceId}:${chatJid}:${threadId ?? ""}`,
        });
        if (notify) {
          const notice = notQueued ? INBOUND_PROMPT_NOT_QUEUED_NOTICE : INBOUND_PROMPT_UNCONFIRMED_NOTICE;
          try {
            await this.sender.send(instanceId, chatJid, notice, threadId);
          } catch (noticeError) {
            log.warn("Could not tell the chat that its message was not handled", {
              sessionName,
              instanceId,
              error: noticeError,
            });
          }
        }
      }
    }
  }

  /**
   * Handle instance.* events from omni (QR code, connected, etc.)
   */
  private async handleInstanceEvent(subject: string, event: OmniEvent): Promise<void> {
    const parts = subject.split(".");
    const eventType = `${parts[0]}.${parts[1]}`; // e.g., "instance.qr_code"

    if (eventType === "instance.qr_code") {
      const payload = event.payload as InstanceQrCodePayload;
      // Relay QR code to any waiting CLI subscriber
      const relayTopic = `ravi.whatsapp.qr.${payload.instanceId}`;
      await nats.emit(relayTopic, {
        type: "qr",
        instanceId: payload.instanceId,
        qr: payload.qrCode,
        channelType: payload.channelType,
      });
      log.debug("QR code relayed", { instanceId: payload.instanceId });
    } else if (eventType === "instance.connected") {
      const payload = event.payload as InstanceConnectedPayload;
      this.registerAgentPlatformIdentity(payload);
      const relayTopic = `ravi.whatsapp.connected.${payload.instanceId}`;
      await nats.emit(relayTopic, {
        type: "connected",
        instanceId: payload.instanceId,
        channelType: payload.channelType,
        profileName: payload.profileName,
        ownerIdentifier: payload.ownerIdentifier,
      });
      log.info("Instance connected", {
        instanceId: payload.instanceId,
        channelType: payload.channelType,
        profileName: payload.profileName,
      });
    }
  }

  private registerAgentPlatformIdentity(payload: InstanceConnectedPayload): void {
    const routerConfig = configStore.getConfig();
    const accountId = routerConfig.instanceToAccount[payload.instanceId];
    const agentId = accountId
      ? (routerConfig.instances?.[accountId]?.agent ?? routerConfig.accountAgents?.[accountId])
      : undefined;
    if (!agentId || !payload.ownerIdentifier) return;

    try {
      upsertAgentPlatformIdentity({
        agentId,
        channel: payload.channelType,
        instanceId: payload.instanceId,
        platformUserId: payload.ownerIdentifier,
        platformDisplayName: payload.profileName ?? null,
        profileData: {
          source: "omni.instance.connected",
          instanceId: payload.instanceId,
          channelType: payload.channelType,
          accountId,
          profileName: payload.profileName ?? null,
          ownerIdentifier: payload.ownerIdentifier,
        },
        linkedBy: "auto",
        linkReason: "omni_instance_connected",
      });
    } catch (error) {
      log.warn("Failed to register agent platform identity", {
        instanceId: payload.instanceId,
        channelType: payload.channelType,
        accountId,
        agentId,
        error,
      });
    }
  }

  /**
   * Handle reaction.received events from omni.
   * Persists the reaction as a durable chat_messages ledger entry and emits
   * ravi.inbound.reaction for approval/poll/trigger resolution.
   */
  private async handleReactionEvent(subject: string, event: OmniEvent): Promise<void> {
    if (event.type !== "reaction.received") return;

    // Skip old reactions (before this daemon started)
    const reactionTs = reactionTimestampMs(event.timestamp);
    if (reactionTs < this.startedAt - 5_000) return;

    const payload = event.payload as ReactionReceivedPayload;
    const senderId = stripJid(payload.from);

    // Dedup: omni publishes duplicate events with different IDs for the same reaction
    const dedupKey = reactionDedupKey(payload.messageId, payload.emoji, senderId);
    if (this.processedEvents.has(dedupKey)) return;
    this.rememberProcessedEvent(dedupKey);

    log.info("Reaction received", {
      messageId: payload.messageId,
      emoji: payload.emoji,
      senderId,
      chatId: payload.chatId,
    });

    // --- Durable accounting (spec: channels/chats/reactions) ---
    // Persist the reaction as a chat_messages row with message_type = "reaction".
    // The deterministic provider_message_id guarantees idempotency via the DB
    // unique constraint, independent of the in-memory dedup set above.
    this.persistReactionAccounting(subject, event, payload, senderId, reactionTs);

    await nats.emit("ravi.inbound.reaction", {
      targetMessageId: payload.messageId,
      emoji: payload.emoji,
      senderId,
    });
  }

  /**
   * Persist a reaction as a durable chat_messages ledger entry.
   * Best-effort: logs warnings on resolution failures but never blocks
   * the ravi.inbound.reaction emission.
   */
  private persistReactionAccounting(
    subject: string,
    event: OmniEvent,
    payload: ReactionReceivedPayload,
    senderId: string,
    reactionTs: number,
  ): void {
    try {
      const parsed = parseSubject(subject);
      if (!parsed) {
        log.debug("Reaction accounting skipped: could not parse subject", { subject });
        return;
      }
      const { channelType, instanceId } = parsed;
      const sessionChannel = channelType.replace(/-baileys$/, "");

      const routerConfig = configStore.getConfig();
      const effectiveAccountId = routerConfig.instanceToAccount[instanceId];
      if (!effectiveAccountId) {
        log.debug("Reaction accounting skipped: unknown instanceId", { instanceId, channelType });
        return;
      }

      recordInboundReaction({
        channel: sessionChannel,
        instanceId,
        accountId: effectiveAccountId,
        chatId: payload.chatId,
        from: payload.from,
        senderId,
        messageId: payload.messageId,
        emoji: payload.emoji,
        reactionTs,
        provenance: { source: "omni.reaction.received", eventId: event.id, subject, channelType },
      });
    } catch (err) {
      log.warn("Reaction accounting failed", {
        messageId: payload.messageId,
        emoji: payload.emoji,
        senderId,
        error: err,
      });
    }
  }

  /**
   * Get active target for a session (used by gateway for typing heartbeat).
   */
  getActiveTarget(sessionName: string): MessageTarget | undefined {
    return this.activeTargets.get(sessionName);
  }

  async renewActiveTarget(sessionName: string): Promise<boolean> {
    return this.typingPresence.renew(sessionName);
  }

  private observeTypingPresence(event: TypingPresenceEvent): void {
    const activeTarget =
      this.activeTargets.get(event.sessionName) ??
      ({
        channel: "whatsapp",
        accountId: event.target.instanceId,
        instanceId: event.target.instanceId,
        chatId: event.target.to,
      } satisfies MessageTarget);
    const status = event.status === "failed" ? "failed" : event.active ? "active" : "inactive";
    const payload = {
      sessionName: event.sessionName,
      active: event.active,
      status,
      reason: event.reason,
      source: "omni.consumer.typing-heartbeat",
      target: {
        channel: activeTarget.channel,
        accountId: activeTarget.accountId,
        instanceId: activeTarget.instanceId ?? event.target.instanceId,
        chatId: activeTarget.chatId,
        threadId: activeTarget.threadId,
      },
      transportTarget: event.target,
      timestamp: event.timestamp,
      ...(event.error ? { error: event.error } : {}),
    };

    nats.emit("ravi.presence.typing", payload).catch((error) => {
      log.debug("Failed to emit typing presence event", { sessionName: event.sessionName, error });
    });

    try {
      recordPresenceTrace({
        sessionName: event.sessionName,
        status,
        reason: event.reason,
        target: activeTarget,
        timestamp: event.timestamp,
        error: event.error,
        payloadJson: payload,
      });
    } catch (error) {
      log.debug("Failed to record typing presence trace", { sessionName: event.sessionName, error });
    }
  }

  private async activateTarget(
    sessionName: string,
    source: MessageTarget,
    instanceId: string,
    chatJid: string,
  ): Promise<void> {
    this.activeTargets.set(sessionName, source);
    // Do not hold the inbound message on the typing indicator: a slow Omni
    // presence call must never delay or block dispatch to the agent.
    void this.typingPresence.start(sessionName, { instanceId, to: chatJid });
  }

  /**
   * Clear active target (called when response is sent).
   */
  async clearActiveTarget(sessionName: string): Promise<void> {
    this.activeTargets.delete(sessionName);
    await this.typingPresence.stop(sessionName);
  }
}

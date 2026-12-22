import {
  consumeOwnerClaimAtIngress,
  type OwnerClaimIngressInput,
  type OwnerClaimIngressResult,
} from "../../permissions/owner-claim/ingress.js";
import { z } from "zod";
import type { ContactIntakeMode } from "../../contacts.js";
import { interceptCloudChatMessage } from "../../cloud-agents/chat-routing.js";
import { handleLinkingDirectMessage, isLinkingDirectMessage } from "../../identity-link/link-dm-flow.js";
import { nats } from "../../nats.js";
import type { MessageActorMetadata } from "../../runtime/message-types.js";
import { hashShadowText } from "../shadow.js";
import { logger } from "../../utils/logger.js";
import { isBroadcastJid } from "../../utils/phone.js";
import {
  buildSourceActor,
  recordInboundLedger,
  resolveEffectiveActor,
  resolveInboundChat,
  type EffectiveActor,
  type InboundMessageContent,
  type InboundProvenance,
} from "./semantics/inbound-ledger.js";
import {
  cloudChatInterceptInput,
  grantQuoteReplyAnnouncement,
  inboundDedupKey,
  linkingDirectMessage,
  type GrantQuoteReplyAnnouncement,
} from "./semantics/inbound-guards.js";
import { findForeignAgentIdentity, resolveRoutePeer, resolveSenderPhone, stripJid } from "./semantics/identity.js";
// Namespace import: a test that mocks the router database partially must still load this module.
import * as sentRecord from "../../router/router-db.js";
import {
  acceptEvent,
  retryEvent,
  type WhatsAppAckOutcome,
  type WhatsAppEventHandler,
  type WhatsAppTransportEvent,
} from "./transport/port.js";

const log = logger.child("channels:whatsapp:inbound");

export const WHATSAPP_INBOUND_CHANNEL = "whatsapp" as const;
/** Where the native inbound path says an event came from in the ledger provenance. */
export const WHATSAPP_NATIVE_INBOUND_SOURCE = "whatsapp.native.message.received" as const;

/**
 * `active`: the native driver hands the message to the backend. `shadow`: it only normalizes and records what it saw;
 * nothing is written to the chat ledger and nothing reaches an agent, so the Omni path stays the only one answering.
 */
export type WhatsAppInboundMode = "active" | "shadow";

// ---------------------------------------------------------------------------------------------------------------------
// The event the sidecar sends (protocol/transport.v1.ts `TransportMessageEvent`), validated at the boundary
// ---------------------------------------------------------------------------------------------------------------------

const ParticipantSchema = z.object({
  jid: z.string().min(1),
  lid: z.string().optional(),
  pn: z.string().optional(),
});

const MediaKindSchema = z.enum(["image", "video", "audio", "voice", "document", "sticker"]);

const BodySchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("text"), text: z.string() }),
  z.object({
    type: z.literal("media"),
    kind: MediaKindSchema,
    mimeType: z.string(),
    fileLength: z.number().optional(),
    caption: z.string().optional(),
    fileName: z.string().optional(),
    durationSec: z.number().optional(),
    mediaRef: z.string().min(1),
  }),
  z.object({ type: z.literal("other"), kind: z.string() }),
]);

const MessageEventSchema = z.object({
  chat: z.string().min(1),
  messageId: z.string().min(1),
  timestamp: z.number(),
  sender: ParticipantSchema,
  isGroup: z.boolean(),
  isFromMe: z.boolean(),
  addressingMode: z.enum(["pn", "lid", "unknown"]),
  pushName: z.string().optional(),
  ingestMode: z.enum(["realtime", "history_sync"]),
  body: BodySchema,
  quotedId: z.string().optional(),
  quotedSender: z.string().optional(),
  mentions: z.array(z.string()).optional(),
});

export type WhatsAppInboundMessage = z.infer<typeof MessageEventSchema>;

// ---------------------------------------------------------------------------------------------------------------------
// Ports
// ---------------------------------------------------------------------------------------------------------------------

/** Everything the dispatcher needs once the message is normalized, recorded in the ledger and past the guards. */
export interface WhatsAppInboundDispatchInput {
  readonly instance: string;
  readonly accountId: string;
  readonly chatJid: string;
  readonly canonicalChatId: string;
  /**
   * Id of the canonical `chat_messages` row the ledger wrote for this message. The channel backend looks the message up
   * by this id; the provider id (`externalId`) is not a row id.
   */
  readonly canonicalMessageId: string;
  /** Provider message id. */
  readonly externalId: string;
  /** `instância:chat:externalId`, the neutral layer's dedup key (also the shared claim of the cutover). */
  readonly dedupKey: string | undefined;
  readonly from: string;
  readonly senderPhone: string;
  readonly resolvedSenderPhone: string;
  readonly routePhone: string;
  readonly routePhoneAliases?: string[];
  readonly pushName?: string;
  readonly text: string | undefined;
  readonly content: InboundMessageContent;
  /** Opaque reference for the media download (slice 3, inbound). Absent for text. */
  readonly mediaRef?: string;
  readonly replyToId: string | undefined;
  readonly msgTs: number;
  readonly actor: EffectiveActor;
  /** The actor metadata the ledger recorded: the dispatch routes and prompts with it. */
  readonly actorMetadata: MessageActorMetadata;
  /** The message is the echo of the linked account's own send. */
  readonly providerSelfEcho: boolean;
  readonly rawPayload: Record<string, unknown>;
  readonly provenance: InboundProvenance;
  /** The quote reply was already announced to the grant request flow; the dispatcher must not announce it again. */
  readonly announcedQuoteReply: boolean;
}

/**
 * Routes a normalized message to an agent: route match, policy gates, session, prompt and publish. The Omni consumer does
 * this inline today (`src/omni/consumer.ts`); the native driver gets it through this port once that block is extracted
 * into the neutral layer. Until then the production dispatcher answers `retry`, so nothing is acknowledged that did not
 * reach the backend.
 */
export interface WhatsAppInboundDispatcher {
  /**
   * `false` while no real dispatcher is wired: the handler then answers `retry("dispatch_unavailable")` before it writes
   * anything. Absent means available.
   */
  isAvailable?(): boolean;
  /**
   * `input.dedupKey` is the idempotency key of the message for the backend: a dispatcher that reaches the backend must use
   * it as the receipt key, so a redelivery after a restart (the in-memory claim is gone) opens no second turn.
   */
  dispatch(input: WhatsAppInboundDispatchInput): Promise<WhatsAppAckOutcome>;
}

export const unavailableInboundDispatcher: WhatsAppInboundDispatcher = {
  isAvailable: () => false,
  dispatch: async () => retryEvent("dispatch_unavailable"),
};

/** What the shadow records about a message. No message text: only its hash. */
export interface WhatsAppShadowObservation {
  readonly instance: string;
  readonly accountId: string;
  /** The neutral layer's dedup key, the join key against the reference path. */
  readonly messageKey: string | undefined;
  readonly messageId: string;
  readonly chat: string;
  readonly senderJid: string;
  readonly senderLid?: string;
  readonly senderPn?: string;
  readonly routePhone: string;
  /** The sender the neutral layer normalizes (resolved phone, or the raw id): what both paths compare. */
  readonly normalizedSenderId: string;
  readonly isGroup: boolean;
  /** A history-sync delivery, not a live one. */
  readonly history: boolean;
  readonly kind: "text" | "media" | "other";
  readonly mediaKind?: string;
  readonly mediaBytes?: number;
  readonly textHash?: string;
  readonly quotedId?: string;
  readonly fromMe: boolean;
  readonly at: number;
}

export interface WhatsAppShadowSink {
  record(observation: WhatsAppShadowObservation): void | Promise<void>;
}

/** The in-memory sink is for tests; the driver records into the shared shadow store (`shadow-sink.ts`). */
export class InMemoryShadowSink implements WhatsAppShadowSink {
  readonly observations: WhatsAppShadowObservation[] = [];
  constructor(private readonly limit = 500) {}
  record(observation: WhatsAppShadowObservation): void {
    this.observations.push(observation);
    if (this.observations.length > this.limit) this.observations.splice(0, this.observations.length - this.limit);
  }
}

/** The pieces with side effects, replaceable in tests. The defaults are the neutral layer and the core. */
export interface WhatsAppInboundDeps {
  resolveInboundChat: typeof resolveInboundChat;
  recordInboundLedger: typeof recordInboundLedger;
  grantQuoteReplyAnnouncement: typeof grantQuoteReplyAnnouncement;
  emitQuoteReply: (announcement: GrantQuoteReplyAnnouncement) => unknown;
  /** Ravi's send record: true when one of Ravi's accounts sent a message with this provider id. */
  wasSentByRavi: (providerMessageId: string) => boolean;
  findForeignAgentIdentity: typeof findForeignAgentIdentity;
  /**
   * How long a direct message from a number another instance registered as an agent's waits for Ravi's send record
   * before it is taken as a person's (the sending account writes the record right after its send returns, which can
   * land after the copy reaches this account).
   */
  sentRecordWaitMs: number;
  sleep: (ms: number) => Promise<void>;
}

const SENT_RECORD_POLL_MS = 100;

const defaultDeps: WhatsAppInboundDeps = {
  resolveInboundChat,
  recordInboundLedger,
  grantQuoteReplyAnnouncement,
  emitQuoteReply: (announcement) => nats.emit("ravi.inbound.reply", announcement),
  wasSentByRavi: (providerMessageId) => sentRecord.dbWasMessageSentByRavi(providerMessageId),
  findForeignAgentIdentity,
  sentRecordWaitMs: 2_000,
  sleep: (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms)),
};

/**
 * Waits, bounded, for Ravi's send record of a message whose number another instance registered as an agent's. True
 * as soon as the record shows up; false when the wait ends without it (a person wrote it).
 */
async function awaitSentRecord(deps: WhatsAppInboundDeps, providerMessageId: string): Promise<boolean> {
  if (deps.wasSentByRavi(providerMessageId)) return true;
  for (let waited = 0; waited < deps.sentRecordWaitMs; waited += SENT_RECORD_POLL_MS) {
    await deps.sleep(Math.min(SENT_RECORD_POLL_MS, deps.sentRecordWaitMs - waited));
    if (deps.wasSentByRavi(providerMessageId)) return true;
  }
  return false;
}

/**
 * Effects of the two private guards. The neutral layer only decides; the transport answers. The defaults are the same
 * core flows the Omni consumer runs (the link flow and the cloud chat interception); a flow that fails never holds the
 * message: the link flow answers `false` (the agent gets the message), as in the consumer.
 */
export interface WhatsAppInboundGuardEffects {
  /**
   * The owner claim, read at the first point of the inbound path (spec permissions/owner-claim): before the link
   * flow, the cloud chat, the route, `dmPolicy`, the "no route" discard and the owner guard, so a DM those would hold
   * still reaches the code. Default: the neutral `consumeOwnerClaimAtIngress`.
   */
  consumeOwnerClaim?: (input: OwnerClaimIngressInput) => OwnerClaimIngressResult;
  answerLinkingDm?: (dm: NonNullable<ReturnType<typeof linkingDirectMessage>>) => Promise<boolean>;
  interceptCloudChat?: (
    input: NonNullable<ReturnType<typeof cloudChatInterceptInput>>,
    reply: (text: string) => Promise<unknown>,
  ) => Promise<boolean>;
}

const defaultGuardEffects: Required<WhatsAppInboundGuardEffects> = {
  consumeOwnerClaim: (input) => consumeOwnerClaimAtIngress(input),
  async answerLinkingDm(dm) {
    try {
      if (!isLinkingDirectMessage(dm)) return false;
      return await handleLinkingDirectMessage(dm);
    } catch (error) {
      log.warn("Link flow failed on a private message", {
        accountId: dm.accountId,
        error: error instanceof Error ? error.name : "unknown",
      });
      return false;
    }
  },
  interceptCloudChat: (input, reply) => interceptCloudChatMessage(input, reply),
};

export interface WhatsAppInboundHandlerOptions {
  readonly instance: string;
  /** The account the routes and sessions use. Defaults to the instance name. */
  readonly accountId?: string;
  /**
   * Read at each event, with the message's own instant, so a change of `channels.mode` applies without restarting the
   * driver and a message sent before the switch is not taken (`channelOwnsMessageAt`). Defaults to `active`.
   */
  readonly mode?: (messageAtMs: number) => WhatsAppInboundMode;
  readonly dispatcher?: WhatsAppInboundDispatcher;
  readonly shadowSink?: WhatsAppShadowSink;
  readonly intake?: () => { mode: ContactIntakeMode; defaultTags: string[] | null };
  readonly deps?: Partial<WhatsAppInboundDeps>;
  readonly guardEffects?: WhatsAppInboundGuardEffects;
  /** Sends a text to a chat (a guard's private answer). `idempotencyKey` makes a redelivery answer once. */
  readonly sendReply?: (chatJid: string, text: string, idempotencyKey: string) => Promise<unknown>;
  /** Marks the accepted message as read on WhatsApp. Best effort: a failure never changes the ack. */
  readonly markRead?: (target: { chat: string; messageId: string }) => Promise<unknown>;
  readonly now?: () => number;
}

// ---------------------------------------------------------------------------------------------------------------------
// One provider message opens at most one turn
// ---------------------------------------------------------------------------------------------------------------------

/** A claim that was never completed (the dispatch never answered) expires, so a redelivery can try again. */
const IN_FLIGHT_TTL_MS = 120_000;
/** A completed claim keeps answering duplicates for this long. WhatsApp redelivers within minutes, not days. */
const DONE_TTL_MS = 6 * 60 * 60_000;
const MAX_CLAIMS = 20_000;

type ClaimResult = { readonly result: "claimed"; readonly token: number } | { readonly result: "in_flight" | "done" };

/**
 * In-memory claims of the dedup key. A duplicate of a message that finished is `accepted` (it already reached the
 * backend); a duplicate of one still in flight is `retry` (never acknowledge a stanza whose first attempt may still fail).
 * Across a restart the memory is gone and the backend's idempotent receipt (`idempotencyKey`, the dispatcher's
 * `dedupKey`) is the durable guard.
 *
 * A claim has an owner: `claim` returns a token, and only the attempt that holds the current token may complete or
 * release it. An attempt that outlived its lease cannot delete or overwrite the claim of the redelivery that replaced it.
 */
class InboundClaims {
  private readonly entries = new Map<string, { state: "in_flight" | "done"; at: number; token: number }>();
  private nextToken = 1;
  constructor(private readonly now: () => number) {}

  claim(key: string): ClaimResult {
    const now = this.now();
    const existing = this.entries.get(key);
    if (existing) {
      const ttl = existing.state === "done" ? DONE_TTL_MS : IN_FLIGHT_TTL_MS;
      if (now - existing.at <= ttl) return { result: existing.state === "done" ? "done" : "in_flight" };
    }
    const token = this.nextToken++;
    this.entries.set(key, { state: "in_flight", at: now, token });
    this.prune(now);
    return { result: "claimed", token };
  }

  complete(key: string, token: number): void {
    const entry = this.entries.get(key);
    if (entry?.token === token) this.entries.set(key, { state: "done", at: this.now(), token });
  }

  release(key: string, token: number): void {
    if (this.entries.get(key)?.token === token) this.entries.delete(key);
  }

  private prune(now: number): void {
    if (this.entries.size <= MAX_CLAIMS) return;
    for (const [key, entry] of this.entries) {
      const ttl = entry.state === "done" ? DONE_TTL_MS : IN_FLIGHT_TTL_MS;
      if (now - entry.at > ttl) this.entries.delete(key);
      if (this.entries.size <= MAX_CLAIMS) return;
    }
    // Still over the cap: drop the oldest entries first (Map keeps insertion order).
    for (const key of this.entries.keys()) {
      this.entries.delete(key);
      if (this.entries.size <= MAX_CLAIMS) return;
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Normalization: the transport event in the shape the neutral layer reads
// ---------------------------------------------------------------------------------------------------------------------

/** The neutral layer reads the provider payload the way the Omni consumer builds it; this is the same shape. */
function buildRawPayload(message: WhatsAppInboundMessage): Record<string, unknown> {
  const raw: Record<string, unknown> = {};
  if (message.pushName) raw.pushName = message.pushName;
  // A LID sender that WhatsApp (or its LID store) resolved to a phone: the provider-resolved phone of the Omni payload.
  if (message.sender.pn && message.sender.pn !== message.sender.jid) raw.resolvedSenderPhone = message.sender.pn;
  if (message.isFromMe) raw.key = { fromMe: true };
  return raw;
}

function contentOf(message: WhatsAppInboundMessage): InboundMessageContent {
  const body = message.body;
  switch (body.type) {
    case "text":
      return { type: "text", text: body.text };
    case "media":
      return {
        type: body.kind === "voice" ? "audio" : body.kind,
        ...(body.caption ? { text: body.caption } : {}),
        mimeType: body.mimeType,
        ...(body.kind === "voice" ? { isVoiceNote: true } : {}),
      };
    case "other":
      return { type: body.kind };
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// The handler
// ---------------------------------------------------------------------------------------------------------------------

/**
 * The inbound handler of the native `whatsapp` driver.
 *
 * Ack rules (the sidecar waits for the answer before it acknowledges the stanza to WhatsApp):
 * - `accepted` only after the dispatcher (or the shadow record) took the message durably;
 * - `rejected` only when the dispatcher refuses for good (a policy refusal); never from here;
 * - everything transient, every unsupported event type and every malformed payload is `retry`, never `rejected`:
 *   `rejected` discards the message for good.
 */
export function createWhatsAppInboundHandler(options: WhatsAppInboundHandlerOptions): WhatsAppEventHandler {
  const instance = options.instance;
  const accountId = options.accountId ?? instance;
  const now = options.now ?? Date.now;
  const claims = new InboundClaims(now);
  const deps: WhatsAppInboundDeps = { ...defaultDeps, ...options.deps };
  const dispatcher = options.dispatcher ?? unavailableInboundDispatcher;
  const shadowSink = options.shadowSink ?? new InMemoryShadowSink();
  const effects: Required<WhatsAppInboundGuardEffects> = { ...defaultGuardEffects, ...options.guardEffects };

  /**
   * The read receipt is an effect of entry, not of the ack: it runs after the message was accepted in `active` mode, never
   * waits for the transport, and a failure only reaches the debug log with a stable reason. It does not go through the
   * chat send lane (`markRead` is not an ordered operation) and shadow never reaches it (the Omni path answers there).
   */
  const readReceiptFailed = (error: unknown): void =>
    log.debug("WhatsApp read receipt failed", {
      instance,
      reason: "mark_read_failed",
      errorName: error instanceof Error ? error.name : typeof error,
    });
  const markAccepted = (target: { chat: string; messageId: string }): void => {
    if (!options.markRead) return;
    try {
      options.markRead(target).catch((error: unknown) => readReceiptFailed(error));
    } catch (error) {
      readReceiptFailed(error);
    }
  };

  return async (event: WhatsAppTransportEvent) => {
    if (event.name !== "message") {
      // reaction, edit, revoke and undecryptable arrive with the next slices. Until the neutral layer has their blocks they
      // are held (WhatsApp redelivers), never acknowledged.
      return event.ack ? retryEvent("event_not_supported") : undefined;
    }
    const parsed = MessageEventSchema.safeParse(event.data);
    if (!parsed.success) {
      // Paths only: a value may be message text.
      log.warn("WhatsApp message event does not match the protocol; it will be retried", {
        instance,
        paths: parsed.error.issues.slice(0, 5).map((issue) => issue.path.join(".")),
      });
      return retryEvent("invalid_payload");
    }
    const message = parsed.data;
    // The mode in force at the instant of the message (a message from before the account went active is not ours).
    const mode = options.mode?.(message.timestamp) ?? "active";
    const isGroup = message.isGroup || message.chat.endsWith("@g.us");
    // A group is only OBSERVED in `shadow` (the shadow report needs groups with a LID participant); `active` does not take
    // groups yet, so they are held, never acknowledged.
    if (isGroup && mode !== "shadow") return retryEvent("group_not_supported");
    // Status and broadcast lists are not conversations; the sidecar skips them and so does the Omni consumer. Defence in
    // depth: nothing is written and nothing is dispatched for them, in shadow either (the reference does not see them).
    if (isBroadcastJid(message.chat)) return acceptEvent();

    const chatJid = message.chat;
    const from = message.sender.jid;
    const rawPayload = buildRawPayload(message);
    const senderPhone = stripJid(from);
    const resolvedSenderPhone = resolveSenderPhone(rawPayload, senderPhone);
    const normalizedSenderId = resolvedSenderPhone || senderPhone;
    const { routePhone, routePhoneAliases } = resolveRoutePeer({
      isGroup,
      channel: WHATSAPP_INBOUND_CHANNEL,
      from,
      chatJid,
      rawPayload,
      senderPhone,
      resolvedSenderPhone,
    });
    const dedupKey = inboundDedupKey({ instanceId: instance, chatJid, externalId: message.messageId, isEdit: false });
    const content = contentOf(message);
    const text = message.body.type === "text" ? message.body.text : (content.text ?? undefined);

    if (mode === "shadow") {
      return recordShadow({
        sink: shadowSink,
        instance,
        accountId,
        message,
        dedupKey,
        routePhone,
        normalizedSenderId,
        isGroup,
        text,
        at: now(),
      });
    }

    // With no dispatcher wired the slice stays inert: nothing is written to the ledger or the chat tables before the
    // answer. (Shadow above is the only mode that records without a dispatcher.)
    if (dispatcher.isAvailable && !dispatcher.isAvailable()) return retryEvent("dispatch_unavailable");

    // One attempt per message: claim before any write, so a duplicate does no ledger work. History sync only feeds the
    // ledger and never replays a prompt, so it takes no claim.
    const claim = dedupKey && message.ingestMode !== "history_sync" ? claims.claim(dedupKey) : undefined;
    if (claim?.result === "done") return acceptEvent();
    if (claim?.result === "in_flight") return retryEvent("in_flight");

    let outcome: WhatsAppAckOutcome | undefined;
    try {
      outcome = await runActive();
    } finally {
      if (dedupKey && claim?.result === "claimed") {
        if (outcome?.status === "accepted") claims.complete(dedupKey, claim.token);
        else claims.release(dedupKey, claim.token);
      }
    }
    if (outcome?.status === "accepted" && !message.isFromMe && message.ingestMode !== "history_sync") {
      markAccepted({ chat: chatJid, messageId: message.messageId });
    }
    return outcome;

    async function runActive(): Promise<WhatsAppAckOutcome> {
      const provenance: InboundProvenance = {
        source: WHATSAPP_NATIVE_INBOUND_SOURCE,
        eventId: event.eventId,
        subject: "whatsapp.native",
        channelType: WHATSAPP_INBOUND_CHANNEL,
        ingestMode: message.ingestMode,
      };
      const providerSelfEcho = message.isFromMe;
      const intake = options.intake?.() ?? { mode: "off" as ContactIntakeMode, defaultTags: null };
      // "Came from an agent" is decided by what Ravi wrote, not by the number: a person's phone can also be an agent
      // account of another instance. Only that case waits; an echo of this account and history sync never do.
      let sentByRavi: boolean | undefined;
      if (!providerSelfEcho && message.ingestMode !== "history_sync") {
        const foreignAgent = deps.findForeignAgentIdentity({
          channel: WHATSAPP_INBOUND_CHANNEL,
          instanceId: instance,
          normalizedSenderId,
          rawSenderId: senderPhone,
          rawProviderSenderId: from,
        });
        if (foreignAgent) {
          sentByRavi = await awaitSentRecord(deps, message.messageId);
          log.info("Sender's number is also an agent account of another instance; decided by Ravi's send record", {
            instance,
            platformIdentityId: foreignAgent.id,
            agentId: foreignAgent.ownerId,
            sentByRavi,
          });
        }
      }
      const { canonicalChat, senderPlatformIdentity, senderContact } = deps.resolveInboundChat({
        channel: WHATSAPP_INBOUND_CHANNEL,
        instanceId: instance,
        accountId,
        chatJid,
        isGroup: false,
        isNonDmChannel: false,
        from,
        externalId: message.messageId,
        rawPayload,
        senderPhone,
        resolvedSenderPhone,
        normalizedSenderId,
        providerSelfEcho,
        msgTs: message.timestamp,
        provenance,
        intakeMode: intake.mode,
        defaultContactTags: intake.defaultTags,
        foreignAgentProof: () => sentByRavi ?? deps.wasSentByRavi(message.messageId),
      });
      const source = buildSourceActor({
        canonicalChatId: canonicalChat.id,
        providerSelfEcho,
        senderPlatformIdentity,
        senderContact,
        senderPhone,
        normalizedSenderId,
        instanceId: instance,
        accountId,
        provenance,
      });
      const actor = resolveEffectiveActor({
        effectiveActorMetadata: source.sourceActorMetadata,
        actorType: source.actorType,
        actorAgentId: source.actorAgentId,
        senderContact,
        senderPlatformIdentity,
        senderPhone,
        normalizedSenderId,
      });
      const ledger = deps.recordInboundLedger({
        canonicalChatId: canonicalChat.id,
        channel: WHATSAPP_INBOUND_CHANNEL,
        instanceId: instance,
        accountId,
        chatJid,
        isGroup: false,
        from,
        externalId: message.messageId,
        content,
        replyToId: message.quotedId,
        editInfo: null,
        editOriginalMessageMessageId: null,
        rawPayload,
        resolvedSenderPhone,
        actor: {
          actorType: actor.actorType,
          actorAgentId: actor.actorAgentId,
          contactId: actor.contactId,
          platformIdentityId: actor.platformIdentityId,
          rawSenderId: actor.rawSenderId,
          normalizedSenderId: actor.normalizedSenderId,
        },
        msgTs: message.timestamp,
        provenance,
      });

      // History sync feeds the durable ledger and never replays a prompt.
      if (message.ingestMode === "history_sync") return acceptEvent();

      return runGuardsAndDispatch();

      async function runGuardsAndDispatch(): Promise<WhatsAppAckOutcome> {
        const announcement = deps.grantQuoteReplyAnnouncement({
          replyToId: message.quotedId,
          text,
          providerSelfEcho,
          actorType: actor.actorType,
          senderPhone,
          from,
          instanceId: instance,
          accountId,
        });
        if (announcement) {
          // The announcement is best effort: its failure is logged and never holds the message.
          const announcementFailed = (error: unknown): void =>
            log.warn("Quote reply announcement failed", {
              instance,
              error: error instanceof Error ? error.name : "unknown",
            });
          try {
            Promise.resolve(deps.emitQuoteReply(announcement)).catch((error: unknown) => announcementFailed(error));
          } catch (error) {
            announcementFailed(error);
          }
        }

        // The owner claim first, before anything that can hold or drop the message (the guards below, the route, the
        // DM policy, the owner guard). Only a DM from a person this account did not write and no agent identity wrote:
        // an echo of this account's own send, or an agent that repeated the code, never becomes the owner.
        const claim = effects.consumeOwnerClaim({
          text: text ?? "",
          isDirectMessage: true,
          verifiedHumanSender: !providerSelfEcho && actor.actorType !== "agent" && message.body.type === "text",
          sender: {
            channel: WHATSAPP_INBOUND_CHANNEL,
            senderId: senderPhone,
            senderAliases: [
              ...new Set([normalizedSenderId, resolvedSenderPhone, from].filter((v): v is string => Boolean(v))),
            ].filter((value) => value !== senderPhone),
            accountId,
            instanceId: instance,
            ...(message.pushName ? { senderName: message.pushName } : {}),
          },
        });
        if (claim.handled) {
          try {
            if (!options.sendReply) throw new Error("whatsapp_inbound_reply_unavailable");
            await options.sendReply(chatJid, claim.reply, `inbound-reply:${instance}:${chatJid}:${message.messageId}`);
          } catch (error) {
            // The claim is already decided; a reply that did not go out never holds the message (a redelivery
            // answers once: the reply carries an idempotency key).
            log.warn("Owner claim reply did not go out", {
              instance,
              error: error instanceof Error ? error.name : "unknown",
            });
          }
          return acceptEvent();
        }

        const linkingDm = linkingDirectMessage({
          channel: WHATSAPP_INBOUND_CHANNEL,
          isGroup: false,
          threadId: undefined,
          isEdit: false,
          actorType: actor.actorType,
          contactId: actor.contactId,
          accountId,
          chatJid,
          routePattern: routePhone,
          platformUserId: actor.rawSenderId,
          platformIdentityId: actor.platformIdentityId,
          rawPayload,
        });
        if (linkingDm && (await effects.answerLinkingDm(linkingDm))) return acceptEvent();

        const cloudChatInput = cloudChatInterceptInput({
          channel: WHATSAPP_INBOUND_CHANNEL,
          accountId,
          instanceId: instance,
          chatJid,
          isGroup: false,
          isEdit: false,
          actorType: actor.actorType,
          contactId: actor.contactId,
          text,
          replyToId: message.quotedId,
        });
        if (
          cloudChatInput &&
          (await effects.interceptCloudChat(cloudChatInput, async (reply) => {
            if (!options.sendReply) throw new Error("whatsapp_inbound_reply_unavailable");
            return options.sendReply(chatJid, reply, `inbound-reply:${instance}:${chatJid}:${message.messageId}`);
          }))
        ) {
          return acceptEvent();
        }

        return dispatcher.dispatch({
          instance,
          accountId,
          chatJid,
          canonicalChatId: canonicalChat.id,
          canonicalMessageId: ledger.canonicalMessageId,
          externalId: message.messageId,
          dedupKey,
          from,
          senderPhone,
          resolvedSenderPhone,
          routePhone,
          ...(routePhoneAliases ? { routePhoneAliases } : {}),
          ...(message.pushName ? { pushName: message.pushName } : {}),
          text,
          content,
          ...(message.body.type === "media" ? { mediaRef: message.body.mediaRef } : {}),
          replyToId: message.quotedId,
          msgTs: message.timestamp,
          actor,
          actorMetadata: source.sourceActorMetadata,
          providerSelfEcho,
          rawPayload,
          provenance,
          announcedQuoteReply: announcement !== null,
        });
      }
    }
  };
}

async function recordShadow(input: {
  sink: WhatsAppShadowSink;
  instance: string;
  accountId: string;
  message: WhatsAppInboundMessage;
  dedupKey: string | undefined;
  routePhone: string;
  normalizedSenderId: string;
  isGroup: boolean;
  text: string | undefined;
  at: number;
}): Promise<WhatsAppAckOutcome> {
  const { message } = input;
  const body = message.body;
  try {
    const observation: WhatsAppShadowObservation = {
      instance: input.instance,
      accountId: input.accountId,
      messageKey: input.dedupKey,
      messageId: message.messageId,
      chat: message.chat,
      senderJid: message.sender.jid,
      ...(message.sender.lid ? { senderLid: message.sender.lid } : {}),
      ...(message.sender.pn ? { senderPn: message.sender.pn } : {}),
      routePhone: input.routePhone,
      normalizedSenderId: input.normalizedSenderId,
      isGroup: input.isGroup,
      history: message.ingestMode === "history_sync",
      kind: body.type === "text" ? "text" : body.type === "media" ? "media" : "other",
      ...(body.type === "media"
        ? { mediaKind: body.kind, ...(body.fileLength !== undefined ? { mediaBytes: body.fileLength } : {}) }
        : {}),
      // A keyed hash (HMAC with a key that stays on this machine): a plain hash of a short text is a dictionary lookup.
      ...(input.text ? { textHash: hashShadowText(input.text) } : {}),
      ...(message.quotedId ? { quotedId: message.quotedId } : {}),
      fromMe: message.isFromMe,
      at: input.at,
    };
    await input.sink.record(observation);
  } catch (error) {
    log.warn("Shadow observation could not be recorded; the message will be retried", {
      instance: input.instance,
      error: error instanceof Error ? error.name : "unknown",
    });
    return retryEvent("shadow_record_failed");
  }
  // Accepted only after the record: the sidecar then acknowledges the stanza, and WhatsApp stops redelivering it.
  return acceptEvent();
}

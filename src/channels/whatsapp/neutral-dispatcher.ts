/**
 * The native driver's own dispatcher: it hands a normalized direct message to the neutral dispatch entry point
 * (`dispatchInbound`, the route, the gates and the prompt the Omni consumer used to build inline) and publishes what it
 * decided through the channel backend, the way the Slack driver does.
 *
 * It replaces the LEGACY Omni bridge (`legacy-omni-bridge.ts`). Both sit behind `WhatsAppInboundDispatcher`; the driver
 * picks one per message from the channel row (`channels.defaults`), and it is OFF by default: switching a channel to it
 * is the cutover's decision, not this file's.
 *
 * Ack rules: `accepted` only once the message reached a terminal outcome (published, held for review, or stopped by a
 * gate); everything transient is `retry`; it never answers `rejected` (a refusal that cannot be retried would lose the
 * message, and the backend's refusals are not policy refusals of the sender).
 */
import { createHash } from "node:crypto";
import type { ChannelIngressRequest, ChannelIngressResult, ResolvedChannelIngressRequest } from "../backend.js";
import { configStore } from "../../config-store.js";
import { nats } from "../../nats.js";
import type { RouterConfig } from "../../router/types.js";
import { errorDiagnostic } from "../../utils/error-diagnostic.js";
import { logger } from "../../utils/logger.js";
import type { WhatsAppInboundDispatchInput, WhatsAppInboundDispatcher } from "./inbound.js";
import { InboundMediaLoadError, type InboundMediaLoadRequest } from "./inbound-media-loader.js";
import { formatInboundContent } from "./semantics/inbound-media-format.js";
import type {
  dispatchInbound,
  InboundDispatchInput,
  InboundDispatchPorts,
  InboundDispatchResult,
} from "./semantics/inbound-dispatch.js";
import { acceptEvent, retryEvent, type WhatsAppAckOutcome } from "./transport/port.js";

const log = logger.child("channels:whatsapp:neutral-dispatcher");

// The channel backend's wire constants. They are copied, not imported: the driver is loaded by the CLI registry, and
// `../backend.js` pulls the whole session stream into every process that reads the registry. The backend schema parses
// every request in the tests, so a drift fails there.
const CHANNEL_BACKEND_PROTOCOL = "ravi.channel.backend" as const;
const CHANNEL_BACKEND_SCHEMA_VERSION = 1 as const;

/** `channels.defaults` key that switches the native dispatcher of one channel row; only `false` turns it off. */
export const NEUTRAL_DISPATCH_DEFAULT_KEY = "neutralDispatch" as const;

/**
 * The native dispatcher is the DEFAULT of a WhatsApp line: an `active` line answers its direct messages without any
 * flag. `defaults.neutralDispatch: false` (the boolean) is the explicit off switch, for a line that keeps the legacy
 * Omni bridge. Any other value, or no value, leaves it on. A `shadow` line stays an observer whatever this says: the
 * message's owner is decided per message, before the dispatcher is asked.
 */
export function isNeutralDispatchEnabled(channel: { defaults?: Record<string, unknown> | undefined }): boolean {
  return channel.defaults?.[NEUTRAL_DISPATCH_DEFAULT_KEY] !== false;
}

export interface NeutralDispatcherDeps {
  readonly readConfig: () => RouterConfig;
  readonly dispatch: typeof dispatchInbound;
  /** The resolved form the channel backend takes, built from the dispatch result. */
  readonly toResolved: (
    request: ChannelIngressRequest,
    publish: Extract<InboundDispatchResult, { kind: "publish" }>,
  ) => ResolvedChannelIngressRequest | Promise<ResolvedChannelIngressRequest>;
  readonly accept: (request: ResolvedChannelIngressRequest) => Promise<ChannelIngressResult>;
  /** Publishes the prompt of a sentinel delivery (observed silently, no turn). */
  readonly publishSentinel: (sessionName: string, payload: Record<string, unknown>) => Promise<unknown>;
  readonly sessionAgentId: (sessionKey: string) => string | undefined | Promise<string | undefined>;
  readonly emitQuoteReply: (announcement: Record<string, unknown>) => Promise<unknown> | unknown;
  readonly now: () => number;
  /** Where a refusal of the backend is logged (a fake in the tests). */
  readonly warn: (message: string, fields: Record<string, unknown>) => void;
  /** Where a refusal that a retry cannot fix is logged: an operator must act, so it is an error line. */
  readonly error: (message: string, fields: Record<string, unknown>) => void;
}

/**
 * A refusal of the backend that a retry of the same request cannot fix. The message is still held (never rejected: a
 * rejection deletes it from WhatsApp), so the line reports it in its health until a later message goes through.
 */
export interface HeldIngressRefusal {
  readonly code: string;
  readonly at: number;
}

const defaultDeps: NeutralDispatcherDeps = {
  readConfig: () => configStore.getConfig(),
  // Loaded when the first message is dispatched, not when the driver is: the dispatch module pulls in the whole route,
  // prompt and command graph, and the CLI registry loads the driver in processes that never dispatch.
  dispatch: async (input, ports) => {
    const { dispatchInbound } = await import("./semantics/inbound-dispatch.js");
    return dispatchInbound(input, ports);
  },
  toResolved: async (request, publish) => {
    const { toResolvedChannelIngress } = await import("./semantics/inbound-dispatch.js");
    return toResolvedChannelIngress(request, publish);
  },
  accept: async (request) => {
    const { acceptResolvedChannelIngress } = await import("../backend.js");
    return acceptResolvedChannelIngress(request);
  },
  publishSentinel: async (sessionName, payload) => {
    const { publishSessionPrompt } = await import("../../omni/session-stream.js");
    return publishSessionPrompt(sessionName, payload as never);
  },
  sessionAgentId: async (sessionKey) => {
    const { getSession } = await import("../../router/sessions.js");
    return getSession(sessionKey)?.agentId;
  },
  emitQuoteReply: (announcement) => nats.emit("ravi.inbound.reply", announcement),
  now: Date.now,
  warn: (message, fields) => log.warn(message, fields),
  error: (message, fields) => log.error(message, fields),
};

/** The media kinds the native dispatch serves: the ones `processInboundMedia` knows (a voice note arrives as `audio`). */
const SERVED_MEDIA_TYPES: ReadonlySet<string> = new Set(["image", "video", "audio", "document", "sticker"]);

/**
 * What the transport lends the dispatch: a direct message needs no group data or runtime abort. The media bytes come from
 * `loadMedia` (the driver's `createInboundMediaLoader`); without it a media message is dispatched without its file.
 */
export function directMessagePorts(
  sendText: (chatId: string, text: string) => Promise<void>,
  loadMedia?: (request: InboundMediaLoadRequest) => Promise<Buffer | null>,
): InboundDispatchPorts {
  return {
    resolveGroupMetadata: async () => null,
    formatGroupMembers: () => undefined,
    loadMedia: loadMedia ? (request) => loadMedia(request) : async () => null,
    sendText,
  };
}

function digest(parts: readonly string[]): string {
  return createHash("sha256").update(parts.join("\u0000")).digest("hex").slice(0, 32);
}

/**
 * An opaque URL-safe id (`[A-Za-z0-9][A-Za-z0-9._~-]*`, at most 128 characters) from a provider id: every other
 * character becomes `~` and its hex code (`@` is `~40`), so the id is stable, readable and never contains `@`.
 */
export function opaqueBackendId(value: string): string {
  const encoded = value.replace(
    /[^A-Za-z0-9._-]/g,
    (character) => `~${character.charCodeAt(0).toString(16).padStart(2, "0")}`,
  );
  const safe = /^[A-Za-z0-9]/.test(encoded) ? encoded : `x${encoded}`;
  return safe.length <= 128 ? safe : `${safe.slice(0, 95)}_${digest([value]).slice(0, 32)}`;
}

/**
 * The provider id an `opaqueBackendId` came from, for the ids a WhatsApp chat has: printable ASCII (phone JIDs, numeric
 * LIDs, device-suffixed JIDs, group ids). It is not a general inverse: a non-ASCII character escapes to more than two
 * hex digits, so its opaque id can collide with an ASCII one, and such ids are outside this contract. `undefined` when
 * there is no such id to recover: a string `opaqueBackendId` never produces, a decoded value outside printable ASCII,
 * or an id two ASCII ids share (`x~40lid` is both `@lid` and `x@lid`). Every answer is checked by encoding it again. A
 * digested (shortened) id decodes to itself, which is not a chat id: the caller checks that the answer is one.
 */
export function decodeOpaqueBackendId(opaque: string): string | undefined {
  const candidates = opaque.startsWith("x") ? [opaque, opaque.slice(1)] : [opaque];
  const found = new Set<string>();
  for (const candidate of candidates) {
    if (!/^[A-Za-z0-9._~-]+$/.test(candidate)) continue;
    const decoded = candidate.replace(/~([0-9a-f]{2})/g, (_match, hex: string) =>
      String.fromCharCode(Number.parseInt(hex, 16)),
    );
    if (!/^[\x21-\x7e]+$/.test(decoded)) continue;
    if (opaqueBackendId(decoded) === opaque) found.add(decoded);
  }
  return found.size === 1 ? [...found][0] : undefined;
}

/**
 * The text the backend records for a message. A message with text keeps it. A media message without a caption (a voice
 * note, an audio, a sticker, most photos and videos) has no text, and the backend refuses an empty text block: it is
 * named with the words the prompt uses for it (`[Audio]`, `[Image]`, `[Sticker]`), from `formatInboundContent`, so
 * there is one description of media, not two. It is built from the message alone, never from the transcript or the
 * saved file, so a redelivery gives the same request and the same idempotency fingerprint; the agent reads the prompt,
 * which carries the transcript and the file. Never empty.
 */
export function nativeIngressText(message: Pick<WhatsAppInboundDispatchInput, "text" | "content">): string {
  if (message.text !== undefined && message.text.length > 0) return message.text;
  const described = formatInboundContent({ type: message.content.type, text: message.content.text }, null);
  return described.length > 0 ? described : "[message]";
}

/** At most this many schema issues of one failure reach the log. */
const MAX_LOGGED_ISSUES = 5;

/** A WhatsApp address (`<digits>@s.whatsapp.net`, `<digits>@lid`, a group) or a run of digits long enough to be a phone. */
const ADDRESS_PATTERN = /[^\s@"'`]+@(?:s\.whatsapp\.net|c\.us|g\.us|lid|newsletter)\b/gi;
const LONG_NUMBER_PATTERN = /\d{7,}/g;

function maskAddresses(text: string): string {
  return text.replace(ADDRESS_PATTERN, "[redacted:address]").replace(LONG_NUMBER_PATTERN, "[redacted:number]");
}

function schemaIssues(error: unknown): Array<{ code: string; path: string; message: string }> | undefined {
  if (!(error instanceof Error) || error.name !== "ZodError") return undefined;
  const issues = (error as Error & { issues?: unknown }).issues;
  if (!Array.isArray(issues)) return undefined;
  return issues.slice(0, MAX_LOGGED_ISSUES).map((issue) => {
    const item = (issue ?? {}) as { code?: unknown; path?: unknown; message?: unknown };
    const path = Array.isArray(item.path)
      ? item.path.filter((part) => typeof part === "string" || typeof part === "number").join(".")
      : "";
    return {
      code: typeof item.code === "string" ? item.code : "unknown",
      path: maskAddresses(path),
      message: maskAddresses(typeof item.message === "string" ? item.message : "").slice(0, 200),
    };
  });
}

/**
 * The stable cause of a failure the dispatcher holds a message for, as log fields: the error kind; for a schema refusal,
 * each issue's code, field path and message (Zod issues carry no input value); otherwise the error's code (an SQLite
 * code) and its bounded, redacted cause chain. Any WhatsApp address or long number in it is masked: the log never
 * carries the message text, the sender, a phone number or a LID.
 */
export function dispatchFailureCause(error: unknown): Record<string, unknown> {
  const issues = schemaIssues(error);
  if (issues) return { errorKind: "ZodError", issues };
  const diagnostic = errorDiagnostic(error);
  return {
    errorKind: error instanceof Error ? error.name : typeof error,
    ...(diagnostic.context.code ? { code: diagnostic.context.code } : {}),
    cause: maskAddresses(diagnostic.cause).slice(0, 400),
  };
}

export function buildNativeIngressRequest(input: {
  readonly message: WhatsAppInboundDispatchInput;
  readonly agentId: string;
  readonly receivedAtMs: number;
}): ChannelIngressRequest {
  const { message, agentId } = input;
  const messageDigest = digest([message.instance, message.dedupKey ?? `${message.chatJid}:${message.externalId}`]);
  const actorKey =
    message.actor.contactId ?? message.actor.actorAgentId ?? message.actor.normalizedSenderId ?? message.senderPhone;
  return {
    protocol: CHANNEL_BACKEND_PROTOCOL,
    schemaVersion: CHANNEL_BACKEND_SCHEMA_VERSION,
    // Stable per message: a redelivery after a restart (the in-memory claim is gone) is a duplicate receipt, not a turn.
    requestId: `whatsapp_request_${messageDigest}`,
    idempotencyKey: `whatsapp_ingress_${messageDigest}`,
    localActorId: `whatsapp_actor_${digest([message.instance, String(message.actor.actorType), actorKey, agentId])}`,
    channelInstanceId: opaqueBackendId(message.instance),
    agentId,
    external: {
      channelKind: "whatsapp",
      connectionId: opaqueBackendId(message.accountId),
      conversationId: opaqueBackendId(message.chatJid),
      senderId: opaqueBackendId(message.from),
      messageId: opaqueBackendId(message.externalId),
    },
    content: [{ type: "text", text: nativeIngressText(message) }],
    receivedAt: new Date(input.receivedAtMs).toISOString(),
  };
}

export class NeutralInboundDispatcher implements WhatsAppInboundDispatcher {
  private readonly deps: NeutralDispatcherDeps;
  private heldRefusal: HeldIngressRefusal | undefined;

  /** The last refusal a retry cannot fix, while no later message went through: the line's health shows it. */
  heldIngressRefusal(): HeldIngressRefusal | undefined {
    return this.heldRefusal;
  }

  constructor(
    private readonly ports: InboundDispatchPorts,
    deps: Partial<NeutralDispatcherDeps> = {},
  ) {
    this.deps = { ...defaultDeps, ...deps };
  }

  async dispatch(input: WhatsAppInboundDispatchInput): Promise<WhatsAppAckOutcome> {
    // Text and the media kinds the neutral block serves go on; anything else (a reaction, an edit, a poll) is held,
    // never lost, until its own slice.
    const contentType = input.content.type;
    if (contentType !== "text" && !(contentType !== undefined && SERVED_MEDIA_TYPES.has(contentType))) {
      return retryEvent("native_media_unsupported");
    }

    let result: InboundDispatchResult;
    try {
      result = await this.deps.dispatch(this.toDispatchInput(input), this.ports);
    } catch (error) {
      if (error instanceof InboundMediaLoadError) {
        log.warn("The message media could not be loaded; the message will be retried", {
          instance: input.instance,
          reason: error.reason,
        });
        return retryEvent(error.reason);
      }
      this.deps.warn("The native dispatch failed; the message will be retried", {
        instance: input.instance,
        ...dispatchFailureCause(error),
      });
      return retryEvent("dispatch_failed");
    }

    switch (result.kind) {
      // Held for review, or stopped by a gate or a handled `/slash` command: terminal for the message.
      case "pending":
      case "ignored":
        return acceptEvent();
      case "failed":
        return retryEvent(result.reason);
      case "publish":
        return this.publish(input, result);
    }
  }

  private toDispatchInput(input: WhatsAppInboundDispatchInput): InboundDispatchInput {
    const handlerStartedAt = this.deps.now();
    return {
      routerConfig: this.deps.readConfig(),
      event: {
        id: input.provenance.eventId ?? input.externalId,
        subject: "whatsapp.native",
        type: "message.received",
        timestamp: input.msgTs,
      },
      channelType: "whatsapp",
      instanceId: input.instance,
      sessionChannel: "whatsapp",
      effectiveAccountId: input.accountId,
      chatJid: input.chatJid,
      canonicalChatId: input.canonicalChatId,
      isGroup: false,
      sessionGroupId: undefined,
      threadId: undefined,
      peerKind: undefined,
      routePhone: input.routePhone,
      routePhoneAliases: input.routePhoneAliases,
      senderPhone: input.senderPhone,
      resolvedSenderPhone: input.resolvedSenderPhone,
      externalId: input.externalId,
      rawPayload: input.rawPayload,
      msgTs: input.msgTs,
      providerSelfEcho: input.providerSelfEcho,
      actor: {
        metadata: input.actorMetadata,
        type: input.actor.actorType,
        agentId: input.actor.actorAgentId,
        contactId: input.actor.contactId,
        platformIdentityId: input.actor.platformIdentityId,
        rawSenderId: input.actor.rawSenderId,
        normalizedSenderId: input.actor.normalizedSenderId,
      },
      editedMessageId: null,
      timing: { pluginReceivedAtMs: null, handlerStartedAt, consumerLagMs: null },
      message: {
        externalId: input.externalId,
        chatId: input.chatJid,
        from: input.from,
        content: this.contentOf(input),
        ...(input.replyToId ? { replyToId: input.replyToId } : {}),
        rawPayload: input.rawPayload,
      },
      editInfo: null,
      quoteReplyAnnounced: input.announcedQuoteReply,
    };
  }

  /** The content the neutral block reads: a media message names its sidecar reference as `mediaUrl`. */
  private contentOf(input: WhatsAppInboundDispatchInput): InboundDispatchInput["message"]["content"] {
    const content = input.content as InboundDispatchInput["message"]["content"];
    if (!content.type || !SERVED_MEDIA_TYPES.has(content.type) || !input.mediaRef) return content;
    return { ...content, mediaUrl: input.mediaRef };
  }

  private async publish(
    input: WhatsAppInboundDispatchInput,
    result: Extract<InboundDispatchResult, { kind: "publish" }>,
  ): Promise<WhatsAppAckOutcome> {
    if (result.replyAnnouncement) this.announceReply(input, result.replyAnnouncement);

    if (result.delivery === "sentinel") {
      try {
        await this.deps.publishSentinel(result.session.name, result.payload);
      } catch (error) {
        this.deps.warn("The sentinel prompt could not be published; the message will be retried", {
          instance: input.instance,
          ...dispatchFailureCause(error),
        });
        return retryEvent("publish_failed");
      }
      return acceptEvent();
    }

    // Decision on the review's N1: a sentinel is observed silently and handled above, so it never reaches the channel
    // backend; an active delivery without the target its turn opens on is held. The neutral builder would turn a missing
    // source into `{}`, and the backend must never receive an empty one.
    if (!result.source) return retryEvent("source_unavailable");

    const agentId = await this.deps.sessionAgentId(result.session.key);
    if (!agentId) return retryEvent("session_unavailable");
    let ingress: ChannelIngressResult;
    let request: ChannelIngressRequest;
    try {
      request = buildNativeIngressRequest({ message: input, agentId, receivedAtMs: this.deps.now() });
      // The backend looks the message up by the canonical row the ledger wrote, never by the provider id: the neutral
      // dispatch only knows the provider id, so the native path names the row here.
      const canonical = { chatId: result.canonical.chatId, messageId: input.canonicalMessageId };
      ingress = await this.deps.accept(await this.deps.toResolved(request, { ...result, canonical }));
    } catch (error) {
      this.deps.warn("The channel backend did not take the message; it will be retried", {
        instance: input.instance,
        ...dispatchFailureCause(error),
      });
      return retryEvent("ingress_failed");
    }
    // `accepted` and `duplicate` both mean the backend holds the message. A refusal is not the sender's policy: hold it.
    if (ingress.disposition === "rejected") {
      // A deterministic refusal (a schema, a missing agent) would hold every message in silence. The log carries the
      // refusal's code and the request id, never the text or the sender.
      const fields = {
        instance: input.instance,
        code: ingress.error?.code ?? "unknown",
        retryable: ingress.error?.retryable ?? false,
        channelInstanceId: request.channelInstanceId,
        requestId: ingress.requestId,
      };
      if (ingress.error?.retryable === true) {
        this.deps.warn("The channel backend refused the message; it is held and will be retried", fields);
      } else {
        // The same request will be refused again: the operator has to act, so this is an error and the line's health
        // turns degraded until a later message goes through. The message stays held, never rejected.
        this.heldRefusal = { code: fields.code, at: this.deps.now() };
        this.deps.error(
          "The channel backend refused the message and a retry cannot fix it; the message is held",
          fields,
        );
      }
      return retryEvent(`ingress_${ingress.error?.code.toLowerCase() ?? "rejected"}`);
    }
    this.heldRefusal = undefined;
    return acceptEvent();
  }

  /** Best effort: the quote reply announcement never holds the message. */
  private announceReply(
    input: WhatsAppInboundDispatchInput,
    announcement: NonNullable<Extract<InboundDispatchResult, { kind: "publish" }>["replyAnnouncement"]>,
  ): void {
    const failed = (error: unknown): void =>
      this.deps.warn("Quote reply announcement failed", {
        instance: input.instance,
        ...dispatchFailureCause(error),
      });
    try {
      Promise.resolve(this.deps.emitQuoteReply({ ...announcement })).catch((error: unknown) => failed(error));
    } catch (error) {
      failed(error);
    }
  }
}

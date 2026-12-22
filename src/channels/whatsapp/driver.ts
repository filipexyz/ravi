import { createHash } from "node:crypto";
import { join } from "node:path";
import type { MessageTarget } from "../../runtime/message-types.js";
import { dbGetChannel, type ChannelConfig } from "../../router/router-db.js";
import { logger } from "../../utils/logger.js";
import { getRaviStateDir } from "../../utils/paths.js";
import { channelOwnsMessageAt } from "../account-resolution.js";
import type { ChannelOutputEnvelope } from "../backend.js";
import {
  registerChannelBackendTextSinks,
  renderChannelBackendOutput,
  resolveChannelBackendCanonicalMessageId,
} from "../backend-text-sinks.js";
import { publishChannelOutboundJobDurably, type ChannelOutboundPublishResult } from "../outbound-publish-outbox.js";
import type { ChannelOutboundJob } from "../outbound-stream.js";
import {
  NATIVE_CHANNEL_DRIVER_PROTOCOL,
  NATIVE_CHANNEL_DRIVER_SCHEMA_VERSION,
  NativeChannelDriverContractError,
  NativeChannelDriverDescriptorSchema,
  NativeChannelRuntimeDescriptorSchema,
  type NativeChannelDriver,
  type NativeChannelRuntimeHealth,
} from "../native/driver.js";
import type {
  NativeChatActionDelivery,
  NativeChatActionDeliveryResult,
  NativeMediaDelivery,
  NativePresenceDelivery,
  NativeTextDelivery,
} from "../native/types.js";
import { toTransportChatJid } from "./chat-id.js";
import { createWhatsAppControlHandler } from "./control.js";
import { WhatsAppPairingSession } from "./pairing.js";
import { clearAllPairingSecrets } from "./pairing-secret.js";
import {
  isLegacyOmniBridgeEnabled,
  LegacyOmniBridgeDispatcher,
  type LegacyOmniBridgeDeps,
} from "./legacy-omni-bridge.js";
import {
  decodeOpaqueBackendId,
  directMessagePorts,
  isNeutralDispatchEnabled,
  opaqueBackendId,
  type NeutralDispatcherDeps,
  NeutralInboundDispatcher,
} from "./neutral-dispatcher.js";
import { packageRootFrom } from "./protocol/package-root.js";
import { resolveSidecarBinary } from "./protocol/sidecar-binary.js";
import { ensureWhatsappMediaDir, createInboundMediaLoader, whatsappMediaDir } from "./inbound-media-loader.js";
import { recordHeldOutcomes } from "./held-recorder.js";
import { ChannelHeldMessageRegistry, type ChannelHeldMessagesSummary } from "../held-messages.js";
import { RecentOutcomes } from "./recent-outcomes.js";
import {
  checkMediaFile,
  placeMediaForSidecar,
  sendMediaFieldsFor,
  sweepPlacedMedia,
  type PlacedMediaFile,
  type WhatsAppMediaDeliveryOptions,
} from "./media-delivery.js";
import type { WhatsAppSendGate } from "./send-gate.js";
import { ChatSendLanes, type ChatSendLanesOptions } from "./send-lanes.js";
import { StoreShadowSink } from "./shadow-sink.js";
import {
  WhatsAppTransportError,
  type SentResult,
  type WhatsAppTransport,
  type WhatsAppTransportSnapshot,
} from "./transport/port.js";
import { SidecarTransport } from "./transport/sidecar.js";
import {
  createWhatsAppInboundHandler,
  type WhatsAppInboundDeps,
  type WhatsAppInboundDispatcher,
  type WhatsAppInboundGuardEffects,
  type WhatsAppInboundMode,
  type WhatsAppShadowSink,
  unavailableInboundDispatcher,
} from "./inbound.js";

const log = logger.child("channels:whatsapp:driver");

export const WHATSAPP_NATIVE_PROVIDER = "whatsapp" as const;
export const WHATSAPP_NATIVE_DRIVER_ID = "ravi.whatsapp" as const;

/** Instance names become a directory under the state dir (`channels/whatsapp/<instance>/device.db`). */
const SAFE_INSTANCE_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/i;

export interface WhatsAppTransportFactoryInput {
  readonly instance: string;
  readonly env: NodeJS.ProcessEnv;
}

export interface WhatsAppNativeChannelDriverOptions {
  readonly env?: NodeJS.ProcessEnv;
  /** Replaces the sidecar transport. The CI passes a `FakeWhatsAppTransport`. */
  readonly createTransport?: (input: WhatsAppTransportFactoryInput) => WhatsAppTransport | Promise<WhatsAppTransport>;
  /** Installed package root, where `dist/sidecars/whatsapp/<target>/` lives. Packaging decides the real value. */
  readonly packageRoot?: string;
  /** Overrides the Ravi state dir for the device database path. */
  readonly stateDir?: string;
  /** How a chat is held while the sidecar answers `rate_limited`. Tests inject timers; production uses the defaults. */
  readonly sendLanes?: ChatSendLanesOptions;
  /** The single point before a text or media send where a send limit may refuse with `send_limited`. None by default. */
  readonly sendGate?: WhatsAppSendGate;
  /** Size limits and the file check of the media delivery. */
  readonly media?: WhatsAppMediaDeliveryOptions;
  /**
   * Inbound wiring. Without a dispatcher the driver normalizes and records, but an active instance answers `retry`
   * (`dispatch_unavailable`) to every message: nothing is acknowledged that did not reach the backend.
   */
  readonly inbound?: {
    readonly dispatcher?: WhatsAppInboundDispatcher;
    /** Replaces the legacy Omni bridge's config reader and publisher (tests). */
    readonly legacyBridge?: Partial<LegacyOmniBridgeDeps>;
    /** Replaces the native dispatcher's config reader, backend and publisher (tests). */
    readonly neutralDispatch?: Partial<NeutralDispatcherDeps>;
    readonly shadowSink?: WhatsAppShadowSink;
    readonly deps?: Partial<WhatsAppInboundDeps>;
    readonly guardEffects?: WhatsAppInboundGuardEffects;
    /** The line's held-message registry (tests); by default the durable one of the router database. */
    readonly heldMessages?: ChannelHeldMessageRegistry;
  };
  /**
   * The stored row of the channel, read at EVERY inbound message so a change of `mode` applies without restarting the
   * runner (the switch is decided per message by `channelOwnsMessageAt`). Production reads the router database; tests
   * inject it. A missing row falls back to the row the runtime was created with.
   */
  readonly readChannel?: (name: string) => ChannelConfig | null | undefined;
  /** Clock for a message without a trustworthy instant. Tests inject it. */
  readonly now?: () => number;
  /**
   * The answer of a backend turn. Production publishes to the durable outbox and reads the turn's assistant row from the
   * router database; tests inject both.
   */
  readonly output?: {
    readonly publishOutbound?: (job: ChannelOutboundJob) => Promise<ChannelOutboundPublishResult | undefined>;
    readonly resolveCanonicalMessageId?: (envelope: ChannelOutputEnvelope) => string | undefined;
  };
}

/**
 * The native `whatsapp` channel driver: it brings the transport up, reports health, delivers text, chat actions
 * (reaction, edit, delete) and typing (text and actions share one send lane per chat) and takes inbound direct messages
 * through `inbound.ts` (the ack contract, the neutral layer, and the dispatcher port). Event types and
 * chats the neutral layer cannot handle yet (groups, edits, reactions) are answered `retry`: nothing is acknowledged
 * that did not reach the backend.
 *
 * It is inert: it only runs for a channel configured with provider `whatsapp`, and none exists until the per-instance
 * cutover (slice 5). Existing WhatsApp instances keep using the Omni path.
 */
export function createWhatsAppNativeChannelDriver(
  options: WhatsAppNativeChannelDriverOptions = {},
): NativeChannelDriver {
  const env = options.env ?? process.env;
  const descriptor = NativeChannelDriverDescriptorSchema.parse({
    protocol: NATIVE_CHANNEL_DRIVER_PROTOCOL,
    schemaVersion: NATIVE_CHANNEL_DRIVER_SCHEMA_VERSION,
    driverId: WHATSAPP_NATIVE_DRIVER_ID,
    provider: WHATSAPP_NATIVE_PROVIDER,
    capabilities: ["inbound", "text_delivery", "chat_actions", "media_delivery", "presence"],
  });

  return {
    descriptor,
    async createRuntime(context) {
      const instance = context.channel.name;
      if (!SAFE_INSTANCE_NAME.test(instance)) {
        throw new NativeChannelDriverContractError("invalid_channel_configuration");
      }
      const runtimeDescriptor = NativeChannelRuntimeDescriptorSchema.parse({
        protocol: NATIVE_CHANNEL_DRIVER_PROTOCOL,
        schemaVersion: NATIVE_CHANNEL_DRIVER_SCHEMA_VERSION,
        driverId: descriptor.driverId,
        provider: descriptor.provider,
        runtimeId: instance,
        channelInstanceId: instance,
        capabilities: [...descriptor.capabilities],
      });
      const transport = await (options.createTransport ?? createSidecarTransportFor(options))({ instance, env });
      const lanes = new ChatSendLanes(options.sendLanes);
      const legacyBridge = new LegacyOmniBridgeDispatcher(options.inbound?.legacyBridge);
      let clientCounter = 0;
      const loaderMediaDir = whatsappMediaDir(options.stateDir ?? getRaviStateDir(env), instance);
      ensureWhatsappMediaDir(loaderMediaDir);
      // What a runner that died mid-send left behind: its links keep the bytes of a sent file on disk.
      sweepPlacedMedia(loaderMediaDir);
      const neutral = new NeutralInboundDispatcher(
        directMessagePorts(
          async (chat, text) => {
            // A `/slash` command's answer: ordered with the chat's other sends, one `clientId` per answer.
            clientCounter += 1;
            const clientId = clientIdForIdempotencyKey(`slash:${instance}:${chat}:${Date.now()}:${clientCounter}`);
            // The key is new for every answer and nothing redelivers it, so a spent hold must not block the chat for it.
            await laneSendText(lanes, transport, options.sendGate, { chat, text, clientId, blockOnSpentHold: false });
          },
          // The media of a direct message: the sidecar downloads it into the instance's media directory.
          createInboundMediaLoader({ instance, mediaDir: loaderMediaDir, transport }),
        ),
        options.inbound?.neutralDispatch,
      );
      // What the line holds (answered `retry`, not accepted since), durable, read by `channels status` and `doctor`.
      const heldMessages = options.inbound?.heldMessages ?? new ChannelHeldMessageRegistry(instance);
      const unregisterInbound = transport.onEvent(
        recordHeldOutcomes(
          createWhatsAppInboundHandler({
            instance,
            mode: (messageAtMs) =>
              inboundModeForMessage({
                instance,
                startRow: context.channel,
                messageAtMs,
                readChannel: options.readChannel ?? dbGetChannel,
                now: options.now ?? Date.now,
              }),
            dispatcher:
              options.inbound?.dispatcher ?? selectDispatcher(context.channel, { bridge: legacyBridge, neutral }),
            // The durable sink of the shadow comparison (`ravi channels shadow-report`), unless a test injects its own.
            shadowSink: options.inbound?.shadowSink ?? new StoreShadowSink(),
            ...(options.inbound?.deps ? { deps: options.inbound.deps } : {}),
            ...(options.inbound?.guardEffects ? { guardEffects: options.inbound.guardEffects } : {}),
            markRead: ({ chat, messageId }) => transport.markRead({ chat, messageIds: [messageId] }),
            sendReply: (chat, text, idempotencyKey) => {
              const clientId = clientIdForIdempotencyKey(idempotencyKey);
              return laneSendText(lanes, transport, options.sendGate, { chat, text, clientId });
            },
          }),
          heldMessages,
        ),
      );
      // A pairing left by a dead runner is a credential that opens nothing: every instance's `pairing/` goes at boot.
      const stateDir = options.stateDir ?? getRaviStateDir(env);
      sweepStalePairingSecrets(stateDir);
      const pairing = new WhatsAppPairingSession({ instance, stateDir, transport });
      pairing.attach();
      // The answer of a turn the channel backend accepted (every native direct message): its final text or safe error
      // becomes a CHANNEL_OUTBOUND text job for this instance, delivered by `delivery` below in the chat's send lane.
      // The sinks are found by the `connectionId` the inbound puts in `external`, and the chat comes back from the
      // accepted request's conversation id, never from the reply text.
      const disposeBackendSinks = registerChannelBackendTextSinks(context.host, {
        provider: WHATSAPP_NATIVE_PROVIDER,
        connectionId: opaqueBackendId(instance),
        accountId: instance,
        // The consumer returns this exact target as its delivery receipt.
        instanceId: instance,
        decodeDestination: (conversationId) => {
          const chatJid = decodeOpaqueBackendId(conversationId);
          // Refused before anything is queued: an id that is not a WhatsApp chat never becomes a job.
          if (!chatJid || !isTransportChatJid(chatJid)) {
            throw new NativeChannelDriverContractError("runtime_surface_mismatch");
          }
          return { chatId: chatJid };
        },
        renderOutput: renderChannelBackendOutput,
        // No `renderCommentary`: a WhatsApp chat gets the final answer only, never the narration between tool calls.
        resolveCanonicalMessageId: options.output?.resolveCanonicalMessageId ?? resolveChannelBackendCanonicalMessageId,
        publishOutbound: options.output?.publishOutbound ?? ((job) => publishChannelOutboundJobDurably(job)),
        onDeferred: (result) =>
          log.warn("WhatsApp outbound publish deferred; durable retry remains pending", {
            jobId: result.record.jobId,
            attemptCount: result.record.attemptCount,
            nextAttemptAt: result.nextAttemptAt,
          }),
      });
      return {
        descriptor: runtimeDescriptor,
        controls: createWhatsAppControlHandler({ transport, pairing }),
        delivery: createWhatsAppTextDelivery(instance, transport, lanes, options.sendGate),
        actions: createWhatsAppChatActionDelivery(instance, transport, lanes),
        media: createWhatsAppMediaDelivery(
          instance,
          transport,
          lanes,
          { mediaDir: loaderMediaDir, ...options.media },
          options.sendGate,
        ),
        presence: createWhatsAppPresenceDelivery(instance, transport),
        start: () => transport.start(),
        async stop() {
          disposeBackendSinks();
          unregisterInbound();
          pairing.dispose();
          lanes.close();
          await transport.stop();
        },
        health: () =>
          whatsappNativeRuntimeHealth(transport.snapshot(), neutral.heldIngressRefusal(), heldMessages.summary()),
      };
    },
  };
}

/**
 * The mode the inbound handler applies to ONE message: `active` (dispatch it) only when the native channel owns that
 * message (`channelOwnsMessageAt`: row `active` and the message sent at or after the instant the mode last changed),
 * otherwise `shadow` (record only; the reference path answers). The row is read now, not at start.
 */
export function inboundModeForMessage(input: {
  readonly instance: string;
  readonly startRow: object;
  readonly messageAtMs: number | undefined;
  readonly readChannel: (name: string) => ChannelConfig | null | undefined;
  readonly now: () => number;
}): WhatsAppInboundMode {
  let row: ChannelConfig | null | undefined;
  try {
    row = input.readChannel(input.instance);
  } catch {
    // no-cause: a failed read keeps the row the runtime started with; the next message reads again.
    row = undefined;
  }
  const channel = row ?? (input.startRow as ChannelConfig);
  // A channel without `mode` (a row that predates the column) or with another value is `active`.
  const normalized: ChannelConfig = { ...channel, mode: channel.mode === "shadow" ? "shadow" : "active" };
  return channelOwnsMessageAt(normalized, input.messageAtMs, input.now()) ? "active" : "shadow";
}

/**
 * With no dispatcher injected the channel row picks one: the native dispatcher, which is the DEFAULT (only
 * `channels.defaults.neutralDispatch: false` turns it off), else the LEGACY Omni bridge (`channels.defaults.legacyOmniBridge`,
 * for an account that has an Omni instance), else none, and an instance answers `retry` to every message before it
 * writes anything. Both flags come from the channel row the runner passed when the runtime started, so a change applies
 * when the channel runtime restarts. The native dispatcher wins whenever it is on, so the bridge never reaches a new account.
 */
function selectDispatcher(
  channel: object,
  dispatchers: { bridge: LegacyOmniBridgeDispatcher; neutral: NeutralInboundDispatcher },
): WhatsAppInboundDispatcher {
  const row = channel as { defaults?: Record<string, unknown> };
  const chosen = (): WhatsAppInboundDispatcher | undefined =>
    isNeutralDispatchEnabled(row)
      ? dispatchers.neutral
      : isLegacyOmniBridgeEnabled(row)
        ? dispatchers.bridge
        : undefined;
  return {
    // Off means inert: the handler holds the message before it writes anything.
    isAvailable: () => chosen() !== undefined,
    dispatch: (input) => (chosen() ?? unavailableInboundDispatcher).dispatch(input),
  };
}

const sweptStateDirs = new Set<string>();

/** Once per process and state dir: a runtime restarted later must not wipe another instance's open pairing window. */
function sweepStalePairingSecrets(stateDir: string): void {
  if (sweptStateDirs.has(stateDir)) return;
  sweptStateDirs.add(stateDir);
  try {
    clearAllPairingSecrets(stateDir);
  } catch (error) {
    // A sweep that fails leaves the files for the next boot; each window also removes its own secret when it ends.
    log.warn("Could not sweep stale WhatsApp pairing secrets", {
      error: error instanceof Error ? error.name : "unknown",
    });
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Delivery
// ---------------------------------------------------------------------------------------------------------------------

function isTransportChatJid(chatId: string): boolean {
  try {
    toTransportChatJid(chatId);
    return true;
  } catch {
    // no-cause: the answer is the boolean; the id itself is never logged (it can be a phone number).
    return false;
  }
}

function supportsTarget(target: MessageTarget, instance: string): boolean {
  return target.channel === WHATSAPP_NATIVE_PROVIDER && target.accountId === instance;
}

/** The sidecar accepts a `clientId` of at most 64 characters; a longer key keeps its identity through a hash. */
export function clientIdForIdempotencyKey(key: string): string {
  if (key.length > 0 && key.length <= 64 && /^[\x21-\x7e]+$/.test(key)) return key;
  return `rv-${createHash("sha256").update(key).digest("hex").slice(0, 48)}`;
}

/**
 * The one way a text reaches the sidecar: in the chat lane, past the send gate (when there is one), right before the
 * transport call. Delivery, the answer to a command and the reply of the inbound path all use it, so the instance send
 * limit sees every text the instance sends.
 */
function laneSendText(
  lanes: ChatSendLanes,
  transport: WhatsAppTransport,
  gate: WhatsAppSendGate | undefined,
  send: {
    readonly chat: string;
    readonly text: string;
    readonly clientId: string;
    readonly blockOnSpentHold?: boolean;
  },
): Promise<SentResult> {
  return lanes.run(
    send.chat,
    send.clientId,
    async () => {
      if (gate) await gate({ chat: send.chat, kind: "text", key: send.clientId });
      return transport.sendText({ to: send.chat, text: send.text, clientId: send.clientId });
    },
    send.blockOnSpentHold === false ? { blockOnSpentHold: false } : {},
  );
}

export function createWhatsAppTextDelivery(
  instance: string,
  transport: WhatsAppTransport,
  lanes: ChatSendLanes = new ChatSendLanes(),
  gate?: WhatsAppSendGate,
): NativeTextDelivery {
  return {
    channelId: WHATSAPP_NATIVE_PROVIDER,
    supports: (target) => supportsTarget(target, instance),
    async deliverText(request) {
      // Validate before the first await so concurrent calls reach the transport in call order.
      const to = toTransportChatJid(request.target.chatId);
      const clientId = clientIdForIdempotencyKey(request.idempotencyKey);
      // A failure throws the typed transport error and the outbound consumer retries it with the same `clientId`. The
      // sidecar sends a `clientId` once per sidecar process (memory of about an hour): a retry after a timeout or a
      // `rate_limited` does not send twice, but a sidecar restart forgets it, so across a restart delivery is at least
      // once. The chat lane keeps per-chat order while the sidecar answers `rate_limited` (see `send-lanes.ts`).
      const sent = await laneSendText(lanes, transport, gate, { chat: to, text: request.text, clientId });
      return {
        provider: WHATSAPP_NATIVE_PROVIDER,
        platformMessageId: sent.messageId,
        providerTimestamp: sent.timestamp,
      };
    },
  };
}

/**
 * Reaction, edit and delete go through the SAME per-chat lane as text, so the order a person sees (a reply, then the
 * reaction to it, then an edit) is the order the sidecar runs them, and the chat never has more than one request in
 * flight. The transport has no idempotency key for these operations, so a finished action is remembered by its key for a
 * while: a job the consumer redelivers after a crash between the send and the ack does not run the action twice (a
 * second delete would fail). Across a sidecar or process restart the action may run once more: delivery is at least once.
 *
 * A reaction to someone else's message in a group needs the sender, which a chat action does not carry yet; until the
 * inbound ledger can supply it, only messages whose sender the sidecar can infer (the account's own) are reachable.
 * Thread actions belong to Slack and are refused for good.
 */
export function createWhatsAppChatActionDelivery(
  instance: string,
  transport: WhatsAppTransport,
  lanes: ChatSendLanes = new ChatSendLanes(),
  outcomes: RecentOutcomes<NativeChatActionDeliveryResult> = new RecentOutcomes(),
): NativeChatActionDelivery {
  return {
    channelId: WHATSAPP_NATIVE_PROVIDER,
    supports: (target) => supportsTarget(target, instance),
    async executeChatAction(request) {
      // Validate before the first await so concurrent calls reach the transport in call order.
      const chat = toTransportChatJid(request.target.chatId);
      const key = clientIdForIdempotencyKey(request.idempotencyKey);
      const action = request.action;
      let operation: () => Promise<NativeChatActionDeliveryResult>;
      switch (action.actionId) {
        case "message.react":
          operation = async () =>
            sentResult(
              await transport.sendReaction({
                chat,
                messageId: action.providerMessageId,
                // An empty emoji takes the reaction back.
                emoji: action.operation === "remove" ? "" : action.emoji,
              }),
            );
          break;
        case "message.edit":
          operation = async () =>
            sentResult(await transport.editMessage({ chat, messageId: action.providerMessageId, text: action.text }));
          break;
        case "message.delete":
          operation = async () => {
            await transport.deleteMessage({ chat, messageId: action.providerMessageId, forEveryone: true });
            return { provider: WHATSAPP_NATIVE_PROVIDER };
          };
          break;
        default:
          throw new WhatsAppTransportError(
            "unsupported_action",
            `WhatsApp does not support the chat action ${action.actionId}`,
            false,
          );
      }
      const remembered = outcomes.get(key);
      if (remembered) return remembered;
      const result = await lanes.run(chat, key, operation);
      outcomes.set(key, result);
      return result;
    },
  };
}

/**
 * Media goes through the same lane as text and actions, after the same gate, so a picture and the text around it keep
 * the order the agent wrote them in. The file is checked before it is queued (absolute path, a regular file, within the
 * size for its kind); the sidecar reads it from disk by path and never gets the bytes through the host. A failure is
 * typed and final for a bad file, retryable for the transport. A `clientId` makes a redelivery idempotent while the
 * sidecar process lives; across a restart delivery is at least once, as for text.
 */
export function createWhatsAppMediaDelivery(
  instance: string,
  transport: WhatsAppTransport,
  lanes: ChatSendLanes = new ChatSendLanes(),
  options: WhatsAppMediaDeliveryOptions = {},
  gate?: WhatsAppSendGate,
): NativeMediaDelivery {
  return {
    channelId: WHATSAPP_NATIVE_PROVIDER,
    supports: (target) => supportsTarget(target, instance),
    async deliverMedia(request) {
      // Validate before the first await so concurrent calls reach the transport in call order.
      const to = toTransportChatJid(request.target.chatId);
      const clientId = clientIdForIdempotencyKey(request.idempotencyKey);
      const sent = await lanes.run(to, clientId, async () => {
        // The file is checked inside the lane, so the wait on the disk never lets a later message of the chat overtake.
        const file = await checkMediaFile(request.type, request.filePath, request.filename, options);
        if (gate) await gate({ chat: to, kind: "media", key: clientId });
        // The sidecar reads only inside its media directory: the verified file is linked there for the send.
        const placed: PlacedMediaFile | undefined =
          options.mediaDir && !options.statFile
            ? await placeMediaForSidecar(options.mediaDir, file.path, { sha256: request.sha256, size: request.size })
            : undefined;
        try {
          return await transport.sendMedia({
            to,
            ...sendMediaFieldsFor(request, file.fileName),
            path: placed?.path ?? file.path,
            clientId,
          });
        } finally {
          placed?.release();
        }
      });
      return {
        provider: WHATSAPP_NATIVE_PROVIDER,
        platformMessageId: sent.messageId,
        providerTimestamp: sent.timestamp,
      };
    },
  };
}

function sentResult(sent: { readonly messageId: string; readonly timestamp: number }): NativeChatActionDeliveryResult {
  return { provider: WHATSAPP_NATIVE_PROVIDER, platformMessageId: sent.messageId, providerTimestamp: sent.timestamp };
}

export function createWhatsAppPresenceDelivery(instance: string, transport: WhatsAppTransport): NativePresenceDelivery {
  return {
    channelId: WHATSAPP_NATIVE_PROVIDER,
    supports: (target) => supportsTarget(target, instance),
    async sendPresence(request) {
      // Typing is best effort: a failure skips the indicator, it never fails the turn.
      let chat: string;
      try {
        chat = toTransportChatJid(request.target.chatId);
      } catch {
        // no-cause: A target that is not a WhatsApp chat is ordinary input for a typing indicator; the result carries invalid_target and the id stays out of diagnostics.
        return { provider: WHATSAPP_NATIVE_PROVIDER, status: "skipped", reason: "invalid_target" };
      }
      if (transport.snapshot().connection !== "connected") {
        return { provider: WHATSAPP_NATIVE_PROVIDER, status: "skipped", reason: "not_connected" };
      }
      try {
        await transport.setTyping({ chat, state: request.active ? "composing" : "paused" });
      } catch (error) {
        const code = error instanceof WhatsAppTransportError ? error.code : "transport_error";
        return { provider: WHATSAPP_NATIVE_PROVIDER, status: "skipped", reason: stableReason(code, "transport_error") };
      }
      return { provider: WHATSAPP_NATIVE_PROVIDER, status: request.active ? "active" : "inactive" };
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Health
// ---------------------------------------------------------------------------------------------------------------------

const STABLE_REASON = /^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/;

/** A reason must be a stable code, never the sidecar's free text. */
function stableReason(reason: string | undefined, fallback: string): string {
  return reason && reason.length <= 96 && STABLE_REASON.test(reason) ? reason : fallback;
}

/**
 * A connected line whose last message was refused by the channel backend for good is not healthy: it reads
 * `degraded`, reason `ingress_refused`, in `ravi channels status` until a later message goes through.
 */
export function whatsappNativeRuntimeHealth(
  snapshot: WhatsAppTransportSnapshot,
  heldRefusal?: { readonly code: string; readonly at: number },
  held?: ChannelHeldMessagesSummary,
): NativeChannelRuntimeHealth {
  const counters = {
    ...(snapshot.lastEventAt !== undefined ? { lastPongAt: snapshot.lastEventAt } : {}),
    reconnectCount: snapshot.restartCount,
    // Held messages are reported in every state: a line that is reconnecting may still hold messages from before.
    ...(held && held.count > 0
      ? {
          held: {
            count: held.count,
            ...(held.oldestHeldAt !== undefined ? { oldestHeldAt: held.oldestHeldAt } : {}),
            ...(held.lastHeldAt !== undefined ? { lastHeldAt: held.lastHeldAt } : {}),
            reasons: held.reasons.map((entry) => ({ reason: entry.reason, count: entry.count })),
          },
        }
      : {}),
  };
  switch (snapshot.phase) {
    case "stopped":
      return { status: "disconnected", ...counters };
    case "starting":
      return { status: "starting", ...counters };
    case "restarting":
      return { status: "reconnecting", reason: "sidecar_restarting", ...counters };
    case "failed":
      return { status: "failed", reason: stableReason(snapshot.reason, "sidecar_failed"), ...counters };
    case "running":
      break;
  }
  switch (snapshot.connection) {
    case "connected":
      if (heldRefusal) return { status: "degraded", reason: "ingress_refused", ...counters };
      return {
        status: "connected",
        ...(snapshot.connectedAt !== undefined ? { connectedAt: snapshot.connectedAt } : {}),
        ...counters,
      };
    case "connecting":
      return { status: "starting", reason: "connecting", ...counters };
    case "reconnecting":
    case "disconnected":
      return { status: "reconnecting", reason: stableReason(snapshot.reason, "link_lost"), ...counters };
    case "pairing":
      return { status: "degraded", reason: "pairing", ...counters };
    case "logged_out":
      return { status: "degraded", reason: stableReason(snapshot.reason, "logged_out"), ...counters };
    case "failed":
      return { status: "failed", reason: stableReason(snapshot.reason, "connection_failed"), ...counters };
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Default transport
// ---------------------------------------------------------------------------------------------------------------------

function defaultPackageRoot(): string {
  // Found by walking up to the `ravi.bot` package: a fixed count of `..` is right in the source tree and one level too
  // high inside `dist/bundle/index.js`, which left the sidecar binary "not found" in every installed runner.
  return packageRootFrom(import.meta.url);
}

/** The arguments the sidecar of an instance is started with: its device database and its media directory. */
export function sidecarArgsFor(stateDir: string, instance: string): string[] {
  return [
    "--device-db",
    join(stateDir, "channels", "whatsapp", instance, "device.db"),
    "--media-dir",
    whatsappMediaDir(stateDir, instance),
  ];
}

function createSidecarTransportFor(options: WhatsAppNativeChannelDriverOptions) {
  return ({ instance, env }: WhatsAppTransportFactoryInput): WhatsAppTransport => {
    const resolution = resolveSidecarBinary({ packageRoot: options.packageRoot ?? defaultPackageRoot(), env });
    if (!resolution.ok) {
      throw new WhatsAppTransportError("unsupported_platform", "no WhatsApp sidecar exists for this platform", false);
    }
    const stateDir = options.stateDir ?? getRaviStateDir(env);
    // The only place the sidecar writes downloaded media to and reads outgoing media from (mode 0700).
    ensureWhatsappMediaDir(whatsappMediaDir(stateDir, instance));
    return new SidecarTransport({
      binaryPath: resolution.path,
      args: sidecarArgsFor(stateDir, instance),
      env,
      label: instance,
    });
  };
}

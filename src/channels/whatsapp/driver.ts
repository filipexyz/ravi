import { createHash } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { MessageTarget } from "../../runtime/message-types.js";
import { getRaviStateDir } from "../../utils/paths.js";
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
import { resolveSidecarBinary } from "./protocol/sidecar-binary.js";
import { RecentOutcomes } from "./recent-outcomes.js";
import { checkMediaFile, mimeTypeFor, transportKindFor, type WhatsAppMediaDeliveryOptions } from "./media-delivery.js";
import type { WhatsAppSendGate } from "./send-gate.js";
import { ChatSendLanes, type ChatSendLanesOptions } from "./send-lanes.js";
import {
  retryEvent,
  WhatsAppTransportError,
  type WhatsAppEventHandler,
  type WhatsAppTransport,
  type WhatsAppTransportSnapshot,
} from "./transport/port.js";
import { SidecarTransport } from "./transport/sidecar.js";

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
}

/**
 * The native `whatsapp` channel driver. It brings the transport up, reports health and delivers text, chat actions
 * (reaction, edit, delete) and typing; text and actions share one send lane per chat. Inbound is not declared yet
 * (slice 1a-ii), so any event that asks for an ack is answered `retry`: nothing here may take a message it cannot yet
 * hand to the backend.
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
    capabilities: ["text_delivery", "chat_actions", "media_delivery", "presence"],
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
      const unregisterInboundGuard = transport.onEvent(inboundNotEnabledHandler);
      const lanes = new ChatSendLanes(options.sendLanes);
      return {
        descriptor: runtimeDescriptor,
        delivery: createWhatsAppTextDelivery(instance, transport, lanes, options.sendGate),
        actions: createWhatsAppChatActionDelivery(instance, transport, lanes),
        media: createWhatsAppMediaDelivery(instance, transport, lanes, options.media, options.sendGate),
        presence: createWhatsAppPresenceDelivery(instance, transport),
        start: () => transport.start(),
        async stop() {
          unregisterInboundGuard();
          lanes.close();
          await transport.stop();
        },
        health: () => whatsappNativeRuntimeHealth(transport.snapshot()),
      };
    },
  };
}

/** Until inbound exists, an event that needs an ack comes back (`retry`), never `accepted` and never `rejected`. */
const inboundNotEnabledHandler: WhatsAppEventHandler = (event) =>
  event.ack ? retryEvent("inbound_not_enabled") : undefined;

// ---------------------------------------------------------------------------------------------------------------------
// Delivery
// ---------------------------------------------------------------------------------------------------------------------

function supportsTarget(target: MessageTarget, instance: string): boolean {
  return target.channel === WHATSAPP_NATIVE_PROVIDER && target.accountId === instance;
}

/** The sidecar accepts a `clientId` of at most 64 characters; a longer key keeps its identity through a hash. */
export function clientIdForIdempotencyKey(key: string): string {
  if (key.length > 0 && key.length <= 64 && /^[\x21-\x7e]+$/.test(key)) return key;
  return `rv-${createHash("sha256").update(key).digest("hex").slice(0, 48)}`;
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
      const sent = await lanes.run(to, clientId, async () => {
        if (gate) await gate({ chat: to, kind: "text", key: clientId });
        return transport.sendText({ to, text: request.text, clientId });
      });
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
        return transport.sendMedia({
          to,
          kind: transportKindFor(request.type, request.voiceNote),
          path: file.path,
          mimeType: mimeTypeFor(request.mimeType, file.fileName),
          ...(request.caption ? { caption: request.caption } : {}),
          fileName: file.fileName,
          clientId,
        });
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

export function whatsappNativeRuntimeHealth(snapshot: WhatsAppTransportSnapshot): NativeChannelRuntimeHealth {
  const counters = {
    ...(snapshot.lastEventAt !== undefined ? { lastPongAt: snapshot.lastEventAt } : {}),
    reconnectCount: snapshot.restartCount,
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
  // src/channels/whatsapp/driver.ts -> the package root, three levels up. The packaging slice decides the installed value.
  return resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
}

function createSidecarTransportFor(options: WhatsAppNativeChannelDriverOptions) {
  return ({ instance, env }: WhatsAppTransportFactoryInput): WhatsAppTransport => {
    const resolution = resolveSidecarBinary({ packageRoot: options.packageRoot ?? defaultPackageRoot(), env });
    if (!resolution.ok) {
      throw new WhatsAppTransportError("unsupported_platform", "no WhatsApp sidecar exists for this platform", false);
    }
    const stateDir = options.stateDir ?? getRaviStateDir(env);
    const deviceDb = join(stateDir, "channels", "whatsapp", instance, "device.db");
    return new SidecarTransport({
      binaryPath: resolution.path,
      args: ["--device-db", deviceDb],
      env,
      label: instance,
    });
  };
}

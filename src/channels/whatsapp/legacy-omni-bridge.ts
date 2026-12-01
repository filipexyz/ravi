/**
 * LEGACY, TO REMOVE once the neutral dispatcher is wired (the dispatch block extracted from `src/omni/consumer.ts`).
 *
 * A stop-gap behind the `WhatsAppInboundDispatcher` port: instead of routing the message itself, the native driver hands
 * it back to the Omni consumer, as if Omni had delivered it. The consumer runs in the daemon and the driver in the
 * channel runner (two processes), so the message travels as an Omni `message.received` event published on the MESSAGE
 * stream; the consumer's own route match, policy gates, session, prompt and publish do the rest, and the answer leaves
 * through the native outbound lane like any other reply of a native-owned account.
 *
 * It exists so the native WhatsApp channel can be tried end to end before the neutral dispatcher is ready. It is OFF by
 * default and switched on per channel with `channels.defaults.legacyOmniBridge = true` (read when the channel runtime starts). Limits, by design:
 * - Text only. The consumer downloads media from the Omni endpoint, and a native message has no such URL, so a media
 *   message answers `retry("bridge_media_unsupported")` (held, never lost, never acknowledged).
 * - It needs the account to be mapped to an Omni instance (`instanceToAccount`): the consumer resolves the account from
 *   the instance id. An unmapped account answers `retry("bridge_account_unmapped")`.
 * - The event carries `metadata.nativeBridge = true`: the consumer's `nativeOwnsAccount` gate discards the events of a
 *   native-owned account, and this is the one event that must not be discarded.
 * - The driver already recorded the ledger and ran the guards; the consumer does both again (an upsert and idempotent
 *   guards), so a message is written twice with two instance ids, the instance name and the Omni UUID.
 */
import { configStore } from "../../config-store.js";
import { logger } from "../../utils/logger.js";
import type { WhatsAppInboundDispatchInput, WhatsAppInboundDispatcher } from "./inbound.js";
import { acceptEvent, retryEvent, type WhatsAppAckOutcome } from "./transport/port.js";

const log = logger.child("channels:whatsapp:legacy-omni-bridge");

/** `channels.defaults` key that turns the bridge on for one channel row. */
export const LEGACY_OMNI_BRIDGE_DEFAULT_KEY = "legacyOmniBridge" as const;

/** The channel type of the Omni WhatsApp plugin, when the instance does not say another. */
const DEFAULT_OMNI_CHANNEL_TYPE = "whatsapp-baileys";

export const LEGACY_OMNI_BRIDGE_SOURCE = "ravi.whatsapp.legacy-omni-bridge" as const;

export function isLegacyOmniBridgeEnabled(channel: { defaults?: Record<string, unknown> | undefined }): boolean {
  return channel.defaults?.[LEGACY_OMNI_BRIDGE_DEFAULT_KEY] === true;
}

/** The slice of the router config the bridge reads. */
export interface LegacyOmniBridgeConfig {
  readonly instanceToAccount?: Record<string, string>;
  readonly instances?: Record<string, { channel?: string } | undefined>;
}

export interface OmniBridgeEvent {
  readonly subject: string;
  /** Stable per message: the stream drops a second publish of the same id. */
  readonly msgId: string;
  readonly event: Record<string, unknown>;
}

export interface LegacyOmniBridgeDeps {
  readonly readConfig: () => LegacyOmniBridgeConfig;
  /** Publishes on the Omni MESSAGE stream and resolves only when the stream stored it. */
  readonly publishDurable: (event: OmniBridgeEvent) => Promise<void>;
}

const defaultDeps: LegacyOmniBridgeDeps = {
  readConfig: () => configStore.getConfig(),
  publishDurable: async (event) => {
    const { ensureConnected } = await import("../../nats.js");
    const connection = await ensureConnected();
    await connection.jetstream().publish(event.subject, new TextEncoder().encode(JSON.stringify(event.event)), {
      msgID: event.msgId,
    });
  },
};

function omniInstanceFor(
  config: LegacyOmniBridgeConfig,
  accountId: string,
): { instanceId: string; channelType: string } | undefined {
  for (const [instanceId, account] of Object.entries(config.instanceToAccount ?? {})) {
    if (account !== accountId) continue;
    const configured = config.instances?.[accountId]?.channel?.trim();
    return {
      instanceId,
      channelType: configured && configured.startsWith("whatsapp") ? configured : DEFAULT_OMNI_CHANNEL_TYPE,
    };
  }
  return undefined;
}

export function buildLegacyOmniBridgeEvent(
  input: WhatsAppInboundDispatchInput,
  omni: { instanceId: string; channelType: string },
): OmniBridgeEvent {
  const id = `native-bridge:${input.dedupKey ?? `${input.instance}:${input.chatJid}:${input.externalId}`}`;
  return {
    subject: `message.received.${omni.channelType}.${omni.instanceId}`,
    msgId: id,
    event: {
      id,
      type: "message.received",
      timestamp: input.msgTs,
      metadata: {
        instanceId: omni.instanceId,
        channelType: omni.channelType,
        source: LEGACY_OMNI_BRIDGE_SOURCE,
        ingestMode: "realtime",
        nativeBridge: true,
      },
      payload: {
        externalId: input.externalId,
        chatId: input.chatJid,
        from: input.from,
        content: { type: "text", text: input.text ?? "" },
        ...(input.replyToId ? { replyToId: input.replyToId } : {}),
        platformTimestamp: input.msgTs,
        rawPayload: input.rawPayload,
      },
    },
  };
}

export class LegacyOmniBridgeDispatcher implements WhatsAppInboundDispatcher {
  private readonly deps: LegacyOmniBridgeDeps;

  constructor(deps: Partial<LegacyOmniBridgeDeps> = {}) {
    this.deps = { ...defaultDeps, ...deps };
  }

  async dispatch(input: WhatsAppInboundDispatchInput): Promise<WhatsAppAckOutcome> {
    if (input.content.type !== "text") return retryEvent("bridge_media_unsupported");
    let omni: { instanceId: string; channelType: string } | undefined;
    try {
      omni = omniInstanceFor(this.deps.readConfig(), input.accountId);
    } catch (error) {
      log.warn("Could not read the router config; the message will be retried", {
        instance: input.instance,
        error: error instanceof Error ? error.message : String(error),
      });
      return retryEvent("bridge_config_unavailable");
    }
    if (!omni) return retryEvent("bridge_account_unmapped");
    try {
      await this.deps.publishDurable(buildLegacyOmniBridgeEvent(input, omni));
    } catch (error) {
      log.warn("The legacy Omni bridge could not publish; the message will be retried", {
        instance: input.instance,
        error: error instanceof Error ? error.message : String(error),
      });
      return retryEvent("bridge_publish_failed");
    }
    return acceptEvent();
  }
}

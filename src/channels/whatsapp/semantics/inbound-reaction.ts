/**
 * What the Ravi core records about an inbound WhatsApp reaction, independent of
 * the transport that delivered it: its time, its dedup key and the durable
 * ledger row (spec: channels/chats/reactions).
 *
 * Moved verbatim from `src/omni/consumer.ts` (slice 0 of the native WhatsApp
 * channel). The transport resolves the instance and the account and tells this
 * layer where the event came from through `provenance`. Behavior is pinned by the
 * pipeline golden of the consumer (`src/omni/consumer-golden.test.ts`).
 */

import { getContact } from "../../../contacts.js";
import { dbFindChat, dbUpsertChatMessage } from "../../../router/router-db.js";
import { logger } from "../../../utils/logger.js";
import { resolveSenderPlatformIdentity } from "./identity.js";

const log = logger.child("whatsapp:inbound-reaction");

/** Provider timestamps may be seconds or milliseconds; the ledger and the staleness check use milliseconds. */
export function reactionTimestampMs(timestamp: number): number {
  return timestamp > 1e12 ? timestamp : timestamp * 1000;
}

/** The same reaction can arrive twice with different event ids: one sender, one emoji, one message. */
export function reactionDedupKey(messageId: string, emoji: string, senderId: string): string {
  return `${messageId}:${emoji}:${senderId}`;
}

/** Where the event came from. The transport fills it; the layer only copies it. */
export interface ReactionProvenance {
  /** Persisted as `rawProvenance.source`, e.g. `omni.reaction.received`. */
  source: string;
  eventId: string;
  subject: string;
  channelType: string;
}

export interface RecordInboundReactionInput {
  /** Channel without the transport suffix (`whatsapp`). */
  channel: string;
  instanceId: string;
  accountId: string;
  /** Provider chat id the reaction was made in. */
  chatId: string;
  /** Raw provider sender id. */
  from: string;
  /** Sender id without the jid suffix. */
  senderId: string;
  /** Provider id of the message that was reacted to. */
  messageId: string;
  emoji: string;
  reactionTs: number;
  provenance: ReactionProvenance;
}

/**
 * Persist a reaction as a durable chat_messages ledger entry.
 * Best-effort: logs warnings on resolution failures but never throws, so the
 * reaction can still be announced. The deterministic provider_message_id
 * guarantees idempotency via the DB unique constraint.
 */
export function recordInboundReaction(input: RecordInboundReactionInput): void {
  const { channel, instanceId, accountId, chatId, from, senderId, messageId, emoji, reactionTs, provenance } = input;
  try {
    const chat = dbFindChat({ channel, instanceId, platformChatId: chatId });
    if (!chat) {
      log.debug("Reaction accounting skipped: chat not found", {
        chatId,
        instanceId,
        channel,
      });
      return;
    }

    const senderPlatformIdentity = resolveSenderPlatformIdentity({
      channel,
      instanceId,
      normalizedSenderId: senderId,
      rawSenderId: senderId,
      rawProviderSenderId: from,
    });
    const senderContact =
      senderPlatformIdentity?.ownerType === "contact" && senderPlatformIdentity.ownerId
        ? getContact(senderPlatformIdentity.ownerId)
        : getContact(senderId);
    const actorType = senderPlatformIdentity?.ownerType === "agent" ? "agent" : senderContact ? "contact" : "unknown";
    const contactId = actorType === "contact" ? (senderContact?.id ?? null) : null;
    const agentId =
      actorType === "agent" && senderPlatformIdentity?.ownerType === "agent"
        ? (senderPlatformIdentity.ownerId ?? null)
        : null;

    const providerMessageId = `reaction:${messageId}:${emoji}:${senderId}`;

    dbUpsertChatMessage({
      chatId: chat.id,
      channel,
      instanceId,
      providerMessageId,
      rawChatId: chatId,
      rawSenderId: from,
      normalizedSenderId: senderId,
      actorType,
      contactId,
      agentId,
      platformIdentityId: senderPlatformIdentity?.id ?? null,
      messageType: "reaction",
      content: {
        type: "reaction",
        targetMessageId: messageId,
        emoji,
        senderId,
      },
      rawProvenance: {
        source: provenance.source,
        eventId: provenance.eventId,
        subject: provenance.subject,
        channelType: provenance.channelType,
        instanceId,
        accountId,
        chatId,
        from,
      },
      providerTimestamp: reactionTs,
      ingestedAt: Date.now(),
    });
  } catch (err) {
    log.warn("Reaction accounting failed", {
      messageId,
      emoji,
      senderId,
      error: err,
    });
  }
}

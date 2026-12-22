/**
 * What the Ravi core records about an inbound WhatsApp message, independent of
 * the transport that delivered it: who the sender is, the canonical chat, the
 * contact intake, the message row and the chat participant.
 *
 * Moved verbatim from `src/omni/consumer.ts` (slice 0 of the native WhatsApp
 * channel). The transport tells this layer where the event came from through
 * `provenance`; the values persisted in `rawProvenance` keep their shape, so
 * the Omni path writes exactly what it wrote before.
 *
 * What `src/omni/consumer-golden.test.ts` pins for this layer, captured from the
 * consumer before the move: the arguments of `dbUpsertChat` and
 * `dbCanonicalizeDmChatForContact` (including their `rawProvenance`), the contact
 * intake call, the message row and the chat participant (including the author
 * inherited from an edited message), the tag-rule runs (DMs only), the reaction
 * ledger row, and the `ravi.inbound.reply` / `ravi.inbound.reaction` emits. Cases:
 * groups and DMs, LID with and without a resolved phone, intake off, discovered
 * and pending, a known contact, an agent identity, the echo of the linked number,
 * edits of known and unknown messages, and quote replies to a grant request prompt.
 * Not pinned: log messages (the logger name changed from `omni:consumer` to
 * `whatsapp:inbound-ledger`) and anything the golden has no scenario for, such as
 * thread chats and non-WhatsApp channels.
 */

import {
  type ContactIntakeMode,
  type PlatformIdentity,
  ensureContactFromInbound,
  getContact,
} from "../../../contacts.js";
import {
  dbCanonicalizeDmChatForContact,
  dbContactDmNormalizedChatId,
  dbUpsertChat,
  dbUpsertChatMessage,
  dbUpsertChatParticipant,
} from "../../../router/router-db.js";
import type { MessageActorMetadata } from "../../../runtime/message-types.js";
import { runTagRulesForContact } from "../../../tag-rules/index.js";
import { logger } from "../../../utils/logger.js";
import {
  explicitResolvedWhatsAppPhone,
  explicitResolvedSender,
  isWhatsAppLidSender,
  resolveSenderPlatformIdentity,
} from "./identity.js";
import { rawPayloadString } from "./raw-payload.js";

const log = logger.child("whatsapp:inbound-ledger");

/** Where the event came from. The transport fills it; the layer only copies it. */
export interface InboundProvenance {
  /** Persisted as `rawProvenance.source`, e.g. `omni.message.received`. */
  source: string;
  eventId: string;
  subject: string;
  /** The provider channel type as the transport names it (e.g. `whatsapp-baileys`). */
  channelType: string;
  ingestMode: string | null;
}

export type InboundContact = ReturnType<typeof getContact>;
export type InboundChat = ReturnType<typeof dbUpsertChat>;

export interface ResolveInboundChatInput {
  /** Channel without the transport suffix (`whatsapp`). */
  channel: string;
  instanceId: string;
  accountId: string;
  chatJid: string;
  threadId?: string;
  isGroup: boolean;
  isNonDmChannel: boolean;
  /** Raw provider sender id. */
  from: string;
  /** Provider message id. */
  externalId: string;
  rawPayload: Record<string, unknown> | undefined;
  senderPhone: string;
  resolvedSenderPhone: string;
  normalizedSenderId: string;
  providerSelfEcho: boolean;
  msgTs: number;
  provenance: InboundProvenance;
  /** Contact intake policy of the instance. */
  intakeMode: ContactIntakeMode;
  defaultContactTags: string[] | null;
  /**
   * Proof that Ravi itself sent this message (see `resolveSenderPlatformIdentity`). Read in a direct chat only: in a
   * group, an agent account's number keeps deciding by itself, so sibling accounts of Ravi never answer each other.
   */
  foreignAgentProof?: () => boolean;
}

export interface ResolvedInboundChat {
  canonicalChat: InboundChat;
  senderPlatformIdentity: PlatformIdentity | null;
  senderContact: InboundContact;
}

/**
 * Resolve the sender identity and contact, upsert the canonical chat, and run
 * the contact intake when the instance policy (or a provider-resolved phone)
 * calls for it.
 */
export function resolveInboundChat(input: ResolveInboundChatInput): ResolvedInboundChat {
  const {
    channel,
    instanceId,
    accountId,
    chatJid,
    threadId,
    isGroup,
    isNonDmChannel,
    from,
    externalId,
    rawPayload,
    senderPhone,
    resolvedSenderPhone,
    normalizedSenderId,
    providerSelfEcho,
    msgTs,
    provenance,
    intakeMode,
    defaultContactTags,
    foreignAgentProof,
  } = input;

  const directChat = !isGroup && !threadId && !isNonDmChannel;
  let senderPlatformIdentity = resolveSenderPlatformIdentity({
    channel,
    instanceId,
    normalizedSenderId,
    rawSenderId: senderPhone,
    rawProviderSenderId: from,
    ...(foreignAgentProof && directChat ? { foreignAgentProof } : {}),
  });
  let senderContact =
    senderPlatformIdentity?.ownerType === "contact" && senderPlatformIdentity.ownerId
      ? getContact(senderPlatformIdentity.ownerId)
      : (getContact(resolvedSenderPhone) ?? getContact(senderPhone));
  const senderContactChatKey =
    !isGroup && !threadId && !isNonDmChannel && senderPlatformIdentity?.ownerType !== "agent" && senderContact?.id
      ? dbContactDmNormalizedChatId(senderContact.id)
      : undefined;
  let canonicalChat = dbUpsertChat({
    channel,
    instanceId,
    platformChatId: threadId ? `${chatJid}#${threadId}` : chatJid,
    normalizedChatId: senderContactChatKey,
    chatType: threadId ? "thread" : isGroup ? "group" : isNonDmChannel ? "channel" : "dm",
    title: rawPayloadString(rawPayload, "chatName") ?? null,
    rawProvenance: {
      source: provenance.source,
      eventId: provenance.eventId,
      subject: provenance.subject,
      accountId,
      instanceId,
      chatId: chatJid,
      threadId: threadId ?? null,
    },
    seenAt: msgTs,
  });
  if (senderContactChatKey && senderContact?.id) {
    canonicalChat = dbCanonicalizeDmChatForContact({
      chatId: canonicalChat.id,
      contactId: senderContact.id,
      platformChatId: chatJid,
      title: rawPayloadString(rawPayload, "chatName") ?? rawPayloadString(rawPayload, "pushName") ?? null,
      rawProvenance: {
        source: provenance.source,
        eventId: provenance.eventId,
        accountId,
        instanceId,
        chatId: chatJid,
        senderId: from,
      },
      seenAt: msgTs,
    });
  }

  const explicitSender = explicitResolvedSender(rawPayload);
  const rawSenderIsLid = channel === "whatsapp" && isWhatsAppLidSender(from);
  // Intake `off` does not create contacts. A provider-resolved phone that
  // already belongs to a contact is still strong evidence to link the LID.
  const linkResolvedLidToExistingContact =
    rawSenderIsLid &&
    explicitResolvedWhatsAppPhone(explicitSender) !== null &&
    senderPlatformIdentity?.ownerType !== "agent";
  const shouldRunContactIntake =
    !providerSelfEcho &&
    senderPlatformIdentity?.ownerType !== "agent" &&
    ((intakeMode !== "off" && (!isGroup || Boolean(explicitSender))) || linkResolvedLidToExistingContact);

  if (shouldRunContactIntake) {
    try {
      const contactIdentity = rawSenderIsLid && !explicitSender ? `lid:${senderPhone}` : resolvedSenderPhone;
      const intake = ensureContactFromInbound({
        channel,
        instanceId,
        platformSenderId: from || senderPhone,
        contactIdentity,
        displayName: rawPayloadString(rawPayload, "pushName") ?? null,
        avatarUrl: rawPayloadString(rawPayload, "avatarUrl") ?? null,
        profileData: {
          source: provenance.source,
          eventId: provenance.eventId,
          accountId,
          rawSenderId: senderPhone,
          resolvedSenderPhone,
        },
        chatId: canonicalChat.id,
        chatType: canonicalChat.chatType,
        sourceEventId: provenance.eventId,
        providerMessageId: externalId,
        intakeMode,
        defaultTags: defaultContactTags,
        provenance: {
          subject: provenance.subject,
          // Legacy key name: kept so rows written through Omni and through a native transport match.
          omniChannelType: provenance.channelType,
          providerChatId: chatJid,
          providerSenderId: from,
        },
      });
      if (intake.platformIdentity) senderPlatformIdentity = intake.platformIdentity;
      if (intake.contact) senderContact = intake.contact;
      if (!isGroup && !threadId && !isNonDmChannel && intake.contact?.id) {
        canonicalChat = dbCanonicalizeDmChatForContact({
          chatId: canonicalChat.id,
          contactId: intake.contact.id,
          platformChatId: chatJid,
          title: rawPayloadString(rawPayload, "chatName") ?? rawPayloadString(rawPayload, "pushName") ?? null,
          rawProvenance: {
            source: provenance.source,
            eventId: provenance.eventId,
            accountId,
            instanceId,
            chatId: chatJid,
            senderId: from,
          },
          seenAt: msgTs,
        });
      }
    } catch (error) {
      log.warn("Failed to ensure inbound contact", {
        instanceId,
        accountId,
        chatId: chatJid,
        senderPhone,
        error,
      });
    }
  }

  return { canonicalChat, senderPlatformIdentity, senderContact };
}

export interface SourceActorInput {
  canonicalChatId: string;
  providerSelfEcho: boolean;
  senderPlatformIdentity: PlatformIdentity | null;
  senderContact: InboundContact;
  senderPhone: string;
  normalizedSenderId: string;
  instanceId: string;
  accountId: string;
  provenance: Pick<InboundProvenance, "source" | "eventId">;
}

export interface SourceActor {
  actorType: "agent" | "contact" | "unknown";
  actorAgentId: string | undefined;
  sourceActorMetadata: MessageActorMetadata;
}

/** Who the message came from, as the transport sees it (before any edit inheritance). */
export function buildSourceActor(input: SourceActorInput): SourceActor {
  const {
    canonicalChatId,
    providerSelfEcho,
    senderPlatformIdentity,
    senderContact,
    senderPhone,
    normalizedSenderId,
    instanceId,
    accountId,
    provenance,
  } = input;
  const actorType = providerSelfEcho
    ? "agent"
    : senderPlatformIdentity?.ownerType === "agent"
      ? "agent"
      : senderContact
        ? "contact"
        : "unknown";
  const actorAgentId =
    senderPlatformIdentity?.ownerType === "agent" ? (senderPlatformIdentity.ownerId ?? undefined) : undefined;
  const sourceActorMetadata: MessageActorMetadata = {
    canonicalChatId,
    actorType,
    ...(actorAgentId ? { actorAgentId } : {}),
    ...(actorType === "contact" && senderContact?.id ? { contactId: senderContact.id } : {}),
    ...(senderPlatformIdentity?.id ? { platformIdentityId: senderPlatformIdentity.id } : {}),
    rawSenderId: senderPhone,
    normalizedSenderId,
    ...(senderPlatformIdentity?.confidence ? { identityConfidence: senderPlatformIdentity.confidence } : {}),
    identityProvenance: {
      source: provenance.source,
      eventId: provenance.eventId,
      instanceId,
      accountId,
      ...(senderPlatformIdentity?.id
        ? {
            platformIdentityId: senderPlatformIdentity.id,
            ownerType: senderPlatformIdentity.ownerType,
            ownerId: senderPlatformIdentity.ownerId,
          }
        : {}),
    },
  };
  return { actorType, actorAgentId, sourceActorMetadata };
}

export interface EffectiveActorInput {
  /** Source actor metadata, or the one inherited from an edited message. */
  effectiveActorMetadata: MessageActorMetadata;
  actorType: SourceActor["actorType"];
  actorAgentId: string | undefined;
  senderContact: InboundContact;
  senderPlatformIdentity: PlatformIdentity | null;
  senderPhone: string;
  normalizedSenderId: string;
}

export interface EffectiveActor {
  actorType: MessageActorMetadata["actorType"] | SourceActor["actorType"];
  actorAgentId: string | undefined;
  contactId: string | undefined;
  platformIdentityId: string | undefined;
  rawSenderId: string;
  normalizedSenderId: string;
}

/** The actor the ledger records: the source actor, or the original author when the message is an edit. */
export function resolveEffectiveActor(input: EffectiveActorInput): EffectiveActor {
  const { effectiveActorMetadata, actorType, actorAgentId, senderContact, senderPlatformIdentity } = input;
  const effectiveActorType = effectiveActorMetadata.actorType ?? actorType;
  return {
    actorType: effectiveActorType,
    actorAgentId: effectiveActorMetadata.actorAgentId ?? (effectiveActorType === "agent" ? actorAgentId : undefined),
    contactId:
      effectiveActorMetadata.contactId ??
      (effectiveActorType === "contact" && senderContact?.id ? senderContact.id : undefined),
    platformIdentityId: effectiveActorMetadata.platformIdentityId ?? senderPlatformIdentity?.id,
    rawSenderId: effectiveActorMetadata.rawSenderId ?? input.senderPhone,
    normalizedSenderId: effectiveActorMetadata.normalizedSenderId ?? input.normalizedSenderId,
  };
}

export interface InboundMessageContent {
  type?: string;
  text?: string;
  mediaUrl?: string;
  mimeType?: string;
  localPath?: string;
  isVoiceNote?: boolean;
}

export interface RecordInboundLedgerInput {
  canonicalChatId: string;
  channel: string;
  instanceId: string;
  accountId: string;
  chatJid: string;
  isGroup: boolean;
  from: string;
  externalId: string;
  content: InboundMessageContent | undefined;
  replyToId: string | undefined;
  editInfo: { editedMessageId: string; editEventId: string; editedAt?: number; source: string; newText: string } | null;
  /** Metadata of the edited message, when the edit inherits its author. */
  editOriginalMessageMessageId: string | null;
  rawPayload: Record<string, unknown> | undefined;
  resolvedSenderPhone: string;
  actor: EffectiveActor;
  msgTs: number;
  provenance: InboundProvenance;
}

/** What the ledger wrote: the id of the canonical `chat_messages` row (not the provider id), for the channel backend. */
export interface RecordInboundLedgerResult {
  readonly canonicalMessageId: string;
}

/** Write the message row and the chat participant, then queue the contact tag rules. */
export function recordInboundLedger(input: RecordInboundLedgerInput): RecordInboundLedgerResult {
  const { actor, content, editInfo, provenance, rawPayload } = input;
  const stored = dbUpsertChatMessage({
    chatId: input.canonicalChatId,
    channel: input.channel,
    instanceId: input.instanceId,
    providerMessageId: input.externalId,
    rawChatId: input.chatJid,
    rawSenderId: actor.rawSenderId,
    normalizedSenderId: actor.normalizedSenderId,
    actorType: actor.actorType ?? "unknown",
    contactId: actor.actorType === "contact" ? (actor.contactId ?? null) : null,
    agentId: actor.actorAgentId ?? null,
    platformIdentityId: actor.platformIdentityId ?? null,
    messageType: content?.type ?? null,
    content: {
      type: content?.type ?? null,
      text: editInfo?.newText ?? content?.text ?? null,
      mediaUrl: content?.mediaUrl ?? null,
      mimeType: content?.mimeType ?? null,
      localPath: content?.localPath ?? null,
      isVoiceNote: content?.isVoiceNote ?? null,
      replyToId: input.replyToId ?? null,
      edit: editInfo
        ? {
            editedMessageId: editInfo.editedMessageId,
            editEventId: editInfo.editEventId,
            editedAt: editInfo.editedAt ?? null,
            source: editInfo.source,
          }
        : null,
    },
    rawProvenance: {
      source: provenance.source,
      eventId: provenance.eventId,
      subject: provenance.subject,
      ingestMode: provenance.ingestMode,
      accountId: input.accountId,
      instanceId: input.instanceId,
      channelType: provenance.channelType,
      chatId: input.chatJid,
      from: input.from,
      rawPayload: rawPayload ?? null,
    },
    providerTimestamp: input.msgTs,
    ingestedAt: Date.now(),
  });
  dbUpsertChatParticipant({
    chatId: input.canonicalChatId,
    platformIdentityId: actor.platformIdentityId ?? null,
    contactId: actor.actorType === "contact" ? (actor.contactId ?? null) : null,
    agentId: actor.actorAgentId ?? null,
    rawPlatformUserId: actor.rawSenderId,
    normalizedPlatformUserId: actor.normalizedSenderId,
    role: actor.actorType === "agent" ? "agent" : "member",
    status: "active",
    source: "inbound_message",
    metadata: {
      displayName: rawPayloadString(rawPayload, "pushName") ?? null,
      resolvedSenderId: input.resolvedSenderPhone,
      ...(editInfo && input.editOriginalMessageMessageId
        ? { inheritedFromEditedMessageId: input.editOriginalMessageMessageId }
        : {}),
    },
    seenAt: input.msgTs,
  });

  if (!input.isGroup && actor.actorType === "contact" && actor.contactId) {
    const contactIdForRules = actor.contactId;
    queueMicrotask(() => {
      try {
        runTagRulesForContact({
          contactRef: contactIdForRules,
          cause: { evaluation: "reactive", triggerType: "message.received" },
          apply: true,
        });
      } catch (error) {
        log.warn("Failed to run tag rules for inbound contact", {
          contactId: contactIdForRules,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    });
  }
  return { canonicalMessageId: stored.canonicalMessageId };
}

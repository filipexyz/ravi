/**
 * Conditions that decide what an inbound WhatsApp message triggers before any
 * route or policy: dedup key, the quote-reply announcement for a grant request,
 * the private link flow and the cloud run chat interception.
 *
 * Moved verbatim from `src/omni/consumer.ts` (slice 0). They only decide and
 * shape the input; the transport keeps the effects (claiming the dedup key,
 * emitting, answering), because those depend on its runtime.
 */

import type { LinkingDirectMessage } from "../../../identity-link/link-dm-flow.js";
import { findGrantRequestDeliveryByRef } from "../../../permissions/grant-requests/store.js";
import { WHATSAPP_GRANT_REQUEST_CHANNEL } from "../grant-request-adapter.js";
import { rawPayloadString } from "./raw-payload.js";

/** One provider message id opens at most one turn; edits keep their own event ids and bypass the guard. */
export function inboundDedupKey(input: {
  instanceId: string;
  chatJid: string;
  externalId: string;
  isEdit: boolean;
}): string | undefined {
  return !input.isEdit && input.externalId ? `${input.instanceId}:${input.chatJid}:${input.externalId}` : undefined;
}

export interface GrantQuoteReplyInput {
  replyToId: string | undefined;
  text: string | undefined;
  providerSelfEcho: boolean;
  actorType: string | undefined;
  senderPhone: string;
  from: string;
  instanceId: string;
  accountId: string;
}

export type GrantQuoteReplyAnnouncement = {
  targetMessageId: string;
  text: string;
  senderId: string;
  senderJid: string;
  instanceId: string;
  accountId: string;
};

/**
 * A quote-reply to a grant request prompt is announced as soon as the sender is known, before any
 * route, mode or DM policy: a reply in a DM with no route, a sentinel DM or a closed DM is still
 * the answer to the prompt it quotes. Only a reply that quotes a delivery the grant request flow
 * recorded, and only from a live sender that is neither this bot's own echo nor an agent. The
 * instance and the raw sender jid travel with it so a listener resolves the sender the way the
 * transport did.
 */
export function grantQuoteReplyAnnouncement(input: GrantQuoteReplyInput): GrantQuoteReplyAnnouncement | null {
  const quoteReplyText = input.replyToId && input.text ? input.text : null;
  if (
    quoteReplyText &&
    input.replyToId &&
    !input.providerSelfEcho &&
    input.actorType !== "agent" &&
    findGrantRequestDeliveryByRef(WHATSAPP_GRANT_REQUEST_CHANNEL, "messageId", input.replyToId)
  ) {
    return {
      targetMessageId: input.replyToId,
      text: quoteReplyText,
      senderId: input.senderPhone,
      senderJid: input.from,
      instanceId: input.instanceId,
      accountId: input.accountId,
    };
  }
  return null;
}

export interface LinkingDmInput {
  channel: string;
  isGroup: boolean;
  threadId: string | undefined;
  isEdit: boolean;
  actorType: string | undefined;
  contactId: string | undefined;
  accountId: string;
  chatJid: string;
  routePattern: string;
  platformUserId: string;
  platformIdentityId: string | undefined;
  rawPayload: Record<string, unknown> | undefined;
}

/**
 * A person asked to link their Console account writes here in private: the daemon answers with
 * the approval link, with no agent turn and before any route or DM policy, so it works even where
 * unknown DMs are held for review.
 */
export function linkingDirectMessage(input: LinkingDmInput): LinkingDirectMessage | null {
  if (
    input.channel === "whatsapp" &&
    !input.isGroup &&
    !input.threadId &&
    !input.isEdit &&
    input.actorType === "contact" &&
    input.contactId
  ) {
    return {
      contactId: input.contactId,
      channel: input.channel,
      accountId: input.accountId,
      chatId: input.chatJid,
      routePattern: input.routePattern,
      platformUserId: input.platformUserId,
      platformIdentityId: input.platformIdentityId ?? null,
      displayName: rawPayloadString(input.rawPayload, "pushName") ?? null,
    };
  }
  return null;
}

export interface CloudChatInput {
  channel: string;
  accountId: string;
  instanceId: string;
  chatId: string;
  isGroup: boolean;
  contactId: string;
  text: string;
  replyToId: string | null;
}

/**
 * A cloud run's person answering in chat (`aprovar <código>`, `@run ...` in a group bound to a
 * run): the run gets it, not the agent, before any route or mention policy.
 */
export function cloudChatInterceptInput(input: {
  channel: string;
  accountId: string;
  instanceId: string;
  chatJid: string;
  isGroup: boolean;
  isEdit: boolean;
  actorType: string | undefined;
  contactId: string | undefined;
  text: string | undefined;
  replyToId: string | undefined;
}): CloudChatInput | null {
  if (!input.isEdit && input.actorType === "contact" && input.contactId) {
    return {
      channel: input.channel,
      accountId: input.accountId,
      instanceId: input.instanceId,
      chatId: input.chatJid,
      isGroup: input.isGroup,
      contactId: input.contactId,
      text: input.text ?? "",
      replyToId: input.replyToId ?? null,
    };
  }
  return null;
}

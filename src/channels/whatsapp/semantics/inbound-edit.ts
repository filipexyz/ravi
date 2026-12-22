/**
 * How the Ravi core reads an edit of an inbound WhatsApp message, independent of
 * the transport that delivered it: which message is being edited, with which new
 * text, and who the edited message's author was.
 *
 * Moved verbatim from `src/omni/consumer.ts` (slice 0 of the native WhatsApp
 * channel). Behavior is pinned by the pipeline golden of the consumer
 * (`src/omni/consumer-golden.test.ts`).
 */

import type { MessageMetadata } from "../../../router/router-db.js";
import type { MessageActorMetadata } from "../../../runtime/message-types.js";
import { actorMetadataFromMessageMetadata } from "../../../runtime/session-rebase.js";
import { cleanString, rawPayloadNumber, rawPayloadString } from "./raw-payload.js";

export interface MessageEditInfo {
  editedMessageId: string;
  editEventId: string;
  newText: string;
  editedAt?: number;
  source: "content-edit" | "raw-is-edited";
}

export interface MessageEditSource {
  content?: { type?: string; text?: string };
  externalId: string;
  replyToId?: string;
}

/**
 * Read the edit of an inbound message, or null when the message is not an edit
 * (or says it is but carries neither a target nor a new text).
 */
export function extractMessageEditInfo(
  payload: MessageEditSource,
  rawPayload: Record<string, unknown> | undefined,
): MessageEditInfo | null {
  const editedMessageId =
    rawPayloadString(rawPayload, "editedMessageId") ??
    rawPayloadString(rawPayload, "targetMessageId") ??
    rawPayloadString(rawPayload, "messageId");
  const editedAt = rawPayloadNumber(rawPayload, "editedAt") ?? rawPayloadNumber(rawPayload, "editDate");

  if (payload.content?.type === "edit") {
    const newText =
      cleanString(payload.content.text) ??
      rawPayloadString(rawPayload, "newText") ??
      rawPayloadString(rawPayload, "editedText");
    const targetMessageId = editedMessageId ?? payload.replyToId;
    if (!targetMessageId || !newText) return null;
    return {
      editedMessageId: targetMessageId,
      editEventId: payload.externalId,
      newText,
      ...(editedAt ? { editedAt } : {}),
      source: "content-edit",
    };
  }

  if (rawPayload?.isEdited === true) {
    const newText =
      cleanString(payload.content?.text) ??
      rawPayloadString(rawPayload, "newText") ??
      rawPayloadString(rawPayload, "editedText");
    const targetMessageId = editedMessageId ?? payload.externalId;
    if (!targetMessageId || !newText) return null;
    return {
      editedMessageId: targetMessageId,
      editEventId: payload.externalId,
      newText,
      ...(editedAt ? { editedAt } : {}),
      source: "raw-is-edited",
    };
  }

  return null;
}

/**
 * The actor of an edit is the author of the edited message when the ledger knows
 * it; otherwise (no stored author, or an unknown one) the sender of the edit event.
 */
export function resolveEditedMessageActorMetadata(
  current: MessageActorMetadata,
  originalMessageMeta: MessageMetadata | null | undefined,
): MessageActorMetadata {
  const inherited = actorMetadataFromMessageMetadata(originalMessageMeta);
  if (!inherited || (!inherited.contactId && !inherited.actorAgentId && inherited.actorType === "unknown")) {
    return current;
  }

  return {
    ...current,
    ...inherited,
    canonicalChatId: current.canonicalChatId ?? inherited.canonicalChatId,
    identityProvenance: {
      ...(inherited.identityProvenance ?? {}),
      inheritedFromEditedMessageId: originalMessageMeta?.messageId,
      editEventActor: {
        actorType: current.actorType ?? null,
        rawSenderId: current.rawSenderId ?? null,
        normalizedSenderId: current.normalizedSenderId ?? null,
      },
    },
  };
}

/**
 * What the Ravi core tells the agent about the group an inbound WhatsApp message
 * came from, independent of the transport that delivered it: the group name, its
 * members and the CRM context of the people mentioned in the message.
 *
 * Moved verbatim from `src/omni/consumer.ts` (slice 0 of the native WhatsApp
 * channel). The transport resolves the group's own metadata (the Omni cache, a
 * native roster) and passes its name and formatted members in; this layer picks
 * between them and the payload. Behavior is pinned by the pipeline golden of the
 * consumer (`src/omni/consumer-golden.test.ts`).
 */

import { buildMentionedContactPromptContexts } from "../../../contacts.js";
import { resolveGroupMembers } from "./group-labels.js";
import { extractInboundMentionTargets } from "./mentions.js";

export interface InboundGroupContextInput {
  isGroup: boolean;
  rawPayload: Record<string, unknown> | undefined;
  /** Channel without the transport suffix (`whatsapp`). */
  channel: string;
  instanceId: string;
  /** Group name from the payload or the contact book (`resolveGroupName`). */
  rawGroupName: string | undefined;
  /** Group name the transport resolved for the group, when it has one. */
  transportName?: string | null;
  /** Members the transport resolved for the group, already formatted for the prompt. */
  transportMembers?: string[] | undefined;
}

export interface InboundGroupContext {
  groupName: string | undefined;
  groupMembers: string[] | undefined;
  mentionedContactsContext: ReturnType<typeof buildMentionedContactPromptContexts>;
}

/** The transport's group metadata wins; the payload is the fallback. A dm has no group context. */
export function buildInboundGroupContext(input: InboundGroupContextInput): InboundGroupContext {
  const { isGroup, rawPayload } = input;
  const groupName = input.transportName ?? input.rawGroupName;
  const groupMembers = input.transportMembers ?? (isGroup ? resolveGroupMembers(rawPayload) : undefined);
  const mentionedContactsContext = isGroup
    ? buildMentionedContactPromptContexts({
        channel: input.channel,
        instanceId: input.instanceId,
        mentions: extractInboundMentionTargets(rawPayload),
      })
    : [];
  return { groupName, groupMembers, mentionedContactsContext };
}

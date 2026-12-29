/**
 * A person's turn sends media only to the chat of that turn.
 *
 * `ravi media send`, `ravi image ... --send`, `ravi audio ... --send` and `ravi stickers send` accept an explicit target
 * (`--channel`, `--account`, `--to`, `--thread-id`; a sticker's `--session` is read only when the command has no source
 * of its own). Who is held is decided by the permission source (`mediaTargetLockedToTurnChat`); here a held turn's
 * resolved target is compared with the chat recorded on the turn's context and refused when it leaves that chat.
 *
 * Where the check sits: before routing, staging for transport and sending the file. Producing the file (an image or
 * audio generation, an atlas split) and resolving a sticker's target from a session happen earlier and are not covered.
 */

import { mediaTargetLockedToTurnChat } from "../permissions/source/media-target-hold.js";
export { mediaTargetLockedToTurnChat };
import { canonicalChannelId } from "../channels/capabilities.js";
import { runtimeCommandSource } from "../runtime/context-source.js";
import { getContext, type ToolContext } from "./context.js";
import { CliExpectedError } from "./expected-error.js";

import {
  MEDIA_TARGET_NO_TURN_CHAT_ACTION,
  MEDIA_TARGET_NOT_TURN_CHAT,
  MEDIA_TARGET_NOT_TURN_CHAT_ACTION,
  MEDIA_TARGET_NOT_TURN_CHAT_MESSAGE,
  mediaTargetNotTurnChatAction,
} from "./media-target-copy.js";
export {
  MEDIA_TARGET_NO_TURN_CHAT_ACTION,
  MEDIA_TARGET_NOT_TURN_CHAT,
  MEDIA_TARGET_NOT_TURN_CHAT_ACTION,
  MEDIA_TARGET_NOT_TURN_CHAT_MESSAGE,
};

export interface MediaTargetCandidate {
  channel?: string;
  accountId?: string;
  chatId?: string;
  /** `null` = the sender delivers no thread (the target it will use was fully resolved by the caller). */
  threadId?: string | null;
}

function present(value: string | undefined): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function sameChat(a: string, b: string): boolean {
  const normalize = (value: string) => {
    const trimmed = value.trim();
    return trimmed.startsWith("group:") ? `${trimmed.slice("group:".length)}@g.us` : trimmed;
  };
  return normalize(a) === normalize(b);
}

type TurnChat = { channel: string; accountId: string; chatId: string; threadId?: string; instanceId?: string };

/**
 * The first field of the target the sender will use (the explicit candidate over the command's source) that leaves the
 * turn's own chat, or null when it stays in it. `turnChat` is the turn's origin as the runtime recorded it on the
 * context, not the command's source: a source that came from the environment cannot widen it.
 */
export function mediaTargetMismatch(
  candidate: MediaTargetCandidate,
  commandSource: ToolContext["source"],
  turnChat: TurnChat | undefined,
): "channel" | "account" | "to" | "thread" | "source" | null {
  const channel = present(candidate.channel) ? candidate.channel.trim() : commandSource?.channel;
  const accountId = present(candidate.accountId) ? candidate.accountId.trim() : commandSource?.accountId;
  const chatId = present(candidate.chatId) ? candidate.chatId.trim() : commandSource?.chatId;
  const threadId =
    candidate.threadId === null
      ? undefined
      : present(candidate.threadId)
        ? candidate.threadId.trim()
        : commandSource?.threadId;
  // A held turn with no recorded chat has nothing a send could stay in: refused before any plan is shown.
  if (!turnChat) return "source";
  // No chat and no account resolved: this check has nothing to compare; the sender's own rules decide, as before.
  if (!present(chatId) && !present(accountId)) return null;
  // Channel names compare by their canonical id (`whatsapp-baileys` and `whatsapp` are the same channel).
  if (present(channel) && canonicalChannelId(channel) !== canonicalChannelId(turnChat.channel)) return "channel";
  if (present(accountId) && accountId !== turnChat.accountId && accountId !== turnChat.instanceId) return "account";
  if (!present(chatId) || !sameChat(chatId, turnChat.chatId)) return "to";
  if ((threadId ?? "") !== (turnChat.threadId ?? "")) return "thread";
  return null;
}

/**
 * Refuse, before routing and sending, a person's turn whose target is not its own chat. `candidate` holds only what the
 * caller asked for explicitly; an empty candidate resolves to the command's source, and that source is checked too.
 */
export function assertMediaTargetIsTurnChat(
  candidate: MediaTargetCandidate,
  context: ToolContext | undefined = getContext(),
): void {
  const record = context?.context;
  if (!context || !record) return;
  if (!mediaTargetLockedToTurnChat(record)) return;
  const field = mediaTargetMismatch(candidate, context.source, runtimeCommandSource(record));
  if (!field) return;
  throw new CliExpectedError(
    MEDIA_TARGET_NOT_TURN_CHAT_MESSAGE,
    MEDIA_TARGET_NOT_TURN_CHAT,
    // The policy exit (`CONTRACT_EXIT_POLICY`): a refusal by rule, not a failure to retry.
    3,
    mediaTargetNotTurnChatAction(field),
    { field },
  );
}

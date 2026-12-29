/**
 * A person's turn sends media only to the chat of that turn.
 *
 * `ravi media send`, the native `media_send` tool, `ravi image ... --send`, `ravi audio ... --send` and
 * `ravi stickers send` all accept an explicit target (`--channel`, `--account`, `--to`, `--thread`, a sticker's
 * `--session`). In the operator's own turn and in a turn no person wrote (a routine, a trigger) that stays as it was.
 * In a turn a contact is behind, an explicit target that is not the turn's own chat is refused here, before anything is
 * resolved, staged or sent, so a file never leaves the conversation the person is in.
 *
 * Who counts as "a person's turn" is read from the runtime's own marks on the turn's context, never from text:
 * - a turn confined to the session workspace (a person held below the agent, a held relay, a contact narrowed to the
 *   chat grants), and
 * - any turn with a contact behind it (`actorPrincipal: contact:<id>` or a relay's `relayCallerContactId`), unless
 *   that contact is the installation owner acting with the owner's authority on this turn (`ownerAuthority`).
 *
 * One place for the check: every sender above calls `assertMediaTargetIsTurnChat` before its first side effect.
 */

import { confinedToSessionWorkspace } from "../permissions/source/hold.js";
import { ownerContactOfTurn, personContactOfTurn } from "../permissions/source/issued-marks.js";
import { runtimeCommandSource } from "../runtime/context-source.js";
import { getContext, type ToolContext } from "./context.js";
import { CliExpectedError } from "./expected-error.js";

export const MEDIA_TARGET_NOT_TURN_CHAT = "MEDIA_TARGET_NOT_TURN_CHAT";

export const MEDIA_TARGET_NOT_TURN_CHAT_MESSAGE =
  "Nesta conversa com uma pessoa, a mídia só pode ir para o chat desta conversa. O envio para outro chat foi recusado e nada foi enviado.";

export const MEDIA_TARGET_NOT_TURN_CHAT_ACTION =
  "Envie sem --to, --account, --channel, --thread e --session para responder neste chat. Para outro chat, peça ao operador.";

export interface MediaTargetCandidate {
  channel?: string;
  accountId?: string;
  chatId?: string;
  threadId?: string;
}

type TurnRecord = NonNullable<ToolContext["context"]>;

/** Whether the media senders must keep this turn's files in the turn's own chat. */
export function mediaTargetLockedToTurnChat(record: TurnRecord | null | undefined): boolean {
  if (!record) return false;
  if (confinedToSessionWorkspace(record)) return true;
  const metadata = (record.metadata ?? {}) as Record<string, unknown>;
  const person = personContactOfTurn(metadata);
  if (!person) return false;
  return ownerContactOfTurn(metadata) !== person;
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
  const threadId = present(candidate.threadId) ? candidate.threadId.trim() : commandSource?.threadId;
  // Nothing to send to: the sender fails on its own, before any side effect, as it always did.
  if (!present(chatId) && !present(accountId)) return null;
  if (!turnChat) return "source";
  if (present(channel) && channel.toLowerCase() !== turnChat.channel.trim().toLowerCase()) return "channel";
  if (present(accountId) && accountId !== turnChat.accountId && accountId !== turnChat.instanceId) return "account";
  if (!present(chatId) || !sameChat(chatId, turnChat.chatId)) return "to";
  if ((threadId ?? "") !== (turnChat.threadId ?? "")) return "thread";
  return null;
}

/**
 * Refuse, before any side effect, a person's turn whose target is not its own chat. `candidate` holds only what the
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
    MEDIA_TARGET_NOT_TURN_CHAT_ACTION,
    { field },
  );
}

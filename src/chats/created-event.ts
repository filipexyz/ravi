import type { ChatRecord, ChatType } from "../router/router-db.js";
import { logger } from "../utils/logger.js";
import { onChatCreated } from "./created-hook.js";

const log = logger.child("chats:created-event");

export const CHATS_CREATED_TOPIC = "ravi.chats.created";

/** Chat kinds that announce themselves. DMs, threads of a chat and unknown kinds do not. */
const ANNOUNCED_CHAT_TYPES: ReadonlySet<ChatType> = new Set(["group", "room", "channel"]);

/** The payload of `ravi.chats.created`. Provider ids are provenance; `chatId` is the canonical id. */
export function chatCreatedPayload(chat: ChatRecord): Record<string, unknown> | null {
  if (!ANNOUNCED_CHAT_TYPES.has(chat.chatType)) return null;
  return {
    type: "chat",
    chatId: chat.id,
    channel: chat.channel,
    instanceId: chat.instanceId,
    platformChatId: chat.platformChatId,
    chatType: chat.chatType,
    ...(chat.title ? { title: chat.title } : {}),
  };
}

let started = false;

/**
 * Publishes `ravi.chats.created` once per newly created group, room or channel
 * chat. Call once per process that creates chats (daemon, channel runner).
 */
export function startChatCreatedEvents(
  emit: (topic: string, payload: Record<string, unknown>) => Promise<void>,
): () => void {
  if (started) return () => {};
  started = true;
  const stop = onChatCreated((chat) => {
    const payload = chatCreatedPayload(chat);
    if (!payload) return;
    emit(CHATS_CREATED_TOPIC, payload).catch((error) =>
      log.warn("Failed to emit chat created notification", { chatId: chat.id, error }),
    );
  });
  return () => {
    stop();
    started = false;
  };
}

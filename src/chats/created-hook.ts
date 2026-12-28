// Group, room and channel chats are created in `upsertChat` (the router
// database); `ensureActorAgentChat` also inserts, but only DMs, which are never
// announced. Whoever needs to know that a chat exists for the first time
// registers here; the channel adapters stay out of it, so the event does not
// depend on the channel, the route or the group policy of the instance.

import type { ChatRecord } from "../router/router-db.js";
import { logger } from "../utils/logger.js";

const log = logger.child("chats:created");

export type ChatCreatedListener = (chat: ChatRecord) => void;

const listeners = new Set<ChatCreatedListener>();

/** Registers a listener for first-time chat creation. Returns the unregister function. */
export function onChatCreated(listener: ChatCreatedListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Called by the chat store right after it inserted a new chat row. Delivery is
 * deferred to a microtask, so a transaction that still surrounds the insert has
 * committed (or rolled back) before any listener sees the chat; `stillExists`
 * drops the notice when the row did not survive. A failing listener never
 * breaks the write that created the chat.
 */
export function notifyChatCreated(chat: ChatRecord, stillExists: () => boolean): void {
  if (listeners.size === 0) return;
  queueMicrotask(() => {
    try {
      if (!stillExists()) return;
    } catch (error) {
      log.warn("Could not confirm the created chat; dropping the notice", { chatId: chat.id, error });
      return;
    }
    for (const listener of [...listeners]) {
      try {
        listener(chat);
      } catch (error) {
        log.warn("Chat-created listener failed", { chatId: chat.id, error });
      }
    }
  });
}

/**
 * Identity of the blocked-wait reminder, in a module with no imports so the runtime's prompt types, the consumer and
 * any producer can name it without pulling the rule or the store. The reminder is core: it names no channel. An
 * adapter (a surface for the thread) produces it and carries `_threadWaitBlocked` on the prompt it hands the parent.
 */
export const THREAD_WAIT_BLOCKED_EVENT_TYPE = "thread.wait_blocked";

/** Event id prefix of the reminder. */
export const THREAD_WAIT_BLOCKED_EVENT_PREFIX = "thread-wait-blocked:";

/**
 * What the parent's consumer reads to recognise a reminder: the delivery id, the opaque id of the waiting thread (its
 * request id, minted by whoever opened it) and the session key of the parent it is addressed to.
 */
export interface ThreadWaitBlockedPromptMeta {
  eventId: string;
  requestId: string;
  parentSessionKey: string;
}

/**
 * Identity of the blocked-wait reminder, kept in a module with no imports so the runtime's prompt types can name it
 * without pulling the rule or the store. A reminder is an internal notice the runtime never holds in a volatile
 * buffer (like thread attention); the id prefix and the event type are the two ways the consumer recognises it.
 */
export const THREAD_WAIT_BLOCKED_EVENT_TYPE = "thread.wait_blocked";

/** Event id prefix of the reminder. */
export const THREAD_WAIT_BLOCKED_EVENT_PREFIX = "slack-thread-wait-blocked:";

import { executeWrite } from "../../db/write-retry.js";
import { getDb } from "../../router/router-db.js";
import { resolveSession } from "../../router/sessions.js";
import type { RuntimeLaunchPrompt } from "../../runtime/message-types.js";
import { isRetryableStartRefusal } from "../../runtime/start-admission.js";
import {
  getThreadWaitBlocked,
  THREAD_WAIT_BLOCKED_EVENT_PREFIX,
  THREAD_WAIT_BLOCKED_MAX_NOTICES,
} from "../../threads/wait-blocked.js";
import { THREAD_WAIT_BLOCKED_EVENT_TYPE } from "../../threads/wait-blocked-event.js";
import { getSlackThreadLifecycle } from "./thread-lifecycle-store.js";

/**
 * Admission of a blocked-wait reminder at the parent (22/12 review of #1525, B1): one durable receipt per delivery
 * id, claimed before the session is handed the prompt.
 *
 * The publisher delivers at least once: a process that stops between publishing a reminder and confirming it
 * resumes the same reminder (same delivery id) after its lease. The transport only collapses a repeat inside its
 * duplicate window (60 s), shorter than that lease, so the parent would be admitted twice. This receipt is the
 * consumer's own memory, independent of the transport window, of a restart and of any later turn or close of the
 * thread: the same delivery id is admitted once; a different one (the next reminder, another episode) is its own.
 * A reminder that never reached the consumer has no receipt, so the republished one is admitted.
 *
 * Like the failed-turn notice, a handoff whose outcome is unknown (`accepting` left by a stopped consumer, or any
 * error that is not a typed refusal) is never replayed: a duplicate reminder is harmless, a lost one is told again
 * by the next in the schedule. Only a typed start refusal, which proves the runtime did not accept the work, gives
 * the receipt back so a republication can be admitted.
 */
export const THREAD_WAIT_BLOCKED_RECEIPT_RETENTION_MS = 30 * 24 * 3_600_000;

export function isThreadWaitBlockedPrompt(prompt: RuntimeLaunchPrompt): boolean {
  const meta = prompt._slackThreadLifecycle;
  return (
    meta?.eventType === THREAD_WAIT_BLOCKED_EVENT_TYPE &&
    meta.eventId?.startsWith(THREAD_WAIT_BLOCKED_EVENT_PREFIX) === true
  );
}

/**
 * The producer's own state binds the delivery id: the thread's lifecycle record names its parent, and its row names the turn, episode, wait and highest reminder
 * number it has reserved or confirmed. An id outside that (a forged prompt, a thread that was never reminded) is not
 * this producer's reminder.
 */
function boundToProducer(requestId: string, parentSessionKey: string, eventId: string): boolean {
  // The reminder goes to the thread's own parent: the session that records it must be that parent, whatever the
  // prompt says about itself (22/12 review of #1525, N5).
  if (getSlackThreadLifecycle(requestId)?.parentSessionKey !== parentSessionKey) return false;
  const record = getThreadWaitBlocked(requestId);
  if (!record) return false;
  // Up to the reserved or confirmed number, and the one after it: a publication whose outcome was unknown and whose
  // reservation was then released (the transport failed after it had stored the message) names the next number, and
  // its copy that arrives later is the same reminder the producer retries under that same id (22/12, N2).
  const top = Math.min(Math.max(record.notices, record.pendingNotice ?? 0) + 1, THREAD_WAIT_BLOCKED_MAX_NOTICES);
  for (let n = 1; n <= top; n++) {
    if (
      eventId ===
      `${THREAD_WAIT_BLOCKED_EVENT_PREFIX}${requestId}:${record.turnId}:${record.episodeAt}:${record.waitKey}:${n}`
    )
      return true;
  }
  return false;
}

/** The envelope the producer builds: a channel `session.return` carrying a caller context, and nothing of a task, a decision or another agent. */
function hasProducerEnvelope(prompt: RuntimeLaunchPrompt, agentId: string): boolean {
  const origin = prompt._turnOrigin as { producer?: string; action?: string; callerContextId?: string } | undefined;
  return (
    origin?.producer === "channel" &&
    origin.action === "session.return" &&
    typeof origin.callerContextId === "string" &&
    origin.callerContextId.length > 0 &&
    !prompt._taskAssignmentId &&
    !prompt._taskAssigneeInput &&
    !prompt._decisionDeliveryId &&
    (prompt._agentId === undefined || prompt._agentId === agentId)
  );
}

/**
 * True when this prompt is a blocked-wait reminder this function took over: handled (admitted now) or consumed as a
 * repeat of one already admitted. False for any other prompt, for a reminder that is not what the producer builds
 * (envelope, parent, thread, delivery id bound to the thread's own row: it is then handled like any prompt, with the
 * validations of any prompt, and never recorded), and for none that were never reserved.
 *
 * Residual, declared: a host agent that can publish to the parent's prompt subject can still build a prompt that
 * matches an id the thread has reserved before the real one arrives. The receipt validates identity and producer
 * state, not content.
 */
export async function admitThreadWaitBlocked(
  sessionName: string,
  prompt: RuntimeLaunchPrompt,
  handle: (prompt: RuntimeLaunchPrompt) => Promise<void>,
  now: () => number = Date.now,
): Promise<boolean> {
  if (!isThreadWaitBlockedPrompt(prompt)) return false;
  const meta = prompt._slackThreadLifecycle!;
  const eventId = meta.eventId!;
  const parentSessionKey = meta.parentSessionKey;
  if (
    !meta.requestId ||
    !parentSessionKey ||
    !eventId.startsWith(`${THREAD_WAIT_BLOCKED_EVENT_PREFIX}${meta.requestId}:`)
  )
    return false;
  const session = resolveSession(sessionName);
  if (!session || session.sessionKey !== parentSessionKey) return false;
  if (!hasProducerEnvelope(prompt, session.agentId)) return false;
  // A receipt exists: this delivery id was admitted (or its outcome is unknown). Consumed, never run twice, even if
  // the thread's row has moved on to a later reminder since.
  const known = getDb()
    .prepare("SELECT 1 AS found FROM slack_thread_wait_blocked_admissions WHERE event_id = ?")
    .get(eventId);
  if (known) return true;
  if (!boundToProducer(meta.requestId, parentSessionKey, eventId)) return false;
  const claimed = executeWrite(
    getDb(),
    (db) => {
      db.prepare("DELETE FROM slack_thread_wait_blocked_admissions WHERE created_at < ?").run(
        now() - THREAD_WAIT_BLOCKED_RECEIPT_RETENTION_MS,
      );
      return (
        db
          .prepare(`
        INSERT INTO slack_thread_wait_blocked_admissions
          (event_id, request_id, parent_session_key, status, created_at)
        VALUES (?, ?, ?, 'accepting', ?) ON CONFLICT(event_id) DO NOTHING
      `)
          .run(eventId, meta.requestId, parentSessionKey, now()).changes > 0
      );
    },
    { label: "thread-wait-blocked-admit" },
  );
  // A receipt exists: this delivery id was admitted (or its outcome is unknown). Consumed, never run twice.
  if (!claimed) return true;
  try {
    await handle(prompt);
    executeWrite(
      getDb(),
      (db) =>
        db
          .prepare(
            "UPDATE slack_thread_wait_blocked_admissions SET status = 'admitted', admitted_at = ? WHERE event_id = ? AND status = 'accepting'",
          )
          .run(now(), eventId),
      { label: "thread-wait-blocked-admitted" },
    );
  } catch (error) {
    executeWrite(
      getDb(),
      (db) =>
        isRetryableStartRefusal(error)
          ? db
              .prepare("DELETE FROM slack_thread_wait_blocked_admissions WHERE event_id = ? AND status = 'accepting'")
              .run(eventId)
          : db
              .prepare(
                "UPDATE slack_thread_wait_blocked_admissions SET status = 'uncertain' WHERE event_id = ? AND status = 'accepting'",
              )
              .run(eventId),
      { label: "thread-wait-blocked-refused" },
    );
    throw error;
  }
  return true;
}

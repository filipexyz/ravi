import { executeWrite } from "../../db/write-retry.js";
import { getDb } from "../../router/router-db.js";
import { resolveSession } from "../../router/sessions.js";
import type { RuntimeLaunchPrompt } from "../../runtime/message-types.js";
import { isRetryableStartRefusal } from "../../runtime/start-admission.js";
import { THREAD_WAIT_BLOCKED_EVENT_PREFIX } from "../../threads/wait-blocked.js";
import { THREAD_WAIT_BLOCKED_EVENT_TYPE } from "../../threads/wait-blocked-event.js";

/**
 * Emission and admission of a blocked-wait reminder (22/12 review of #1525, B1 and CX-B1).
 *
 * One durable row per delivery id, from the moment the producer is about to publish it until the parent has handled
 * it. The producer writes the row (`emitted`, with the parent it is addressed to) BEFORE publishing and again, as a
 * no-op, on every resumed reservation: the identity of an emission therefore outlives the producer's own row, which
 * moves on when a reservation is released, a wait changes or the episode is replaced. The parent claims the row
 * (`emitted` to `accepting`) before the session is handed the prompt; a later copy of the same delivery id (a replay,
 * the republication at the lease, an older copy read late, a copy saved in the inbox) finds a row that is no longer
 * `emitted` and is consumed. Whichever copy arrives first is the admission; there is never a second.
 *
 * The transport only collapses a repeat inside its duplicate window (60 s), shorter than the 2 min lease, so this
 * row is the consumer's own memory, independent of that window, of a restart and of any later turn or close of the
 * thread. A delivery id nobody emitted (a prompt that only looks like a reminder) has no row: it is not recorded and
 * goes the ordinary path with its own validations.
 *
 * Like the failed-turn notice, a handoff whose outcome is unknown (`accepting` left by a stopped consumer, or any
 * error that is not a typed refusal) is never replayed: a duplicate reminder is harmless, a lost one is told again
 * by the next in the schedule (not the 4th, which nothing follows). Only a typed start refusal, which proves the
 * runtime did not accept the work, gives the row back to `emitted` so a later copy is admitted.
 */
export const THREAD_WAIT_BLOCKED_RECEIPT_RETENTION_MS = 30 * 24 * 3_600_000;

/**
 * Record, before publishing, that this delivery id is a reminder the producer emits to this parent. Idempotent: a
 * resumed reservation repeats it and changes nothing, whatever the row's state. Rows older than the retention are
 * forgotten here.
 */
export function recordThreadWaitBlockedEmission(
  input: { eventId: string; requestId: string; parentSessionKey: string },
  now: number = Date.now(),
): void {
  executeWrite(
    getDb(),
    (db) => {
      db.prepare("DELETE FROM slack_thread_wait_blocked_admissions WHERE created_at < ?").run(
        now - THREAD_WAIT_BLOCKED_RECEIPT_RETENTION_MS,
      );
      db.prepare(`
        INSERT INTO slack_thread_wait_blocked_admissions
          (event_id, request_id, parent_session_key, status, created_at)
        VALUES (?, ?, ?, 'emitted', ?) ON CONFLICT(event_id) DO NOTHING
      `).run(input.eventId, input.requestId, input.parentSessionKey, now);
    },
    { label: "thread-wait-blocked-emit" },
  );
}

export function isThreadWaitBlockedPrompt(prompt: RuntimeLaunchPrompt): boolean {
  const meta = prompt._slackThreadLifecycle;
  return (
    meta?.eventType === THREAD_WAIT_BLOCKED_EVENT_TYPE &&
    meta.eventId?.startsWith(THREAD_WAIT_BLOCKED_EVENT_PREFIX) === true
  );
}

/** The envelope the producer builds: a channel `session.return` carrying a caller context, and nothing of a task, a decision, a task report or another agent. */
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
    !prompt.taskBarrierTaskId &&
    !prompt._inheritedTaskBarrierTaskId &&
    !prompt._taskSessionKey &&
    !prompt._decisionSessionKey &&
    !prompt._taskRuntime &&
    !prompt._taskReportSourceSessionKey &&
    !prompt._taskReportAssignmentId &&
    (prompt._agentId === undefined || prompt._agentId === agentId)
  );
}

/**
 * True when this prompt is a blocked-wait reminder this function took over: handled (admitted now) or consumed as a
 * repeat of one already admitted. False for any other prompt, for a reminder that is not what the producer builds
 * (envelope, or an id nobody emitted to this parent for this thread: it is then handled like any prompt, with the
 * validations of any prompt, and never recorded).
 *
 * Residual, declared: a host agent that can publish to the parent's prompt subject and read the router database can
 * still send the real id of a reminder that was emitted and not yet delivered. The row validates identity, parent
 * and producer emission, not content.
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
  // The emission the producer recorded: this id, for this thread, addressed to this very parent. None = not ours.
  const emission = getDb()
    .prepare(
      "SELECT request_id, parent_session_key, status FROM slack_thread_wait_blocked_admissions WHERE event_id = ?",
    )
    .get(eventId) as { request_id: string; parent_session_key: string; status: string } | undefined;
  if (!emission || emission.request_id !== meta.requestId || emission.parent_session_key !== session.sessionKey)
    return false;
  // Already admitted (or its outcome unknown): consumed, never run twice, whatever the producer's row says now.
  if (emission.status !== "emitted") return true;
  const claimed = executeWrite(
    getDb(),
    (db) =>
      db
        .prepare(
          "UPDATE slack_thread_wait_blocked_admissions SET status = 'accepting' WHERE event_id = ? AND status = 'emitted'",
        )
        .run(eventId).changes > 0,
    { label: "thread-wait-blocked-admit" },
  );
  // Another consumer claimed it between the read and the write: it is that one's admission.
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
        db
          .prepare(
            isRetryableStartRefusal(error)
              ? "UPDATE slack_thread_wait_blocked_admissions SET status = 'emitted' WHERE event_id = ? AND status = 'accepting'"
              : "UPDATE slack_thread_wait_blocked_admissions SET status = 'uncertain' WHERE event_id = ? AND status = 'accepting'",
          )
          .run(eventId),
      { label: "thread-wait-blocked-refused" },
    );
    throw error;
  }
  return true;
}

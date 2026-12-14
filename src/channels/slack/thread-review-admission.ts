import { randomUUID } from "node:crypto";
import { executeWrite } from "../../db/write-retry.js";
import { pendingReviewAttempt, tryEnterReviewAttempt } from "../../handoffs/review-attempt.js";
import { isRuntimeReviewRecord, reviewFallbackKey } from "../../handoffs/review-liveness.js";
import { getDb } from "../../router/router-db.js";
import { getSession, getSessionByName } from "../../router/sessions.js";
import type { RuntimeLaunchPrompt } from "../../runtime/message-types.js";
import { RuntimeStartCapacityError } from "../../runtime/start-admission.js";
import { runThreadMutation } from "../../threads/schema-fence.js";
import { getSlackThreadLifecycle } from "./thread-lifecycle-store.js";
import { slackThreadRequestIdForKey } from "./thread-request-identity.js";

/** One logical bootstrap per automatic review, including redelivery under another transport id. */
export async function admitReviewBootstrap(
  sessionName: string,
  prompt: RuntimeLaunchPrompt,
  run: (accepted: RuntimeLaunchPrompt) => Promise<void>,
): Promise<boolean | "superseded"> {
  const meta = prompt._slackThreadLifecycle;
  if (meta?.eventType !== "thread.created") return false;
  const record = getSlackThreadLifecycle(meta.requestId);
  if (!record || !isRuntimeReviewRecord(record, slackThreadRequestIdForKey)) return false;

  const id = record.requestId;
  const successor = slackThreadRequestIdForKey(record.parentSessionKey, reviewFallbackKey(id));
  // Before the successor is durable a failed stop/open must leave this delivery runnable. Once it
  // exists we can settle the old request even while retire is waiting on external delivery.
  while (true) {
    const pending = pendingReviewAttempt(id);
    if (!pending) break;
    if (getSlackThreadLifecycle(successor)) return "superseded";
    await pending;
  }
  const leave = tryEnterReviewAttempt(id)!;
  try {
    const child = getSessionByName(sessionName);
    if (
      !child ||
      meta.parentSessionKey !== record.parentSessionKey ||
      meta.childSessionKey !== child.sessionKey ||
      meta.providerThreadId !== record.providerThreadId ||
      child.sessionKey !== (record.childSessionKey ?? `${record.parentSessionKey}:thread:${record.providerThreadId}`) ||
      prompt.prompt !== `[System] Execute: [from: ${record.parentSessionName}] ${record.initialPrompt}` ||
      prompt._turnOrigin?.producer !== "channel" ||
      prompt._turnOrigin.action !== "session.bootstrap" ||
      prompt._turnOrigin.principal?.type !== "agent" ||
      prompt._turnOrigin.principal.id !==
        (getSession(record.initiatorSessionKey ?? record.parentSessionKey)?.agentId ?? child.agentId) ||
      prompt._turnOrigin.callerContextId !== record.initiatorContextId ||
      prompt.source?.actorAgentId !== child.agentId
    )
      throw new Error("Review bootstrap identity changed before admission");

    // A claim survives an uncertain handoff. Only a proven pre-handoff capacity rejection releases it.
    const claim = randomUUID();
    const acquired = executeWrite(
      getDb(),
      (db) =>
        runThreadMutation(
          db,
          `
      UPDATE slack_thread_lifecycle SET review_start_claim = ?
      WHERE request_id = ? AND review_start_claim IS NULL AND close_sequence = 0
        AND status IN ('starting', 'open')
        AND NOT EXISTS (SELECT 1 FROM slack_thread_lifecycle WHERE request_id = ?)`,
          claim,
          id,
          successor,
        ).changes,
      { label: "review_start_claim" },
    );
    if (!acquired) return "superseded";
    try {
      await run(prompt);
    } catch (error) {
      if (error instanceof RuntimeStartCapacityError) {
        executeWrite(
          getDb(),
          (db) =>
            runThreadMutation(
              db,
              "UPDATE slack_thread_lifecycle SET review_start_claim = NULL WHERE request_id = ? AND review_start_claim = ?",
              id,
              claim,
            ),
          { label: "review_start_refused" },
        );
      }
      throw error;
    }
    return true;
  } finally {
    leave();
  }
}

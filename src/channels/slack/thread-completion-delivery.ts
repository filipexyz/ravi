import { executeWrite } from "../../db/write-retry.js";
import { getDb } from "../../router/router-db.js";
import type { ChannelOutboundFinalFailure, ChannelOutboundReceipt } from "../outbound-receipts.js";

/**
 * Delivery of the completion of a thread asked for from a chat outside Slack (#1369).
 *
 * ONE row per close (request and close sequence) holds the completion and its state. It is written before the
 * message is handed to the outbox, with the text frozen, so a retry publishes exactly the request the outbox holds.
 * The state moves forward only, each move one guarded UPDATE:
 *
 * - `pending`: no outcome yet (or not handed off yet: `handedOffAt` null);
 * - `held`: not confirmed after `THREAD_COMPLETION_HELD_AFTER_MS`; the channel may still deliver or refuse it;
 * - `delivered`: the channel accepted it (terminal);
 * - `refused`: the channel refused it for good, or a policy suppressed it (terminal; never sent again).
 *
 * `completionNoticeState` says which notice the current state owes (none, held, refused, or delivered after a hold).
 * Each destination is written with a key of that close and state, then the row records what it shows (and where the
 * Slack notice is): a crash between the two repeats a keyed no-op, and a destination already showing the state is
 * never written again, even after the outbox and its receipts are pruned (thread-lifecycle.ts,
 * `reconcileThreadCompletionDeliveries`).
 */

/** A completion not confirmed by the channel after this long is reported as held (the channel may still send it). */
export const THREAD_COMPLETION_HELD_AFTER_MS = 15 * 60_000;
export type ThreadCompletionDeliveryState = "pending" | "held" | "delivered" | "refused";
export type ThreadCompletionNoticeState = "held" | "refused" | "delivered";

export interface ThreadCompletionDelivery {
  requestId: string;
  closeSequence: number;
  idempotencyKey: string;
  /** The completion text, frozen when the close first prepared it. */
  text: string;
  state: ThreadCompletionDeliveryState;
  cause: string | null;
  handedOffAt: number | null;
  /** When the completion was reported held; kept after a later delivery or refusal. */
  heldAt: number | null;
  settledAt: number | null;
  /** The notice state the Slack thread already shows (posted or edited to), and where that message is. */
  slackShown: ThreadCompletionNoticeState | null;
  slackMessageId: string | null;
  /** The notice state the parent's inbox already holds. */
  inboxShown: ThreadCompletionNoticeState | null;
  updatedAt: number;
}

interface Row {
  request_id: string;
  close_sequence: number;
  idempotency_key: string;
  text: string;
  state: ThreadCompletionDeliveryState;
  cause: string | null;
  handed_off_at: number | null;
  held_at: number | null;
  settled_at: number | null;
  slack_shown: ThreadCompletionNoticeState | null;
  slack_message_id: string | null;
  inbox_shown: ThreadCompletionNoticeState | null;
  updated_at: number;
}

function fromRow(row: Row): ThreadCompletionDelivery {
  return {
    requestId: row.request_id,
    closeSequence: row.close_sequence,
    idempotencyKey: row.idempotency_key,
    text: row.text,
    state: row.state,
    cause: row.cause,
    handedOffAt: row.handed_off_at,
    heldAt: row.held_at,
    settledAt: row.settled_at,
    slackShown: row.slack_shown,
    slackMessageId: row.slack_message_id,
    inboxShown: row.inbox_shown,
    updatedAt: row.updated_at,
  };
}

/** The notice the completion's current state owes the operator, if any. */
export function completionNoticeState(delivery: ThreadCompletionDelivery): ThreadCompletionNoticeState | null {
  if (delivery.state === "held" || delivery.state === "refused") return delivery.state;
  if (delivery.state === "delivered" && delivery.heldAt !== null) return "delivered";
  return null;
}

/**
 * The outcome the channel recorded for the completion's key, read from Ravi's own records (outbound receipt and the
 * record of a final refusal). A send that succeeded wins over an earlier refusal under the same key.
 */
export function decideThreadCompletionDelivery(input: {
  now: number;
  handedOffAt: number;
  receipt: ChannelOutboundReceipt | null;
  finalFailure: ChannelOutboundFinalFailure | null;
}): { state: Exclude<ThreadCompletionDeliveryState, "pending">; cause: string | null } | null {
  const { receipt } = input;
  if (receipt && (receipt.state === "sent" || receipt.state === "persisted" || receipt.state === "complete")) {
    // A complete receipt with a send-phase error never reached the platform (outbound-consumer.ts).
    if (receipt.state === "complete" && receipt.lastErrorPhase === "send") {
      return { state: "refused", cause: receipt.lastErrorMessage ?? "o canal recusou o envio" };
    }
    return { state: "delivered", cause: null };
  }
  if (receipt?.state === "suppressed") {
    return {
      state: "refused",
      cause: `suprimida pela política do canal (${receipt.suppressionReason ?? "sem motivo"})`,
    };
  }
  if (input.finalFailure) return { state: "refused", cause: input.finalFailure.error };
  if (input.now - input.handedOffAt >= THREAD_COMPLETION_HELD_AFTER_MS) {
    const minutes = Math.round((input.now - input.handedOffAt) / 60_000);
    const last = receipt?.lastErrorMessage ? `; último erro do canal: ${receipt.lastErrorMessage}` : "";
    return {
      state: "held",
      cause: receipt
        ? `o canal ainda não confirmou o envio depois de ${minutes} min${last}`
        : `o canal ainda não pegou a mensagem depois de ${minutes} min`,
    };
  }
  return null;
}

/**
 * The row of this close, created with the given text when it does not exist yet. An existing row keeps the text it
 * was created with: that is the text the outbox holds for this key.
 */
export function prepareThreadCompletion(input: {
  requestId: string;
  closeSequence: number;
  idempotencyKey: string;
  text: string;
  now: number;
}): ThreadCompletionDelivery {
  executeWrite(getDb(), (db) =>
    db
      .prepare(
        `INSERT INTO slack_thread_completion_delivery
           (request_id, close_sequence, idempotency_key, text, state, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'pending', ?, ?)
         ON CONFLICT(request_id, close_sequence) DO NOTHING`,
      )
      .run(input.requestId, input.closeSequence, input.idempotencyKey, input.text, input.now, input.now),
  );
  return getThreadCompletionDelivery(input.requestId, input.closeSequence)!;
}

/** The outbox holds the message: from now on the reconciliation follows its outcome. The first time is kept. */
export function markThreadCompletionHandedOff(input: { requestId: string; closeSequence: number; now: number }): void {
  executeWrite(getDb(), (db) =>
    db
      .prepare(
        `UPDATE slack_thread_completion_delivery
         SET handed_off_at = COALESCE(handed_off_at, ?), updated_at = ?
         WHERE request_id = ? AND close_sequence = ?`,
      )
      .run(input.now, input.now, input.requestId, input.closeSequence),
  );
}

export function getThreadCompletionDelivery(requestId: string, closeSequence: number): ThreadCompletionDelivery | null {
  const row = getDb()
    .prepare("SELECT * FROM slack_thread_completion_delivery WHERE request_id = ? AND close_sequence = ?")
    .get(requestId, closeSequence) as Row | undefined;
  return row ? fromRow(row) : null;
}

/** The notice a row's state owes, in SQL (`completionNoticeState`). */
const NOTICE_SQL = `CASE WHEN state IN ('held','refused') THEN state
  WHEN state = 'delivered' AND held_at IS NOT NULL THEN 'delivered' END`;

/**
 * Completions the reconciliation looks at, by state and never by age: handed off and still open (pending or held),
 * and every one whose owed notice a destination does not show yet (the row records what each destination shows), or
 * whose Slack notice is shown but its message id is not recorded yet. A close whose destinations show its state is
 * never selected again, however old: nothing about it is re-sent after the outbox and its receipts are pruned.
 */
export function listThreadCompletionDeliveriesToReconcile(): ThreadCompletionDelivery[] {
  return (
    getDb()
      .prepare(
        `SELECT * FROM slack_thread_completion_delivery
         WHERE handed_off_at IS NOT NULL
           AND (state IN ('pending','held')
             OR (${NOTICE_SQL}) IS NOT slack_shown
             OR (${NOTICE_SQL}) IS NOT inbox_shown
             OR (slack_shown IS NOT NULL AND slack_message_id IS NULL))
         ORDER BY handed_off_at, request_id, close_sequence`,
      )
      .all() as Row[]
  ).map(fromRow);
}

/** Records what a destination now shows; called only after that destination's write was handed off. */
export function markThreadCompletionShown(input: {
  requestId: string;
  closeSequence: number;
  destination: "slack" | "inbox";
  state: ThreadCompletionNoticeState;
  now: number;
}): void {
  const column = input.destination === "slack" ? "slack_shown" : "inbox_shown";
  executeWrite(getDb(), (db) =>
    db
      .prepare(
        `UPDATE slack_thread_completion_delivery SET ${column} = ?, updated_at = ?
         WHERE request_id = ? AND close_sequence = ?`,
      )
      .run(input.state, input.now, input.requestId, input.closeSequence),
  );
}

/** Records where the Slack notice is, the first time its receipt says it (kept: the receipt is pruned later). */
export function recordThreadCompletionNoticeMessage(input: {
  requestId: string;
  closeSequence: number;
  messageId: string;
  now: number;
}): void {
  executeWrite(getDb(), (db) =>
    db
      .prepare(
        `UPDATE slack_thread_completion_delivery SET slack_message_id = COALESCE(slack_message_id, ?), updated_at = ?
         WHERE request_id = ? AND close_sequence = ?`,
      )
      .run(input.messageId, input.now, input.requestId, input.closeSequence),
  );
}

/**
 * Moves this close's completion forward, in one guarded UPDATE: `pending → held`, `pending|held → delivered` and
 * `pending|held → refused`. A terminal state (delivered, refused) never moves again. False when the move does not
 * apply (already there, terminal, or another reconciler moved it first).
 */
export function settleThreadCompletionDelivery(input: {
  requestId: string;
  closeSequence: number;
  state: Exclude<ThreadCompletionDeliveryState, "pending">;
  cause: string | null;
  now: number;
}): boolean {
  const from = input.state === "held" ? "('pending')" : "('pending','held')";
  return (
    executeWrite(getDb(), (db) =>
      db
        .prepare(
          `UPDATE slack_thread_completion_delivery
           SET state = ?, cause = ?, settled_at = ?, updated_at = ?,
               held_at = CASE WHEN ? = 'held' THEN ? ELSE held_at END
           WHERE request_id = ? AND close_sequence = ? AND state IN ${from}`,
        )
        .run(
          input.state,
          input.cause,
          input.now,
          input.now,
          input.state,
          input.now,
          input.requestId,
          input.closeSequence,
        ),
    ).changes > 0
  );
}

import { createHash, randomUUID } from "node:crypto";
import { executeWrite } from "../../db/write-retry.js";
import { getDb } from "../../router/router-db.js";
import { recordChannelOutboundFinalFailure } from "../outbound-receipts.js";
import type { SlackThreadLifecycleRecord } from "./thread-lifecycle-store.js";

type Revision = { requestId: string; id: string };
const digest = (value: string) => createHash("sha256").update(value).digest("hex");

/**
 * Every root edit is a post in the person's DM that clears the native activity indicator (2026-12-04: one
 * card edited 161 times in a morning). Within a phase the root is rewritten at most once per window; only a
 * real phase change (queued, running, waiting, closed) bypasses it.
 */
export const THREAD_CARD_COALESCE_MS = 5 * 60_000;
/**
 * Losing live data is not a transition, and neither is getting it back: a change into or out of these
 * phases waits for the window, so a flapping snapshot cannot spam the root.
 */
const NON_TRANSITION_PHASES = new Set(["unknown"]);
const NON_TRANSITION_KEYS = new Set([...NON_TRANSITION_PHASES].map(digest));
/**
 * The activity phases (ThreadCardActivity kinds; a known place is part of "queued"). Only these wait out the window after an
 * unavailable snapshot; a wait, a decision, a reopen or a close is always a transition and always rewrites.
 */
const ACTIVITY_PHASES = new Set([
  "queued",
  "starting",
  "running",
  "credential",
  "idle",
  "interrupted",
  "failed",
  "attention",
  "unknown",
]);
/** An edit Slack keeps refusing (deleted root, archived channel) stops being retried. */
const MAX_ATTEMPTS = 8;

type Row = {
  revision: string;
  state_key: string;
  phase_key: string;
  claimed_at: number;
  retry_at: number | null;
  attempts: number;
};

/**
 * A lease on an edit, not a second queue. Only a successful chat.update acknowledges this revision.
 * `state` is the projection this revision shows; a retry re-renders exactly it.
 */
export function claimCardEdit(
  record: SlackThreadLifecycleRecord,
  key: string,
  phase: string,
  now: number,
  state?: string,
  /** The wait rule retries a wait card on its own policy: the 8-claim cap is for the other writers. */
  uncapped = false,
): Revision | null {
  const revision = { requestId: record.requestId, id: randomUUID() };
  const stateKey = digest(key);
  const phaseKey = digest(phase);
  const row = getDb()
    .query(
      "SELECT revision,state_key,phase_key,claimed_at,retry_at,attempts FROM slack_thread_card_updates WHERE request_id=?",
    )
    .get(record.requestId) as Row | null;
  // The posted root already shows the neutral start state: until another projection was claimed, showing it
  // again would be a duplicate edit, however long the start takes.
  if (!row && phase === "starting" && !record.closeSequence) return null;
  const retry = row?.state_key === stateKey;
  if (retry && (row.retry_at === null || row.retry_at > now)) return null;
  if (retry && !uncapped && row.attempts >= MAX_ATTEMPTS) {
    setRetryAt(record.requestId, row.revision, null);
    return null;
  }
  const transition =
    row?.phase_key !== phaseKey &&
    (!ACTIVITY_PHASES.has(phase) ||
      (!NON_TRANSITION_PHASES.has(phase) && !(row && NON_TRANSITION_KEYS.has(row.phase_key))));
  if (!retry && row && !transition && now - row.claimed_at < THREAD_CARD_COALESCE_MS) return null;
  const attempts = retry ? row.attempts + 1 : 1;
  const retryAt = now + Math.min(3_600_000, 120_000 * 2 ** Math.min(attempts - 1, 5));
  // Compare-and-set on the revision read above, fenced by the lifecycle generation.
  const result = executeWrite(
    getDb(),
    (db) =>
      db
        .query(`
    INSERT INTO slack_thread_card_updates(request_id,revision,state_key,phase_key,claimed_at,retry_at,attempts,card_state)
    SELECT request_id,?,?,?,?,?,?,? FROM slack_thread_lifecycle
      WHERE request_id=? AND close_sequence=? AND status=? AND updated_at=?
    ON CONFLICT(request_id) DO UPDATE SET revision=excluded.revision,state_key=excluded.state_key,
      phase_key=excluded.phase_key,claimed_at=excluded.claimed_at,retry_at=excluded.retry_at,attempts=excluded.attempts,
      card_state=excluded.card_state
    WHERE slack_thread_card_updates.revision=?
  `)
        .run(
          revision.id,
          stateKey,
          phaseKey,
          now,
          retryAt,
          attempts,
          state ?? null,
          record.requestId,
          record.closeSequence,
          record.status,
          record.updatedAt,
          row?.revision ?? "",
        ),
    { label: "thread-card-claim" },
  );
  return result.changes ? revision : null;
}

/**
 * This exact projection was claimed and is not confirmed yet (waiting out its backoff). The caller has not
 * shown it: a writer that retries until shown (the wait rule) must try again, not record it as shown.
 */
export function isCardEditPending(requestId: string, key: string): boolean {
  return !!getDb()
    .query("SELECT 1 FROM slack_thread_card_updates WHERE request_id=? AND state_key=? AND retry_at IS NOT NULL")
    .get(requestId, digest(key));
}

function setRetryAt(requestId: string, revision: string, retryAt: number | null): void {
  executeWrite(
    getDb(),
    (db) =>
      db
        .query(
          "UPDATE slack_thread_card_updates SET retry_at=? WHERE request_id=? AND revision=? AND retry_at IS NOT NULL",
        )
        .run(retryAt, requestId, revision),
    { label: "thread-card-retry" },
  );
}

/**
 * Owe the closed projection in the transaction that closes the thread. A crash before the first edit
 * leaves it due, so the next reconciliation shows the close instead of an open card forever.
 */
export function markCardDue(database: ReturnType<typeof getDb>, requestId: string, state: string): void {
  database
    .query(`
    INSERT INTO slack_thread_card_updates(request_id,revision,state_key,phase_key,claimed_at,retry_at,attempts,card_state)
    VALUES (?,?,'','',0,0,0,?)
    ON CONFLICT(request_id) DO UPDATE SET revision=excluded.revision,state_key='',phase_key='',retry_at=0,
      attempts=0,card_state=excluded.card_state
  `)
    .run(requestId, `due:${randomUUID()}`, state);
}

/** The projection the latest revision shows (or owes), as recorded when it was claimed. */
export function readCardState(requestId: string): string | null {
  const row = getDb().query("SELECT card_state FROM slack_thread_card_updates WHERE request_id=?").get(requestId) as {
    card_state: string | null;
  } | null;
  return row?.card_state ?? null;
}

/**
 * Stop the sweep and remember why in one transaction. A crash before the consumer releases
 * the claim must replay the refusal, not turn the stopped edit into a superseded success.
 * A newer projection can take over during the HTTP call and keeps its own retry deadline.
 */
export function refuseInactiveCardEdit(revision: Revision, idempotencyKey: string, error: string): void {
  executeWrite(
    getDb(),
    (db) => {
      recordChannelOutboundFinalFailure({ idempotencyKey, error });
      db.query("UPDATE slack_thread_card_updates SET retry_at=NULL WHERE request_id=? AND revision=?").run(
        revision.requestId,
        revision.id,
      );
    },
    { label: "thread-card-inactive" },
  );
}

/** Slack asked to wait (Retry-After): the revision is not due before then. */
export function deferCardEdit(revision: Revision, until: number): void {
  executeWrite(
    getDb(),
    (db) =>
      db
        .query(
          "UPDATE slack_thread_card_updates SET retry_at=MAX(retry_at,?) WHERE request_id=? AND revision=? AND retry_at IS NOT NULL",
        )
        .run(until, revision.requestId, revision.id),
    { label: "thread-card-defer" },
  );
}

/**
 * A due root this pass could not project (binding changed, bridge, stale batch): look again later, not every
 * sweep. Fenced by the revision the sweep selected, so a revision claimed meanwhile (a wait the wait rule just
 * took over, a close) keeps its own deadline.
 */
export function postponeCardEdit(requestId: string, revision: string, until: number): void {
  executeWrite(
    getDb(),
    (db) =>
      db
        .query("UPDATE slack_thread_card_updates SET retry_at=? WHERE request_id=? AND revision=? AND retry_at<=?")
        .run(until, requestId, revision, until),
    { label: "thread-card-postpone" },
  );
}

/** The due revisions, by root: the sweep postpones only the revision it selected. */
export function dueCardRevisions(now: number): Map<string, string> {
  return new Map(
    (
      getDb()
        // A wait card belongs to the wait rule, which retries it itself: the sweep never selects nor postpones it.
        .query(`SELECT request_id, revision FROM slack_thread_card_updates WHERE retry_at<=?
          AND COALESCE(json_extract(card_state,'$.status'),'')<>'waiting' ORDER BY retry_at LIMIT 20`)
        .all(now) as { request_id: string; revision: string }[]
    ).map((row) => [row.request_id, row.revision]),
  );
}

export function dueCardRetries(now: number): string[] {
  return [...dueCardRevisions(now).keys()];
}

/** The earliest time Slack allows another call of this scope, durable across a runner restart. */
export function readSlackRateLimit(scope: string): number {
  const row = getDb().query("SELECT retry_until FROM slack_rate_limits WHERE scope=?").get(scope) as {
    retry_until: number;
  } | null;
  return row?.retry_until ?? 0;
}

export function recordSlackRateLimit(scope: string, until: number): void {
  executeWrite(
    getDb(),
    (db) =>
      db
        .query(`INSERT INTO slack_rate_limits(scope,retry_until) VALUES (?,?)
          ON CONFLICT(scope) DO UPDATE SET retry_until=MAX(retry_until,excluded.retry_until)`)
        .run(scope, until),
    { label: "slack-rate-limit" },
  );
}

const edits = new Map<string, Promise<unknown>>();
/** Recheck after waiting for the previous HTTP call. A delayed job must never undo a newer edit. */
export async function deliverCardEdit<T>(revision: Revision, send: () => Promise<T>): Promise<T | null> {
  const { requestId, id } = revision;
  const previous = edits.get(requestId);
  const current = (async () => {
    if (previous) await Promise.allSettled([previous]);
    if (
      !getDb()
        // A closed card never goes out once its thread reopened: the reopen's own revision replaces it.
        .query(`SELECT 1 FROM slack_thread_card_updates u LEFT JOIN slack_thread_lifecycle l ON l.request_id=u.request_id
          WHERE u.request_id=? AND u.revision=? AND u.retry_at IS NOT NULL
            AND NOT (COALESCE(json_extract(u.card_state,'$.status'),'')='closed' AND COALESCE(l.status,'closed')<>'closed')`)
        .get(requestId, id)
    )
      return null;
    const result = await send();
    executeWrite(
      getDb(),
      (db) =>
        db
          .query("UPDATE slack_thread_card_updates SET retry_at=NULL WHERE request_id=? AND revision=?")
          .run(requestId, id),
      { label: "thread-card-confirm" },
    );
    return result;
  })();
  edits.set(requestId, current);
  try {
    return await current;
  } finally {
    if (edits.get(requestId) === current) edits.delete(requestId);
  }
}

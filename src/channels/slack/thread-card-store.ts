import { createHash, randomUUID } from "node:crypto";
import { executeWrite } from "../../db/write-retry.js";
import { getDb } from "../../router/router-db.js";
import type { SlackThreadLifecycleRecord } from "./thread-lifecycle-store.js";

type Revision = { requestId: string; id: string };
const digest = (value: string) => createHash("sha256").update(value).digest("hex");

/** A lease on an edit, not a second queue. Only a successful chat.update acknowledges this revision. */
export function claimCardEdit(
  record: SlackThreadLifecycleRecord,
  key: string,
  phase: string,
  now: number,
): Revision | null {
  const revision = { requestId: record.requestId, id: randomUUID() };
  const stateKey = digest(key);
  const phaseKey = digest(phase);
  const row = getDb()
    .query("SELECT state_key,phase_key,claimed_at,retry_at,attempts FROM slack_thread_card_updates WHERE request_id=?")
    .get(record.requestId) as {
    state_key: string;
    phase_key: string;
    claimed_at: number;
    retry_at: number | null;
    attempts: number;
  } | null;
  // The newly posted root already shows the neutral start state.
  if (!row && phase === "starting" && !record.closeSequence && now - record.createdAt < 60_000) return null;
  const retry = row?.state_key === stateKey;
  if (retry && (row.retry_at === null || row.retry_at > now)) return null;
  // Collapse bursts of position, held-count and progress changes. A real phase change bypasses this window.
  if (!retry && row?.phase_key === phaseKey && now - row.claimed_at < 30_000) return null;
  const attempts = retry ? row.attempts + 1 : 1;
  const retryAt = now + Math.min(3_600_000, 120_000 * 2 ** Math.min(attempts - 1, 5));
  const result = executeWrite(
    getDb(),
    (db) =>
      db
        .query(`
    INSERT INTO slack_thread_card_updates(request_id,revision,state_key,phase_key,claimed_at,retry_at,attempts)
    SELECT request_id,?,?,?,?,?,? FROM slack_thread_lifecycle
      WHERE request_id=? AND close_sequence=? AND status=? AND updated_at=?
    ON CONFLICT(request_id) DO UPDATE SET revision=excluded.revision,state_key=excluded.state_key,
      phase_key=excluded.phase_key,claimed_at=excluded.claimed_at,retry_at=excluded.retry_at,attempts=excluded.attempts
    WHERE (slack_thread_card_updates.state_key<>excluded.state_key AND
       (slack_thread_card_updates.phase_key<>excluded.phase_key OR slack_thread_card_updates.claimed_at<=?))
       OR (slack_thread_card_updates.state_key=excluded.state_key AND slack_thread_card_updates.retry_at<=?)
  `)
        .run(
          revision.id,
          stateKey,
          phaseKey,
          now,
          retryAt,
          attempts,
          record.requestId,
          record.closeSequence,
          record.status,
          record.updatedAt,
          now - 30_000,
          now,
        ),
    { label: "thread-card-claim" },
  );
  return result.changes ? revision : null;
}

/** A rejected enqueue did not reach Slack. Leave the latest revision due for the next reconciliation. */
export function retryCardEdit(revision: Revision): void {
  executeWrite(
    getDb(),
    (db) =>
      db
        .query(
          "UPDATE slack_thread_card_updates SET retry_at=0 WHERE request_id=? AND revision=? AND retry_at IS NOT NULL",
        )
        .run(revision.requestId, revision.id),
    { label: "thread-card-retry" },
  );
}

export function dueCardRetries(now: number): string[] {
  return (
    getDb()
      .query("SELECT request_id FROM slack_thread_card_updates WHERE retry_at<=? ORDER BY retry_at LIMIT 20")
      .all(now) as { request_id: string }[]
  ).map((row) => row.request_id);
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
        .query("SELECT 1 FROM slack_thread_card_updates WHERE request_id=? AND revision=? AND retry_at IS NOT NULL")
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

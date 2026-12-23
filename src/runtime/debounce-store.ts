import { getDb } from "../router/router-db.js";
import { ensureLocalInboxSchema } from "../inbox/local-db.js";
import { RecoveryTargetChanged } from "./start-admission.js";
import { configStore } from "../config-store.js";
import { startAgentId } from "../threads/child-agent.js";
import { recoveryTarget, releasedInput, resolveNativeWake, type RuntimeLaunchPrompt } from "./message-types.js";

// A timer can outlive SESSION_PROMPTS. Keep the receipt separate from
// work_pause_inputs so the release sweep cannot race the live timer.
export function debounceRecorded(receipt: string): boolean {
  return !!getDb().query("SELECT 1 FROM runtime_debounce_inputs WHERE receipt=?").get(receipt);
}

// A timer is addressed by a reusable name. Only the original session generation owns its text.
export function ownsWaitingDebounce(receipt: string, name: string): boolean {
  return !!getDb()
    .query(`SELECT 1 FROM runtime_debounce_inputs d
    JOIN sessions s ON s.session_key=d.session_key AND s.created_at=d.session_created_at
    WHERE d.receipt=? AND d.state='waiting' AND coalesce(s.name,s.session_key)=?`)
    .get(receipt, name);
}

// The producer envelope is untrusted. Always release with admitted=0 through dispatcher.handlePrompt.
export function stageDebounce(sessionKey: string, receipt: string, prompt: RuntimeLaunchPrompt) {
  const expected = prompt[recoveryTarget];
  const target = getDb()
    .query(`INSERT INTO runtime_debounce_inputs
    (receipt,session_key,session_created_at,payload,state,updated_at)
    SELECT ?,session_key,created_at,?,'waiting',? FROM sessions WHERE session_key=?
      AND (? IS NULL OR (session_key=? AND created_at=?))
    RETURNING session_key AS sessionKey,session_created_at AS createdAt`)
    .get(
      receipt,
      JSON.stringify(prompt._nativeWakeId ? { ...prompt, prompt: "" } : prompt),
      Date.now(),
      sessionKey,
      expected?.sessionKey ?? null,
      expected?.sessionKey ?? null,
      expected?.createdAt ?? null,
    ) as { sessionKey: string; createdAt: number } | null;
  if (!target && expected) throw new RecoveryTargetChanged();
  if (!target) throw new Error("Debounce needs a persisted session");
  return target;
}

// Only before handoff. After a provider accepts input, a rename must never cause replay.
export function assertRecoveryTarget(prompt: RuntimeLaunchPrompt, name: string, liveKey?: string): void {
  const resolve = prompt[resolveNativeWake];
  if (resolve && resolve() !== name) throw new RecoveryTargetChanged();
  const target = prompt[recoveryTarget];
  if (!target) return;
  // An ordinary pause cannot grant a fallback. A host-bound release can keep
  // the exact executor it already had. The session and start agent must still match below.
  if (target.agentId) {
    const config = configStore.getConfig();
    const owner = prompt[releasedInput]?.owner;
    if (
      !config.agents[target.agentId] &&
      (!owner ||
        owner.agentId !== target.agentId ||
        owner.sessionKey !== target.sessionKey ||
        owner.createdAt !== target.createdAt ||
        owner.executorId !== config.agents[config.defaultAgent]?.id)
    )
      throw new RecoveryTargetChanged();
  }
  if (target.expired?.()) throw new RecoveryTargetChanged();
  if (liveKey && liveKey !== target.sessionKey) throw new RecoveryTargetChanged();
  const session = getDb()
    .query("SELECT agent_id FROM sessions WHERE session_key=? AND created_at=? AND coalesce(name,session_key)=?")
    .get(target.sessionKey, target.createdAt, name) as { agent_id: string | null } | null;
  if (!session) throw new RecoveryTargetChanged();
  // A released input runs only as the agent it was accepted for, with the start's own precedence: a thread child's
  // chosen agent, else the one the prompt names, else the session's (COR-N1 of b3b94e5; SEG-N1 of 52cfd84).
  if (target.agentId && startAgentId(target.sessionKey, session.agent_id, prompt._agentId) !== target.agentId)
    throw new RecoveryTargetChanged();
}

// The note never becomes a separate turn. Its receipt and the revised
// carrier commit together, before the note can be acknowledged.
export function attachDebounceNote(
  carrier: string,
  name: string,
  note: string | undefined,
  joined: RuntimeLaunchPrompt,
  saveNotes?: () => void,
): void {
  const db = getDb();
  db.transaction(() => {
    if (!ownsWaitingDebounce(carrier, name)) throw new Error("Debounce target changed");
    saveNotes?.();
    const changed = db
      .query(`UPDATE runtime_debounce_inputs SET payload=?,updated_at=?
      WHERE receipt=? AND state='waiting'`)
      .run(
        JSON.stringify({
          ...joined,
          ...(saveNotes ? { prompt: "", commands: undefined } : {}),
          _workReceipt: undefined,
        }),
        Date.now(),
        carrier,
      ).changes;
    if (!changed) throw new Error("Debounce carrier no longer waiting");
    // A note replayed from pause already has a durable receipt in the release queue.
    if (!note) return;
    db.query(`INSERT INTO runtime_debounce_inputs(receipt,session_key,session_created_at,state,updated_at)
      SELECT ?,session_key,session_created_at,'settled',? FROM runtime_debounce_inputs WHERE receipt=?`).run(
      note,
      Date.now(),
      carrier,
    );
  }).immediate();
}

export function markDebounceAttempt(receipts: string[], starting: boolean, name: string): void {
  const db = getDb();
  db.transaction(() => {
    const update = db.query(`UPDATE runtime_debounce_inputs SET state=?,updated_at=? WHERE receipt=? AND state=?`);
    for (const receipt of receipts) {
      if (starting && !ownsWaitingDebounce(receipt, name)) throw new Error("Debounce target changed");
      if (
        !update.run(starting ? "attempting" : "waiting", Date.now(), receipt, starting ? "waiting" : "attempting")
          .changes
      )
        throw new Error("Debounce receipt no longer owned");
    }
  }).immediate();
}

export function settleDebounce(receipt: string): void {
  getDb()
    .query("UPDATE runtime_debounce_inputs SET state='settled',payload=NULL,updated_at=? WHERE receipt=?")
    .run(Date.now(), receipt);
}

// The last refusal returns the batch to waiting. A boot, a timer sweep or a rename
// can now win before any individual receipt reaches the inbox.
export function transferDebounceToInbox<T>(
  receipt: string,
  name: string,
  save: (target: { sessionKey: string; createdAt: number }) => T,
): T | undefined {
  ensureLocalInboxSchema();
  const db = getDb();
  return db
    .transaction(() => {
      const row = db
        .query("SELECT session_key,session_created_at FROM runtime_debounce_inputs WHERE receipt=? AND state='waiting'")
        .get(receipt) as { session_key: string; session_created_at: number } | null;
      if (!row) return undefined;
      if (!ownsWaitingDebounce(receipt, name)) {
        // Let the release queue resolve the original key, never the replacement name.
        releaseDebounce(receipt);
        return undefined;
      }
      const saved = save({ sessionKey: row.session_key, createdAt: row.session_created_at });
      settleDebounce(receipt);
      return saved;
    })
    .immediate();
}

// If a pause takes the combined envelope during backoff, the release
// queue and all original receipts must change ownership together.
export function holdDebounceBatch(receipts: string[], name: string, transfer: () => boolean): boolean {
  return getDb()
    .transaction(() => {
      if (!receipts.every((receipt) => ownsWaitingDebounce(receipt, name))) throw new Error("Debounce target changed");
      if (!transfer()) return false;
      for (const receipt of receipts) settleDebounce(receipt);
      return true;
    })
    .immediate();
}

// Only unstarted work moves to the session-fenced release queue. A timer
// receipt proves ownership, not admission. Recheck the current binding on
// release. The release path supplies no defer callback, so it cannot rebuffer.
export function releaseDebounce(receipt?: string): void {
  const db = getDb();
  ensureLocalInboxSchema();
  db.transaction(() => {
    const where = receipt ? "receipt=? AND state='waiting'" : "state='waiting'";
    const args = receipt ? [receipt] : [];
    db.query(`INSERT OR IGNORE INTO work_pause_inputs(receipt,session_key,session_created_at,payload,state,admitted)
      SELECT receipt,session_key,session_created_at,payload,'waiting',0
      FROM runtime_debounce_inputs d WHERE ${where} AND payload IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM inbox_items i WHERE i.dedupe_key=d.receipt)
      ORDER BY d.rowid`).run(...args);
    db.query(`DELETE FROM runtime_debounce_inputs WHERE ${where}`).run(...args);
  }).immediate();
}

export function pruneDebounceReceipts(): void {
  // Ambiguous handoffs must never replay. Retain their fence without user text.
  getDb()
    .query(
      "UPDATE runtime_debounce_inputs SET payload=NULL WHERE state='attempting' AND payload IS NOT NULL AND updated_at<=?",
    )
    .run(Date.now() - 24 * 60 * 60_000);
  // Keep empty receipts for longer than both stream retention and ack_wait.
  getDb()
    .query("DELETE FROM runtime_debounce_inputs WHERE state='settled' AND updated_at<?")
    .run(Date.now() - 10 * 60_000);
}

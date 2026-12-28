import { createHash } from "node:crypto";
import {
  findLocalInboxItemByDedupeKey,
  upsertLocalInboxItem,
  upsertLocalInboxItemInTransaction,
  peekLocalInboxItem,
  recordLocalInboxSystemEvent,
  recordLocalInboxSystemEvents,
  latestLocalInboxEventOf,
  listLocalInboxEvents,
} from "../inbox/local-db.js";
import { getDb } from "../router/router-db.js";
import { resolveRuntimePendingStartTimeoutMs } from "./session-pool.js";
import { RETAINED_START_FENCE } from "./start-admission-resume.js";
import { RETAINED_REQUEST_TTL_MS } from "./retained-request-expiry.js";
import { resolveRuntimeTurnOrigin } from "./turn-origin.js";
import { getSession, getSessionByName } from "../router/sessions.js";
import type { RuntimeLaunchPrompt } from "./message-types.js";
import type { RuntimeStartCapacitySnapshot } from "./start-admission.js";

/** Host-only receipt per restored atom. A later restart can still restore
 * a queued continuation with the same pending ID under its own epoch. */
export function restartInputReceipt(root: string, sessionKey: string, restartEpoch: string, pendingId: string) {
  const identity = { sessionKey, restartEpoch, pendingId };
  return {
    delivered: () =>
      Boolean(
        getDb()
          .prepare(`
      SELECT 1 FROM inbox_item_events
      WHERE item_id = ? AND event_type = 'bootstrap_restart_yielded'
        AND json_extract(payload_json, '$.sessionKey') = ?
        AND json_extract(payload_json, '$.restartEpoch') = ?
        AND json_extract(payload_json, '$.pendingId') = ?
      LIMIT 1`)
          .get(root, sessionKey, restartEpoch, pendingId),
      ),
    commit: () => recordLocalInboxSystemEvent(root, "bootstrap_restart_yielded", identity),
  };
}

export interface RestartLedgerInput {
  sessionKey: string;
  restartEpoch: string;
  pendingId: string;
}

const restartLedgerKey = (sessionKey: string, restartEpoch: string) =>
  `restart-input-ledger:${JSON.stringify([sessionKey, restartEpoch])}`;

/** Receipts for restored atoms that no retained root owns, such as an ordinary
 * successor queued behind the interrupted turn. One closed system item per
 * session and epoch holds their events; it is created by the first handoff,
 * never by a read. A later epoch, or a distinct request with its own pending
 * ID, never matches. */
export function restartLedgerDelivered({ sessionKey, restartEpoch, pendingId }: RestartLedgerInput): boolean {
  const ledger = findLocalInboxItemByDedupeKey(restartLedgerKey(sessionKey, restartEpoch));
  return ledger ? restartInputReceipt(ledger.id, sessionKey, restartEpoch, pendingId).delivered() : false;
}

/** True once the provider confirmed any input of this restart: its turn ran, so its task report was delivered. */
export function restartEpochTakenByProvider(sessionKey: string, restartEpoch: string): boolean {
  return Boolean(findLocalInboxItemByDedupeKey(restartLedgerKey(sessionKey, restartEpoch)));
}

/** Records every handoff of one provider turn in a single transaction. A failed
 * write leaves none of them marked delivered. */
export function commitRestartLedgerReceipts(inputs: readonly RestartLedgerInput[]): string[] {
  const ledgers = new Map<string, string>();
  const events: Array<{ itemId: string; eventType: string; payload: Record<string, unknown> }> = [];
  for (const input of inputs) {
    const key = restartLedgerKey(input.sessionKey, input.restartEpoch);
    let itemId = ledgers.get(key);
    if (!itemId) {
      itemId = (
        findLocalInboxItemByDedupeKey(key) ??
        upsertLocalInboxItem({
          sourceDomain: "system",
          sourceType: "restart_input_ledger",
          sourceId: key,
          dedupeKey: key,
          title: "Restart input handoffs",
          summary: "Host-only receipts of restored inputs already handed to the provider in this restart epoch.",
          status: "done",
          priority: "low",
          actorType: "system",
          metadata: { sessionKey: input.sessionKey, restartEpoch: input.restartEpoch },
        }).item
      ).id;
      ledgers.set(key, itemId);
    }
    events.push({
      itemId,
      eventType: "bootstrap_restart_yielded",
      payload: { sessionKey: input.sessionKey, restartEpoch: input.restartEpoch, pendingId: input.pendingId },
    });
  }
  return recordLocalInboxSystemEvents(events);
}

export function runtimeStartReceiptKey(
  sessionName: string,
  prompt: RuntimeLaunchPrompt,
  transportIdentity: string,
): string {
  const digest = createHash("sha256")
    .update(JSON.stringify([sessionName, transportIdentity, prompt]))
    .digest("hex");
  return `runtime-start:${digest}`;
}

export function findRejectedRuntimeStart(key: string) {
  return findLocalInboxItemByDedupeKey(key);
}

// Capture before yielding to the session lane. A missing row is an explicit
// cold start, distinct from older receipts which never recorded this fact.
export function captureStartTarget(name: string) {
  const session = getSessionByName(name) ?? getSession(name);
  return session ? { sessionKey: session.sessionKey, createdAt: session.createdAt, agentId: session.agentId } : null;
}

/** Failure propagates: the caller must not ACK unless the full envelope is durable. */
export function preserveRejectedRuntimeStart(input: {
  key: string;
  sessionName: string;
  prompt: RuntimeLaunchPrompt;
  capacity?: RuntimeStartCapacitySnapshot;
  intakeTarget?: ReturnType<typeof captureStartTarget>;
  debounceTarget?: { sessionKey: string; createdAt: number };
  waitingForBootstrap?: string;
  bootstrapTransfer?: { receipt: string; since: number; forcedTransferAt?: number };
}) {
  const existing = findRejectedRuntimeStart(input.key);
  if (existing) return { item: existing, created: false };
  const bootstrap = input.waitingForBootstrap || isBootstrap(input.prompt);
  const session =
    input.intakeTarget !== undefined
      ? input.intakeTarget
      : input.debounceTarget
        ? getSession(input.debounceTarget.sessionKey)
        : captureStartTarget(input.sessionName);
  const target = input.debounceTarget ?? (bootstrap ? undefined : session);
  const save = input.debounceTarget ? upsertLocalInboxItemInTransaction : upsertLocalInboxItem;
  return save({
    sourceDomain: "system",
    sourceType: "runtime_start_rejected",
    sourceId: input.key,
    dedupeKey: input.key,
    title: "Runtime start needs capacity",
    status: "open",
    priority: "high",
    summary: input.waitingForBootstrap
      ? `Waiting for the first instruction (receipt ${input.waitingForBootstrap}). Archive this item to discard the supplement without running it.`
      : `Session "${input.sessionName}" was refused before execution. It resumes by itself when capacity frees up (within 4 h), or with ravi sessions retained resume.`,
    assignedToAgentId: session?.agentId ?? input.prompt._agentId ?? null,
    occurredAt: input.bootstrapTransfer?.since ?? Date.now(),
    actorType: "system",
    metadata: {
      sessionKey: target?.sessionKey ?? session?.sessionKey ?? input.sessionName,
      ...(target ? { sessionCreatedAt: target.createdAt } : {}),
      ...(target === null ? { coldStart: true } : {}),
      sessionName: input.sessionName,
      prompt: input.prompt,
      ...(input.capacity ? { capacity: input.capacity } : {}),
      ...(input.waitingForBootstrap ? { waitingForBootstrap: input.waitingForBootstrap } : {}),
      ...(input.bootstrapTransfer ? { bootstrapReceipt: input.bootstrapTransfer.receipt } : {}),
      ...(input.bootstrapTransfer?.forcedTransferAt
        ? { forcedTransferAt: input.bootstrapTransfer.forcedTransferAt }
        : {}),
      providerHandoff: false,
      recovery: "auto_resume_saved_envelope",
    },
  });
}

/** A retired or mismatched instruction cannot own new input. */
export type BootstrapState = "active" | "waiting" | "cancelled" | "retired" | "unrelated";

export function isBootstrap(prompt: RuntimeLaunchPrompt): boolean {
  // A restart inherits the interrupted caller, including a bootstrap origin.
  // Its envelope is a continuation, never a new first instruction.
  if (prompt._daemonRestartResume) return false;
  const origin = resolveRuntimeTurnOrigin(prompt._turnOrigin);
  return origin?.producer === "channel" && origin.action === "session.bootstrap";
}

// Use the receipt itself, including receipts saved before the upgrade. Never read a title,
// reconstruct an instruction from a chat, or infer acceptance from a later unrelated turn.
export function retainedBootstrap(sessionKey: string) {
  const row = getDb()
    .prepare(`SELECT id FROM inbox_items
    WHERE source_domain = 'system' AND source_type = 'runtime_start_rejected'
      AND json_extract(metadata_json, '$.prompt._turnOrigin.action') = 'session.bootstrap'
      AND json_extract(metadata_json, '$.prompt._daemonRestartResume') IS NULL
      AND json_extract(metadata_json, '$.sessionKey') = ?
    ORDER BY rowid DESC LIMIT 1`)
    .get(sessionKey) as { id: string } | null;
  if (!row) return null;
  const item = peekLocalInboxItem(row.id);
  const prompt = item?.metadata.prompt as RuntimeLaunchPrompt | undefined;
  if (!item || !prompt || !isBootstrap(prompt)) return null;
  const receipt = typeof item.metadata.bootstrapReceipt === "string" ? item.metadata.bootstrapReceipt : item.id;
  const event = latestLocalInboxEventOf(item.id, [
    "resume_resumed",
    "resume_requeue_claimed",
    "resume_failed",
    "resume_invalid",
    "resume_expired",
    "resume_superseded",
    "archived",
    "dismissed",
    "done",
  ]);
  // Re-publication changes transport identity only. The original receipt
  // still owns both the deadline and the operator's abandonment decision.
  const owner = receipt === item.id ? item : peekLocalInboxItem(receipt);
  const abandoned =
    !owner ||
    (receipt === item.id ? [item] : [item, owner]).some(
      (entry) =>
        entry.status === "archived" ||
        entry.status === "dismissed" ||
        latestLocalInboxEventOf(entry.id, ["archived", "dismissed"]) !== null,
    );
  const since = owner?.occurredAt ?? owner?.createdAt ?? item.occurredAt ?? item.createdAt;
  const deadline = since + RETAINED_REQUEST_TTL_MS;
  const expired = Date.now() > deadline;
  // Trace rows and durable attempts are prepared before the generator yields.
  // Require the exact receipt at the adapter boundary, even after a restart.
  const confirmation = getDb()
    .prepare(`
    SELECT json_extract(e.payload_json, '$.bootstrapPendingId') AS heldId, EXISTS (
      SELECT 1 FROM inbox_item_events y
      WHERE y.item_id = e.item_id AND y.event_type = 'bootstrap_yielded'
        AND y.created_at BETWEEN ? AND ?
        AND json_extract(y.payload_json, '$.sessionKey') = ?
        AND CASE WHEN json_extract(e.payload_json, '$.bootstrapPendingId') IS NOT NULL
          THEN json_extract(y.payload_json, '$.pendingId') = json_extract(e.payload_json, '$.bootstrapPendingId')
          ELSE json_extract(y.payload_json, '$.runId') = json_extract(e.payload_json, '$.bootstrapRunId') END
    ) AS started FROM inbox_item_events e
    WHERE e.item_id = ? AND e.event_type = 'resume_resumed'
    ORDER BY e.rowid DESC LIMIT 1`)
    .get(since, deadline, sessionKey, item.id) as {
    heldId: string | null;
    started: number;
  } | null;
  const admitted = !abandoned && event === "resume_resumed" && Boolean(confirmation?.started);
  const ended =
    !admitted &&
    (abandoned || expired || (event !== null && event !== "resume_resumed" && event !== "resume_requeue_claimed"));
  const claim =
    event === "resume_requeue_claimed"
      ? listLocalInboxEvents(item.id)
          .reverse()
          .find((e) => e.eventType === "resume_requeue_claimed")
      : undefined;
  const forcedTransferAt = claim?.payload.forced === true ? claim.createdAt : undefined;
  return {
    item,
    prompt,
    event,
    receipt,
    since,
    admitted,
    abandoned,
    ended,
    heldId: confirmation?.heldId,
    forcedTransferAt,
  };
}

function waitingNoteIds(receipt: string): string[] {
  const row = getDb()
    .prepare(`
    SELECT payload_json FROM inbox_item_events
    WHERE item_id = ? AND event_type = 'bootstrap_notes_waiting'
    ORDER BY rowid DESC LIMIT 1`)
    .get(receipt) as { payload_json: string } | null;
  return row ? JSON.parse(row.payload_json).ids : [];
}

// Modify the durable set by identity. A second note can arrive while a carrier
// is awaiting app hooks, when its earlier notes are no longer in the live list.
export function holdBootstrapNote(receipt: string, id: string): void {
  const ids = waitingNoteIds(receipt);
  if (!ids.includes(id)) recordLocalInboxSystemEvent(receipt, "bootstrap_notes_waiting", { ids: [...ids, id] });
}

export function transferBootstrapNotes(notes: readonly { inboxId?: string; rootReceipt?: string }[]): void {
  const byRoot = new Map<string, Set<string>>();
  for (const { inboxId, rootReceipt } of notes) {
    if (!inboxId || !rootReceipt) continue;
    const group = byRoot.get(rootReceipt) ?? new Set<string>();
    group.add(inboxId);
    byRoot.set(rootReceipt, group);
  }
  for (const [receipt, group] of byRoot) {
    const current = waitingNoteIds(receipt);
    const ids = current.filter((id) => !group.has(id));
    if (ids.length !== current.length) recordLocalInboxSystemEvent(receipt, "bootstrap_notes_waiting", { ids });
  }
}

export function isHeldNoteAvailable(id: string): boolean {
  const item = peekLocalInboxItem(id);
  return (
    !!item &&
    item.status !== "archived" &&
    item.status !== "dismissed" &&
    latestLocalInboxEventOf(id, ["archived", "dismissed"]) === null
  );
}

export function waitingBootstrapNotes(sessionKey: string, receipt: string) {
  const ids = waitingNoteIds(receipt);
  if (!ids.length) return [];
  // Snapshot persistence itself transfers ownership, even if the process
  // stopped between the snapshot commit and pruning the root checkpoint.
  const saved = getDb()
    .prepare(`
    SELECT json_extract(n.value, '$.inboxId') AS id
    FROM daemon_restart_session_snapshots s,
         json_each(s.pending_messages_json) m, json_each(m.value, '$.boundNotes') n
    WHERE s.session_key = ? AND json_extract(n.value, '$.rootReceipt') = ?`)
    .all(sessionKey, receipt) as { id: string }[];
  const transferred = new Set(saved.map(({ id }) => id));
  return ids.flatMap((id) => {
    if (transferred.has(id) || !isHeldNoteAvailable(id)) return [];
    const item = peekLocalInboxItem(id);
    const prompt = item?.metadata.prompt as RuntimeLaunchPrompt | undefined;
    if (
      !prompt?._skipTurn ||
      item?.sourceDomain !== "system" ||
      item.sourceType !== "runtime_start_rejected" ||
      item.metadata.sessionKey !== sessionKey ||
      item.metadata.waitingForBootstrap !== receipt ||
      latestLocalInboxEventOf(id, ["resume_resumed", "resume_failed"]) !== "resume_resumed"
    )
      return [];
    return [{ id, prompt }];
  });
}

/** FIFO across live intake, resume snapshots, and separate capacity lanes. */
export function firstBootstrapDependent(receipt: string) {
  const now = Date.now();
  const { claimEvents, releaseEvents } = RETAINED_START_FENCE;
  const events = [...claimEvents, ...releaseEvents];
  // An interrupted claim is never runnable again, even if reading the receipt
  // changes its status to seen. Bound only its place in line, never its fence.
  return getDb()
    .prepare(`
    SELECT i.id, i.status FROM inbox_items i
    LEFT JOIN inbox_item_events e ON e.rowid = (
      SELECT ev.rowid FROM inbox_item_events ev WHERE ev.item_id = i.id
        AND ev.event_type IN (${events.map(() => "?").join(",")})
      ORDER BY ev.created_at DESC, ev.rowid DESC LIMIT 1)
    WHERE i.source_domain = 'system' AND i.source_type = 'runtime_start_rejected'
      AND json_extract(i.metadata_json, '$.waitingForBootstrap') = ?
      AND i.status IN ('open','seen','assigned','snoozed')
      AND COALESCE(i.occurred_at,i.created_at) >= ?
      AND (i.status = 'snoozed' OR e.event_type IN (${releaseEvents.map(() => "?").join(",")})
        OR COALESCE(e.created_at,i.updated_at) >= ? OR (e.rowid IS NULL AND i.status != 'assigned'))
    ORDER BY COALESCE(i.occurred_at,i.created_at), i.rowid LIMIT 1`)
    .get(
      ...events,
      receipt,
      now - RETAINED_REQUEST_TTL_MS,
      ...releaseEvents,
      now - resolveRuntimePendingStartTimeoutMs(),
    ) as { id: string; status: string } | null;
}

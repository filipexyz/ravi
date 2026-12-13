import { createHash } from "node:crypto";
import {
  findLocalInboxItemByDedupeKey,
  upsertLocalInboxItem,
  peekLocalInboxItem,
  latestLocalInboxEventOf,
} from "../inbox/local-db.js";
import { getDb } from "../router/router-db.js";
import { RETAINED_REQUEST_TTL_MS } from "./retained-request-expiry.js";
import { resolveRuntimeTurnOrigin } from "./turn-origin.js";
import { getSessionByName } from "../router/sessions.js";
import type { RuntimeLaunchPrompt } from "./message-types.js";
import type { RuntimeStartCapacitySnapshot } from "./start-admission.js";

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

/** Failure propagates: the caller must not ACK unless the full envelope is durable. */
export function preserveRejectedRuntimeStart(input: {
  key: string;
  sessionName: string;
  prompt: RuntimeLaunchPrompt;
  capacity?: RuntimeStartCapacitySnapshot;
  waitingForBootstrap?: string;
  bootstrapReceipt?: string;
}) {
  const existing = findRejectedRuntimeStart(input.key);
  if (existing) return { item: existing, created: false };
  const session = getSessionByName(input.sessionName);
  return upsertLocalInboxItem({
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
    occurredAt: Date.now(),
    actorType: "system",
    metadata: {
      sessionKey: session?.sessionKey ?? input.sessionName,
      sessionName: input.sessionName,
      prompt: input.prompt,
      ...(input.capacity ? { capacity: input.capacity } : {}),
      ...(input.waitingForBootstrap ? { waitingForBootstrap: input.waitingForBootstrap } : {}),
      ...(input.bootstrapReceipt ? { bootstrapReceipt: input.bootstrapReceipt } : {}),
      providerHandoff: false,
      recovery: "auto_resume_saved_envelope",
    },
  });
}

/** A retired or mismatched instruction cannot own new input. */
export type BootstrapState = "active" | "waiting" | "cancelled" | "retired" | "unrelated";

export function isBootstrap(prompt: RuntimeLaunchPrompt): boolean {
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
  const since = item.occurredAt ?? item.createdAt;
  const deadline = since + RETAINED_REQUEST_TTL_MS;
  const expired = Date.now() > deadline;
  // The adapter starting a turn is the boundary. A later terminal status cannot
  // undo that start. A credential waiter can start a different run, so bind
  // that handoff to the exact input id in the durable turn attempt instead.
  const confirmation = getDb()
    .prepare(`
    SELECT json_extract(e.payload_json, '$.bootstrapPendingId') AS heldId, (
      EXISTS (SELECT 1 FROM session_turns WHERE session_key = ?
        AND run_id = json_extract(e.payload_json, '$.bootstrapRunId') AND started_at BETWEEN ? AND ?)
      OR (json_extract(e.payload_json, '$.bootstrapPendingId') IS NOT NULL AND EXISTS (
        SELECT 1 FROM runtime_turn_attempts a, json_each(a.pending_ids_json) p
        WHERE a.session_key = ? AND a.started_at BETWEEN ? AND ?
          AND p.value = json_extract(e.payload_json, '$.bootstrapPendingId')))
    ) AS started FROM inbox_item_events e
    WHERE e.item_id = ? AND e.event_type = 'resume_resumed'
    ORDER BY e.rowid DESC LIMIT 1`)
    .get(sessionKey, since, deadline, sessionKey, since, deadline, item.id) as {
    heldId: string | null;
    started: number;
  } | null;
  const admitted = event === "resume_resumed" && Boolean(confirmation?.started);
  const ended =
    !admitted && (expired || (event !== null && event !== "resume_resumed" && event !== "resume_requeue_claimed"));
  return { item, prompt, event, receipt, admitted, ended, heldId: confirmation?.heldId };
}

/** FIFO across live intake, resume snapshots, and separate capacity lanes. */
export function firstBootstrapDependent(receipt: string): string | undefined {
  const row = getDb()
    .prepare(`
    SELECT id FROM inbox_items
    WHERE source_domain = 'system' AND source_type = 'runtime_start_rejected'
      AND json_extract(metadata_json, '$.waitingForBootstrap') = ?
      AND status IN ('open','seen','assigned','snoozed')
      AND COALESCE(occurred_at,created_at) >= ?
    ORDER BY COALESCE(occurred_at,created_at), rowid LIMIT 1`)
    .get(receipt, Date.now() - RETAINED_REQUEST_TTL_MS) as { id: string } | null;
  return row?.id;
}

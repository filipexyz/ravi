import { createHash } from "node:crypto";
import {
  findLocalInboxItemByDedupeKey,
  upsertLocalInboxItem,
  peekLocalInboxItem,
  latestLocalInboxEventOf,
} from "../inbox/local-db.js";
import { getDb } from "../router/router-db.js";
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
    summary: `Session "${input.sessionName}" was refused before execution. It resumes by itself when capacity frees up (within 4 h), or with ravi sessions retained resume.`,
    assignedToAgentId: session?.agentId ?? input.prompt._agentId ?? null,
    occurredAt: Date.now(),
    actorType: "system",
    metadata: {
      sessionKey: session?.sessionKey ?? input.sessionName,
      sessionName: input.sessionName,
      prompt: input.prompt,
      ...(input.capacity ? { capacity: input.capacity } : {}),
      ...(input.waitingForBootstrap ? { waitingForBootstrap: input.waitingForBootstrap } : {}),
      providerHandoff: false,
      recovery: "auto_resume_saved_envelope",
    },
  });
}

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
  const event = latestLocalInboxEventOf(item.id, [
    "resume_resumed",
    "resume_requeue_claimed",
    "resume_failed",
    "resume_invalid",
    "resume_expired",
    "resume_superseded",
  ]);
  // A newly created runtime can still be waiting for its first input pull. Releasing
  // a human message now would let the live queue prioritize it over the bootstrap.
  const admitted =
    event === "resume_resumed" &&
    Boolean(
      getDb()
        .prepare(`
    SELECT 1 FROM inbox_item_events e
    WHERE e.item_id = ? AND e.event_type = 'resume_resumed'
      AND (json_extract(e.payload_json, '$.bootstrapRunId') IS NULL OR (
        SELECT status FROM session_turns
        WHERE session_key = ? AND run_id = json_extract(e.payload_json, '$.bootstrapRunId')
        ORDER BY started_at, rowid LIMIT 1
      ) IN ('running', 'complete'))
    LIMIT 1`)
        .get(item.id, sessionKey),
    );
  return { item, prompt, event, admitted };
}

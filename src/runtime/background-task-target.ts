import { randomUUID } from "node:crypto";
import { publishSessionPrompt } from "../omni/session-stream.js";
import { findLocalInboxItemByDedupeKey, type LocalInboxItem } from "../inbox/local-db.js";
import { manualRetainedReceipt, runtimeStartReceiptKey } from "./start-admission.js";
import { getDb } from "../router/router-db.js";
import { getSessionByName, getUnexpiredSession } from "../router/sessions.js";
import { findOpenThreadIdentity } from "../router/thread-identity.js";
import type { SessionEntry } from "../router/types.js";
import type { BackgroundWakePublisher } from "./background-work.js";
import type { RuntimeLaunchPrompt } from "./message-types.js";
import { logger } from "../utils/logger.js";

const log = logger.child("runtime:native-task-wakes");
const receiptLifetime = 86_400_000;
const reconciliationDelay = 60_000;

type Owner = Pick<SessionEntry, "sessionKey" | "agentId" | "createdAt">;
type Binding = { turnAuthority: "unrestricted"; owner: Owner; recipient: Owner; thread?: string };

// Only the local restart snapshot can carry this proof. It contains no notice text.
export type NativeWakeProof = { id: string; binding: Binding; manual?: { item: string; key: string } };

function identity({ sessionKey, agentId, createdAt }: Owner): Owner {
  return { sessionKey, agentId, createdAt };
}

function liveName(expected: Owner) {
  const row = getUnexpiredSession(expected.sessionKey);
  if (!row?.name || row.agentId !== expected.agentId || row.createdAt !== expected.createdAt) return;
  if (getSessionByName(row.name)?.sessionKey === expected.sessionKey) return row.name;
}

function resolve(binding: Binding) {
  // Receipts and admitted snapshots from before the origin gate carry no proof.
  if (binding.turnAuthority !== "unrestricted") return;
  const owner = liveName(binding.owner);
  if (!owner) return;
  if (binding.thread === undefined) return owner;
  const link = findOpenThreadIdentity(binding.owner.sessionKey);
  if (
    link?.requestId !== binding.thread ||
    link.childSessionKey !== binding.owner.sessionKey ||
    link.parentSessionKey !== binding.recipient.sessionKey
  )
    return;
  return liveName(binding.recipient);
}

function capture(owner: Owner, name: string, target: string): Binding | undefined {
  if (target === name) return { turnAuthority: "unrestricted", owner, recipient: owner };
  const link = findOpenThreadIdentity(owner.sessionKey);
  if (!link || link.childSessionKey !== owner.sessionKey || link.parentSessionKey === owner.sessionKey) return;
  const parent = getUnexpiredSession(link.parentSessionKey);
  if (parent?.name === target)
    return { turnAuthority: "unrestricted", owner, recipient: identity(parent), thread: link.requestId };
}

// The subject can be reassigned while a publish is in flight. Keep even the
// published trace preview free of task data. Only intake can load the text.
function notice(id: string) {
  return { _nativeWakeId: id, prompt: "", deliveryBarrier: "after_response", deliveryBarrierSource: "default" };
}

// Only use before calling the transport. This says nothing about earlier attempts.
export function backgroundWakePreparationError(cause: unknown) {
  const message = cause instanceof Error ? cause.message : "Could not prepare background task wake";
  return Object.assign(new Error(message, { cause }), { mayHaveRun: false });
}

// One publisher per notice. Pin both generations and the relationship before the first await.
// The broker transports only a receipt, never authority to choose another session.
export function boundTaskPublisher(
  session: Owner,
  name: string,
  publish: BackgroundWakePublisher = publishSessionPrompt,
): BackgroundWakePublisher {
  const owner = identity(session);
  let frozen: { binding: Binding; target: string; id: string } | undefined;
  return async (target, payload, options) => {
    const meta = payload._backgroundTask as RuntimeLaunchPrompt["_backgroundTask"];
    if (meta?.originTurnAuthority !== "unrestricted" || meta.originUnresolved)
      throw Object.assign(new Error("Native task has no authority for an autonomous turn"), {
        mayHaveRun: false,
        retryable: false,
      });
    if (meta.originSessionKey && !meta.originRestartEpoch) {
      const current = getUnexpiredSession(owner.sessionKey);
      if (
        meta.originSessionKey !== owner.sessionKey ||
        meta.originAgentId !== owner.agentId ||
        current?.name !== name ||
        current?.agentId !== owner.agentId ||
        current?.createdAt !== owner.createdAt
      )
        throw Object.assign(new Error("Native task outcome destination changed owner"), {
          mayHaveRun: false,
          retryable: false,
        });
    }
    let destination: string | undefined;
    try {
      if (!frozen) {
        const binding = capture(owner, name, target);
        if (!binding) throw new Error("Background task destination changed");
        frozen = { binding, target, id: randomUUID() };
      }
      destination = resolve(frozen.binding);
      if (target !== frozen.target || !destination) throw new Error("Background task destination changed");
      const db = getDb();
      const now = Date.now();
      // Only observed runs have an instance id. Boot loss already has its own
      // retry owner (an open start), and must not create a second obligation.
      const observed = meta?.instanceId;
      db.query(`INSERT INTO native_task_wakes(id, binding, expires_at, payload, message_id, retry_at)
        VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING`).run(
        frozen.id,
        JSON.stringify(frozen.binding),
        observed ? null : now + receiptLifetime,
        JSON.stringify(payload),
        options?.messageId ?? null,
        observed ? now + 18 * 60_000 : null,
      );
    } catch (cause) {
      throw backgroundWakePreparationError(cause);
    }
    await publish(destination, notice(frozen.id), options);
  };
}

// Read only the server-side envelope. No transport-supplied text, destination,
// source, work control or continuation is allowed to accompany this receipt.
export function readNativeWake(id: unknown) {
  if (typeof id !== "string" || !id) {
    log.info("Discarding native task notice without a receipt", { reason: "native_wake_unbound" });
    return;
  }
  const row = getDb()
    .query(
      "SELECT binding,payload FROM native_task_wakes WHERE id=? AND (expires_at IS NULL OR expires_at>?) AND payload IS NOT NULL",
    )
    .get(id, Date.now()) as { binding: string; payload: string } | null;
  if (!row) return;
  const binding = JSON.parse(row.binding) as Binding;
  const name = resolve(binding);
  if (!name) {
    acceptNativeWake(id);
    log.info("Native task wake discarded after destination changed", { id });
    return;
  }
  // Joined notes are local data, outside the immutable transport key.
  const { nativeNotes, ...original } = JSON.parse(row.payload);
  const prompt: RuntimeLaunchPrompt = { ...original, _nativeWakeId: id };
  const notes = nativeNotes as Pick<RuntimeLaunchPrompt, "prompt" | "commands"> | undefined;
  return { name, prompt, notes, binding };
}

// The admitted queue has its own text. Preserve only the original binding
// across credential waits, not the outbox payload or its retry obligation.
export function admittedWakeDestination(binding: Binding) {
  return resolve(binding);
}

// Called inside the timer's note transaction. Store only the appended part.
// A saved queue copy cannot replace the provider result or its authority.
export function saveNativeNotes(id: string, key: string, joined: RuntimeLaunchPrompt) {
  const wake = readNativeWake(id);
  if (
    !wake ||
    key !== runtimeStartReceiptKey(id, wake.prompt, id) ||
    !joined.prompt.startsWith(wake.prompt.prompt + "\n\n")
  )
    throw new Error("Native debounce carrier changed");
  const notes = {
    prompt: joined.prompt.slice(wake.prompt.prompt.length),
    commands: joined.commands?.slice(wake.prompt.commands?.length ?? 0),
  };
  getDb()
    .query("UPDATE native_task_wakes SET payload=json_set(payload,'$.nativeNotes',json(?)) WHERE id=?")
    .run(JSON.stringify(notes), id);
}

export function nativeWakeDestination(prompt: RuntimeLaunchPrompt) {
  return readNativeWake(prompt._nativeWakeId)?.name;
}

export function acceptNativeWake(id: string) {
  getDb()
    .query("UPDATE native_task_wakes SET payload=NULL, retry_at=NULL, expires_at=? WHERE id=? AND payload IS NOT NULL")
    .run(Date.now() + receiptLifetime, id);
}

// A manual claim atomically transfers ownership to work_pause_inputs.
// The inbox can already be done while that input still awaits capacity.
export function settleClosedNativeWake(item: LocalInboxItem) {
  const id = (item.metadata.prompt as RuntimeLaunchPrompt | undefined)?._nativeWakeId;
  if (!id || !["done", "archived", "dismissed"].includes(item.status)) return;
  const db = getDb();
  db.transaction(() => {
    const wake = readNativeWake(id);
    if (!wake || item.dedupeKey !== runtimeStartReceiptKey(id, wake.prompt, id)) return;
    const held = db
      .query("SELECT 1 FROM work_pause_inputs WHERE receipt=? AND state IN ('waiting','claimed')")
      .get(manualRetainedReceipt(item.id));
    if (!held || item.status !== "done") acceptNativeWake(id);
  }).immediate();
}

// A timer receipt can already be settled because its refusal moved to
// the inbox. Check that owner first, in the same snapshot as the queues.
export function nativeWakeAlreadyOwned(id: string, key: string): boolean {
  const db = getDb();
  return db
    .transaction(() => {
      const retained = findLocalInboxItemByDedupeKey(key);
      if (retained) {
        settleClosedNativeWake(retained);
        return true;
      }
      const owner = db
        .query(`SELECT state FROM work_pause_inputs WHERE receipt=?
          UNION ALL SELECT CASE WHEN state='attempting' AND payload IS NULL THEN 'scrubbed' ELSE state END
          FROM runtime_debounce_inputs WHERE receipt=? LIMIT 1`)
        .get(key, key) as { state: string } | null;
      if (!owner) return false;
      // Waiting, claimed and attempting still need the server envelope.
      // A notification recorded during a pause is intentionally terminal.
      if (["accepted", "recorded", "settled", "scrubbed"].includes(owner.state)) acceptNativeWake(id);
      return true;
    })
    .immediate();
}

// Only the active runtime drains this outbox. Reuse the original broker id
// even when the first publish may actually have succeeded with a lost ACK.
export async function reconcileNativeWakes(publish: BackgroundWakePublisher = publishSessionPrompt, now = Date.now()) {
  const db = getDb();
  db.query("DELETE FROM native_task_wakes WHERE expires_at <= ?").run(now);
  const rows = db
    .query("SELECT id, message_id FROM native_task_wakes WHERE retry_at<=? ORDER BY retry_at LIMIT 16")
    .all(now) as Array<{ id: string; message_id: string | null }>;
  for (const row of rows) {
    if (
      !db
        .query("UPDATE native_task_wakes SET retry_at=? WHERE id=? AND retry_at<=?")
        .run(now + reconciliationDelay, row.id, now).changes
    )
      continue;
    try {
      const wake = readNativeWake(row.id);
      if (!wake) continue;
      // Poll the durable owner instead of redelivering a known refusal.
      // This also covers external archive and a crash just after inbox close.
      if (nativeWakeAlreadyOwned(row.id, runtimeStartReceiptKey(row.id, wake.prompt, row.id))) continue;
      await publish(wake.name, notice(row.id), { messageId: row.message_id ?? undefined });
    } catch (error) {
      log.warn("Native task wake remains pending", { error, id: row.id });
    }
  }
}

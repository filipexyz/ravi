import { getDb } from "../../router/router-db.js";
import { runThreadMutation } from "../../threads/schema-fence.js";
import { decideRootOutcome, type RootIssue, type RootOutcome } from "../../threads/root-outcome.js";
import { logger } from "../../utils/logger.js";
import { reportErrorDiagnostic } from "../../utils/error-reporting.js";
import {
  buildChannelChatActionJob,
  channelOutboundRequestFingerprint,
  CHANNEL_OUTBOUND_MAX_AGE_MS,
} from "../outbound-stream.js";
import {
  ensureChannelOutboundPublishOutboxSchema,
  getChannelOutboundPublishJob,
  saveChannelOutboundPublishJob,
} from "../outbound-publish-outbox.js";
import {
  getChannelOutboundFinalFailure,
  getChannelOutboundReceipt,
  type ChannelOutboundReceipt,
} from "../outbound-receipts.js";
import {
  createSlackThreadLifecycle,
  getSlackThreadLifecycle,
  type CreateSlackThreadLifecycleInput,
  type SlackThreadLifecycleRecord,
} from "./thread-lifecycle-store.js";
import { isSlackMessageTs } from "./chat-action-target.js";

/** Compact label for a thread's requested runtime shape; undefined when nothing was pinned. */
export function slackThreadRuntimeLabel(input: {
  providerOverride?: string;
  modelOverride?: string;
  effortOverride?: string;
  thinkingLevel?: string;
}): string | undefined {
  const parts = [input.providerOverride, input.modelOverride, input.effortOverride, input.thinkingLevel]
    .map((value) => value?.trim())
    .filter((value): value is string => Boolean(value));
  return parts.length > 0 ? parts.join(" · ") : undefined;
}

const log = logger.child("channels:slack:thread-root");

function slackRootJob(record: SlackThreadLifecycleRecord, sessionName = record.parentSessionName) {
  const runtime = slackThreadRuntimeLabel(record);
  return buildChannelChatActionJob({
    sessionName,
    requestId: record.requestId,
    target: {
      channel: "slack",
      accountId: record.accountId,
      instanceId: record.instanceId,
      chatId: record.platformChatId,
      canonicalChatId: record.rootCanonicalChatId,
    },
    content: {
      type: "chat_action",
      actionId: "thread.create",
      text: record.initialPrompt ?? "",
      ...(record.requestedBy ? { requestedBy: record.requestedBy } : {}),
      ...(runtime ? { runtime } : {}),
    },
  });
}

/**
 * The root job as it was staged. The idempotency key never includes the name, so it is found after a rename; the name
 * comes from the frozen column. Rows accepted before that column existed fall back to the evidence staged for this
 * exact request (the outbox job, then the receipt). That evidence is bound by request id, job id, provider and,
 * through the fingerprint below, destination and content; the session itself can only be bound by the frozen name.
 */
function stagedRootJob(record: SlackThreadLifecycleRecord) {
  if (record.rootSessionName) return slackRootJob(record, record.rootSessionName);
  const key = slackRootJob(record).request.idempotencyKey;
  const saved = getChannelOutboundPublishJob(key);
  const savedName =
    saved && saved.jobId === record.requestId && saved.status !== "suppressed" && saved.job.jobId === record.requestId
      ? saved.job.request.origin?.sessionName
      : undefined;
  const receipt = savedName ? null : getChannelOutboundReceipt(key);
  const receiptName =
    receipt && receipt.requestId === record.requestId && receipt.jobId === record.requestId
      ? receipt.sessionName
      : undefined;
  return slackRootJob(record, savedName?.trim() || receiptName?.trim() || record.parentSessionName);
}

/**
 * A refusal settles the request only when the owner that recorded it still held the claim: release and refusal are
 * written in one transaction with the same instant (`releaseChannelOutboundReceiptClaimAsFinal`). A refusal from a
 * runner whose claim was taken over leaves another owner's claim in place; that attempt can still confirm delivery.
 */
function refusalSettled(receipt: ChannelOutboundReceipt | null, failedAt: number): boolean {
  return (
    !!receipt &&
    receipt.state === "claimed" &&
    receipt.lastErrorPhase === "send" &&
    receipt.lastErrorAt === failedAt &&
    receipt.claimExpiresAt === failedAt
  );
}

/** Only the winning insert stages the root. No network I/O inside the lifecycle transaction.
 * Schema setup precedes BEGIN IMMEDIATE. The outbox's nested Bun transaction uses a savepoint. */
export function acceptSlackThreadRoot(input: CreateSlackThreadLifecycleInput) {
  ensureChannelOutboundPublishOutboxSchema();
  const lifecycle = createSlackThreadLifecycle(input, (record) => {
    saveChannelOutboundPublishJob(slackRootJob(record));
  });
  const expected = stagedRootJob(lifecycle);
  const idempotencyKey = expected.request.idempotencyKey;
  const saved = lifecycle.status === "queued" ? getChannelOutboundPublishJob(idempotencyKey) : null;
  // Absence may mean retention discarded evidence of an actual send. Never rebuild a missing job on replay.
  const job =
    saved?.status === "pending" &&
    saved.jobId === lifecycle.requestId &&
    saved.job.jobId === lifecycle.requestId &&
    Date.now() - lifecycle.createdAt <= CHANNEL_OUTBOUND_MAX_AGE_MS &&
    channelOutboundRequestFingerprint(saved.job) === channelOutboundRequestFingerprint(expected)
      ? saved.job
      : null;
  return { lifecycle, idempotencyKey, job };
}

function observe(record: SlackThreadLifecycleRecord, now: number): RootOutcome {
  const ageMs = now - record.createdAt;
  // Beyond the delivery window, missing evidence may just be retention. Do not reopen historical work.
  if (ageMs > CHANNEL_OUTBOUND_MAX_AGE_MS) return { state: "waiting", issue: "unconfirmed" };
  const expected = stagedRootJob(record);
  const key = expected.request.idempotencyKey;
  const saved = getChannelOutboundPublishJob(key);
  const receipt = getChannelOutboundReceipt(key);
  const fingerprint = channelOutboundRequestFingerprint(expected);
  const mismatch =
    (!!saved &&
      (saved.jobId !== record.requestId ||
        saved.channelId !== "slack" ||
        (saved.status !== "suppressed" &&
          (saved.job.jobId !== record.requestId || channelOutboundRequestFingerprint(saved.job) !== fingerprint)))) ||
    (!!receipt &&
      (receipt.requestId !== record.requestId ||
        receipt.jobId !== record.requestId ||
        receipt.sessionName !== expected.request.origin.sessionName ||
        receipt.provider !== "slack" ||
        receipt.requestFingerprint !== fingerprint));
  const sent = receipt && (receipt.state === "sent" || receipt.state === "persisted" || receipt.state === "complete");
  const messageId = sent ? receipt?.platformMessageId?.trim() : undefined;
  return decideRootOutcome({
    ageMs,
    conflict: mismatch || (!!sent && (!messageId || !isSlackMessageTs(messageId))),
    pending: saved?.status === "pending",
    refused: refusalSettled(receipt, getChannelOutboundFinalFailure(key)?.failedAt ?? Number.NaN),
    suppressed: saved?.status === "suppressed" || receipt?.state === "suppressed",
    ...(messageId ? { delivery: { messageId, canonicalId: receipt?.canonicalMessageId } } : {}),
  });
}

export function rootIssueFor(record: SlackThreadLifecycleRecord, now: number): RootIssue | undefined {
  if (record.source !== "action" || record.providerThreadId || record.childSessionKey) return;
  if (record.status === "failed") {
    if (record.failureReason === "root_refused") return "refused";
    if (record.failureReason === "root_suppressed") return "suppressed";
  }
  if (record.status !== "queued") return;
  try {
    const outcome = observe(record, now);
    return outcome.state === "delivered" ? undefined : outcome.issue;
  } catch (error) {
    reportErrorDiagnostic(log, "Unable to read root evidence", error, {
      operation: "thread_root_read",
      code: record.requestId,
    });
    return "unconfirmed";
  }
}

// Bounded keyset scan. A prefix of old unresolved requests must not starve later refusals.
const cursors = new WeakMap<ReturnType<typeof getDb>, string>();
export function reconcileQueuedRoots(now: number): number {
  const db = getDb();
  const rows = db
    .query(`SELECT request_id FROM slack_thread_lifecycle WHERE status = 'queued' AND source = 'action'
    AND provider_thread_id IS NULL AND child_session_key IS NULL AND prompt_published_at IS NULL
    AND created_at >= ? AND request_id > ? ORDER BY request_id LIMIT 100`)
    .all(now - CHANNEL_OUTBOUND_MAX_AGE_MS, cursors.get(db) ?? "") as { request_id: string }[];
  cursors.set(db, rows.length === 100 ? rows[99]!.request_id : "");
  let failures = 0;
  for (const { request_id: id } of rows) {
    try {
      const record = getSlackThreadLifecycle(id);
      if (!record || record.status !== "queued" || observe(record, now).state === "waiting") continue;
      // Re-read the evidence under the writer lock. Only this exact unbound request can transition.
      db.transaction(() => {
        const current = getSlackThreadLifecycle(id);
        if (!current || current.status !== "queued") return;
        const outcome = observe(current, now);
        if (outcome.state === "waiting") return;
        const delivered = outcome.state === "delivered";
        runThreadMutation(
          db,
          `UPDATE slack_thread_lifecycle SET status = ?, provider_thread_id = ?,
          canonical_root_message_id = ?, failure_reason = ?, updated_at = ?
          WHERE request_id = ? AND status = 'queued' AND source = 'action'
            AND provider_thread_id IS NULL AND child_session_key IS NULL AND prompt_published_at IS NULL`,
          delivered ? "root_delivered" : "failed",
          delivered ? outcome.messageId : null,
          delivered ? (outcome.canonicalId ?? null) : null,
          delivered ? null : `root_${outcome.issue}`,
          now,
          id,
        );
      }).immediate();
    } catch (error) {
      failures++;
      reportErrorDiagnostic(log, "Could not reconcile thread root", error, {
        operation: "thread_root_reconcile",
        code: id,
      });
    }
  }
  return failures;
}

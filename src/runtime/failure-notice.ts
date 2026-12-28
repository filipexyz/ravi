import { createHash, randomUUID } from "node:crypto";
import { getDb } from "../router/router-db.js";
import { logger } from "../utils/logger.js";
import { isRuntimeCredentialUnavailableError, OUTAGE_REASON } from "./credential-unavailable.js";
import type { RuntimeMessageTarget } from "./host-session.js";
import type { RuntimeLaunchPrompt } from "./message-types.js";
import { isFixedPersonFailureSentence, PERSON_FAILURE_SENTENCES } from "./person-failure-sentence.js";
import {
  classifyCredentialResolutionFailureText,
  classifyPersonFailureText,
  hasProviderTextSignature,
  isRuntimeCredentialResolutionFailure,
  providerFailureStatus,
} from "./public-failure.js";
import { isTransportFailureMessage } from "./transport-failure.js";
import { classifyTurnProvenance } from "./turn-provenance.js";

const log = logger.child("runtime:failure-notice");
const PENDING_MS = 5 * 60_000;
const QUIET_MS = 4 * 60 * 60_000;

/** Inspect the actual input, never a session attachment, a previous emitter or the prompt text. */
export function failureNoticeSource(prompt: RuntimeLaunchPrompt): RuntimeMessageTarget | undefined {
  const source = prompt.source;
  if (
    !source?.channel ||
    !source.chatId ||
    source.identityProvenance?.senderKind === "bot" ||
    prompt.context?.identityProvenance?.senderKind === "bot" ||
    prompt._taskRuntime ||
    prompt._suppressFailureNotice ||
    source.actorType === "automation" ||
    source.actorType === "agent" ||
    source.actorType === "system" ||
    prompt._cliDestination ||
    prompt._turnOrigin ||
    prompt._thread ||
    prompt._jobId ||
    prompt._mcpCall ||
    prompt._taskAssignmentId ||
    prompt._decisionDeliveryId ||
    prompt._resumeStashedMessages ||
    classifyTurnProvenance({
      prompt:
        prompt.taskBarrierTaskId && prompt.taskBarrierTaskId === prompt._inheritedTaskBarrierTaskId
          ? { ...prompt, taskBarrierTaskId: undefined }
          : prompt,
    }).background
  )
    return;
  return source;
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function scopeOf(provider: string | null, target: RuntimeMessageTarget): string {
  return digest(
    JSON.stringify([
      provider,
      target.channel,
      target.accountId,
      target.instanceId ?? "",
      target.chatId,
      target.threadId ?? "",
    ]),
  );
}

// Group by the action the person can take, never by the rendered sentence, a countdown or a run id.
function actionFor(error: unknown): string | undefined {
  const text = error instanceof Error ? error.message : String(error);
  if (
    text === PERSON_FAILURE_SENTENCES.capacityExhausted ||
    text === PERSON_FAILURE_SENTENCES.providerUnavailable ||
    text === PERSON_FAILURE_SENTENCES.unknown
  )
    return "wait";
  if (text === PERSON_FAILURE_SENTENCES.recoveryExhausted) return "manual-retry";
  if (isFixedPersonFailureSentence(text)) return;
  const reason =
    isRuntimeCredentialUnavailableError(error) && error.outage
      ? OUTAGE_REASON[error.outage.kind]
      : isRuntimeCredentialResolutionFailure(text)
        ? classifyCredentialResolutionFailureText(text).reason
        : classifyPersonFailureText(text)?.reason;
  switch (reason) {
    case "invalid_request":
      return;
    case "access_blocked":
    case "access_unavailable":
    case "account_problem":
      return "access";
    case "no_credit":
      return "billing";
    case "model_unavailable":
      return "configuration";
    case undefined:
      if (
        !isTransportFailureMessage(text) &&
        !hasProviderTextSignature(text) &&
        providerFailureStatus(text) === undefined
      ) {
        // Unrelated local faults must not disappear behind a provider outage.
        return "internal:" + digest(text);
      }
  }
  return "wait";
}

export interface FailureNotice {
  scope?: string;
  state?: string;
}

/** Only opaque scope and action go to the projection. Diagnostics stay in the runtime. */
export function createFailureNotice(
  source: RuntimeMessageTarget | undefined,
  provider: string | null,
  cause: unknown,
  held = false,
): FailureNotice {
  if (!source) return {};
  const action = actionFor(cause);
  return { scope: scopeOf(provider, source), state: action ? (held ? "held:" : "failed:") + action : undefined };
}

/** One atomic reservation across concurrent sessions and process restarts. Only the notice is optional. */
export async function publishFailureNotice(
  input: FailureNotice,
  publish: (emitId: string) => Promise<void>,
  emitId: string = randomUUID(),
): Promise<boolean> {
  const { scope, state } = input;
  if (!scope) {
    log.debug("Skipped failure notice without an eligible inbound conversation");
    return false;
  }
  if (!state) {
    await publish(emitId);
    return true;
  }
  const now = Date.now();
  try {
    const db = getDb();
    const claimed = db
      .transaction(() => {
        db.run("DELETE FROM runtime_failure_notices WHERE expires_at <= ?", [now]);
        const inserted = db.run(
          `INSERT INTO runtime_failure_notices(scope,state,emit_id,expires_at)
        VALUES(?,?,?,?) ON CONFLICT DO NOTHING`,
          [scope, state, emitId, now + PENDING_MS],
        );
        // An ID replay cannot own another state or extend an unrelated incident.
        if (!inserted.changes && db.query("SELECT 1 FROM runtime_failure_notices WHERE emit_id=?").get(emitId))
          return false;
        // A recurring outage keeps *all* previously announced actions active.
        // Unrelated local faults retain their own quiet window. Never extend a missing receipt.
        db.run(
          `UPDATE runtime_failure_notices SET expires_at=? WHERE scope=? AND delivered=1
          AND (state=? OR (state NOT LIKE '%:internal:%' AND ? NOT LIKE '%:internal:%'))`,
          [now + QUIET_MS, scope, state, state],
        );
        return inserted.changes > 0;
      })
      .immediate();
    if (!claimed) return false;
  } catch (error) {
    log.warn("Could not reserve runtime failure notice", { error });
    // A storage failure must not silence a person's only notification.
  }
  // A throw may follow a durable save. Only a definitive negative receipt
  // (including a proven pre-save refusal) releases the reservation early.
  await publish(emitId);
  return true;
}

/** Freeze the exact active notices before text handoff. Deletion cascades to these
 * links, so an old reply can never settle a later reservation in the same chat. */
export function trackFailureRecovery(
  provider: string,
  source: RuntimeMessageTarget | undefined,
  replyId: string,
  completed: boolean,
): boolean {
  if (!source) return false;
  try {
    const db = getDb();
    const scope = scopeOf(provider, source);
    const destination = scopeOf(null, source);
    // A restart with no bound provider only has a conversation-level manual retry.
    const match = "(scope=? OR (scope=? AND state='failed:manual-retry')) AND expires_at>?";
    const now = Date.now();
    if (!db.query(`SELECT 1 FROM runtime_failure_notices WHERE ${match}`).get(scope, destination, now)) return false;
    return db
      .transaction(() => {
        db.run("DELETE FROM runtime_failure_replies WHERE expires_at<=?", [now]);
        if (db.query("SELECT 1 FROM runtime_failure_replies WHERE reply_id=?").get(replyId)) return false;
        return (
          db.run(
            `INSERT INTO runtime_failure_replies(reply_id,notice_id,destination,completed,expires_at)
        SELECT ?,emit_id,?,?,? FROM runtime_failure_notices WHERE ${match}`,
            [replyId, destination, Number(completed), now + QUIET_MS, scope, destination, now],
          ).changes > 0
        );
      })
      .immediate();
  } catch (error) {
    log.warn("Could not correlate a reply with a runtime failure", { error });
    return false;
  }
}

/** Direct text may be delivered before turn.complete. Native terminal text is
 * already committed before handoff. Both paths need a matching delivery. */
export function settleFailureRecovery(
  replyId: string,
  event: "completed" | "failed" | "delivered",
  target?: RuntimeMessageTarget,
): void {
  try {
    const db = getDb();
    if (!db.query("SELECT 1 FROM runtime_failure_replies WHERE reply_id=?").get(replyId)) return;
    db.transaction(() => {
      if (event === "failed") {
        db.run("DELETE FROM runtime_failure_replies WHERE reply_id=?", [replyId]);
        return;
      }
      if (event === "completed") {
        db.run("UPDATE runtime_failure_replies SET completed=1 WHERE reply_id=?", [replyId]);
      } else {
        if (!target) return;
        db.run("UPDATE runtime_failure_replies SET delivered=1 WHERE reply_id=? AND destination=?", [
          replyId,
          scopeOf(null, target),
        ]);
      }
      db.run(
        `DELETE FROM runtime_failure_notices WHERE emit_id IN (
        SELECT notice_id FROM runtime_failure_replies WHERE reply_id=? AND completed=1 AND delivered=1 AND expires_at>?
      )`,
        [replyId, Date.now()],
      );
    }).immediate();
  } catch (error) {
    log.warn("Could not settle runtime failure recovery", { error });
  }
}

/** A queued job is not a delivery. Late receipts cannot release a newer reservation. */
export function observeFailureNoticeDelivery(data: Record<string, unknown>): void {
  const { emitId, status } = data;
  if (typeof emitId !== "string" || !emitId) return;
  try {
    if (status !== "delivered" && status !== "failed" && status !== "dropped") return;
    if (data.contentType !== undefined && data.contentType !== "text") return;
    const replyId = emitId.replace(/:text:\d+$/, "");
    if (status === "delivered" && data.target && typeof data.target === "object") {
      settleFailureRecovery(replyId, "delivered", data.target as RuntimeMessageTarget);
    } else if (status !== "delivered" && data.retryable !== true && replyId === emitId) {
      settleFailureRecovery(replyId, "failed");
    }
    // Only the surviving emission settles a coalesced group. Keep each notice's
    // original emit_id for independent recovery and ignore late discarded receipts.
    const pending = "COALESCE(coalesced_into, emit_id) = ? AND delivered = 0";
    const db = getDb();
    if (!db.query(`SELECT 1 FROM runtime_failure_notices WHERE ${pending}`).get(emitId)) return;
    if (status === "delivered") {
      db.run(`UPDATE runtime_failure_notices SET delivered=1, expires_at=? WHERE ${pending}`, [
        Date.now() + QUIET_MS,
        emitId,
      ]);
    } else if (data.retryable !== true) {
      db.run(`DELETE FROM runtime_failure_notices WHERE ${pending}`, [emitId]);
    }
  } catch (error) {
    log.warn("Could not settle runtime failure notice", { error });
  }
}

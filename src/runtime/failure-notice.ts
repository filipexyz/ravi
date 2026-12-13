import { createHash, randomUUID } from "node:crypto";
import { getDb } from "../router/router-db.js";
import { logger } from "../utils/logger.js";
import { isRuntimeCredentialUnavailableError, OUTAGE_REASON } from "./credential-unavailable.js";
import type { RuntimeMessageTarget } from "./host-session.js";
import { isThreadControlPrompt, type RuntimeLaunchPrompt } from "./message-types.js";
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
    source.channel === "tui" ||
    source.actorType === "automation" ||
    prompt._cliDestination ||
    prompt._turnOrigin ||
    isThreadControlPrompt(prompt) ||
    prompt._jobId ||
    prompt._mcpCall ||
    prompt._taskAssignmentId ||
    prompt._decisionDeliveryId ||
    prompt._resumeStashedMessages ||
    classifyTurnProvenance({ prompt }).background
  )
    return;
  return source;
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function scopeOf(provider: string, target: RuntimeMessageTarget): string {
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
  provider: string,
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
  if (!scope) return false;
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
        VALUES(?,?,?,?) ON CONFLICT(scope,state) DO NOTHING`,
          [scope, state, emitId, now + PENDING_MS],
        );
        if (inserted.changes) return true;
        db.run("UPDATE runtime_failure_notices SET expires_at=? WHERE scope=? AND state=? AND delivered=1", [
          now + QUIET_MS,
          scope,
          state,
        ]);
        return false;
      })
      .immediate();
    if (!claimed) return false;
  } catch (error) {
    log.warn("Could not reserve runtime failure notice", { error });
    // A storage failure must not silence a person's only notification.
  }
  try {
    await publish(emitId);
    return true;
  } catch (error) {
    observeFailureNoticeDelivery({ emitId, status: "failed" });
    throw error;
  }
}

/** A queued job is not a delivery. Late receipts cannot release a newer reservation. */
export function observeFailureNoticeDelivery(data: Record<string, unknown>): void {
  const { emitId, status } = data;
  if (typeof emitId !== "string" || !emitId) return;
  try {
    if (status !== "delivered" && status !== "failed" && status !== "dropped") return;
    if (!getDb().query("SELECT 1 FROM runtime_failure_notices WHERE emit_id=? AND delivered=0").get(emitId)) return;
    if (status === "delivered") {
      getDb().run("UPDATE runtime_failure_notices SET delivered=1, expires_at=? WHERE emit_id=? AND delivered=0", [
        Date.now() + QUIET_MS,
        emitId,
      ]);
    } else if ((status === "failed" || status === "dropped") && data.retryable !== true) {
      getDb().run("DELETE FROM runtime_failure_notices WHERE emit_id=? AND delivered=0", [emitId]);
    }
  } catch (error) {
    log.warn("Could not settle runtime failure notice", { error });
  }
}

export function recoverFailureNotices(provider: string, source: RuntimeMessageTarget | undefined): void {
  if (!source) return;
  try {
    const scope = scopeOf(provider, source);
    if (getDb().query("SELECT 1 FROM runtime_failure_notices WHERE scope=?").get(scope)) {
      getDb().run("DELETE FROM runtime_failure_notices WHERE scope=?", [scope]);
    }
  } catch (error) {
    log.warn("Could not close runtime failure incident", { error });
  }
}

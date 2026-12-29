import { enqueueDecisionPresentations } from "./schema.js";
import { runThreadMutation } from "../threads/schema-fence.js";
import { RuntimeStartCapacityError } from "../runtime/start-admission.js";
import { randomUUID } from "node:crypto";
import { hasRuntimeInvocationContext } from "../cli/context.js";
import { readSpawnedAutomationPrincipal } from "../runtime/turn-origin.js";
import { CliExpectedError } from "../cli/expected-error.js";
import { getScopeContext, isScopeEnforced } from "../permissions/scope.js";
import { getDb } from "../router/router-db.js";
import { publishSessionPrompt } from "../omni/session-stream.js";
import type { RuntimeLaunchPrompt } from "../runtime/message-types.js";
import { buildChannelTextOutboundJob } from "../channels/outbound-stream.js";
import { publishChannelOutboundJobDurably } from "../channels/outbound-publish-outbox.js";
import { getDecision, decisionWrite } from "./store.js";
import type { Decision } from "./types.js";
import { parseDecisionQuestion } from "./question.js";
import { requireDecisionThread } from "./service.js";
import { DecisionError, DecisionDispatchRejectedError } from "./model.js";
import { logger } from "../utils/logger.js";
import { reconcileUnownedThreadDecisions } from "./owner-resolution.js";
import { reportErrorDiagnostic } from "../utils/error-reporting.js";

export interface DecisionDelivery {
  id: string;
  decisionId: string;
  kind: "question" | "answer";
  revision: number;
  status: "pending" | "publishing" | "published" | "accepting" | "delivered" | "failed" | "uncertain" | "superseded";
  attempts: number;
  nextAttemptAt: number;
  lastError: string | null;
  deliveredAt: number | null;
}
interface DeliveryRow extends DecisionDelivery {
  payload: string | null;
  transportMessageId: string | null;
  claimId: string | null;
  claimUntil: number | null;
}

const SELECT = `SELECT id,decision_id AS decisionId,kind,revision,status,attempts,next_attempt_at AS nextAttemptAt,
  last_error AS lastError,delivered_at AS deliveredAt,payload_json AS payload,transport_message_id AS transportMessageId,claim_id AS claimId,claim_until AS claimUntil FROM decision_deliveries`;

export function decisionDeliveries(decisionId: string): DecisionDelivery[] {
  return (getDb().query(`${SELECT} WHERE decision_id=? ORDER BY created_at,id`).all(decisionId) as DeliveryRow[]).map(
    ({ payload: _payload, transportMessageId: _transport, claimId: _claim, claimUntil: _until, ...publicRow }) =>
      publicRow,
  );
}

/** Authorized show only. Counts deliberately exclude all recipient and provider identifiers. */
export function decisionPresentationSummary(decision: Decision) {
  if (decision.origin.type !== "thread" || decision.ownerType !== "human") return null;
  // Only answering advances past the question. Retiring an open wait keeps its revision.
  const revision = decision.answeredAt == null ? decision.revision : decision.revision - 1;
  const rows = getDb()
    .query("SELECT state FROM decision_presentations WHERE decision_id=? AND revision=?")
    .all(decision.id, revision) as { state: string }[];
  if (!rows.length) return null;
  const counts = { pending: 0, sending: 0, sent: 0, closed: 0, unknown: 0, failed: 0 };
  for (const { state } of rows) counts[state as keyof typeof counts]++;
  const guidance = counts.unknown
    ? "Verify the existing receipt before taking action. Do not repost."
    : counts.failed
      ? "Check the recipient, origin binding and delivery logs. Do not repost."
      : null;
  return { revision, counts, guidance };
}

export interface DecisionDeliveryDeps {
  publishPrompt: typeof publishSessionPrompt;
  publishOutbound: (job: ReturnType<typeof buildChannelTextOutboundJob>) => Promise<unknown>;
}
const defaults: DecisionDeliveryDeps = {
  publishPrompt: publishSessionPrompt,
  publishOutbound: publishChannelOutboundJobDurably,
};

/** Bounded replay from the existing thread reconciler. A lost admission receipt is never guessed. */
export async function reconcileDecisionDeliveries(
  deps: DecisionDeliveryDeps = defaults,
  decisionId?: string,
): Promise<void> {
  const now = Date.now();
  if (!decisionId) assignOwnersToUnownedDecisions();
  runThreadMutation(
    getDb(),
    "UPDATE decision_deliveries SET status='uncertain',last_error='ADMISSION_OUTCOME_UNKNOWN' WHERE status='accepting' AND claim_until<?",
    now,
  );
  const rows = getDb()
    .query(`${SELECT} WHERE status IN ('pending','failed','published','publishing') AND next_attempt_at<=?
    AND (claim_until IS NULL OR claim_until<?) ${decisionId ? "AND decision_id=?" : ""} ORDER BY created_at LIMIT 25`)
    .all(now, now, ...(decisionId ? [decisionId] : [])) as DeliveryRow[];
  for (const row of rows) await deliver(row, deps);
  if (decisionId) await refreshDecisionCard(decisionId, deps);
}

/** An open thread decision with no owner reaches nobody: give it one before this pass delivers (owner-resolution). */
function assignOwnersToUnownedDecisions(): void {
  try {
    const result = reconcileUnownedThreadDecisions();
    if (result.assigned.length)
      logger.info("Unowned decisions given the installation owner", { count: result.assigned.length });
    if (result.refused)
      logger.warn("Unowned decisions left without an owner", { count: result.left, reason: result.refused });
  } catch (error) {
    // A failed pass leaves the decisions as they were; the next reconciler pass tries again.
    reportErrorDiagnostic(logger, "Unowned decision reconciliation failed", error, {
      operation: "decisions.owner.reconcile",
    });
  }
}

async function deliver(candidate: DeliveryRow, deps: DecisionDeliveryDeps): Promise<void> {
  const claim = randomUUID();
  const won = runThreadMutation(
    getDb(),
    `UPDATE decision_deliveries SET status='publishing',claim_id=?,claim_until=?,attempts=attempts+1
    WHERE id=? AND status IN ('pending','failed','published','publishing') AND next_attempt_at<=? AND (claim_until IS NULL OR claim_until<?)`,
    claim,
    Date.now() + 60_000,
    candidate.id,
    Date.now(),
    Date.now(),
  ).changes;
  if (!won) return;
  // Another reconciler may have frozen a payload since the batch was read.
  const row = getDb().query(`${SELECT} WHERE id=?`).get(candidate.id) as DeliveryRow;
  try {
    const decision = getDecision(row.decisionId)!;
    const { record, child, chat } = requireDecisionThread(decision.origin);
    if (
      (row.kind === "question" && (decision.status !== "open" || row.revision !== decision.revision)) ||
      (row.kind === "answer" && decision.status === "superseded")
    ) {
      finish(row.id, claim, "superseded");
      return;
    }
    const target = {
      channel: "slack",
      accountId: record.accountId,
      instanceId: record.instanceId,
      chatId: record.platformChatId,
      canonicalChatId: chat.id,
      threadId: record.providerThreadId,
    };
    if (row.kind === "question") {
      if (decision.ownerType === "human") {
        // Hand the adapter two references, never a public text job (even on retry of a frozen notice).
        // A crash before finish is harmless: the unique key preserves both claims and receipts.
        decisionWrite((db) => {
          enqueueDecisionPresentations(db, decision.id, row.revision);
          finish(row.id, claim, "delivered");
        });
        await refreshDecisionCard(row.decisionId, deps);
        return;
      }
      const text = decisionQuestionNotice(decision);
      const job = row.payload
        ? (JSON.parse(row.payload) as ReturnType<typeof buildChannelTextOutboundJob>)
        : buildChannelTextOutboundJob({
            requestId: row.id,
            emitId: row.id,
            idempotencyKey: row.id,
            sessionName: child.name ?? child.sessionKey,
            text,
            target,
            now: decision.updatedAt,
          });
      // Retries keep the exact outbox fingerprint even after a session rename.
      if (!row.payload)
        runThreadMutation(
          getDb(),
          "UPDATE decision_deliveries SET payload_json=? WHERE id=? AND claim_id=?",
          JSON.stringify(job),
          row.id,
          claim,
        );
      const result = await deps.publishOutbound(job);
      if (result && typeof result === "object" && "ok" in result && result.ok === false)
        throw new Error("OUTBOUND_PENDING");
      finish(row.id, claim, "delivered");
    } else {
      if (!row.payload) throw new Error("ANSWER_PAYLOAD_MISSING");
      const payload = JSON.parse(row.payload) as RuntimeLaunchPrompt;
      await deps.publishPrompt(child.name ?? child.sessionKey, payload as unknown as Record<string, unknown>, {
        messageId: row.transportMessageId ?? row.id,
      });
      // Publication is not admission. The consumer owns 'delivered'.
      runThreadMutation(
        getDb(),
        "UPDATE decision_deliveries SET status='published',claim_id=NULL,claim_until=NULL,next_attempt_at=?,last_error=NULL WHERE id=? AND claim_id=? AND status='publishing'",
        Date.now() + 60_000,
        row.id,
        claim,
      );
    }
    await refreshDecisionCard(row.decisionId, deps);
  } catch (error) {
    reportErrorDiagnostic(logger, "Decision delivery failed", error, {
      operation: "decisions.delivery.publish",
    });
    runThreadMutation(
      getDb(),
      "UPDATE decision_deliveries SET status='failed',claim_id=NULL,claim_until=NULL,next_attempt_at=?,last_error='DELIVERY_FAILED' WHERE id=? AND claim_id=? AND status='publishing'",
      Date.now() + Math.min(300_000, 30_000 * 2 ** Math.min(row.attempts - 1, 4)),
      row.id,
      claim,
    );
  }
}

async function refreshDecisionCard(decisionId: string, deps: DecisionDeliveryDeps): Promise<void> {
  try {
    const decision = getDecision(decisionId);
    if (!decision || decision.origin.type !== "thread") return;
    const { record } = requireDecisionThread(decision.origin);
    const { updateSlackThreadCard } = await import("../channels/slack/thread-lifecycle.js");
    await updateSlackThreadCard(
      record,
      { status: record.status === "closed" ? "closed" : "open" },
      { publishOutbound: deps.publishOutbound, publishPrompt: deps.publishPrompt, publishEvent: async () => {} },
    );
  } catch {
    /* A presentation failure must not change the durable admission receipt. */
  }
}

function finish(id: string, claim: string, status: "delivered" | "superseded") {
  runThreadMutation(
    getDb(),
    "UPDATE decision_deliveries SET status=?,delivered_at=?,claim_id=NULL,claim_until=NULL,last_error=NULL WHERE id=? AND claim_id=?",
    status,
    Date.now(),
    id,
    claim,
  );
}

/** Validated at the consumer, before any runtime work, independently of JetStream's dedup window. */
export async function admitDecisionAnswer(
  sessionName: string,
  prompt: RuntimeLaunchPrompt,
  handle: (prompt: RuntimeLaunchPrompt) => Promise<void>,
  deps: DecisionDeliveryDeps = defaults,
): Promise<boolean> {
  const id = prompt._decisionDeliveryId;
  if (!id) return false;
  const claimed = decisionWrite((db) => {
    const row = db.query(`${SELECT} WHERE id=? AND kind='answer'`).get(id) as DeliveryRow | null;
    if (!row) throw new DecisionError("DECISION_NOT_FOUND", "Decision delivery not found.");
    const decision = getDecision(row.decisionId)!;
    const { child } = requireDecisionThread(decision.origin);
    if (sessionName !== (child.name ?? child.sessionKey) || !row.payload)
      throw new DecisionError("DECISION_ORIGIN_MISMATCH", "Decision delivery target differs.");
    const expected = JSON.parse(row.payload) as RuntimeLaunchPrompt;
    // Never accept caller-supplied text, routing, or authority in place of the frozen answer.
    if (
      prompt.prompt !== expected.prompt ||
      JSON.stringify(prompt._turnOrigin) !== JSON.stringify(expected._turnOrigin) ||
      JSON.stringify(prompt.source) !== JSON.stringify(expected.source)
    ) {
      throw new DecisionError("DECISION_ORIGIN_MISMATCH", "Decision delivery envelope differs.");
    }
    if (["delivered", "accepting", "uncertain"].includes(row.status)) return null;
    // A replaced decision's answer never resumes work, even when its envelope was already published.
    if (row.status === "superseded" || decision.status === "superseded") return null;
    const claim = randomUUID();
    runThreadMutation(
      db,
      "UPDATE decision_deliveries SET status='accepting',claim_id=?,claim_until=? WHERE id=?",
      claim,
      Date.now() + 300_000,
      id,
    );
    return { claim, expected, decisionId: row.decisionId };
  });
  if (!claimed) return true;
  try {
    await handle(claimed.expected);
    finish(id, claimed.claim, "delivered");
    await refreshDecisionCard(claimed.decisionId, deps);
  } catch (error) {
    if (error instanceof DecisionDispatchRejectedError || error instanceof RuntimeStartCapacityError) {
      runThreadMutation(
        getDb(),
        "UPDATE decision_deliveries SET status='failed',claim_id=NULL,claim_until=NULL,next_attempt_at=?,last_error=?,transport_message_id=? WHERE id=? AND claim_id=?",
        Date.now() + 30_000,
        error instanceof RuntimeStartCapacityError ? error.code : error.reason,
        randomUUID(),
        id,
        claimed.claim,
      );
      throw error;
    }
    // The runtime may have started before throwing. Repeating would risk executing twice.
    runThreadMutation(
      getDb(),
      "UPDATE decision_deliveries SET status='uncertain',last_error='ADMISSION_OUTCOME_UNKNOWN' WHERE id=? AND claim_id=?",
      id,
      claimed.claim,
    );
    throw error;
  }
  return true;
}

export function resetFailedDecisionDeliveries(decisionId: string): void {
  if (decisionDeliveries(decisionId).some((d) => d.status === "uncertain" || d.status === "accepting")) {
    throw new DecisionError(
      "DECISION_DELIVERY_UNCERTAIN",
      "Runtime admission is uncertain. Inspect the session trace; do not replay this answer blindly.",
    );
  }
  runThreadMutation(
    getDb(),
    "UPDATE decision_deliveries SET next_attempt_at=0 WHERE decision_id=? AND status IN ('pending','failed','published')",
    decisionId,
  );
}

/** Manual recovery is deliberately terminal/operator-only; a worker cannot guess away uncertainty. */
export function validateDeliveryResolution(decisionId: string, outcome: string, evidence: string): void {
  if (
    hasRuntimeInvocationContext() ||
    readSpawnedAutomationPrincipal() ||
    isScopeEnforced(getScopeContext()) ||
    getScopeContext().sessionKey ||
    getScopeContext().sessionName
  ) {
    throw new CliExpectedError(
      "Only the local operator may resolve uncertain admission after inspecting its trace.",
      "PERMISSION_DENIED",
    );
  }
  if (!["received", "not_received"].includes(outcome) || !evidence.trim()) {
    throw new CliExpectedError(
      "Use --outcome received|not_received and --evidence with the trace finding.",
      "USAGE_ERROR",
      2,
    );
  }
  if (!decisionDeliveries(decisionId).some((d) => d.kind === "answer" && d.status === "uncertain")) {
    throw new CliExpectedError("This answer has no uncertain admission to resolve.", "DECISION_NOT_OPEN");
  }
}

export function resolveUncertainDecisionDelivery(decisionId: string, outcome: string, evidence: string): void {
  decisionWrite((db) => {
    validateDeliveryResolution(decisionId, outcome, evidence);
    const delivery = decisionDeliveries(decisionId).find((d) => d.kind === "answer" && d.status === "uncertain")!;
    runThreadMutation(
      db,
      "UPDATE decision_deliveries SET status=?,claim_id=NULL,claim_until=NULL,next_attempt_at=0,delivered_at=?,last_error=NULL,transport_message_id=CASE WHEN ?='not_received' THEN ? ELSE transport_message_id END WHERE id=? AND status='uncertain'",
      outcome === "received" ? "delivered" : "pending",
      outcome === "received" ? Date.now() : null,
      outcome,
      randomUUID(),
      delivery.id,
    );
    runThreadMutation(
      db,
      "INSERT INTO decision_history(decision_id,type,actor,snapshot_json,created_at) VALUES (?,'delivery_resolved','operator',?,?)",
      decisionId,
      JSON.stringify({ deliveryId: delivery.id, outcome, evidence: evidence.trim() }),
      Date.now(),
    );
  });
}

/**
 * The thread notice for an open question. A question asked by a wait is the wait's whole report, which reaches
 * the parent session but is not necessarily posted in the thread: the notice keeps its first line (bounded)
 * instead of repeating the full report. The owner is named by role, never by an internal contact id.
 */
export function decisionQuestionNotice(decision: Decision): string {
  const askedByWait = Boolean(
    getDb().query("SELECT 1 FROM session_handoffs WHERE decision_id = ? LIMIT 1").get(decision.id),
  );
  const owner =
    decision.ownerType === "human"
      ? "uma pessoa"
      : decision.ownerType === "agent"
        ? "um agente"
        : "ainda sem responsável";
  const structured = parseDecisionQuestion(decision.ask);
  const title = decision.key === "default" ? "**Decisão pendente**" : `**Decisão pendente: ${decision.key}**`;
  const how = "Para responder, fale com a sessão que abriu esta thread.";
  if (structured) {
    const lines = [title, "", `> ${structured.question}`];
    if (structured.options.length) lines.push("", ...structured.options.map((option) => `- ${option}`));
    if (structured.recommendation) lines.push("", `**Recomendação:** ${structured.recommendation}`);
    lines.push("", `Responsável: ${owner}. ${how}`);
    if (askedByWait) lines.push("O contexto completo está no relatório enviado a essa sessão.");
    lines.push(`_Ref. ${decision.id}_`);
    return lines.join("\n");
  }
  // The question is the asker's text: quoted line by line, so nothing it says reads as the notice's own instruction.
  const wait = askedByWait ? summarizeWaitQuestion(decision.ask) : null;
  const body = (wait ? wait.text : decision.ask.trim())
    .split("\n")
    .map((line) => (line.trim() ? `> ${line}` : ">"))
    .join("\n");
  const report = wait?.clipped ? "\n(relatório completo enviado à sessão que abriu esta thread)" : "";
  return `${title}\n\n${body}${report}\n\nResponsável: ${owner}. ${how}\n_Ref. ${decision.id}_`;
}

const WAIT_QUESTION_MAX = 280;

function summarizeWaitQuestion(ask: string): { text: string; clipped: boolean } {
  const first =
    ask
      .split("\n")
      .find((line) => line.trim())
      ?.trim() ?? ask.trim();
  const clipped = first.length > WAIT_QUESTION_MAX ? `${first.slice(0, WAIT_QUESTION_MAX - 1)}…` : first;
  return { text: clipped, clipped: clipped !== ask.trim() };
}

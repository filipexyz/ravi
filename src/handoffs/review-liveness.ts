import { RETAINED_REQUEST_TTL_MS } from "../runtime/retained-request-expiry.js";
import { tryEnterReviewAttempt } from "./review-attempt.js";
import {
  briefLens,
  REVIEW_EXECUTION_POLICY,
  reviewBriefTarget,
  reviewInstructions,
  reviewThreadKey,
  type ReviewLens,
} from "./review-dispatch.js";
import { pickFallbackReviewerRuntime, type ReviewerRuntime } from "./review-runtime.js";

/**
 * Liveness of the review the runtime opened: a reviewer that never answers, or that dies without a verdict, must not
 * hold a PR. The same review is then reopened on the fallback runtime, on the same SHA, with the real cause told to
 * the parent. Two reviews of one SHA and lens never run at once, and a fallback never falls back again.
 */
/** The part of a thread's record this rule reads. The core names no channel: any thread store that has these fits. */
export interface ReviewThreadRecord {
  initiatorContextId?: string;
  requestedBy?: string;
  requestId: string;
  status: string;
  createdAt: number;
  initialPrompt?: string;
  providerOverride?: string;
  modelOverride?: string;
  childSessionKey?: string;
  initiatorSessionKey?: string;
  parentSessionKey: string;
}

export const REVIEW_SMOKE_PREFIX = "Smoke de revisão: ";
export const REVIEW_FALLBACK_MARKER = "Revisão reaberta pelo runtime";

export type ReviewThreadKind = "review" | "smoke";

export function reviewThreadKind(prompt: string | undefined): ReviewThreadKind | null {
  if (prompt?.startsWith("Revisão independente: ")) return "review";
  if (prompt?.startsWith(REVIEW_SMOKE_PREFIX)) return "smoke";
  return null;
}

function fallbackRequest(prompt?: string): string | undefined {
  return /^Revisão reaberta pelo runtime \(origem (\S+)\): o primeiro revisor /m.exec(prompt ?? "")?.[1];
}

/** The fallback brief says why it exists; it marks the review that must not fall back a second time. */
export function isFallbackReviewPrompt(prompt: string | undefined): boolean {
  return fallbackRequest(prompt) !== undefined;
}

/** The idempotency key of the fallback for one original review: at most one, however many ticks see the failure. */
export function reviewFallbackKey(originalRequestId: string): string {
  return `review-fallback:${originalRequestId}`;
}

/**
 * Whether the runtime itself opened this thread as a review. The title is free text anyone can type, so it proves
 * nothing: the record's request id must be the one the runtime derives from the brief's own PR, SHA and lens (or, for a
 * reopened review, from the original it names). A review a person opened by hand with the same title is not checked,
 * not watched and not replaced.
 */
export function isRuntimeReviewRecord(
  record: Pick<ReviewThreadRecord, "requestId" | "initialPrompt" | "parentSessionKey">,
  requestIdForKey: (parentSessionKey: string, key: string) => string,
): boolean {
  const prompt = record.initialPrompt;
  if (reviewThreadKind(prompt) !== "review" || !prompt) return false;
  if (isFallbackReviewPrompt(prompt)) {
    const origin = fallbackRequest(prompt);
    return !!origin && record.requestId === requestIdForKey(record.parentSessionKey, reviewFallbackKey(origin));
  }
  const target = reviewBriefTarget(prompt);
  if (!target) return false;
  const lens = briefLens(prompt);
  const key = reviewThreadKey(
    { repo: target.repo, pr: target.pr, sha: target.sha },
    lens === "single" ? undefined : lens,
  );
  return record.requestId === requestIdForKey(record.parentSessionKey, key);
}

export { reviewBriefTarget };

/** What a reopened review inherits from the one it replaces: no turn is running to ask, and it never gains authority. */
export function fallbackOrigin(record: Pick<ReviewThreadRecord, "initiatorContextId" | "requestedBy">): {
  initiatorContextId?: string;
  requestedBy?: string;
} {
  return {
    ...(record.initiatorContextId ? { initiatorContextId: record.initiatorContextId } : {}),
    ...(record.requestedBy ? { requestedBy: record.requestedBy } : {}),
  };
}

/** What names one review: PR, short SHA and lens. The title line is the brief's first line. */
export function reviewIdentity(prompt: string | undefined): string | null {
  const title = /^Revisão independente: (\S+) #(\d+) @ ([0-9a-f]{7,40})/.exec(prompt ?? "");
  if (!title) return null;
  const lens = briefLens(prompt ?? "");
  return `${title[1]}#${title[2]}@${title[3]}:${lens}`;
}

export interface ReviewEvidence {
  /**
   * When the child session last showed any sign of work (a request, a tool call and its result, a message, a status).
   * A reviewer that reads the diff through tool calls and says nothing is working; only silence of every kind counts.
   */
  lastActivityAt: number | null;
  /** The latest turn of the child session, when it ever had one. */
  turn: { startedAt: number; status: string; completedAt: number | null } | null;
  /** Positive capacity evidence for this session, never inferred from a missing turn alone. */
  waitingForSlot: boolean;
  /** The reviewer reported a verdict: a handoff of its own exists. */
  hasVerdict: boolean;
  /** Latest launch only, scoped to this attempt. No raw error or credential identifier. */
  startFailure?: {
    at: number;
    reason: "held" | "credential" | "start" | "obsolete" | "expired";
    agentRestricted?: boolean;
    quotaExhausted?: boolean;
  };
}

export function reviewEndEvidence(
  requestId: string,
  event?: { timestamp: number; status: string | null; payloadJson?: unknown },
): ReviewEvidence["startFailure"] {
  if (!event || (event.status !== "obsolete" && event.status !== "expired")) return;
  if ((event.payloadJson as { requestId?: unknown } | null)?.requestId !== requestId) return;
  return { at: event.timestamp, reason: event.status };
}

export function reviewStartFailure(event?: {
  timestamp: number;
  status: string | null;
  payloadJson?: unknown;
  error?: string | null;
}): ReviewEvidence["startFailure"] {
  if (!event) return;
  if (event.status !== "failed") return;
  const payload = event.payloadJson as Record<string, unknown> | null;
  // An existing credential wait may predate the trace field. Guard its resume without discarding a live request.
  const held = payload?.credentialHold ?? event.error?.startsWith("No managed runtime credential could be resolved");
  return {
    at: event.timestamp,
    ...(payload?.credentialAgentRestricted === true ? { agentRestricted: true } : {}),
    ...(payload?.credentialQuotaExhausted === true || payload?.credentialFailureKind === "usage_limit"
      ? { quotaExhausted: true }
      : {}),
    reason: held === true ? "held" : payload?.credentialHold === false ? "credential" : "start",
  };
}

export type ReviewLivenessState =
  | { state: "ok" }
  | { state: "concluded" }
  | { state: "waiting" | "terminal"; cause: string }
  | { state: "stalled"; cause: string }
  | { state: "failed"; cause: string };

/** A failed or timed-out turn is dead at once. */
const DEAD_TURN_STATUSES = new Set(["failed", "timeout"]);
/**
 * An interrupted or aborted turn may be a restart or a new message about to resume it, so it counts only after the
 * restart-recovery window passes with nothing new.
 */
const INTERRUPTED_TURN_STATUSES = new Set(["interrupted", "aborted"]);
export const REVIEW_INTERRUPTED_GRACE_MS = 5 * 60_000;
/** A reviewer that already worked may pause between tools for longer than a mute one is allowed to stay mute. */
export const REVIEW_ACTIVE_QUIET_MIN_MINUTES = 15;

/** Pure: is this review alive, finished, silent past its limit, or dead without a verdict. */
export function decideReviewLiveness(input: {
  now: number;
  createdAt: number;
  closed: boolean;
  minutes: number;
  kind: ReviewThreadKind;
  evidence: ReviewEvidence;
}): ReviewLivenessState {
  const { evidence } = input;
  // A smoke has no verdict to report: a completed turn is its answer.
  const finished =
    input.kind === "smoke" ? input.closed || evidence.turn?.status === "complete" : input.closed || evidence.hasVerdict;
  if (finished) return { state: "concluded" };
  const turn = evidence.turn;
  const failure = evidence.startFailure;
  if (input.kind === "review" && failure && failure.at >= input.createdAt) {
    if (failure.reason === "obsolete")
      return { state: "terminal", cause: "pedido de revisão superado antes da retomada" };
    if (failure.reason === "expired")
      return { state: "terminal", cause: "o pedido de revisão expirou enquanto aguardava acesso" };
  }
  if (input.kind === "review" && !turn && failure && failure.at >= input.createdAt) {
    if (failure.reason !== "start") {
      const waiting = failure.reason === "held" && input.now - failure.at < RETAINED_REQUEST_TTL_MS;
      const causes = [
        "runtime.start sem credencial disponível antes do primeiro turno",
        ...(failure.agentRestricted ? ["Há restrição de acesso para o agente original"] : []),
        ...(failure.quotaExhausted ? ["Há perfis com cota esgotada"] : []),
        ...(waiting ? [] : ["Sem espera válida"]),
      ];
      return { state: waiting ? "waiting" : "terminal", cause: causes.join(". ") };
    }
    // A generic start failure followed by a confirmed no_slot retry is a capacity wait (#1480):
    // the attempt is preserved. Credential holds and request-level ends keep their own outcome above.
    if (evidence.waitingForSlot) return { state: "ok" };
    return { state: "failed", cause: "runtime.start falhou antes do primeiro turno" };
  }
  if (turn && turn.completedAt !== null) {
    if (DEAD_TURN_STATUSES.has(turn.status))
      return { state: "failed", cause: `the reviewer's turn ended ${turn.status} without a verdict` };
    if (INTERRUPTED_TURN_STATUSES.has(turn.status) && input.now - turn.completedAt >= REVIEW_INTERRUPTED_GRACE_MS)
      return {
        state: "failed",
        cause: `the reviewer's turn ended ${turn.status} without a verdict and nothing resumed it in ${REVIEW_INTERRUPTED_GRACE_MS / 60_000} min`,
      };
  }
  // Only the first admission can protect this attempt. A queued successor cannot hide a dead or silent turn.
  if (!turn && evidence.waitingForSlot) return { state: "ok" };
  const worked = evidence.lastActivityAt !== null;
  const quietMinutes = worked ? Math.max(input.minutes, REVIEW_ACTIVE_QUIET_MIN_MINUTES) : input.minutes;
  const quietSince = Math.max(input.createdAt, turn?.startedAt ?? 0, evidence.lastActivityAt ?? 0);
  if (input.now - quietSince >= quietMinutes * 60_000)
    return {
      state: "stalled",
      cause: worked
        ? `no sign of work in ${quietMinutes} min (${turn ? `turn ${turn.status}` : "no turn"})`
        : `no sign of work in ${input.minutes} min (${turn ? `turn ${turn.status}` : "no turn started"})`,
    };
  return { state: "ok" };
}

export interface ReviewLivenessPorts<R extends ReviewThreadRecord = ReviewThreadRecord> {
  now: () => number;
  minutes: number;
  listLive: () => R[];
  paused?: (record: R) => boolean;
  readEvidence: (record: R) => ReviewEvidence;
  /** The author's model, from the session that asked for the review. */
  authorRuntime: (record: R) => { provider: string | null; model: string | null } | null;
  /** The fallback row already opened for this review, if any. */
  fallbackExists: (record: R) => boolean;
  openFallback: (input: {
    record: R;
    runtime: ReviewerRuntime;
    message: string;
    idempotencyKey: string;
  }) => Promise<{ requestId: string } | null>;
  /** Interrupt the replaced reviewer's running turn, so it never runs beside its replacement. Throws when it cannot. */
  stop: (record: R) => Promise<void>;
  /** Stop the replaced reviewer: closes a started thread, fails one that never started. */
  retire: (record: R, reason: string, outcome?: "terminal") => Promise<void>;
  notifyParent: (record: R, text: string, outcome?: "waiting" | "terminal") => Promise<void>;
  recordHealth: (provider: string, ok: boolean, source: string, now: number) => void;
  warn?: (message: string, data: Record<string, unknown>) => void;
}

export interface ReviewLivenessResult {
  fallbacks: number;
  notified: number;
  failures: number;
}

/** Ticks in a row a reviewer's turn could not be interrupted, per thread; the parent hears of it once. */
const stopFailures = new Map<string, number>();
// A blocked reviewer stays live. Report once per outage, not on every lifecycle tick.
const waitingNotices = new Set<string>();
export const REVIEW_STOP_FAILURES_BEFORE_NOTICE = 3;

async function stopReplaced<R extends ReviewThreadRecord>(ports: ReviewLivenessPorts<R>, record: R): Promise<void> {
  try {
    await ports.stop(record);
    stopFailures.delete(record.requestId);
  } catch (error) {
    const count = (stopFailures.get(record.requestId) ?? 0) + 1;
    stopFailures.set(record.requestId, count);
    if (count === REVIEW_STOP_FAILURES_BEFORE_NOTICE && !ports.paused?.(record)) {
      await ports.notifyParent(
        record,
        `A revisão ${reviewIdentity(record.initialPrompt) ?? record.requestId} não responde e não consegui interromper o turno dela em ${count} tentativas seguidas (${error instanceof Error ? error.message : String(error)}). Não abri outra para não rodar duas; decida: interrompa a thread à mão ou despache outra revisão.`,
      );
    }
    throw error;
  }
}

export function buildFallbackBrief(
  prompt: string,
  input: { cause: string; from: string; to: string; origin: string },
): string {
  // A review opened before per-attempt allocation may still be awaiting its first fallback.
  const target = reviewBriefTarget(prompt);
  const start = prompt.lastIndexOf("\nComo revisar:\n");
  const brief =
    start >= 0 && target ? prompt.slice(0, start + 1) + reviewInstructions(target, briefLens(prompt)) : prompt;
  return [
    brief.trimEnd(),
    ...(brief.includes(REVIEW_EXECUTION_POLICY)
      ? []
      : [
          REVIEW_EXECUTION_POLICY,
          "Este brief é anterior à regra. Ignore comandos de execução acima e faça apenas leitura estática.",
        ]),
    "",
    `${REVIEW_FALLBACK_MARKER} (origem ${input.origin}): o primeiro revisor (${input.from}) não concluiu (${input.cause}). Esta é a mesma revisão, no mesmo SHA, em ${input.to}; revise você mesma e termine com o REGISTRO como indicado acima.`,
  ].join("\n");
}

/**
 * One pass over the live reviews and smokes. A stalled or dead review is reopened once on the fallback runtime and
 * its parent told why; a smoke only records the provider's health. Never throws for one thread: a failure on a
 * thread is counted and the next one still runs.
 */
export async function reconcileReviewLiveness<R extends ReviewThreadRecord>(
  ports: ReviewLivenessPorts<R>,
): Promise<ReviewLivenessResult> {
  const result: ReviewLivenessResult = { fallbacks: 0, notified: 0, failures: 0 };
  const now = ports.now();
  const records = ports.listLive();
  const judge = (record: R, kind: ReviewThreadKind) =>
    decideReviewLiveness({
      now,
      createdAt: record.createdAt,
      closed: record.status === "closed",
      minutes: ports.minutes,
      kind,
      evidence: ports.readEvidence(record),
    });
  const judged = records.flatMap((record) => {
    const kind = reviewThreadKind(record.initialPrompt);
    return kind ? [{ record, kind, liveness: judge(record, kind) }] : [];
  });

  const waiting = new Set(
    judged.filter((item) => item.liveness.state === "waiting").map((item) => item.record.requestId),
  );
  for (const id of waitingNotices) if (!waiting.has(id)) waitingNotices.delete(id);
  for (const { record, kind, liveness: initial } of judged) {
    // A bootstrap already inside dispatch wins this pass. Never replace based on a stale pre-launch read.
    const leave = tryEnterReviewAttempt(record.requestId);
    if (!leave) continue;
    try {
      if (ports.paused?.(record)) continue;
      const liveness = initial.state === "failed" || initial.state === "stalled" ? judge(record, kind) : initial;
      const provider = record.providerOverride ?? null;
      if (liveness.state === "concluded") {
        if (provider && provider !== "claude") ports.recordHealth(provider, true, kind, now);
        continue;
      }
      if (liveness.state === "ok") continue;
      if (liveness.state === "waiting") {
        if (!waitingNotices.has(record.requestId)) {
          await ports.notifyParent(
            record,
            `A revisão ${reviewIdentity(record.initialPrompt) ?? record.requestId} aguarda acesso. ${liveness.cause}. A retomada depende da fila e da validade da revisão. Nenhuma substituição foi aberta.`,
            "waiting",
          );
          waitingNotices.add(record.requestId);
          result.notified++;
        }
        continue;
      }
      if (liveness.state === "terminal") {
        await ports.retire(record, liveness.cause, "terminal");
        await ports.notifyParent(
          record,
          `A revisão ${reviewIdentity(record.initialPrompt) ?? record.requestId} terminou sem parecer. ${liveness.cause}. Nenhuma substituição foi aberta.`,
          "terminal",
        );
        result.notified++;
        continue;
      }
      if (provider && provider !== "claude") ports.recordHealth(provider, false, `${kind}: ${liveness.cause}`, now);
      // The replaced reviewer stops first: a thread closed while its turn still runs would work beside its replacement.
      // A stop that fails leaves everything as it is for the next tick; nothing is reopened beside a live turn.
      await stopReplaced(ports, record);
      if (ports.paused?.(record)) continue;

      const from = `${provider ?? "claude"}/${record.modelOverride ?? "default"}`;
      if (kind === "smoke") {
        await ports.retire(record, liveness.cause);
        if (ports.paused?.(record)) continue;
        await ports.notifyParent(
          record,
          `O smoke de ${from} falhou: ${liveness.cause}. ${provider ?? "esse provider"} não será usado como revisor até um smoke ou uma revisão dele concluir.`,
        );
        result.notified++;
        continue;
      }

      const identity = reviewIdentity(record.initialPrompt);
      const lens = (record.initialPrompt ? briefLens(record.initialPrompt) : "single") as ReviewLens | "single";
      const peerAlive = judged.some(
        (other) =>
          other.record.requestId !== record.requestId &&
          other.kind === "review" &&
          reviewIdentity(other.record.initialPrompt) === identity &&
          (other.liveness.state === "ok" || other.liveness.state === "waiting" || other.liveness.state === "concluded"),
      );
      const author = ports.authorRuntime(record);
      const runtime = author ? pickFallbackReviewerRuntime(author, lens === "single" ? null : lens) : null;
      let outcome: string;
      let retire = true;
      if (isFallbackReviewPrompt(record.initialPrompt)) {
        outcome =
          "esta já era a revisão de fallback: não abro uma terceira; é decisão sua (revisão por mão ou nova tentativa).";
      } else if (peerAlive || ports.fallbackExists(record)) {
        outcome = "já existe outra revisão deste SHA e lente em andamento; não abro duas ao mesmo tempo.";
      } else if (!record.initiatorSessionKey) {
        // Without the requesting session a reopening can never succeed: retire now and tell the parent once,
        // instead of keeping the original and repeating the same notice every pass.
        outcome = "não há sessão que pediu esta revisão para reabri-la; despache à mão.";
      } else if (!runtime) {
        outcome = "não sei o modelo do autor, então não escolho outro revisor sozinho; despache à mão.";
      } else {
        const to = `${runtime.provider}/${runtime.model}`;
        const opened = await ports.openFallback({
          record,
          runtime,
          message: buildFallbackBrief(record.initialPrompt ?? "", {
            cause: liveness.cause,
            from,
            to,
            origin: record.requestId,
          }),
          idempotencyKey: reviewFallbackKey(record.requestId),
        });
        if (opened) {
          result.fallbacks++;
          outcome = `reaberta no mesmo SHA em ${to} (thread ${opened.requestId}).`;
        } else {
          retire = false;
          outcome = `tentei reabrir em ${to} e não consegui. Mantive a original para a próxima tentativa.`;
          result.failures++;
        }
      }
      if (ports.paused?.(record)) continue;
      if (retire) await ports.retire(record, liveness.cause);
      if (ports.paused?.(record)) continue;
      await ports.notifyParent(
        record,
        `A revisão ${identity ?? record.requestId} em ${from} não concluiu: ${liveness.cause}. ${outcome}`,
      );
      result.notified++;
    } catch (error) {
      result.failures++;
      // One broken thread does not stop the pass; the cause is logged, not swallowed.
      ports.warn?.("Review liveness failed for a thread", {
        requestId: record.requestId,
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      leave();
    }
  }
  return result;
}

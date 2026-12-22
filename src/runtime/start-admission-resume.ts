import { isBootstrap } from "./start-admission-inbox.js";
import { blockingPause } from "./work-pause.js";
import { getDb } from "../router/router-db.js";
import { getSession } from "../router/sessions.js";
import {
  claimLocalInboxItem,
  peekLocalInboxItem,
  latestLocalInboxEventIsClaim,
  listLocalInboxEvents,
  listLocalInboxItemsBySourceType,
  markLocalInboxItem,
  type LocalInboxItem,
  type LocalInboxStatus,
} from "../inbox/local-db.js";
import { logger } from "../utils/logger.js";
import { isBoundToSessionName, type RuntimeLaunchPrompt } from "./message-types.js";
import { settleClosedNativeWake } from "./background-task-target.js";
import {
  manualRetainedReceipt,
  RecoveryTargetChanged,
  RuntimePlanningFailure,
  isRetryableStartRefusal,
} from "./start-admission.js";
import { notifyRetainedRequestExpired, RETAINED_REQUEST_TTL_MS } from "./retained-request-expiry.js";
import { classifyRuntimeSessionStartLane } from "./session-pool.js";

const log = logger.child("runtime:start-admission-resume");

/** A request saved for lack of capacity is worth running for this long; after that it expires. */
export const RETAINED_START_TTL_MS = RETAINED_REQUEST_TTL_MS;
export const RETAINED_START_RESUME_INTERVAL_MS = 60_000;
export const RETAINED_START_SOURCE_TYPE = "runtime_start_rejected";
// `assigned` means a resume was claimed and may have reached the provider: list it, never run it again.
const OPEN_STATUSES: readonly LocalInboxStatus[] = ["open", "seen", "assigned"];
const RESUMABLE_STATUSES: readonly LocalInboxStatus[] = ["open", "seen"];
/**
 * Resume ownership lives in the item's event log, not in its status: `ravi inbox read` turns any open item into
 * `seen`, which would otherwise make a claimed request look runnable again. Only a capacity deferral (no provider
 * handoff) releases a claim.
 */
export const RETAINED_START_FENCE = {
  claimEvents: ["resume_claimed", "resume_requeue_claimed"],
  releaseEvents: ["resume_deferred"],
} as const;

export type RetainedStartOutcome = "resumed" | "superseded" | "expired" | "deferred" | "failed" | "invalid";

export interface RetainedStartDecision {
  itemId: string;
  sessionName: string;
  occurredAt: number;
  outcome: RetainedStartOutcome;
  reason?: string;
}

export type BootstrapConfirmation =
  | { bootstrapRunId: string; bootstrapPendingId?: string }
  | { bootstrapPendingId: string };

export interface RetainedStartResumeDeps {
  now?(): number;
  /** Check dependencies inside the session lane, immediately before claiming the saved envelope. */
  beforeClaim?(item: LocalInboxItem, envelope: RetainedEnvelope): "deferred" | "invalid" | undefined;
  ttlMs?: number;
  /**
   * Runs the saved prompt once inside the session's dispatch lane. A typed capacity or planning refusal means no
   * provider handoff happened; any other error means the turn may have started and must not run again.
   */
  runOnce(
    sessionName: string,
    prompt: RuntimeLaunchPrompt,
    item: LocalInboxItem,
  ): Promise<void> | Promise<BootstrapConfirmation | "superseded" | undefined>;
  /**
   * Runs `work` inside the session's dispatch lane, after the work already queued for it. The pass re-checks the
   * request and claims it there, so a live turn that started while it waited supersedes it. Default: no lane.
   */
  inLane?(sessionName: string, work: () => Promise<void>): Promise<void>;
  emit(topic: string, payload: Record<string, unknown>): Promise<void>;
}

interface RetainedStartMetadata {
  sessionCreatedAt?: unknown;
  sessionKey?: unknown;
  sessionName?: unknown;
  prompt?: unknown;
}

// Older ordinary receipts cannot prove whether a session existed at intake.
// Neither the current holder of the name nor a matching key proves generation.
export function needsIdentityReview(item: LocalInboxItem): boolean {
  const envelope = retainedStartEnvelope(item);
  return (
    !!envelope &&
    envelope.sessionCreatedAt === undefined &&
    item.metadata.coldStart !== true &&
    !item.metadata.waitingForBootstrap &&
    !isBootstrap(envelope.prompt)
  );
}

function refusedAt(item: LocalInboxItem): number {
  return item.occurredAt ?? item.createdAt;
}

/** True when a resume (daemon or operator) claimed this request and did not release it: never run it again. */
export function isRetainedStartClaimed(itemId: string): boolean {
  return latestLocalInboxEventIsClaim(itemId, RETAINED_START_FENCE);
}

/** The listing reads at most this many open requests; a fuller inbox is reported as truncated. */
export const RETAINED_START_LIST_LIMIT = 5000;

/** Saved capacity refusals still open, oldest first. `resumableOnly` drops the ones already claimed. */
export function listRetainedStarts(options: { resumableOnly?: boolean } = {}): LocalInboxItem[] {
  const items = listLocalInboxItemsBySourceType({
    sourceDomain: "system",
    sourceType: RETAINED_START_SOURCE_TYPE,
    statuses: options.resumableOnly ? RESUMABLE_STATUSES : OPEN_STATUSES,
    limit: RETAINED_START_LIST_LIMIT,
  });
  return options.resumableOnly
    ? items.filter((item) => !needsIdentityReview(item) && !isRetainedStartClaimed(item.id))
    : items;
}

// Unlike the bounded CLI listing, automatic recovery must look past an entire held page.
function* runnableStarts(): Generator<LocalInboxItem> {
  let afterId: string | undefined;
  let eligible = 0;
  while (eligible < RETAINED_START_LIST_LIMIT) {
    const rows: LocalInboxItem[] = listLocalInboxItemsBySourceType({
      sourceDomain: "system",
      sourceType: RETAINED_START_SOURCE_TYPE,
      statuses: RESUMABLE_STATUSES,
      afterId,
      limit: 100,
    });
    for (const item of rows) {
      afterId = item.id;
      if (needsIdentityReview(item)) continue;
      const envelope = retainedStartEnvelope(item);
      if (envelope && blockingPause(envelope.sessionKey, envelope.prompt)) continue;
      if (isRetainedStartClaimed(item.id)) continue;
      yield item;
      if (++eligible >= RETAINED_START_LIST_LIMIT) return;
    }
    if (rows.length < 100) return;
  }
}

/** Claims a saved request for one run. False when another runner owns it or it left the expected status. */
export function claimRetainedStart(
  itemId: string,
  from: readonly LocalInboxStatus[],
  eventType: (typeof RETAINED_START_FENCE.claimEvents)[number],
  payload?: Record<string, unknown>,
): boolean {
  return claimLocalInboxItem(itemId, from, "assigned", {
    eventType,
    payload,
    fence: RETAINED_START_FENCE,
    // Manual recovery must not serialize a host-only binding onto a name-only transport.
    // Move generation-bound input to normal readmission in the same commit as the claim.
    onClaim: () => {
      if (eventType !== "resume_requeue_claimed") return;
      const item = peekLocalInboxItem(itemId);
      const saved = item && retainedStartEnvelope(item);
      if (saved?.sessionCreatedAt === undefined) return;
      getDb()
        .query(`INSERT INTO work_pause_inputs(receipt,session_key,session_created_at,payload,state,admitted)
        VALUES(?,?,?,?,'waiting',0)`)
        .run(manualRetainedReceipt(itemId), saved.sessionKey, saved.sessionCreatedAt, JSON.stringify(saved.prompt));
    },
    // A rename can race the lane wait or the SQLite write lock. Let the next pass resolve the new name.
    canClaim: () => {
      const item = peekLocalInboxItem(itemId);
      if (!item || needsIdentityReview(item)) return false;
      if (item.metadata.sessionCreatedAt === undefined) return true;
      const envelope = retainedStartEnvelope(item);
      if (!envelope) return false;
      const current = resolveRetainedStartTarget(envelope);
      return !("invalid" in current) && current.sessionName === (payload?.sessionName ?? envelope.sessionName);
    },
  });
}

type RetainedEnvelope = NonNullable<ReturnType<typeof retainedStartEnvelope>>;

/**
 * The name to run the saved request under. A session keeps its key across a rename, so the saved key resolves to
 * the current name; a request that never had a session row keeps the saved name (cold start). A request whose
 * admission owner froze the old name is refused instead of moved.
 */
export function resolveRetainedStartTarget(
  envelope: RetainedEnvelope,
): { sessionName: string; renamedFrom?: string } | { invalid: string } {
  const session = getSession(envelope.sessionKey);
  if (envelope.sessionCreatedAt !== undefined && session?.createdAt !== envelope.sessionCreatedAt)
    return { invalid: "original session generation no longer exists" };
  const current = session?.name ?? (envelope.sessionCreatedAt !== undefined ? envelope.sessionKey : undefined);
  if (!current || current === envelope.sessionName) return { sessionName: envelope.sessionName };
  if (isBoundToSessionName(envelope.prompt)) {
    return {
      invalid: `session renamed from ${envelope.sessionName} to ${current}; a request bound to the old name is not moved`,
    };
  }
  return { sessionName: current, renamedFrom: envelope.sessionName };
}

export function retainedStartEnvelope(
  item: LocalInboxItem,
): { sessionName: string; sessionKey: string; sessionCreatedAt?: number; prompt: RuntimeLaunchPrompt } | null {
  const metadata = (item.metadata ?? {}) as RetainedStartMetadata;
  const sessionName = typeof metadata.sessionName === "string" ? metadata.sessionName : null;
  const prompt =
    metadata.prompt &&
    typeof metadata.prompt === "object" &&
    typeof (metadata.prompt as { prompt?: unknown }).prompt === "string"
      ? (metadata.prompt as RuntimeLaunchPrompt)
      : null;
  if (!sessionName || !prompt) return null;
  const sessionKey = typeof metadata.sessionKey === "string" ? metadata.sessionKey : sessionName;
  const sessionCreatedAt = metadata.sessionCreatedAt;
  if (sessionCreatedAt !== undefined && typeof sessionCreatedAt !== "number") return null;
  return { sessionName, sessionKey, prompt, ...(sessionCreatedAt !== undefined ? { sessionCreatedAt } : {}) };
}

/**
 * When a resume (daemon or operator) first claimed another saved request of the same session after `refusedAt`,
 * or null. A dependent can be saved during its bootstrap's provider startup, even after the claim.
 * Only a dependent gets that exception, including ties within a millisecond.
 */
export function firstSiblingResumeClaimAfter(sessionKey: string, refusedAt: number, itemId: string): number | null {
  const claims = RETAINED_START_FENCE.claimEvents;
  const row = getDb()
    .prepare(
      `SELECT MIN(e.created_at) AS at
         FROM inbox_item_events e
         JOIN inbox_items i ON i.id = e.item_id
        WHERE i.source_domain = 'system' AND i.source_type = ?
          AND json_extract(i.metadata_json, '$.sessionKey') = ?
          AND i.id <> ?
          AND e.event_type IN (${claims.map(() => "?").join(",")})
          AND (e.created_at > ? OR i.id = (
            SELECT json_extract(metadata_json, '$.waitingForBootstrap') FROM inbox_items WHERE id = ?
          ))`,
    )
    .get(RETAINED_START_SOURCE_TYPE, sessionKey, itemId, ...claims, refusedAt, itemId) as {
    at?: number | null;
  } | null;
  return typeof row?.at === "number" ? row.at : null;
}

/**
 * True when the session started another turn after this request was refused: the person was already served. A turn
 * that started once a resume of another saved request of the same session was claimed does not count: it may be that
 * resume's own turn. Live turns that arrive after that claim therefore do not supersede either; running a request
 * the person may no longer need is cheaper than dropping one they still wait for.
 */
export function sessionTurnStartedAfter(sessionKey: string, refusedAt: number, itemId = ""): boolean {
  const before = firstSiblingResumeClaimAfter(sessionKey, refusedAt, itemId);
  const row = (
    before === null
      ? getDb()
          .prepare("SELECT 1 AS hit FROM session_turns WHERE session_key = ? AND started_at > ? LIMIT 1")
          .get(sessionKey, refusedAt)
      : getDb()
          .prepare(
            "SELECT 1 AS hit FROM session_turns WHERE session_key = ? AND started_at > ? AND started_at < ? LIMIT 1",
          )
          .get(sessionKey, refusedAt, before)
  ) as { hit?: number } | null;
  return Boolean(row?.hit);
}

/** Decide what to do with one saved request without running it. Pure apart from the session_turns read. */
export function classifyRetainedStart(
  item: LocalInboxItem,
  now: number,
  ttlMs: number = RETAINED_START_TTL_MS,
): RetainedStartDecision & { envelope: ReturnType<typeof retainedStartEnvelope> } {
  const envelope = retainedStartEnvelope(item);
  const base = {
    itemId: item.id,
    sessionName: envelope?.sessionName ?? String((item.metadata as RetainedStartMetadata)?.sessionName ?? "?"),
    occurredAt: refusedAt(item),
    envelope,
  };
  if (!envelope) return { ...base, outcome: "invalid", reason: "saved envelope is missing session or prompt" };
  if (needsIdentityReview(item))
    return { ...base, outcome: "deferred", reason: "original session identity unverified" };
  if (now - refusedAt(item) > ttlMs) return { ...base, outcome: "expired" };
  const cutoff = typeof item.metadata.forcedTransferAt === "number" ? item.metadata.forcedTransferAt : refusedAt(item);
  if (sessionTurnStartedAfter(envelope.sessionKey, cutoff, item.id)) return { ...base, outcome: "superseded" };
  return { ...base, outcome: "resumed" };
}

// A manual transfer closes the inbox item before admission. Its claim
// can override an earlier turn, never a later turn or the original TTL.
export function manualNativeWakeValid(itemId: string, key: string): boolean {
  const item = peekLocalInboxItem(itemId);
  if (!item || item.dedupeKey !== key || (item.status !== "done" && item.status !== "assigned")) return false;
  const events = listLocalInboxEvents(itemId);
  const claim = events.reverse().find((e) => e.eventType === "resume_requeue_claimed");
  if (!claim || events.some((e) => e.eventType === "archived" || e.eventType === "dismissed")) return false;
  if (claim.payload.forced === true) item.metadata = { ...item.metadata, forcedTransferAt: claim.createdAt };
  return classifyRetainedStart(item, Date.now()).outcome === "resumed";
}

function closeRetainedStart(
  item: LocalInboxItem,
  status: "done" | "archived",
  outcome: RetainedStartOutcome,
  extra = {},
) {
  const closed = markLocalInboxItem(item.id, status, {
    preserveAbandonment: true,
    eventType: `resume_${outcome}`,
    payload: { status, outcome, ...extra },
  });
  settleClosedNativeWake(closed);
}

/** Retained and live inputs share the prompt classifier. Session-name guards still apply at launch. */
export function promptLane(prompt: RuntimeLaunchPrompt): "background" | "interactive" {
  return classifyRuntimeSessionStartLane(undefined, prompt);
}

/** Closes a request the pass will not run (invalid, expired, superseded) and tells whoever needs to know. */
async function closeUnrunnable(
  deps: RetainedStartResumeDeps,
  item: LocalInboxItem,
  decision: ReturnType<typeof classifyRetainedStart>,
  now: number,
  ttlMs: number,
): Promise<void> {
  const envelope = decision.envelope;
  if (decision.outcome === "invalid" || !envelope) {
    closeRetainedStart(item, "archived", "invalid", { reason: decision.reason });
    return;
  }
  if (decision.outcome === "expired") {
    closeRetainedStart(item, "archived", "expired", { ttlMs });
    await notifyExpired(deps, item, envelope);
    return;
  }
  closeRetainedStart(item, "done", "superseded");
  await deps
    .emit(`ravi.session.${envelope.sessionName}.runtime`, {
      type: "dispatch.resume_superseded",
      receipt: item.id,
      providerHandoff: false,
      timestamp: new Date(now).toISOString(),
    })
    .catch((error) => log.warn("Failed to emit retained start event", { error }));
}

/**
 * One pass over saved capacity refusals, oldest first. Each request runs at most once: inside its session lane the
 * pass re-checks TTL and supersession with the current clock, claims the item, then runs it; only a capacity
 * refusal (no provider handoff) releases the claim. A refusal blocks the rest of its lane for this pass (an
 * interactive refusal means the pool is full and blocks both), so background refusals never hide interactive
 * requests that reserved slots could still admit.
 */
export async function resumeRetainedStarts(deps: RetainedStartResumeDeps): Promise<RetainedStartDecision[]> {
  const clock = () => deps.now?.() ?? Date.now();
  const ttlMs = deps.ttlMs ?? RETAINED_START_TTL_MS;
  const inLane = deps.inLane ?? ((_sessionName: string, work: () => Promise<void>) => work());
  const decisions: RetainedStartDecision[] = [];
  const blocked = new Set<"background" | "interactive">();
  for (const item of runnableStarts()) {
    const now = clock();
    const decision = classifyRetainedStart(item, now, ttlMs);
    const { envelope, ...report } = decision;
    if (envelope && blockingPause(envelope.sessionKey, envelope.prompt)) continue;
    if (decision.outcome !== "resumed" || !envelope) {
      await closeUnrunnable(deps, item, decision, now, ttlMs);
      decisions.push(report);
      continue;
    }
    const lane = promptLane(envelope.prompt);
    if (blocked.has("interactive") || blocked.has(lane)) continue;
    const target = resolveRetainedStartTarget(envelope);
    if ("invalid" in target) {
      closeRetainedStart(item, "archived", "invalid", { reason: target.invalid });
      decisions.push({ ...report, outcome: "invalid", reason: target.invalid });
      continue;
    }
    let claimed = false;
    let confirmation: BootstrapConfirmation | undefined;
    let laneDecision: RetainedStartDecision | null = null;
    try {
      await inLane(target.sessionName, async () => {
        // Live work queued ahead of this request may have started a turn, or the TTL may have passed while waiting.
        if (blockingPause(envelope.sessionKey, envelope.prompt)) return;
        const laneNow = clock();
        const fresh = classifyRetainedStart(item, laneNow, ttlMs);
        if (fresh.outcome !== "resumed") {
          const { envelope: _ignored, ...freshReport } = fresh;
          await closeUnrunnable(deps, item, fresh, laneNow, ttlMs);
          laneDecision = freshReport;
          return;
        }
        const barrier = deps.beforeClaim?.(item, envelope);
        if (barrier) {
          const reason = "session bootstrap " + (barrier === "invalid" ? "unavailable" : "pending");
          if (barrier === "invalid") closeRetainedStart(item, "archived", barrier, { reason });
          laneDecision = { ...report, outcome: barrier, reason };
          return;
        }
        // Claim before running: a second pass, a second daemon or an operator resume must not run it too.
        if (
          !claimRetainedStart(item.id, RESUMABLE_STATUSES, "resume_claimed", {
            sessionName: target.sessionName,
            ...(target.renamedFrom ? { renamedFrom: target.renamedFrom } : {}),
          })
        )
          return;
        claimed = true;
        const result = await deps.runOnce(target.sessionName, envelope.prompt, item);
        if (result === "superseded") {
          closeRetainedStart(item, "done", "superseded");
          laneDecision = { ...report, outcome: "superseded" };
        } else if (result) confirmation = result;
      });
    } catch (error) {
      if (!claimed) {
        log.warn("Saved request lane work failed before its claim; left for the next pass", { itemId: item.id, error });
        continue;
      }
      if (isRetryableStartRefusal(error)) {
        const reason =
          error instanceof RecoveryTargetChanged
            ? "session_changed"
            : error instanceof RuntimePlanningFailure
              ? "planning_failed"
              : error.capacity.reason;
        markLocalInboxItem(item.id, "open", {
          preserveAbandonment: true,
          eventType: "resume_deferred",
          payload: { status: "open", outcome: "deferred", reason },
        });
        decisions.push({ ...report, outcome: "deferred", reason });
        if (error instanceof RuntimePlanningFailure) continue;
        blocked.add(error.capacity.lane === "background" ? "background" : "interactive");
        continue;
      }
      // The turn may already have reached the provider: never run it a second time.
      const message = error instanceof Error ? error.message : String(error);
      log.warn("Saved request failed on resume; not retrying", { itemId: item.id, error });
      closeRetainedStart(item, "done", "failed", { error: message });
      decisions.push({ ...report, outcome: "failed", reason: message });
      continue;
    }
    if (laneDecision) {
      decisions.push(laneDecision);
      continue;
    }
    if (!claimed) continue;
    closeRetainedStart(item, "done", "resumed", confirmation);
    decisions.push({ ...report, sessionName: target.sessionName });
  }
  return decisions;
}

async function notifyExpired(
  deps: RetainedStartResumeDeps,
  item: LocalInboxItem,
  envelope: { sessionName: string; prompt: RuntimeLaunchPrompt },
): Promise<void> {
  await notifyRetainedRequestExpired(deps.emit, {
    sessionName: envelope.sessionName,
    prompt: envelope.prompt,
    receipt: item.id,
    cause: "capacity",
  });
}

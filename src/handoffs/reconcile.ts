import { isWorkPaused } from "../runtime/work-pause.js";
import { logger } from "../utils/logger.js";
import { parsePullRequestHandoffRef } from "./review-dispatch.js";
import {
  type Handoff,
  acknowledgeHandoff,
  acknowledgeHandoffsForPullRequest,
  claimOwnerEscalation,
  claimParentNudge,
  listHandoffs,
  releaseOwnerEscalation,
} from "./store.js";
import { publishHandoffEvent } from "./events.js";

const log = logger.child("handoffs");

/** The parent gets one reminder when a handoff has waited this long. */
export const HANDOFF_PARENT_NUDGE_MS = 15 * 60_000;
/**
 * The owner gets one aggregated notice for handoffs that waited this long AND whose parent was never reminded
 * (no notifyParent port, or the reminder failed for certain: refused, or a typed failure proving nothing was sent). A parent that was reminded, or may
 * have been (unknown outcome, receipt not written), owns the wait: the owner is not told (11/12: "1 thread espera a sessão main" reached the owner's DM every time a
 * wait crossed 45 min, while the main session had already been reminded of each one).
 */
export const HANDOFF_OWNER_ESCALATION_MS = 45 * 60_000;
/** A reminder lists the waits that are due plus the ones opened in this window, not every old one. */
export const HANDOFF_REMINDER_WINDOW_MS = 24 * 60 * 60_000;
/** An open handoff nobody acted on for this long is closed as expired: an abandoned thread is not a live wait. */
export const HANDOFF_EXPIRY_MS = 7 * 24 * 60 * 60_000;
/**
 * How often one PR named by an open `review`/`merge` wait is read. The wait closes when its PR ends; the
 * watch event that also closes it is not enough on its own: a repo whose PR events are declared by a Console
 * watch that stopped delivering never sends one (30/11: 404 of 406 such waits closed by hand).
 */
export const HANDOFF_PR_CHECK_MS = 60_000;
/** The reconciler tick is shared with the thread lifecycle: PR reads are few and short so they never hold it. */
export const HANDOFF_PR_READS_PER_TICK = 10;
export const HANDOFF_PR_READ_TIMEOUT_MS = 15_000;
/** A delivery that takes longer is a failure: a hung port must not hold every later tick. */
export const HANDOFF_PORT_TIMEOUT_MS = 60_000;

/**
 * A delivery whose outcome is unknown (it did not answer in time, or the port says it may have been sent):
 * it may still land, so it is treated as possibly delivered and never sent again. Ports throw it too.
 */
export class HandoffDeliveryUncertain extends Error {}
class HandoffPortTimeout extends HandoffDeliveryUncertain {}

/**
 * Parent reminders whose outcome is unknown. They are not recorded as sent and not resent while this process
 * lives; a reminder that may have arrived counts as a reminder, so these waits never reach the owner either.
 */
const uncertainParentReminders = new Set<string>();
/**
 * Waits a confirmed reminder described whose `parent_nudged_at` write failed. The parent has them: they are not
 * reminded again nor escalated, and the write is retried on every tick until it lands or the wait closes.
 */
const remindedUnrecorded = new Set<string>();

function withTimeout<T>(work: Promise<T>, label: string, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    work,
    new Promise<T>((_, reject) => {
      timer = setTimeout(
        () => reject(new HandoffPortTimeout(`${label} timed out after ${timeoutMs / 1000} s`)),
        timeoutMs,
      );
    }),
  ]).finally(() => clearTimeout(timer));
}

export interface HandoffPlan {
  expire: Handoff[];
  nudge: Handoff[];
  /** Handoffs to escalate to the owner, grouped by parent session. */
  escalate: Map<string, Handoff[]>;
}

/** Pure policy: which open handoffs are owed a parent reminder or an owner notice now. */
export function planHandoffActions(open: readonly Handoff[], now: number): HandoffPlan {
  const expire: Handoff[] = [];
  const nudge: Handoff[] = [];
  const escalate = new Map<string, Handoff[]>();
  for (const handoff of open) {
    if (handoff.status !== "open") continue;
    const age = now - handoff.createdAt;
    if (age >= HANDOFF_EXPIRY_MS) {
      expire.push(handoff);
      continue;
    }
    if (age >= HANDOFF_PARENT_NUDGE_MS && handoff.parentNudgedAt === null) nudge.push(handoff);
    if (age >= HANDOFF_OWNER_ESCALATION_MS && handoff.ownerEscalatedAt === null && handoff.parentNudgedAt === null) {
      const group = escalate.get(handoff.parentSessionKey) ?? [];
      group.push(handoff);
      escalate.set(handoff.parentSessionKey, group);
    }
  }
  return { expire, nudge, escalate };
}

/**
 * Delivery ports. The core decides who is owed what; a channel adapter delivers.
 * `notifyParent` reminds the parent session (an internal turn); `notifyOwner`
 * tells the human owner directly. Either may be absent: the core then keeps the
 * row open and never claims a delivery it could not make.
 */
export interface HandoffDeliveryPorts {
  /** One call per parent per tick: `due` are the handoffs owed a reminder now, `open` every open one of that parent. */
  notifyParent?: (input: {
    parentSessionKey: string;
    due: readonly Handoff[];
    open: readonly Handoff[];
    now: number;
  }) => Promise<boolean>;
  notifyOwner?: (input: { parentSessionKey: string; handoffs: readonly Handoff[]; now: number }) => Promise<boolean>;
  /**
   * Reads whether a PR ended: `{ merged }` when it is closed, null while it is open. Absent: waits on a PR
   * close only through the PR events. A read that fails or times out leaves the wait open for the next tick.
   */
  readPullRequestState?: (target: { repo: string; pr: number }) => Promise<{ merged: boolean } | null>;
}

let registered: HandoffDeliveryPorts = {};

/** Channel adapters register how they deliver; the latest registration for a port wins. */
export function registerHandoffDeliveryPorts(ports: HandoffDeliveryPorts): void {
  registered = { ...registered, ...ports };
}

export function resetHandoffDeliveryPortsForTest(): void {
  registered = {};
  lastPullRequestCheck.clear();
}

/** When each PR was last read, so a PR is read at most once per `HANDOFF_PR_CHECK_MS` whatever the tick rate. */
const lastPullRequestCheck = new Map<string, number>();

/**
 * The open waits whose PR has ended, closed now with the same reason the PR event would give. Returns the
 * waits it closed. One read per PR, never more often than `HANDOFF_PR_CHECK_MS`; a failed read changes nothing.
 */
async function closeWaitsOnEndedPullRequests(
  open: readonly Handoff[],
  read: NonNullable<HandoffDeliveryPorts["readPullRequestState"]>,
  now: number,
  timeoutMs: number,
): Promise<{ closed: Handoff[] }> {
  const targets = new Map<string, { repo: string; pr: number }>();
  for (const handoff of open) {
    if (handoff.status !== "open" || (handoff.kind !== "review" && handoff.kind !== "merge")) continue;
    const target = parsePullRequestHandoffRef(handoff.ref);
    if (!target) continue;
    const key = `${target.repo.toLowerCase()}#${target.pr}`;
    if (!targets.has(key)) targets.set(key, { repo: target.repo, pr: target.pr });
  }
  const closed: Handoff[] = [];
  // Least recently read first, so a cap per tick still reaches every PR in turn.
  const due = [...targets]
    .filter(([key]) => {
      const last = lastPullRequestCheck.get(key);
      return last === undefined || now - last >= HANDOFF_PR_CHECK_MS;
    })
    .sort(([a], [b]) => (lastPullRequestCheck.get(a) ?? 0) - (lastPullRequestCheck.get(b) ?? 0))
    .slice(0, HANDOFF_PR_READS_PER_TICK);
  for (const [key, target] of due) {
    lastPullRequestCheck.set(key, now);
    let state: { merged: boolean } | null;
    try {
      state = await withTimeout(read(target), "PR state read", timeoutMs);
    } catch (error) {
      log.warn("Handoff PR state not read; the wait stays open", { pr: key, error: errorMessage(error) });
      continue;
    }
    if (!state) continue;
    const acked = acknowledgeHandoffsForPullRequest(
      target.repo,
      target.pr,
      state.merged ? "PR merged" : "PR closed",
      now,
    );
    for (const handoff of acked) {
      closed.push(handoff);
      await publishHandoffEvent("acknowledged", handoff, now);
    }
  }
  // A PR no open wait names any more is forgotten, so the map stays the size of the open waits.
  for (const key of lastPullRequestCheck.keys()) if (!targets.has(key)) lastPullRequestCheck.delete(key);
  return { closed };
}

/**
 * The waits a parent reminder describes one by one: the due ones and the ones the parent was never reminded of.
 * The adapter writes exactly these lines (and only counts the rest), and a confirmed reminder records exactly
 * these as reminded: what the parent read is what the core believes it read.
 */
export function handoffsNewToParent(due: readonly Handoff[], open: readonly Handoff[]): Handoff[] {
  const dueIds = new Set(due.map((h) => h.id));
  const fresh = open.filter((h) => dueIds.has(h.id) || h.parentNudgedAt === null);
  for (const h of due) if (!fresh.some((f) => f.id === h.id)) fresh.push(h);
  return fresh;
}

/** The waits a reminder to this parent lists: the due ones and the ones opened in the reminder window. */
export function handoffsForReminder(
  open: readonly Handoff[],
  parentSessionKey: string,
  due: readonly Handoff[],
  now: number,
): Handoff[] {
  const dueIds = new Set(due.map((h) => h.id));
  return open.filter(
    (h) =>
      h.parentSessionKey === parentSessionKey && (dueIds.has(h.id) || now - h.createdAt < HANDOFF_REMINDER_WINDOW_MS),
  );
}

let ticking = false;

type ReconcileResult = {
  /** Waits closed because their PR was found merged or closed. Present only when any was. */
  prClosed?: number;
  nudged: number;
  escalated: number;
  expired: number;
  failures: number;
  skipped?: true;
};

export async function reconcileHandoffs(
  options: { now?: number; ports?: HandoffDeliveryPorts; portTimeoutMs?: number } = {},
): Promise<ReconcileResult> {
  // Ticks overlap when a delivery outlasts the interval: the late one would deliver the same notice again.
  if (ticking) return { nudged: 0, escalated: 0, expired: 0, failures: 0, skipped: true };
  ticking = true;
  try {
    return await reconcileOnce(options);
  } finally {
    ticking = false;
  }
}

async function reconcileOnce(options: {
  now?: number;
  ports?: HandoffDeliveryPorts;
  portTimeoutMs?: number;
}): Promise<ReconcileResult> {
  const now = options.now ?? Date.now();
  const ports = options.ports ?? registered;
  const timeoutMs = options.portTimeoutMs ?? HANDOFF_PORT_TIMEOUT_MS;
  let nudged = 0;
  let escalated = 0;
  let expired = 0;
  let failures = 0;

  const awake = (h: Handoff) => !isWorkPaused(h.childSessionKey) && !isWorkPaused(h.parentSessionKey);
  let all = listHandoffs().filter(awake);
  // A wait whose PR already ended is owed nothing: close it before anyone is reminded of it.
  let prClosed = 0;
  if (ports.readPullRequestState) {
    const result = await closeWaitsOnEndedPullRequests(
      all,
      ports.readPullRequestState,
      now,
      Math.min(timeoutMs, HANDOFF_PR_READ_TIMEOUT_MS),
    );
    // A PR read that failed is logged and retried next minute; it is not a delivery failure.
    prClosed = result.closed.length;
    const closedIds = new Set(result.closed.map((h) => h.id));
    all = all.filter((h) => !closedIds.has(h.id));
  }
  all = all.filter(awake);
  const plan = planHandoffActions(all, now);

  for (const handoff of plan.expire) {
    const acked = acknowledgeHandoff(handoff.id, "expired: no action for 7 days", now);
    if (!acked) continue;
    expired++;
    await publishHandoffEvent("acknowledged", acked, now);
  }
  const expiredIds = new Set(plan.expire.map((h) => h.id));
  const open = all.filter((h) => !expiredIds.has(h.id));

  // A reminder whose record write failed earlier: the parent has it. Record it now, never send it again.
  // A pause only suppresses delivery. Retain the confirmed-send exclusion until the wait closes.
  const openIds = new Set(listHandoffs().map((h) => h.id));
  /** Receipts written by this retry: the plan was read before them, so they are excluded explicitly. */
  const receiptsRecordedNow = new Set<string>();
  for (const id of [...remindedUnrecorded]) {
    if (!openIds.has(id)) {
      remindedUnrecorded.delete(id);
      continue;
    }
    if (!open.some((h) => h.id === id)) continue;
    try {
      const recorded = claimParentNudge(id, now);
      remindedUnrecorded.delete(id);
      receiptsRecordedNow.add(id);
      const handoff = recorded ? open.find((h) => h.id === id) : undefined;
      if (handoff) {
        nudged++;
        await publishHandoffEvent("stale", { ...handoff, parentNudgedAt: now }, now);
      }
    } catch (error) {
      log.warn("Handoff reminder receipt still not recorded", { handoffId: id, error: errorMessage(error) });
    }
  }

  /** Waits the parent has or may have this tick: never escalated to the owner. */
  const remindedNow = new Set<string>();
  const nudgeByParent = new Map<string, Handoff[]>();
  for (const handoff of plan.nudge) {
    if (
      uncertainParentReminders.has(handoff.id) ||
      remindedUnrecorded.has(handoff.id) ||
      receiptsRecordedNow.has(handoff.id)
    )
      continue;
    const group = nudgeByParent.get(handoff.parentSessionKey) ?? [];
    group.push(handoff);
    nudgeByParent.set(handoff.parentSessionKey, group);
  }
  for (const [parentSessionKey, due] of nudgeByParent) {
    if (!ports.notifyParent) break;
    if (!due.every(awake)) continue;
    const siblings = handoffsForReminder(open.filter(awake), parentSessionKey, due, now);
    const described = handoffsNewToParent(due, siblings);
    let delivered: boolean;
    try {
      delivered = await withTimeout(
        ports.notifyParent({ parentSessionKey, due, open: siblings, now }),
        "Parent reminder",
        timeoutMs,
      );
    } catch (error) {
      failures++;
      if (error instanceof HandoffDeliveryUncertain) {
        // At most once: a reminder that may have been delivered is never resent. "Maybe reminded" wins over
        // "not reminded": the owner is not told about it either.
        log.warn("Handoff parent reminder outcome unknown; not resent", {
          parentSessionKey,
          error: errorMessage(error),
        });
        for (const handoff of described) {
          uncertainParentReminders.add(handoff.id);
          remindedNow.add(handoff.id);
        }
      } else {
        log.warn("Handoff parent reminder failed", { parentSessionKey, error: errorMessage(error) });
      }
      continue;
    }
    if (!delivered) continue;
    // The parent read every described wait: exclude them all before writing a single receipt, so a write that
    // fails half way never turns a delivered reminder into an owner notice. Every wait owed a notice is also due a
    // reminder (both need parent_nudged_at null), so "described" covers all of this parent's owed waits: one
    // decision per parent per tick, and "reminded" wins over "not reminded".
    for (const handoff of described) remindedNow.add(handoff.id);
    for (const handoff of described) {
      try {
        if (!claimParentNudge(handoff.id, now)) continue;
      } catch (error) {
        failures++;
        remindedUnrecorded.add(handoff.id);
        log.warn("Handoff reminder delivered but its receipt was not recorded; retried next tick", {
          handoffId: handoff.id,
          error: errorMessage(error),
        });
        continue;
      }
      nudged++;
      await publishHandoffEvent("stale", { ...handoff, parentNudgedAt: now }, now);
    }
  }

  for (const [parentSessionKey, owed] of plan.escalate) {
    if (!ports.notifyOwner) break;
    // A wait the parent has, or may have, is the parent's: the owner is not told about it.
    const due = owed.filter(
      (h) =>
        !remindedNow.has(h.id) &&
        !uncertainParentReminders.has(h.id) &&
        !remindedUnrecorded.has(h.id) &&
        !receiptsRecordedNow.has(h.id),
    );
    if (due.length === 0 || !due.every(awake)) continue;
    // Claim before delivering: a delivery that is slow, or a crash right after it, must not send the notice
    // twice. A delivery that did not happen releases the claim, so the next tick tries again.
    const claimed = new Set(
      claimOwnerEscalation(
        due.map((h) => h.id),
        now,
      ),
    );
    const handoffs = due.filter((h) => claimed.has(h.id)).map((h) => ({ ...h, ownerEscalatedAt: now }));
    if (handoffs.length === 0) continue;
    let delivered = false;
    let maybeDelivered = false;
    try {
      delivered = await withTimeout(ports.notifyOwner({ parentSessionKey, handoffs, now }), "Owner notice", timeoutMs);
    } catch (error) {
      failures++;
      // At most once: the timeout does not cancel the delivery, so a timed-out notice keeps its claim and is
      // never sent again. Only a delivery that answered "not delivered" or failed releases it for the next tick.
      maybeDelivered = error instanceof HandoffDeliveryUncertain;
      log.warn(maybeDelivered ? "Handoff owner notice timed out; not resent" : "Handoff owner notice failed", {
        parentSessionKey,
        error: errorMessage(error),
      });
    }
    if (delivered) escalated += handoffs.length;
    else if (!maybeDelivered) releaseOwnerEscalation([...claimed], now);
  }
  return { ...(prClosed > 0 ? { prClosed } : {}), nudged, escalated, expired, failures };
}

export function formatHandoffAge(handoff: Handoff, now: number): string {
  const minutes = Math.max(0, Math.floor((now - handoff.createdAt) / 60_000));
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  return `${hours} h ${minutes % 60} min`;
}

const KIND_LABEL: Record<Handoff["kind"], string> = {
  review: "revisão",
  decision: "decisão",
  merge: "merge",
  dispatch: "despacho",
  instruction: "instrução",
};

export function handoffKindLabel(kind: Handoff["kind"]): string {
  return KIND_LABEL[kind];
}

/** One line per handoff, shared by the parent reminder and the owner notice. */
export function describeHandoff(handoff: Handoff, childName: string, now: number): string {
  const ref = handoff.ref ? ` (${handoff.ref})` : "";
  const note = handoff.note ? `: ${handoff.note}` : "";
  // A recorded decision is answered with `ravi decisions answer <id>`: the id is what the reader needs.
  const decision = handoff.decisionId ? ` (decisão ${handoff.decisionId})` : "";
  return `- ${childName} espera ${handoffKindLabel(handoff.kind)}${ref} há ${formatHandoffAge(handoff, now)}${note}${decision} [${handoff.id}]`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function resetUncertainParentRemindersForTest(): void {
  uncertainParentReminders.clear();
  remindedUnrecorded.clear();
}

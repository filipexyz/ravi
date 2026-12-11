import { dbListTriggers } from "../triggers/triggers-db.js";
import { logger } from "../utils/logger.js";
import {
  type HandoffPullTarget,
  type PullRequestSnapshot,
  handoffPullTarget,
  prKey,
  pullRequestWaitVerdict,
} from "./pr-lifecycle.js";
import {
  type Handoff,
  acknowledgeHandoff,
  claimOwnerEscalation,
  claimParentNudge,
  closeOpenHandoffs,
  listHandoffs,
  pullRequestsNamingShas,
  pullRequestsNamingShasAnyParent,
  releaseOwnerEscalation,
} from "./store.js";
import { publishHandoffEvent } from "./events.js";

const log = logger.child("handoffs");

/** The parent gets one reminder when a handoff has waited this long. */
export const HANDOFF_PARENT_NUDGE_MS = 15 * 60_000;
/** The owner gets one aggregated notice for handoffs that waited this long. */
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
 * Parent reminders whose outcome is unknown. They are not recorded as sent (the owner notice must not say the
 * parent was reminded) and not resent while this process lives.
 */
const uncertainParentReminders = new Set<string>();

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
    if (age >= HANDOFF_OWNER_ESCALATION_MS && handoff.ownerEscalatedAt === null) {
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
   * Reads a PR: ended (`{ state: "merged" | "closed" }`) or open with its head (`{ state: "open", headSha }`).
   * The older answer `{ merged }` (ended) or null (open, head unknown) is still understood. Absent: waits on a PR
   * close only through the PR events. A read that fails or times out leaves every wait open for the next tick.
   */
  readPullRequestState?: (target: {
    repo: string;
    pr: number;
  }) => Promise<PullRequestSnapshot | { merged: boolean } | null>;
  /** The repositories a plain SHA may be tied to; defaults to the ones this install follows (`followedRepositoriesHere`). */
  followedRepositories?: () => ReadonlySet<string>;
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

function toSnapshot(reading: PullRequestSnapshot | { merged: boolean } | null): PullRequestSnapshot {
  if (!reading) return { state: "open", headSha: null };
  if ("state" in reading) return reading;
  return { state: reading.merged ? "merged" : "closed" };
}

/**
 * The repositories this install follows (any enabled `gh-follow:<owner/repo>#<n>` trigger). A plain SHA is tied
 * only to a PR of one of these: the runtime's GitHub credential is pointed only at repositories it already
 * follows (the #944 guard), never at one a thread named. The follow of a single PR is removed after it merges, so
 * the check is by repository, not by PR: a merged PR of a followed repository is still read.
 */
export function followedRepositoriesHere(): ReadonlySet<string> {
  const repos = new Set<string>();
  for (const trigger of dbListTriggers({ enabledOnly: true })) {
    const match = /^gh-follow:([^#\s]+)#\d+$/i.exec(trigger.name);
    if (match) repos.add(match[1]!.toLowerCase());
  }
  return repos;
}

/**
 * The open waits tied to a PR, each with its PR: by their own ref, or by a plain SHA that a wait of the SAME parent
 * paired with exactly one PR of a repository this install follows. Decision waits and waits no PR can be found for
 * are left out: they keep their own paths.
 */
export function tieWaitsToPullRequests(
  open: readonly Handoff[],
  followedRepositories: () => ReadonlySet<string> = followedRepositoriesHere,
): Array<{ handoff: Handoff; target: HandoffPullTarget }> {
  const plainByParent = new Map<string, string[]>();
  for (const h of open) {
    if (h.status !== "open" || h.kind === "decision" || !h.ref || !/^[0-9a-f]{40}$/i.test(h.ref.trim())) continue;
    const shas = plainByParent.get(h.parentSessionKey) ?? [];
    shas.push(h.ref.trim().toLowerCase());
    plainByParent.set(h.parentSessionKey, shas);
  }
  const indexByParent = new Map<string, Map<string, Set<string>>>();
  for (const [parent, shas] of plainByParent) indexByParent.set(parent, pullRequestsNamingShas(parent, shas));
  let followed: ReadonlySet<string> | null = null;
  const tied: Array<{ handoff: Handoff; target: HandoffPullTarget }> = [];
  for (const handoff of open) {
    const target = handoffPullTarget(handoff, indexByParent.get(handoff.parentSessionKey) ?? new Map());
    if (!target) continue;
    if (target.via === "sha") {
      followed ??= followedRepositories();
      if (!followed.has(target.repo.toLowerCase())) continue;
    }
    tied.push({ handoff, target });
  }
  return tied;
}

/**
 * The open waits whose PR ended, or whose PR moved to another head than the one the wait is about, closed now:
 * an ended PR with the reason its PR event would give (`PR merged`/`PR closed`, status `acknowledged`), an old
 * head as `superseded` (`PR head moved: <sha7>`). One read per PR, never more often than `HANDOFF_PR_CHECK_MS`;
 * a failed read changes nothing. Returns the waits it closed.
 */
async function closeWaitsOnPullRequestLifecycle(
  open: readonly Handoff[],
  read: NonNullable<HandoffDeliveryPorts["readPullRequestState"]>,
  now: number,
  timeoutMs: number,
  followedRepositories?: () => ReadonlySet<string>,
): Promise<{ closed: Handoff[]; ended: number; superseded: number }> {
  const byPr = new Map<
    string,
    { repo: string; pr: number; waits: Array<{ handoff: Handoff; target: HandoffPullTarget }> }
  >();
  for (const entry of tieWaitsToPullRequests(open, followedRepositories)) {
    const key = prKey(entry.target);
    const group = byPr.get(key) ?? { repo: entry.target.repo, pr: entry.target.pr, waits: [] };
    group.waits.push(entry);
    byPr.set(key, group);
  }
  const closed: Handoff[] = [];
  let ended = 0;
  let superseded = 0;
  // Least recently read first, so a cap per tick still reaches every PR in turn.
  const due = [...byPr]
    .filter(([key]) => {
      const last = lastPullRequestCheck.get(key);
      return last === undefined || now - last >= HANDOFF_PR_CHECK_MS;
    })
    .sort(([a], [b]) => (lastPullRequestCheck.get(a) ?? 0) - (lastPullRequestCheck.get(b) ?? 0))
    .slice(0, HANDOFF_PR_READS_PER_TICK);
  for (const [key, group] of due) {
    lastPullRequestCheck.set(key, now);
    let snapshot: PullRequestSnapshot;
    try {
      snapshot = toSnapshot(await withTimeout(read({ repo: group.repo, pr: group.pr }), "PR state read", timeoutMs));
    } catch (error) {
      log.warn("Handoff PR state not read; the wait stays open", { pr: key, error: errorMessage(error) });
      continue;
    }
    // One write per verdict: the waits of the PR that the read settles, by id, only while still open.
    const settle = new Map<string, { status: "acknowledged" | "superseded"; reason: string; ids: string[] }>();
    for (const { handoff, target } of group.waits) {
      const verdict = pullRequestWaitVerdict(target, snapshot, now - handoff.createdAt);
      if (verdict.verdict === "live") continue;
      const slot = settle.get(verdict.reason) ?? { status: verdict.status, reason: verdict.reason, ids: [] };
      slot.ids.push(handoff.id);
      settle.set(verdict.reason, slot);
    }
    for (const slot of settle.values()) {
      for (const handoff of closeOpenHandoffs(slot.ids, slot.status, slot.reason, now)) {
        closed.push(handoff);
        if (slot.status === "superseded") superseded++;
        else ended++;
        await publishHandoffEvent("acknowledged", handoff, now);
      }
    }
  }
  // A PR no open wait names any more is forgotten, so the map stays the size of the open waits.
  for (const key of lastPullRequestCheck.keys()) if (!byPr.has(key)) lastPullRequestCheck.delete(key);
  return { closed, ended, superseded };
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
  /** Waits superseded because their PR is open on another head than theirs. Present only when any was. */
  prSuperseded?: number;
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

  let all = listHandoffs();
  // A wait whose PR already ended is owed nothing: close it before anyone is reminded of it.
  let prClosed = 0;
  let prSuperseded = 0;
  if (ports.readPullRequestState) {
    const result = await closeWaitsOnPullRequestLifecycle(
      all,
      ports.readPullRequestState,
      now,
      Math.min(timeoutMs, HANDOFF_PR_READ_TIMEOUT_MS),
      ports.followedRepositories,
    );
    // A PR read that failed is logged and retried next minute; it is not a delivery failure.
    prClosed = result.ended;
    prSuperseded = result.superseded;
    const closedIds = new Set(result.closed.map((h) => h.id));
    all = all.filter((h) => !closedIds.has(h.id));
  }
  const plan = planHandoffActions(all, now);

  for (const handoff of plan.expire) {
    const acked = acknowledgeHandoff(handoff.id, "expired: no action for 7 days", now);
    if (!acked) continue;
    expired++;
    await publishHandoffEvent("acknowledged", acked, now);
  }
  const expiredIds = new Set(plan.expire.map((h) => h.id));
  const open = all.filter((h) => !expiredIds.has(h.id));

  const nudgedNow = new Set<string>();
  const nudgeByParent = new Map<string, Handoff[]>();
  for (const handoff of plan.nudge) {
    if (uncertainParentReminders.has(handoff.id)) continue;
    const group = nudgeByParent.get(handoff.parentSessionKey) ?? [];
    group.push(handoff);
    nudgeByParent.set(handoff.parentSessionKey, group);
  }
  for (const [parentSessionKey, due] of nudgeByParent) {
    if (!ports.notifyParent) break;
    const siblings = handoffsForReminder(open, parentSessionKey, due, now);
    try {
      let delivered: boolean;
      try {
        delivered = await withTimeout(
          ports.notifyParent({ parentSessionKey, due, open: siblings, now }),
          "Parent reminder",
          timeoutMs,
        );
      } catch (error) {
        // At most once: a reminder that may have been delivered is never resent, and never reported as sent.
        if (!(error instanceof HandoffDeliveryUncertain)) throw error;
        failures++;
        log.warn("Handoff parent reminder outcome unknown; not resent", {
          parentSessionKey,
          error: errorMessage(error),
        });
        for (const handoff of due) uncertainParentReminders.add(handoff.id);
        continue;
      }
      if (!delivered) continue;
      for (const handoff of due) {
        if (!claimParentNudge(handoff.id, now)) continue;
        nudged++;
        nudgedNow.add(handoff.id);
        await publishHandoffEvent("stale", { ...handoff, parentNudgedAt: now }, now);
      }
    } catch (error) {
      failures++;
      log.warn("Handoff parent reminder failed", { parentSessionKey, error: errorMessage(error) });
    }
  }

  for (const [parentSessionKey, due] of plan.escalate) {
    if (!ports.notifyOwner) break;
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
    // The parent may have been reminded in this same tick: the notice states what actually happened.
    const reminded = handoffs.map((h) =>
      h.parentNudgedAt === null && nudgedNow.has(h.id) ? { ...h, parentNudgedAt: now } : h,
    );
    let delivered = false;
    let maybeDelivered = false;
    try {
      delivered = await withTimeout(
        ports.notifyOwner({ parentSessionKey, handoffs: reminded, now }),
        "Owner notice",
        timeoutMs,
      );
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
  return {
    ...(prClosed > 0 ? { prClosed } : {}),
    ...(prSuperseded > 0 ? { prSuperseded } : {}),
    nudged,
    escalated,
    expired,
    failures,
  };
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
}

/** How many PRs one audit reads at most: the audit is a check, not a crawl. */
export const HANDOFF_AUDIT_MAX_PRS = 30;

export type HandoffAuditVerdict = "live" | "pr-ended" | "head-moved" | "untied" | "unread";

export interface HandoffAuditFinding {
  handoffId: string;
  verdict: HandoffAuditVerdict;
  /** `owner/repo#n` when the wait is tied to a PR. */
  pr: string | null;
  /** Why: the reason the reconciler would close it with, or why it could not be judged. */
  reason: string | null;
}

/**
 * `sessions handoffs --audit`: the same verdict the reconciler acts on, reported instead of applied, so a wait
 * that outlives its PR is seen even when the reconciler is not running or cannot read GitHub. A wait is `live`
 * (its PR is open on its head, or open with no head to compare), `pr-ended` or `head-moved` (the reconciler
 * closes it on its next read), `untied` (no PR can be found for it: a decision, a free-text ref, a SHA no PR or
 * two PRs named) or `unread` (its PR could not be read now, or the audit read cap was reached). Reads only.
 */
export async function auditHandoffPullRequests(
  open: readonly Handoff[],
  read: NonNullable<HandoffDeliveryPorts["readPullRequestState"]>,
  options: {
    maxPrs?: number;
    timeoutMs?: number;
    now?: number;
    followedRepositories?: () => ReadonlySet<string>;
  } = {},
): Promise<{ findings: HandoffAuditFinding[]; prsRead: number; readFailures: number }> {
  const now = options.now ?? Date.now();
  const waits = open.filter((handoff) => handoff.status === "open");
  const tied = new Map(
    tieWaitsToPullRequests(waits, options.followedRepositories).map((entry) => [entry.handoff.id, entry.target]),
  );
  // A plain SHA that only ANOTHER session paired with a PR is not trusted (it never closes the wait), but the
  // audit says so: that is either a forged pair or a wait declared under another parent than its PR's author.
  const untiedShas = waits
    .filter((h) => !tied.has(h.id) && h.ref && /^[0-9a-f]{40}$/i.test(h.ref.trim()))
    .map((h) => h.ref!.trim().toLowerCase());
  const elsewhere = untiedShas.length ? pullRequestsNamingShasAnyParent(untiedShas) : new Map<string, Set<string>>();
  const result = await auditPullTargets(
    waits.map((handoff) => {
      const sha = handoff.ref?.trim().toLowerCase() ?? "";
      const named = tied.has(handoff.id) ? undefined : elsewhere.get(sha);
      return {
        id: handoff.id,
        target: tied.get(handoff.id) ?? null,
        age: now - handoff.createdAt,
        ...(named?.size
          ? {
              untiedReason: `SHA paired with ${[...named].sort().join(", ")} only by another session or an unfollowed repository; not trusted`,
            }
          : {}),
      };
    }),
    read,
    options,
  );
  return {
    findings: result.findings.map(({ id, ...finding }) => ({ handoffId: id, ...finding })),
    prsRead: result.prsRead,
    readFailures: result.readFailures,
  };
}

/**
 * The audit verdict for any items that may be tied to a PR (a wait, a thread): one read per distinct PR, at most
 * `maxPrs`, reads only. An item with no target is `untied`; one whose PR was not read (failure, or the cap) is
 * `unread` with the cause, never `pr-ended`.
 */
export async function auditPullTargets(
  items: ReadonlyArray<{ id: string; target: HandoffPullTarget | null; age?: number; untiedReason?: string }>,
  read: NonNullable<HandoffDeliveryPorts["readPullRequestState"]>,
  options: { maxPrs?: number; timeoutMs?: number } = {},
): Promise<{
  findings: Array<{ id: string; verdict: HandoffAuditVerdict; pr: string | null; reason: string | null }>;
  prsRead: number;
  readFailures: number;
}> {
  const maxPrs = options.maxPrs ?? HANDOFF_AUDIT_MAX_PRS;
  const timeoutMs = options.timeoutMs ?? HANDOFF_PR_READ_TIMEOUT_MS;
  const snapshots = new Map<string, PullRequestSnapshot | Error>();
  let prsRead = 0;
  let readFailures = 0;
  for (const { target } of items) {
    if (!target) continue;
    const key = prKey(target);
    if (snapshots.has(key) || snapshots.size >= maxPrs) continue;
    try {
      snapshots.set(
        key,
        toSnapshot(await withTimeout(read({ repo: target.repo, pr: target.pr }), "PR state read", timeoutMs)),
      );
      prsRead++;
    } catch (error) {
      readFailures++;
      snapshots.set(key, error instanceof Error ? error : new Error(String(error)));
    }
  }
  const findings = items.map(({ id, target, age, untiedReason }) => {
    if (!target) return { id, verdict: "untied" as const, pr: null, reason: untiedReason ?? null };
    const pr = prKey(target);
    const snapshot = snapshots.get(pr);
    if (!snapshot) return { id, verdict: "unread" as const, pr, reason: "audit read cap reached" };
    if (snapshot instanceof Error) return { id, verdict: "unread" as const, pr, reason: snapshot.message };
    const verdict = pullRequestWaitVerdict(target, snapshot, age);
    return verdict.verdict === "live"
      ? { id, verdict: "live" as const, pr, reason: null }
      : { id, verdict: verdict.verdict, pr, reason: verdict.reason };
  });
  return { findings, prsRead, readFailures };
}

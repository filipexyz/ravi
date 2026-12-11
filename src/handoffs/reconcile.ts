import { dbListTriggers } from "../triggers/triggers-db.js";
import { listWatches } from "../watch/watch-db.js";
import { redactDiagnosticText } from "../utils/error-diagnostic.js";
import { logger } from "../utils/logger.js";
import {
  type HandoffPullTarget,
  type PullRequestSnapshot,
  handoffPullTarget,
  isPlainShaWait,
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
 * How often one PR named by an open wait is read. The read is the ONLY path that closes a wait on its PR's life:
 * the PR watch event only asks for the PR to be read on the next tick (`markPullRequestForRead`). Two closers
 * raced (review of #1435, B10-B12): the watch closed waits the poll would not tie, and the thread retirement then
 * depended on which one came first. A repo whose PR events are declared by a Console watch that stopped
 * delivering never sends one (30/11: 404 of 406 such waits closed by hand), so the poll runs anyway.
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
  /**
   * Retires the review threads whose wait the PR's life closed (ended PR or old head), from the persisted state:
   * called every tick, whoever closed the wait and whenever, so a retirement a crash or a lost tick skipped is done
   * on the next one. A channel adapter owns the threads; best effort: a failure is logged and never undoes a close.
   */
  retireEndedReviewThreads?: () => Promise<number>;
  /** The repositories whose PRs may be read; defaults to the ones this install follows (`followedRepositoriesHere`). */
  followedRepositories?: () => ReadonlySet<string>;
}

/**
 * The repositories this install follows: any enabled `gh-follow:<owner/repo>#<n>` trigger, and any active GitHub
 * watch (local or Console) of a repository. The runtime's GitHub credential reads only PRs of these (the #944 rule:
 * a thread cannot point the credential at a repository of its choosing; both sources are set up by the install,
 * not by a wait). By repository and not by PR, because a PR's own follow is removed once it merges and its waits
 * must still close; a PR followed here is always of a followed repository. A wait on a PR of any other repository
 * is never read: it stays open (reminded as before) and the audit says it was not read.
 */
export function followedRepositoriesHere(): ReadonlySet<string> {
  const repos = new Set<string>();
  for (const trigger of dbListTriggers({ enabledOnly: true })) {
    const match = /^gh-follow:([^#\s]+)#\d+$/i.exec(trigger.name);
    if (match) repos.add(match[1]!.toLowerCase());
  }
  // A repository watched here sends its PR events; since those only ask for a read, its PRs must be readable.
  for (const watch of listWatches({ provider: "github", status: "active", limit: 500 }).items) {
    const repo = watch.resourceRef.trim().toLowerCase();
    if (/^[^/\s#]+\/[^/\s#]+$/.test(repo)) repos.add(repo);
  }
  return repos;
}

const NOT_FOLLOWED_REASON = "the PR is of a repository this install does not follow: not read";

let registered: HandoffDeliveryPorts = {};

/** Channel adapters register how they deliver; the latest registration for a port wins. */
export function registerHandoffDeliveryPorts(ports: HandoffDeliveryPorts): void {
  registered = { ...registered, ...ports };
}

export function resetHandoffDeliveryPortsForTest(): void {
  registered = {};
  lastPullRequestCheck.clear();
  readNext.clear();
}

/** When each PR was last read, so a PR is read at most once per `HANDOFF_PR_CHECK_MS` whatever the tick rate. */
const lastPullRequestCheck = new Map<string, number>();
/** PRs a watch event said ended: read on the next tick ahead of the others, whatever their last read. */
const readNext = new Set<string>();

/**
 * The PR watch reported this PR merged or closed: read it on the next tick, first. The event closes nothing itself:
 * only the read closes a wait (by the wait's own canonical ref) and retires its review thread, so the outcome never
 * depends on which of the two saw the PR end first (review of #1435, B10-B12).
 */
export function markPullRequestForRead(repo: string, pr: number): void {
  readNext.add(prKey({ repo, pr }));
}

function toSnapshot(reading: PullRequestSnapshot | { merged: boolean } | null): PullRequestSnapshot {
  if (!reading) return { state: "open", headSha: null };
  if ("state" in reading) return reading;
  return { state: reading.merged ? "merged" : "closed" };
}

/**
 * The open waits tied to a PR by their own ref (`owner/repo#n@<sha>`, which only the waiting thread wrote), each
 * with its PR. Decision waits and waits that name no PR (a plain SHA, free text) are left out: nothing infers their
 * PR, so they keep their own paths (the parent, `handoff-ack`, the 7-day expiry) and the audit names them.
 */
export function tieWaitsToPullRequests(
  open: readonly Handoff[],
): Array<{ handoff: Handoff; target: HandoffPullTarget }> {
  const tied: Array<{ handoff: Handoff; target: HandoffPullTarget }> = [];
  for (const handoff of open) {
    const target = handoffPullTarget(handoff);
    if (target) tied.push({ handoff, target });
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
  followedRepositories: () => ReadonlySet<string> = followedRepositoriesHere,
): Promise<{ closed: Handoff[]; ended: number; superseded: number; deferred: (handoff: Handoff) => boolean }> {
  const byPr = new Map<
    string,
    { repo: string; pr: number; waits: Array<{ handoff: Handoff; target: HandoffPullTarget }> }
  >();
  let followed: ReadonlySet<string> | null = null;
  for (const entry of tieWaitsToPullRequests(open)) {
    // Never read a PR of a repository this install does not follow; that wait keeps its other paths.
    followed ??= followedRepositories();
    if (!followed.has(entry.target.repo.toLowerCase())) continue;
    const key = prKey(entry.target);
    const group = byPr.get(key) ?? { repo: entry.target.repo, pr: entry.target.pr, waits: [] };
    group.waits.push(entry);
    byPr.set(key, group);
  }
  const closed: Handoff[] = [];
  let ended = 0;
  let superseded = 0;
  // A PR the watch said ended first, then least recently read, so a cap per tick still reaches every PR in turn.
  const rank = (key: string) => (readNext.has(key) ? -1 : (lastPullRequestCheck.get(key) ?? 0));
  const due = [...byPr]
    .filter(([key]) => {
      const last = lastPullRequestCheck.get(key);
      return readNext.has(key) || last === undefined || now - last >= HANDOFF_PR_CHECK_MS;
    })
    .sort(([a], [b]) => rank(a) - rank(b))
    .slice(0, HANDOFF_PR_READS_PER_TICK);
  for (const [key, group] of due) {
    lastPullRequestCheck.set(key, now);
    readNext.delete(key);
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
  for (const key of readNext) if (!byPr.has(key)) readNext.delete(key);
  // A wait whose PR was never read yet (left out of this tick by the cap, or declared while the PRs were being
  // read) is not reminded before its PR is read: it may be a PR that ended (review of #1435, B4). A predicate and
  // not a list of ids from the first read, so it judges the waits a reminder actually sends (B4, concurrent
  // variant). Once its PR was read at least once it is reminded as usual, even when later reads fail, so a GitHub
  // outage never silences the reminders.
  const deferred = (handoff: Handoff) => {
    const target = handoffPullTarget(handoff);
    if (!target) return false;
    followed ??= followedRepositories();
    return followed.has(target.repo.toLowerCase()) && !lastPullRequestCheck.has(prKey(target));
  };
  return { closed, ended, superseded, deferred };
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
  let deferred: (handoff: Handoff) => boolean = () => false;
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
    deferred = result.deferred;
    // Read the waits again: another path (a parent ack, a thread close) may have closed some while the PRs were
    // being read, and a reminder must not name a wait that is no longer open (review of #1435, B3).
    all = listHandoffs();
  }
  // Every tick, from what is persisted: a review thread whose wait ended with its PR is retired even when the close
  // happened on an earlier tick, before a restart, or on the declaration itself (review of #1435, B12).
  if (ports.retireEndedReviewThreads) {
    try {
      await withTimeout(ports.retireEndedReviewThreads(), "Review thread retirement", timeoutMs);
    } catch (error) {
      log.warn("Review threads of ended PRs not retired this tick; the next tick retries", {
        error: errorMessage(error),
      });
    }
  }
  const plan = planHandoffActions(all, now);
  plan.nudge = plan.nudge.filter((handoff) => !deferred(handoff));
  // The owner is not told of a wait whose PR was never read yet either: it may be a PR that ended.
  for (const [parent, group] of plan.escalate) {
    const kept = group.filter((handoff) => !deferred(handoff));
    if (kept.length) plan.escalate.set(parent, kept);
    else plan.escalate.delete(parent);
  }

  for (const handoff of plan.expire) {
    const acked = acknowledgeHandoff(handoff.id, "expired: no action for 7 days", now);
    if (!acked) continue;
    expired++;
    await publishHandoffEvent("acknowledged", acked, now);
  }
  const expiredIds = new Set(plan.expire.map((h) => h.id));

  const nudgedNow = new Set<string>();
  const nudgeByParent = new Map<string, Handoff[]>();
  for (const handoff of plan.nudge) {
    if (uncertainParentReminders.has(handoff.id)) continue;
    const group = nudgeByParent.get(handoff.parentSessionKey) ?? [];
    group.push(handoff);
    nudgeByParent.set(handoff.parentSessionKey, group);
  }
  for (const [parentSessionKey, planned] of nudgeByParent) {
    if (!ports.notifyParent) break;
    // The state at the moment of sending, not at the start of the tick: a wait another path closed (or another
    // tick reminded) in between is left out of the reminder, and one declared in between is judged like the rest.
    // Everything the reminder sends comes from this one read (review of #1435, B4 concurrent variant).
    const fresh = listHandoffs({ parentSessionKey }).filter((h) => !expiredIds.has(h.id) && !deferred(h));
    const freshById = new Map(fresh.map((h) => [h.id, h]));
    const due = planned.flatMap((h) => {
      const current = freshById.get(h.id);
      return current && current.parentNudgedAt === null ? [current] : [];
    });
    if (due.length === 0) continue;
    // A wait whose PR read was never tried is left out of the CONTENT too, not only out of the due list: it may be
    // a PR that ended (review of #1435, B4 residual). It stays open and eligible for the next tick.
    const siblings = handoffsForReminder(fresh, parentSessionKey, due, now);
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

/**
 * The command that ties a plain-SHA wait to its PR from its own thread, accepted by `sessions report` for every
 * kind: the message is required, and the PR goes into `--ref` as `owner/repo#n@<sha>` (the form a wait's own ref
 * is tied by), so no kind needs `--pr` (which `dispatch` does not take). The parent replaces `<owner/repo#n>`.
 */
export function tieCommand(kind: Handoff["kind"], sha: string): string {
  // The tied form is lower case only (`parsePullRequestHandoffRef`): a SHA recorded in upper case is printed lower.
  return `ravi sessions report "<one line for the parent>" --awaiting ${kind} --ref <owner/repo#n>@${sha.trim().toLowerCase()}`;
}

/** How many PRs one audit reads at most: the audit is a check, not a crawl. */
export const HANDOFF_AUDIT_MAX_PRS = 30;
/** The time one audit may spend reading PRs: under the gateway's 30 s request time, with room for the reply. */
export const HANDOFF_AUDIT_BUDGET_MS = 20_000;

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
    budgetMs?: number;
    now?: number;
    followedRepositories?: () => ReadonlySet<string>;
  } = {},
): Promise<{ findings: HandoffAuditFinding[]; prsRead: number; readFailures: number }> {
  const now = options.now ?? Date.now();
  const waits = open.filter((handoff) => handoff.status === "open");
  const tied = new Map(tieWaitsToPullRequests(waits).map((entry) => [entry.handoff.id, entry.target]));
  const result = await auditPullTargets(
    waits.map((handoff) => ({
      id: handoff.id,
      target: tied.get(handoff.id) ?? null,
      age: now - handoff.createdAt,
      ...(isPlainShaWait(handoff)
        ? {
            untiedReason: `no PR tied to this wait: its PR never closes it (only the parent, the thread or the 7-day expiry do); tie it from its thread with ${tieCommand(handoff.kind, handoff.ref!.trim())}`,
          }
        : {}),
    })),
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
  options: {
    maxPrs?: number;
    timeoutMs?: number;
    budgetMs?: number;
    followedRepositories?: () => ReadonlySet<string>;
  } = {},
): Promise<{
  findings: Array<{ id: string; verdict: HandoffAuditVerdict; pr: string | null; reason: string | null }>;
  prsRead: number;
  readFailures: number;
}> {
  const maxPrs = options.maxPrs ?? HANDOFF_AUDIT_MAX_PRS;
  const timeoutMs = options.timeoutMs ?? HANDOFF_PR_READ_TIMEOUT_MS;
  // The whole audit answers within the gateway's request time (30 s): a remote caller must get the findings, not a
  // transport timeout (review of #1435, B7). Reads stop when the budget is spent; the rest is `unread` with why.
  const deadline = Date.now() + (options.budgetMs ?? HANDOFF_AUDIT_BUDGET_MS);
  let budgetSpent = false;
  const snapshots = new Map<string, PullRequestSnapshot | Error>();
  let prsRead = 0;
  let readFailures = 0;
  const followed = items.some((item) => item.target)
    ? (options.followedRepositories ?? followedRepositoriesHere)()
    : new Set<string>();
  const readable = (target: HandoffPullTarget) => followed.has(target.repo.toLowerCase());
  for (const { target } of items) {
    if (!target || !readable(target)) continue;
    const key = prKey(target);
    if (snapshots.has(key) || snapshots.size >= maxPrs) continue;
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      budgetSpent = true;
      break;
    }
    try {
      snapshots.set(
        key,
        toSnapshot(
          await withTimeout(
            read({ repo: target.repo, pr: target.pr }),
            "PR state read",
            Math.min(timeoutMs, remaining),
          ),
        ),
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
    if (!readable(target)) return { id, verdict: "unread" as const, pr, reason: NOT_FOLLOWED_REASON };
    const snapshot = snapshots.get(pr);
    if (!snapshot)
      return {
        id,
        verdict: "unread" as const,
        pr,
        reason: budgetSpent
          ? `audit time budget reached (${(options.budgetMs ?? HANDOFF_AUDIT_BUDGET_MS) / 1000} s per run)`
          : `audit PR limit reached (${maxPrs} PRs per run)`,
      };
    // The read's own error text, redacted like every other diagnostic the CLI prints.
    if (snapshot instanceof Error)
      return { id, verdict: "unread" as const, pr, reason: redactDiagnosticText(snapshot.message) };
    const verdict = pullRequestWaitVerdict(target, snapshot, age);
    return verdict.verdict === "live"
      ? { id, verdict: "live" as const, pr, reason: null }
      : { id, verdict: verdict.verdict, pr, reason: verdict.reason };
  });
  return { findings, prsRead, readFailures };
}

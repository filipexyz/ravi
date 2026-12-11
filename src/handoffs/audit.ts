import packageInfo from "../../package.json" with { type: "json" };
import { dbListTriggers } from "../triggers/triggers-db.js";
import { redactDiagnosticText } from "../utils/error-diagnostic.js";
import { listWatchedRepositories } from "../watch/watch-db.js";
import { listRecordedFollowedRepositories } from "./followed-repositories.js";
import {
  type HandoffPullTarget,
  type PullRequestSnapshot,
  handoffPullTarget,
  isPlainShaWait,
  prKey,
  pullRequestWaitVerdict,
} from "./pr-lifecycle.js";
import { HANDOFF_PR_READ_TIMEOUT_MS } from "./reconcile.js";
import type { Handoff } from "./store.js";

/**
 * The audits of open waits and threads against the PRs they are about: `sessions handoffs --audit` and
 * `sessions threads --audit`. READ ONLY: they report, they close nothing. A wait or thread whose PR ended, whose
 * head moved, that names no PR, or whose PR could not be read is named, with why, and a plain-SHA wait comes with
 * the command that ties it. Closing waits and threads on a PR's life automatically is not part of this contract
 * (review of #1435, round 7: it is a state machine with several origins, designed apart).
 */

/** Reads a PR: ended, or open with its head (`readPullLifecycle`). A failed read throws. */
export type PullRequestReader = (target: {
  repo: string;
  pr: number;
}) => Promise<PullRequestSnapshot | { merged: boolean } | null>;

/**
 * The repositories this install follows or has followed: any enabled `gh-follow:<owner/repo>#<n>` trigger, and every
 * repository with a GitHub watch row here, whatever its status (`listWatchedRepositories`: all rows, no page). The
 * audits read PRs only of these with the runtime's GitHub credential (the #944 rule: a thread cannot point the
 * credential at a repository of its choosing; both sources are written by the install's follow and watch paths,
 * never by a wait's ref).
 *
 * Persisted and monotonic, not the live follows: when the last PR of a repository merges, the follow sweep deletes
 * its follow and then the repository's orphan local watch, and a set of live follows lost the repository right when
 * that PR mattered (review of #1435, round 6, B1). Every follow arms a watch (`ensureRepoWatch`), and a watch removal
 * only marks its row, so the row outlives both.
 */
export function followedRepositoriesHere(): ReadonlySet<string> {
  const repos = new Set<string>(listRecordedFollowedRepositories());
  const own = installationRepository();
  if (own) repos.add(own);
  for (const trigger of dbListTriggers({ enabledOnly: true })) {
    const match = /^gh-follow:([^#\s]+)#\d+$/i.exec(trigger.name);
    if (match) repos.add(match[1]!.toLowerCase());
  }
  for (const repo of listWatchedRepositories("github")) if (/^[^/\s#]+\/[^/\s#]+$/.test(repo)) repos.add(repo);
  return repos;
}

/**
 * The repository of this install's own package: the `repository` of the `package.json` it runs from (a GitHub URL),
 * shipped with the runtime and not written by anyone at run time. Its PRs are always readable.
 */
export function installationRepository(
  repository: unknown = (packageInfo as { repository?: unknown }).repository,
): string | null {
  const url = typeof repository === "string" ? repository : (repository as { url?: unknown } | null)?.url;
  const match = typeof url === "string" ? /github\.com[/:]([^/\s#]+)\/([^/\s#]+?)(?:\.git)?\/?$/i.exec(url) : null;
  return match ? `${match[1]}/${match[2]}`.toLowerCase() : null;
}

const NOT_FOLLOWED_REASON = "the PR is of a repository this install does not follow: not read";

function withTimeout<T>(work: Promise<T>, label: string, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    work,
    new Promise<T>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs / 1000} s`)), timeoutMs);
    }),
  ]).finally(() => clearTimeout(timer));
}

function toSnapshot(reading: PullRequestSnapshot | { merged: boolean } | null): PullRequestSnapshot {
  if (!reading) return { state: "open", headSha: null };
  if ("state" in reading) return reading;
  return { state: reading.merged ? "merged" : "closed" };
}

/** The open waits tied to a PR by their own ref (`owner/repo#n@<sha>`), each with its PR. Nothing infers a PR. */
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

export type HandoffAuditVerdict = "live" | "pr-ended" | "head-moved" | "untied" | "unread" | "target-conflict";

export interface HandoffAuditFinding {
  handoffId: string;
  /** A wait names one PR at most, so it is never `target-conflict` (that is a thread whose review and wait disagree). */
  verdict: Exclude<HandoffAuditVerdict, "target-conflict">;
  /** `owner/repo#n` when the wait is tied to a PR. */
  pr: string | null;
  /** Why: the PR's end or its new head, or why it could not be judged. */
  reason: string | null;
}

/**
 * `sessions handoffs --audit`: each open wait judged against its PR, reported and never applied. A wait is `live`
 * (its PR is open on its head, or open with no head to compare), `pr-ended` (its PR merged or closed), `head-moved`
 * (its PR is open on another head than the wait's), `untied` (no PR is named by its own ref: a decision, free text,
 * a plain SHA) or `unread` (its PR is of a repository not followed here, its read failed, or the audit's PR or time
 * limit was reached). Reads only.
 */
export async function auditHandoffPullRequests(
  open: readonly Handoff[],
  read: PullRequestReader,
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
            untiedReason: `no PR tied to this wait: it names only a SHA; tie it from its thread with ${tieCommand(handoff.kind, handoff.ref!.trim())}`,
          }
        : {}),
    })),
    read,
    options,
  );
  return {
    // No item carries a conflict here, so no finding is `target-conflict`.
    findings: result.findings.map(({ id, verdict, ...finding }) => ({
      handoffId: id,
      verdict: verdict as HandoffAuditFinding["verdict"],
      ...finding,
    })),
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
  items: ReadonlyArray<{
    id: string;
    target: HandoffPullTarget | null;
    age?: number;
    untiedReason?: string;
    /** The item names two PRs that disagree: reported as `target-conflict`, never read nor judged. */
    conflict?: string;
  }>,
  read: PullRequestReader,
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
  for (const { target, conflict } of items) {
    if (!target || conflict || !readable(target)) continue;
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
  const findings = items.map(({ id, target, age, untiedReason, conflict }) => {
    if (!target) return { id, verdict: "untied" as const, pr: null, reason: untiedReason ?? null };
    const pr = prKey(target);
    if (conflict) return { id, verdict: "target-conflict" as const, pr, reason: conflict };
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

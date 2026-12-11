import { parsePullRequestHandoffRef } from "./review-dispatch.js";
import type { Handoff } from "./store.js";

/**
 * A wait tied to a PR follows that PR's life: it is owed nothing once the PR ended, and a wait about a head the
 * PR no longer has is about code nobody will merge. Before this rule only `review`/`merge` waits that named the
 * PR in their ref (`owner/repo#n@<sha>`) closed when the PR ended; a reviewer's verdict reported with a plain
 * SHA (`--awaiting instruction <sha>`, `--awaiting merge <sha>`) and every wait about an old head of a PR still
 * open stayed open until the 7-day expiry, and the parent was reminded of all of them (11/12: 134 open waits on
 * `main`, most of them on PRs already merged or on heads replaced by a newer push).
 *
 * A wait is tied ONLY by its own ref: the PR a thread named for its own wait (`--pr`, the canonical
 * `owner/repo#n@<sha>`, validated by `parsePullRequestRef`). A plain SHA is never resolved to a PR through any
 * history: every way of doing it (a global SHA index, then one scoped to the parent) let one session's records
 * decide which PR another session's wait belongs to (review of #1435: B1 security, B1/B2/B8 Codex). A wait with a
 * plain SHA stays open and the audit names it, with the command that ties it.
 *
 * Pure and channel-free: the reconciler reads the PRs and closes the waits; `sessions handoffs --audit` uses the
 * same verdict to report what is left.
 */

/** What one read of a PR says. `headSha` is present only when the PR is open and its head was read. */
export type PullRequestSnapshot = { state: "merged" | "closed" } | { state: "open"; headSha: string | null };

export interface HandoffPullTarget {
  /** `owner/repo` lower-cased, as review refs store it. */
  repo: string;
  pr: number;
  /** The head the wait is about. */
  sha: string;
}

const FULL_SHA = /^[0-9a-f]{40}$/;

/** The key of a PR: repository AND number, so two repositories with the same PR number never share a read. */
export function prKey(target: { repo: string; pr: number }): string {
  return `${target.repo.toLowerCase()}#${target.pr}`;
}

/**
 * The PR a wait is about, from its own ref only, or null. A decision wait is never tied: its question is the
 * owner's, answered or retired only through its own paths.
 */
export function handoffPullTarget(
  handoff: Pick<Handoff, "kind" | "ref" | "decisionId" | "status">,
): HandoffPullTarget | null {
  if (handoff.status !== "open" || handoff.kind === "decision" || handoff.decisionId) return null;
  const named = parsePullRequestHandoffRef(handoff.ref);
  return named ? { repo: named.repo, pr: named.pr, sha: named.sha } : null;
}

/** A wait whose ref is a plain full SHA: it names a head but no PR, so nothing closes it but the parent. */
export function isPlainShaWait(handoff: Pick<Handoff, "kind" | "ref" | "status">): boolean {
  return (
    handoff.status === "open" && handoff.kind !== "decision" && FULL_SHA.test(handoff.ref?.trim().toLowerCase() ?? "")
  );
}

export type PullRequestWaitVerdict =
  | { verdict: "live" }
  | { verdict: "pr-ended"; status: "acknowledged"; reason: "PR merged" | "PR closed" }
  | { verdict: "head-moved"; status: "superseded"; reason: string };

/**
 * What a read of the PR means for one wait tied to it. The PR ended: the wait closes (`PR merged`/`PR closed`,
 * the same reason the PR event gives). The PR is open and its head is another commit than the one the wait is
 * about: the wait is superseded (`PR head moved: <sha7>`); a verdict on an old head is not a verdict on the PR.
 * An open PR whose head was not read, or a wait that names no head, stays live.
 */
/**
 * A wait is never superseded by a head read within this long of being declared: a read that lags a push by a few
 * seconds must not take the wait on the new head for one on an old head. Waits are declared minutes after the
 * push (with the gate of that head green), so a real old-head wait is always older than this.
 */
export const HANDOFF_HEAD_MOVED_MIN_AGE_MS = 5 * 60_000;

export function pullRequestWaitVerdict(
  target: HandoffPullTarget,
  snapshot: PullRequestSnapshot,
  /** How long ago the wait was declared; omitted (an audit of a target with no wait) means old enough. */
  age?: number,
): PullRequestWaitVerdict {
  if (snapshot.state !== "open")
    return {
      verdict: "pr-ended",
      status: "acknowledged",
      reason: snapshot.state === "merged" ? "PR merged" : "PR closed",
    };
  const head = snapshot.headSha?.trim().toLowerCase() ?? "";
  if (!FULL_SHA.test(head) || head === target.sha) return { verdict: "live" };
  if (age !== undefined && age < HANDOFF_HEAD_MOVED_MIN_AGE_MS) return { verdict: "live" };
  return { verdict: "head-moved", status: "superseded", reason: `PR head moved: ${head.slice(0, 7)}` };
}

import { parsePullRequestHandoffRef } from "./review-dispatch.js";
import type { Handoff } from "./store.js";

/**
 * How a wait relates to the PR it names, for the audits (`sessions handoffs --audit`, `sessions threads --audit`).
 * On 11/12 the `main` session had 134 open waits, most of them about PRs already merged or heads replaced by a newer
 * push, and nothing showed which: these helpers judge each wait against one read of its PR. They decide nothing and
 * close nothing.
 *
 * A wait is tied to a PR ONLY by its own ref, the canonical `owner/repo#n@<sha>` the waiting thread wrote (validated
 * by `parsePullRequestRef`). A plain SHA is never resolved to a PR through any other record: every way of doing it
 * (a global SHA index, then one scoped to the parent) let one session's records decide which PR another session's
 * wait belongs to (review of #1435: B1 security, B1/B2/B8 Codex). A plain-SHA wait is reported `untied`, with the
 * command that ties it.
 *
 * Pure and channel-free.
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

/** The PR an open wait names by its own ref, or null. A decision wait is never tied: its question is the owner's. */
export function handoffPullTarget(
  handoff: Pick<Handoff, "kind" | "ref" | "decisionId" | "status">,
): HandoffPullTarget | null {
  if (handoff.status !== "open" || handoff.kind === "decision" || handoff.decisionId) return null;
  const named = parsePullRequestHandoffRef(handoff.ref);
  return named ? { repo: named.repo, pr: named.pr, sha: named.sha } : null;
}

/** An open wait whose ref is a plain full SHA (any case): it names a head but no PR. */
export function isPlainShaWait(handoff: Pick<Handoff, "kind" | "ref" | "status">): boolean {
  return (
    handoff.status === "open" && handoff.kind !== "decision" && FULL_SHA.test(handoff.ref?.trim().toLowerCase() ?? "")
  );
}

/**
 * A wait is never judged `head-moved` within this long of being declared: a head read that lags a push by a few
 * seconds must not take a wait on the new head for one on an old head.
 */
export const HANDOFF_HEAD_MOVED_MIN_AGE_MS = 5 * 60_000;

export type PullRequestWaitVerdict =
  | { verdict: "live" }
  | { verdict: "pr-ended"; reason: "PR merged" | "PR closed" }
  | { verdict: "head-moved"; reason: string };

/**
 * What a read of the PR says about one wait tied to it: the PR ended (`PR merged`/`PR closed`), or it is open on
 * another head than the wait's (`PR head moved: <sha7>`), or the wait is live (its head, an unread head, or a wait
 * younger than `HANDOFF_HEAD_MOVED_MIN_AGE_MS`).
 */
export function pullRequestWaitVerdict(
  target: HandoffPullTarget,
  snapshot: PullRequestSnapshot,
  /** How long ago the wait was declared; omitted (a thread with no wait) means old enough. */
  age?: number,
): PullRequestWaitVerdict {
  if (snapshot.state !== "open")
    return { verdict: "pr-ended", reason: snapshot.state === "merged" ? "PR merged" : "PR closed" };
  const head = snapshot.headSha?.trim().toLowerCase() ?? "";
  if (!FULL_SHA.test(head) || head === target.sha) return { verdict: "live" };
  if (age !== undefined && age < HANDOFF_HEAD_MOVED_MIN_AGE_MS) return { verdict: "live" };
  return { verdict: "head-moved", reason: `PR head moved: ${head.slice(0, 7)}` };
}

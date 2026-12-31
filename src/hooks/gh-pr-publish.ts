import {
  ensureGhWatchFollow,
  buildGhFollowTriggerInput,
  type GhWatchFollowContext,
  type GhWatchFollowDeps,
  type GhWatchFollowResult,
} from "./gh-watch.js";
import {
  githubClient,
  findPublicationPr,
  parseGithub,
  pullSchema,
  readRef,
  type GithubRequest,
  type PullRequest,
} from "../pr/github.js";
import { DRAFT_REFUSED_RECOVERY, PAUSED_CI_RECOVERY, prError, type PublicationPhase } from "../pr/contracts.js";
import { requireFollowRuntime } from "../pr/follow-health.js";
import { dbGetTrigger, serializeReplySource } from "../triggers/triggers-db.js";
import { localWatchPauseCode } from "../watch/local-state.js";
import { getWatch } from "../watch/watch-db.js";
import { resolvePublicationFollowContext } from "../pr/context.js";

export interface GhPrPublication {
  repo: string;
  head: string;
  base: string;
  sha: string;
  title?: string;
  body?: string;
  context: GhWatchFollowContext;
}
export type GhPublicationRequest = GithubRequest;
export const requestGhPublication = githubClient();
export interface GhPrPublicationDeps {
  request?: GithubRequest;
  follow?: GhWatchFollowDeps;
  beforeFollow?: () => void;
  afterFollow?: () => void;
  phase?: (phase: PublicationPhase) => void;
  onPr?: (pr: PullRequest) => void;
  /** The plan saw the PR ready before the upload: a later draft is a person's decision. */
  knownReady?: boolean;
  /** The PR is this publication's (identity and fields agree) but its head.sha may still trail: record its number. */
  onPrObserved?: (pr: PullRequest) => void;
  verifyFollow?: (input: GhPrPublication, result: GhWatchFollowResult, prNumber: number) => Promise<void>;
  /** How long the PR's own head.sha may trail a ref that already holds the verified commit. */
  convergence?: Partial<HeadConvergence>;
}

/**
 * GitHub moves the branch ref first and the pull request's head.sha a moment later (22/12, #1503: two
 * publications stopped in phase `pr` on `head.sha` alone and the next read was already right). The
 * re-reads are few and short on purpose: they wait for that lag, never for a PR that is wrong.
 */
export interface HeadConvergence {
  /** Re-reads of the PR after the first mismatch; the lag has to clear within these. */
  rereads: number;
  /** Wait before each re-read; the last value repeats if there are more re-reads than entries. */
  delaysMs: readonly number[];
  sleep: (ms: number) => Promise<void>;
}
export const DEFAULT_HEAD_CONVERGENCE: HeadConvergence = {
  rereads: 4,
  delaysMs: [250, 500, 1000, 2000],
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

/** What the PR description says about the head it was published for. */
export type PublishedBodyHead = "current" | "stale" | "unmarked";
/** Both markers: descriptions written before 31/12 name the Git Data API, later ones git push. */
const PUBLICATION_MARKER =
  /Publication: (?:Git Data API via ravi pr publish|git push via ravi pr publish, with the repository's pre-push hook); head ([a-f0-9]{40})\./g;
/**
 * `pr publish` writes the head SHA into the description of a PR it creates and never rewrites a PR that
 * exists (title and body are the humans'). A reused PR can therefore still name an earlier head: report
 * it, do not edit it. A description this command did not mark makes no claim, so it is `unmarked`.
 */
export function publishedBodyHead(body: string | null | undefined, sha: string): PublishedBodyHead {
  const marks = [...(body ?? "").matchAll(PUBLICATION_MARKER)];
  const last = marks.at(-1)?.[1];
  return last === undefined ? "unmarked" : last === sha ? "current" : "stale";
}

function assertPublishedHead(pr: PullRequest, input: GhPrPublication): void {
  const mismatches = publishedHeadMismatches(pr, input);
  if (mismatches.length)
    throw prError(
      "PR_PUBLICATION_INCOMPLETE",
      `PR does not match the verified repository, branches and head SHA (${mismatches.join(", ")}); publication incomplete`,
    );
}

/** Each field of the PR GitHub returned that differs from the publication that was verified, by name. */
export function publishedHeadMismatches(pr: PullRequest, input: GhPrPublication): string[] {
  const out: string[] = [];
  if (pr.state !== "open") out.push(`state=${pr.state}`);
  if (pr.head.sha !== input.sha) out.push("head.sha");
  if (pr.head.ref !== input.head) out.push("head.ref");
  if (pr.head.repo.full_name.toLowerCase() !== input.repo.toLowerCase()) out.push("head.repo");
  if (pr.base.ref !== input.base) out.push("base.ref");
  if (pr.base.repo.full_name.toLowerCase() !== input.repo.toLowerCase()) out.push("base.repo");
  if (pr.html_url !== `https://github.com/${input.repo}/pull/${pr.number}`) out.push("html_url");
  return out;
}

function requireReadableHistory(code?: string | null) {
  if (code)
    throw prError(
      "PR_PUBLICATION_INCOMPLETE",
      `PR exists but local CI polling is paused (${code}). ${PAUSED_CI_RECOVERY}`,
      { retryable: true, partial: { localPollingPaused: true }, suggestedAction: PAUSED_CI_RECOVERY },
    );
}

function producerMismatches(repo: string, watch: ReturnType<typeof getWatch>) {
  const out: string[] = [];
  if (!watch) out.push("ci watch missing");
  else {
    if (watch.status !== "active") out.push(`watch.status=${watch.status}`);
    if (watch.placement !== "local") out.push(`watch.placement=${watch.placement}`);
    if (watch.provider !== "github") out.push(`watch.provider=${watch.provider}`);
    if (watch.resourceRef !== repo) out.push("watch.resourceRef");
    if (!watch.eventTypes.includes("workflow_run.completed")) out.push("watch.eventTypes");
  }
  if (!out.length && watch) requireReadableHistory(localWatchPauseCode(watch));
  return out;
}

/** The runner probe and final GitHub reads can both outlive the selected producer. */
export function assertPublicationProducer(
  repo: string,
  follow: GhWatchFollowResult,
  list?: GhWatchFollowDeps["listWatches"],
) {
  const id = follow.ciWatchId;
  const watch = !id
    ? null
    : list
      ? (list({ provider: "github", status: "active", resourceRef: repo, limit: -1 }).items.find((w) => w.id === id) ??
        null)
      : getWatch(id);
  const mismatches = producerMismatches(repo, watch);
  if (mismatches.length)
    throw prError("PR_PUBLICATION_INCOMPLETE", `PR exists but CI follow is incomplete (${mismatches.join(", ")}).`, {
      retryable: true,
    });
}

/** Each condition of a complete CI follow that the stored watch and trigger fail, by name. */
export function followMismatches(
  input: Pick<GhPrPublication, "repo">,
  watch: ReturnType<typeof getWatch> | null,
  trigger: ReturnType<typeof dbGetTrigger> | null,
  desired: ReturnType<typeof buildGhFollowTriggerInput>,
  desiredReplySource: string | null | undefined,
): string[] {
  const out = producerMismatches(input.repo, watch);
  if (!trigger) out.push("trigger missing");
  else {
    if (!trigger.enabled) out.push("trigger disabled");
    if (trigger.cooldownMs !== desired.cooldownMs) out.push("trigger.cooldownMs");
    if ((trigger.debounceMs ?? 0) !== (desired.debounceMs ?? 0)) out.push("trigger.debounceMs");
    if (!desiredReplySource) out.push("reply source unresolved");
    else if (serializeReplySource(trigger.replySource) !== desiredReplySource) out.push("trigger.replySource");
    for (const key of ["topic", "filter", "agentId", "replySession", "session", "accountId"] as const) {
      if (JSON.stringify(trigger[key as keyof typeof trigger]) !== JSON.stringify(desired[key as keyof typeof desired]))
        out.push(`trigger.${key}`);
    }
  }
  return out;
}

export async function verifyPublicationFollow(
  input: GhPrPublication,
  follow: GhWatchFollowResult,
  prNumber: number,
  deps: { watch?: typeof getWatch; trigger?: typeof dbGetTrigger; runtime?: typeof requireFollowRuntime } = {},
): Promise<void> {
  const watch = follow.ciWatchId ? (deps.watch ?? getWatch)(follow.ciWatchId) : null;
  const trigger = follow.triggerId ? (deps.trigger ?? dbGetTrigger)(follow.triggerId) : null;
  const desired = buildGhFollowTriggerInput(input.repo, prNumber, resolvePublicationFollowContext(input.context));
  const desiredReplySource = serializeReplySource(desired.replySource);
  const mismatches = followMismatches(input, watch, trigger, desired, desiredReplySource);
  if (mismatches.length || !trigger)
    throw prError(
      "PR_PUBLICATION_INCOMPLETE",
      // Name what the verification read: a bare "incomplete" sent every caller to rerun blind (29/11 study).
      `PR exists but CI follow is incomplete (${mismatches.join(", ")}); rerun publication to reconcile.`,
      { retryable: true },
    );
  await (deps.runtime ?? requireFollowRuntime)(trigger);
  resolvePublicationFollowContext(input.context);
}

/**
 * The PR is the one that was verified except that its head.sha still trails the ref. Wait for GitHub to
 * catch up, re-reading with every guard the first read had, and fail closed on anything else:
 * - the ref must be exactly the published SHA before each re-read and again before concluding;
 * - the PR must be the same pull request (number and node id) and must differ in head.sha alone;
 * - the reads are bounded; exhaustion is a retryable incomplete publication, never a success.
 * Nothing is written here: no upload, no ref move and no edit of the PR, so a human's concurrent
 * change to its title or description is never overwritten.
 */
async function settlePublishedHead(
  pr: PullRequest,
  input: GhPrPublication,
  readRefSha: () => Promise<string | null>,
  request: GithubRequest,
  options: {
    /** `pr`: before the follow, a draft is promoted later. `verify`: after it, the PR must already be ready. */
    phase: "pr" | "verify";
    /** The pull request this publication follows; every read must be this one. */
    anchor: PullRequest;
    /** Called once the PR is known to be this publication's (identity and every field but head.sha agree). */
    observe?: (pr: PullRequest) => void;
    /** The plan already saw this PR ready, before anything was uploaded (phase `pr` only). */
    knownReady?: boolean;
    convergence?: Partial<HeadConvergence>;
  },
): Promise<PullRequest> {
  const { anchor, phase } = options;
  const sameIdentity = (value: PullRequest) => value.number === anchor.number && value.node_id === anchor.node_id;
  const identityLost = () =>
    prError("PR_PUBLICATION_INCOMPLETE", "The pull request changed identity while publication was in progress.");
  // A PR this publication saw ready at ANY read (the plan, the first read, a re-read) and that reads as a draft later
  // was put back by a person: it is neither waited for nor promoted again, in either phase, and a rerun is not
  // suggested because a rerun finds a draft and promotes it. Only a PR that was a draft at every read and that this
  // publication promoted can still read as a draft in the final verification (the promotion not yet visible): that
  // one is a retryable incomplete result.
  let sawReady = options.knownReady === true || !anchor.draft;
  const draftRefusal = (value: PullRequest) => {
    if (!value.draft) {
      sawReady = true;
      return;
    }
    if (sawReady)
      throw prError(
        "PR_PUBLICATION_INCOMPLETE",
        "The PR was put back to draft while publishing; it was not promoted again.",
        { retryable: false, partial: { draftRefused: true }, suggestedAction: DRAFT_REFUSED_RECOVERY },
      );
    if (phase === "verify")
      throw prError("PR_PUBLICATION_INCOMPLETE", "PR is still draft; publication incomplete.", { retryable: true });
  };
  if (!sameIdentity(pr)) throw identityLost();
  const first = publishedHeadMismatches(pr, input);
  // Only a lag of head.sha is waited for; any other difference is a wrong PR and is refused as before.
  if (first.length && (first.length !== 1 || first[0] !== "head.sha")) {
    assertPublishedHead(pr, input);
    return pr;
  }
  draftRefusal(pr);
  options.observe?.(pr);
  if (!first.length) return pr;
  const { rereads, delaysMs, sleep } = { ...DEFAULT_HEAD_CONVERGENCE, ...options.convergence };
  // The branch must still be exactly the published commit; a branch that moved or was removed is not a lag.
  const requireRef = async () => {
    if ((await readRefSha()) !== input.sha)
      throw prError(
        "REMOTE_REF_CHANGED",
        "Remote branch moved or was removed while waiting for the PR head; the wait itself wrote nothing (earlier steps of this publication may have).",
      );
  };
  for (let attempt = 0; attempt < rereads; attempt++) {
    await sleep(delaysMs[Math.min(attempt, delaysMs.length - 1)] ?? 0);
    resolvePublicationFollowContext(input.context);
    await requireRef();
    const next = parseGithub(pullSchema, await request(`repos/${input.repo}/pulls/${pr.number}`, "GET"));
    if (!sameIdentity(next)) throw identityLost();
    const mismatches = publishedHeadMismatches(next, input);
    if (mismatches.length && (mismatches.length !== 1 || mismatches[0] !== "head.sha")) {
      assertPublishedHead(next, input);
      return next;
    }
    draftRefusal(next);
    if (!mismatches.length) {
      // Revalidate what the conclusion rests on: the ref still holds the commit and the PR is still this one.
      await requireRef();
      return next;
    }
  }
  // Exhausted: say "moved" when the branch moved during the last read, not "lagging".
  await requireRef();
  throw prError(
    "PR_PUBLICATION_INCOMPLETE",
    `The PR head.sha still trails the published branch after ${rereads} re-reads; publication incomplete. The ref and the PR identity were verified on every read.`,
    {
      retryable: true,
      suggestedAction:
        "Rerun the same publication with the same --expect-sha: nothing is uploaded again and the follow is reconciled once.",
    },
  );
}

/** Shared final publication step. Retry repairs the same PR and the existing follow registry. */
export async function publishGhPr(input: GhPrPublication, deps: GhPrPublicationDeps = {}) {
  if (
    !/^[\w.-]+\/[\w.-]+$/.test(input.repo) ||
    !/^[a-f0-9]{40}$/.test(input.sha) ||
    !input.head ||
    !input.base ||
    input.head === input.base
  )
    throw prError(
      "USAGE_ERROR",
      "Publication requires owner/repo, a full verified commit SHA and distinct branches.",
      {},
      2,
    );
  if (!input.context.agentId || !(input.context.sessionName || input.context.sessionKey))
    throw prError("PUBLICATION_SESSION_REQUIRED", "Publication requires the publishing Ravi agent and session");
  // Keep the original publisher: registration must re-read its durable lineage
  // after GitHub I/O, including closure/pruning while publication is in flight.
  resolvePublicationFollowContext(input.context);
  const request = deps.request ?? requestGhPublication;
  const root = `repos/${input.repo}`;
  // The validated reader: a missing branch, another ref name or a non-commit object is not "the published ref".
  const readRefSha = () => readRef(request, input.repo, input.head);
  if ((await readRefSha()) !== input.sha)
    throw prError("REMOTE_REF_CHANGED", "Remote branch does not match the verified local commit SHA");
  deps.phase?.("pr");
  let pr = await findPublicationPr(request, input.repo, input.head, input.base);
  let reused = Boolean(pr);
  if (!pr) {
    if (!input.title?.trim() || !input.body?.trim())
      throw prError("USAGE_ERROR", "A new PR requires --title and --body-file.", {}, 2);
    try {
      pr = parseGithub(
        pullSchema,
        await request(`${root}/pulls`, "POST", {
          head: input.head,
          base: input.base,
          title: input.title,
          body: input.body,
          draft: false,
        }),
      );
    } catch (error) {
      if (
        error instanceof Error &&
        "code" in error &&
        ["PUBLICATION_AUDIT_FAILED", "PERMISSION_DENIED"].includes(String(error.code))
      )
        throw error;
      // A timeout or a competing publisher may have created it. A 422 by itself is not success.
      pr = await findPublicationPr(request, input.repo, input.head, input.base);
      if (!pr) throw error;
      reused = true;
    }
  }
  pr = await settlePublishedHead(pr, input, readRefSha, request, {
    phase: "pr",
    anchor: pr,
    observe: deps.onPrObserved,
    knownReady: deps.knownReady,
    convergence: deps.convergence,
  });
  deps.onPr?.(pr);
  deps.phase?.("follow");
  deps.beforeFollow?.();
  resolvePublicationFollowContext(input.context);
  const follow = await ensureGhWatchFollow(
    { repo: input.repo, prNumber: pr.number, context: input.context, reconcile: true },
    { ...deps.follow, localOnly: true },
  );
  requireReadableHistory(follow.ciWatchError);
  if (!follow.watchId || !follow.ciWatchId || !follow.triggerId)
    throw prError(
      "PR_PUBLICATION_INCOMPLETE",
      "PR exists but CI follow is incomplete; rerun publication to reconcile.",
      { retryable: true },
    );
  await (deps.verifyFollow ?? verifyPublicationFollow)(input, follow, pr.number);
  assertPublicationProducer(input.repo, follow, deps.follow?.listWatches);
  deps.afterFollow?.();
  if (pr.draft) {
    deps.phase?.("ready");
    const response = (await request("graphql", "POST", {
      query: "mutation($id:ID!){markPullRequestReadyForReview(input:{pullRequestId:$id}){pullRequest{isDraft}}}",
      variables: { id: pr.node_id },
    })) as { errors?: unknown[]; data?: { markPullRequestReadyForReview?: { pullRequest?: { isDraft?: boolean } } } };
    if (response.errors?.length || response.data?.markPullRequestReadyForReview?.pullRequest?.isDraft !== false)
      throw prError("PR_PUBLICATION_INCOMPLETE", "Could not mark the PR ready; rerun publication to reconcile.", {
        retryable: true,
      });
  }
  deps.phase?.("verify");
  const verified = await settlePublishedHead(
    parseGithub(pullSchema, await request(`${root}/pulls/${pr.number}`, "GET")),
    input,
    readRefSha,
    request,
    { phase: "verify", anchor: pr, convergence: deps.convergence },
  );
  resolvePublicationFollowContext(input.context);
  assertPublicationProducer(input.repo, follow, deps.follow?.listWatches);
  return {
    url: verified.html_url,
    number: verified.number,
    sha: input.sha,
    ready: true as const,
    reused,
    follow,
    bodyHead: publishedBodyHead(verified.body, input.sha),
  };
}

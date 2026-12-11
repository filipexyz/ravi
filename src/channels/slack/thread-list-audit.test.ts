import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { setHandoffEventPublisherForTest } from "../../handoffs/events.js";
import { declareHandoff } from "../../handoffs/service.js";
import { reviewThreadKey } from "../../handoffs/review-dispatch.js";
import { closeSessionStore, getOrCreateSession, getSession } from "../../router/sessions.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../../test/ravi-state.js";
import { HANDOFF_HEAD_MOVED_MIN_AGE_MS } from "../../handoffs/pr-lifecycle.js";
import {
  HANDOFF_PR_CHECK_MS,
  type HandoffDeliveryPorts,
  reconcileHandoffs,
  resetHandoffDeliveryPortsForTest,
} from "../../handoffs/reconcile.js";
import { listHandoffs } from "../../handoffs/store.js";
import {
  auditSlackThreadsForSession,
  closeReviewThreadsOfClosedWaits,
  listSlackThreadsForSession,
} from "./thread-lifecycle.js";
import {
  claimSlackThreadCreation,
  closeSlackThreadLifecycle,
  completeSlackThreadCreation,
  countSlackThreadLifecyclesByParent,
  createSlackThreadLifecycle,
  listAllSlackThreadLifecyclesByParent,
  markSlackThreadRootDelivered,
} from "./thread-lifecycle-store.js";
import { slackThreadRequestIdForKey } from "./thread-request-identity.js";

const PARENT = "ravi-parent";
const T0 = 1_800_000_000_000;
const MERGED = "1".repeat(40);
const OLD = "2".repeat(40);
const HEAD = "3".repeat(40);

/** A thread of the parent, opened at `createdAt`, with a child session; closed when asked. */
function seedThread(
  n: number,
  options: { closed?: boolean; prompt?: string; requestId?: string; child?: string; createdAt?: number } = {},
): { requestId: string; child: string } {
  const requestId = options.requestId ?? `slack-thread:req-${n}`;
  const child = options.child ?? `${PARENT}:thread:${n}`;
  getOrCreateSession(child, "ravi", "/tmp/ravi", { name: `${PARENT}-t-${n}` });
  createSlackThreadLifecycle({
    requestId,
    parentSessionKey: PARENT,
    parentSessionName: PARENT,
    accountId: "ravi-slack",
    instanceId: "slack-instance-1",
    platformChatId: "C123",
    initialPrompt: options.prompt ?? `Thread ${n}`,
    createdAt: options.createdAt ?? T0 + n * 1_000,
  });
  // The creation flow is not under test: the fixture takes the store's own steps to an open (or closed) row.
  markSlackThreadRootDelivered({
    requestId,
    providerThreadId: `1713000000.${String(n).padStart(6, "0")}`,
    canonicalRootMessageId: `root-${n}`,
  });
  claimSlackThreadCreation({ requestId, claimId: `claim-${n}`, leaseMs: 60_000 });
  completeSlackThreadCreation({
    requestId,
    claimId: `claim-${n}`,
    childSessionKey: child,
    childSessionName: `${PARENT}-t-${n}`,
    threadCanonicalChatId: `slack:C123:${n}`,
    promptPublishedAt: T0 + n * 1_000,
  });
  if (options.closed) closeSlackThreadLifecycle({ childSessionKey: child, requestId, closedAt: T0 + n * 1_000 + 1 });
  return { requestId, child };
}

function reviewBrief(pr: number, sha: string): string {
  return `Revisão independente: filipexyz/ravi #${pr} @ ${sha.slice(0, 7)}\nRevisor independente.\n- SHA a revisar: ${sha}\n`;
}

describe("sessions threads: pages, state and a total; the audit sweeps every open thread", () => {
  let stateDir: string | null = null;

  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-thread-list-audit-");
    getOrCreateSession(PARENT, "ravi", "/tmp/ravi", { name: PARENT });
    // No test sends events to the host's NATS.
    setHandoffEventPublisherForTest(async () => {});
  });

  afterEach(async () => {
    setHandoffEventPublisherForTest(null);
    closeSessionStore();
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  it("lists one page of the state asked, newest first, with the total of that state and of open threads", () => {
    // 60 open and 5 closed: more than the default page of 50 (11/12: 252 thread sessions hid behind it).
    for (let n = 1; n <= 65; n++) seedThread(n, { closed: n <= 5 });
    const parent = getSession(PARENT)!;

    const first = listSlackThreadsForSession(parent);
    expect(first.threads).toHaveLength(50);
    expect(first).toMatchObject({ total: 60, openTotal: 60 });
    expect(first.threads[0]?.requestId).toBe("slack-thread:req-65");

    const second = listSlackThreadsForSession(parent, { state: "open", limit: 50, offset: 50 });
    expect(second.threads.map((t) => t.requestId)).toEqual(
      Array.from({ length: 10 }, (_, i) => `slack-thread:req-${15 - i}`),
    );

    const closed = listSlackThreadsForSession(parent, { state: "closed" });
    expect(closed.threads.map((t) => t.status)).toEqual(Array(5).fill("closed"));
    expect(closed).toMatchObject({ total: 5, openTotal: 60 });

    const all = listSlackThreadsForSession(parent, { state: "all", limit: 3 });
    expect(all.threads).toHaveLength(3);
    expect(all.total).toBe(65);
    // `includeClosed` stays the older spelling of `all`.
    expect(listSlackThreadsForSession(parent, { includeClosed: true }).total).toBe(65);
    expect(countSlackThreadLifecyclesByParent(PARENT)).toBe(60);
  });

  it("the full sweep reads every page of a state, past the 500-row page", () => {
    for (let n = 1; n <= 503; n++) seedThread(n);
    expect(listAllSlackThreadLifecyclesByParent(PARENT, "open")).toHaveLength(503);
    expect(listAllSlackThreadLifecyclesByParent(PARENT, "closed")).toHaveLength(0);
  });

  it("the audit judges every open thread, older than the first page too, by its own wait or by the review it is", async () => {
    // A thread whose own wait names a merged PR, older than the newest page of 50.
    const verdictOnMerged = seedThread(2);
    await declareHandoff({
      childSessionKey: verdictOnMerged.child,
      parentSessionKey: PARENT,
      kind: "instruction",
      ref: `filipexyz/ravi#1500@${MERGED}`,
      now: T0,
    });
    // A review the runtime opened, with no wait of its own any more: tied by the record, not the title.
    const runtimeReview = seedThread(3, {
      prompt: reviewBrief(1501, OLD),
      requestId: slackThreadRequestIdForKey(PARENT, reviewThreadKey({ repo: "filipexyz/ravi", pr: 1501, sha: OLD })),
    });
    // The same title typed by a person proves nothing.
    const lookalike = seedThread(4, { prompt: reviewBrief(1502, MERGED) });
    const closedThread = seedThread(5, { closed: true });
    for (let n = 10; n < 65; n++) seedThread(n);

    const reads: number[] = [];
    const audit = await auditSlackThreadsForSession(
      getSession(PARENT)!,
      async ({ pr }) => {
        reads.push(pr);
        if (pr === 1500) return { state: "merged" };
        return { state: "open", headSha: HEAD };
      },
      { followedRepositories: () => new Set(["filipexyz/ravi"]) },
    );
    expect(audit.openTotal).toBe(58);
    const byId = new Map(audit.findings.map((f) => [f.requestId, f]));
    expect(byId.get(verdictOnMerged.requestId)).toMatchObject({
      via: "wait",
      verdict: "pr-ended",
      pr: "filipexyz/ravi#1500",
      reason: "PR merged",
    });
    expect(byId.get(runtimeReview.requestId)).toMatchObject({
      via: "review",
      verdict: "head-moved",
      pr: "filipexyz/ravi#1501",
      reason: "PR head moved: 3333333",
    });
    expect(byId.get(lookalike.requestId)).toMatchObject({ via: null, verdict: "untied" });
    expect(byId.has(closedThread.requestId)).toBe(false);
    expect(reads.sort()).toEqual([1500, 1501]);
  });

  it("a review of PR 2 is judged as PR 2 even when another wait paired its SHA with PR 1 (B1 of the Codex review)", async () => {
    const author = seedThread(1);
    await declareHandoff({
      childSessionKey: author.child,
      parentSessionKey: PARENT,
      kind: "review",
      ref: `filipexyz/ravi#1@${HEAD}`,
      closedReason: "review dispatched",
      now: T0,
    });
    const review = seedThread(2, {
      prompt: reviewBrief(2, HEAD),
      requestId: slackThreadRequestIdForKey(PARENT, reviewThreadKey({ repo: "filipexyz/ravi", pr: 2, sha: HEAD })),
    });
    // The reviewer's verdict names only its SHA: it is never tied to PR 1 through the author's record.
    await declareHandoff({
      childSessionKey: review.child,
      parentSessionKey: PARENT,
      kind: "instruction",
      ref: HEAD,
      now: T0,
    });
    const audit = await auditSlackThreadsForSession(
      getSession(PARENT)!,
      async ({ pr }) => (pr === 1 ? { state: "merged" } : { state: "open", headSha: HEAD }),
      { followedRepositories: () => new Set(["filipexyz/ravi"]) },
    );
    expect(audit.findings.find((f) => f.requestId === review.requestId)).toMatchObject({
      via: "review",
      verdict: "live",
      pr: "filipexyz/ravi#2",
    });
  });

  it("threads opened at the same instant keep one order: the request id breaks the tie", () => {
    for (const n of [8, 7, 9]) seedThread(n, { createdAt: T0 });
    const parent = getSession(PARENT)!;
    expect(listSlackThreadsForSession(parent).threads.map((t) => t.requestId)).toEqual([
      "slack-thread:req-9",
      "slack-thread:req-8",
      "slack-thread:req-7",
    ]);
    expect(listAllSlackThreadLifecyclesByParent(PARENT, "open").map((t) => t.requestId)).toEqual([
      "slack-thread:req-9",
      "slack-thread:req-8",
      "slack-thread:req-7",
    ]);
  });

  it("a PR whose head moves twice and then merges ends with no review thread open and no wait pending", async () => {
    const SHAS = ["a".repeat(40), "b".repeat(40), "c".repeat(40)];
    const prompts: unknown[] = [];
    const dependencies = {
      publishPrompt: async (prompt: unknown) => {
        prompts.push(prompt);
      },
      publishEvent: async () => {},
      publishOutbound: async () => {},
    };
    // One review the runtime opens per head, as the head becomes current, each with its verdict wait tied to it.
    const MIN = 60_000;
    const reviews: Array<{ requestId: string; child: string }> = [];
    const openReview = async (i: number, at: number) => {
      const sha = SHAS[i]!;
      const review = seedThread(20 + i, {
        prompt: reviewBrief(1600, sha),
        requestId: slackThreadRequestIdForKey(PARENT, reviewThreadKey({ repo: "filipexyz/ravi", pr: 1600, sha })),
      });
      await declareHandoff({
        childSessionKey: review.child,
        parentSessionKey: PARENT,
        kind: i === 2 ? "merge" : "instruction",
        ref: `filipexyz/ravi#1600@${sha}`,
        now: at,
      });
      reviews.push(review);
    };
    // Neither a study thread nor a review a person titled by hand is ever closed here.
    const study = seedThread(30, { prompt: "ESTUDO: quem responde as threads" });
    const byHand = seedThread(31, { prompt: reviewBrief(1600, SHAS[0]!) });
    await declareHandoff({
      childSessionKey: byHand.child,
      parentSessionKey: PARENT,
      kind: "instruction",
      ref: `filipexyz/ravi#1600@${SHAS[0]}`,
      now: T0,
    });

    // A review the runtime opened for ANOTHER PR whose wait names this one: its wait closes with this PR, but the
    // thread is retired only for the PR and SHA its own brief pins.
    const otherReview = seedThread(32, {
      prompt: reviewBrief(1700, SHAS[2]!),
      requestId: slackThreadRequestIdForKey(
        PARENT,
        reviewThreadKey({ repo: "filipexyz/ravi", pr: 1700, sha: SHAS[2]! }),
      ),
    });
    await declareHandoff({
      childSessionKey: otherReview.child,
      parentSessionKey: PARENT,
      kind: "instruction",
      ref: `filipexyz/ravi#1600@${SHAS[2]}`,
      now: T0 + 6 * 60_000,
    });

    let state: { state: "open"; headSha: string } | { state: "merged" } = { state: "open", headSha: SHAS[1]! };
    const ports: HandoffDeliveryPorts = {
      followedRepositories: () => new Set(["filipexyz/ravi"]),
      readPullRequestState: async () => state,
      waitsClosedByPullRequest: async (closed) => {
        await closeReviewThreadsOfClosedWaits(closed, dependencies);
      },
    };
    resetHandoffDeliveryPortsForTest();
    await openReview(0, T0);
    // The head moves to B and its review reports; the read finds the PR on B.
    await openReview(1, T0 + 4 * MIN);
    await reconcileHandoffs({ now: T0 + HANDOFF_HEAD_MOVED_MIN_AGE_MS, ports });
    // The head moves to C and its review reports.
    await openReview(2, T0 + 6 * MIN);
    state = { state: "open", headSha: SHAS[2]! };
    await reconcileHandoffs({ now: T0 + 11 * MIN, ports });
    // The PR merges.
    state = { state: "merged" };
    await reconcileHandoffs({ now: T0 + 11 * MIN + HANDOFF_PR_CHECK_MS, ports });

    const openReviews = listAllSlackThreadLifecyclesByParent(PARENT, "open").filter((t) =>
      reviews.some((r) => r.requestId === t.requestId),
    );
    expect(openReviews).toEqual([]);
    expect(
      listHandoffs({ parentSessionKey: PARENT }).filter((h) => reviews.some((r) => r.child === h.childSessionKey)),
    ).toEqual([]);
    // The old head's waits were superseded with no acknowledgement by anyone, the last one closed by the merge.
    const history = listHandoffs({ parentSessionKey: PARENT, includeClosed: true });
    expect(history.find((h) => h.childSessionKey === reviews[0]!.child)).toMatchObject({
      status: "superseded",
      ackReason: `PR head moved: ${SHAS[1]!.slice(0, 7)}`,
    });
    expect(history.find((h) => h.childSessionKey === reviews[2]!.child)).toMatchObject({ ackReason: "PR merged" });
    // The study thread and the hand-titled review stay open (its wait closed by the merge, the thread kept).
    const stillOpen = listAllSlackThreadLifecyclesByParent(PARENT, "open").map((t) => t.requestId);
    expect(stillOpen).toEqual(expect.arrayContaining([study.requestId, byHand.requestId, otherReview.requestId]));
    // Retiring a review thread sends no return and no notice to the parent.
    expect(prompts).toEqual([]);
  });
});

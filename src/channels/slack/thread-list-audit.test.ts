import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { declareHandoff } from "../../handoffs/service.js";
import { reviewThreadKey } from "../../handoffs/review-dispatch.js";
import { closeSessionStore, getOrCreateSession, getSession } from "../../router/sessions.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../../test/ravi-state.js";
import { auditSlackThreadsForSession, listSlackThreadsForSession } from "./thread-lifecycle.js";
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
  options: { closed?: boolean; prompt?: string; requestId?: string; child?: string } = {},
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
    createdAt: T0 + n * 1_000,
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
  });

  afterEach(async () => {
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

  it("the audit judges every open thread, older than the first page too, by its wait or by the review it is", async () => {
    // 55 plain open threads, then the ones that matter, all older than the newest page of 50.
    const author = seedThread(1);
    await declareHandoff({
      childSessionKey: author.child,
      parentSessionKey: PARENT,
      kind: "review",
      ref: `filipexyz/ravi#1500@${MERGED}`,
      closedReason: "review dispatched",
      now: T0,
    });
    const verdictOnMerged = seedThread(2);
    await declareHandoff({
      childSessionKey: verdictOnMerged.child,
      parentSessionKey: PARENT,
      kind: "instruction",
      ref: MERGED,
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
    expect(audit.openTotal).toBe(59);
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
    expect(byId.get(author.requestId)).toMatchObject({ verdict: "untied" });
    expect(byId.has(closedThread.requestId)).toBe(false);
    expect(reads.sort()).toEqual([1500, 1501]);
  });
});

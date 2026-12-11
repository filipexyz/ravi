import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { Database } from "bun:sqlite";
import { setHandoffEventPublisherForTest } from "../../handoffs/events.js";
import { declareHandoff } from "../../handoffs/service.js";
import { listHandoffs } from "../../handoffs/store.js";
import { reviewThreadKey } from "../../handoffs/review-dispatch.js";
import { getDb } from "../../router/router-db.js";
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
  failSlackThreadLifecycle,
  getSlackThreadLifecycle,
  markSlackThreadRootDelivered,
  SLACK_THREAD_STATUS_IS_LIVE,
  type SlackThreadLifecycleStatus,
} from "./thread-lifecycle-store.js";
import * as lifecycleStore from "./thread-lifecycle-store.js";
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

function reviewBrief(pr: number, sha: string, repo = "filipexyz/ravi"): string {
  return `Revisão independente: ${repo} #${pr} @ ${sha.slice(0, 7)}\nRevisor independente.\n- SHA a revisar: ${sha}\n`;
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
    // Reads only: the thread whose PR merged and its wait stay open (closing them is not part of this contract).
    expect(getSlackThreadLifecycle(verdictOnMerged.requestId)?.status).toBe("open");
    expect(listHandoffs({ childSessionKey: verdictOnMerged.child })).toHaveLength(1);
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

  it("the thread audit prints, for a thread whose wait names only a SHA, the command that ties it, in lower case (B9)", async () => {
    const thread = seedThread(48);
    await declareHandoff({
      childSessionKey: thread.child,
      parentSessionKey: PARENT,
      kind: "instruction",
      ref: "ABCDEF0123456789ABCDEF0123456789ABCDEF01",
      now: T0,
    });
    const audit = await auditSlackThreadsForSession(getSession(PARENT)!, async () => ({ state: "merged" }), {
      followedRepositories: () => new Set(["filipexyz/ravi"]),
    });
    const finding = audit.findings.find((f) => f.requestId === thread.requestId);
    expect(finding).toMatchObject({ verdict: "untied" });
    expect(finding?.reason).toContain(
      'ravi sessions report "<one line for the parent>" --awaiting instruction --ref <owner/repo#n>@abcdef0123456789abcdef0123456789abcdef01',
    );
  });

  it("a runtime review is judged by the PR its brief pins; a wait naming another PR is a target conflict (B13)", async () => {
    // A review of #938 whose wait names #937 (a row written before any check existed).
    const review = seedThread(50, {
      prompt: reviewBrief(938, HEAD),
      requestId: slackThreadRequestIdForKey(PARENT, reviewThreadKey({ repo: "filipexyz/ravi", pr: 938, sha: HEAD })),
    });
    await declareHandoff({
      childSessionKey: review.child,
      parentSessionKey: PARENT,
      kind: "merge",
      ref: `filipexyz/ravi#937@${HEAD}`,
      now: T0,
    });
    // A runtime review whose wait names its own PR, on another head: judged by the brief, not the wait.
    const sameReview = seedThread(51, {
      prompt: reviewBrief(939, HEAD),
      requestId: slackThreadRequestIdForKey(PARENT, reviewThreadKey({ repo: "filipexyz/ravi", pr: 939, sha: HEAD })),
    });
    await declareHandoff({
      childSessionKey: sameReview.child,
      parentSessionKey: PARENT,
      kind: "instruction",
      ref: `filipexyz/ravi#939@${OLD}`,
      now: T0,
    });
    const reads: number[] = [];
    const audit = await auditSlackThreadsForSession(
      getSession(PARENT)!,
      async ({ pr }) => {
        reads.push(pr);
        return pr === 937 ? { state: "merged" } : { state: "open", headSha: HEAD };
      },
      { followedRepositories: () => new Set(["filipexyz/ravi"]) },
    );
    const byId = new Map(audit.findings.map((f) => [f.requestId, f]));
    expect(byId.get(review.requestId)).toMatchObject({
      via: "review",
      verdict: "target-conflict",
      pr: "filipexyz/ravi#938",
      reason: "the review is of filipexyz/ravi#938 but its wait names filipexyz/ravi#937",
    });
    expect(byId.get(sameReview.requestId)).toMatchObject({ via: "review", verdict: "live", pr: "filipexyz/ravi#939" });
    // The PR of the conflicting wait is never read, so no "PR merged" can be attributed to the review.
    expect(reads).toEqual([939]);
  });

  it("the page, both totals and the audit entries come from one read: a close after it changes none of them (B6)", async () => {
    const first = seedThread(60);
    seedThread(61);
    const listed = listSlackThreadsForSession(getSession(PARENT)!, { withAudit: true });
    expect(listed.auditSnapshot).toHaveLength(2);
    // A thread closes between the listing and the audit's GitHub reads.
    closeSlackThreadLifecycle({ childSessionKey: first.child, requestId: first.requestId, closedAt: T0 + 99_000 });
    const audit = await auditSlackThreadsForSession(getSession(PARENT)!, async () => ({ state: "merged" }), {
      followedRepositories: () => new Set(["filipexyz/ravi"]),
      snapshot: listed.auditSnapshot!,
    });
    expect([listed.total, listed.openTotal, audit.openTotal, audit.findings.length]).toEqual([2, 2, 2, 2]);
    // Without the listing's snapshot the audit reads the threads now.
    expect(listSlackThreadsForSession(getSession(PARENT)!).auditSnapshot).toBeUndefined();
  });

  it("a wait closed by another connection mid-listing never shows as gone beside an audit finding by it (round 9, B6)", async () => {
    const thread = seedThread(70);
    const wait = await declareHandoff({
      childSessionKey: thread.child,
      parentSessionKey: PARENT,
      kind: "instruction",
      ref: `filipexyz/ravi#77@${HEAD}`,
      now: T0,
    });
    // Right after the audit's entries are read, another connection closes the wait.
    const original = lifecycleStore.listAllSlackThreadLifecyclesByParent;
    const spy = spyOn(lifecycleStore, "listAllSlackThreadLifecyclesByParent").mockImplementation((...args) => {
      const records = original(...args);
      const other = new Database(getDb().filename);
      other.exec("PRAGMA busy_timeout = 2000");
      other.prepare("UPDATE session_handoffs SET status = 'acknowledged', ack_reason = 'x' WHERE id = ?").run(wait.id);
      other.close();
      return records;
    });
    try {
      const listed = listSlackThreadsForSession(getSession(PARENT)!, { withAudit: true });
      const shown = listed.threads.find((t) => t.requestId === thread.requestId)!;
      const audited = listed.auditSnapshot!.find((entry) => entry.record.requestId === thread.requestId)!;
      // Both describe the same moment: the wait the audit ties the thread by is the wait the page shows.
      expect(audited.via).toBe("wait");
      expect(shown.wait).not.toBeNull();
    } finally {
      spy.mockRestore();
    }
    // The other connection's close did land.
    expect(listHandoffs({ childSessionKey: thread.child })).toHaveLength(0);
  });

  it("open means the live lifecycle states only: a failed creation is never counted, listed nor audited (B18)", async () => {
    // One thread in each status, reached by the store's own steps.
    const at = (n: number) => ({
      requestId: `slack-thread:req-${n}`,
      parentSessionKey: PARENT,
      parentSessionName: PARENT,
      accountId: "ravi-slack",
      instanceId: "slack-instance-1",
      platformChatId: "C123",
      initialPrompt: `Thread ${n}`,
      createdAt: T0 + n * 1_000,
    });
    const byStatus: Record<SlackThreadLifecycleStatus, string> = {
      queued: "",
      root_delivered: "",
      starting: "",
      open: seedThread(84).requestId,
      closed: seedThread(85, { closed: true }).requestId,
      failed: "",
    };
    createSlackThreadLifecycle(at(80));
    byStatus.queued = at(80).requestId;
    createSlackThreadLifecycle(at(81));
    markSlackThreadRootDelivered({
      requestId: at(81).requestId,
      providerThreadId: "1713000000.000081",
      canonicalRootMessageId: "root-81",
    });
    byStatus.root_delivered = at(81).requestId;
    createSlackThreadLifecycle(at(82));
    markSlackThreadRootDelivered({
      requestId: at(82).requestId,
      providerThreadId: "1713000000.000082",
      canonicalRootMessageId: "root-82",
    });
    claimSlackThreadCreation({ requestId: at(82).requestId, claimId: "claim-82", leaseMs: 60_000 });
    byStatus.starting = at(82).requestId;
    createSlackThreadLifecycle(at(83));
    failSlackThreadLifecycle({ requestId: at(83).requestId, reason: "provider never started" });
    byStatus.failed = at(83).requestId;
    for (const [status, requestId] of Object.entries(byStatus))
      expect(getSlackThreadLifecycle(requestId)?.status).toBe(status as SlackThreadLifecycleStatus);
    const live = Object.entries(byStatus)
      .filter(([status]) => SLACK_THREAD_STATUS_IS_LIVE[status as SlackThreadLifecycleStatus])
      .map(([, requestId]) => requestId)
      .sort();
    expect(live).toHaveLength(4);
    const listed = listSlackThreadsForSession(getSession(PARENT)!, { withAudit: true });
    expect(listed.threads.map((t) => t.requestId).sort()).toEqual(live);
    expect([listed.total, listed.openTotal, listed.auditSnapshot!.length]).toEqual([4, 4, 4]);
    expect(
      listAllSlackThreadLifecyclesByParent(PARENT, "open")
        .map((t) => t.requestId)
        .sort(),
    ).toEqual(live);
    expect(countSlackThreadLifecyclesByParent(PARENT)).toBe(4);
    // `all` still lists the failed and the closed ones.
    expect(listSlackThreadsForSession(getSession(PARENT)!, { state: "all" }).total).toBe(6);
  });

  it("thirty failed review creations take none of the audit's PR reads from the one thread still open (B18)", async () => {
    const open = seedThread(90);
    await declareHandoff({
      childSessionKey: open.child,
      parentSessionKey: PARENT,
      kind: "instruction",
      ref: `filipexyz/ravi#1900@${HEAD}`,
      now: T0,
    });
    for (let pr = 1; pr <= 30; pr++) {
      const requestId = slackThreadRequestIdForKey(PARENT, reviewThreadKey({ repo: "filipexyz/ravi", pr, sha: HEAD }));
      createSlackThreadLifecycle({
        requestId,
        parentSessionKey: PARENT,
        parentSessionName: PARENT,
        accountId: "ravi-slack",
        instanceId: "slack-instance-1",
        platformChatId: "C123",
        initialPrompt: reviewBrief(pr, HEAD),
        createdAt: T0 + 100_000 + pr,
      });
      failSlackThreadLifecycle({ requestId, reason: "review provider never started" });
    }
    const reads: number[] = [];
    const listed = listSlackThreadsForSession(getSession(PARENT)!, { withAudit: true });
    const audit = await auditSlackThreadsForSession(
      getSession(PARENT)!,
      async ({ pr }) => {
        reads.push(pr);
        return { state: "merged" };
      },
      { followedRepositories: () => new Set(["filipexyz/ravi"]), snapshot: listed.auditSnapshot! },
    );
    expect([listed.total, listed.openTotal, audit.openTotal]).toEqual([1, 1, 1]);
    expect(reads).toEqual([1900]);
    expect(audit.findings).toEqual([expect.objectContaining({ requestId: open.requestId, verdict: "pr-ended" })]);
  });
});

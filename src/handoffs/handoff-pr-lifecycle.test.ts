import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { closeSessionStore, getOrCreateSession } from "../router/sessions.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import { HANDOFF_HEAD_MOVED_MIN_AGE_MS, handoffPullTarget, pullRequestWaitVerdict } from "./pr-lifecycle.js";
import {
  auditHandoffPullRequests,
  HANDOFF_PARENT_NUDGE_MS,
  HANDOFF_PR_CHECK_MS,
  type HandoffDeliveryPorts,
  reconcileHandoffs,
  resetHandoffDeliveryPortsForTest,
  resetUncertainParentRemindersForTest,
} from "./reconcile.js";
import { readPullLifecycle } from "./review-dispatch.js";
import { declareHandoff } from "./service.js";
import { closeOpenHandoffs, getHandoff, listHandoffs, pullRequestsNamingShas } from "./store.js";

const T0 = 1_800_000_000_000;
const PARENT = "agent:main:main";
const AUTHOR = "agent:main:author";
const REVIEWER = "agent:main:reviewer";
const CODEX = "agent:main:codex";
const OLD = "a".repeat(40);
const HEAD = "b".repeat(40);
const OTHER = "c".repeat(40);
const FOURTH = "d".repeat(40);
const FIFTH = "e".repeat(40);
/** The repositories the install follows in these tests (a plain SHA ties only to one of them). */
const FOLLOWED = () => new Set(["filipexyz/ravi"]);

function session(key: string) {
  getOrCreateSession(key, "main", "/tmp/ravi", { name: key.split(":").pop()! });
}

/** The author asked for the review of a PR head: the pair `repo#n@sha` is now in the history. */
async function authorAskedReview(pr: number, sha: string, child = AUTHOR, now = T0) {
  return declareHandoff({
    childSessionKey: child,
    parentSessionKey: PARENT,
    kind: "review",
    ref: `filipexyz/ravi#${pr}@${sha}`,
    closedReason: "review dispatched",
    now,
  });
}

describe("a wait follows the life of its PR", () => {
  let stateDir: string | null = null;

  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-handoffs-pr-lifecycle-");
    for (const key of [PARENT, AUTHOR, REVIEWER, CODEX, "agent:main:t4", "agent:main:t5", "agent:main:t6"])
      session(key);
    resetHandoffDeliveryPortsForTest();
    resetUncertainParentRemindersForTest();
  });

  afterEach(async () => {
    resetHandoffDeliveryPortsForTest();
    closeSessionStore();
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  it("closes a reviewer's verdict reported with a plain SHA when its PR merges (11/12: 64 such waits on main)", async () => {
    await authorAskedReview(1418, HEAD);
    // The reviewer's "NÃO MERGEÁVEL" and the manually dispatched Codex verdict name only the SHA.
    const instruction = await declareHandoff({
      childSessionKey: REVIEWER,
      parentSessionKey: PARENT,
      kind: "instruction",
      ref: HEAD,
      now: T0,
    });
    const merge = await declareHandoff({
      childSessionKey: CODEX,
      parentSessionKey: PARENT,
      kind: "merge",
      ref: HEAD,
      now: T0,
    });
    const reads: string[] = [];
    const ports: HandoffDeliveryPorts = {
      followedRepositories: FOLLOWED,
      readPullRequestState: async ({ repo, pr }) => {
        reads.push(`${repo}#${pr}`);
        return { state: "merged" };
      },
    };
    expect(await reconcileHandoffs({ now: T0 + 1, ports })).toMatchObject({ prClosed: 2 });
    expect(reads).toEqual(["filipexyz/ravi#1418"]);
    expect(getHandoff(instruction.id)).toMatchObject({ status: "acknowledged", ackReason: "PR merged" });
    expect(getHandoff(merge.id)).toMatchObject({ status: "acknowledged", ackReason: "PR merged" });
  });

  it("an instruction or dispatch wait that names its PR closes when the PR is closed, not only review and merge", async () => {
    const instruction = await declareHandoff({
      childSessionKey: REVIEWER,
      parentSessionKey: PARENT,
      kind: "instruction",
      ref: `filipexyz/ravi#1431@${HEAD}`,
      now: T0,
    });
    const dispatch = await declareHandoff({
      childSessionKey: CODEX,
      parentSessionKey: PARENT,
      kind: "dispatch",
      ref: `filipexyz/ravi#1431@${HEAD}`,
      now: T0,
    });
    const ports: HandoffDeliveryPorts = {
      followedRepositories: FOLLOWED,
      readPullRequestState: async () => ({ state: "closed" }),
    };
    await reconcileHandoffs({ now: T0 + 1, ports });
    expect(getHandoff(instruction.id)).toMatchObject({ status: "acknowledged", ackReason: "PR closed" });
    expect(getHandoff(dispatch.id)).toMatchObject({ status: "acknowledged", ackReason: "PR closed" });
  });

  it("supersedes the waits about an old head of a PR still open, and keeps the ones about the head", async () => {
    await authorAskedReview(1434, OLD, "agent:main:t4");
    await authorAskedReview(1434, HEAD, "agent:main:t5");
    const stale = await declareHandoff({
      childSessionKey: REVIEWER,
      parentSessionKey: PARENT,
      kind: "instruction",
      ref: OLD,
      now: T0,
    });
    const staleByRef = await declareHandoff({
      childSessionKey: CODEX,
      parentSessionKey: PARENT,
      kind: "merge",
      ref: `filipexyz/ravi#1434@${OLD}`,
      now: T0,
    });
    const current = await declareHandoff({
      childSessionKey: "agent:main:t6",
      parentSessionKey: PARENT,
      kind: "merge",
      ref: `filipexyz/ravi#1434@${HEAD}`,
      now: T0,
    });
    const decision = await declareHandoff({
      childSessionKey: AUTHOR,
      parentSessionKey: PARENT,
      kind: "decision",
      ref: `filipexyz/ravi#1434@${OLD}`,
      now: T0,
    });
    const ports: HandoffDeliveryPorts = {
      followedRepositories: FOLLOWED,
      readPullRequestState: async () => ({ state: "open", headSha: HEAD }),
    };
    const result = await reconcileHandoffs({ now: T0 + HANDOFF_HEAD_MOVED_MIN_AGE_MS, ports });
    expect(result).toMatchObject({ prSuperseded: 2 });
    expect(result).not.toHaveProperty("prClosed");
    expect(getHandoff(stale.id)).toMatchObject({ status: "superseded", ackReason: "PR head moved: bbbbbbb" });
    expect(getHandoff(staleByRef.id)).toMatchObject({ status: "superseded", ackReason: "PR head moved: bbbbbbb" });
    expect(getHandoff(current.id)?.status).toBe("open");
    // A decision is the owner's question: a new head does not answer it.
    expect(getHandoff(decision.id)?.status).toBe("open");
  });

  it("a SHA two PRs share, or no PR named, is never tied: nothing closes on a guess", async () => {
    // Stacked PRs: the same commit was reviewed as the head of two PRs.
    await authorAskedReview(10, OLD, "agent:main:t4");
    await authorAskedReview(11, OLD, "agent:main:t5");
    const shared = await declareHandoff({
      childSessionKey: REVIEWER,
      parentSessionKey: PARENT,
      kind: "instruction",
      ref: OLD,
      now: T0,
    });
    const unknown = await declareHandoff({
      childSessionKey: CODEX,
      parentSessionKey: PARENT,
      kind: "merge",
      ref: OTHER,
      now: T0,
    });
    const reads: number[] = [];
    const ports: HandoffDeliveryPorts = {
      followedRepositories: FOLLOWED,
      readPullRequestState: async ({ pr }) => {
        reads.push(pr);
        return { state: "merged" };
      },
    };
    await reconcileHandoffs({ now: T0 + 1, ports });
    expect(getHandoff(shared.id)?.status).toBe("open");
    expect(getHandoff(unknown.id)?.status).toBe("open");
    expect(reads).toEqual([]);
  });

  it("a failed read and an open PR whose head was not read close nothing; the next read is a minute later", async () => {
    await authorAskedReview(20, OLD);
    const wait = await declareHandoff({
      childSessionKey: REVIEWER,
      parentSessionKey: PARENT,
      kind: "instruction",
      ref: OLD,
      now: T0,
    });
    let answer: "fail" | "legacy-open" | "merged" = "fail";
    const ports: HandoffDeliveryPorts = {
      followedRepositories: FOLLOWED,
      readPullRequestState: async () => {
        if (answer === "fail") throw new Error("GitHub returned no usable response");
        if (answer === "legacy-open") return null;
        return { state: "merged" };
      },
    };
    expect(await reconcileHandoffs({ now: T0 + 1, ports })).toMatchObject({ failures: 0 });
    expect(getHandoff(wait.id)?.status).toBe("open");
    answer = "legacy-open";
    await reconcileHandoffs({ now: T0 + 1 + HANDOFF_PR_CHECK_MS, ports });
    expect(getHandoff(wait.id)?.status).toBe("open");
    answer = "merged";
    await reconcileHandoffs({ now: T0 + 2, ports });
    // Not read again before a minute.
    expect(getHandoff(wait.id)?.status).toBe("open");
    await reconcileHandoffs({ now: T0 + 1 + 2 * HANDOFF_PR_CHECK_MS, ports });
    expect(getHandoff(wait.id)).toMatchObject({ status: "acknowledged", ackReason: "PR merged" });
  });

  it("is idempotent and stays on its PR: a repeated read closes nothing twice and touches no other PR", async () => {
    await authorAskedReview(30, HEAD, "agent:main:t4");
    await authorAskedReview(31, OTHER, "agent:main:t5");
    const mine = await declareHandoff({
      childSessionKey: REVIEWER,
      parentSessionKey: PARENT,
      kind: "instruction",
      ref: HEAD,
      now: T0,
    });
    const theirs = await declareHandoff({
      childSessionKey: CODEX,
      parentSessionKey: PARENT,
      kind: "instruction",
      ref: OTHER,
      now: T0,
    });
    const ports: HandoffDeliveryPorts = {
      followedRepositories: FOLLOWED,
      readPullRequestState: async ({ pr }) => (pr === 30 ? { state: "merged" } : { state: "open", headSha: OTHER }),
    };
    expect(await reconcileHandoffs({ now: T0 + 1, ports })).toMatchObject({ prClosed: 1 });
    const closedAt = getHandoff(mine.id)?.acknowledgedAt;
    expect(getHandoff(theirs.id)?.status).toBe("open");
    // The same answer again: nothing left to close, the first close is kept as it was.
    expect(await reconcileHandoffs({ now: T0 + 1 + HANDOFF_PR_CHECK_MS, ports })).not.toHaveProperty("prClosed");
    expect(getHandoff(mine.id)?.acknowledgedAt).toBe(closedAt);
    // A wait closed by another path first is not reclosed or returned.
    expect(closeOpenHandoffs([mine.id], "superseded", "PR head moved: x", T0 + 5)).toEqual([]);
    expect(getHandoff(mine.id)).toMatchObject({ status: "acknowledged", ackReason: "PR merged" });
  });

  it("the parent reminder lists only waits still alive: a superseded or ended one is neither due nor listed", async () => {
    await authorAskedReview(40, OLD, "agent:main:t4");
    await authorAskedReview(41, HEAD, "agent:main:t5");
    const stale = await declareHandoff({
      childSessionKey: REVIEWER,
      parentSessionKey: PARENT,
      kind: "instruction",
      ref: OLD,
      now: T0,
    });
    const alive = await declareHandoff({
      childSessionKey: CODEX,
      parentSessionKey: PARENT,
      kind: "merge",
      ref: HEAD,
      now: T0,
    });
    const reminders: Array<{ due: string[]; open: string[] }> = [];
    const ports: HandoffDeliveryPorts = {
      notifyParent: async ({ due, open }) => {
        reminders.push({ due: due.map((h) => h.id), open: open.map((h) => h.id) });
        return true;
      },
      followedRepositories: FOLLOWED,
      readPullRequestState: async () => ({ state: "open", headSha: HEAD }),
    };
    await reconcileHandoffs({ now: T0 + HANDOFF_PARENT_NUDGE_MS, ports });
    expect(reminders).toEqual([{ due: [alive.id], open: [alive.id] }]);
    expect(getHandoff(stale.id)?.status).toBe("superseded");
  });

  it("the history pairs a SHA with its PRs whatever the case or the status of the wait that named it", async () => {
    await authorAskedReview(50, HEAD);
    await declareHandoff({
      childSessionKey: CODEX,
      parentSessionKey: PARENT,
      kind: "merge",
      ref: `FilipeXYZ/Ravi#51@${OTHER}`,
      now: T0,
    });
    const index = pullRequestsNamingShas(PARENT, [HEAD, OTHER.toUpperCase(), "not-a-sha"]);
    expect([...(index.get(HEAD) ?? [])]).toEqual(["filipexyz/ravi#50"]);
    expect([...(index.get(OTHER) ?? [])]).toEqual(["filipexyz/ravi#51"]);
    expect(index.size).toBe(2);
  });
});

describe("sessions handoffs --audit: the same verdict, reported instead of applied", () => {
  let stateDir: string | null = null;

  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-handoffs-pr-audit-");
    for (const key of [PARENT, AUTHOR, REVIEWER, CODEX, "agent:main:t4", "agent:main:t5"]) session(key);
  });

  afterEach(async () => {
    closeSessionStore();
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  it("reports each open wait as live, pr-ended, head-moved, untied or unread, and closes nothing", async () => {
    await authorAskedReview(60, HEAD, "agent:main:t4");
    await authorAskedReview(61, OLD, "agent:main:t5");
    const ended = await declareHandoff({
      childSessionKey: REVIEWER,
      parentSessionKey: PARENT,
      kind: "instruction",
      ref: HEAD,
      now: T0,
    });
    const moved = await declareHandoff({
      childSessionKey: CODEX,
      parentSessionKey: PARENT,
      kind: "merge",
      ref: OLD,
      now: T0,
    });
    const live = await declareHandoff({
      childSessionKey: AUTHOR,
      parentSessionKey: PARENT,
      kind: "merge",
      ref: `filipexyz/ravi#62@${FOURTH}`,
      now: T0,
    });
    const untied = await declareHandoff({
      childSessionKey: "agent:main:t4",
      parentSessionKey: PARENT,
      kind: "decision",
      ref: null,
      now: T0,
    });
    const unread = await declareHandoff({
      childSessionKey: "agent:main:t5",
      parentSessionKey: PARENT,
      kind: "review",
      ref: `filipexyz/ravi#63@${FIFTH}`,
      now: T0,
    });
    const open = listHandoffs();
    const result = await auditHandoffPullRequests(
      open,
      async ({ pr }) => {
        if (pr === 60) return { state: "merged" };
        if (pr === 61) return { state: "open", headSha: HEAD };
        if (pr === 62) return { state: "open", headSha: FOURTH };
        throw new Error("GitHub returned no usable response");
      },
      { now: T0 + HANDOFF_HEAD_MOVED_MIN_AGE_MS, followedRepositories: FOLLOWED },
    );
    const byId = new Map(result.findings.map((f) => [f.handoffId, f]));
    expect(byId.get(ended.id)).toMatchObject({ verdict: "pr-ended", pr: "filipexyz/ravi#60", reason: "PR merged" });
    expect(byId.get(moved.id)).toMatchObject({
      verdict: "head-moved",
      pr: "filipexyz/ravi#61",
      reason: "PR head moved: bbbbbbb",
    });
    expect(byId.get(live.id)).toMatchObject({ verdict: "live", pr: "filipexyz/ravi#62" });
    expect(byId.get(untied.id)).toMatchObject({ verdict: "untied", pr: null });
    // A failed read is never taken for an ended PR.
    expect(byId.get(unread.id)).toMatchObject({ verdict: "unread", reason: "GitHub returned no usable response" });
    expect(result).toMatchObject({ prsRead: 3, readFailures: 1 });
    for (const id of [ended.id, moved.id, live.id, unread.id]) expect(getHandoff(id)?.status).toBe("open");
  });

  it("stops reading at the cap and says so", async () => {
    await authorAskedReview(70, HEAD, "agent:main:t4");
    const first = await declareHandoff({
      childSessionKey: REVIEWER,
      parentSessionKey: PARENT,
      kind: "merge",
      ref: `filipexyz/ravi#71@${HEAD}`,
      now: T0,
    });
    const second = await declareHandoff({
      childSessionKey: CODEX,
      parentSessionKey: PARENT,
      kind: "merge",
      ref: `filipexyz/ravi#72@${HEAD}`,
      now: T0,
    });
    const reads: number[] = [];
    const result = await auditHandoffPullRequests(
      listHandoffs(),
      async ({ pr }) => {
        reads.push(pr);
        return { state: "open", headSha: HEAD };
      },
      { maxPrs: 1, now: T0 + HANDOFF_HEAD_MOVED_MIN_AGE_MS, followedRepositories: FOLLOWED },
    );
    expect(reads).toHaveLength(1);
    const verdicts = result.findings
      .filter((f) => f.handoffId === first.id || f.handoffId === second.id)
      .map((f) => f.verdict)
      .sort();
    expect(verdicts).toEqual(["live", "unread"]);
    expect(result.findings.find((f) => f.verdict === "unread")?.reason).toBe("audit read cap reached");
  });
});

describe("pullRequestWaitVerdict and handoffPullTarget", () => {
  const target = { repo: "filipexyz/ravi", pr: 1, sha: OLD, via: "ref" as const };

  it("an ended PR closes, an old head supersedes, the head or an unread head stays live", () => {
    expect(pullRequestWaitVerdict(target, { state: "merged" })).toMatchObject({
      verdict: "pr-ended",
      reason: "PR merged",
    });
    expect(pullRequestWaitVerdict(target, { state: "closed" })).toMatchObject({
      verdict: "pr-ended",
      reason: "PR closed",
    });
    expect(pullRequestWaitVerdict(target, { state: "open", headSha: HEAD })).toMatchObject({
      verdict: "head-moved",
      status: "superseded",
      reason: "PR head moved: bbbbbbb",
    });
    expect(pullRequestWaitVerdict(target, { state: "open", headSha: OLD })).toEqual({ verdict: "live" });
    expect(pullRequestWaitVerdict(target, { state: "open", headSha: null })).toEqual({ verdict: "live" });
    expect(pullRequestWaitVerdict(target, { state: "open", headSha: "not-a-sha" })).toEqual({ verdict: "live" });
    expect(pullRequestWaitVerdict({ ...target, sha: null }, { state: "open", headSha: HEAD })).toEqual({
      verdict: "live",
    });
  });

  it("ties a wait by its ref, or by a SHA paired with exactly one PR; never a decision or a closed wait", () => {
    const index = new Map([
      [OLD, new Set(["filipexyz/ravi#7"])],
      [HEAD, new Set(["filipexyz/ravi#7", "filipexyz/ravi#8"])],
    ]);
    const base = { status: "open" as const, decisionId: null };
    expect(handoffPullTarget({ ...base, kind: "instruction", ref: OLD }, index)).toEqual({
      repo: "filipexyz/ravi",
      pr: 7,
      sha: OLD,
      via: "sha",
    });
    expect(handoffPullTarget({ ...base, kind: "merge", ref: `filipexyz/ravi#9@${HEAD}` }, index)).toMatchObject({
      pr: 9,
      via: "ref",
    });
    expect(handoffPullTarget({ ...base, kind: "merge", ref: HEAD }, index)).toBeNull();
    expect(handoffPullTarget({ ...base, kind: "decision", ref: OLD }, index)).toBeNull();
    expect(handoffPullTarget({ ...base, kind: "instruction", ref: OLD, decisionId: "dec_1" }, index)).toBeNull();
    expect(handoffPullTarget({ ...base, status: "acknowledged", kind: "instruction", ref: OLD }, index)).toBeNull();
    expect(handoffPullTarget({ ...base, kind: "instruction", ref: null }, index)).toBeNull();
    expect(handoffPullTarget({ ...base, kind: "instruction", ref: "e2a642e" }, index)).toBeNull();
  });

  it("readPullLifecycle reads ended or open with its head", async () => {
    const read = (body: unknown) => async () => body;
    expect(await readPullLifecycle({ repo: "o/r", pr: 1 }, read({ state: "closed", merged: true }))).toEqual({
      state: "merged",
    });
    expect(await readPullLifecycle({ repo: "o/r", pr: 1 }, read({ state: "closed", merged: false }))).toEqual({
      state: "closed",
    });
    expect(await readPullLifecycle({ repo: "o/r", pr: 1 }, read({ state: "open", head: { sha: HEAD } }))).toEqual({
      state: "open",
      headSha: HEAD,
    });
    await expect(readPullLifecycle({ repo: "o/r", pr: 1 }, read({ message: "Not Found" }))).rejects.toThrow();
  });
});

describe("who may tie a plain SHA to a PR (review of #1435: B1 and N1)", () => {
  let stateDir: string | null = null;
  const VICTIM_PARENT = "agent:main:main";
  const OTHER_PARENT = "agent:other:boss";

  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-handoffs-pr-authority-");
    for (const key of [
      VICTIM_PARENT,
      OTHER_PARENT,
      REVIEWER,
      CODEX,
      "agent:other:attacker",
      "agent:main:t4",
      "agent:main:t5",
    ])
      session(key);
    resetHandoffDeliveryPortsForTest();
  });

  afterEach(async () => {
    resetHandoffDeliveryPortsForTest();
    closeSessionStore();
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  it("a thread of another parent cannot close a verdict by pairing its SHA with a PR it names", async () => {
    // The victim's "not mergeable" verdict names only its SHA, and no wait of its parent paired that SHA.
    const victim = await declareHandoff({
      childSessionKey: REVIEWER,
      parentSessionKey: VICTIM_PARENT,
      kind: "instruction",
      ref: OLD,
      now: T0,
    });
    // A thread under another parent, which cannot handoff-ack the victim, names a PR it chose with that SHA.
    await declareHandoff({
      childSessionKey: "agent:other:attacker",
      parentSessionKey: OTHER_PARENT,
      kind: "merge",
      ref: `filipexyz/ravi#1@${OLD}`,
      now: T0,
    });
    const reads: number[] = [];
    const ports: HandoffDeliveryPorts = {
      followedRepositories: FOLLOWED,
      readPullRequestState: async ({ pr }) => {
        reads.push(pr);
        return { merged: false };
      },
    };
    await reconcileHandoffs({ now: T0 + HANDOFF_HEAD_MOVED_MIN_AGE_MS, ports });
    expect(getHandoff(victim.id)?.status).toBe("open");
    // Only the attacker's own wait, which names the PR in its ref, was read and closed.
    expect(reads).toEqual([1]);
    // The audit says the SHA was paired elsewhere and is not trusted, and still does not close it.
    const audit = await auditHandoffPullRequests(listHandoffs(), async () => ({ state: "closed" }), {
      now: T0 + HANDOFF_HEAD_MOVED_MIN_AGE_MS,
      followedRepositories: FOLLOWED,
    });
    expect(audit.findings.find((f) => f.handoffId === victim.id)).toMatchObject({
      verdict: "untied",
      reason: expect.stringContaining("not trusted"),
    });
    expect(getHandoff(victim.id)?.status).toBe("open");
  });

  it("a pair under the same parent ties only to a followed repository with a valid name", async () => {
    // Same parent, but a repository this install does not follow: the runtime's credential is not pointed at it.
    await declareHandoff({
      childSessionKey: "agent:main:t4",
      parentSessionKey: VICTIM_PARENT,
      kind: "review",
      ref: `evil/x#1@${OLD}`,
      closedReason: "review dispatched",
      now: T0,
    });
    const unfollowed = await declareHandoff({
      childSessionKey: REVIEWER,
      parentSessionKey: VICTIM_PARENT,
      kind: "instruction",
      ref: OLD,
      now: T0,
    });
    // A `..` segment never reaches the reader, from the history or from a ref.
    await declareHandoff({
      childSessionKey: CODEX,
      parentSessionKey: VICTIM_PARENT,
      kind: "review",
      ref: `a/../../user/x#1@${HEAD}`,
      closedReason: "review dispatched",
      now: T0,
    });
    const dotted = await declareHandoff({
      childSessionKey: "agent:main:t5",
      parentSessionKey: VICTIM_PARENT,
      kind: "instruction",
      ref: HEAD,
      now: T0,
    });
    const reads: string[] = [];
    const ports: HandoffDeliveryPorts = {
      followedRepositories: () => new Set(["filipexyz/ravi", "a/../../user/x"]),
      readPullRequestState: async ({ repo, pr }) => {
        reads.push(`${repo}#${pr}`);
        return { state: "merged" };
      },
    };
    await reconcileHandoffs({ now: T0 + HANDOFF_HEAD_MOVED_MIN_AGE_MS, ports });
    expect(reads).toEqual([]);
    expect(getHandoff(unfollowed.id)?.status).toBe("open");
    expect(getHandoff(dotted.id)?.status).toBe("open");
    expect([...(pullRequestsNamingShas(VICTIM_PARENT, [HEAD]).get(HEAD) ?? [])]).toEqual([]);
  });

  it("a wait declared minutes ago is not superseded by a head read that may lag a push", async () => {
    await authorAskedReview(80, OLD, "agent:main:t4");
    const fresh = await declareHandoff({
      childSessionKey: REVIEWER,
      parentSessionKey: VICTIM_PARENT,
      kind: "instruction",
      ref: OLD,
      now: T0,
    });
    const ports: HandoffDeliveryPorts = {
      followedRepositories: FOLLOWED,
      readPullRequestState: async () => ({ state: "open", headSha: HEAD }),
    };
    await reconcileHandoffs({ now: T0 + HANDOFF_HEAD_MOVED_MIN_AGE_MS - 1, ports });
    expect(getHandoff(fresh.id)?.status).toBe("open");
    await reconcileHandoffs({ now: T0 + HANDOFF_HEAD_MOVED_MIN_AGE_MS + HANDOFF_PR_CHECK_MS, ports });
    expect(getHandoff(fresh.id)).toMatchObject({ status: "superseded", ackReason: "PR head moved: bbbbbbb" });
    // A PR that ended closes a fresh wait at once: nothing lags there that could close the wrong one.
    expect(
      pullRequestWaitVerdict({ repo: "filipexyz/ravi", pr: 80, sha: OLD, via: "sha" }, { state: "merged" }, 0),
    ).toMatchObject({ verdict: "pr-ended" });
  });

  it("the close itself never touches a decision wait, whatever ids it is given", async () => {
    const decision = await declareHandoff({
      childSessionKey: REVIEWER,
      parentSessionKey: VICTIM_PARENT,
      kind: "decision",
      ref: `filipexyz/ravi#90@${OLD}`,
      now: T0,
    });
    expect(closeOpenHandoffs([decision.id], "acknowledged", "PR merged", T0 + 1)).toEqual([]);
    expect(getHandoff(decision.id)?.status).toBe("open");
  });
});

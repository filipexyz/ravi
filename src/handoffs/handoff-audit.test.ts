import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { closeSessionStore, getOrCreateSession } from "../router/sessions.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import { dbCreateTrigger, dbDeleteTrigger, dbUpdateTrigger } from "../triggers/triggers-db.js";
import { deleteWatch, upsertWatch } from "../watch/watch-db.js";
import { runGhFollowMaintenance } from "../hooks/gh-follow-sweep.js";
import { ensureGhWatchFollow } from "../hooks/gh-watch.js";
import { getDb } from "../router/router-db.js";
import { listWatchedRepositories } from "../watch/watch-db.js";
import { auditHandoffPullRequests, followedRepositoriesHere, installationRepository } from "./audit.js";
import { listRecordedFollowedRepositories, recordFollowedRepository } from "./followed-repositories.js";
import { setHandoffEventPublisherForTest } from "./events.js";
import {
  HANDOFF_HEAD_MOVED_MIN_AGE_MS,
  handoffPullTarget,
  isPlainShaWait,
  pullRequestWaitVerdict,
} from "./pr-lifecycle.js";
import {
  HANDOFF_PARENT_NUDGE_MS,
  reconcileHandoffs,
  resetHandoffDeliveryPortsForTest,
  resetUncertainParentRemindersForTest,
} from "./reconcile.js";
import { readPullLifecycle } from "./review-dispatch.js";
import { declareHandoff } from "./service.js";
import { getHandoff, listHandoffs } from "./store.js";

const T0 = 1_800_000_000_000;
/** The repositories this install follows in these tests: only their PRs are read. */
const FOLLOWED = () => new Set(["filipexyz/ravi", "filipexyz/ravi-console"]);
const PARENT = "agent:main:main";
const OLD = "a".repeat(40);
const HEAD = "b".repeat(40);
const OTHER = "c".repeat(40);
/** Past the few minutes a fresh wait is shielded from a head read that may lag its push. */
const LATER = T0 + HANDOFF_HEAD_MOVED_MIN_AGE_MS;

let sessionCount = 0;
/** A fresh child session (each child waits on one thing at a time, so every wait gets its own). */
function child(): string {
  const key = `agent:main:t${++sessionCount}`;
  getOrCreateSession(key, "main", "/tmp/ravi", { name: `t${sessionCount}-main` });
  return key;
}

async function wait(kind: "review" | "merge" | "instruction" | "dispatch" | "decision", ref: string | null) {
  return declareHandoff({ childSessionKey: child(), parentSessionKey: PARENT, kind, ref, now: T0 });
}

function setup(prefix: string) {
  let stateDir: string | null = null;
  beforeEach(async () => {
    stateDir = await createIsolatedRaviState(prefix);
    getOrCreateSession(PARENT, "main", "/tmp/ravi", { name: "main" });
    resetHandoffDeliveryPortsForTest();
    resetUncertainParentRemindersForTest();
    // No test sends events to the host's NATS.
    setHandoffEventPublisherForTest(async () => {});
  });
  afterEach(async () => {
    setHandoffEventPublisherForTest(null);
    resetHandoffDeliveryPortsForTest();
    closeSessionStore();
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });
}

describe("sessions handoffs --audit: each open wait judged against its PR, reported and never applied", () => {
  setup("ravi-handoffs-audit-");

  it("reports each open wait and closes nothing; a plain SHA is untied with the command that ties it", async () => {
    const ended = await wait("instruction", `filipexyz/ravi#60@${HEAD}`);
    const moved = await wait("merge", `filipexyz/ravi#61@${OLD}`);
    const live = await wait("merge", `filipexyz/ravi#62@${HEAD}`);
    const plain = await wait("instruction", OTHER);
    const decision = await wait("decision", null);
    const unread = await wait("review", `filipexyz/ravi#63@${HEAD}`);
    const result = await auditHandoffPullRequests(
      listHandoffs(),
      async ({ pr }) => {
        if (pr === 60) return { state: "merged" };
        if (pr === 61 || pr === 62) return { state: "open", headSha: HEAD };
        throw new Error("GitHub returned no usable response");
      },
      { now: LATER, followedRepositories: FOLLOWED },
    );
    const byId = new Map(result.findings.map((f) => [f.handoffId, f]));
    expect(byId.get(ended.id)).toMatchObject({ verdict: "pr-ended", pr: "filipexyz/ravi#60", reason: "PR merged" });
    expect(byId.get(moved.id)).toMatchObject({ verdict: "head-moved", reason: "PR head moved: bbbbbbb" });
    expect(byId.get(live.id)).toMatchObject({ verdict: "live", pr: "filipexyz/ravi#62" });
    expect(byId.get(plain.id)).toMatchObject({ verdict: "untied", pr: null });
    expect(byId.get(plain.id)?.reason).toContain(
      `ravi sessions report "<one line for the parent>" --awaiting instruction --ref <owner/repo#n>@${OTHER}`,
    );
    expect(byId.get(decision.id)).toMatchObject({ verdict: "untied", reason: null });
    expect(byId.get(unread.id)).toMatchObject({ verdict: "unread", reason: "GitHub returned no usable response" });
    expect(result).toMatchObject({ prsRead: 3, readFailures: 1 });
    for (const w of [ended, moved, live, plain, unread]) expect(getHandoff(w.id)?.status).toBe("open");
  });

  it("stops at the PR cap and at the time budget, and says which limit it hit", async () => {
    await wait("merge", `filipexyz/ravi#71@${HEAD}`);
    await wait("merge", `filipexyz/ravi#72@${HEAD}`);
    const capped = await auditHandoffPullRequests(listHandoffs(), async () => ({ state: "open", headSha: HEAD }), {
      maxPrs: 1,
      now: LATER,
      followedRepositories: FOLLOWED,
    });
    expect(capped.findings.map((f) => f.verdict).sort()).toEqual(["live", "unread"]);
    expect(capped.findings.find((f) => f.verdict === "unread")?.reason).toBe("audit PR limit reached (1 PRs per run)");
    // A slow GitHub: the audit answers inside its budget instead of outlasting the caller's request time.
    const started = Date.now();
    let calls = 0;
    const slow = await auditHandoffPullRequests(
      listHandoffs(),
      () => {
        calls++;
        return new Promise((resolve) => setTimeout(() => resolve({ state: "open", headSha: HEAD }), 200));
      },
      { budgetMs: 50, now: LATER, followedRepositories: FOLLOWED },
    );
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(slow.findings.every((f) => f.verdict === "unread")).toBe(true);
    expect(slow.findings.map((f) => f.reason)).toContain("audit time budget reached (0.05 s per run)");
    // Once the budget is spent no further read starts.
    expect(calls).toBe(1);
  });
  it("the audit prints a read failure redacted like any other diagnostic", async () => {
    await wait("merge", `filipexyz/ravi#70@${HEAD}`);
    const secret = `ghp_${"x".repeat(36)}`;
    const audit = await auditHandoffPullRequests(
      listHandoffs(),
      async () => {
        throw new Error(`GitHub said no for token ${secret}`);
      },
      { now: LATER, followedRepositories: FOLLOWED },
    );
    expect(audit.findings[0]?.verdict).toBe("unread");
    expect(audit.findings[0]?.reason).not.toContain(secret);
  });

  it("reads only PRs of a repository this install follows; another repository is unread without a read", async () => {
    const merged = await wait("instruction", `filipexyz/ravi#1418@${HEAD}`);
    const foreign = await wait("instruction", `someone/private#12@${HEAD}`);
    const reads: string[] = [];
    const audit = await auditHandoffPullRequests(
      listHandoffs(),
      async ({ repo, pr }) => {
        reads.push(`${repo}#${pr}`);
        return { state: "merged" };
      },
      { now: LATER, followedRepositories: () => new Set(["filipexyz/ravi"]) },
    );
    expect(reads).toEqual(["filipexyz/ravi#1418"]);
    expect(audit.findings.find((f) => f.handoffId === merged.id)).toMatchObject({ verdict: "pr-ended" });
    expect(audit.findings.find((f) => f.handoffId === foreign.id)).toMatchObject({
      verdict: "unread",
      reason: "the PR is of a repository this install does not follow: not read",
    });
  });
});

describe("the repositories this install follows: persisted and monotonic, never a page", () => {
  setup("ravi-handoffs-followed-");

  it("are its enabled PR follows and every repository it ever watched", () => {
    dbCreateTrigger({ name: "gh-follow:FilipeXYZ/Ravi#1", topic: "ravi.watch.github.>", message: "follow" });
    const off = dbCreateTrigger({ name: "gh-follow:someone/off#2", topic: "ravi.watch.github.>", message: "follow" });
    dbUpdateTrigger(off.id, { enabled: false });
    upsertWatch({
      provider: "github",
      placement: "console",
      status: "active",
      resourceRef: "FilipeXYZ/Ravi-Console",
      eventTypes: ["watch.github.pull_request.merged"],
      eventSubjects: [],
    });
    // A removed watch keeps its row, so its repository stays followed.
    const removed = upsertWatch({
      provider: "github",
      placement: "local",
      status: "active",
      resourceRef: "someone/swept",
      eventTypes: ["pull_request.merged"],
      eventSubjects: [],
    });
    deleteWatch(removed.id);
    upsertWatch({ provider: "notion", placement: "console", resourceRef: "page/1", eventTypes: [], eventSubjects: [] });
    // `filipexyz/ravi` is also this install's own repository (its package's `repository`).
    expect([...followedRepositoriesHere()].sort()).toEqual([
      "filipexyz/ravi",
      "filipexyz/ravi-console",
      "someone/swept",
    ]);
    expect(followedRepositoriesHere().has("someone/off")).toBe(false);
  });

  it("the last PR of a repository is still read after the sweep removed its follow and watch (round 6, B1)", async () => {
    // What `ravi pr publish` arms for the PR: its follow, and the repository's local watch (`ensureRepoWatch`).
    const follow = dbCreateTrigger({
      name: "gh-follow:filipexyz/last#1418",
      topic: "ravi.watch.github.>",
      message: "follow",
    });
    const watch = upsertWatch({
      provider: "github",
      placement: "local",
      status: "active",
      resourceRef: "filipexyz/last",
      eventTypes: ["pull_request.merged"],
      eventSubjects: [],
    });
    const merged = await wait("instruction", `filipexyz/last#1418@${HEAD}`);
    const foreign = await wait("instruction", `someone/private#12@${HEAD}`);
    // The PR merges: the sweep deletes its follow, then the repository's orphan local watch.
    dbDeleteTrigger(follow.id);
    deleteWatch(watch.id);
    const reads: string[] = [];
    // No `followedRepositories` option: the install's own records decide.
    const audit = await auditHandoffPullRequests(
      listHandoffs(),
      async ({ repo, pr }) => {
        reads.push(`${repo}#${pr}`);
        return { state: "merged" };
      },
      { now: LATER },
    );
    expect(reads).toEqual(["filipexyz/last#1418"]);
    expect(audit.findings.find((f) => f.handoffId === merged.id)).toMatchObject({ verdict: "pr-ended" });
    expect(audit.findings.find((f) => f.handoffId === foreign.id)).toMatchObject({ verdict: "unread" });
  });

  it("an install with no follow and no watch still reads its own repository, and nothing else (round 8, B1)", async () => {
    expect(installationRepository()).toBe("filipexyz/ravi");
    const own = await wait("instruction", `filipexyz/ravi#1500@${HEAD}`);
    const foreign = await wait("instruction", `someone/private#12@${HEAD}`);
    const reads: string[] = [];
    const audit = await auditHandoffPullRequests(
      listHandoffs(),
      async ({ repo, pr }) => {
        reads.push(`${repo}#${pr}`);
        return { state: "merged" };
      },
      { now: LATER },
    );
    expect(reads).toEqual(["filipexyz/ravi#1500"]);
    expect(audit.findings.find((f) => f.handoffId === own.id)).toMatchObject({ verdict: "pr-ended" });
    expect(audit.findings.find((f) => f.handoffId === foreign.id)).toMatchObject({ verdict: "unread" });
  });

  it("the installation repository comes only from a GitHub repository URL", () => {
    expect(installationRepository({ url: "git+https://github.com/FilipeXYZ/Ravi.git" })).toBe("filipexyz/ravi");
    expect(installationRepository("git@github.com:owner/repo.git")).toBe("owner/repo");
    expect(installationRepository({ url: "https://gitlab.com/owner/repo" })).toBeNull();
    expect(installationRepository(null)).toBeNull();
    expect(installationRepository({})).toBeNull();
  });

  it("a follow whose watches could not be created keeps its repository after the sweep (round 8, B1)", async () => {
    // The real follow path, with both the local and the Console watch failing to be created.
    const result = await ensureGhWatchFollow({ repo: "acme/widgets", prNumber: 77 }, {
      listWatches: (() => ({ items: [], total: 0, limit: 50, offset: 0 })) as never,
      localEventTypes: () => [],
      createWatch: async () => {
        throw new Error("console unavailable");
      },
      emitTriggersRefresh: async () => {},
    } as never);
    expect(result.triggerId).toBeTruthy();
    expect(result.watchId).toBeNull();
    expect(listWatchedRepositories("github")).not.toContain("acme/widgets");
    const merged = await wait("merge", `acme/widgets#77@${HEAD}`);
    // The PR merges and the maintenance removes its (last) follow.
    dbDeleteTrigger(result.triggerId!);
    const reads: string[] = [];
    const audit = await auditHandoffPullRequests(
      listHandoffs(),
      async ({ repo, pr }) => {
        reads.push(`${repo}#${pr}`);
        return { state: "merged" };
      },
      { now: LATER },
    );
    expect(reads).toEqual(["acme/widgets#77"]);
    expect(audit.findings.find((f) => f.handoffId === merged.id)).toMatchObject({ verdict: "pr-ended" });
  });

  it("a follow armed before the durable record is still read after the sweep removes it (round 9, B1)", async () => {
    // The state an update finds: a follow with no recorded repository and no watch (none could be created).
    dbCreateTrigger({ name: "gh-follow:acme/legacy#5", topic: "ravi.watch.github.>", message: "follow" });
    const merged = await wait("merge", `acme/legacy#5@${HEAD}`);
    const audit = () =>
      auditHandoffPullRequests(listHandoffs(), async () => ({ state: "merged" }), { now: LATER }).then(
        (result) => result.findings.find((f) => f.handoffId === merged.id)?.verdict,
      );
    expect(await audit()).toBe("pr-ended");
    // The real maintenance sees the PR merged and removes the follow.
    const result = await runGhFollowMaintenance({
      readPending: () => [],
      listPrStates: () => new Map([[5, "MERGED"]]),
      ensureWatches: async () => undefined,
      listWatches: () => [],
      emitTriggersRefresh: async () => {},
    });
    expect(result).toMatchObject({ triggersRemoved: 1, errors: 0 });
    expect(await audit()).toBe("pr-ended");
  });

  it("the recorded list is monotonic, ignores a malformed name, and reading it writes no schema", () => {
    recordFollowedRepository("Acme/Widgets", 1);
    recordFollowedRepository("acme/widgets", 2);
    recordFollowedRepository("a/../b");
    recordFollowedRepository("no-owner");
    expect(listRecordedFollowedRepositories()).toEqual(["acme/widgets"]);
    // With no watch table there is no watch history, and the read does not create one.
    getDb().exec("DROP TABLE IF EXISTS watches");
    expect(listWatchedRepositories("github")).toEqual([]);
    expect(getDb().prepare("SELECT 1 FROM sqlite_master WHERE name = 'watches'").get()).toBeNull();
  });

  it("covers every watched repository, past any page of watches (B16b)", () => {
    for (let n = 0; n <= 500; n++)
      upsertWatch({
        provider: "github",
        placement: "console",
        status: "active",
        resourceRef: `owner/repo-${n}`,
        eventTypes: [],
        eventSubjects: [],
      });
    const followed = followedRepositoriesHere();
    // 501 watched repositories plus this install's own.
    expect(followed.size).toBe(502);
    expect(followed.has("owner/repo-0")).toBe(true);
    expect(followed.has("owner/repo-500")).toBe(true);
  });
});

describe("no wait is closed by this contract beyond what the reconciler already did (round 7)", () => {
  setup("ravi-handoffs-no-close-");

  it("a tick closes no instruction or dispatch wait of an ended PR and supersedes no wait on an old head", async () => {
    const instruction = await wait("instruction", `filipexyz/ravi#80@${HEAD}`);
    const dispatch = await wait("dispatch", `filipexyz/ravi#80@${HEAD}`);
    const oldHead = await wait("merge", `filipexyz/ravi#81@${OLD}`);
    const plain = await wait("merge", HEAD);
    const result = await reconcileHandoffs({
      now: T0 + HANDOFF_PARENT_NUDGE_MS,
      ports: {
        notifyParent: async () => true,
        // The 01/12 reader: ended (`{ merged }`) or open (null). An open PR is never judged by its head.
        readPullRequestState: async ({ pr }) => (pr === 80 ? { merged: true } : null),
      },
    });
    for (const w of [instruction, dispatch, oldHead, plain]) expect(getHandoff(w.id)?.status).toBe("open");
    expect(result).not.toHaveProperty("prSuperseded");
  });
});

describe("pure helpers", () => {
  const target = { repo: "filipexyz/ravi", pr: 1, sha: OLD };

  it("verdict: ended, an old head after the minimum age, the head or an unread head is live", () => {
    expect(pullRequestWaitVerdict(target, { state: "merged" })).toMatchObject({
      verdict: "pr-ended",
      reason: "PR merged",
    });
    expect(pullRequestWaitVerdict(target, { state: "closed" })).toMatchObject({
      verdict: "pr-ended",
      reason: "PR closed",
    });
    expect(pullRequestWaitVerdict(target, { state: "merged" }, 0)).toMatchObject({ verdict: "pr-ended" });
    expect(pullRequestWaitVerdict(target, { state: "open", headSha: HEAD })).toMatchObject({
      verdict: "head-moved",
      reason: "PR head moved: bbbbbbb",
    });
    expect(pullRequestWaitVerdict(target, { state: "open", headSha: HEAD }, HANDOFF_HEAD_MOVED_MIN_AGE_MS - 1)).toEqual(
      {
        verdict: "live",
      },
    );
    expect(pullRequestWaitVerdict(target, { state: "open", headSha: OLD })).toEqual({ verdict: "live" });
    expect(pullRequestWaitVerdict(target, { state: "open", headSha: null })).toEqual({ verdict: "live" });
    expect(pullRequestWaitVerdict(target, { state: "open", headSha: "not-a-sha" })).toEqual({ verdict: "live" });
  });

  it("tie: only the wait's own canonical ref; never a plain SHA, a decision, a closed wait or a `..` name", () => {
    const base = { status: "open" as const, decisionId: null };
    expect(handoffPullTarget({ ...base, kind: "merge", ref: `filipexyz/ravi#9@${HEAD}` })).toEqual({
      repo: "filipexyz/ravi",
      pr: 9,
      sha: HEAD,
    });
    expect(handoffPullTarget({ ...base, kind: "instruction", ref: OLD })).toBeNull();
    expect(handoffPullTarget({ ...base, kind: "decision", ref: `filipexyz/ravi#9@${HEAD}` })).toBeNull();
    expect(handoffPullTarget({ ...base, kind: "merge", ref: `filipexyz/ravi#9@${HEAD}`, decisionId: "d" })).toBeNull();
    expect(
      handoffPullTarget({ ...base, status: "acknowledged", kind: "merge", ref: `filipexyz/ravi#9@${HEAD}` }),
    ).toBeNull();
    expect(handoffPullTarget({ ...base, kind: "merge", ref: `a/../../user/x#1@${HEAD}` })).toBeNull();
    expect(handoffPullTarget({ ...base, kind: "merge", ref: `ravi#1@${HEAD}` })).toBeNull();
    expect(isPlainShaWait({ ...base, kind: "instruction", ref: OLD })).toBe(true);
    expect(isPlainShaWait({ ...base, kind: "decision", ref: OLD })).toBe(false);
    expect(isPlainShaWait({ ...base, kind: "instruction", ref: "e2a642e" })).toBe(false);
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

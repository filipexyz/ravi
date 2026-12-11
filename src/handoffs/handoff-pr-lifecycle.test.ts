import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { closeSessionStore, getOrCreateSession } from "../router/sessions.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import { dbCreateTrigger, dbUpdateTrigger } from "../triggers/triggers-db.js";
import { upsertWatch } from "../watch/watch-db.js";
import { setHandoffEventPublisherForTest } from "./events.js";
import {
  HANDOFF_HEAD_MOVED_MIN_AGE_MS,
  handoffPullTarget,
  isPlainShaWait,
  pullRequestWaitVerdict,
} from "./pr-lifecycle.js";
import {
  auditHandoffPullRequests,
  followedRepositoriesHere,
  HANDOFF_PARENT_NUDGE_MS,
  HANDOFF_PR_CHECK_MS,
  HANDOFF_PR_READS_PER_TICK,
  type HandoffDeliveryPorts,
  reconcileHandoffs,
  resetHandoffDeliveryPortsForTest,
  resetUncertainParentRemindersForTest,
} from "./reconcile.js";
import { readPullLifecycle } from "./review-dispatch.js";
import { declareHandoff } from "./service.js";
import { type Handoff, closeOpenHandoffs, getHandoff, listHandoffs } from "./store.js";

const T0 = 1_800_000_000_000;
/** The repositories this install follows in these tests: only their PRs are read. */
const FOLLOWED = () => new Set(["filipexyz/ravi", "filipexyz/ravi-console"]);
const PARENT = "agent:main:main";
const OTHER_PARENT = "agent:other:boss";
const OLD = "a".repeat(40);
const HEAD = "b".repeat(40);
const OTHER = "c".repeat(40);
/** Past the few minutes a fresh wait is shielded from a head read that may lag its push. */
const LATER = T0 + HANDOFF_HEAD_MOVED_MIN_AGE_MS;

let sessionCount = 0;
/** A fresh child session (each child waits on one thing at a time, so every wait gets its own). */
function child(prefix = "agent:main"): string {
  const key = `${prefix}:t${++sessionCount}`;
  getOrCreateSession(key, "main", "/tmp/ravi", { name: `t${sessionCount}-${prefix.split(":")[1]}` });
  return key;
}

async function wait(
  kind: "review" | "merge" | "instruction" | "dispatch" | "decision",
  ref: string | null,
  options: { parent?: string; now?: number; closedReason?: string } = {},
) {
  return declareHandoff({
    childSessionKey: child(options.parent === OTHER_PARENT ? "agent:other" : "agent:main"),
    parentSessionKey: options.parent ?? PARENT,
    kind,
    ref,
    now: options.now ?? T0,
    ...(options.closedReason ? { closedReason: options.closedReason } : {}),
  });
}

function setup(prefix: string) {
  let stateDir: string | null = null;
  const published: string[] = [];
  beforeEach(async () => {
    stateDir = await createIsolatedRaviState(prefix);
    getOrCreateSession(PARENT, "main", "/tmp/ravi", { name: "main" });
    getOrCreateSession(OTHER_PARENT, "main", "/tmp/ravi", { name: "boss" });
    resetHandoffDeliveryPortsForTest();
    resetUncertainParentRemindersForTest();
    // No test sends events to the host's NATS.
    setHandoffEventPublisherForTest(async (subject) => {
      published.push(subject);
    });
  });
  afterEach(async () => {
    setHandoffEventPublisherForTest(null);
    resetHandoffDeliveryPortsForTest();
    closeSessionStore();
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });
  return published;
}

describe("a wait that names its PR follows the PR's life", () => {
  const published = setup("ravi-handoffs-pr-lifecycle-");

  it("closes every kind but decision when the PR it names ends", async () => {
    const ref = `filipexyz/ravi#1418@${HEAD}`;
    const instruction = await wait("instruction", ref);
    const merge = await wait("merge", ref);
    const dispatch = await wait("dispatch", ref);
    const decision = await wait("decision", ref);
    const reads: string[] = [];
    const ports: HandoffDeliveryPorts = {
      followedRepositories: FOLLOWED,
      readPullRequestState: async ({ repo, pr }) => {
        reads.push(`${repo}#${pr}`);
        return { state: "merged" };
      },
    };
    expect(await reconcileHandoffs({ now: T0 + 1, ports })).toMatchObject({ prClosed: 3 });
    expect(reads).toEqual(["filipexyz/ravi#1418"]);
    for (const id of [instruction.id, merge.id, dispatch.id])
      expect(getHandoff(id)).toMatchObject({ status: "acknowledged", ackReason: "PR merged" });
    expect(getHandoff(decision.id)?.status).toBe("open");
    expect(published.filter((s) => s === "ravi.handoff.acknowledged")).toHaveLength(3);
  });

  it("a wait with a plain SHA is never tied through any other wait (B1 of the security review)", async () => {
    // The victim's "not mergeable" verdict names only its SHA.
    const victim = await wait("instruction", OLD);
    // A thread of another parent names a PR of its choosing with that SHA; one of the same parent too.
    const attacker = await wait("merge", `filipexyz/ravi#1@${OLD}`, { parent: OTHER_PARENT });
    await wait("review", `filipexyz/ravi#2@${OLD}`, { closedReason: "review dispatched" });
    const reads: number[] = [];
    const ports: HandoffDeliveryPorts = {
      followedRepositories: FOLLOWED,
      readPullRequestState: async ({ pr }) => {
        reads.push(pr);
        return { merged: false };
      },
    };
    await reconcileHandoffs({ now: LATER, ports });
    expect(getHandoff(victim.id)?.status).toBe("open");
    // Only the attacker's own wait, which names the PR in its own ref, was read and closed.
    expect(reads).toEqual([1]);
    expect(getHandoff(attacker.id)).toMatchObject({ status: "acknowledged", ackReason: "PR closed" });
  });

  it("a review of PR 2 keeps its wait when PR 1 with the same SHA merges (B1 of the Codex review)", async () => {
    // The history names only PR 1 with this SHA; the reviewer's verdict about PR 2 names the plain SHA.
    await wait("review", `filipexyz/ravi#1@${HEAD}`, { closedReason: "review dispatched" });
    const verdict = await wait("instruction", HEAD);
    const ports: HandoffDeliveryPorts = {
      followedRepositories: FOLLOWED,
      readPullRequestState: async () => ({ state: "merged" }),
    };
    await reconcileHandoffs({ now: LATER, ports });
    expect(getHandoff(verdict.id)?.status).toBe("open");
  });

  it("supersedes a wait about an old head once it is a few minutes old; the head, a fresh wait and a decision stay", async () => {
    const old = await wait("merge", `filipexyz/ravi#1434@${OLD}`);
    const current = await wait("merge", `filipexyz/ravi#1434@${HEAD}`);
    const fresh = await wait("instruction", `filipexyz/ravi#1434@${OLD}`, { now: LATER - 1 });
    const decision = await wait("decision", `filipexyz/ravi#1434@${OLD}`);
    const ports: HandoffDeliveryPorts = {
      followedRepositories: FOLLOWED,
      readPullRequestState: async () => ({ state: "open", headSha: HEAD }),
    };
    const result = await reconcileHandoffs({ now: LATER, ports });
    expect(result).toMatchObject({ prSuperseded: 1 });
    expect(result).not.toHaveProperty("prClosed");
    expect(getHandoff(old.id)).toMatchObject({ status: "superseded", ackReason: "PR head moved: bbbbbbb" });
    expect(getHandoff(current.id)?.status).toBe("open");
    // Declared one millisecond before the limit: a head read may lag a push by seconds.
    expect(getHandoff(fresh.id)?.status).toBe("open");
    expect(getHandoff(decision.id)?.status).toBe("open");
    // Once it is old enough, the next read supersedes it.
    await reconcileHandoffs({ now: LATER - 1 + HANDOFF_HEAD_MOVED_MIN_AGE_MS, ports });
    expect(getHandoff(fresh.id)?.status).toBe("superseded");
  });

  it("the same PR number in two repositories is two PRs", async () => {
    const ravi = await wait("merge", `filipexyz/ravi#5@${HEAD}`);
    const console = await wait("merge", `filipexyz/ravi-console#5@${HEAD}`);
    const reads: string[] = [];
    const ports: HandoffDeliveryPorts = {
      followedRepositories: FOLLOWED,
      readPullRequestState: async ({ repo, pr }) => {
        reads.push(`${repo}#${pr}`);
        return repo === "filipexyz/ravi" ? { state: "merged" } : { state: "open", headSha: HEAD };
      },
    };
    await reconcileHandoffs({ now: LATER, ports });
    expect(reads.sort()).toEqual(["filipexyz/ravi#5", "filipexyz/ravi-console#5"]);
    expect(getHandoff(ravi.id)?.status).toBe("acknowledged");
    expect(getHandoff(console.id)?.status).toBe("open");
  });

  it("a failed read and an open PR with no head read close nothing; the next read waits a minute", async () => {
    const pending = await wait("instruction", `filipexyz/ravi#20@${OLD}`);
    let answer: "fail" | "legacy-open" | "merged" = "fail";
    const ports: HandoffDeliveryPorts = {
      followedRepositories: FOLLOWED,
      readPullRequestState: async () => {
        if (answer === "fail") throw new Error("GitHub returned no usable response");
        if (answer === "legacy-open") return null;
        return { state: "merged" };
      },
    };
    expect(await reconcileHandoffs({ now: LATER, ports })).toMatchObject({ failures: 0 });
    expect(getHandoff(pending.id)?.status).toBe("open");
    answer = "legacy-open";
    await reconcileHandoffs({ now: LATER + HANDOFF_PR_CHECK_MS, ports });
    expect(getHandoff(pending.id)?.status).toBe("open");
    answer = "merged";
    await reconcileHandoffs({ now: LATER + HANDOFF_PR_CHECK_MS + 1, ports });
    expect(getHandoff(pending.id)?.status).toBe("open");
    await reconcileHandoffs({ now: LATER + 2 * HANDOFF_PR_CHECK_MS, ports });
    expect(getHandoff(pending.id)).toMatchObject({ status: "acknowledged", ackReason: "PR merged" });
  });

  it("is idempotent and stays on its PR", async () => {
    const mine = await wait("instruction", `filipexyz/ravi#30@${HEAD}`);
    const theirs = await wait("instruction", `filipexyz/ravi#31@${OTHER}`);
    const ports: HandoffDeliveryPorts = {
      followedRepositories: FOLLOWED,
      readPullRequestState: async ({ pr }) => (pr === 30 ? { state: "merged" } : { state: "open", headSha: OTHER }),
    };
    expect(await reconcileHandoffs({ now: LATER, ports })).toMatchObject({ prClosed: 1 });
    const closedAt = getHandoff(mine.id)?.acknowledgedAt;
    expect(getHandoff(theirs.id)?.status).toBe("open");
    expect(await reconcileHandoffs({ now: LATER + HANDOFF_PR_CHECK_MS, ports })).not.toHaveProperty("prClosed");
    expect(getHandoff(mine.id)?.acknowledgedAt).toBe(closedAt);
    expect(closeOpenHandoffs([mine.id], "superseded", "PR head moved: x", LATER + 5)).toEqual([]);
    expect(getHandoff(mine.id)).toMatchObject({ status: "acknowledged", ackReason: "PR merged" });
  });

  it("the repositories followed here are those of its enabled PR follows and of its active GitHub watches", () => {
    dbCreateTrigger({ name: "gh-follow:FilipeXYZ/Ravi#1", topic: "ravi.watch.github.>", message: "follow" });
    const off = dbCreateTrigger({ name: "gh-follow:someone/off#2", topic: "ravi.watch.github.>", message: "follow" });
    dbUpdateTrigger(off.id, { enabled: false });
    // A Console watch: its PR events now only ask for a read, so its repository must be readable.
    upsertWatch({
      provider: "github",
      placement: "console",
      status: "active",
      resourceRef: "FilipeXYZ/Ravi-Console",
      eventTypes: ["watch.github.pull_request.merged"],
      eventSubjects: [],
    });
    upsertWatch({
      provider: "github",
      placement: "local",
      status: "disabled",
      resourceRef: "someone/paused",
      eventTypes: ["pull_request.merged"],
      eventSubjects: [],
    });
    expect([...followedRepositoriesHere()].sort()).toEqual(["filipexyz/ravi", "filipexyz/ravi-console"]);
  });

  it("reads only PRs of a repository this install follows; a merged PR of a followed repository still closes", async () => {
    // The PR's own follow is gone after its merge; its repository is still followed (another PR's follow).
    const merged = await wait("instruction", `filipexyz/ravi#1418@${HEAD}`);
    // A wait naming a PR of a repository nothing here follows: never read with the runtime's credential.
    const foreign = await wait("instruction", `someone/private#12@${HEAD}`);
    const reads: string[] = [];
    let notified = 0;
    const ports: HandoffDeliveryPorts = {
      followedRepositories: () => new Set(["filipexyz/ravi"]),
      notifyParent: async () => {
        notified++;
        return true;
      },
      readPullRequestState: async ({ repo, pr }) => {
        reads.push(`${repo}#${pr}`);
        return { state: "merged" };
      },
    };
    await reconcileHandoffs({ now: T0 + HANDOFF_PARENT_NUDGE_MS, ports });
    expect(reads).toEqual(["filipexyz/ravi#1418"]);
    expect(getHandoff(merged.id)).toMatchObject({ status: "acknowledged", ackReason: "PR merged" });
    expect(getHandoff(foreign.id)?.status).toBe("open");
    // Not read is not deferred: the foreign wait is still reminded as before.
    expect(notified).toBe(1);
    // The audit says it was not read, and reads nothing for it either.
    reads.length = 0;
    const audit = await auditHandoffPullRequests(listHandoffs(), ports.readPullRequestState!, {
      now: LATER,
      followedRepositories: () => new Set(["filipexyz/ravi"]),
    });
    expect(audit.findings.find((f) => f.handoffId === foreign.id)).toMatchObject({
      verdict: "unread",
      reason: "the PR is of a repository this install does not follow: not read",
    });
    expect(reads).toEqual([]);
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

  it("the owner is not told of a wait whose PR was never read either", async () => {
    const total = HANDOFF_PR_READS_PER_TICK + 1;
    for (let pr = 1; pr <= total; pr++) await wait("merge", `filipexyz/ravi#${pr}@${HEAD}`);
    let ownerNotices = 0;
    const ports: HandoffDeliveryPorts = {
      followedRepositories: FOLLOWED,
      notifyOwner: async () => {
        ownerNotices++;
        return true;
      },
      readPullRequestState: async () => ({ state: "merged" }),
    };
    await reconcileHandoffs({ now: T0 + 46 * 60_000, ports });
    expect(ownerNotices).toBe(0);
  });

  it("the close never touches an open decision wait, whatever ids it is given", async () => {
    const decision = await wait("decision", `filipexyz/ravi#90@${OLD}`);
    expect(closeOpenHandoffs([decision.id], "acknowledged", "PR merged", T0 + 1)).toEqual([]);
    expect(getHandoff(decision.id)?.status).toBe("open");
  });
});

describe("the parent reminder names only waits still open and checked (B3, B4 of the Codex review)", () => {
  setup("ravi-handoffs-pr-reminder-");

  it("lists only the live wait when another on an old head is superseded in the same tick", async () => {
    const stale = await wait("instruction", `filipexyz/ravi#40@${OLD}`);
    const alive = await wait("merge", `filipexyz/ravi#41@${HEAD}`);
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

  it("a wait another path closes while the poll reads is not reminded", async () => {
    const watched = await wait("merge", `filipexyz/ravi#50@${HEAD}`);
    let notified = 0;
    const ports: HandoffDeliveryPorts = {
      notifyParent: async () => {
        notified++;
        return true;
      },
      followedRepositories: FOLLOWED,
      readPullRequestState: async () => {
        // The parent acknowledges the wait during the read, twice (a repeated command).
        closeOpenHandoffs([watched.id], "acknowledged", "handoff-ack", T0 + 1);
        closeOpenHandoffs([watched.id], "acknowledged", "handoff-ack", T0 + 2);
        return { state: "open", headSha: HEAD };
      },
    };
    expect(await reconcileHandoffs({ now: T0 + HANDOFF_PARENT_NUDGE_MS, ports })).toMatchObject({ nudged: 0 });
    expect(notified).toBe(0);
    expect(getHandoff(watched.id)).toMatchObject({ status: "acknowledged", ackReason: "handoff-ack" });
  });

  it("a wait declared while the PRs are read is judged on the reminder actually sent (B4, concurrent variant)", async () => {
    const now = T0 + HANDOFF_PARENT_NUDGE_MS;
    const read = await wait("merge", `filipexyz/ravi#1@${HEAD}`);
    // A live wait with no PR, due: it makes the reminder go out in this tick.
    const live = await wait("instruction", null);
    let late: Handoff | null = null;
    const delivered: Array<{ due: string[]; open: string[] }> = [];
    const owner: string[][] = [];
    const ports: HandoffDeliveryPorts = {
      followedRepositories: FOLLOWED,
      notifyParent: async ({ due, open }) => {
        delivered.push({ due: due.map((h) => h.id).sort(), open: open.map((h) => h.id).sort() });
        return true;
      },
      notifyOwner: async ({ handoffs }) => {
        owner.push(handoffs.map((h) => h.id));
        return true;
      },
      readPullRequestState: async () => {
        // While #1 is read, the same parent gets a wait on #2: its PR was never read, so it is named nowhere.
        late ??= await wait("merge", `filipexyz/ravi#2@${HEAD}`, { now });
        return { state: "open", headSha: HEAD };
      },
    };
    await reconcileHandoffs({ now, ports });
    expect(late).not.toBeNull();
    expect(delivered).toEqual([{ due: [read.id, live.id].sort(), open: [read.id, live.id].sort() }]);
    expect(owner).toEqual([]);
    expect(getHandoff(late!.id)).toMatchObject({ status: "open", parentNudgedAt: null });
  });

  it("with more ended PRs than the reads per tick, none of their waits is reminded before its PR is read", async () => {
    const total = HANDOFF_PR_READS_PER_TICK + 1;
    const waits = [];
    for (let pr = 1; pr <= total; pr++) waits.push(await wait("merge", `filipexyz/ravi#${pr}@${HEAD}`));
    let notified = 0;
    const reads: number[] = [];
    const ports: HandoffDeliveryPorts = {
      notifyParent: async () => {
        notified++;
        return true;
      },
      followedRepositories: FOLLOWED,
      readPullRequestState: async ({ pr }) => {
        reads.push(pr);
        return { state: "merged" };
      },
    };
    await reconcileHandoffs({ now: T0 + HANDOFF_PARENT_NUDGE_MS, ports });
    expect(reads).toHaveLength(HANDOFF_PR_READS_PER_TICK);
    expect(notified).toBe(0);
    await reconcileHandoffs({ now: T0 + HANDOFF_PARENT_NUDGE_MS + 1, ports });
    expect(reads).toHaveLength(total);
    expect(notified).toBe(0);
    for (const w of waits) expect(getHandoff(w.id)?.status).toBe("acknowledged");
  });

  it("a never-read PR's wait is left out of the reminder's content and of the owner notice too (B4 residual)", async () => {
    const total = HANDOFF_PR_READS_PER_TICK + 1;
    const tied = [];
    for (let pr = 1; pr <= total; pr++) tied.push(await wait("merge", `filipexyz/ravi#${pr}@${HEAD}`));
    // A live wait with no PR, due too: it makes the reminder go out in the same tick (the Codex reproduction).
    const live = await wait("instruction", null);
    const delivered: Array<{ due: string[]; open: string[] }> = [];
    const owner: string[][] = [];
    const ports: HandoffDeliveryPorts = {
      followedRepositories: FOLLOWED,
      notifyParent: async ({ due, open }) => {
        delivered.push({ due: due.map((h) => h.id), open: open.map((h) => h.id) });
        return true;
      },
      notifyOwner: async ({ handoffs }) => {
        owner.push(handoffs.map((h) => h.id));
        return true;
      },
      readPullRequestState: async () => ({ state: "merged" }),
    };
    await reconcileHandoffs({ now: T0 + 46 * 60_000, ports });
    // Ten PRs were read and closed; the eleventh was not read yet and must not be named anywhere.
    const unread = tied.find((w) => getHandoff(w.id)?.status === "open")!;
    expect(unread).toBeDefined();
    expect(delivered).toEqual([{ due: [live.id], open: [live.id] }]);
    expect(owner).toEqual([[live.id]]);
    // It stays eligible: the next tick reads its PR and closes it.
    await reconcileHandoffs({ now: T0 + 46 * 60_000 + 1, ports });
    expect(getHandoff(unread.id)).toMatchObject({ status: "acknowledged", ackReason: "PR merged" });
  });

  it("a wait whose PR was read but keeps failing is still reminded: an outage never silences reminders", async () => {
    await wait("merge", `filipexyz/ravi#60@${HEAD}`);
    let notified = 0;
    const ports: HandoffDeliveryPorts = {
      notifyParent: async () => {
        notified++;
        return true;
      },
      followedRepositories: FOLLOWED,
      readPullRequestState: async () => {
        throw new Error("gh: rate limited");
      },
    };
    await reconcileHandoffs({ now: T0 + HANDOFF_PARENT_NUDGE_MS, ports });
    expect(notified).toBe(1);
  });
});

describe("sessions handoffs --audit: the same verdict, reported instead of applied", () => {
  setup("ravi-handoffs-pr-audit-");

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
});

describe("pure helpers", () => {
  const target = { repo: "filipexyz/ravi", pr: 1, sha: OLD };

  it("verdict: ended closes, an old head supersedes after the minimum age, the head or an unread head stays", () => {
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
      status: "superseded",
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

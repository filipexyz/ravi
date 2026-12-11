import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { closeSessionStore, getOrCreateSession } from "../router/sessions.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import { closedHandoffsBlock } from "./freshness.js";
import {
  HANDOFF_PARENT_NUDGE_MS,
  HANDOFF_PR_CHECK_MS,
  HANDOFF_PR_READS_PER_TICK,
  type HandoffDeliveryPorts,
  reconcileHandoffs,
  resetHandoffDeliveryPortsForTest,
  resetUncertainParentRemindersForTest,
} from "./reconcile.js";
import { acknowledgeHandoffById, declareHandoff } from "./service.js";
import { getHandoff, type Handoff } from "./store.js";

const T0 = 1_800_000_000_000;
/** The repositories this install follows in these tests: only their PRs are read. */
const FOLLOWED = () => new Set(["filipexyz/ravi", "filipexyz/ravi-console"]);
const PARENT = "agent:main:main";
const CHILD_A = "agent:main:thread-a";
const CHILD_B = "agent:main:thread-b";
const OTHER_PARENT = "agent:main:other";
const SHA = "a".repeat(40);

describe("a wait on a PR closes when the PR ends, without any PR event", () => {
  let stateDir: string | null = null;

  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-handoffs-pr-state-");
    getOrCreateSession(PARENT, "main", "/tmp/ravi", { name: "main" });
    getOrCreateSession(CHILD_A, "main", "/tmp/ravi", { name: "thread-a" });
    getOrCreateSession(CHILD_B, "main", "/tmp/ravi", { name: "thread-b" });
    resetHandoffDeliveryPortsForTest();
    resetUncertainParentRemindersForTest();
  });

  afterEach(async () => {
    resetHandoffDeliveryPortsForTest();
    closeSessionStore();
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  it("closes a merge wait whose PR merged before reminding anyone of it", async () => {
    const merge = await declareHandoff({
      childSessionKey: CHILD_A,
      parentSessionKey: PARENT,
      kind: "merge",
      ref: `filipexyz/ravi#1121@${SHA}`,
      now: T0,
    });
    const reminded: string[][] = [];
    const reads: string[] = [];
    const ports: HandoffDeliveryPorts = {
      notifyParent: async ({ due }) => {
        reminded.push(due.map((h) => h.id));
        return true;
      },
      followedRepositories: FOLLOWED,
      readPullRequestState: async ({ repo, pr }) => {
        reads.push(`${repo}#${pr}`);
        return { merged: true };
      },
    };
    // Past the reminder age: without the PR read the parent would be reminded of a merged PR (30/11, #1121).
    const result = await reconcileHandoffs({ now: T0 + HANDOFF_PARENT_NUDGE_MS, ports });
    expect(result).toMatchObject({ prClosed: 1, nudged: 0 });
    expect(reads).toEqual(["filipexyz/ravi#1121"]);
    expect(reminded).toEqual([]);
    expect(getHandoff(merge.id)).toMatchObject({ status: "acknowledged", ackReason: "PR merged" });
  });

  it("a closed PR closes review and merge waits alike; an open PR, a failed read and a plain ref leave them open", async () => {
    const review = await declareHandoff({
      childSessionKey: CHILD_A,
      parentSessionKey: PARENT,
      kind: "review",
      ref: `filipexyz/ravi#7@${SHA}`,
      now: T0,
    });
    const open = await declareHandoff({
      childSessionKey: CHILD_B,
      parentSessionKey: PARENT,
      kind: "merge",
      ref: `filipexyz/ravi#8@${SHA}`,
      now: T0,
    });
    const plain = await declareHandoff({
      childSessionKey: "agent:main:thread-c",
      parentSessionKey: PARENT,
      kind: "merge",
      ref: SHA,
      now: T0,
    });
    const decision = await declareHandoff({
      childSessionKey: "agent:main:thread-d",
      parentSessionKey: PARENT,
      kind: "decision",
      ref: `filipexyz/ravi#7@${SHA}`,
      now: T0,
    });
    const reads: number[] = [];
    let failPr8 = true;
    const ports: HandoffDeliveryPorts = {
      followedRepositories: FOLLOWED,
      readPullRequestState: async ({ pr }) => {
        reads.push(pr);
        if (pr === 7) return { merged: false };
        if (failPr8) throw new Error("gh: rate limited");
        return null;
      },
    };
    expect(await reconcileHandoffs({ now: T0 + 1, ports })).toMatchObject({ prClosed: 1, failures: 0 });
    expect(getHandoff(review.id)).toMatchObject({ status: "acknowledged", ackReason: "PR closed" });
    expect(getHandoff(open.id)?.status).toBe("open");
    // A plain SHA two PRs named (#7 and #8) is tied to neither; a decision on the same PR is the parent's.
    expect(getHandoff(plain.id)?.status).toBe("open");
    expect(getHandoff(decision.id)?.status).toBe("open");
    expect(reads.sort()).toEqual([7, 8]);

    // A failed read is retried, but not before a minute: the tick runs every 30 s.
    failPr8 = false;
    reads.length = 0;
    await reconcileHandoffs({ now: T0 + 30_000, ports });
    expect(reads).toEqual([]);
    await reconcileHandoffs({ now: T0 + 1 + HANDOFF_PR_CHECK_MS, ports });
    expect(reads).toEqual([8]);
    expect(getHandoff(open.id)?.status).toBe("open");
  });

  it("reads each PR once per tick and at most a bounded number of PRs, oldest read first", async () => {
    const total = HANDOFF_PR_READS_PER_TICK + 2;
    for (let pr = 1; pr <= total; pr++) {
      getOrCreateSession(`agent:main:t${pr}`, "main", "/tmp/ravi", { name: `t${pr}` });
      // Two waits on the same PR cost one read.
      await declareHandoff({
        childSessionKey: `agent:main:t${pr}`,
        parentSessionKey: PARENT,
        kind: "merge",
        ref: `filipexyz/ravi#${pr}@${SHA}`,
        now: T0,
      });
    }
    await declareHandoff({
      childSessionKey: CHILD_A,
      parentSessionKey: PARENT,
      kind: "review",
      ref: `filipexyz/ravi#1@${SHA}`,
      now: T0,
    });
    const reads: number[] = [];
    const ports: HandoffDeliveryPorts = {
      followedRepositories: FOLLOWED,
      readPullRequestState: async ({ pr }) => {
        reads.push(pr);
        return null;
      },
    };
    await reconcileHandoffs({ now: T0 + 1, ports });
    expect(reads).toHaveLength(HANDOFF_PR_READS_PER_TICK);
    expect(new Set(reads).size).toBe(reads.length);
    const first = new Set(reads);
    reads.length = 0;
    await reconcileHandoffs({ now: T0 + 2, ports });
    // The two left out are read on the next tick, before any PR is read again.
    expect(reads.sort((a, b) => a - b)).toEqual(
      Array.from({ length: total }, (_, i) => i + 1).filter((pr) => !first.has(pr)),
    );
  });

  it("a hung read does not hold the tick", async () => {
    await declareHandoff({
      childSessionKey: CHILD_A,
      parentSessionKey: PARENT,
      kind: "merge",
      ref: `filipexyz/ravi#9@${SHA}`,
      now: T0,
    });
    const ports: HandoffDeliveryPorts = {
      followedRepositories: FOLLOWED,
      readPullRequestState: () => new Promise(() => {}),
    };
    const started = Date.now();
    expect(await reconcileHandoffs({ now: T0 + 1, ports, portTimeoutMs: 20 })).toMatchObject({ nudged: 0 });
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("without a reader the waits close only through PR events, as before", async () => {
    const merge = await declareHandoff({
      childSessionKey: CHILD_A,
      parentSessionKey: PARENT,
      kind: "merge",
      ref: `filipexyz/ravi#5@${SHA}`,
      now: T0,
    });
    expect(await reconcileHandoffs({ now: T0 + 1, ports: {} })).not.toHaveProperty("prClosed");
    expect(getHandoff(merge.id)?.status).toBe("open");
  });

  describe("closedHandoffsBlock (turn-time state of the waits a queued message cites)", () => {
    it("names the cited waits that closed after they were written, read now", async () => {
      const a = await declareHandoff({ childSessionKey: CHILD_A, parentSessionKey: PARENT, kind: "merge", now: T0 });
      const b = await declareHandoff({ childSessionKey: CHILD_B, parentSessionKey: PARENT, kind: "review", now: T0 });
      const reminder = `thread-a espera por você há mais de 15 min.\n- thread-a espera merge há 16 min [${a.id}]\n- thread-b espera revisão há 16 min [${b.id}]`;
      expect(closedHandoffsBlock(reminder, PARENT)).toBeNull();

      await acknowledgeHandoffById(a.id, "1121 mergeada em dev", Date.UTC(2026, 10, 30, 23, 10));
      const block = closedHandoffsBlock(reminder, PARENT);
      expect(block).toContain(`${a.id} já fechou às 23:10Z: 1121 mergeada em dev`);
      expect(block).not.toContain(b.id);
    });

    it("says nothing about waits of another session, unknown ids, or waits recorded already closed", async () => {
      getOrCreateSession(OTHER_PARENT, "main", "/tmp/ravi", { name: "other" });
      const foreign = await declareHandoff({
        childSessionKey: CHILD_A,
        parentSessionKey: OTHER_PARENT,
        kind: "merge",
        now: T0,
      });
      await acknowledgeHandoffById(foreign.id, "done", T0 + 1);
      const bornClosed = await declareHandoff({
        childSessionKey: CHILD_B,
        parentSessionKey: PARENT,
        kind: "review",
        closedReason: "review dispatched: slack-thread:key-1",
        now: T0,
      });
      const text = `[${foreign.id}] [hof_00000000-0000-0000-0000-000000000000] [${bornClosed.id}]`;
      expect(closedHandoffsBlock(text, PARENT)).toBeNull();
      expect(closedHandoffsBlock(text, null)).toBeNull();
    });

    it("reads a bounded number of cited ids", () => {
      const ids = Array.from({ length: 50 }, (_, i) => `hof_${String(i).padStart(8, "0")}`);
      const read: string[] = [];
      closedHandoffsBlock(ids.map((id) => `[${id}]`).join(" "), PARENT, (id) => {
        read.push(id);
        return null as Handoff | null;
      });
      expect(read.length).toBe(20);
    });
  });
});

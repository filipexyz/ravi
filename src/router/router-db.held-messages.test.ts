import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import {
  dbClearHeldMessage,
  dbListHeldMessageInstances,
  dbListHeldMessages,
  dbPruneHeldMessages,
  dbRecordHeldMessage,
  dbSummarizeHeldMessages,
} from "./router-db.js";

describe("channel_held_messages (WA-6)", () => {
  let stateDir: string | null = null;

  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-router-held-");
  });

  afterEach(async () => {
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  it("a redelivery bumps the attempts, keeps the first hold and takes the latest reason", () => {
    dbRecordHeldMessage({ channelInstance: "hana", messageRef: "r1", reason: "ingress_failed", heldAt: 100 });
    dbRecordHeldMessage({ channelInstance: "hana", messageRef: "r1", reason: "dispatch_failed", heldAt: 200 });
    // An older redelivery processed late never moves the last hold back.
    dbRecordHeldMessage({ channelInstance: "hana", messageRef: "r1", reason: "dispatch_failed", heldAt: 150 });
    expect(dbListHeldMessages("hana")).toEqual([
      { messageRef: "r1", reason: "dispatch_failed", firstHeldAt: 100, lastHeldAt: 200, attempts: 3 },
    ]);
  });

  it("summarizes a line: count, ages and reasons most frequent first, inside the window", () => {
    dbRecordHeldMessage({ channelInstance: "hana", messageRef: "a", reason: "native_media_unsupported", heldAt: 10 });
    dbRecordHeldMessage({ channelInstance: "hana", messageRef: "b", reason: "native_media_unsupported", heldAt: 20 });
    dbRecordHeldMessage({ channelInstance: "hana", messageRef: "c", reason: "ingress_failed", heldAt: 30 });
    dbRecordHeldMessage({ channelInstance: "other", messageRef: "z", reason: "ingress_failed", heldAt: 30 });
    expect(dbSummarizeHeldMessages("hana", 0)).toEqual({
      channelInstance: "hana",
      count: 3,
      oldestHeldAt: 10,
      lastHeldAt: 30,
      reasons: [
        { reason: "native_media_unsupported", count: 2 },
        { reason: "ingress_failed", count: 1 },
      ],
    });
    expect(dbSummarizeHeldMessages("hana", 25).count).toBe(1);
    expect(dbListHeldMessageInstances(0)).toEqual(["hana", "other"]);
  });

  it("clear removes one message of one line", () => {
    dbRecordHeldMessage({ channelInstance: "hana", messageRef: "a", reason: "x", heldAt: 1 });
    dbRecordHeldMessage({ channelInstance: "other", messageRef: "a", reason: "x", heldAt: 1 });
    expect(dbClearHeldMessage("hana", "a")).toBe(true);
    expect(dbClearHeldMessage("hana", "a")).toBe(false);
    expect(dbListHeldMessages("other")).toHaveLength(1);
  });

  it("prune drops rows older than the cut and caps the line at the most recent", () => {
    for (let i = 1; i <= 6; i += 1) {
      dbRecordHeldMessage({ channelInstance: "hana", messageRef: `m${i}`, reason: "x", heldAt: i * 10 });
    }
    expect(dbPruneHeldMessages("hana", 15, 3)).toBe(3);
    expect(dbListHeldMessages("hana").map((row) => row.messageRef)).toEqual(["m6", "m5", "m4"]);
  });
});

describe("work pause membership", () => {
  it("takes only reachable open waits and terminates on overlapping ownership", async () => {
    const state = await createIsolatedRaviState("ravi-pause-membership-");
    try {
      const { dbListWorkSessionTree } = await import("./router-db.js");
      const { openHandoff, acknowledgeHandoff } = await import("../handoffs/store.js");
      const edge = (parentSessionKey: string, childSessionKey: string) =>
        openHandoff({ parentSessionKey, childSessionKey, kind: "instruction", now: 1 }).handoff;
      edge("root", "child");
      edge("child", "grandchild");
      edge("grandchild", "root");
      edge("elsewhere", "root-similar");
      const old = edge("root", "closed");
      acknowledgeHandoff(old.id, "complete", 2);
      expect(dbListWorkSessionTree("root").sort()).toEqual(["child", "grandchild", "root"]);
    } finally {
      await cleanupIsolatedRaviState(state);
    }
  });
});

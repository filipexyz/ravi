import { beforeEach, describe, expect, it, mock } from "bun:test";

type Item = { id: string; occurredAt?: number; createdAt: number; metadata: Record<string, unknown> };

let items: Item[] = [];
let claimedIds = new Set<string>();
let outcomes = new Map<string, string>();
mock.module("./start-admission-resume.js", () => ({
  RETAINED_START_LIST_LIMIT: 5000,
  listRetainedStarts: () => items,
  isRetainedStartClaimed: (id: string) => claimedIds.has(id),
  classifyRetainedStart: (entry: Item) => ({ outcome: outcomes.get(entry.id) ?? "resumed" }),
  promptLane: (prompt: { lane?: string }) => (prompt.lane === "interactive" ? "interactive" : "background"),
  retainedStartEnvelope: (entry: Item) => {
    const metadata = entry.metadata as { sessionName?: string; sessionKey?: string; prompt?: unknown };
    return metadata.sessionName && metadata.prompt
      ? {
          sessionName: metadata.sessionName,
          sessionKey: metadata.sessionKey ?? metadata.sessionName,
          prompt: metadata.prompt,
        }
      : null;
  },
}));

const { readRetainedStartsForQueue, requestSessionQueueLiveSnapshot } = await import("./session-queue-read.js");

function item(id: string, sessionName: string, at: number, lane: "background" | "interactive" = "background"): Item {
  return {
    id,
    occurredAt: at,
    createdAt: at,
    metadata: { sessionName, sessionKey: `key:${sessionName}`, prompt: { prompt: "x", lane } },
  };
}

beforeEach(() => {
  items = [];
  claimedIds = new Set();
  outcomes = new Map();
});

describe("saved requests read for the queue", () => {
  it("classifies each saved request as the resume pass would (claimed, closing, eligible) and keeps pass order and lane", () => {
    items = [
      item("c", "claimed", 1),
      item("x", "expired", 2),
      item("s", "superseded", 3),
      item("e", "eligible", 4, "interactive"),
    ];
    claimedIds = new Set(["c"]);
    outcomes = new Map([
      ["x", "expired"],
      ["s", "superseded"],
    ]);
    const read = readRetainedStartsForQueue(10);
    expect(read.truncated).toBe(false);
    expect(read.items.map((entry) => [entry.itemId, entry.eligibility, entry.lane])).toEqual([
      ["c", "claimed", "background"],
      ["x", "closing", "background"],
      ["s", "closing", "background"],
      ["e", "eligible", "interactive"],
    ]);
    expect(read.items[0]).toMatchObject({ sessionName: "claimed", sessionKey: "key:claimed", refusedAt: 1 });
  });

  it("a claimed request stays claimed even when the pass would otherwise resume it", () => {
    items = [item("c", "s", 1)];
    claimedIds = new Set(["c"]);
    expect(readRetainedStartsForQueue(10).items[0]?.eligibility).toBe("claimed");
  });

  it("says the listing is truncated when it reaches its limit", () => {
    items = Array.from({ length: 4999 }, (_, index) => item(`i${index}`, `s${index}`, index));
    expect(readRetainedStartsForQueue(10).truncated).toBe(false);
    items.push(item("last", "last", 5000));
    expect(readRetainedStartsForQueue(10).truncated).toBe(true);
  });

  it("an item without a usable envelope keeps its session name from metadata and has no lane", () => {
    items = [{ id: "bad", createdAt: 7, metadata: { sessionName: "broken" } }];
    expect(readRetainedStartsForQueue(10).items[0]).toMatchObject({ sessionName: "broken", lane: null, refusedAt: 7 });
  });
});

describe("live snapshot request", () => {
  it("returns the snapshot when the host answers", async () => {
    const snapshot = {
      takenAt: 1,
      pool: { active: 0, limit: 16, backgroundLimit: 12, interactiveReserved: 4, pendingStarts: 0 },
      sessions: [],
      pendingStarts: [],
      credentialHolds: [],
    };
    const result = await requestSessionQueueLiveSnapshot(50, (async () => ({ snapshot })) as never);
    expect(result).toEqual({ live: snapshot, liveError: null });
  });

  it("a timeout becomes a stated cause, not an empty queue", async () => {
    const result = await requestSessionQueueLiveSnapshot(50, (async () => {
      throw new Error("Request timeout (50ms) on ravi.session.queue.snapshot");
    }) as never);
    expect(result).toEqual({ live: null, liveError: "runtime host did not answer within 50 ms" });
  });

  it("an answer without a snapshot and any other failure keep their cause", async () => {
    expect(await requestSessionQueueLiveSnapshot(50, (async () => ({ success: true })) as never)).toEqual({
      live: null,
      liveError: "runtime host answered without a snapshot",
    });
    expect(
      await requestSessionQueueLiveSnapshot(50, (async () => {
        throw new Error("nats closed");
      }) as never),
    ).toEqual({ live: null, liveError: "nats closed" });
  });
});

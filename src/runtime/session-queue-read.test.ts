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
  resolveRetainedStartTarget: (envelope: { sessionName: string }) =>
    envelope.sessionName.startsWith("renamed:")
      ? { sessionName: envelope.sessionName.slice("renamed:".length), renamedFrom: envelope.sessionName }
      : envelope.sessionName === "bound-old"
        ? { invalid: "bound to the old name" }
        : { sessionName: envelope.sessionName },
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

const { markQueueUnknownWhenRetainedIncomplete, readRetainedStartsForQueue, requestSessionQueueLiveSnapshot } =
  await import("./session-queue-read.js");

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
    const read = readRetainedStartsForQueue(10, { inboxExists: () => true });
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
    expect(readRetainedStartsForQueue(10, { inboxExists: () => true }).items[0]?.eligibility).toBe("claimed");
  });

  it("says the listing is truncated when it reaches its limit", () => {
    items = Array.from({ length: 4999 }, (_, index) => item(`i${index}`, `s${index}`, index));
    expect(readRetainedStartsForQueue(10, { inboxExists: () => true }).truncated).toBe(false);
    items.push(item("last", "last", 5000));
    expect(readRetainedStartsForQueue(10, { inboxExists: () => true }).truncated).toBe(true);
  });

  it("an item without a usable envelope keeps its session name from metadata and has no lane", () => {
    items = [{ id: "bad", createdAt: 7, metadata: { sessionName: "broken" } }];
    expect(readRetainedStartsForQueue(10, { inboxExists: () => true }).items[0]).toMatchObject({
      sessionName: "broken",
      lane: null,
      refusedAt: 7,
    });
  });
});

describe("saved requests: identity, assigned status and a missing inbox", () => {
  it("attributes a request to the session the resume pass would run it under; a name-bound one is closing", () => {
    items = [item("r", "renamed:new-name", 1), item("b", "bound-old", 2)];
    const read = readRetainedStartsForQueue(10, { inboxExists: () => true }).items;
    expect(read.map((entry) => [entry.sessionName, entry.eligibility])).toEqual([
      ["new-name", "eligible"],
      ["bound-old", "closing"],
    ]);
  });

  it("an assigned receipt without a surviving claim event is claimed, as `retained list` reports it", () => {
    items = [{ ...item("a", "s", 1), status: "assigned" } as Item];
    expect(readRetainedStartsForQueue(10, { inboxExists: () => true }).items[0]?.eligibility).toBe("claimed");
  });

  it("leaves private bridge conversations out by saved name and by key", () => {
    items = [
      item("n", "console-0f1e2d3c-4b5a-4968-8778-695a4b3c2d1e", 1),
      {
        ...item("k", "ordinary", 2),
        metadata: {
          sessionName: "ordinary",
          sessionKey: "agent:main:console:0f1e2d3c-4b5a-4968-8778-695a4b3c2d1e",
          prompt: { prompt: "x" },
        },
      },
    ];
    expect(readRetainedStartsForQueue(10, { inboxExists: () => true }).items).toEqual([]);
  });

  it("a missing inbox is unavailable with its cause, not an empty queue, and nothing is listed (no schema created)", () => {
    items = [item("a", "s", 1)];
    const read = readRetainedStartsForQueue(10, { inboxExists: () => false });
    expect(read.items).toEqual([]);
    expect(read.coverage).toEqual({
      status: "unavailable",
      error: "the local inbox schema is missing or incomplete on this installation",
    });
  });
});

describe("live snapshot validation", () => {
  it("a reply with only a sessions list is an error with its cause, not a crash", async () => {
    const result = await requestSessionQueueLiveSnapshot(50, (async () => ({ snapshot: { sessions: [] } })) as never);
    expect(result.live).toBeNull();
    expect(result.liveError).toBe("runtime host snapshot has no takenAt");
  });

  it("each field the derivation reads is checked on its own", async () => {
    const session = {
      sessionName: "s",
      busy: true,
      activity: "turn",
      toolName: null,
      toolSince: null,
      heldMessages: 0,
      heldSince: null,
      lastActivity: 1,
    };
    const pending = { sessionName: "p", lane: "background", since: null };
    const hold = { sessionName: "h", since: 1, provider: null, model: null };
    const snapshot = (patch: Record<string, unknown>) => ({
      takenAt: 1,
      pool: { active: 1, limit: 16, backgroundLimit: 12, interactiveReserved: 4, pendingStarts: 0 },
      sessions: [session],
      pendingStarts: [pending],
      credentialHolds: [hold],
      ...patch,
    });
    const ask = (patch: Record<string, unknown>) =>
      requestSessionQueueLiveSnapshot(50, (async () => ({ snapshot: snapshot(patch) })) as never);
    expect((await ask({})).liveError).toBeNull();
    const broken: [string, Record<string, unknown>][] = [
      ...Object.keys(session)
        .filter((field) => field !== "sessionName")
        .map((field) => ["sessions", { sessions: [{ ...session, [field]: {} }] }] as [string, Record<string, unknown>]),
      ...["lane", "since"].map(
        (field) =>
          ["pendingStarts", { pendingStarts: [{ ...pending, [field]: {} }] }] as [string, Record<string, unknown>],
      ),
      ...["since", "provider", "model"].map(
        (field) =>
          ["credentialHolds", { credentialHolds: [{ ...hold, [field]: {} }] }] as [string, Record<string, unknown>],
      ),
      ["sessions", { sessions: {} }],
    ];
    for (const [field, patch] of broken) {
      const result = await ask(patch);
      expect(result.live).toBeNull();
      expect(result.liveError).toContain(field);
    }
  });

  it("a partial entry is an error, never defaulted to idle", async () => {
    const base = {
      takenAt: 1,
      pool: { active: 1, limit: 16, backgroundLimit: 12, interactiveReserved: 4, pendingStarts: 0 },
      sessions: [],
      pendingStarts: [],
      credentialHolds: [],
    };
    const cases: [Record<string, unknown>, string][] = [
      [{ sessions: [{ sessionName: "s" }] }, "sessions"],
      [{ pendingStarts: [{ sessionName: "s", lane: "sideways", since: null }] }, "pendingStarts"],
      [{ credentialHolds: [{ sessionName: "s", since: 1 }] }, "credentialHolds"],
    ];
    for (const [patch, field] of cases) {
      const result = await requestSessionQueueLiveSnapshot(50, (async () => ({
        snapshot: { ...base, ...patch },
      })) as never);
      expect(result).toEqual({ live: null, liveError: `runtime host snapshot has a malformed ${field} entry` });
    }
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

describe("marking the queue unknown when the retained requests were not read whole (#1525 review N4)", () => {
  const state = (sessionName: string, activity: "idle" | "running" | "unknown", reason: string | null = null) =>
    ({
      sessionName,
      state: activity === "running" ? "running" : "idle",
      reason: null,
      since: null,
      activity,
      activityDetail: null,
      toolName: null,
      activitySince: null,
      activityUnknownReason: reason,
      requests: { saved: null, pendingStart: null, noCredential: null, behindOwnTurn: null },
      waiting: null,
    }) as never;
  const states = () =>
    new Map([
      ["idle-one", state("idle-one", "idle")],
      ["running-one", state("running-one", "running")],
      ["unknown-one", state("unknown-one", "unknown", "host did not answer")],
    ]);
  const ok = { items: [], truncated: false, coverage: { status: "ok" as const, error: null } };

  it("changes nothing when the read was whole", () => {
    const map = states();
    markQueueUnknownWhenRetainedIncomplete(map, ok);
    expect(map.get("idle-one")).toMatchObject({ activity: "idle", activityUnknownReason: null });
  });

  it("an unavailable or a truncated read makes only the idle activity unknown, with its reason", () => {
    for (const incomplete of [
      { items: [], truncated: false, coverage: { status: "unavailable" as const, error: "inbox unreadable" } },
      { items: [], truncated: true, coverage: { status: "ok" as const, error: null } },
    ]) {
      const map = states();
      markQueueUnknownWhenRetainedIncomplete(map, incomplete);
      expect(map.get("idle-one")).toMatchObject({
        activity: "unknown",
        activityUnknownReason: "os pedidos retidos não puderam ser lidos por inteiro",
      });
      expect(map.get("running-one")).toMatchObject({ activity: "running" });
      expect(map.get("unknown-one")).toMatchObject({
        activity: "unknown",
        activityUnknownReason: "host did not answer",
      });
    }
  });
});

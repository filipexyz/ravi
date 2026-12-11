import { describe, expect, it } from "bun:test";
import type { RuntimeHostStreamingSession } from "./host-session.js";
import { buildLiveSessionQueueEntry, buildSessionQueueLiveSnapshot } from "./session-queue-snapshot.js";
import type { PendingRuntimeSessionStart } from "./session-launcher.js";

const NOW = 1_800_000_000_000;

function streaming(patch: Partial<RuntimeHostStreamingSession> = {}): RuntimeHostStreamingSession {
  return {
    sessionKey: "agent:main:x",
    agentId: "main",
    starting: false,
    compacting: false,
    turnActive: false,
    done: false,
    pendingMessages: [],
    lastActivity: NOW - 1_000,
    ...patch,
  } as unknown as RuntimeHostStreamingSession;
}

describe("live session queue snapshot", () => {
  it("reads the activity in precedence starting > compacting > tool > turn", () => {
    expect(buildLiveSessionQueueEntry("a", streaming({ starting: true, turnActive: true })).activity).toBe("starting");
    expect(buildLiveSessionQueueEntry("a", streaming({ compacting: true, turnActive: true })).activity).toBe(
      "compacting",
    );
    const tool = buildLiveSessionQueueEntry(
      "a",
      streaming({ turnActive: true, currentToolName: "Bash", toolStartTime: NOW - 2_000 }),
    );
    expect([tool.activity, tool.toolName, tool.toolSince, tool.busy]).toEqual(["tool", "Bash", NOW - 2_000, true]);
    expect(buildLiveSessionQueueEntry("a", streaming({ turnActive: true })).activity).toBe("turn");
    const idle = buildLiveSessionQueueEntry("a", streaming());
    expect([idle.activity, idle.busy]).toEqual([null, false]);
  });

  it("between turns, every pending message waits: count and oldest queue time", () => {
    const entry = buildLiveSessionQueueEntry(
      "a",
      streaming({
        turnActive: false,
        pendingMessages: [{ queuedAt: NOW - 5_000 }, { queuedAt: NOW - 9_000 }, {}] as never,
      }),
    );
    expect([entry.heldMessages, entry.heldSince]).toEqual([3, NOW - 9_000]);
  });

  it("in a turn, the input the turn is answering is not counted as waiting behind itself", () => {
    // One yielded input, no successor: nothing waits (the host's own successor reader says 0).
    const alone = buildLiveSessionQueueEntry(
      "a",
      streaming({
        turnActive: true,
        currentTurnPendingIds: ["p1"],
        pendingMessages: [{ pendingId: "p1", queuedAt: NOW - 600_000 }] as never,
      }),
    );
    expect([alone.heldMessages, alone.heldSince]).toEqual([0, null]);
    // One successor four seconds old: one waits, for four seconds, not the active input's ten minutes.
    const withSuccessor = buildLiveSessionQueueEntry(
      "a",
      streaming({
        turnActive: true,
        currentTurnPendingIds: ["p1"],
        pendingMessages: [
          { pendingId: "p1", queuedAt: NOW - 600_000 },
          { pendingId: "p2", queuedAt: NOW - 4_000 },
        ] as never,
      }),
    );
    expect([withSuccessor.heldMessages, withSuccessor.heldSince]).toEqual([1, NOW - 4_000]);
  });

  it("a finished runtime is not busy and holds nothing", () => {
    const entry = buildLiveSessionQueueEntry(
      "a",
      streaming({ done: true, turnActive: true, pendingMessages: [{}] as never }),
    );
    expect([entry.busy, entry.heldMessages]).toEqual([false, 0]);
  });

  it("drops finished runtimes and cancelled starts, copies credential holds and the pool", () => {
    const sessions = new Map<string, RuntimeHostStreamingSession>([
      ["live", streaming({ turnActive: true })],
      ["gone", streaming({ done: true })],
    ]);
    const pendingStarts = [
      { sessionName: "p1", lane: "background", queuedAt: NOW - 3_000 },
      { sessionName: "p2", lane: "interactive", cancelled: true },
      { sessionName: "p3" },
    ] as unknown as PendingRuntimeSessionStart[];
    const snapshot = buildSessionQueueLiveSnapshot({
      streamingSessions: sessions,
      pendingStarts,
      keyForName: () => null,
      credentialHolds: () => [
        { sessionName: "c", since: NOW - 7_000, selection: { runtimeProvider: "claude", model: "opus" } as never },
      ],
      pool: () => ({
        type: "runtime.session_pool.gauge",
        active: 2,
        limit: 16,
        pendingStarts: 2,
        interactiveReserved: 4,
        backgroundLimit: 12,
        saturated: false,
        byAgent: {},
        byClass: { task: 0, group: 0, dm: 0, other: 0 },
        timestamp: "",
      }),
      now: () => NOW,
    });
    expect(snapshot.sessions.map((s) => s.sessionName)).toEqual(["live"]);
    expect(snapshot.pendingStarts).toEqual([
      { sessionName: "p1", lane: "background", since: NOW - 3_000 },
      { sessionName: "p3", lane: "background", since: null },
    ]);
    expect(snapshot.credentialHolds).toEqual([
      { sessionName: "c", since: NOW - 7_000, provider: "claude", model: "opus" },
    ]);
    expect(snapshot.pool).toEqual({
      active: 2,
      limit: 16,
      backgroundLimit: 12,
      interactiveReserved: 4,
      pendingStarts: 2,
    });
    expect(snapshot.takenAt).toBe(NOW);
  });

  it("never puts a private bridge conversation in the snapshot, by name or by key", () => {
    const bridgeName = "console-0f1e2d3c-4b5a-4968-8778-695a4b3c2d1e";
    const bridgeKey = "agent:main:console:0f1e2d3c-4b5a-4968-8778-695a4b3c2d1e";
    const snapshot = buildSessionQueueLiveSnapshot({
      streamingSessions: new Map<string, RuntimeHostStreamingSession>([
        [bridgeName, streaming({ turnActive: true })],
        ["renamed", streaming({ sessionKey: bridgeKey, turnActive: true } as never)],
        ["ordinary", streaming({ turnActive: true })],
      ]),
      pendingStarts: [
        { sessionName: bridgeName, lane: "background", queuedAt: NOW },
        { sessionName: "renamed-pending", lane: "background", queuedAt: NOW },
      ] as never,
      credentialHolds: () => [{ sessionName: bridgeName, since: NOW, selection: {} as never }],
      // A pending start under an ordinary name whose stored key is a bridge key is a bridge session too.
      keyForName: (name: string) => (name === "renamed-pending" ? bridgeKey : null),
      pool: () => ({
        type: "runtime.session_pool.gauge",
        active: 3,
        limit: 16,
        pendingStarts: 1,
        interactiveReserved: 4,
        backgroundLimit: 12,
        saturated: false,
        byAgent: {},
        byClass: { task: 0, group: 0, dm: 0, other: 0 },
        timestamp: "",
      }),
      now: () => NOW,
    });
    expect(snapshot.sessions.map((entry) => entry.sessionName)).toEqual(["ordinary"]);
    expect(snapshot.pendingStarts).toEqual([]);
    expect(snapshot.credentialHolds).toEqual([]);
    expect(JSON.stringify(snapshot)).not.toContain("console");
  });

  it("carries no session key or agent id", () => {
    const entry = buildLiveSessionQueueEntry("a", streaming({ turnActive: true }));
    expect(Object.keys(entry)).not.toContain("sessionKey");
    expect(Object.keys(entry)).not.toContain("agentId");
  });

  it("a session still starting holds everything pending: no turn is in service yet", () => {
    const entry = buildLiveSessionQueueEntry(
      "a",
      streaming({ starting: true, pendingMessages: [{ queuedAt: NOW - 3_000 }, { queuedAt: NOW - 1_000 }] as never }),
    );
    expect([entry.activity, entry.heldMessages, entry.heldSince]).toEqual(["starting", 2, NOW - 3_000]);
  });

  it("an entry whose identity lookup fails is left out, never treated as not-a-bridge", () => {
    const snapshot = buildSessionQueueLiveSnapshot({
      streamingSessions: new Map<string, RuntimeHostStreamingSession>([["ordinary", streaming({ turnActive: true })]]),
      pendingStarts: [{ sessionName: "unreadable", lane: "background", queuedAt: NOW }] as never,
      credentialHolds: () => [{ sessionName: "unreadable", since: NOW, selection: {} as never }],
      keyForName: (name: string) => {
        if (name === "unreadable") throw new Error("database is locked");
        return null;
      },
      pool: () =>
        ({
          active: 1,
          limit: 16,
          pendingStarts: 1,
          interactiveReserved: 4,
          backgroundLimit: 12,
        }) as never,
      now: () => NOW,
    });
    expect(snapshot.sessions.map((entry) => entry.sessionName)).toEqual(["ordinary"]);
    expect(snapshot.pendingStarts).toEqual([]);
    expect(snapshot.credentialHolds).toEqual([]);
  });
});

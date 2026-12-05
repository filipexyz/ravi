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

  it("counts messages held behind the turn and their oldest queue time", () => {
    const entry = buildLiveSessionQueueEntry(
      "a",
      streaming({
        turnActive: true,
        pendingMessages: [{ queuedAt: NOW - 5_000 }, { queuedAt: NOW - 9_000 }, {}] as never,
      }),
    );
    expect([entry.heldMessages, entry.heldSince]).toEqual([3, NOW - 9_000]);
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
});

import { describe, expect, it } from "bun:test";
import {
  deriveSessionQueueStates,
  describeSessionQueueState,
  sortSessionQueueStates,
  threadWaitReason,
  type SessionQueueLiveSession,
  type SessionQueueLiveSnapshot,
  type SessionQueueSources,
  type SessionQueueState,
} from "./session-queue-state.js";

const NOW = 1_800_000_000_000;

function liveSession(name: string, patch: Partial<SessionQueueLiveSession> = {}): SessionQueueLiveSession {
  return {
    sessionName: name,
    sessionKey: `key:${name}`,
    agentId: "main",
    busy: false,
    activity: null,
    toolName: null,
    toolSince: null,
    heldMessages: 0,
    heldSince: null,
    lastActivity: NOW - 60_000,
    ...patch,
  };
}

function snapshot(patch: Partial<SessionQueueLiveSnapshot> = {}): SessionQueueLiveSnapshot {
  return {
    takenAt: NOW,
    pool: { active: 12, limit: 16, backgroundLimit: 12, interactiveReserved: 4, pendingStarts: 0 },
    sessions: [],
    pendingStarts: [],
    credentialHolds: [],
    ...patch,
  };
}

function stateOf(sources: SessionQueueSources, name: string): SessionQueueState {
  const found = deriveSessionQueueStates(sources).find((state) => state.sessionName === name);
  if (!found) throw new Error(`no state for ${name}`);
  return found;
}

describe("session queue state", () => {
  it("a live session in a tool is running, with the tool and its start", () => {
    const state = stateOf(
      {
        live: snapshot({
          sessions: [liveSession("a", { busy: true, activity: "tool", toolName: "Bash", toolSince: NOW - 5_000 })],
        }),
        retained: [],
        threadWaits: [],
      },
      "a",
    );
    expect(state.state).toBe("running");
    expect(state.activity).toBe("tool");
    expect(state.toolName).toBe("Bash");
    expect(state.since).toBe(NOW - 5_000);
    expect(describeSessionQueueState(state, NOW)).toBe("running (tool Bash) for 5s");
  });

  it("saved capacity refusals are queued no_slot with their place in the next resume pass, oldest first", () => {
    const sources: SessionQueueSources = {
      live: snapshot(),
      retained: [
        { itemId: "i3", sessionName: "c", sessionKey: null, refusedAt: NOW - 1_000, claimed: false },
        { itemId: "i1", sessionName: "a", sessionKey: null, refusedAt: NOW - 600_000, claimed: false },
        { itemId: "i2", sessionName: "b", sessionKey: null, refusedAt: NOW - 120_000, claimed: false },
        { itemId: "i0", sessionName: "z", sessionKey: null, refusedAt: NOW - 900_000, claimed: true },
      ],
      threadWaits: [],
    };
    const a = stateOf(sources, "a");
    const b = stateOf(sources, "b");
    const c = stateOf(sources, "c");
    expect([a.state, a.reason, a.position, a.ahead]).toEqual(["queued", "no_slot", 1, 0]);
    expect([b.position, b.ahead]).toEqual([2, 1]);
    expect([c.position, c.ahead]).toEqual([3, 2]);
    expect(describeSessionQueueState(a, NOW)).toBe("queued for 10m (no_slot), #1 in the next resume pass, 0 ahead");
    // A claimed request is being resumed: it is not waiting and takes no place in the pass.
    const z = stateOf(sources, "z");
    expect([z.state, z.activity]).toEqual(["running", "resuming"]);
  });

  it("a session with two saved requests is placed by its oldest one", () => {
    const state = stateOf(
      {
        live: snapshot(),
        retained: [
          { itemId: "x2", sessionName: "a", sessionKey: null, refusedAt: NOW - 10_000, claimed: false },
          { itemId: "x1", sessionName: "a", sessionKey: null, refusedAt: NOW - 50_000, claimed: false },
        ],
        threadWaits: [],
      },
      "a",
    );
    expect([state.since, state.position]).toEqual([NOW - 50_000, 1]);
  });

  it("a start waiting for a slot in memory is queued no_slot", () => {
    const state = stateOf(
      {
        live: snapshot({ pendingStarts: [{ sessionName: "a", lane: "background", since: NOW - 3_000 }] }),
        retained: [],
        threadWaits: [],
      },
      "a",
    );
    expect([state.state, state.reason, state.since]).toEqual(["queued", "no_slot", NOW - 3_000]);
  });

  it("a credential hold is queued no_credential", () => {
    const state = stateOf(
      {
        live: snapshot({
          credentialHolds: [{ sessionName: "a", since: NOW - 90_000, provider: "claude", model: "opus" }],
        }),
        retained: [],
        threadWaits: [],
      },
      "a",
    );
    expect([state.state, state.reason, state.since]).toEqual(["queued", "no_credential", NOW - 90_000]);
  });

  it("messages held for a live session between turns are queued behind_own_turn; while it runs they show as a count", () => {
    const between = stateOf(
      {
        live: snapshot({ sessions: [liveSession("a", { heldMessages: 2, heldSince: NOW - 4_000 })] }),
        retained: [],
        threadWaits: [],
      },
      "a",
    );
    expect([between.state, between.reason, between.heldMessages]).toEqual(["queued", "behind_own_turn", 2]);

    const running = stateOf(
      {
        live: snapshot({
          sessions: [liveSession("a", { busy: true, activity: "turn", heldMessages: 1, heldSince: NOW - 4_000 })],
        }),
        retained: [],
        threadWaits: [],
      },
      "a",
    );
    expect([running.state, running.heldMessages]).toEqual(["running", 1]);
    expect(describeSessionQueueState(running, NOW)).toBe("running (turn), 1 held behind its turn");
  });

  it("a thread wait is waiting with the fixed reason vocabulary, never queued", () => {
    const sources: SessionQueueSources = {
      live: snapshot(),
      retained: [],
      threadWaits: [
        { sessionName: "ci", kind: "ci", ref: "filipexyz/ravi#1", since: NOW - 60_000 },
        { sessionName: "merge", kind: "merge", ref: null, since: NOW - 60_000 },
        { sessionName: "decision", kind: "decision", ref: "dec_1", since: NOW - 60_000 },
      ],
    };
    expect([stateOf(sources, "ci").state, stateOf(sources, "ci").reason]).toEqual(["waiting", "ci"]);
    expect(stateOf(sources, "merge").reason).toBe("parent");
    expect(stateOf(sources, "decision").reason).toBe("decision");
    expect(describeSessionQueueState(stateOf(sources, "merge"), NOW)).toBe("waiting for 1m (parent: merge)");
  });

  it("precedence: running beats a saved refusal, a saved refusal beats a credential hold, a credential hold beats a wait", () => {
    const sources: SessionQueueSources = {
      live: snapshot({
        sessions: [liveSession("r", { busy: true, activity: "turn" })],
        credentialHolds: [
          { sessionName: "q", since: NOW, provider: null, model: null },
          { sessionName: "w", since: NOW, provider: null, model: null },
        ],
      }),
      retained: [
        { itemId: "1", sessionName: "r", sessionKey: null, refusedAt: NOW - 5, claimed: false },
        { itemId: "2", sessionName: "q", sessionKey: null, refusedAt: NOW - 5, claimed: false },
      ],
      threadWaits: [{ sessionName: "w", kind: "review", ref: null, since: NOW }],
    };
    expect(stateOf(sources, "r").state).toBe("running");
    expect(stateOf(sources, "q").reason).toBe("no_slot");
    expect(stateOf(sources, "w").reason).toBe("no_credential");
  });

  it("a start waiting for a slot outranks a credential hold of the same session", () => {
    const state = stateOf(
      {
        live: snapshot({
          pendingStarts: [{ sessionName: "a", lane: "background", since: NOW - 1_000 }],
          credentialHolds: [{ sessionName: "a", since: NOW - 9_000, provider: null, model: null }],
        }),
        retained: [],
        threadWaits: [],
      },
      "a",
    );
    expect([state.state, state.reason, state.since]).toEqual(["queued", "no_slot", NOW - 1_000]);
  });

  it("without a live snapshot nothing turns into idle silently: durable sources still decide and liveKnown is false", () => {
    const sources: SessionQueueSources = {
      live: null,
      retained: [{ itemId: "1", sessionName: "a", sessionKey: null, refusedAt: NOW - 5_000, claimed: false }],
      threadWaits: [{ sessionName: "b", kind: "ci", ref: null, since: NOW }],
    };
    const a = stateOf(sources, "a");
    expect([a.state, a.reason, a.liveKnown]).toEqual(["queued", "no_slot", false]);
    expect(stateOf(sources, "b").state).toBe("waiting");
  });

  it("idle without a live snapshot says the runtime did not answer", () => {
    const idle: SessionQueueState = {
      sessionName: "x",
      state: "idle",
      reason: null,
      since: null,
      activity: null,
      toolName: null,
      heldMessages: 0,
      position: null,
      ahead: null,
      waitKind: null,
      waitRef: null,
      liveKnown: false,
    };
    expect(describeSessionQueueState(idle, NOW)).toBe("idle or unknown (runtime did not answer)");
    expect(describeSessionQueueState({ ...idle, liveKnown: true }, NOW)).toBe("idle");
  });

  it("sorts running, queued, waiting, idle; queued by place in the pass", () => {
    const sources: SessionQueueSources = {
      live: snapshot({ sessions: [liveSession("run", { busy: true, activity: "turn" })] }),
      retained: [
        { itemId: "2", sessionName: "q2", sessionKey: null, refusedAt: NOW - 10, claimed: false },
        { itemId: "1", sessionName: "q1", sessionKey: null, refusedAt: NOW - 20, claimed: false },
      ],
      threadWaits: [{ sessionName: "w", kind: "ci", ref: null, since: NOW }],
    };
    expect(sortSessionQueueStates(deriveSessionQueueStates(sources)).map((state) => state.sessionName)).toEqual([
      "run",
      "q1",
      "q2",
      "w",
    ]);
  });

  it("maps every thread wait kind", () => {
    expect(["ci", "task", "review", "merge", "dispatch", "instruction", "decision"].map(threadWaitReason)).toEqual([
      "ci",
      "task",
      "review",
      "parent",
      "parent",
      "parent",
      "decision",
    ]);
  });
});

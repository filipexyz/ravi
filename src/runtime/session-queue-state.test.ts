import { describe, expect, it } from "bun:test";
import {
  deriveSessionQueueStates,
  describeSessionQueueState,
  isQuietSessionQueueState,
  sortSessionQueueStates,
  threadWaitReason,
  type SessionQueueLiveSession,
  type SessionQueueLiveSnapshot,
  type SessionQueueRetainedStart,
  type SessionQueueSources,
  type SessionQueueState,
} from "./session-queue-state.js";

const NOW = 1_800_000_000_000;

function liveSession(name: string, patch: Partial<SessionQueueLiveSession> = {}): SessionQueueLiveSession {
  return {
    sessionName: name,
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

function saved(
  itemId: string,
  sessionName: string,
  refusedAt: number,
  patch: Partial<SessionQueueRetainedStart> = {},
): SessionQueueRetainedStart {
  return { itemId, sessionName, sessionKey: null, refusedAt, lane: "background", eligibility: "eligible", ...patch };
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
    expect([state.state, state.activity, state.activityDetail, state.toolName, state.activitySince]).toEqual([
      "running",
      "running",
      "tool",
      "Bash",
      NOW - 5_000,
    ]);
    expect(describeSessionQueueState(state, NOW)).toBe("running (tool Bash) for 5s");
  });

  it("activity and requests are reported separately: running one turn, two messages behind it, and a saved request", () => {
    const state = stateOf(
      {
        live: snapshot({
          sessions: [
            liveSession("a", {
              busy: true,
              activity: "tool",
              toolName: "Bash",
              heldMessages: 2,
              heldSince: NOW - 4_000,
            }),
          ],
        }),
        retained: [saved("i1", "a", NOW - 120_000)],
        threadWaits: [],
      },
      "a",
    );
    expect(state.activity).toBe("running");
    expect(state.requests.behindOwnTurn).toEqual({ count: 2, since: NOW - 4_000 });
    expect(state.requests.saved).toMatchObject({ count: 1, eligible: 1, position: 1, ahead: 0 });
    expect(describeSessionQueueState(state, NOW)).toBe(
      "running (tool Bash); 1 saved request waiting for 2m (no_slot), #1 of the eligible background requests in the next resume pass (0 ahead); 2 messages behind its own turn for 4s (behind_own_turn)",
    );
  });

  it("places saved requests among the eligible ones of the same lane, in pass order; claimed and closing take no place", () => {
    const sources: SessionQueueSources = {
      live: snapshot(),
      retained: [
        saved("i0", "z", NOW - 900_000, { eligibility: "claimed" }),
        saved("i1", "x", NOW - 800_000, { eligibility: "closing" }),
        saved("i2", "a", NOW - 600_000),
        saved("i3", "p", NOW - 500_000, { lane: "interactive" }),
        saved("i4", "b", NOW - 120_000),
        saved("i5", "c", NOW - 1_000),
      ],
      threadWaits: [],
    };
    expect(stateOf(sources, "a").requests.saved).toMatchObject({ position: 1, ahead: 0, lane: "background" });
    expect(stateOf(sources, "b").requests.saved).toMatchObject({ position: 2, ahead: 1 });
    expect(stateOf(sources, "c").requests.saved).toMatchObject({ position: 3, ahead: 2 });
    // The interactive lane counts separately.
    expect(stateOf(sources, "p").requests.saved).toMatchObject({ position: 1, ahead: 0, lane: "interactive" });
    // A claimed request is being resumed or uncertain: no place, still listed, never reported as idle.
    const z = stateOf(sources, "z");
    expect(z.requests.saved).toMatchObject({ claimed: 1, eligible: 0, position: null });
    expect([z.state, z.reason]).toEqual(["queued", "no_slot"]);
    expect(describeSessionQueueState(z, NOW)).toBe("idle; 1 being resumed or with an uncertain outcome");
    // A closing request (expired, superseded) is shown but does not make the session queued.
    const x = stateOf(sources, "x");
    expect(x.requests.saved).toMatchObject({ closing: 1, eligible: 0 });
    expect(x.state).toBe("idle");
    expect(isQuietSessionQueueState(x)).toBe(false);
  });

  it("keeps the input (pass) order, not a re-sort by time: two refusals at the same instant keep insertion order", () => {
    const sources: SessionQueueSources = {
      live: snapshot(),
      retained: [saved("i9", "first", NOW - 10_000), saved("i1", "second", NOW - 10_000)],
      threadWaits: [],
    };
    expect(stateOf(sources, "first").requests.saved?.position).toBe(1);
    expect(stateOf(sources, "second").requests.saved?.position).toBe(2);
  });

  it("a session with two saved requests is placed by its oldest eligible one and counts both", () => {
    const state = stateOf(
      {
        live: snapshot(),
        retained: [saved("x1", "a", NOW - 50_000), saved("x2", "a", NOW - 10_000)],
        threadWaits: [],
      },
      "a",
    );
    expect(state.requests.saved).toMatchObject({ count: 2, eligible: 2, oldestSince: NOW - 50_000, position: 1 });
  });

  it("an eligible request is aged by the eligible cohort, not by an older expired receipt of the same session", () => {
    const state = stateOf(
      {
        live: snapshot(),
        retained: [
          saved("old", "a", NOW - 5 * 60 * 60_000, { eligibility: "closing" }),
          saved("new", "a", NOW - 60_000),
        ],
        threadWaits: [],
      },
      "a",
    );
    expect(state.requests.saved).toMatchObject({ eligibleSince: NOW - 60_000, oldestSince: NOW - 5 * 60 * 60_000 });
    expect(state.since).toBe(NOW - 60_000);
    expect(describeSessionQueueState(state, NOW)).toContain("1 saved request waiting for 1m (no_slot)");
    expect(describeSessionQueueState(state, NOW)).not.toContain("5h");
  });

  it("a start waiting for a slot in memory and a credential hold are both shown; the headline is no_slot", () => {
    const state = stateOf(
      {
        live: snapshot({
          pendingStarts: [{ sessionName: "a", lane: "background", since: NOW - 1_000 }],
          credentialHolds: [{ sessionName: "a", since: NOW - 9_000, provider: "claude", model: "opus" }],
        }),
        retained: [],
        threadWaits: [],
      },
      "a",
    );
    expect([state.state, state.reason, state.since]).toEqual(["queued", "no_slot", NOW - 1_000]);
    expect(state.requests.noCredential).toEqual({ since: NOW - 9_000, provider: "claude", model: "opus" });
  });

  it("a credential hold alone is queued no_credential", () => {
    const state = stateOf(
      {
        live: snapshot({ credentialHolds: [{ sessionName: "a", since: NOW - 90_000, provider: null, model: null }] }),
        retained: [],
        threadWaits: [],
      },
      "a",
    );
    expect([state.state, state.reason, state.since]).toEqual(["queued", "no_credential", NOW - 90_000]);
  });

  it("a thread wait is waiting with the fixed reason vocabulary", () => {
    const sources: SessionQueueSources = {
      live: snapshot(),
      retained: [],
      threadWaits: [
        { sessionName: "ci", kind: "ci", ref: "filipexyz/ravi#1", since: NOW - 60_000 },
        { sessionName: "merge", kind: "merge", ref: null, since: NOW - 60_000 },
      ],
    };
    expect([stateOf(sources, "ci").state, stateOf(sources, "ci").reason]).toEqual(["waiting", "ci"]);
    expect(stateOf(sources, "merge").reason).toBe("parent");
    expect(describeSessionQueueState(stateOf(sources, "merge"), NOW)).toBe("idle; waiting for 1m (parent: merge)");
  });

  it("without a live snapshot the activity is unknown with its reason, never idle; durable sources still show", () => {
    const sources: SessionQueueSources = {
      live: null,
      liveError: "runtime host did not answer within 3000 ms",
      retained: [saved("1", "a", NOW - 5_000)],
      threadWaits: [{ sessionName: "b", kind: "ci", ref: null, since: NOW }],
    };
    const a = stateOf(sources, "a");
    expect([a.activity, a.activityUnknownReason, a.state, a.reason]).toEqual([
      "unknown",
      "runtime host did not answer within 3000 ms",
      "queued",
      "no_slot",
    ]);
    expect(describeSessionQueueState(a, NOW)).toContain(
      "activity unknown (runtime host did not answer within 3000 ms)",
    );
    expect(stateOf(sources, "b").state).toBe("waiting");
  });

  it("sorts running, queued, waiting, unknown, idle; queued by place", () => {
    const sources: SessionQueueSources = {
      live: snapshot({ sessions: [liveSession("run", { busy: true, activity: "turn" })] }),
      retained: [saved("1", "q1", NOW - 20), saved("2", "q2", NOW - 10)],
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

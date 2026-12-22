/**
 * Consistency of the session queue against its real sources (the design's proof): sessions are put in
 * each real state through the real stores (router sessions, local inbox, handoffs, decisions, triggers,
 * session events) in an isolated state directory, and the reader's output is compared with the truth.
 */
import { describe, expect, it } from "bun:test";
import { openHandoff } from "../handoffs/store.js";
import { askDecisionRecord } from "../decisions/store.js";
import { getOrCreateSession, renameSessionName } from "../router/sessions.js";
import { recordSessionEvent } from "../session-trace/session-trace-db.js";
import { dbCreateTrigger } from "../triggers/triggers-db.js";
import { preserveRejectedRuntimeStart } from "./start-admission-inbox.js";
import { readRetainedStartsForQueue, readSessionQueue } from "./session-queue-read.js";
import { getDb } from "../router/router-db.js";
import type { SessionQueueLiveSnapshot, SessionQueueState } from "./session-queue-state.js";

const NOW = Date.now();
const BRIDGE_UUID = "0f1e2d3c-4b5a-4968-8778-695a4b3c2d1e";

function session(key: string, name: string): void {
  getOrCreateSession(key, "main", "/tmp", { name } as never);
}

function live(sessions: SessionQueueLiveSnapshot["sessions"]): SessionQueueLiveSnapshot {
  return {
    takenAt: NOW,
    pool: { active: sessions.length, limit: 16, backgroundLimit: 12, interactiveReserved: 4, pendingStarts: 0 },
    sessions,
    pendingStarts: [],
    credentialHolds: [],
  };
}

function byName(states: SessionQueueState[]): Map<string, SessionQueueState> {
  return new Map(states.map((state) => [state.sessionName, state]));
}

describe("session queue matches its real sources", () => {
  it("running, saved request under a renamed session, decision-only, task-only, review, CI, and bridge", async () => {
    // running (live part)
    session("agent:main:q:running", "q-running");
    // a saved capacity refusal whose session is renamed afterwards: it belongs to the CURRENT name
    session("agent:main:q:renamed", "q-old-name");
    preserveRejectedRuntimeStart({
      key: "runtime-start:q-renamed",
      sessionName: "q-old-name",
      prompt: { prompt: "continue" } as never,
      capacity: { reason: "interactive_reserved_capacity" } as never,
    });
    expect(renameSessionName("agent:main:q:renamed", "q-new-name")).toBeTruthy();
    // a thread whose only wait is an open decision
    session("agent:main:q:decision", "q-decision");
    askDecisionRecord(
      { type: "thread", id: "slack-thread:q-decision", chatId: "chat-q-decision", sessionKey: "agent:main:q:decision" },
      { key: "default", ask: "Which one?" },
    );
    // a thread whose only wait is its own background task
    session("agent:main:q:task", "q-task");
    recordSessionEvent({
      sessionKey: "agent:main:q:task",
      eventType: "background_task.started",
      eventGroup: "runtime",
      timestamp: NOW - 1_000,
      payloadJson: { taskId: "task-q-1" },
    } as never);
    // review and CI waits
    session("agent:main:q:review", "q-review");
    openHandoff({
      childSessionKey: "agent:main:q:review",
      parentSessionKey: "agent:main:q:parent",
      kind: "review",
      ref: "a".repeat(40),
      now: NOW - 2_000,
    });
    session("agent:main:q:ci", "q-ci");
    dbCreateTrigger({
      name: "gh-follow:filipexyz/ravi#9999",
      topic: "ravi.watch.github.>",
      message: "ci",
      replySession: "agent:main:q:ci",
    } as never);
    // a private bridge conversation with a wait and a saved request: never listed
    const bridgeKey = `agent:main:console:${BRIDGE_UUID}`;
    session(bridgeKey, `console-${BRIDGE_UUID}`);
    openHandoff({ childSessionKey: bridgeKey, parentSessionKey: "agent:main:q:parent", kind: "review", now: NOW });

    const result = await readSessionQueue({
      now: NOW,
      live: {
        live: live([
          {
            sessionName: "q-running",
            busy: true,
            activity: "turn",
            toolName: null,
            toolSince: null,
            heldMessages: 0,
            heldSince: null,
            lastActivity: NOW,
          },
        ]),
        liveError: null,
      },
    });
    const states = byName(result.states);

    expect(result.coverage).toEqual({ retained: { status: "ok", error: null }, waits: { status: "ok", error: null } });
    expect(states.get("q-running")).toMatchObject({ state: "running", activity: "running" });
    // The renamed session's request is attributed to its current name, never to the old one.
    expect(states.get("q-new-name")?.requests.saved).toMatchObject({ eligible: 1, position: 1 });
    expect(states.has("q-old-name")).toBe(false);
    expect(states.get("q-decision")).toMatchObject({ state: "waiting", reason: "decision" });
    expect(states.get("q-task")).toMatchObject({ state: "waiting", reason: "task" });
    expect(states.get("q-review")).toMatchObject({ state: "waiting", reason: "review" });
    expect(states.get("q-ci")).toMatchObject({
      state: "waiting",
      reason: "ci",
      waiting: { ref: "filipexyz/ravi#9999" },
    });
    expect([...states.keys()].some((name) => name.includes(BRIDGE_UUID))).toBe(false);
  });

  it("an inbox missing one index is reported unavailable and the read creates nothing", () => {
    // The previous case created the inbox; drop one of its indexes.
    const indexExists = () =>
      (
        getDb()
          .prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'index' AND name = 'idx_inbox_items_snoozed'")
          .get() as { n: number }
      ).n;
    expect(indexExists()).toBe(1);
    getDb().exec("DROP INDEX idx_inbox_items_snoozed");
    const read = readRetainedStartsForQueue(NOW);
    expect(read.coverage.status).toBe("unavailable");
    expect(read.items).toEqual([]);
    expect(indexExists()).toBe(0);
  });
});

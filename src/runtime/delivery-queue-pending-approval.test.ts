import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createApprovalRequest, expireApprovalRequest, getApprovalRequest } from "../approval/store.js";
import { dbCreateContext } from "../router/router-db.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import { shouldInterruptRuntimeForIncoming } from "./delivery-queue.js";
import type { RuntimeHostStreamingSession } from "./host-session.js";
import type { RuntimeSessionHandle } from "./types.js";

let stateDir: string | null = null;

function makeRuntimeSession(): RuntimeSessionHandle {
  return {
    provider: "claude",
    events: (async function* () {})(),
    interrupt: async () => {},
  };
}

function makeTurn(contextKey: string | undefined): RuntimeHostStreamingSession {
  return {
    sessionKey: "agent:main:main",
    agentId: "main",
    queryHandle: makeRuntimeSession(),
    starting: false,
    abortController: new AbortController(),
    pushMessage: null,
    pendingWake: false,
    pendingMessages: [],
    currentModel: "opus",
    toolRunning: false,
    lastActivity: Date.now(),
    done: false,
    interrupted: false,
    turnActive: true,
    compacting: false,
    onTurnComplete: null,
    currentToolSafety: null,
    pendingAbort: false,
    currentRuntimeContextKey: contextKey,
  };
}

function turnContext(id: string): string {
  const key = `rctx-${id}`;
  dbCreateContext({
    contextId: id,
    contextKey: key,
    kind: "turn-runtime",
    sessionName: "main",
    capabilities: [],
    createdAt: Date.now(),
  });
  return key;
}

function pendingApproval(id: string, callerContextId: string, expiresAt = Date.now() + 5 * 60_000) {
  createApprovalRequest({
    id,
    type: "permission",
    channel: "slack",
    accountId: "ravi-slack",
    chatId: "D0C8BEV8QUR",
    sessionName: "main",
    agentId: "main",
    callerContextId,
    createdAt: Date.now(),
    expiresAt,
  });
}

describe("a new message while the turn waits on a person's approval", () => {
  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-delivery-pending-approval-");
  });

  afterEach(async () => {
    if (stateDir) await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  it("queues behind the turn instead of superseding it, so the card stays clickable", () => {
    const key = turnContext("ctx_turn_waiting");
    pendingApproval("apr-open", "ctx_turn_waiting");

    expect(shouldInterruptRuntimeForIncoming("main", makeTurn(key), "after_tool")).toEqual({
      interrupt: false,
      reason: "pending_approval",
    });
    expect(getApprovalRequest("apr-open")?.status).toBe("pending");
  });

  it("still lets an explicit stop cut the turn", () => {
    const key = turnContext("ctx_turn_stop");
    pendingApproval("apr-stop", "ctx_turn_stop");

    expect(shouldInterruptRuntimeForIncoming("main", makeTurn(key), "immediate_interrupt")).toEqual({
      interrupt: true,
      reason: "response",
    });
  });

  it("interrupts as before once the request was decided or expired", () => {
    const key = turnContext("ctx_turn_done");
    pendingApproval("apr-done", "ctx_turn_done");
    expireApprovalRequest("apr-done", Date.now());

    expect(shouldInterruptRuntimeForIncoming("main", makeTurn(key), "after_tool")).toEqual({
      interrupt: true,
      reason: "response",
    });
  });

  it("ignores a request that belongs to another turn's credential", () => {
    turnContext("ctx_other_turn");
    pendingApproval("apr-other", "ctx_other_turn");
    const key = turnContext("ctx_this_turn");

    expect(shouldInterruptRuntimeForIncoming("main", makeTurn(key), "after_tool")).toEqual({
      interrupt: true,
      reason: "response",
    });
  });

  it("ignores a request past its deadline that the sweeper has not closed yet", () => {
    const key = turnContext("ctx_turn_late");
    pendingApproval("apr-late", "ctx_turn_late", Date.now() - 1);

    expect(shouldInterruptRuntimeForIncoming("main", makeTurn(key), "after_tool")).toEqual({
      interrupt: true,
      reason: "response",
    });
  });

  it("interrupts as before when the turn has no credential", () => {
    expect(shouldInterruptRuntimeForIncoming("main", makeTurn(undefined), "after_tool")).toEqual({
      interrupt: true,
      reason: "response",
    });
  });
});

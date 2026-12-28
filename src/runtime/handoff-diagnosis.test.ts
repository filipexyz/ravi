import { describe, expect, it } from "bun:test";
import type { ContextRecord } from "../router/router-db.js";
import { explainRelayHandoff } from "./handoff-diagnosis.js";
import { DELEGATED_REQUESTER_MAX_AGE_MS } from "./thread-requester.js";
import { buildChannelTurnOrigin, buildSessionRelayTurnOrigin } from "./turn-origin.js";

const PARENT = "agent:main:parent";
const THREAD = "agent:main:thread";

function ctx(contextId: string, sessionKey: string, metadata: Record<string, unknown> = {}, createdAt = 1_000) {
  return { contextId, sessionKey, agentId: "main", kind: "turn-runtime", metadata, createdAt } as ContextRecord;
}

describe("explainRelayHandoff", () => {
  const threadTurn = ctx("thread-first", THREAD, { humanRequest: {}, turnOrigin: {} });
  const source = ctx("thread-report", THREAD);
  const parentTurn = ctx("parent-turn", PARENT, {
    turnOrigin: buildSessionRelayTurnOrigin("inform", {
      agentId: "main",
      sessionKey: THREAD,
      contextId: source.contextId,
    }),
  });
  const origin = buildSessionRelayTurnOrigin("execute", {
    agentId: "main",
    sessionKey: PARENT,
    contextId: parentTurn.contextId,
  });
  const contexts = new Map(
    [source, parentTurn, threadTurn, ctx("origin", PARENT, {}, Number.NaN)].map((c) => [c.contextId, c]),
  );
  const deps = {
    getThread: () => ({ parentSessionKey: PARENT, parentAgentId: "main", humanRequestTurns: [threadTurn] }),
    getContextById: (id: string) => contexts.get(id) ?? null,
    resolveRequester: () => ({ caller: threadTurn, contactId: "c1", originContextId: "origin" }),
    isThreadChildOf: () => false,
    now: 2_000,
  };

  it.each([
    ["NaN", Number.NaN],
    ["empty text", ""],
    ["blank text", "   "],
    ["-Infinity text", "-Infinity"],
    ["-Infinity", Number.NEGATIVE_INFINITY],
    ["non-numeric text", "unreadable"],
    ["missing", undefined],
  ] as const)("an unreadable request age (%s) is not called expired: it says nothing", (_label, createdAt) => {
    contexts.set("origin", { ...ctx("origin", PARENT), createdAt } as unknown as ContextRecord);
    // Far enough from 0 that a blank read as 0 (or -Infinity) would look expired.
    const now = DELEGATED_REQUESTER_MAX_AGE_MS + 10_000;
    expect(
      explainRelayHandoff({ sessionKey: THREAD, turnOrigin: origin, relayAgentId: "main" }, { ...deps, now }),
    ).toBeNull();
  });

  it("a known request age over 72 hours expired; a known recent one names nothing", () => {
    contexts.set("origin", ctx("origin", PARENT, {}, 1_000));
    const at = (now: number) =>
      explainRelayHandoff({ sessionKey: THREAD, turnOrigin: origin, relayAgentId: "main" }, { ...deps, now });
    expect(at(1_000 + DELEGATED_REQUESTER_MAX_AGE_MS + 1)).toBe("requester_expired");
    expect(at(1_000 + DELEGATED_REQUESTER_MAX_AGE_MS)).toBeNull();
  });

  describe("each guard of the handoff names only what it proved", () => {
    const explain = (turnOrigin: unknown, sessionKey: string | null = THREAD) => {
      contexts.set("origin", ctx("origin", PARENT, {}, 1_000));
      return explainRelayHandoff({ sessionKey, turnOrigin, relayAgentId: "main" }, deps);
    };

    it("the unchanged handoff gets past every guard and names nothing", () => {
      expect(explain(origin)).toBeNull();
    });

    it("no session cannot confirm the origin", () => {
      expect(explain(origin, null)).toBe("origin_unconfirmed");
    });

    it("a turn that is not a work handoff is unproven", () => {
      const inform = buildSessionRelayTurnOrigin("inform", {
        agentId: "main",
        sessionKey: PARENT,
        contextId: parentTurn.contextId,
      });
      expect(explain(inform)).toBe("handoff_unproven");
    });

    it("a handoff by another agent is unproven", () => {
      const byOther = buildSessionRelayTurnOrigin("execute", {
        agentId: "other",
        sessionKey: PARENT,
        contextId: parentTurn.contextId,
      });
      expect(explain(byOther)).toBe("handoff_unproven");
    });

    it("a handoff whose caller turn belongs to another agent is unproven", () => {
      const otherCaller = { ...parentTurn, contextId: "parent-other-agent", agentId: "other" } as ContextRecord;
      contexts.set(otherCaller.contextId, otherCaller);
      const handoff = buildSessionRelayTurnOrigin("execute", {
        agentId: "main",
        sessionKey: PARENT,
        contextId: otherCaller.contextId,
      });
      expect(explain(handoff)).toBe("handoff_unproven");
    });
  });

  describe("when the origin row is gone by the time its age is read", () => {
    const now = 1_000 + DELEGATED_REQUESTER_MAX_AGE_MS + 60_000;
    const old = ctx("chain-hop", PARENT, {}, 1_000);
    const withRequester = (caller: ContextRecord, originContextId: string) =>
      explainRelayHandoff(
        { sessionKey: THREAD, turnOrigin: origin, relayAgentId: "main" },
        {
          ...deps,
          now,
          getContextById: (id: string) => (id === originContextId ? null : (contexts.get(id) ?? null)),
          resolveRequester: () => ({ caller, contactId: "c1", originContextId }),
        },
      );

    it("in a chain (person, intermediate hop, thread) the hop's age is not the request's: it names nothing", () => {
      expect(withRequester(old, "pruned-origin")).toBeNull();
    });

    it("with one hop the caller is the origin, and its known age still says expired", () => {
      expect(withRequester(old, old.contextId)).toBe("requester_expired");
    });
  });

  it("a cause from a session that is not a thread of the same parent is unproven, not a sibling", () => {
    const other = ctx("other-report", "agent:main:elsewhere");
    contexts.set(other.contextId, other);
    const parentFromOther = ctx("parent-other", PARENT, {
      turnOrigin: buildChannelTurnOrigin("session.return", { type: "agent", id: "main" }, other.contextId),
    });
    contexts.set(parentFromOther.contextId, parentFromOther);
    const handoff = buildSessionRelayTurnOrigin("execute", {
      agentId: "main",
      sessionKey: PARENT,
      contextId: parentFromOther.contextId,
    });
    expect(explainRelayHandoff({ sessionKey: THREAD, turnOrigin: handoff, relayAgentId: "main" }, deps)).toBe(
      "handoff_unproven",
    );
  });
});

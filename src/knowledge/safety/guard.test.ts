import { afterEach, describe, expect, it, spyOn } from "bun:test";

import { runWithContext } from "../../cli/context.js";
import { ContractError } from "../../cli/agent-contract.js";
import * as exposure from "./exposure.js";
import { assertKnowledgeAllowed } from "./guard.js";
import type { KnowledgeTurnVerdict } from "./turn.js";

const OPERATOR: KnowledgeTurnVerdict = {
  ok: true,
  turn: {
    audience: "operator",
    turnKey: null,
    sessionName: null,
    agentId: null,
    execContext: { v: 1, speaker: { kind: "terminal" }, conversation: "terminal" },
  },
};

const OPERATOR_IN_AGENT: KnowledgeTurnVerdict = {
  ok: true,
  turn: {
    audience: "operator",
    turnKey: "turn-1",
    sessionName: "main",
    agentId: "main",
    execContext: { v: 1, speaker: { kind: "terminal" }, conversation: "terminal" },
  },
};

function quietly<T>(run: () => T): T {
  return runWithContext({ suppressCliOutput: true }, run);
}

function thrown(run: () => unknown): ContractError {
  try {
    quietly(run);
  } catch (error) {
    if (error instanceof ContractError) return error;
    throw error;
  }
  throw new Error("expected a ContractError");
}

describe("assertKnowledgeAllowed", () => {
  const spies: Array<{ mockRestore(): void }> = [];
  afterEach(() => {
    for (const spy of spies.splice(0)) spy.mockRestore();
  });

  it("returns the operator turn", () => {
    expect(quietly(() => assertKnowledgeAllowed("knowledge.search", true, { classify: () => OPERATOR }))).toEqual({
      turn: OPERATOR.ok ? OPERATOR.turn : (null as never),
    });
  });

  it("never blocks the operator's turn because some agent is reachable from outside", () => {
    // Any read of the installation-wide exposure report would be an
    // installation-wide gate: the operator must not depend on other agents.
    let read = 0;
    const spy = spyOn(exposure, "inspectOutsideReachableExec").mockImplementation(() => {
      read += 1;
      return {
        ok: false,
        offenders: [{ agentId: "nba", profile: "full-access", reasons: ["instance wa-nba admits open DMs"] }],
        checkedAgents: 2,
      };
    });
    spies.push(spy);

    const allowed = quietly(() =>
      assertKnowledgeAllowed("knowledge.search", true, { classify: () => OPERATOR_IN_AGENT }),
    );

    expect(allowed.turn.agentId).toBe("main");
    expect(read).toBe(0);
  });

  it("does not need the exposure report to be readable", () => {
    const spy = spyOn(exposure, "inspectOutsideReachableExec").mockImplementation(() => {
      throw new Error("db locked");
    });
    spies.push(spy);

    expect(quietly(() => assertKnowledgeAllowed("knowledge.read", true, { classify: () => OPERATOR })).turn).toEqual(
      OPERATOR.ok ? OPERATOR.turn : (null as never),
    );
  });

  it("refuses a turn that is not the operator's with exit 3", () => {
    const error = thrown(() =>
      assertKnowledgeAllowed("knowledge.read", false, {
        classify: () => ({
          ok: false,
          code: "KNOWLEDGE_TURN_NOT_OPERATOR",
          reason: "group",
          actorPrincipal: "contact:c",
        }),
      }),
    );

    expect(error.code).toBe("KNOWLEDGE_TURN_NOT_OPERATOR");
    expect(error.exitCode).toBe(3);
    expect(error.details.refusal).toBe("group");
    expect(error.details.issues).toEqual([
      "Knowledge only answers the operator in their own direct chat or terminal. Tell the person to ask in private.",
    ]);
  });

  it("refuses an outsider's turn even when no agent is exposed", () => {
    const error = thrown(() =>
      assertKnowledgeAllowed("knowledge.search", true, {
        classify: () => ({
          ok: false,
          code: "KNOWLEDGE_TURN_NOT_OPERATOR",
          reason: "contact",
          actorPrincipal: "contact:outsider",
        }),
      }),
    );
    expect(error.code).toBe("KNOWLEDGE_TURN_NOT_OPERATOR");
    expect(error.details.refusal).toBe("contact");
  });
});

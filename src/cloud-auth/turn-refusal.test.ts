import { describe, expect, it } from "bun:test";
import {
  THREAD_INHERITANCE_MISSES,
  TurnRefusalError,
  turnRefusalCopy,
  turnRefusalDetails,
  type ThreadInheritanceMiss,
} from "./turn-refusal.js";

const ASK_IN_THREAD = "pede diretamente nesta thread";

const EXPECTED: Record<ThreadInheritanceMiss, { message: string; action: string }> = {
  not_thread: { message: "não é uma thread aberta", action: "na conversa dela com o agente" },
  not_parent_handoff: { message: "não veio da sessão-pai", action: ASK_IN_THREAD },
  sibling_thread: { message: "relato de outra thread", action: ASK_IN_THREAD },
  not_caused_by_thread: { message: "não foi um pedido de pessoa nem um relato desta thread", action: ASK_IN_THREAD },
  no_human_request: { message: "aberta por um agente ou por uma automação", action: ASK_IN_THREAD },
  requester_invalid: { message: "não pode mais ser usado", action: "pedido novo e direto da própria pessoa" },
  requester_expired: { message: "mais de 72 horas", action: ASK_IN_THREAD },
};

describe("agent relay refusal copy", () => {
  it.each(THREAD_INHERITANCE_MISSES.map((miss) => [miss] as const))(
    "%s names the missing proof and a step that changes the outcome",
    (handoff) => {
      const copy = turnRefusalCopy({ kind: "agent_relay", handoff }, "bases");
      expect(copy.message).toContain(EXPECTED[handoff].message);
      expect(copy.message).toContain("ler ou gravar no Bases");
      expect(copy.suggestedAction).toStartWith("não repita deste turno");
      expect(copy.suggestedAction).toContain(EXPECTED[handoff].action);
    },
  );

  it("each cause has its own copy", () => {
    const messages = new Set(
      THREAD_INHERITANCE_MISSES.map((handoff) => turnRefusalCopy({ kind: "agent_relay", handoff }, "access").message),
    );
    messages.add(turnRefusalCopy({ kind: "agent_relay" }, "access").message);
    expect(messages.size).toBe(THREAD_INHERITANCE_MISSES.length + 1);
  });

  it("a relay without a known cause keeps the generic copy, in Portuguese", () => {
    const copy = turnRefusalCopy({ kind: "agent_relay" }, "cloud-runs");
    expect(copy.message).toContain("repassa o pedido de outro agente");
    expect(copy.message).toContain("decidir uma execução na nuvem");
    expect(copy.suggestedAction).toStartWith("não repita deste turno");
  });

  it("the expired copy does not promise that asking again renews later handoffs", () => {
    const copy = turnRefusalCopy({ kind: "agent_relay", handoff: "requester_expired" }, "bases");
    expect(copy.suggestedAction).toContain("Repasses seguintes nesta thread continuam sem a pessoa");
  });

  it("the envelope carries the cause, and only for an agent relay", () => {
    expect(turnRefusalDetails({ kind: "agent_relay", handoff: "sibling_thread" })).toEqual({
      refusalReason: "agent_relay",
      handoff: "sibling_thread",
    });
    expect(turnRefusalDetails({ kind: "agent_relay" })).toEqual({ refusalReason: "agent_relay" });
    const error = new TurnRefusalError({ kind: "agent_relay", handoff: "no_human_request" }, "bases");
    expect(error.code).toBe("ACTOR_UNKNOWN");
    expect(error.details).toEqual({ refusalReason: "agent_relay", handoff: "no_human_request" });
    expect(error.suggestedAction).toContain(ASK_IN_THREAD);
  });
});

import { describe, expect, it } from "bun:test";
import {
  RELAY_HANDOFF_MISSES,
  TurnRefusalError,
  turnRefusalCopy,
  turnRefusalDetails,
  turnRefusalMessageWithNext,
  type RelayHandoffMiss,
} from "./turn-refusal.js";

const SAME_THREAD = "isso vale nesta mesma thread";

const EXPECTED: Record<RelayHandoffMiss, { message: string; action: string }> = {
  origin_unconfirmed: { message: "não conseguiu confirmar, neste canal", action: "na conversa dela com o agente" },
  sibling_thread: { message: "acionado por um evento de outra thread da mesma sessão-pai", action: SAME_THREAD },
  handoff_unproven: { message: "não encontrou a prova de que este repasse carrega o pedido", action: SAME_THREAD },
  no_inheritable_request: { message: "não encontrou nesta thread um pedido verificado", action: SAME_THREAD },
  requester_invalid: {
    message: "O Ravi não conseguiu confirmar o pedido de pessoa que este repasse herdaria",
    action: "se ela puder ser representada",
  },
  requester_expired: {
    message: "O pedido tem mais de 72 horas e este retorno automático já não pode herdá-lo",
    action: "para esta mesma thread",
  },
};

/** Claims the classification cannot verify, which no copy may make. */
const UNVERIFIED_CLAIMS = [
  "aberta por um agente",
  "automação abriu",
  "não veio da sessão-pai",
  "não é uma thread",
  "revisor",
  "continuam sem a pessoa",
  "foi retirado",
  "não vale mais",
  "trabalho repassado por 72 horas",
  "o encaminhamento expira",
];

describe("agent relay refusal copy", () => {
  it.each(RELAY_HANDOFF_MISSES.map((miss) => [miss] as const))(
    "%s names the missing evidence and a step that changes the outcome",
    (handoff) => {
      const copy = turnRefusalCopy({ kind: "agent_relay", handoff }, "bases");
      expect(copy.message).toContain(EXPECTED[handoff].message);
      expect(copy.message).toContain("ler ou gravar no Bases");
      expect(copy.suggestedAction).toStartWith("não repita deste turno");
      expect(copy.suggestedAction).toContain(EXPECTED[handoff].action);
      for (const claim of UNVERIFIED_CLAIMS) {
        expect(`${copy.message} ${copy.suggestedAction}`).not.toContain(claim);
      }
    },
  );

  it("each cause has its own copy", () => {
    const messages = new Set(
      RELAY_HANDOFF_MISSES.map((handoff) => turnRefusalCopy({ kind: "agent_relay", handoff }, "access").message),
    );
    messages.add(turnRefusalCopy({ kind: "agent_relay" }, "access").message);
    expect(messages.size).toBe(RELAY_HANDOFF_MISSES.length + 1);
  });

  it("a relay without a known cause keeps the generic copy, in Portuguese", () => {
    const copy = turnRefusalCopy({ kind: "agent_relay" }, "cloud-runs");
    expect(copy.message).toContain("repassa o pedido de outro agente");
    expect(copy.message).toContain("decidir uma execução na nuvem");
    expect(copy.suggestedAction).toStartWith("não repita deste turno");
  });

  it("the expired copy treats another thread as an option, not an obligation", () => {
    const copy = turnRefusalCopy({ kind: "agent_relay", handoff: "requester_expired" }, "bases");
    expect(copy.suggestedAction).toContain("retornos automáticos que dependem do pedido antigo continuam vencidos");
    expect(copy.suggestedAction).toContain("abrir outra thread a partir do novo pedido é uma opção");
  });

  it("the text output of an agent relay introduces the next step in Portuguese", () => {
    expect(turnRefusalMessageWithNext({ kind: "agent_relay", handoff: "handoff_unproven" }, "access")).toContain(
      " Próximo passo: não repita",
    );
    expect(turnRefusalMessageWithNext({ kind: "ended" }, "access")).toContain(" Next: ");
  });

  it("the envelope carries the cause, and only for an agent relay", () => {
    expect(turnRefusalDetails({ kind: "agent_relay", handoff: "sibling_thread" })).toEqual({
      refusalReason: "agent_relay",
      handoff: "sibling_thread",
    });
    expect(turnRefusalDetails({ kind: "agent_relay" })).toEqual({ refusalReason: "agent_relay" });
    const error = new TurnRefusalError({ kind: "agent_relay", handoff: "no_inheritable_request" }, "bases");
    expect(error.code).toBe("ACTOR_UNKNOWN");
    expect(error.details).toEqual({ refusalReason: "agent_relay", handoff: "no_inheritable_request" });
    expect(error.suggestedAction).toContain(SAME_THREAD);
  });
});

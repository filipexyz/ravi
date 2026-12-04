import { describe, expect, it } from "bun:test";
import { describeThreadOutcomeForPeople } from "./outcome.js";

describe("the failed thread turn, told to people", () => {
  it("names the cause in plain words, the restarts, that nothing ran, and how to retry", () => {
    const text = describeThreadOutcomeForPeople({
      reason: "failed",
      cause: "runtime_event_loop_closed",
      restartAttempts: 2,
      mayHaveRun: false,
    });
    expect(text.split("\n")).toEqual([
      "⚠️ Esta thread parou: o processo do modelo fechou antes de responder.",
      "A recuperação automática tentou de novo 2 vez(es) e desistiu.",
      "Nenhuma ferramenta chegou a iniciar.",
      "Para tentar de novo, responda nesta thread. O responsável já foi avisado.",
      "(código: runtime_event_loop_closed)",
    ]);
  });

  it("reads a deferred abort as its base cause", () => {
    expect(
      describeThreadOutcomeForPeople({
        reason: "failed",
        cause: "provider_transport_failure_deferred",
        mayHaveRun: false,
      }),
    ).toContain("a conexão com o provedor do modelo caiu");
  });

  it("falls back to a generic sentence for a cause without one, and says nothing about restarts it never tried", () => {
    const text = describeThreadOutcomeForPeople({ reason: "failed", cause: "something_new", mayHaveRun: false });
    expect(text).toContain("o provedor do modelo encerrou o turno sem resposta");
    expect(text).not.toContain("recuperação");
    expect(text).toContain("(código: something_new)");
  });

  it("says the runtime gave up when it did not count the restarts", () => {
    expect(
      describeThreadOutcomeForPeople({ reason: "failed", cause: null, restartAttempts: null, mayHaveRun: false }),
    ).toContain("A recuperação automática desistiu.");
  });

  it("warns that part of the work may have run when a tool started", () => {
    const text = describeThreadOutcomeForPeople({ reason: "failed", cause: null, mayHaveRun: true });
    expect(text).toContain("Parte do trabalho pode ter rodado");
    expect(text).not.toContain("Nenhuma ferramenta chegou a iniciar.");
    expect(text).not.toContain("código");
  });

  it("tells a lost owner and an unanswered turn apart", () => {
    expect(describeThreadOutcomeForPeople({ reason: "owner_lost", cause: null, mayHaveRun: false })).toContain(
      "o turno perdeu o dono",
    );
    expect(describeThreadOutcomeForPeople({ reason: "no_reply", cause: null, mayHaveRun: false })).toContain(
      "Este turno terminou sem resposta.",
    );
  });

  it("never prints a cause that is not a short identifier", () => {
    const text = describeThreadOutcomeForPeople({
      reason: "failed",
      cause: "Error: token sk-live-123 rejected by https://api",
      mayHaveRun: false,
    });
    expect(text).not.toContain("sk-live");
    expect(text).not.toContain("código");
  });
});

import { describe, expect, test } from "bun:test";
import type { ArtifactRecord } from "../artifacts/store.js";
import { ImageProviderError } from "./errors.js";
import { type ImageFailureEffects, recordImageFailure } from "./failure-record.js";

function setup() {
  const calls = { patches: [] as unknown[], events: [] as unknown[], notices: [] as string[], actors: [] as unknown[] };
  const effects: ImageFailureEffects = {
    updateArtifact: (id, patch, options) => {
      calls.patches.push(patch);
      calls.actors.push(options.actor);
      return { id } as ArtifactRecord;
    },
    appendArtifactEvent: (_id, event) => {
      calls.events.push(event);
    },
    notifyOwnerSession: (_artifact, _status, message) => {
      calls.notices.push(message);
    },
  };
  return { calls, effects };
}

const billing = () =>
  new ImageProviderError({
    kind: "billing",
    provider: "openai",
    status: 400,
    providerMessage: "Billing hard limit has been reached.",
  });

describe("recordImageFailure", () => {
  test("a typed failure stores its facts on the artifact and the event, and tells the owner session in the worker", () => {
    const { calls, effects } = setup();
    recordImageFailure({
      artifactId: "art_1",
      error: billing(),
      startedAt: 1_000,
      now: 4_000,
      actor: "agent-1",
      asyncWorker: true,
      effects,
    });
    const patch = calls.patches[0] as Record<string, any>;
    expect(patch.status).toBe("failed");
    expect(patch.summary).toContain("(billing)");
    expect(patch.durationMs).toBe(3_000);
    expect(patch.metadata.errorDetails).toEqual({ kind: "billing", retryable: false, mayHaveRun: false, status: 400 });
    expect(patch.output.errorDetails.kind).toBe("billing");
    expect((calls.events[0] as Record<string, any>).payload.errorDetails.retryable).toBe(false);
    expect(calls.actors[0]).toBe("agent-1");
    expect(calls.notices.length).toBe(1);
    expect(calls.notices[0]).toContain("Não consegui gerar a imagem");
    expect(calls.notices[0]).toContain("[agente:");
    expect(calls.notices[0]).toContain("repetir: não");
  });

  test("outside the worker nobody is notified", () => {
    const { calls, effects } = setup();
    recordImageFailure({ artifactId: "art_1", error: billing(), startedAt: 0, asyncWorker: false, effects });
    expect(calls.notices).toEqual([]);
    expect(calls.patches.length).toBe(1);
  });

  test("an untyped failure has no typed details and its text is redacted for the notice", () => {
    const { calls, effects } = setup();
    const secret = ["sk", "proj", "FIXTUREKEY1234567890abcdef"].join("-");
    recordImageFailure({
      artifactId: "art_1",
      error: new Error(`custom failure ${secret}`),
      startedAt: 0,
      asyncWorker: true,
      effects,
    });
    const patch = calls.patches[0] as Record<string, any>;
    expect(patch.metadata.errorDetails).toBeUndefined();
    expect(JSON.stringify(calls)).not.toContain("FIXTUREKEY1234567890abcdef");
    expect(calls.notices[0]).toContain("custom failure");
  });
});

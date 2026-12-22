import { describe, expect, it } from "bun:test";
import {
  MAX_SILENT_TURN_REPLAYS,
  decideSilentTurnReplay,
  describeSilentTurnReplayRefusal,
  isModelOutputEvent,
  resolveProviderTurnInactivityDeadline,
} from "./turn-liveness.js";
import type { RuntimeTurnLivenessCapabilities } from "./types.js";

const PI_LIVENESS: RuntimeTurnLivenessCapabilities = {
  firstOutputTimeoutMs: 180_000,
  toolGate: "durable_before_execute",
};
const IDLE = 900_000;
const CLEAN_ATTEMPT = {
  startedTool: false,
  materializedOutput: false,
  inputMutated: false,
  durableBinding: "active" as const,
};

describe("resolveProviderTurnInactivityDeadline", () => {
  it("gives a provider with a liveness contract its first-output window before any output", () => {
    expect(
      resolveProviderTurnInactivityDeadline({ liveness: PI_LIVENESS, modelOutputSeen: false, idleTimeoutMs: IDLE }),
    ).toEqual({ timeoutMs: 180_000, phase: "first_output" });
  });

  it("returns to the idle window once the model produced output", () => {
    expect(
      resolveProviderTurnInactivityDeadline({ liveness: PI_LIVENESS, modelOutputSeen: true, idleTimeoutMs: IDLE }),
    ).toEqual({ timeoutMs: IDLE, phase: "idle" });
  });

  it("keeps the idle window for providers without a contract", () => {
    expect(resolveProviderTurnInactivityDeadline({ modelOutputSeen: false, idleTimeoutMs: IDLE })).toEqual({
      timeoutMs: IDLE,
      phase: "idle",
    });
  });

  it("keeps the idle window while a permission card waits on a person", () => {
    expect(
      resolveProviderTurnInactivityDeadline({
        liveness: PI_LIVENESS,
        modelOutputSeen: false,
        awaitingApproval: true,
        idleTimeoutMs: IDLE,
      }),
    ).toEqual({ timeoutMs: IDLE, phase: "idle" });
  });

  it("never lengthens the idle window", () => {
    expect(
      resolveProviderTurnInactivityDeadline({
        liveness: { ...PI_LIVENESS, firstOutputTimeoutMs: 2 * IDLE },
        modelOutputSeen: false,
        idleTimeoutMs: IDLE,
      }),
    ).toEqual({ timeoutMs: IDLE, phase: "idle" });
  });
});

describe("isModelOutputEvent", () => {
  it("counts text, tools and thinking activity, not runtime status", () => {
    for (const type of ["text.delta", "assistant.message", "provider.activity", "tool.started", "tool.completed"]) {
      expect(isModelOutputEvent({ type } as never)).toBe(true);
    }
    for (const type of ["status", "provider.raw", "turn.started", "item.started"]) {
      expect(isModelOutputEvent({ type } as never)).toBe(false);
    }
  });
});

describe("decideSilentTurnReplay", () => {
  const decide = (overrides: Partial<Parameters<typeof decideSilentTurnReplay>[0]> = {}) =>
    decideSilentTurnReplay({
      liveness: PI_LIVENESS,
      safety: CLEAN_ATTEMPT,
      volatileToolStarted: false,
      volatileInputMutated: false,
      priorReplays: 0,
      ...overrides,
    });

  it("re-runs a turn whose durable attempt proves no tool, no output and no input change", () => {
    expect(decide()).toEqual({ replay: true, reason: "no_effect_proven" });
  });

  it("refuses without a durable pre-tool gate (Codex, Claude without the contract)", () => {
    expect(decide({ liveness: undefined })).toEqual({ replay: false, reason: "provider_without_durable_tool_gate" });
  });

  it("refuses without an active durable attempt", () => {
    for (const durableBinding of ["none", "missing", "terminal"] as const) {
      expect(decide({ safety: { ...CLEAN_ATTEMPT, durableBinding } }).reason).toBe("no_durable_attempt");
    }
  });

  it("refuses once a tool was allowed, durably or in memory", () => {
    expect(decide({ safety: { ...CLEAN_ATTEMPT, startedTool: true } }).reason).toBe("tool_started");
    expect(decide({ volatileToolStarted: true }).reason).toBe("tool_started");
  });

  it("refuses after output was delivered or the input changed", () => {
    expect(decide({ safety: { ...CLEAN_ATTEMPT, materializedOutput: true } }).reason).toBe("output_materialized");
    expect(decide({ safety: { ...CLEAN_ATTEMPT, inputMutated: true } }).reason).toBe("input_mutated");
    expect(decide({ volatileInputMutated: true }).reason).toBe("input_mutated");
  });

  it("re-runs an input at most once", () => {
    expect(decide({ priorReplays: MAX_SILENT_TURN_REPLAYS }).reason).toBe("replay_budget_spent");
    expect(MAX_SILENT_TURN_REPLAYS).toBe(1);
  });

  it("explains every refusal instead of a generic 'not replay-safe'", () => {
    const reasons = [
      "provider_without_durable_tool_gate",
      "no_durable_attempt",
      "tool_started",
      "output_materialized",
      "input_mutated",
      "replay_budget_spent",
    ] as const;
    for (const reason of reasons) {
      expect(describeSilentTurnReplayRefusal(reason)).not.toContain("replay-safe");
    }
  });
});

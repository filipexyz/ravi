import type { RuntimeTurnReplaySafety } from "./host-session.js";
import type { RuntimeEvent, RuntimeTurnLivenessCapabilities } from "./types.js";

/** One silent re-run per input: a stream that dies twice on the same prompt is not a transient stall. */
export const MAX_SILENT_TURN_REPLAYS = 1;

/** Events that prove the model is producing this turn, as opposed to the runtime reporting it started. */
const MODEL_OUTPUT_EVENT_TYPES: ReadonlySet<RuntimeEvent["type"]> = new Set<RuntimeEvent["type"]>([
  "text.delta",
  "assistant.message",
  "provider.activity",
  "tool.started",
  "tool.completed",
  "turn.complete",
  "turn.failed",
]);

export function isModelOutputEvent(event: Pick<RuntimeEvent, "type">): boolean {
  return MODEL_OUTPUT_EVENT_TYPES.has(event.type);
}

export interface ProviderTurnInactivityDeadline {
  timeoutMs: number;
  phase: "first_output" | "idle";
}

/**
 * The watchdog window for the current turn. Before any model output, a provider that declares a
 * liveness contract gets its (shorter) first-output window; after output, the generic idle window.
 */
export function resolveProviderTurnInactivityDeadline(input: {
  liveness?: RuntimeTurnLivenessCapabilities;
  modelOutputSeen: boolean;
  /**
   * A permission card is waiting on a person. The model already asked for a tool (that is what the
   * card gates), so the silence is the person's, not a dead stream: keep the idle window.
   */
  awaitingApproval?: boolean;
  idleTimeoutMs: number;
}): ProviderTurnInactivityDeadline {
  const firstOutput = input.liveness?.firstOutputTimeoutMs;
  if (
    !input.modelOutputSeen &&
    input.awaitingApproval !== true &&
    typeof firstOutput === "number" &&
    firstOutput > 0 &&
    firstOutput < input.idleTimeoutMs
  ) {
    return { timeoutMs: firstOutput, phase: "first_output" };
  }
  return { timeoutMs: input.idleTimeoutMs, phase: "idle" };
}

export type SilentTurnReplayDecision =
  | { replay: true; reason: "no_effect_proven" }
  | {
      replay: false;
      reason:
        | "provider_without_durable_tool_gate"
        | "no_durable_attempt"
        | "tool_started"
        | "output_materialized"
        | "input_mutated"
        | "replay_budget_spent";
    };

/**
 * Whether a turn the watchdog killed may run again from the start. Only a provider whose every tool
 * passes a durable host gate can prove "no tool ran"; the proof is the active durable attempt with no
 * tool, output or input-mutation marker. Each input is re-run at most once.
 */
export function decideSilentTurnReplay(input: {
  liveness?: RuntimeTurnLivenessCapabilities;
  safety: Pick<RuntimeTurnReplaySafety, "startedTool" | "materializedOutput" | "inputMutated" | "durableBinding">;
  volatileToolStarted: boolean;
  volatileInputMutated: boolean;
  priorReplays: number;
}): SilentTurnReplayDecision {
  if (input.liveness?.toolGate !== "durable_before_execute") {
    return { replay: false, reason: "provider_without_durable_tool_gate" };
  }
  if (input.safety.durableBinding !== "active") return { replay: false, reason: "no_durable_attempt" };
  if (input.safety.startedTool || input.volatileToolStarted) return { replay: false, reason: "tool_started" };
  if (input.safety.materializedOutput) return { replay: false, reason: "output_materialized" };
  if (input.safety.inputMutated || input.volatileInputMutated) return { replay: false, reason: "input_mutated" };
  if (input.priorReplays >= MAX_SILENT_TURN_REPLAYS) return { replay: false, reason: "replay_budget_spent" };
  return { replay: true, reason: "no_effect_proven" };
}

/** Human-readable cause for the log line, instead of a generic "not replay-safe". */
export function describeSilentTurnReplayRefusal(reason: SilentTurnReplayDecision["reason"]): string {
  switch (reason) {
    case "no_effect_proven":
      return "turn left no effect and is re-run";
    case "provider_without_durable_tool_gate":
      return "provider has no durable pre-tool gate, so a missing tool marker does not prove no tool ran";
    case "no_durable_attempt":
      return "no active durable turn attempt to prove the turn left no effect";
    case "tool_started":
      return "a tool was allowed to run in this turn";
    case "output_materialized":
      return "this turn already delivered output";
    case "input_mutated":
      return "this turn's input was changed while it ran";
    case "replay_budget_spent":
      return "this input was already re-run once after a silent turn";
  }
}

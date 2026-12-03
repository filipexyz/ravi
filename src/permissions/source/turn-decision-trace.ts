import { recordRuntimeTraceEvent } from "../../session-trace/runtime-trace.js";
import type { ContextCapability } from "../../router/router-db.js";
import { capabilitySetHash, capabilitySources } from "./canonical.js";
import { breakGlassStateOf, type BreakGlassState } from "./show.js";

/**
 * What the trace keeps of the permission a turn ran with: the hash of its canonical capability set, where the
 * capabilities came from and whether break-glass was held, withheld or absent. Not the capability list: the hash is what
 * the parity replay and the shadow compare, and the list is rebuilt on demand (`ravi permissions show`). Written for
 * every turn from the first PR of the cleanup, so there is history to compare against when a flag turns on.
 */
export interface TurnPermissionDecisionSummary {
  readonly hash: string;
  readonly capabilityCount: number;
  readonly denyCount: number;
  readonly sources: readonly string[];
  readonly breakGlass: BreakGlassState;
  readonly authorityMode: string | null;
  readonly actorResolution: string | null;
}

export function summarizeTurnPermissionDecision(context: {
  capabilities: readonly ContextCapability[];
  metadata?: Record<string, unknown> | null;
}): TurnPermissionDecisionSummary {
  const granted = context.capabilities.filter((cap) => !cap.permission.startsWith("deny_"));
  const text = (value: unknown): string | null => (typeof value === "string" && value.length > 0 ? value : null);
  return {
    hash: capabilitySetHash(context.capabilities),
    capabilityCount: granted.length,
    denyCount: context.capabilities.length - granted.length,
    sources: capabilitySources(context.capabilities),
    breakGlass: breakGlassStateOf(context.capabilities),
    authorityMode: text(context.metadata?.authorityMode),
    actorResolution: text(context.metadata?.actorResolution),
  };
}

export const TURN_PERMISSION_DECISION_EVENT = "permissions.decision";

/** Never throws: a trace that cannot be written must not stop a turn (`recordRuntimeTraceEvent` is fail-safe). */
export function recordTurnPermissionDecisionTrace(input: {
  sessionKey: string;
  sessionName: string;
  agentId: string;
  runId: string;
  turnId: string;
  provider: string;
  model: string;
  summary: TurnPermissionDecisionSummary;
}): void {
  recordRuntimeTraceEvent({
    sessionKey: input.sessionKey,
    sessionName: input.sessionName,
    agentId: input.agentId,
    runId: input.runId,
    turnId: input.turnId,
    provider: input.provider,
    model: input.model,
    eventType: TURN_PERMISSION_DECISION_EVENT,
    eventGroup: "runtime",
    status: "ok",
    payloadJson: { ...input.summary, sources: [...input.summary.sources] },
  });
}

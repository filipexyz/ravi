import type { RuntimeMessageTarget } from "../../runtime/host-session.js";
import { recordSessionEvent } from "../../session-trace/session-trace-db.js";
import { logger } from "../../utils/logger.js";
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
  /** How the turn started (`human`, `cron`, `relay`…): the parity replay only compares direct person turns (`human`). */
  readonly turnOrigin: string | null;
  /**
   * The turn also carried the capabilities of the task it runs for (a task barrier on the session). That part of its
   * authority is built from the session, which the replay cannot rebuild from ids, so the replay leaves the turn out.
   */
  readonly taskSelf: boolean;
}

export function summarizeTurnPermissionDecision(
  context: {
    capabilities: readonly ContextCapability[];
    metadata?: Record<string, unknown> | null;
  },
  options: { origin?: string | null } = {},
): TurnPermissionDecisionSummary {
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
    turnOrigin: text(options.origin),
    taskSelf: text(context.metadata?.taskSelfTaskId) !== null,
  };
}

const log = logger.child("permissions:source");

export const TURN_PERMISSION_DECISION_EVENT = "permissions.decision";

/**
 * Never throws: a trace that cannot be written must not stop a turn. It writes through the session trace store itself
 * (not through the runtime trace helpers), so the event does not depend on a module another test replaces.
 */
export function recordTurnPermissionDecisionTrace(input: {
  sessionKey: string;
  sessionName: string;
  agentId: string;
  runId: string;
  turnId: string;
  provider: string;
  model: string;
  /** Who spoke and where: it puts the contact and the canonical chat on the event, which the replay reads. */
  source?: RuntimeMessageTarget | null;
  summary: TurnPermissionDecisionSummary;
}): void {
  try {
    const source = input.source;
    recordSessionEvent({
      sessionKey: input.sessionKey,
      sessionName: input.sessionName,
      agentId: input.agentId,
      runId: input.runId,
      turnId: input.turnId,
      eventType: TURN_PERMISSION_DECISION_EVENT,
      eventGroup: "runtime",
      status: "ok",
      sourceChannel: source?.channel,
      sourceAccountId: source?.accountId,
      sourceChatId: source?.chatId,
      sourceThreadId: source?.threadId,
      canonicalChatId: source?.canonicalChatId,
      actorType: source?.actorType,
      contactId: source?.contactId,
      actorAgentId: source?.actorAgentId,
      platformIdentityId: source?.platformIdentityId,
      provider: input.provider,
      model: input.model,
      payloadJson: { ...input.summary, sources: [...input.summary.sources] },
    });
  } catch (error) {
    log.warn("Could not write the permission decision of a turn to the trace", {
      sessionKey: input.sessionKey,
      turnId: input.turnId,
      error: String(error),
    });
  }
}

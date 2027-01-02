import { recordSessionEvent } from "../session-trace/session-trace-db.js";

/** Fixture for a reported loss with a matching unrestricted registration. */
export function recordUnrestrictedTaskReport(
  input: Parameters<typeof recordSessionEvent>[0] & { timestamp: number; payloadJson: Record<string, unknown> },
) {
  const { taskId, sessionCreatedAt, runId } = input.payloadJson;
  recordSessionEvent({
    ...input,
    timestamp: input.timestamp - 1,
    eventType: "background_task.started",
    payloadJson: {
      taskId,
      sessionCreatedAt,
      runId,
      ownerAgentId: input.agentId,
      automationRunId: null,
      origin: { turnAuthority: "unrestricted" },
    },
  });
  return recordSessionEvent(input);
}

import { isSessionPromptPublishTimeoutError } from "./session-stream.js";

/**
 * Outcome of a failed inbound publish. `not_queued` needs typed proof that the publish stopped before writing to
 * the stream (a connect, setup check or budget timeout before the first write). Anything else, including an error
 * of unknown origin, is `unconfirmed`: the prompt may be in the stream.
 */
export type InboundPromptFailure = "not_queued" | "unconfirmed";

export interface InboundPromptFailureRecord {
  outcome: InboundPromptFailure;
  /** Typed error code of the cause, when it has one in the expected shape. */
  code: string | null;
  /** Phase of a typed prompt-stream timeout (connect, infrastructure, budget, publish). */
  phase: string | null;
}

const CODE_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/;
const PHASES = new Set(["connect", "infrastructure", "budget", "publish"]);

/** Classify why an inbound prompt was not queued, from the error the publish threw. Never throws. */
export function classifyInboundPublishFailure(error: unknown): InboundPromptFailureRecord {
  if (isSessionPromptPublishTimeoutError(error)) {
    return {
      outcome: error.mayHaveRun ? "unconfirmed" : "not_queued",
      code: error.code,
      phase: PHASES.has(error.phase) ? error.phase : null,
    };
  }
  const raw = error instanceof Error ? (error as Error & { code?: unknown }).code : undefined;
  const code = typeof raw === "string" && CODE_PATTERN.test(raw) ? raw : null;
  return { outcome: "unconfirmed", code, phase: null };
}

/**
 * The fields written to the daemon log for a lost inbound prompt: an explicit, restricted projection (enum outcome,
 * validated code and phase, bounded ids) so the log keeps them, and nothing from the message itself.
 */
export function inboundPromptLossLogFields(input: {
  record: InboundPromptFailureRecord;
  sessionName: string;
  instanceId: string;
  eventId: string;
}): Record<string, string> {
  const fields: Record<string, string> = {
    outcome: input.record.outcome,
    sessionName: input.sessionName.slice(0, 200),
    instanceId: input.instanceId.slice(0, 200),
    eventId: input.eventId.slice(0, 200),
  };
  if (input.record.code) fields.code = input.record.code;
  if (input.record.phase) fields.phase = input.record.phase;
  return fields;
}

/** Where a lost inbound is recorded: the daemon log and the session trace. Injected so it can be tested directly. */
export interface InboundPromptLossSinks {
  log: { warn(message: string, data?: unknown): void; debug(message: string, data?: unknown): void };
  recordTrace: (input: {
    sessionName: string;
    payload: Record<string, unknown>;
    outcome: InboundPromptFailure;
    code: string | null;
    phase: string | null;
  }) => unknown;
}

/**
 * Record an inbound prompt that was not queued: a warn line with the restricted projection and a
 * `prompt.publish_failed` trace row. Never throws: a trace failure is logged at debug.
 */
export function recordInboundPromptLoss(
  sinks: InboundPromptLossSinks,
  input: {
    record: InboundPromptFailureRecord;
    sessionName: string;
    instanceId: string;
    eventId: string;
    payload: Record<string, unknown>;
  },
): void {
  sinks.log.warn(
    "Inbound prompt was not queued",
    inboundPromptLossLogFields({
      record: input.record,
      sessionName: input.sessionName,
      instanceId: input.instanceId,
      eventId: input.eventId,
    }),
  );
  try {
    sinks.recordTrace({
      sessionName: input.sessionName,
      payload: input.payload,
      outcome: input.record.outcome,
      code: input.record.code,
      phase: input.record.phase,
    });
  } catch (traceError) {
    sinks.log.debug("Failed to record prompt.publish_failed trace", {
      sessionName: input.sessionName,
      error: traceError,
    });
  }
}

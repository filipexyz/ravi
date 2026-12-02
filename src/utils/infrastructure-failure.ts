/**
 * Recognizes the infrastructure failures that used to reach agents as `UNHANDLED_ERROR`
 * ("<op> failed internally ... do not retry"). They were the most frequent unexplained
 * gateway failures in production (02/12/2026 inventory, E1/E2): a NATS request timeout
 * behind `sessions report`/`thread-send`, and a full disk behind SQLite writes.
 *
 * Each one has a known meaning, so it can say what happened, whether the effect may have
 * run, and what to do. Detection walks the cause chain: the failure is usually wrapped by
 * the command that hit it.
 */
import { safeDiagnosticField } from "../../packages/ravi-os-sdk/src/diagnostic-redactor.js";

export type InfrastructureFailureKind = "disk_full" | "bus_timeout" | "bus_unavailable";

export interface InfrastructureFailure {
  kind: InfrastructureFailureKind;
  /** The low-level code that identified it (`TIMEOUT`, `503`, `SQLITE_FULL`, `ENOSPC`, ...). */
  sourceCode: string;
  /**
   * Whether the effect may already have happened. A request that timed out may have been
   * delivered and handled; a request nobody received was not.
   */
  mayHaveRun: boolean;
}

const MAX_CAUSE_DEPTH = 8;

/** nats.js v2 `ErrorCode` values (`NatsError.code`) that mean the internal bus did not answer in time. */
const BUS_TIMEOUT_CODES = new Set(["TIMEOUT", "408"]);
/** The bus refused or lost the request: nobody received it (503 = no responders), or the link dropped. */
const BUS_NOT_DELIVERED_CODES = new Set(["503", "CONNECTION_REFUSED", "CONNECTION_TIMEOUT"]);
/** The link dropped after the request may have gone out. */
const BUS_DROPPED_CODES = new Set(["CONNECTION_CLOSED", "CONNECTION_DRAINING", "DISCONNECT"]);

const DISK_FULL_MESSAGE = /\b(?:database or disk is full|SQLITE_FULL|no space left on device|ENOSPC)\b/i;

/** A throwing getter on a foreign error object reads as an absent field. */
const field = safeDiagnosticField;

function isNatsError(value: unknown): boolean {
  return field(value, "name") === "NatsError" && typeof field(value, "code") === "string";
}

export function classifyInfrastructureFailure(error: unknown): InfrastructureFailure | null {
  let current: unknown = error;
  const seen = new Set<unknown>();
  for (let depth = 0; depth < MAX_CAUSE_DEPTH && current !== null && current !== undefined; depth += 1) {
    if (seen.has(current)) break;
    seen.add(current);
    const code = field(current, "code");
    const message = field(current, "message");
    if (
      (typeof code === "string" && (code === "SQLITE_FULL" || code === "ENOSPC")) ||
      (typeof message === "string" && DISK_FULL_MESSAGE.test(message))
    ) {
      const sourceCode =
        code === "SQLITE_FULL" || code === "ENOSPC"
          ? code
          : typeof message === "string" && /\b(?:ENOSPC|no space left on device)\b/i.test(message)
            ? "ENOSPC"
            : "SQLITE_FULL";
      return { kind: "disk_full", sourceCode, mayHaveRun: true };
    }
    if (isNatsError(current) && typeof code === "string") {
      if (BUS_TIMEOUT_CODES.has(code)) return { kind: "bus_timeout", sourceCode: code, mayHaveRun: true };
      if (BUS_NOT_DELIVERED_CODES.has(code)) return { kind: "bus_unavailable", sourceCode: code, mayHaveRun: false };
      if (BUS_DROPPED_CODES.has(code)) return { kind: "bus_unavailable", sourceCode: code, mayHaveRun: true };
    }
    current = field(current, "cause") ?? field(current, "chainedError");
  }
  return null;
}

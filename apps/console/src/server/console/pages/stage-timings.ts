// Per-stage wall time of one Pages publication, for the production question "where do the ~30 s go?". A publication
// runs inside `runTimed`; the stages inside it call `timed(name, fn)`, which adds the time of `fn` to the stage of that
// name (nothing happens outside a `runTimed`, so a stage never needs the clock passed down). Stage names with a dot
// (`release.copy_routes`) are inside the stage before the dot's phase (`persist_release`); a name can repeat and then
// adds up. The numbers carry no content: names and milliseconds only, and the request id is logged as `requestRef` (see `safeRequestRef`). They are logged as one structured line and
// returned to the caller as `timingsMs`.

import { createHash } from "node:crypto";

import { withoutStatementParams } from "@/lib/statement-params";
import { AsyncLocalStorage } from "node:async_hooks";

export type StageTimingsMs = Record<string, number>;

type Clock = { startedAt: number; stages: Map<string, number> };

const current = new AsyncLocalStorage<Clock>();

const round = (value: number) => Math.round(value * 10) / 10;

const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The request id is the caller's own header when it sends one (`requestIdFrom`), so it is free text; only the text outside
 * the UUID shape is replaced (a UUID the caller sends is kept). A UUID-shaped
 * value (what the server generates) is kept for correlation; anything else is replaced by a short irreversible digest,
 * so a caller can never put its own text in this log, on success or on failure. A caller that sends a UUID gets that
 * UUID back in the log (format does not prove origin; spec exception). The digest has no salt: it correlates, it does
 * not hide a guessable id from a reader of the log.
 */
export function safeRequestRef(requestId: string): string {
  if (UUID_SHAPE.test(requestId)) return requestId.toLowerCase();
  return `sha256:${createHash("sha256").update(requestId).digest("hex").slice(0, 12)}`;
}

export { withoutStatementParams };

/** One line for a warning about a failure: name and message without a statement's parameters, never the object. */
export function safeErrorSummary(error: unknown): string {
  if (!(error instanceof Error)) return "unknown";
  return `${error.name}: ${withoutStatementParams(error.message)}`.slice(0, 500);
}

export function timed<T>(stage: string, run: () => Promise<T>): Promise<T> {
  const clock = current.getStore();
  if (!clock) return run();
  const startedAt = performance.now();
  const record = () => clock.stages.set(stage, (clock.stages.get(stage) ?? 0) + (performance.now() - startedAt));
  return run().then(
    (value) => {
      record();
      return value;
    },
    (error: unknown) => {
      record();
      throw error;
    },
  );
}

function snapshot(clock: Clock): StageTimingsMs {
  const stages: StageTimingsMs = {};
  for (const [stage, ms] of clock.stages) stages[stage] = round(ms);
  stages.total = round(performance.now() - clock.startedAt);
  return stages;
}

/**
 * Runs one publication with a clock, logs one line (`Ravi Pages publish timings`, outcome `ok` or `failed`) and returns
 * the value with the timings. A failure is logged and rethrown unchanged.
 */
export async function runTimed<T>(
  operation: string,
  requestId: string,
  run: () => Promise<T>,
  describe: (value: T) => Record<string, string | number | boolean | null> = () => ({}),
): Promise<{ value: T; timingsMs: StageTimingsMs }> {
  const clock: Clock = { startedAt: performance.now(), stages: new Map() };
  try {
    const value = await current.run(clock, run);
    const timingsMs = snapshot(clock);
    console.info("Ravi Pages publish timings", { operation, requestRef: safeRequestRef(requestId), outcome: "ok", ...describe(value), timingsMs });
    return { value, timingsMs };
  } catch (error) {
    console.info("Ravi Pages publish timings", { operation, requestRef: safeRequestRef(requestId), outcome: "failed", timingsMs: snapshot(clock) });
    throw error;
  }
}

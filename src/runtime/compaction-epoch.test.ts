import { describe, expect, it } from "bun:test";
import { appHookContinuityOf, countCompactionEntry } from "./compaction-epoch.js";

describe("compaction epoch of a live runtime", () => {
  it("counts the entry into compaction once, however many times the provider repeats the status", () => {
    const live: { compactionEpoch?: number } = {};
    const status = (value: string) => ({ type: "status", status: value });
    countCompactionEntry(live, status("thinking"), false);
    expect(live.compactionEpoch).toBeUndefined();
    countCompactionEntry(live, status("compacting"), false);
    expect(live.compactionEpoch).toBe(1);
    countCompactionEntry(live, status("compacting"), true);
    countCompactionEntry(live, status("compacting"), true);
    expect(live.compactionEpoch).toBe(1);
    countCompactionEntry(live, status("idle"), true);
    countCompactionEntry(live, status("compacting"), false);
    expect(live.compactionEpoch).toBe(2);
  });

  it("ignores events that are not a status", () => {
    const live: { compactionEpoch?: number } = {};
    countCompactionEntry(live, { type: "text", status: "compacting" }, false);
    expect(live.compactionEpoch).toBeUndefined();
  });

  it("reads the live runtime's identity and compactions, and nothing when there is no live runtime", () => {
    expect(appHookContinuityOf(undefined)).toBeNull();
    expect(appHookContinuityOf({ done: true, traceRunId: "run-1", compactionEpoch: 2 })).toBeNull();
    expect(appHookContinuityOf({ done: false })).toBeNull();
    expect(appHookContinuityOf({ done: false, traceRunId: "run-1" })).toEqual({ runKey: "run-1", compactionEpoch: 0 });
    expect(appHookContinuityOf({ done: false, traceRunId: "run-1", compactionEpoch: 3 })).toEqual({
      runKey: "run-1",
      compactionEpoch: 3,
    });
  });
});

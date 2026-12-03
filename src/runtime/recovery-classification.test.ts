import { describe, expect, it } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  classifyAbortRecovery,
  RUNTIME_RECOVERY_RESTART_LIMITS,
  RUNTIME_STOPPED_ON_PURPOSE_ABORT_REASONS,
  RUNTIME_UNRECOVERED_ABORT_REASONS,
} from "./recovery-classification.js";

describe("classifyAbortRecovery", () => {
  it("reads every reason the runtime restarts from the table the dispatcher uses", () => {
    const reasons = Object.keys(RUNTIME_RECOVERY_RESTART_LIMITS);
    expect(reasons.length).toBeGreaterThan(0);
    for (const reason of reasons) expect(classifyAbortRecovery(reason)).toBe("restarts");
  });

  it("reads a missing reason, and a reason the table does not know, as unknown: quiet, never a failure", () => {
    for (const reason of [null, undefined, "", "some_new_reason", "_deferred"]) {
      expect(classifyAbortRecovery(reason)).toBe("unknown");
    }
  });

  it("treats every stop on purpose as stopped, including any explicit_abort variant", () => {
    for (const reason of [
      "user_interrupt",
      "nats_abort_request",
      "task_terminal_release",
      "channel_runtime_interrupt",
      "cli_session_reset",
      "slash_reset",
      "voice_cancel_turn",
      "turn_authority_reduced",
      "explicit_abort_by_parent",
    ]) {
      expect(classifyAbortRecovery(reason)).toBe("stopped");
    }
  });

  it("reads a deferred abort by its base reason", () => {
    expect(classifyAbortRecovery("user_interrupt_deferred")).toBe("stopped");
    expect(classifyAbortRecovery("runtime_event_loop_closed_deferred")).toBe("restarts");
    expect(classifyAbortRecovery("provider_interrupted_deferred")).toBe("unrecovered");
  });

  it("calls only the provider ending the turn unrecovered", () => {
    expect([...RUNTIME_UNRECOVERED_ABORT_REASONS]).toEqual(["provider_interrupted"]);
    expect(classifyAbortRecovery("provider_interrupted")).toBe("unrecovered");
  });

  it("keeps the three tables apart: no reason is in two of them", () => {
    const stopped = [...RUNTIME_STOPPED_ON_PURPOSE_ABORT_REASONS];
    const restarts = Object.keys(RUNTIME_RECOVERY_RESTART_LIMITS);
    const unrecovered = [...RUNTIME_UNRECOVERED_ABORT_REASONS];
    for (const reason of stopped) {
      expect(restarts).not.toContain(reason);
      expect(unrecovered).not.toContain(reason);
    }
    for (const reason of unrecovered) expect(restarts).not.toContain(reason);
  });
});

// A stale entry says a reason exists that nothing sets, and the next reader trusts it.
describe("every classified reason is set by some producer in src/", () => {
  function sourceFiles(dir: string, out: string[] = []): string[] {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      const info = statSync(path);
      if (info.isDirectory()) sourceFiles(path, out);
      else if (name.endsWith(".ts") && !name.endsWith(".test.ts") && !path.endsWith("recovery-classification.ts"))
        out.push(path);
    }
    return out;
  }
  const corpus = sourceFiles(join(import.meta.dir, "..")).map((file) => readFileSync(file, "utf8"));
  const produced = (reason: string) =>
    corpus.some((text) => text.includes(`"${reason}"`) || text.includes(`'${reason}'`));

  // Assembled or matched by prefix rather than written whole, or recorded by an older runtime whose turns are
  // still in the trace (kept so those old turns stay quiet).
  const notWrittenWhole = new Set(["explicit_abort", "deferred_abort", "user_interrupt"]);
  it("stop and unrecovered reasons exist in the code (the restart table is the producer list itself)", () => {
    const all = [...RUNTIME_STOPPED_ON_PURPOSE_ABORT_REASONS, ...RUNTIME_UNRECOVERED_ABORT_REASONS].filter(
      (reason) => !notWrittenWhole.has(reason),
    );
    const stale = all.filter((reason) => !produced(reason));
    expect(stale).toEqual([]);
  });
});

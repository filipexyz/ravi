import { describe, expect, it } from "bun:test";
import { classifyAbortRecovery, RUNTIME_RECOVERY_RESTART_LIMITS } from "./recovery-classification.js";

describe("classifyAbortRecovery", () => {
  it("reads every reason the runtime restarts from the table the dispatcher uses", () => {
    const reasons = Object.keys(RUNTIME_RECOVERY_RESTART_LIMITS);
    expect(reasons.length).toBeGreaterThan(0);
    for (const reason of reasons) expect(classifyAbortRecovery(reason)).toBe("restarts");
  });

  it("keeps a missing reason on the safe reading: the runtime may still be restarting", () => {
    expect(classifyAbortRecovery(null)).toBe("restarts");
    expect(classifyAbortRecovery(undefined)).toBe("restarts");
    expect(classifyAbortRecovery("")).toBe("restarts");
  });

  it("treats every stop on purpose as stopped, including any explicit_abort variant", () => {
    for (const reason of [
      "user_interrupt",
      "nats_abort_request",
      "task_terminal_release",
      "explicit_abort_by_parent",
    ]) {
      expect(classifyAbortRecovery(reason)).toBe("stopped");
    }
  });

  it("calls any other reason unrecovered: the runtime does not restart it", () => {
    expect(classifyAbortRecovery("provider_interrupted")).toBe("unrecovered");
    expect(classifyAbortRecovery("some_new_reason")).toBe("unrecovered");
  });
});

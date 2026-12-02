import "reflect-metadata";
import { describe, expect, it } from "bun:test";

import { JOB_CONTINUATION_ALLOWED_READS, JOB_CONTINUATION_OWN_JOB_COMMANDS } from "../runtime/job-continuation-meta.js";
import { getRegistry } from "./registry-snapshot.js";

describe("job continuation allowlist", () => {
  it("names only commands the CLI registry declares as reads", () => {
    const registry = getRegistry().commands;
    for (const entry of JOB_CONTINUATION_ALLOWED_READS) {
      const command = registry.find((c) => c.groupPath === entry.group && c.command === entry.command);
      expect(command, `${entry.group} ${entry.command}`).toBeDefined();
      expect(command?.access?.kind, `${entry.group} ${entry.command}`).toBe("read");
    }
  });

  it("names job commands that take the job id the gate checks", () => {
    const registry = getRegistry().commands;
    for (const name of JOB_CONTINUATION_OWN_JOB_COMMANDS) {
      const command = registry.find((c) => c.groupPath === "jobs" && c.command === name);
      expect(command, `jobs ${name}`).toBeDefined();
      const takesId =
        command?.args.some((arg) => arg.name === "id") || command?.options.some((opt) => opt.name === "id");
      expect(takesId, `jobs ${name}`).toBe(true);
    }
  });
});

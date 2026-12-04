import { describe, expect, it } from "bun:test";
import type { ContextCapability } from "../../router/router-db.js";
import { threadAgentWithinCaller } from "./thread-agent.js";

const cap = (permission: string, objectType: string, objectId: string): ContextCapability => ({
  permission,
  objectType,
  objectId,
  source: "test",
});

describe("threadAgentWithinCaller", () => {
  it("is within when the caller covers every capability of the agent, wildcards included", () => {
    const agent = [cap("execute", "group", "sessions"), cap("use", "tool", "Bash")];
    expect(threadAgentWithinCaller([cap("admin", "system", "*")], "reviewer", agent)).toEqual({
      within: true,
      missing: [],
    });
    expect(
      threadAgentWithinCaller([cap("execute", "group", "*"), cap("use", "tool", "*")], "reviewer", agent).within,
    ).toBe(true);
  });

  it("lists what the caller lacks", () => {
    const agent = [cap("execute", "group", "sessions"), cap("admin", "system", "*")];
    const result = threadAgentWithinCaller([cap("execute", "group", "sessions")], "strong", agent);
    expect(result.within).toBe(false);
    expect(result.missing).toEqual([cap("admin", "system", "*")]);
  });

  it("does not require the agent's own denies: they only narrow the child", () => {
    const agent = [cap("execute", "group", "sessions"), cap("deny_execute", "executable", "*")];
    expect(threadAgentWithinCaller([cap("execute", "group", "sessions")], "reviewer", agent).within).toBe(true);
  });

  it("is not within when the caller's own deny removes what the agent holds", () => {
    const agent = [cap("execute", "executable", "git")];
    const caller = [cap("execute", "executable", "*"), cap("deny_execute", "executable", "*")];
    expect(threadAgentWithinCaller(caller, "reviewer", agent).within).toBe(false);
  });
});

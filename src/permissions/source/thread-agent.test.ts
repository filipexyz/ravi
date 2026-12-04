import { describe, expect, it } from "bun:test";
import type { ContextCapability } from "../../router/router-db.js";
import { threadAgentBeyondSnapshot, threadAgentCeilingSnapshot, threadAgentWithinCaller } from "./thread-agent.js";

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

  // One rule, the core overlap (`capabilityDeniedInPart`, tabled in delegation.test.ts): a caller deny that reaches
  // any part of an agent grant refuses it. No exception for a similar agent deny or an exact caller grant.
  const wildcard = [cap("execute", "executable", "*")];
  it.each([
    ["exact object", cap("deny_execute", "executable", "git"), [cap("execute", "executable", "git")], false],
    ["under the agent's wildcard", cap("deny_execute", "executable", "git"), wildcard, false],
    ["prefix pattern", cap("deny_execute", "executable", "git*"), wildcard, false],
    ["wildcard object type", cap("deny_execute", "*", "git"), wildcard, false],
    ["another object", cap("deny_execute", "executable", "git"), [cap("execute", "executable", "rg")], true],
    ["another type", cap("deny_execute", "group", "git"), wildcard, true],
  ] as const)("a caller deny of %s: within=%p", (_case, deny, agent, within) => {
    const caller = [cap("execute", "executable", "*"), cap("execute", "executable", "git"), deny];
    expect(threadAgentWithinCaller(caller, "reviewer", [...agent]).within).toBe(within);
  });

  it("refuses an admin agent when a caller deny of any type reaches its global grant, whatever deny the agent has", () => {
    const caller = [cap("admin", "system", "*"), cap("deny_execute", "*", "git")];
    const agent = [cap("admin", "system", "*"), cap("deny_execute", "system", "git")];
    expect(threadAgentWithinCaller(caller, "reviewer", agent)).toEqual({
      within: false,
      missing: [cap("admin", "system", "*")],
    });
  });

  it("lists the grant a caller deny reaches, even when the agent carries a similar deny", () => {
    const caller = [cap("execute", "executable", "*"), cap("deny_execute", "executable", "git")];
    const result = threadAgentWithinCaller(caller, "reviewer", [...wildcard, cap("deny_execute", "executable", "git")]);
    expect(result).toEqual({ within: false, missing: [cap("execute", "executable", "*")] });
  });
});

describe("threadAgentBeyondSnapshot", () => {
  it("lists the agent's grants added after the request's snapshot, and nothing for the same or fewer", () => {
    const before = [cap("execute", "group", "sessions"), cap("deny_execute", "executable", "*")];
    const snapshot = threadAgentCeilingSnapshot("reviewer", before);
    expect(snapshot.map((c) => `${c.permission}:${c.objectType}:${c.objectId}`)).toEqual([
      "execute:group:sessions",
      "deny_execute:executable:*",
    ]);
    expect(threadAgentBeyondSnapshot(snapshot, "reviewer", before)).toEqual([]);
    // Losing a grant is fine; losing the deny is not: the child would run what the request was checked without.
    expect(threadAgentBeyondSnapshot(snapshot, "reviewer", [cap("deny_execute", "executable", "*")])).toEqual([]);
    expect(
      threadAgentBeyondSnapshot(snapshot, "reviewer", [cap("execute", "group", "sessions")]).map(
        (c) => `${c.permission}:${c.objectType}:${c.objectId}`,
      ),
    ).toEqual(["deny_execute:executable:*"]);
    const after = [...before, cap("admin", "system", "*")];
    expect(threadAgentBeyondSnapshot(snapshot, "reviewer", after).map((c) => c.objectType)).toEqual(["system"]);
    // An unreadable (empty) snapshot fails closed: every grant is beyond it.
    expect(threadAgentBeyondSnapshot([], "reviewer", before)).toHaveLength(1);
  });
});

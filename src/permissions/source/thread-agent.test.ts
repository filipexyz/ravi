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

  it("is not within when a narrow caller deny reaches the agent's wildcard, unless the agent carries that deny", () => {
    const caller = [cap("execute", "executable", "*"), cap("deny_execute", "executable", "git")];
    const wildcard = [cap("execute", "executable", "*")];
    const result = threadAgentWithinCaller(caller, "reviewer", wildcard);
    expect(result.within).toBe(false);
    expect(result.missing).toEqual([cap("execute", "executable", "*")]);
    // The child would be denied `git` as well: nothing beyond the caller.
    expect(
      threadAgentWithinCaller(caller, "reviewer", [...wildcard, cap("deny_execute", "executable", "git")]).within,
    ).toBe(true);
    // A caller deny overridden by the caller's own exact grant takes nothing away: the caller can run `git`.
    expect(threadAgentWithinCaller([...caller, cap("execute", "executable", "git")], "reviewer", wildcard).within).toBe(
      true,
    );
    // A pattern deny is never exempt by a grant of the same pattern: the caller still cannot run `git-push`.
    const patternCaller = [
      cap("execute", "executable", "*"),
      cap("execute", "executable", "git*"),
      cap("deny_execute", "executable", "git*"),
    ];
    expect(threadAgentWithinCaller(patternCaller, "reviewer", wildcard).within).toBe(false);
    // A deny with a wildcard object type reaches the agent's grant of any type (the core matcher applies it).
    expect(
      threadAgentWithinCaller(
        [cap("execute", "executable", "*"), cap("deny_execute", "*", "git")],
        "reviewer",
        wildcard,
      ).within,
    ).toBe(false);
    // ...unless the agent carries a deny that covers it the same way.
    expect(
      threadAgentWithinCaller([cap("execute", "executable", "*"), cap("deny_execute", "*", "git")], "reviewer", [
        ...wildcard,
        cap("deny_execute", "*", "git"),
      ]).within,
    ).toBe(true);
    // A deny of something else does not reach the grant.
    expect(threadAgentWithinCaller(caller, "reviewer", [cap("execute", "executable", "rg")]).within).toBe(true);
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

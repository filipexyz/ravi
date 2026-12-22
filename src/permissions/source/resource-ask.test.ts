import { describe, expect, it } from "bun:test";
import { createLocalPermissionSource } from "./local.js";
import { askResourceSource, askResourceSourceOrRefuse, resourceSubjectOf } from "./resource-ask.js";
import { PermissionSourceError, type PermissionSource } from "./types.js";

const operator = { kind: "local-operator" as const };

describe("askResourceSource", () => {
  it("returns what the source decides, trying the names in order", () => {
    const asked: string[] = [];
    const yes = createLocalPermissionSource({
      resourceAccess(_s, _p, _t, id) {
        asked.push(id);
        return id === "m2";
      },
    });
    expect(askResourceSource(operator, "read", "mailbox", ["m1", "m2", "m3"], yes)).toBe(true);
    expect(asked).toEqual(["m1", "m2"]);
    expect(askResourceSource(operator, "read", "mailbox", ["m1"], yes)).toBe(false);
  });

  it("a source that cannot answer raises its own error with the cause: never a quiet 'denied'", () => {
    const locked = createLocalPermissionSource({
      resourceAccess() {
        throw new Error("database is locked");
      },
    });
    let caught: unknown;
    try {
      askResourceSource(operator, "read", "mailbox", ["m1"], locked);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(PermissionSourceError);
    expect((caught as PermissionSourceError).code).toBe("AUTHORITY_UNAVAILABLE");
    expect((caught as PermissionSourceError).message).toContain("database is locked");
    expect((caught as PermissionSourceError).retryable).toBe(true);
  });

  it("an error that is not a permission failure is raised too", () => {
    const bug = {
      kind: "local",
      decide() {
        throw new TypeError("a bug");
      },
    } as unknown as PermissionSource;
    expect(() => askResourceSource(operator, "read", "mailbox", ["m1"], bug)).toThrow("a bug");
  });
});

describe("askResourceSourceOrRefuse", () => {
  it("returns what the source decides, like the question that raises", () => {
    const yes = createLocalPermissionSource({
      resourceAccess(_s, _p, _t, id) {
        return id === "m2";
      },
    });
    expect(askResourceSourceOrRefuse(operator, "use", "app", ["m1", "m2"], yes)).toBe(true);
    expect(askResourceSourceOrRefuse(operator, "use", "app", ["m1"], yes)).toBe(false);
  });

  it("a source that cannot answer is a NO, never a yes and never an exception that breaks the turn", () => {
    const locked = createLocalPermissionSource({
      resourceAccess() {
        throw new Error("database is locked");
      },
    });
    expect(askResourceSourceOrRefuse(operator, "use", "app", ["a"], locked)).toBe(false);
  });

  it("an error that is not a permission failure is raised, never hidden", () => {
    const bug = {
      kind: "local",
      decide() {
        throw new TypeError("a bug");
      },
    } as unknown as PermissionSource;
    expect(() => askResourceSourceOrRefuse(operator, "use", "app", ["a"], bug)).toThrow("a bug");
  });
});

describe("resourceSubjectOf", () => {
  const context = { contextId: "c", capabilities: [] } as never;
  it("puts an issued context before the agent and before the operator", () => {
    expect(resourceSubjectOf({ agentId: "a", context })).toMatchObject({ kind: "context" });
    // A context with no agent anywhere is NOT the operator.
    expect(resourceSubjectOf({ agentId: undefined, context })).toMatchObject({ kind: "context" });
    expect(resourceSubjectOf({ agentId: "a", context: undefined })).toEqual({ kind: "agent", agentId: "a" });
    expect(resourceSubjectOf({ agentId: undefined, context: undefined })).toEqual({ kind: "local-operator" });
  });

  it("gives the context the agent of the scope when it carries none", () => {
    expect(resourceSubjectOf({ agentId: "scope-agent", context })).toMatchObject({
      kind: "context",
      agentId: "scope-agent",
    });
    expect(resourceSubjectOf({ agentId: undefined, context })).not.toHaveProperty("agentId");
  });
});

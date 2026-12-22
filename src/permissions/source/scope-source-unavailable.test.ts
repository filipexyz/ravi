// A failed read of the permission source at the places 1e-1 moved (the scope gate, the cron-shell allowlist, the child context):
// never a yes, and the command says WHY it stopped. The gate raises the source's own error (authority unavailable, nothing was
// decided) instead of "Permission denied: requires ... ", which would blame the person for a failure of the installation; the
// allowlist drops every command (nothing opens); the child context is not issued.
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { scopeCronShellCapabilities } from "../../cron/shell-context.js";
import type { ContextCapability, ContextRecord } from "../../router/router-db.js";
import { issueRuntimeContext } from "../../runtime/context-registry.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../../test/ravi-state.js";
import * as providerRuntime from "../provider-runtime.js";
import { canAccessSession, canViewAgent, isScopeEnforced } from "../scope.js";
import { getResourcePermissionSource } from "./local-resource.js";
import { PermissionSourceError } from "./types.js";

let stateDir: string | null = null;

const cap = (permission: string, objectType: string, objectId: string): ContextCapability => ({
  permission,
  objectType,
  objectId,
  source: "t",
});

function record(capabilities: ContextCapability[]): ContextRecord {
  return {
    contextId: "ctx_unavailable",
    contextKey: "rctx_unavailable",
    kind: "agent-runtime",
    agentId: "ops",
    sessionKey: "agent:ops:main",
    sessionName: "ops-main",
    capabilities,
    createdAt: Date.now(),
  } as ContextRecord;
}

beforeEach(async () => {
  stateDir = await createIsolatedRaviState("ravi-scope-unavailable-");
});

afterEach(async () => {
  await cleanupIsolatedRaviState(stateDir);
  stateDir = null;
});

describe("the places that ask the resource source, when it cannot answer", () => {
  it("the scope gate raises authority unavailable, never 'permission denied', and never opens", () => {
    const ctx = { context: record([cap("admin", "system", "*")]), agentId: "ops" };
    // While the source answers: this context is full access, so the scope is not enforced.
    expect(isScopeEnforced(ctx)).toBe(false);
    expect(canViewAgent(ctx, "main")).toBe(true);

    const broken = spyOn(providerRuntime, "canWithCapabilityContext").mockImplementation(() => {
      throw new Error("capabilities store is locked");
    });
    try {
      for (const ask of [
        () => isScopeEnforced(ctx),
        () => canViewAgent(ctx, "main"),
        () => canAccessSession(ctx, "main"),
      ]) {
        let raised: unknown;
        try {
          ask();
        } catch (error) {
          raised = error;
        }
        expect(raised).toBeInstanceOf(PermissionSourceError);
        expect((raised as PermissionSourceError).code).toBe("AUTHORITY_UNAVAILABLE");
        expect((raised as PermissionSourceError).message).not.toContain("Permission denied");
      }
    } finally {
      broken.mockRestore();
    }
  });

  it("an empty name is a NO that does not count as a failure of the source", () => {
    const ctx = { context: record([cap("admin", "system", "*")]), agentId: "ops" };
    const failures = () => getResourcePermissionSource().status().failures;
    expect(canViewAgent(ctx, "main")).toBe(true);
    const before = failures();
    // The malformed question is refused before the source is asked: nothing is raised, the answer is no, no failure is counted.
    expect(canAccessSession(ctx, "")).toBe(false);
    expect(canViewAgent(ctx, "")).toBe(false);
    expect(failures()).toBe(before);
  });

  it("the cron-shell allowlist keeps no command when the source cannot answer", () => {
    const held = [cap("admin", "system", "*")];
    expect(scopeCronShellCapabilities(held).length).toBeGreaterThan(0);

    const broken = spyOn(providerRuntime, "canWithCapabilities").mockImplementation(() => {
      throw new Error("capabilities store is locked");
    });
    try {
      expect(scopeCronShellCapabilities(held)).toEqual([]);
    } finally {
      broken.mockRestore();
    }
  });

  it("a child context is not issued when the source cannot answer", () => {
    const parent = record([cap("admin", "system", "*")]);
    const broken = spyOn(providerRuntime, "canWithCapabilityContext").mockImplementation(() => {
      throw new Error("capabilities store is locked");
    });
    try {
      expect(() =>
        issueRuntimeContext({
          kind: "cli-runtime",
          parent,
          capabilities: [cap("use", "tool", "Read")],
        } as unknown as Parameters<typeof issueRuntimeContext>[0]),
      ).toThrow();
    } finally {
      broken.mockRestore();
    }
  });
});

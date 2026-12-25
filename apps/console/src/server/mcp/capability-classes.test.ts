import { describe, expect, test } from "bun:test";

import {
  capabilityClassesAllowWrites,
  normalizeCapabilityClasses,
  READ_ONLY_CAPABILITY_CLASSES,
  READ_WRITE_CAPABILITY_CLASSES,
} from "./capability-classes";
import { CONSOLE_MCP_SCOPES, MCP_CONNECT_SCOPE, parseRequestedMcpScopes, scopesGrantableOnBridge } from "./scopes";

// How a bridge's stored capability classes are read (fail closed) and what they take out of a consent. The Console endpoint's
// enforcement is in `console-tools.test.ts`; the approve route's use of these in `oauth/approve/route.test.ts`.
// See `.ravi/specs/console/mcp-bridges/SPEC.md` (Capability classes on the Console endpoint).

describe("normalizeCapabilityClasses", () => {
  test("keeps known classes in their stored order, once each", () => {
    expect(normalizeCapabilityClasses(["read", "write"])).toEqual(["read", "write"]);
    expect(normalizeCapabilityClasses(["write", "read", "write"])).toEqual(["write", "read"]);
    expect(normalizeCapabilityClasses(["read", "write", "destructive"])).toEqual(["read", "write", "destructive"]);
    expect(normalizeCapabilityClasses(["read", "admin", "write"])).toEqual(["read", "write"]);
  });

  test("a missing, empty or malformed value is reads only", () => {
    for (const stored of [undefined, null, [], "write", { 0: "write" }, ["WRITE"], [1], [null], 42]) {
      expect(normalizeCapabilityClasses(stored)).toEqual(["read"]);
    }
  });

  test("the result is a fresh array, so a caller cannot change the default", () => {
    const first = normalizeCapabilityClasses(undefined);
    first.push("write");
    expect(normalizeCapabilityClasses(undefined)).toEqual(["read"]);
    expect(Object.isFrozen(READ_ONLY_CAPABILITY_CLASSES)).toBe(true);
    expect(Object.isFrozen(READ_WRITE_CAPABILITY_CLASSES)).toBe(true);
  });
});

describe("capabilityClassesAllowWrites", () => {
  test("only a stored write allows writes", () => {
    expect(capabilityClassesAllowWrites(["read", "write"])).toBe(true);
    expect(capabilityClassesAllowWrites(["write"])).toBe(true);
    expect(capabilityClassesAllowWrites(["read"])).toBe(false);
    expect(capabilityClassesAllowWrites(["read", "destructive"])).toBe(false);
    expect(capabilityClassesAllowWrites(undefined)).toBe(false);
    expect(capabilityClassesAllowWrites("write")).toBe(false);
  });
});

describe("scopesGrantableOnBridge", () => {
  const requested = [MCP_CONNECT_SCOPE, CONSOLE_MCP_SCOPES.read, CONSOLE_MCP_SCOPES.write, CONSOLE_MCP_SCOPES.skills];

  test("a bridge that allows changes grants what was asked", () => {
    expect(scopesGrantableOnBridge(requested, ["read", "write"])).toEqual({ scopes: requested, withheld: [] });
  });

  test("a read-only or malformed bridge withholds the write scope and keeps the rest in order", () => {
    for (const classes of [["read"], undefined, [], "write"]) {
      expect(scopesGrantableOnBridge(requested, classes)).toEqual({
        scopes: [MCP_CONNECT_SCOPE, CONSOLE_MCP_SCOPES.read, CONSOLE_MCP_SCOPES.skills],
        withheld: [CONSOLE_MCP_SCOPES.write],
      });
    }
  });

  test("daemon scopes are not capability classes' business here", () => {
    const daemon = [MCP_CONNECT_SCOPE, "mcp.bridge.tools.read", "mcp.bridge.tools.invoke"];
    expect(scopesGrantableOnBridge(daemon, ["read"])).toEqual({ scopes: daemon, withheld: [] });
  });
});

describe("parseRequestedMcpScopes", () => {
  test("defaults to the connect scope and puts it first when missing", () => {
    expect(parseRequestedMcpScopes(undefined)).toEqual([MCP_CONNECT_SCOPE]);
    expect(parseRequestedMcpScopes("")).toEqual([MCP_CONNECT_SCOPE]);
    expect(parseRequestedMcpScopes(`${CONSOLE_MCP_SCOPES.read}  ${CONSOLE_MCP_SCOPES.read} ${CONSOLE_MCP_SCOPES.write}`)).toEqual([
      MCP_CONNECT_SCOPE,
      CONSOLE_MCP_SCOPES.read,
      CONSOLE_MCP_SCOPES.write,
    ]);
  });

  test("refuses a scope outside the catalog", () => {
    expect(parseRequestedMcpScopes(`${CONSOLE_MCP_SCOPES.read} mcp.console.admin`)).toBeNull();
  });
});

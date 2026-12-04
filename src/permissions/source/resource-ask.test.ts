import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { dbDeleteSetting, dbSetSetting } from "../../router/router-db.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../../test/ravi-state.js";
import { createLocalPermissionSource } from "./local.js";
import { askResourceSource } from "./resource-ask.js";
import { PermissionSourceError, type PermissionSource } from "./types.js";

let stateDir: string | null = null;

const operator = { kind: "local-operator" as const };

describe("askResourceSource", () => {
  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-resource-ask-test-");
  });
  afterEach(async () => {
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  it("with the flag off it returns null and never asks, even a source that would throw", () => {
    const throwing = createLocalPermissionSource({
      resourceAccess() {
        throw new Error("must not be asked");
      },
    });
    dbDeleteSetting("permissions.source.gateway");
    expect(askResourceSource("gateway", operator, "read", "mailbox", ["m1"], throwing)).toBeNull();
    expect(throwing.status().reads + throwing.status().failures).toBe(0);
  });

  it("with the flag on, a source that cannot answer raises its own error with the cause: never a quiet 'denied'", () => {
    dbSetSetting("permissions.source.gateway", "source");
    const locked = createLocalPermissionSource({
      resourceAccess() {
        throw new Error("database is locked");
      },
    });
    let caught: unknown;
    try {
      askResourceSource("gateway", operator, "read", "mailbox", ["m1"], locked);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(PermissionSourceError);
    expect((caught as PermissionSourceError).code).toBe("AUTHORITY_UNAVAILABLE");
    expect((caught as PermissionSourceError).message).toContain("database is locked");
    expect((caught as PermissionSourceError).retryable).toBe(true);
  });

  it("with the flag on, an error that is not a permission failure is raised too, and a yes or no is returned as is", () => {
    dbSetSetting("permissions.source.gateway", "source");
    const bug: PermissionSource = {
      kind: "local",
      decide() {
        throw new TypeError("a bug");
      },
      ownerPresence() {
        throw new Error("not asked");
      },
      status: () => ({ kind: "local", reads: 0, failures: 0, lastReadAt: null, lastFailure: null }),
    };
    expect(() => askResourceSource("gateway", operator, "read", "mailbox", ["m1"], bug)).toThrow("a bug");
    const yes = createLocalPermissionSource({ resourceAccess: (_s, _p, _t, id) => id === "m2" });
    expect(askResourceSource("gateway", operator, "read", "mailbox", ["m1", "m2"], yes)).toBe(true);
    expect(askResourceSource("gateway", operator, "read", "mailbox", ["m1"], yes)).toBe(false);
  });
});

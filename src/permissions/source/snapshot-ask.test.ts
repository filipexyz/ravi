import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { dbSetSetting } from "../../router/router-db.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../../test/ravi-state.js";
import { setSnapshotPermissionSourceForTests } from "./local-snapshot.js";
import { askSnapshotSource } from "./snapshot-ask.js";
import { PermissionSourceError, type PermissionSource } from "./types.js";

let behaviour: "fail" | "invalid" | "bug" = "fail";
const throwingSource: PermissionSource = {
  kind: "local",
  decide() {
    if (behaviour === "fail") throw new PermissionSourceError("AUTHORITY_UNAVAILABLE", "database is locked");
    if (behaviour === "invalid") throw new PermissionSourceError("ACCESS_QUERY_INVALID", "bad question");
    throw new TypeError("a bug, not a permission failure");
  },
  ownerPresence() {
    throw new PermissionSourceError("AUTHORITY_UNAVAILABLE", "not asked here");
  },
  status: () => ({ kind: "local", reads: 0, failures: 0, lastReadAt: null, lastFailure: null }),
};

const candidates = [{ permission: "mutate", objectType: "media", objectId: "send" }];
const snapshot = [{ permission: "mutate", objectType: "media", objectId: "send" }];

describe("askSnapshotSource when the source cannot answer", () => {
  let stateDir: string | null = null;
  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-snapshot-ask-test-");
    setSnapshotPermissionSourceForTests(throwingSource);
  });
  afterEach(async () => {
    setSnapshotPermissionSourceForTests(null);
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  it("with the flag off it returns null and never asks", () => {
    behaviour = "bug";
    expect(askSnapshotSource("gateway", snapshot, candidates)).toBeNull();
  });

  it("with the flag on, a failed or malformed question is a NO, never a yes", () => {
    dbSetSetting("permissions.source.gateway", "source");
    behaviour = "fail";
    expect(askSnapshotSource("gateway", snapshot, candidates)).toBe(false);
    behaviour = "invalid";
    expect(askSnapshotSource("gateway", snapshot, candidates)).toBe(false);
  });

  it("with the flag on, an error that is not a permission failure is raised, not hidden", () => {
    dbSetSetting("permissions.source.gateway", "source");
    behaviour = "bug";
    expect(() => askSnapshotSource("gateway", snapshot, candidates)).toThrow("a bug");
  });
});

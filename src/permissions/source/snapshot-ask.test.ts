import { describe, expect, it } from "bun:test";
import { askSnapshotSource } from "./snapshot-ask.js";
import { PermissionSourceError, type PermissionSource } from "./types.js";

let behaviour: "fail" | "invalid" | "bug" | "yes" | "no" = "fail";
const source: PermissionSource = {
  kind: "local",
  decide() {
    if (behaviour === "fail") throw new PermissionSourceError("AUTHORITY_UNAVAILABLE", "database is locked");
    if (behaviour === "invalid") throw new PermissionSourceError("ACCESS_QUERY_INVALID", "bad question");
    if (behaviour === "bug") throw new TypeError("a bug, not a permission failure");
    return {
      kind: "local",
      query: { kind: "snapshot-any", capabilities: [], candidates: [] },
      allowed: behaviour === "yes",
      matched: null,
      hash: "h",
      decidedAt: 0,
    };
  },
  ownerPresence() {
    throw new PermissionSourceError("AUTHORITY_UNAVAILABLE", "not asked here");
  },
  status: () => ({ kind: "local", reads: 0, failures: 0, lastReadAt: null, lastFailure: null }),
} as unknown as PermissionSource;

const candidates = [{ permission: "mutate", objectType: "media", objectId: "send" }];
const snapshot = [{ permission: "mutate", objectType: "media", objectId: "send" }];

describe("askSnapshotSource", () => {
  it("returns what the source decides, a yes or a no, and nothing else", () => {
    behaviour = "yes";
    expect(askSnapshotSource(snapshot, candidates, source)).toBe(true);
    behaviour = "no";
    expect(askSnapshotSource(snapshot, candidates, source)).toBe(false);
  });

  it("a failed or malformed question is a NO, never a yes", () => {
    behaviour = "fail";
    expect(askSnapshotSource(snapshot, candidates, source)).toBe(false);
    behaviour = "invalid";
    expect(askSnapshotSource(snapshot, candidates, source)).toBe(false);
  });

  it("an error that is not a permission failure is raised, not hidden", () => {
    behaviour = "bug";
    expect(() => askSnapshotSource(snapshot, candidates, source)).toThrow("a bug");
  });
});

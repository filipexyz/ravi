import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { dbDeleteSetting, dbSetSetting } from "../../router/router-db.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../../test/ravi-state.js";
import { PERMISSION_SOURCE_AREAS, permissionSourceMode, permissionSourceSettingKey } from "./mode.js";

let stateDir: string | null = null;

describe("permission source mode", () => {
  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-permission-source-mode-test-");
  });
  afterEach(async () => {
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  it("every area starts on legacy, and only the exact value `source` switches it", () => {
    for (const area of PERMISSION_SOURCE_AREAS) expect(permissionSourceMode(area)).toBe("legacy");
    expect(permissionSourceSettingKey("turn")).toBe("permissions.source.turn");

    for (const value of ["", "Source", "source ", "true", "on", "legacy"]) {
      dbSetSetting("permissions.source.turn", value);
      expect(permissionSourceMode("turn")).toBe("legacy");
    }
    dbSetSetting("permissions.source.turn", "source");
    expect(permissionSourceMode("turn")).toBe("source");
    expect(permissionSourceMode("gateway")).toBe("legacy");

    dbDeleteSetting("permissions.source.turn");
    expect(permissionSourceMode("turn")).toBe("legacy");
  });

  it("every flag key sits under the `permissions.` settings prefix that settings set/delete refuse to a scoped caller", () => {
    for (const area of PERMISSION_SOURCE_AREAS) {
      expect(permissionSourceSettingKey(area).startsWith("permissions.")).toBe(true);
    }
  });
});

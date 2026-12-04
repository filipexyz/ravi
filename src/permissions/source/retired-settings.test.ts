import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Glob } from "bun";
import { readFileSync } from "node:fs";
import { dbGetSetting, dbSetSetting } from "../../router/router-db.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../../test/ravi-state.js";
import { RETIRED_PERMISSION_SETTINGS, retirePermissionSettings } from "./retired-settings.js";

let stateDir: string | null = null;

beforeEach(async () => {
  stateDir = await createIsolatedRaviState("ravi-retired-settings-");
});

afterEach(async () => {
  await cleanupIsolatedRaviState(stateDir);
  stateDir = null;
});

describe("retirePermissionSettings", () => {
  it("deletes every retired key, whatever its value was, and leaves the live permission settings alone", () => {
    for (const key of RETIRED_PERMISSION_SETTINGS) dbSetSetting(key, "on");
    dbSetSetting("permissions.no_owner.grace_days", "30");
    dbSetSetting("permissions.block.revokes.extra", "keep");

    const result = retirePermissionSettings();

    expect(result.removed).toEqual([...RETIRED_PERMISSION_SETTINGS]);
    expect(result.failed).toEqual([]);
    for (const key of RETIRED_PERMISSION_SETTINGS) expect(dbGetSetting(key)).toBeNull();
    expect(dbGetSetting("permissions.no_owner.grace_days")).toBe("30");
    // Exact keys only, never a prefix.
    expect(dbGetSetting("permissions.block.revokes.extra")).toBe("keep");
  });

  it("is idempotent: a second boot removes nothing and changes nothing", () => {
    dbSetSetting("permissions.block.revokes", "off");
    expect(retirePermissionSettings().removed).toEqual(["permissions.block.revokes"]);
    expect(retirePermissionSettings()).toEqual({ removed: [], failed: [] });
    expect(retirePermissionSettings()).toEqual({ removed: [], failed: [] });
  });

  it("removes nothing on an installation that never had the key", () => {
    expect(retirePermissionSettings()).toEqual({ removed: [], failed: [] });
  });

  it("never throws: a key that cannot be deleted is reported with its cause and the others still go", () => {
    const store = new Map([
      ["a.retired", "on"],
      ["b.retired", "on"],
    ]);
    const result = retirePermissionSettings({
      keys: ["a.retired", "b.retired"],
      getSetting: (key) => store.get(key) ?? null,
      deleteSetting: (key) => {
        if (key === "a.retired") throw new Error("database is locked");
        return store.delete(key);
      },
    });
    expect(result.removed).toEqual(["b.retired"]);
    expect(result.failed).toEqual([{ key: "a.retired", cause: expect.stringContaining("database is locked") }]);
    expect(store.has("a.retired")).toBe(true);
  });

  it("an unreadable store is reported, not thrown", () => {
    const result = retirePermissionSettings({
      keys: ["a.retired"],
      getSetting: () => {
        throw new Error("no such table: settings");
      },
    });
    expect(result.removed).toEqual([]);
    expect(result.failed).toHaveLength(1);
  });
});

describe("a retired setting is not read by any code", () => {
  it("no non-test source file outside the retiring module names a retired key (the flag is gone, not renamed)", () => {
    const offenders: string[] = [];
    for (const file of new Glob("src/**/*.ts").scanSync({ cwd: process.cwd() })) {
      if (file.endsWith(".test.ts") || file === "src/permissions/source/retired-settings.ts") continue;
      const text = readFileSync(file, "utf8");
      // The bare key, whatever quotes (or none) surround it: a single-quoted or concatenated read is still a read.
      for (const key of RETIRED_PERMISSION_SETTINGS) if (text.includes(key)) offenders.push(`${file}: ${key}`);
    }
    expect(offenders).toEqual([]);
  });
});

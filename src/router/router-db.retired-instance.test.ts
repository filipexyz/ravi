import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import { dbDeleteInstance, dbIsRetiredInstanceId, dbRestoreInstance, dbUpsertInstance } from "./router-db.js";

let stateDir: string | null = null;

describe("dbIsRetiredInstanceId: the instance carrying this id is deleted", () => {
  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-retired-instance-");
  });

  afterEach(async () => {
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  it("is false for a live instance and true once it is soft-deleted", () => {
    dbUpsertInstance({ name: "old-account", instanceId: "omni-uuid-1", channel: "whatsapp" });
    expect(dbIsRetiredInstanceId("omni-uuid-1")).toBe(false);
    expect(dbDeleteInstance("old-account")).toBe(true);
    expect(dbIsRetiredInstanceId("omni-uuid-1")).toBe(true);
    expect(dbIsRetiredInstanceId("  omni-uuid-1  ")).toBe(true);
  });

  it("is false again after a restore", () => {
    dbUpsertInstance({ name: "old-account", instanceId: "omni-uuid-1", channel: "whatsapp" });
    dbDeleteInstance("old-account");
    expect(dbRestoreInstance("old-account")).toBe(true);
    expect(dbIsRetiredInstanceId("omni-uuid-1")).toBe(false);
  });

  it("does not treat an id no instance knows, or a blank id, as retired", () => {
    expect(dbIsRetiredInstanceId("never-seen")).toBe(false);
    expect(dbIsRetiredInstanceId("")).toBe(false);
    expect(dbIsRetiredInstanceId("   ")).toBe(false);
  });
});

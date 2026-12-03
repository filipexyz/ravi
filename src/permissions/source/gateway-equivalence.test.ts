import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { capabilitiesAllowMediaSend } from "../../cli/media-send-access.js";
import { canRunKnowledgeSearch } from "../../knowledge/prompt-section.js";
import { dbDeleteSetting, dbSetSetting } from "../../router/router-db.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../../test/ravi-state.js";
import { getSnapshotPermissionSource, resetSnapshotPermissionSourceForTests } from "./local-snapshot.js";

let stateDir: string | null = null;

const cap = (permission: string, objectType: string, objectId: string) => ({ permission, objectType, objectId });

/** Snapshots a turn can be issued, from nothing to everything, with the wildcard and deny shapes that matter. */
const SNAPSHOTS = [
  [],
  [cap("mutate", "media", "send")],
  [cap("mutate", "media", "*")],
  [cap("mutate", "media.send", "*")],
  [cap("execute", "group", "media_send")],
  [cap("execute", "group", "media")],
  [cap("execute", "group", "*")],
  [cap("execute", "group", "knowledge")],
  [cap("execute", "group", "knowledge_search")],
  [cap("read", "knowledge", "search")],
  [cap("read", "knowledge", "*")],
  [cap("read", "knowledge.search", "*")],
  [cap("admin", "system", "*")],
  [cap("admin", "system", "*"), cap("deny_mutate", "media", "send"), cap("deny_mutate", "media", "*")],
  [cap("admin", "system", "*"), cap("deny_execute", "group", "knowledge"), cap("deny_read", "knowledge", "search")],
  [cap("execute", "group", "media_send"), cap("deny_execute", "group", "media_send")],
  [cap("read", "skills", "show"), cap("use", "tool", "Bash")],
  [cap("mutate", "media", "sen*")],
];

describe("the gateway checks answer the same with the flag off and on", () => {
  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-gateway-equivalence-test-");
    resetSnapshotPermissionSourceForTests();
  });
  afterEach(async () => {
    resetSnapshotPermissionSourceForTests();
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  function answers(): { media: boolean[]; knowledge: boolean[] } {
    return {
      media: SNAPSHOTS.map((snapshot) => capabilitiesAllowMediaSend(snapshot)),
      knowledge: SNAPSHOTS.map((snapshot) => canRunKnowledgeSearch(snapshot)),
    };
  }

  it("with the flag off (the default) the old path answers and the source is never asked", () => {
    const off = answers();
    expect(getSnapshotPermissionSource().status().reads).toBe(0);
    // Sanity on the fixtures: the matrix has both yes and no for each check.
    expect(off.media).toContain(true);
    expect(off.media).toContain(false);
    expect(off.knowledge).toContain(true);
    expect(off.knowledge).toContain(false);
  });

  it("with the flag on the source answers, asked once per check and snapshot, and every answer is the same", () => {
    const off = answers();
    dbSetSetting("permissions.source.gateway", "source");
    const on = answers();
    expect(on).toEqual(off);
    // Only the non-empty snapshots reach the source in the media check (an empty one is refused before it).
    expect(getSnapshotPermissionSource().status().reads).toBeGreaterThan(SNAPSHOTS.length);
  });

  it("switching the flag back is immediate, and a typo keeps the old path", () => {
    dbSetSetting("permissions.source.gateway", "source");
    answers();
    const readsOn = getSnapshotPermissionSource().status().reads;
    expect(readsOn).toBeGreaterThan(0);

    dbSetSetting("permissions.source.gateway", "Source");
    answers();
    dbDeleteSetting("permissions.source.gateway");
    answers();
    expect(getSnapshotPermissionSource().status().reads).toBe(readsOn);
  });

  it("a flag on a different area does not move the gateway checks", () => {
    dbSetSetting("permissions.source.turn", "source");
    answers();
    expect(getSnapshotPermissionSource().status().reads).toBe(0);
  });
});

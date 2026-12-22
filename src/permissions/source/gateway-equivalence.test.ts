import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { capabilitiesAllowMediaSend } from "../../cli/media-send-access.js";
import { canRunKnowledgeSearch } from "../../knowledge/prompt-section.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../../test/ravi-state.js";
import { canWithCapabilities } from "../capability-snapshot.js";
import { getSnapshotPermissionSource } from "./local-snapshot.js";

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

const MEDIA = [
  { permission: "mutate", objectType: "media", objectId: "send" },
  { permission: "mutate", objectType: "media", objectId: "*" },
  { permission: "mutate", objectType: "media.send", objectId: "*" },
  { permission: "execute", objectType: "group", objectId: "media_send" },
  { permission: "execute", objectType: "group", objectId: "media" },
];
const KNOWLEDGE = [
  { permission: "execute", objectType: "group", objectId: "knowledge" },
  { permission: "execute", objectType: "group", objectId: "knowledge_search" },
  { permission: "read", objectType: "knowledge", objectId: "search" },
  { permission: "read", objectType: "knowledge.search", objectId: "*" },
];

describe("the gateway checks answer what the capability matcher answers", () => {
  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-gateway-equivalence-test-");
  });
  afterEach(async () => {
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  it("media send and the Knowledge section equal the matcher over the same candidates, for every snapshot, through the source", () => {
    const oracle = (snapshot: (typeof SNAPSHOTS)[number], candidates: typeof MEDIA) =>
      candidates.some((c) => canWithCapabilities([...snapshot], c.permission, c.objectType, c.objectId));
    const media = SNAPSHOTS.map((snapshot) => capabilitiesAllowMediaSend(snapshot));
    const knowledge = SNAPSHOTS.map((snapshot) => canRunKnowledgeSearch(snapshot));
    expect(media).toEqual(SNAPSHOTS.map((snapshot) => snapshot.length > 0 && oracle(snapshot, MEDIA)));
    expect(knowledge).toEqual(SNAPSHOTS.map((snapshot) => oracle(snapshot, KNOWLEDGE)));
    // Sanity on the fixtures: the matrix has both yes and no for each check.
    for (const answers of [media, knowledge]) {
      expect(answers).toContain(true);
      expect(answers).toContain(false);
    }
  });

  it("every check is a read of the source: no check decides on its own", () => {
    const before = getSnapshotPermissionSource().status().reads;
    capabilitiesAllowMediaSend([cap("mutate", "media", "send")]);
    canRunKnowledgeSearch([cap("read", "knowledge", "search")]);
    expect(getSnapshotPermissionSource().status().reads).toBe(before + 2);
    // An empty snapshot is refused before the question is asked (a present context with no grants).
    capabilitiesAllowMediaSend([]);
    expect(getSnapshotPermissionSource().status().reads).toBe(before + 2);
  });
});

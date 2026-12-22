import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { dbListHeldMessages } from "../router/router-db.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import {
  ChannelHeldMessageRegistry,
  HELD_MESSAGE_MAX_PER_INSTANCE,
  HELD_MESSAGE_RETENTION_MS,
  heldMessageRef,
  listHeldMessageSummaries,
  stableHeldReason,
  type ChannelHeldMessageStore,
} from "./held-messages.js";

const DAY = 24 * 60 * 60 * 1000;

describe("channel held-message registry", () => {
  let stateDir: string | null = null;
  let clock = 1_800_000_000_000;
  const now = () => clock;

  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-held-messages-");
    clock = 1_800_000_000_000;
  });

  afterEach(async () => {
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  it("counts a held message once, keeps its first hold and counts its attempts", () => {
    const registry = new ChannelHeldMessageRegistry("line-a", { now });
    registry.held("stanza-1", "native_media_unsupported");
    clock += 5_000;
    registry.held("stanza-1", "native_media_unsupported");

    const rows = dbListHeldMessages("line-a");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      reason: "native_media_unsupported",
      attempts: 2,
      firstHeldAt: 1_800_000_000_000,
      lastHeldAt: 1_800_000_005_000,
    });
    expect(registry.summary()).toEqual({
      count: 1,
      oldestHeldAt: 1_800_000_000_000,
      lastHeldAt: 1_800_000_005_000,
      reasons: [{ reason: "native_media_unsupported", count: 1 }],
    });
  });

  it("stores an opaque reference and a stable reason, never the key or free text", () => {
    const registry = new ChannelHeldMessageRegistry("line-a", { now });
    registry.held("5500000000101@s.whatsapp.net|3EB0FAKE", "Something went wrong: +55 11 90000-0000");
    const [row] = dbListHeldMessages("line-a");
    expect(row!.messageRef).toBe(heldMessageRef("5500000000101@s.whatsapp.net|3EB0FAKE"));
    expect(row!.messageRef).not.toContain("5500000000101");
    expect(row!.reason).toBe("held");
    expect(stableHeldReason("ingress_failed")).toBe("ingress_failed");
  });

  it("a message that goes through leaves the count, and the summary follows at once", () => {
    const registry = new ChannelHeldMessageRegistry("line-a", { now });
    registry.held("stanza-1", "ingress_failed");
    registry.held("stanza-2", "native_media_unsupported");
    expect(registry.summary().count).toBe(2);
    registry.released("stanza-1");
    expect(registry.summary()).toMatchObject({ count: 1, reasons: [{ reason: "native_media_unsupported", count: 1 }] });
    registry.released("stanza-2");
    expect(registry.summary()).toEqual({ count: 0, reasons: [] });
    expect(dbListHeldMessages("line-a")).toHaveLength(0);
  });

  it("lines are separate", () => {
    new ChannelHeldMessageRegistry("line-a", { now }).held("stanza-1", "ingress_failed");
    expect(new ChannelHeldMessageRegistry("line-b", { now }).summary().count).toBe(0);
    expect(listHeldMessageSummaries(clock).map((row) => row.channelInstance)).toEqual(["line-a"]);
  });

  it("retention drops a message held longer ago than the window", () => {
    const registry = new ChannelHeldMessageRegistry("line-a", { now });
    registry.held("stale", "ingress_failed");
    clock += HELD_MESSAGE_RETENTION_MS + DAY;
    registry.held("fresh", "ingress_failed");
    expect(dbListHeldMessages("line-a").map((row) => row.reason)).toHaveLength(1);
    expect(registry.summary().count).toBe(1);
  });

  it("a line keeps at most the most recent rows", () => {
    const registry = new ChannelHeldMessageRegistry("line-a", { now });
    for (let i = 0; i < HELD_MESSAGE_MAX_PER_INSTANCE + 5; i += 1) {
      clock += 1;
      registry.held(`stanza-${i}`, "ingress_failed");
    }
    // The cap runs with the retention, at most once a minute: the next hold after the interval applies it.
    clock += 61_000;
    registry.held("last", "ingress_failed");
    const rows = dbListHeldMessages("line-a");
    expect(rows).toHaveLength(HELD_MESSAGE_MAX_PER_INSTANCE);
    expect(rows[0]!.messageRef).toBe(heldMessageRef("last"));
    expect(rows.some((row) => row.messageRef === heldMessageRef("stanza-0"))).toBe(false);
  });

  it("a store that fails never throws into the message flow and keeps the last summary", () => {
    let fail = false;
    const rows = new Map<string, string>();
    const store: ChannelHeldMessageStore = {
      record: (input) => {
        if (fail) throw new Error("database is locked");
        rows.set(input.messageRef, input.reason);
      },
      clear: (_instance, ref) => {
        if (fail) throw new Error("database is locked");
        return rows.delete(ref);
      },
      prune: () => 0,
      summarize: (channelInstance) => {
        if (fail) throw new Error("database is locked");
        return {
          channelInstance,
          count: rows.size,
          oldestHeldAt: rows.size ? clock : null,
          lastHeldAt: rows.size ? clock : null,
          reasons: rows.size ? [{ reason: "ingress_failed", count: rows.size }] : [],
        };
      },
    };
    const registry = new ChannelHeldMessageRegistry("line-a", { now, store });
    registry.held("stanza-1", "ingress_failed");
    expect(registry.summary().count).toBe(1);
    fail = true;
    expect(() => registry.held("stanza-2", "ingress_failed")).not.toThrow();
    expect(() => registry.released("stanza-1")).not.toThrow();
    expect(registry.summary().count).toBe(1);
  });
});

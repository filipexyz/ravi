import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import {
  dbCreateTrigger,
  dbListTriggers,
  dbListTriggersByNamePrefix,
  dbListTriggersByReplySession,
  dbListTriggersBySession,
} from "./triggers-db.js";

let stateDir: string | null = null;

function create(name: string, extra: { session?: string; replySession?: string; enabled?: boolean } = {}) {
  return dbCreateTrigger({
    name,
    topic: "ravi.test.topic",
    message: "m",
    session: extra.session ?? "isolated",
    ...(extra.replySession ? { replySession: extra.replySession } : {}),
    enabled: extra.enabled ?? true,
  });
}

const ids = (triggers: { id: string }[]) => triggers.map((trigger) => trigger.id);

describe("filtered trigger reads return exactly the rows the full scan would", () => {
  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-triggers-filtered-reads-test-");
    create("gh-follow:org/repo#1", { replySession: "thread-a" });
    create("gh-follow:org/repo#2", { replySession: "agent:main:main:thread:2", enabled: false });
    create("gh-follow:org/repo#3", { replySession: "thread-b" });
    create("page-comment:/p/one", { replySession: "thread-a" });
    create("cron-like", { session: "thread-a" });
    create("cron-like-off", { session: "thread-a", enabled: false });
    create("gh-followX:not-a-follow", { replySession: "thread-a" });
    create("%-wildcard-name", { replySession: "thread-a" });
    create("no-reply-target");
  });

  afterEach(async () => {
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  it("by reply session: key or name, enabled only or all, newest first", () => {
    const all = dbListTriggers();
    for (const enabledOnly of [false, true]) {
      const pool = enabledOnly ? dbListTriggers({ enabledOnly: true }) : all;
      for (const targets of [
        ["thread-a"],
        ["thread-a", "thread-b"],
        ["agent:main:main:thread:2", null],
        [undefined, null],
      ]) {
        const wanted = new Set(targets.filter((value): value is string => !!value));
        const expected = pool.filter(
          (trigger) => trigger.replySession !== undefined && wanted.has(trigger.replySession),
        );
        expect(ids(dbListTriggersByReplySession(targets, { enabledOnly }))).toEqual(ids(expected));
      }
    }
  });

  it("by reply session: a thread that nothing replies into reads nothing", () => {
    expect(dbListTriggersByReplySession(["thread-none"])).toEqual([]);
    expect(dbListTriggersByReplySession([])).toEqual([]);
    expect(dbListTriggersByReplySession([null, undefined, ""])).toEqual([]);
  });

  it("by session: only the triggers that run in the session, enabled only on request", () => {
    expect(
      dbListTriggersBySession(["thread-a"])
        .map((trigger) => trigger.name)
        .sort(),
    ).toEqual(["cron-like", "cron-like-off"]);
    expect(dbListTriggersBySession(["thread-a"], { enabledOnly: true }).map((trigger) => trigger.name)).toEqual([
      "cron-like",
    ]);
    expect(dbListTriggersBySession(["thread-zzz"], { enabledOnly: true })).toEqual([]);
  });

  it("by name prefix: a literal prefix, never a pattern", () => {
    const follows = dbListTriggersByNamePrefix("gh-follow:", { enabledOnly: true });
    expect(follows.map((trigger) => trigger.name).sort()).toEqual(["gh-follow:org/repo#1", "gh-follow:org/repo#3"]);
    expect(dbListTriggersByNamePrefix("gh-follow:").length).toBe(3);
    // `%` and `_` are plain characters here: a LIKE would have matched every row.
    expect(dbListTriggersByNamePrefix("%").map((trigger) => trigger.name)).toEqual(["%-wildcard-name"]);
    expect(dbListTriggersByNamePrefix("gh_follow:")).toEqual([]);
    expect(dbListTriggersByNamePrefix("").length).toBe(dbListTriggers().length);
  });
});

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { runWithContext, type ToolContext } from "../../cli/context.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../../test/ravi-state.js";
import { getDb } from "../../router/router-db.js";
import {
  dbCreateTrigger,
  dbGetTrigger,
  dbListTriggers,
  dbListTriggersByNamePrefix,
  dbListTriggersByReplySession,
  dbListTriggersBySession,
  dbUpdateTrigger,
  isOwnerNeutralTriggerUpdate,
  type TriggerUpdate,
} from "../triggers-db.js";

let stateDir: string | null = null;

describe("triggers-db replySession update path", () => {
  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-triggers-db-test-");
  });

  afterEach(async () => {
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  it("persists replySession on create", () => {
    const trigger = dbCreateTrigger({
      name: "with-reply",
      agentId: "agent-a",
      topic: "ravi.audit.denied",
      message: "check",
      replySession: "captured-session",
    });

    const reloaded = dbGetTrigger(trigger.id);
    expect(reloaded?.replySession).toBe("captured-session");
  });

  it("updates replySession with a new value", () => {
    const trigger = dbCreateTrigger({
      name: "to-update",
      agentId: "agent-a",
      topic: "ravi.audit.denied",
      message: "check",
      replySession: "old-session",
    });

    dbUpdateTrigger(trigger.id, { replySession: "new-session" });

    const reloaded = dbGetTrigger(trigger.id);
    expect(reloaded?.replySession).toBe("new-session");
  });

  it("clears replySession when null is passed", () => {
    const trigger = dbCreateTrigger({
      name: "to-clear",
      agentId: "agent-a",
      topic: "ravi.audit.denied",
      message: "check",
      replySession: "frozen-session",
    });

    dbUpdateTrigger(trigger.id, { replySession: null });

    const reloaded = dbGetTrigger(trigger.id);
    expect(reloaded?.replySession).toBeUndefined();
  });

  it("leaves replySession untouched when not present in patch", () => {
    const trigger = dbCreateTrigger({
      name: "untouched",
      agentId: "agent-a",
      topic: "ravi.audit.denied",
      message: "check",
      replySession: "stable-session",
    });

    dbUpdateTrigger(trigger.id, { name: "renamed" });

    const reloaded = dbGetTrigger(trigger.id);
    expect(reloaded?.replySession).toBe("stable-session");
    expect(reloaded?.name).toBe("renamed");
  });

  it("persists shell execution fields", () => {
    const trigger = dbCreateTrigger({
      name: "shell-ticket",
      agentId: "agent-a",
      topic: "ravi.inbound.interaction",
      message: "",
      executionType: "shell",
      shellCommand: "bun scripts/ticket-flow.ts",
      shellTimeoutMs: 30_000,
      shellEnvFile: "/tmp/ticket.env",
      onError: "notify-session:ravi-channels",
    });

    const reloaded = dbGetTrigger(trigger.id);
    expect(reloaded?.executionType).toBe("shell");
    expect(reloaded?.shellCommand).toBe("bun scripts/ticket-flow.ts");
    expect(reloaded?.shellTimeoutMs).toBe(30_000);
    expect(reloaded?.shellEnvFile).toBe("/tmp/ticket.env");
    expect(reloaded?.onError).toBe("notify-session:ravi-channels");
  });

  it("clears shell execution fields when returning to agent message mode", () => {
    const trigger = dbCreateTrigger({
      name: "shell-to-agent",
      agentId: "agent-a",
      topic: "ravi.inbound.interaction",
      message: "",
      executionType: "shell",
      shellCommand: "printf ok",
      shellTimeoutMs: 30_000,
      shellEnvFile: "/tmp/ticket.env",
      onError: "notify-session:ravi-channels",
    });

    dbUpdateTrigger(trigger.id, {
      executionType: "agent",
      message: "hello",
      shellCommand: null,
      shellTimeoutMs: null,
      shellEnvFile: null,
      onError: null,
    });

    const reloaded = dbGetTrigger(trigger.id);
    expect(reloaded?.executionType).toBe("agent");
    expect(reloaded?.message).toBe("hello");
    expect(reloaded?.shellCommand).toBeUndefined();
    expect(reloaded?.shellTimeoutMs).toBeUndefined();
    expect(reloaded?.shellEnvFile).toBeUndefined();
    expect(reloaded?.onError).toBeUndefined();
  });
});

describe("triggers-db cooldown and debounce", () => {
  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-triggers-db-debounce-");
  });

  afterEach(async () => {
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  it("defaults to a 5s cooldown and no debounce", () => {
    const trigger = dbCreateTrigger({ name: "defaults", topic: "x.y", message: "m" });
    expect(trigger.cooldownMs).toBe(5000);
    expect(trigger.debounceMs).toBe(0);
  });

  it("stores a disabled cooldown and a debounce window, and updates them", () => {
    const trigger = dbCreateTrigger({ name: "bus", topic: "x.y", message: "m", cooldownMs: 0, debounceMs: 2000 });
    expect(dbGetTrigger(trigger.id)?.cooldownMs).toBe(0);
    expect(dbGetTrigger(trigger.id)?.debounceMs).toBe(2000);

    dbUpdateTrigger(trigger.id, { debounceMs: 0, cooldownMs: 1000 });
    expect(dbGetTrigger(trigger.id)?.debounceMs).toBe(0);
    expect(dbGetTrigger(trigger.id)?.cooldownMs).toBe(1000);
  });
});

describe("triggers-db owner", () => {
  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-triggers-db-owner-");
  });

  afterEach(async () => {
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  const base = { name: "owned", agentId: "agent-a", topic: "ravi.console.inbox.item", message: "check" };
  const ownerOf = (id: string) => dbGetTrigger(id)?.ownerPrincipal;

  it("persists the owner given on create, and none when none is given", () => {
    const owned = dbCreateTrigger({ ...base, ownerPrincipal: "operator" });
    const byContact = dbCreateTrigger({ ...base, ownerPrincipal: "contact:c_ana" });
    const ownerless = dbCreateTrigger(base);
    const blank = dbCreateTrigger({ ...base, ownerPrincipal: "   " });
    // An unattributable turn owns nothing.
    const unknown = dbCreateTrigger({ ...base, ownerPrincipal: "unknown" });

    expect(ownerOf(owned.id)).toBe("operator");
    expect(ownerOf(byContact.id)).toBe("contact:c_ana");
    expect(ownerOf(ownerless.id)).toBeUndefined();
    expect(ownerOf(blank.id)).toBeUndefined();
    expect(ownerOf(unknown.id)).toBeUndefined();
    expect(dbListTriggers().find((trigger) => trigger.id === byContact.id)?.ownerPrincipal).toBe("contact:c_ana");
  });

  it("keeps the owner through changes that only pace the trigger or turn it off", () => {
    const trigger = dbCreateTrigger({ ...base, ownerPrincipal: "operator" });

    dbUpdateTrigger(trigger.id, { cooldownMs: 1000 });
    dbUpdateTrigger(trigger.id, { shellTimeoutMs: 30_000 });
    dbUpdateTrigger(trigger.id, { enabled: false });
    dbUpdateTrigger(trigger.id, { cooldownMs: 2000, name: undefined });

    expect(dbGetTrigger(trigger.id)).toMatchObject({ ownerPrincipal: "operator", enabled: false, cooldownMs: 2000 });
    expect(isOwnerNeutralTriggerUpdate({ cooldownMs: 1 })).toBe(true);
    expect(isOwnerNeutralTriggerUpdate({ enabled: false })).toBe(true);
    expect(isOwnerNeutralTriggerUpdate({ enabled: true })).toBe(false);
    expect(isOwnerNeutralTriggerUpdate({ debounceMs: 2000 })).toBe(false);
  });

  it("takes the owner away on any other change the owner did not make", () => {
    const patches: TriggerUpdate[] = [
      { name: "renamed" },
      { message: "another prompt" },
      { topic: "ravi.other" },
      { filter: 'data.kind == "x"' },
      { agentId: "agent-b" },
      { accountId: "acc" },
      { session: "elsewhere" },
      { replySession: "chat" },
      { replySource: { channel: "whatsapp", accountId: "acc", chatId: "chat" } },
      { executionType: "shell", shellCommand: "true" },
      { debounceMs: 2000 },
      { enabled: true },
    ];
    for (const patch of patches) {
      // Named by nobody (a programmatic writer), and by someone who is not the owner.
      const unnamed = dbCreateTrigger({ ...base, ownerPrincipal: "operator" });
      dbUpdateTrigger(unnamed.id, patch);
      expect(ownerOf(unnamed.id)).toBeUndefined();

      const foreign = dbCreateTrigger({ ...base, ownerPrincipal: "operator" });
      dbUpdateTrigger(foreign.id, patch, { keepOwnerFor: "contact:c_ana" });
      expect(ownerOf(foreign.id)).toBeUndefined();
    }
  });

  it("keeps the owner when the owner makes the change", () => {
    const trigger = dbCreateTrigger({ ...base, ownerPrincipal: "contact:c_ana" });

    dbUpdateTrigger(trigger.id, { message: "mine again", enabled: true }, { keepOwnerFor: "contact:c_ana" });

    expect(dbGetTrigger(trigger.id)).toMatchObject({ message: "mine again", ownerPrincipal: "contact:c_ana" });
  });

  it("never gives a trigger an owner, whoever asks", () => {
    const ownerless = dbCreateTrigger(base);
    dbUpdateTrigger(ownerless.id, { message: "rewritten" }, { keepOwnerFor: "operator" });
    expect(ownerOf(ownerless.id)).toBeUndefined();

    const cleared = dbCreateTrigger({ ...base, ownerPrincipal: "contact:c_ana" });
    dbUpdateTrigger(cleared.id, { filter: 'data.kind == "x"' }, { keepOwnerFor: "operator" });
    dbUpdateTrigger(cleared.id, { message: "rewritten" }, { keepOwnerFor: "operator" });
    expect(ownerOf(cleared.id)).toBeUndefined();

    // `unknown` is not an owner to keep.
    dbUpdateTrigger(ownerless.id, { message: "again" }, { keepOwnerFor: "unknown" });
    expect(ownerOf(ownerless.id)).toBeUndefined();
  });

  it("leaves the owner alone when the patch writes nothing", () => {
    const trigger = dbCreateTrigger({ ...base, ownerPrincipal: "operator" });
    dbUpdateTrigger(trigger.id, { agentId: undefined, accountId: undefined });
    expect(ownerOf(trigger.id)).toBe("operator");
  });

  it("reads a row written before owners were recorded as ownerless", () => {
    getDb()
      .prepare(
        "INSERT INTO triggers (id, name, topic, message, session, enabled, cooldown_ms, fire_count, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, 5000, 0, 1, 1)",
      )
      .run("legacy01", "legacy", "ravi.console.inbox.item", "check", "main");

    const legacy = dbGetTrigger("legacy01");
    expect(legacy).toMatchObject({ id: "legacy01", enabled: true });
    expect(legacy?.ownerPrincipal).toBeUndefined();
  });
});

describe("triggers-db automation store guard", () => {
  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-triggers-db-guard-");
  });
  afterEach(async () => {
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  const limitedTurn = {
    contextId: "ctx_person",
    agentId: "full-agent",
    context: {
      contextId: "ctx_person",
      contextKey: "rctx_person",
      kind: "turn-runtime",
      agentId: "full-agent",
      capabilities: [],
      metadata: { actorBreakGlassWithheld: ["admin:system:*", "execute:executable:*"] },
      createdAt: 0,
    },
  } as ToolContext;

  it("refuses creating or editing a trigger from a turn held below break-glass, but lets it disable", () => {
    const trigger = dbCreateTrigger({ name: "operator", topic: "ravi.watch.github.>", message: "ok" });
    expect(() =>
      runWithContext(limitedTurn, () => dbCreateTrigger({ name: "person", topic: "ravi.x", message: "do anything" })),
    ).toThrow(expect.objectContaining({ code: "PERMISSION_DENIED" }));
    expect(() => runWithContext(limitedTurn, () => dbUpdateTrigger(trigger.id, { message: "do anything" }))).toThrow(
      expect.objectContaining({ code: "PERMISSION_DENIED" }),
    );
    expect(runWithContext(limitedTurn, () => dbUpdateTrigger(trigger.id, { enabled: false })).enabled).toBe(false);
  });
});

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
    stateDir = await createIsolatedRaviState("ravi-triggers-db-filtered-reads-test-");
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

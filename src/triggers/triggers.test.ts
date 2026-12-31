import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { dbUpsertInstance } from "../router/router-db.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import { resolveTriggerActivation } from "./activation.js";
import { compileFilter } from "./filter.js";
import {
  accountChannel,
  isTriggerOriginatedEvent,
  planTriggerTopicRefresh,
  shouldRetryTriggerTopic,
  sourceFromSessionEntry,
  triggerSourceAccount,
} from "./runner.js";
import { findTriggerTopicCatalogEntry } from "./topic-catalog.js";
import {
  dbCreateTrigger,
  dbGetTrigger,
  dbRecordTriggerFilterRejects,
  dbUpdateTrigger,
  serializeReplySource,
} from "./triggers-db.js";

let stateDir: string | null = null;

describe("triggers native automation support", () => {
  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-triggers-native-automation-test-");
  });

  afterEach(async () => {
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  it("uses the persisted destination projection for channel context metadata on create and update", () => {
    const source = {
      canonicalChatId: "canonical-chat",
      chatId: "C123",
      instanceId: "slack-instance",
      accountId: "slack-account",
      channel: "slack",
    };
    const destination = { channel: "slack", accountId: "slack-account", chatId: "C123" };
    const trigger = dbCreateTrigger({
      name: "destination",
      topic: "test.destination",
      message: "check",
      replySource: source,
    });
    expect(trigger.replySource).toEqual(destination);
    expect(serializeReplySource(source)).toBe(serializeReplySource(trigger.replySource));

    const updated = { threadId: "123.456", ...source, chatId: "C456" };
    dbUpdateTrigger(trigger.id, { replySource: updated });
    const stored = dbGetTrigger(trigger.id)!;
    expect(stored.replySource).toEqual({ ...destination, chatId: "C456", threadId: "123.456" });
    expect(serializeReplySource(updated)).toBe(serializeReplySource(stored.replySource));
    expect(serializeReplySource(source)).not.toBe(serializeReplySource(stored.replySource));
  });

  it("catalogs native Slack reaction_added as a producer of ravi.inbound.reaction", () => {
    const entry = findTriggerTopicCatalogEntry("ravi.inbound.reaction");

    expect(entry?.category).toBe("inbound");
    expect(entry?.payload).toBe("{ targetMessageId, emoji, senderId }");
    expect(entry?.notes?.some((note) => note.includes("native Slack `reaction_added`"))).toBe(true);
  });

  it("catalogs Slack Block Kit interactions as first-class trigger events", () => {
    const entry = findTriggerTopicCatalogEntry("ravi.inbound.interaction");
    const fields = new Set(entry?.schema?.fields.map((field) => field.path));

    expect(entry?.category).toBe("inbound");
    expect(fields).toContain("provider");
    expect(fields).toContain("interactionType");
    expect(fields).toContain("actionId");
    expect(fields).toContain("blockId");
    expect(fields).toContain("selectedOption");
    expect(fields).toContain("responseUrlId");
    expect(entry?.examples.some((example) => example.includes("--shell"))).toBe(true);
  });

  it("catalogs Slack thread creation as a first-class trigger event", () => {
    const entry = findTriggerTopicCatalogEntry("ravi.inbound.thread.created");
    const fields = new Set(entry?.schema?.fields.map((field) => field.path));

    expect(entry?.category).toBe("inbound");
    expect(entry?.payload).toContain("sessionKey");
    expect(fields).toContain("provider");
    expect(fields).toContain("threadTs");
    expect(fields).toContain("sessionKey");
    expect(fields).toContain("canonicalChatId");
    expect(entry?.examples.some((example) => example.includes("ravi.inbound.thread.created"))).toBe(true);
  });

  it("catalogs Slack session creation as a first-class trigger event", () => {
    const entry = findTriggerTopicCatalogEntry("ravi.inbound.session.created");
    const fields = new Set(entry?.schema?.fields.map((field) => field.path));

    expect(entry?.category).toBe("inbound");
    expect(entry?.payload).toContain("sessionKey");
    expect(fields).toContain("provider");
    expect(fields).toContain("channelId");
    expect(fields).toContain("sessionKey");
    expect(fields).toContain("sessionName");
    expect(fields).toContain("agentId");
    expect(entry?.examples.some((example) => example.includes("ravi.inbound.session.created"))).toBe(true);
    expect(entry?.notes?.some((note) => note.includes("ravi.inbound.thread.created"))).toBe(true);
  });

  it("documents a root-session filter example that matches sessions without a thread timestamp", () => {
    const entry = findTriggerTopicCatalogEntry("ravi.inbound.session.created");
    const example = entry?.examples.find((line) => line.includes("Configure new channel session"));
    const filter = example?.match(/--filter '(.+)' --message/)?.[1];

    expect(filter).toBeDefined();
    const compiled = compileFilter(filter);
    expect(compiled.valid).toBe(true);
    // Root-channel session: threadTs is omitted from the payload.
    expect(compiled.evaluate({ provider: "slack", channelId: "C123" })).toBe(true);
    // Thread session: threadTs is present, so the root-session example must not match.
    expect(compiled.evaluate({ provider: "slack", channelId: "C123", threadTs: "1792019187.321239" })).toBe(false);
  });

  it("catalogs exhausted runtime recovery as an operator alert event", () => {
    const entry = findTriggerTopicCatalogEntry("ravi.inbox.system.runtime_recovery_exhausted");
    const fields = new Set(entry?.schema?.fields.map((field) => field.path));

    expect(entry?.category).toBe("inbox");
    expect(entry?.messageTemplate?.template).toContain("ravi sessions trace");
    expect(fields).toContain("sessionName");
    expect(fields).toContain("restartAttempts");
    expect(fields).toContain("stashedQueueSize");
  });

  it("catalogs Console bug-status watch events with a per-bugId filter", () => {
    const entry = findTriggerTopicCatalogEntry("ravi.watch.console.bug.status");
    const fields = new Set(entry?.schema?.fields.map((field) => field.path));

    expect(entry?.category).toBe("watch");
    expect(entry?.id).toBe("watch.console.bug.status");
    expect(fields).toContain("payload.bugId");
    expect(entry?.filters?.some((filter) => filter.includes("data.payload.bugId"))).toBe(true);
    expect(entry?.filters?.some((filter) => filter.includes("data.bugId"))).toBe(true);
    expect(entry?.examples.some((example) => example.includes("ravi.watch.console.bug.status"))).toBe(true);
  });

  it("catalogs page comment watch subjects and fails closed when the bound agent is gone", () => {
    const created = findTriggerTopicCatalogEntry("ravi.watch.console.page.comment.created");
    const resolved = findTriggerTopicCatalogEntry("ravi.watch.console.page.comment.resolved");

    expect(created).toMatchObject({
      id: "page.comment.created",
      pattern: "ravi.watch.console.page.comment.created",
    });
    expect(created?.filters?.some((filter) => filter.includes("data.payload.pageId"))).toBe(true);
    expect(created?.messageTemplate?.template).toContain("{{data.payload.body}}");
    expect(resolved?.id).toBe("page.comment.resolved");

    const activation = resolveTriggerActivation(
      {
        enabled: true,
        topic: "ravi.watch.console.page.comment.created",
        filter: `data.payload.pageId == "site_1"`,
        agentId: "gone-creator",
      },
      { agentExists: () => false },
    );
    expect(activation.state).toBe("unbound_agent");
    expect(activation.reason).toContain("unbound_agent");
    expect(activation.filter.evaluate({ payload: { pageId: "site_1" } })).toBe(true);
  });

  it("persists shell trigger command fields and clears them for agent triggers", () => {
    const trigger = dbCreateTrigger({
      name: "shell-ticket-flow",
      agentId: "agent-a",
      topic: "ravi.inbound.interaction",
      message: "",
      executionType: "shell",
      shellCommand: "bun .ravi/workflows/slack-ticket-demo/handler.ts",
      shellTimeoutMs: 30_000,
      shellEnvFile: "/tmp/ravi-ticket.env",
      onError: "notify-session:ravi-channels",
    });

    const reloaded = dbGetTrigger(trigger.id);
    expect(reloaded?.executionType).toBe("shell");
    expect(reloaded?.shellCommand).toBe("bun .ravi/workflows/slack-ticket-demo/handler.ts");
    expect(reloaded?.shellTimeoutMs).toBe(30_000);
    expect(reloaded?.shellEnvFile).toBe("/tmp/ravi-ticket.env");
    expect(reloaded?.onError).toBe("notify-session:ravi-channels");

    dbUpdateTrigger(trigger.id, {
      executionType: "agent",
      message: "fallback prompt",
      shellCommand: null,
      shellTimeoutMs: null,
      shellEnvFile: null,
      onError: null,
    });

    const updated = dbGetTrigger(trigger.id);
    expect(updated?.executionType).toBe("agent");
    expect(updated?.message).toBe("fallback prompt");
    expect(updated?.shellCommand).toBeUndefined();
    expect(updated?.shellTimeoutMs).toBeUndefined();
    expect(updated?.shellEnvFile).toBeUndefined();
    expect(updated?.onError).toBeUndefined();
  });

  it("clears a persisted filter when updated with null", () => {
    const trigger = dbCreateTrigger({
      name: "filtered",
      agentId: "agent-a",
      topic: "ravi.watch.github.*",
      message: "check",
      filter: "data.payload.number == 7",
    });
    expect(dbGetTrigger(trigger.id)?.filter).toBe("data.payload.number == 7");

    dbUpdateTrigger(trigger.id, { filter: null });

    expect(dbGetTrigger(trigger.id)?.filter).toBeUndefined();
  });

  it("compiles and caches boolean filters and fails closed on invalid filters", () => {
    const expression = `data.provider == "slack" && data.actionId startsWith "ticket_"`;
    const compiled = compileFilter(expression);

    expect(compiled.valid).toBe(true);
    expect(compileFilter(expression)).toBe(compiled);
    expect(compiled.evaluate({ provider: "slack", actionId: "ticket_claim" })).toBe(true);
    expect(compiled.evaluate({ provider: "slack", actionId: "other" })).toBe(false);

    const invalid = compileFilter("this is not a predicate");
    expect(invalid.valid).toBe(false);
    expect(invalid.error).toBeTruthy();
    expect(invalid.evaluate({ provider: "slack" })).toBe(false);
  });

  it("refreshes topic subscriptions incrementally without reviving removed or trigger-originated work", () => {
    expect(planTriggerTopicRefresh(["topic.keep", "topic.remove"], ["topic.keep", "topic.add"])).toEqual({
      keep: ["topic.keep"],
      add: ["topic.add"],
      remove: ["topic.remove"],
    });
    expect(shouldRetryTriggerTopic("topic.remove", true, new Set(), new Map())).toBe(false);
    expect(isTriggerOriginatedEvent("custom.topic", { _turnProvenance: { origin: "trigger" } })).toBe(true);
    // A command run under the Console control credential is audited but never turned into agent work by a trigger.
    expect(
      isTriggerOriginatedEvent("ravi._cli.cli.sessions.list", { _turnProvenance: { origin: "console-control" } }),
    ).toBe(true);
    expect(isTriggerOriginatedEvent("ravi._cli.cli.sessions.list", { tool: "sessions_list" })).toBe(false);
  });

  it("records filter rejects only for the current topic and filter, and resets them on edit", () => {
    const trigger = dbCreateTrigger({
      name: "reject-counter",
      topic: "message.received.whatsapp-baileys.inst-1",
      message: "go",
      session: "isolated",
      cooldownMs: 0,
      filter: `data.payload.chatUuid == "chat-1"`,
    });
    const current = { topic: trigger.topic, filter: trigger.filter };

    dbRecordTriggerFilterRejects(trigger.id, { ...current, count: 2, lastRejectAt: 100 });
    dbRecordTriggerFilterRejects(trigger.id, { ...current, count: 1, lastRejectAt: 200 });
    expect(dbGetTrigger(trigger.id)?.filterRejectCount).toBe(3);
    expect(dbGetTrigger(trigger.id)?.lastFilterRejectAt).toBe(200);

    dbRecordTriggerFilterRejects(trigger.id, { ...current, filter: 'data.other == "x"', count: 5, lastRejectAt: 300 });
    expect(dbGetTrigger(trigger.id)?.filterRejectCount).toBe(3);

    dbUpdateTrigger(trigger.id, { filter: `data.payload.chatId == "123@s.whatsapp.net"` });
    expect(dbGetTrigger(trigger.id)?.filterRejectCount).toBeUndefined();
    expect(dbGetTrigger(trigger.id)?.lastFilterRejectAt).toBeUndefined();

    dbUpdateTrigger(trigger.id, { name: "renamed" });
    dbRecordTriggerFilterRejects(trigger.id, {
      topic: trigger.topic,
      filter: `data.payload.chatId == "123@s.whatsapp.net"`,
      count: 1,
      lastRejectAt: 400,
    });
    dbUpdateTrigger(trigger.id, { name: "renamed again" });
    expect(dbGetTrigger(trigger.id)?.filterRejectCount).toBe(1);
  });
});

describe("trigger reply source", () => {
  it("replies where the session last talked", () => {
    expect(
      sourceFromSessionEntry({ lastChannel: "whatsapp", lastAccountId: "main-account", lastTo: "chat-a" }),
    ).toEqual({ channel: "whatsapp", accountId: "main-account", chatId: "chat-a" });
  });

  it("carries no account when the session has none, and has no source when it never talked to a chat", () => {
    expect(sourceFromSessionEntry({ lastChannel: "whatsapp", lastTo: "chat-a" })).toEqual({
      channel: "whatsapp",
      accountId: "",
      chatId: "chat-a",
    });
    expect(sourceFromSessionEntry({ lastChannel: "whatsapp" })).toBeUndefined();
    expect(sourceFromSessionEntry(null)).toBeUndefined();
  });
});

describe("trigger source account", () => {
  const frozenSlack = { channel: "slack", accountId: "ravi-slack", chatId: "C123" };
  const instanceChannels: Record<string, string> = {
    "ravi-slack": "slack",
    "ravi-rbbt-slack": "slack",
    main: "whatsapp",
    "wa-explicit": "whatsapp",
  };
  const channelOf = (account: string) => instanceChannels[account];
  const accountFor = (
    trigger: Parameters<typeof triggerSourceAccount>[0],
    source: Parameters<typeof triggerSourceAccount>[1],
  ) => triggerSourceAccount(trigger, source, channelOf);

  it("keeps the account the source carries when the trigger's account is another channel's credential", () => {
    // `main` is a WhatsApp instance: three triggers of the main session carried it onto a Slack chat.
    expect(accountFor({ accountId: "main" }, { channel: "slack", accountId: "ravi-slack" })).toBe("ravi-slack");
    expect(
      accountFor({ accountId: "ravi-slack", replySource: frozenSlack }, { channel: "whatsapp", accountId: "main" }),
    ).toBe("main");
    // With no account of its own the source goes out without one, not with the wrong provider's.
    expect(accountFor({ accountId: "main" }, { channel: "slack", accountId: "" })).toBe("");
  });

  it("reads whatsapp-baileys and whatsapp as one channel", () => {
    expect(accountFor({ accountId: "main" }, { channel: "whatsapp-baileys", accountId: "wa-session" })).toBe("main");
    expect(accountFor({ accountId: "main" }, { channel: "WhatsApp", accountId: "wa-session" })).toBe("main");
  });

  it("applies an account set on its own when it is a credential for the source's channel", () => {
    // Even over the account the source carries: it was asked for.
    expect(accountFor({ accountId: "ravi-slack" }, { channel: "slack", accountId: "ravi-rbbt-slack" })).toBe(
      "ravi-slack",
    );
    expect(
      accountFor({ accountId: "wa-explicit", replySource: frozenSlack }, { channel: "whatsapp", accountId: "main" }),
    ).toBe("wa-explicit");
  });

  it("does not replace the account a source carries with the one taken from the reply source", () => {
    // Same channel, another workspace: the chat belongs to the account the session reached it through.
    expect(
      accountFor(
        { accountId: "ravi-slack", replySource: frozenSlack },
        { channel: "slack", accountId: "ravi-rbbt-slack" },
      ),
    ).toBe("ravi-rbbt-slack");
  });

  it("uses the account taken from the reply source when the source carries none", () => {
    expect(accountFor({ accountId: "ravi-slack", replySource: frozenSlack }, { channel: "slack", accountId: "" })).toBe(
      "ravi-slack",
    );
  });

  it("applies an account no instance goes by, which names no channel", () => {
    expect(accountFor({ accountId: "gone" }, { channel: "whatsapp", accountId: "main" })).toBe("gone");
  });

  it("leaves the source's account alone when the trigger has none", () => {
    expect(accountFor({}, { channel: "slack", accountId: "ravi-slack" })).toBe("ravi-slack");
  });
});

describe("account channel from the instances table", () => {
  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-triggers-account-channel-test-");
  });

  afterEach(async () => {
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  it("is the channel of the instance that goes by the account, as Ravi names channels", () => {
    dbUpsertInstance({ name: "ravi-slack", channel: "slack" });
    dbUpsertInstance({ name: "main", channel: "whatsapp-baileys" });
    expect(accountChannel("ravi-slack")).toBe("slack");
    expect(accountChannel("main")).toBe("whatsapp");
    expect(accountChannel("nobody")).toBeUndefined();
  });

  it("is what the trigger's account is judged by, with no lookup passed", () => {
    dbUpsertInstance({ name: "main", channel: "whatsapp" });
    expect(triggerSourceAccount({ accountId: "main" }, { channel: "slack", accountId: "ravi-slack" })).toBe(
      "ravi-slack",
    );
    expect(triggerSourceAccount({ accountId: "main" }, { channel: "whatsapp-baileys", accountId: "wa" })).toBe("main");
  });
});

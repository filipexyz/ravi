import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import type { CliCommandAccessInput } from "../../cli/command-access.js";
import { getOrCreateSession } from "../../router/index.js";
import type { ContextCapability } from "../../router/router-db.js";
import type { RouterConfig, SessionEntry } from "../../router/types.js";
import type { RuntimeControlResult } from "../../runtime/types.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../../test/ravi-state.js";
import type { SlackPrivateCard, SlackPrivateCardTarget } from "./private-card.js";
import type { SlackCommandAudit, SlackCommandDeps } from "./slash-command-handler.js";
import { registerInboundSlackThread } from "./thread-lifecycle-store.js";
import {
  handleSlackThreadShortcut,
  parseSlackThreadShortcutEvent,
  SLACK_THREAD_SHORTCUTS_QUEUE_GROUP,
  SLACK_THREAD_SHORTCUTS_TOPIC,
  SLACK_THREAD_STATUS_SHORTCUT_ID,
  startSlackThreadShortcuts,
  stopSlackThreadShortcuts,
} from "./thread-shortcuts.js";

const NOW = 1_800_000_000_000;
const ACCOUNT = "ravi-slack";
const INSTANCE = "slack-instance";
const CONTACT = "contact-ana";
/** The root of the thread: Slack keeps it as the `thread_ts` of every message in it. */
const ROOT_TS = "1795189835.360089";
/** A reply in that thread, the message a person picks the shortcut on. */
const REPLY_TS = "1795189999.000200";
const PARENT_KEY = "agent:main:main";
const CHILD_KEY = "agent:main:main:thread:1795189835.360089";

let stateDir: string | null = null;

beforeEach(async () => {
  stateDir = await createIsolatedRaviState("ravi-slack-thread-shortcuts-");
});

afterEach(async () => {
  await stopSlackThreadShortcuts();
  await cleanupIsolatedRaviState(stateDir);
  stateDir = null;
});

function shortcut(overrides: Record<string, unknown> = {}) {
  return {
    provider: "slack",
    source: "slack.socket_mode",
    accountId: ACCOUNT,
    instanceId: INSTANCE,
    routeAccountId: ACCOUNT,
    envelopeId: "env-1",
    interactionType: "message_action",
    callbackId: SLACK_THREAD_STATUS_SHORTCUT_ID,
    teamId: "T0TEAM",
    userId: "U0PERSON",
    channelId: "C0CHAN",
    messageTs: REPLY_TS,
    threadTs: ROOT_TS,
    triggerId: "trigger-1",
    responseUrlId: "handle-1",
    responseUrlPresent: true,
    receivedAt: NOW,
    ...overrides,
  };
}

function session(): SessionEntry {
  return {
    sessionKey: PARENT_KEY,
    name: "main",
    agentId: "main",
    agentCwd: "/tmp/main",
    createdAt: 1,
    updatedAt: 1,
  } as SessionEntry;
}

function cap(permission: string, objectType: string, objectId: string): ContextCapability {
  return { permission, objectType, objectId, source: "test" } as ContextCapability;
}

const READER: ContextCapability[] = [cap("access", "session", "main")];
const CONTROLLER: ContextCapability[] = [cap("access", "session", "main"), cap("modify", "session", "main")];

interface Harness {
  deps: SlackCommandDeps;
  /** What went out through the response handle of the interaction. */
  replies: Array<Record<string, unknown>>;
  /** The private cards: where they were sent and what they said. */
  cards: Array<{ target: SlackPrivateCardTarget; card: SlackPrivateCard }>;
  audits: SlackCommandAudit[];
  calls: { close: Array<[string, string]>; interrupted: string[]; access: CliCommandAccessInput[] };
}

/** The real thread store and the real session lookup; only the effects are faked. */
function harness(
  options: { capabilities?: ContextCapability[]; contact?: string | null; cardFails?: boolean } = {},
): Harness {
  const replies: Array<Record<string, unknown>> = [];
  const cards: Harness["cards"] = [];
  const audits: SlackCommandAudit[] = [];
  const calls: Harness["calls"] = { close: [], interrupted: [], access: [] };
  const deps: SlackCommandDeps = {
    now: () => NOW,
    routerConfig: () => ({}) as RouterConfig,
    respond: async ({ payload }) => {
      replies.push(payload);
    },
    deliverPrivate: async (target, card) => {
      if (options.cardFails) throw new Error("Slack did not confirm the private card");
      cards.push({ target, card });
    },
    contactForSlackUser: () => (options.contact === undefined ? CONTACT : options.contact),
    resolveSession: () => ({ kind: "session", session: session(), agentId: "main" }),
    capabilitiesFor: () => options.capabilities ?? CONTROLLER,
    inheritedAccess: async (operation) => ({
      group: operation === "interrupt" ? "sessions.runtime" : "sessions",
      command: operation,
      access: { kind: "mutate", resource: "sessions", action: operation, risk: "medium" },
    }),
    commandAccess: (input) => {
      calls.access.push(input);
      return { allowed: true, errorMessage: "", attempted: [] };
    },
    activity: () => ({ busy: false, lastActivityAt: NOW - 12 * 60_000 }),
    closeThread: async (parent, ref) => {
      calls.close.push([parent, ref]);
      return { kind: "closed", name: "main-t-card", changed: true };
    },
    interrupt: async (target) => {
      calls.interrupted.push(target.sessionKey);
      return { ok: true, operation: "turn.interrupt" } as RuntimeControlResult;
    },
    audit: (entry) => {
      audits.push(entry);
    },
  };
  return { deps, replies, cards, audits, calls };
}

function text(value: { text?: unknown } | undefined): string {
  return String(value?.text ?? "");
}

function registerThread(overrides: { parent?: string } = {}) {
  const child = getOrCreateSession(CHILD_KEY, "main", "/tmp/main", { name: "main-t-card" });
  registerInboundSlackThread({
    requestId: "req-card",
    parentSessionKey: overrides.parent ?? PARENT_KEY,
    parentSessionName: "main",
    childSessionKey: CHILD_KEY,
    childSessionName: "main-t-card",
    accountId: ACCOUNT,
    instanceId: INSTANCE,
    platformChatId: "C0CHAN",
    threadCanonicalChatId: "chat-card",
    providerThreadId: ROOT_TS,
    seenAt: NOW - 3_600_000,
  });
  return child;
}

describe("a shortcut names the thread of the chat it was used in, not another chat's with the same root (review N1 and N2 of #945)", () => {
  const OTHER_CHILD_KEY = `${CHILD_KEY}#other`;

  /** The same root ts in another channel of the same parent session, and the newer of the two: what an unscoped lookup would pick. */
  function registerBoth() {
    const own = registerThread();
    getOrCreateSession(OTHER_CHILD_KEY, "main", "/tmp/main", { name: "main-t-other-chat" });
    registerInboundSlackThread({
      requestId: "req-other-chat",
      parentSessionKey: PARENT_KEY,
      parentSessionName: "main",
      childSessionKey: OTHER_CHILD_KEY,
      childSessionName: "main-t-other-chat",
      accountId: ACCOUNT,
      instanceId: INSTANCE,
      platformChatId: "C0OTHER",
      threadCanonicalChatId: "chat-other",
      providerThreadId: ROOT_TS,
      seenAt: NOW - 60_000,
    });
    return own;
  }

  it("status answers with the thread of the chat the shortcut was picked in", async () => {
    registerBoth();
    const h = harness({ capabilities: READER });

    await handleSlackThreadShortcut(shortcut(), h.deps);

    expect(text(h.cards[0]?.card)).toContain("*Thread* `main-t-card`");
    expect(text(h.cards[0]?.card)).not.toContain("main-t-other-chat");
  });
});

describe("which interactions are the status shortcut", () => {
  it("reads the status shortcut and names the thread by its root, wherever in it the message is", () => {
    expect(parseSlackThreadShortcutEvent(shortcut())).toEqual({
      kind: "shortcut",
      action: "status",
      threadTs: ROOT_TS,
      accountId: ACCOUNT,
      instanceId: INSTANCE,
      routeAccountId: ACCOUNT,
      channelId: "C0CHAN",
      userId: "U0PERSON",
      receivedAt: NOW,
      envelopeId: "env-1",
      responseUrlId: "handle-1",
    });
  });

  it("takes the message itself as the root when it starts the thread and has no thread_ts of its own", () => {
    expect(parseSlackThreadShortcutEvent(shortcut({ threadTs: undefined, messageTs: ROOT_TS }))).toMatchObject({
      threadTs: ROOT_TS,
    });
  });

  it("does not read the retired Fechar and Parar shortcuts: closing and stopping are typed commands", () => {
    expect(parseSlackThreadShortcutEvent(shortcut({ callbackId: "ravi_close_thread" }))).toBeNull();
    expect(parseSlackThreadShortcutEvent(shortcut({ callbackId: "ravi_stop_thread" }))).toBeNull();
  });

  it("ignores everything else: other shortcuts, other interaction types, other providers, a message with no usable ts", () => {
    const refused = [
      shortcut({ callbackId: "someone_elses_shortcut" }),
      shortcut({ callbackId: undefined }),
      // A global shortcut has no message, and a click is not a shortcut.
      shortcut({ interactionType: "shortcut" }),
      shortcut({ interactionType: "view_submission" }),
      shortcut({ interactionType: "block_actions" }),
      shortcut({ provider: "discord" }),
      shortcut({ source: "other" }),
      shortcut({ threadTs: undefined, messageTs: undefined }),
      // Not a Slack timestamp: nothing here may become another word of the command.
      shortcut({ threadTs: "main-t-1" }),
      shortcut({ threadTs: "1795189835.360089 stop" }),
      shortcut({ userId: "" }),
      shortcut({ channelId: undefined }),
      shortcut({ accountId: undefined }),
      // A tap with no arrival time cannot be held to the freshness window.
      shortcut({ receivedAt: undefined }),
      shortcut({ receivedAt: Number.NaN }),
      null,
      "text",
      [],
    ];
    for (const data of refused) expect(parseSlackThreadShortcutEvent(data)).toBeNull();
  });
});

describe("a shortcut becomes the same command, with the authority of the person who picked it", () => {
  it("status answers privately in the thread, with that thread's state, and runs nothing that changes", async () => {
    registerThread();
    const h = harness({ capabilities: READER });

    const result = await handleSlackThreadShortcut(shortcut(), h.deps);

    expect(result).toEqual({ kind: "ran", outcome: { decision: "allowed", code: "ok" } });
    expect(h.cards).toHaveLength(1);
    expect(h.cards[0]?.target).toEqual({
      accountId: ACCOUNT,
      chatId: "C0CHAN",
      userId: "U0PERSON",
      threadTs: ROOT_TS,
    });
    expect(text(h.cards[0]?.card)).toContain("*Thread* `main-t-card`");
    expect(text(h.cards[0]?.card)).toContain("*Last activity*: 12 min ago");
    // The answer is the private card in the thread, not a post at channel level.
    expect(h.replies).toEqual([]);
    // A read: the capability of the CLI is not asked, and nothing is closed or interrupted.
    expect(h.calls.access).toEqual([]);
    expect(h.calls.close).toEqual([]);
    expect(h.calls.interrupted).toEqual([]);
    expect(h.audits).toMatchObject([
      {
        type: "chat_command",
        channel: "slack",
        surface: "shortcut",
        chatId: "C0CHAN",
        actorId: "U0PERSON",
        contactId: CONTACT,
        subcommand: "status",
        decision: "allowed",
        requestId: "env-1",
      },
    ]);
  });

  it("status answers with the response handle, to the same person, when the private card could not be sent", async () => {
    registerThread();
    const h = harness({ cardFails: true });

    const result = await handleSlackThreadShortcut(shortcut(), h.deps);

    expect(result).toEqual({ kind: "ran", outcome: { decision: "allowed", code: "ok" } });
    expect(h.cards).toEqual([]);
    expect(h.replies).toHaveLength(1);
    expect(h.replies[0]?.response_type).toBe("ephemeral");
    expect(text(h.replies[0])).toContain("*Thread* `main-t-card`");
  });

  it("status refuses a Slack user nobody linked to a contact, and says so privately", async () => {
    const h = harness({ contact: null });

    expect(await handleSlackThreadShortcut(shortcut(), h.deps)).toEqual({
      kind: "ran",
      outcome: { decision: "denied", code: "unknown_user" },
    });
    expect(text(h.cards[0]?.card)).toContain("I don't recognize you");
  });

  it("status of a message in a thread of another chat's session finds nothing", async () => {
    registerThread({ parent: "agent:other:main" });
    const h = harness();

    expect(await handleSlackThreadShortcut(shortcut(), h.deps)).toEqual({
      kind: "ran",
      outcome: { decision: "info", code: "thread_not_found" },
    });
    expect(text(h.cards[0]?.card)).toContain("I could not find thread");
  });
  it("is not an interaction of ours: returns null and answers nothing", async () => {
    const h = harness();

    expect(await handleSlackThreadShortcut(shortcut({ callbackId: "other" }), h.deps)).toBeNull();
    expect(await handleSlackThreadShortcut(shortcut({ callbackId: "ravi_stop_thread" }), h.deps)).toBeNull();
    expect(h.cards).toEqual([]);
    expect(h.replies).toEqual([]);
    expect(h.audits).toEqual([]);
  });
});

describe("the daemon consumer", () => {
  function stream(events: unknown[]) {
    return {
      iterator: {
        async *[Symbol.asyncIterator]() {
          for (const data of events) yield { data };
        },
        return: async () => ({ done: true, value: undefined }),
      },
    };
  }

  it("reads the interaction topic in its own queue group", async () => {
    const subscribed: Array<[string, unknown]> = [];
    await startSlackThreadShortcuts(
      {
        subscribe: (topic: string, options?: unknown) => {
          subscribed.push([topic, options]);
          return stream([]).iterator as never;
        },
      } as never,
      harness().deps,
    );

    expect(subscribed).toEqual([[SLACK_THREAD_SHORTCUTS_TOPIC, { queue: SLACK_THREAD_SHORTCUTS_QUEUE_GROUP }]]);
    expect(SLACK_THREAD_SHORTCUTS_TOPIC).toBe("ravi.inbound.interaction");
    expect(SLACK_THREAD_SHORTCUTS_QUEUE_GROUP).toBe("ravi-slack-thread-shortcuts");
  });

  it("answers a tap once even when Slack delivers the same envelope again, and skips what is not ours", async () => {
    const h = harness();
    const events = stream([
      shortcut(),
      shortcut(),
      shortcut({ envelopeId: "env-3" }),
      { provider: "slack", type: "x" },
      shortcut({ callbackId: "other" }),
    ]);

    await startSlackThreadShortcuts({ subscribe: () => events.iterator as never } as never, h.deps);
    for (let attempt = 0; attempt < 50 && h.audits.length < 2; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(h.audits.map((entry) => entry.requestId)).toEqual(["env-1", "env-3"]);
  });
});

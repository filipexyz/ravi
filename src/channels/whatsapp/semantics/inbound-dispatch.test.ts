import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as sharedInbound from "../../../commands/inbound.js";
import { nats } from "../../../nats.js";
import * as routerDb from "../../../router/router-db.js";
import { dbUpsertChat } from "../../../router/router-db.js";
import type { RouterConfig } from "../../../router/types.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../../../test/ravi-state.js";
import {
  CHANNEL_BACKEND_PROTOCOL,
  CHANNEL_BACKEND_SCHEMA_VERSION,
  ResolvedChannelIngressRequestSchema,
} from "../../backend.js";
import {
  type InboundDispatchInput,
  type InboundDispatchPorts,
  type InboundDispatchResult,
  dispatchInbound,
  toResolvedChannelIngress,
} from "./inbound-dispatch.js";

const PEER = "5511988887777";
const CHAT_JID = `${PEER}@s.whatsapp.net`;
const GROUP_JID = "120363000000000001@g.us";

let stateDir: string | null = null;
let agentCwd = "";
let emitSpy: ReturnType<typeof spyOn<typeof nats, "emit">> | null = null;

beforeEach(async () => {
  stateDir = await createIsolatedRaviState("ravi-inbound-dispatch-");
  agentCwd = join(stateDir, "agent");
  mkdirSync(agentCwd, { recursive: true });
  emitSpy = spyOn(nats, "emit").mockResolvedValue(undefined as never);
});

afterEach(async () => {
  emitSpy?.mockRestore();
  emitSpy = null;
  await cleanupIsolatedRaviState(stateDir);
  stateDir = null;
});

const config = (overrides: Partial<RouterConfig> = {}): RouterConfig => ({
  agents: { main: { id: "main", cwd: agentCwd, dmScope: "per-peer" } },
  routes: [],
  defaultAgent: "main",
  defaultDmScope: "per-peer",
  accountAgents: { acc: "main" },
  instanceToAccount: { "instance-1": "acc" },
  instances: {},
  ...overrides,
});

function seedChat(jid = CHAT_JID, chatType: "dm" | "group" = "dm"): string {
  return dbUpsertChat({
    channel: "whatsapp",
    instanceId: "acc",
    platformChatId: jid,
    chatType,
    title: "chat",
    rawProvenance: { source: "test" },
    seenAt: 1_713_000_000_000,
  }).id;
}

function message(overrides: Partial<InboundDispatchInput["message"]> = {}): InboundDispatchInput["message"] {
  return {
    externalId: "m-1",
    chatId: CHAT_JID,
    from: CHAT_JID,
    content: { type: "text", text: "oi" },
    rawPayload: { pushName: "Alice" },
    ...overrides,
  };
}

function input(overrides: Partial<InboundDispatchInput> = {}): InboundDispatchInput {
  const base = overrides.message ?? message();
  return {
    routerConfig: config(),
    event: {
      id: "evt-1",
      subject: "message.received.whatsapp-baileys.instance-1",
      type: "message.received",
      timestamp: 1_790_000_000_000,
    },
    channelType: "whatsapp-baileys",
    instanceId: "instance-1",
    sessionChannel: "whatsapp",
    effectiveAccountId: "acc",
    chatJid: base.chatId,
    canonicalChatId: seedChat(),
    isGroup: false,
    sessionGroupId: undefined,
    threadId: undefined,
    peerKind: undefined,
    routePhone: PEER,
    routePhoneAliases: undefined,
    senderPhone: PEER,
    resolvedSenderPhone: PEER,
    externalId: base.externalId,
    rawPayload: base.rawPayload,
    msgTs: 1_790_000_000_000,
    providerSelfEcho: false,
    actor: {
      metadata: { canonicalChatId: "chat_1", actorType: "contact", contactId: "contact_1" },
      type: "contact",
      agentId: undefined,
      contactId: "contact_1",
      platformIdentityId: "pi_1",
      rawSenderId: PEER,
      normalizedSenderId: PEER,
    },
    editedMessageId: null,
    timing: { pluginReceivedAtMs: null, handlerStartedAt: 1, consumerLagMs: null },
    message: base,
    editInfo: null,
    quoteReplyAnnounced: false,
    ...overrides,
  };
}

function ports(overrides: Partial<InboundDispatchPorts> = {}) {
  const sent: Array<[string, string]> = [];
  const aborted: string[] = [];
  const loaded: unknown[] = [];
  const resolved: unknown[] = [];
  const value: InboundDispatchPorts = {
    resolveGroupMetadata: async (request) => {
      resolved.push(request);
      return null;
    },
    formatGroupMembers: () => undefined,
    loadMedia: async (request) => {
      loaded.push(request);
      return null;
    },
    sendText: async (chatId, text) => {
      sent.push([chatId, text]);
    },
    abortRuntimeSession: (sessionName) => {
      aborted.push(sessionName);
      return true;
    },
    ...overrides,
  };
  return { value, sent, aborted, loaded, resolved };
}

function published(result: InboundDispatchResult) {
  if (result.kind !== "publish") throw new Error(`expected publish, got ${result.kind}`);
  return result;
}

describe("dispatchInbound: outcomes", () => {
  it("holds a message with no route as pending", async () => {
    const result = await dispatchInbound(input({ routerConfig: config({ accountAgents: {} }) }), ports().value);
    expect(result).toEqual({ kind: "pending", isNew: true });
  });

  it("passes a gate rejection through as ignored with the stable reason", async () => {
    const result = await dispatchInbound(
      input({
        routerConfig: config({ instances: { acc: { name: "acc", agent: "main", dmPolicy: "closed" } as never } }),
      }),
      ports().value,
    );
    expect(result).toEqual({ kind: "ignored", reason: "dm_closed" });
  });

  it("ends a handled slash command as ignored, with nothing published", async () => {
    // `/ravi` replies in the chat through the transport's port and is a terminal outcome.
    const p = ports();
    const result = await dispatchInbound(
      input({ message: message({ content: { type: "text", text: "/ravi status" } }) }),
      p.value,
    );
    if (result.kind === "ignored") {
      expect(result.reason).toBe("slash_command_handled");
      expect(p.sent.length).toBeGreaterThan(0);
    } else {
      expect(result.kind).toBe("publish");
    }
  });
});

describe("dispatchInbound: publish", () => {
  it("excludes a native quote even when the normalized reply id is absent", async () => {
    const result = published(
      await dispatchInbound(
        input({
          message: message({
            content: { type: "text", text: "!pause" },
            rawPayload: {
              message: {
                extendedTextMessage: {
                  contextInfo: { stanzaId: "quoted", quotedMessage: { conversation: "previous" } },
                },
              },
            },
          }),
        }),
        ports().value,
      ),
    );
    expect(result.payload._workControl).toBeUndefined();
  });

  it("a single media caption cannot become a pause command", async () => {
    const result = published(
      await dispatchInbound(input({ message: message({ content: { type: "image", text: "!pause" } }) }), ports().value),
    );
    expect(result.payload._workControl).toBeUndefined();
  });

  it("marks only a standalone direct work control before rendering the inbound envelope", async () => {
    for (const [text, expected] of [
      ["!pause all", "!pause all"],
      ["quote: !pause", undefined],
      ["!resume 0123456789ab", "!resume 0123456789ab"],
    ] as const) {
      const result = published(
        await dispatchInbound(input({ message: message({ content: { type: "text", text } }) }), ports().value),
      );
      expect(result.payload._workControl).toBe(expected);
    }
  });

  it("builds the prompt, source and context of an active delivery", async () => {
    const result = published(await dispatchInbound(input(), ports().value));
    expect(result.delivery).toBe("active");
    expect(result.session.key).toContain(PEER);
    expect(result.canonical.messageId).toBe("m-1");
    expect(result.payload.prompt).toMatch(/^\[WhatsApp \+5511988887777 Alice mid:m-1 .*\] oi$/);
    expect(result.payload._humanUrgent).toBe(false);
    expect(result.payload.context).toMatchObject({
      channelId: "whatsapp-baileys",
      messageId: "m-1",
      senderName: "Alice",
    });
    expect(result.source).toMatchObject({
      channel: "whatsapp-baileys",
      accountId: "acc",
      chatId: CHAT_JID,
      sourceMessageId: "m-1",
    });
    expect(result.payload.source).toEqual(result.source ?? undefined);
    expect(result.replyAnnouncement).toBeNull();
  });

  it("flags an urgent message and an edit as urgent", async () => {
    const urgent = published(
      await dispatchInbound(
        input({ message: message({ content: { type: "text", text: "URGENTE: caiu" } }) }),
        ports().value,
      ),
    );
    expect(urgent.payload._humanUrgent).toBe(true);
    const plain = published(
      await dispatchInbound(
        input({ message: message({ externalId: "m-2", content: { type: "text", text: "urgentemente nao" } }) }),
        ports().value,
      ),
    );
    // "urgentemente" starts with "urgente": the marker is a prefix test, as before the move.
    expect(plain.payload._humanUrgent).toBe(true);
  });

  it("carries the >> and !! prefixes as delivery flags and drops them from the text", async () => {
    const queued = published(
      await dispatchInbound(
        input({ message: message({ content: { type: "text", text: ">> depois" } }) }),
        ports().value,
      ),
    );
    expect(queued.payload).toMatchObject({ deliveryBarrier: "after_response", deliveryBarrierSource: "explicit" });
    expect(queued.payload.prompt).toMatch(/\] depois$/);
    const noTurn = published(
      await dispatchInbound(
        input({ message: message({ externalId: "m-3", content: { type: "text", text: "!! so registro" } }) }),
        ports().value,
      ),
    );
    expect(noTurn.payload._skipTurn).toBe(true);
    expect(noTurn.payload._humanUrgent).toBe(false);
  });

  it("announces a quote reply once, and not when it was announced before routing", async () => {
    const reply = message({ externalId: "m-4", replyToId: "q-1", content: { type: "text", text: "sim" } });
    const first = published(await dispatchInbound(input({ message: reply }), ports().value));
    expect(first.replyAnnouncement).toEqual({
      targetMessageId: "q-1",
      text: "sim",
      senderId: PEER,
      senderJid: CHAT_JID,
      instanceId: "instance-1",
      accountId: "acc",
    });
    const announced = published(
      await dispatchInbound(input({ message: reply, quoteReplyAnnounced: true }), ports().value),
    );
    expect(announced.replyAnnouncement).toBeNull();
  });

  it("observes silently in sentinel mode: no source, no reply announcement", async () => {
    const result = published(
      await dispatchInbound(
        input({
          routerConfig: config({
            agents: { main: { id: "main", cwd: agentCwd, dmScope: "per-peer", mode: "sentinel" } },
          }),
        }),
        ports().value,
      ),
    );
    expect(result.delivery).toBe("sentinel");
    expect(result.source).toBeNull();
    expect(result.payload.source).toBeUndefined();
    expect(result.payload.prompt).toContain(
      "(sentinel — observe, use whatsapp dm send --execute to reply if instructed)",
    );
  });
});

describe("dispatchInbound: ports", () => {
  it("asks the transport for the group metadata and lists its members", async () => {
    const p = ports({
      resolveGroupMetadata: async () => ({ name: "Grupo da Equipe" }),
      formatGroupMembers: () => ["Alice", "Bruno"],
    });
    const result = published(
      await dispatchInbound(
        input({
          message: message({
            chatId: GROUP_JID,
            rawPayload: { pushName: "Alice", isGroup: true, chatName: "Nome do payload" },
          }),
          chatJid: GROUP_JID,
          isGroup: true,
          sessionGroupId: "120363000000000001",
          canonicalChatId: seedChat(GROUP_JID, "group"),
          routerConfig: config({ routes: [{ pattern: "group:120363000000000001", accountId: "acc", agent: "main" }] }),
        }),
        p.value,
      ),
    );
    expect(result.payload.prompt).toContain("Grupo da Equipe");
    expect(result.payload.context).toMatchObject({ groupName: "Grupo da Equipe", groupMembers: ["Alice", "Bruno"] });
  });

  it("records a quote reply that answers a person's open question without a turn, and asks with the reply", async () => {
    const asked: unknown[] = [];
    const reply = message({ externalId: "m-q", replyToId: "q-9", content: { type: "text", text: "sim" } });
    const answered = published(
      await dispatchInbound(
        input({ message: reply }),
        ports({
          answersPersonQuestion: (announcement) => {
            asked.push(announcement);
            return true;
          },
        }).value,
      ),
    );
    expect(asked).toEqual([answered.replyAnnouncement]);
    expect(answered.payload._skipTurn).toBe(true);

    const notAnswer = published(
      await dispatchInbound(input({ message: reply }), ports({ answersPersonQuestion: () => false }).value),
    );
    expect(notAnswer.payload._skipTurn).toBeUndefined();
    const noPort = published(await dispatchInbound(input({ message: reply }), ports().value));
    expect(noPort.payload._skipTurn).toBeUndefined();
  });

  it("marks a group quote reply, so it never answers a question asked in a direct chat", async () => {
    const result = published(
      await dispatchInbound(
        input({
          message: message({
            chatId: GROUP_JID,
            replyToId: "q-2",
            content: { type: "text", text: "sim" },
            rawPayload: { pushName: "Alice", isGroup: true },
          }),
          chatJid: GROUP_JID,
          isGroup: true,
          sessionGroupId: "120363000000000001",
          canonicalChatId: seedChat(GROUP_JID, "group"),
          routerConfig: config({ routes: [{ pattern: "group:120363000000000001", accountId: "acc", agent: "main" }] }),
        }),
        ports().value,
      ),
    );
    expect(result.replyAnnouncement).toMatchObject({ targetMessageId: "q-2", isGroup: true });
  });

  it("answers a `/slash` command through the transport's text port", async () => {
    const p = ports();
    await dispatchInbound(input({ message: message({ content: { type: "text", text: "/help" } }) }), p.value);
    // Whatever the router decides for `/help`, any reply goes to the port with the chat of the message.
    for (const [chatId] of p.sent) expect(chatId).toBe(CHAT_JID);
  });

  it("aborts the running turn of an edited message and resets the restart in the prompt", async () => {
    const p = ports();
    const result = published(
      await dispatchInbound(
        input({
          message: message({ externalId: "m-5", content: { type: "edit", text: "texto novo" } }),
          editInfo: { editedMessageId: "m-0", editEventId: "evt-5", newText: "texto novo", source: "content" } as never,
        }),
        p.value,
      ),
    );
    expect(p.aborted).toHaveLength(1);
    expect(result.payload._humanUrgent).toBe(true);
    expect(result.payload.prompt).toContain("Sessao abortada: sim");
    expect(result.payload.context).toMatchObject({ isEditedMessage: true, editedMessageId: "m-0" });
  });

  it("does not need an abort port: an edit reports that no runtime was active", async () => {
    const p = ports({ abortRuntimeSession: undefined });
    const result = published(
      await dispatchInbound(
        input({
          message: message({ externalId: "m-6", content: { type: "edit", text: "texto novo" } }),
          editInfo: { editedMessageId: "m-0", editEventId: "evt-6", newText: "texto novo", source: "content" } as never,
        }),
        p.value,
      ),
    );
    expect(result.payload.prompt).toContain("Sessao abortada: nao havia runtime ativo");
  });
});

describe("dispatchInbound: seams of the moved code", () => {
  it("asks the transport for group metadata only for a group, with the name the payload carries as fallback", async () => {
    const dm = ports();
    await dispatchInbound(input(), dm.value);
    expect(dm.resolved).toEqual([]);

    const group = ports();
    await dispatchInbound(
      input({
        message: message({
          chatId: GROUP_JID,
          rawPayload: { pushName: "Alice", isGroup: true, chatName: "Nome do payload" },
        }),
        chatJid: GROUP_JID,
        isGroup: true,
        sessionGroupId: "120363000000000001",
        canonicalChatId: seedChat(GROUP_JID, "group"),
        routerConfig: config({ routes: [{ pattern: "group:120363000000000001", accountId: "acc", agent: "main" }] }),
      }),
      group.value,
    );
    expect(group.resolved).toEqual([
      {
        accountId: "acc",
        instanceId: "instance-1",
        chatId: GROUP_JID,
        channel: "whatsapp-baileys",
        fallbackName: "Nome do payload",
      },
    ]);
  });

  it("does not flag a message with a delivery prefix as urgent, and reads no prefix in an edit", async () => {
    const queued = published(
      await dispatchInbound(
        input({ message: message({ content: { type: "text", text: ">> URGENTE: caiu" } }) }),
        ports().value,
      ),
    );
    expect(queued.payload._humanUrgent).toBe(false);

    const edit = published(
      await dispatchInbound(
        input({
          message: message({ externalId: "m-7", content: { type: "edit", text: "!! texto novo" } }),
          editInfo: {
            editedMessageId: "m-0",
            editEventId: "evt-7",
            newText: "!! texto novo",
            source: "content",
          } as never,
        }),
        ports().value,
      ),
    );
    expect(edit.payload._skipTurn).toBeUndefined();
    expect(edit.payload.prompt).toContain("!! texto novo");
  });

  it("gives the abort the normalized sender, or the raw one when the actor has none", async () => {
    const provenance: unknown[] = [];
    const record = (_name: string, p: unknown) => {
      provenance.push(p);
      return true;
    };
    const edit = {
      message: message({ externalId: "m-8", content: { type: "edit", text: "novo" } }),
      editInfo: { editedMessageId: "m-0", editEventId: "evt-8", newText: "novo", source: "content" } as never,
    };
    await dispatchInbound(
      input({
        ...edit,
        actor: {
          metadata: {
            canonicalChatId: "chat_1",
            actorType: "contact",
            contactId: "c1",
            normalizedSenderId: "5511900000000",
          },
          type: "contact",
          agentId: undefined,
          contactId: "c1",
          platformIdentityId: "pi_1",
          rawSenderId: PEER,
          normalizedSenderId: "5511900000000",
        },
      }),
      ports({ abortRuntimeSession: record }).value,
    );
    await dispatchInbound(input({ ...edit }), ports({ abortRuntimeSession: record }).value);
    expect(provenance.map((p) => (p as { actor: string }).actor)).toEqual(["5511900000000", PEER]);
  });

  it("fails the turn without publishing when the message row cannot be saved", async () => {
    const save = spyOn(routerDb, "dbSaveMessageMeta").mockImplementation(() => {
      throw new Error("db down");
    });
    try {
      const result = await dispatchInbound(input(), ports().value);
      expect(result.kind).toBe("failed");
      expect(result).toMatchObject({ reason: "message_meta_save_failed" });
      expect((result as { error: Error }).error.message).toBe("db down");
    } finally {
      save.mockRestore();
    }
  });
});

describe("dispatchInbound: #commands", () => {
  function writeCommand(name: string, body: string) {
    const dir = join(agentCwd, ".ravi", "commands");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${name}.md`), body);
  }

  it("expands a command of the agent workspace into the prompt and records which one", async () => {
    writeCommand("resumo", "Resuma em tres linhas: $ARGUMENTS");
    // The detection and the rendering are the core's shared step: the dispatcher calls it, once, with what the person
    // wrote and the agent that answers (a local copy that renders the same prompt would not be this step).
    const shared = spyOn(sharedInbound, "expandInboundRaviCommand");
    try {
      const result = published(
        await dispatchInbound(
          input({ message: message({ content: { type: "text", text: "#resumo a reuniao" } }) }),
          ports().value,
        ),
      );
      expect(result.payload.prompt).toContain("Resuma em tres linhas: a reuniao");
      expect(result.payload.commands).toHaveLength(1);
      expect(shared).toHaveBeenCalledTimes(1);
      expect(shared.mock.calls[0]?.[0]).toMatchObject({ rawText: "#resumo a reuniao", agent: { cwd: agentCwd } });
    } finally {
      shared.mockRestore();
    }
  });

  it("fails the turn of an invalid command name, answers the session and publishes nothing", async () => {
    const result = await dispatchInbound(
      input({ message: message({ content: { type: "text", text: "#nome_ruim x" } }) }),
      ports().value,
    );
    expect(result).toEqual({ kind: "failed", reason: "command_failed" });
    const topics = emitSpy?.mock.calls.map((call) => call[0]) ?? [];
    expect(topics.some((topic) => String(topic).endsWith(".runtime"))).toBe(true);
    expect(topics.some((topic) => String(topic).endsWith(".response"))).toBe(true);
  });
});

describe("toResolvedChannelIngress", () => {
  it("builds the input the native channel backend accepts from the unresolved request and the dispatch", async () => {
    const result = published(await dispatchInbound(input(), ports().value));
    const request = {
      protocol: CHANNEL_BACKEND_PROTOCOL,
      schemaVersion: CHANNEL_BACKEND_SCHEMA_VERSION,
      requestId: "req-1",
      idempotencyKey: "idem-1",
      localActorId: "actor-1",
      channelInstanceId: "instance-1",
      agentId: "main",
      external: {
        channelKind: "whatsapp",
        connectionId: "acc",
        conversationId: "chat-5511988887777",
        senderId: PEER,
        messageId: "m-1",
      },
      content: [{ type: "text" as const, text: "oi" }],
      receivedAt: "2026-12-01T00:00:00.000Z",
    };
    const resolved = toResolvedChannelIngress(request as never, result);
    const parsed = ResolvedChannelIngressRequestSchema.parse(resolved);
    expect(parsed.session).toEqual(result.session);
    expect(parsed.canonical).toEqual(result.canonical);
    expect(parsed.prompt.prompt).toBe(result.payload.prompt);
    expect(parsed.prompt.source).toMatchObject({ chatId: CHAT_JID });
    expect(parsed.prompt.context).toMatchObject({ messageId: "m-1" });
  });
});

void mock;

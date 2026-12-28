import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { configStore } from "./config-store.js";
import { createContact, getContact, upsertAgentPlatformIdentity } from "./contacts.js";
import { Gateway, SILENT_TOKEN } from "./gateway.js";
import {
  dbFindChatMessage,
  dbGetChatMessage,
  dbGetMessageMeta,
  dbSaveMessageMeta,
  dbUpsertChat,
  dbUpsertChatMessage,
  dbUpsertInstance,
} from "./router/router-db.js";
import { attachChatToSession, getOrCreateSession, updateSessionName } from "./router/sessions.js";
import { recordDeliveryTrace } from "./session-trace/channel-trace.js";
import { listSessionEventsForTest } from "./test/session-trace-events.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "./test/ravi-state.js";
import type { ResponseMessage } from "./runtime/message-types.js";
import { upsertOmniGroupMetadata } from "./omni/group-metadata-cache.js";
import type { OmniUserMention } from "./omni/mentions.js";

const emitted: Array<[string, Record<string, unknown>]> = [];
const emitMock = mock(async (topic: string, payload: Record<string, unknown>) => {
  emitted.push([topic, payload]);
});

type RuntimePresenceEventData = {
  noticeReceiptId?: string;
  _replyTarget?: ResponseMessage["target"];
  type?: string;
  status?: string;
  nativeEvent?: string;
  _source?: NonNullable<ResponseMessage["target"]>;
};

type GatewaySendOptions = string | { threadId?: string; mentions?: OmniUserMention[] };
type GatewaySend = (
  instanceId: string,
  chatId: string,
  text: string,
  optionsOrThreadId?: GatewaySendOptions,
) => Promise<unknown>;
type MessageDeleteEventData = {
  channel?: string;
  accountId: string;
  chatId: string;
  messageId: string;
  canonicalMessageId?: string;
  replyTopic?: string;
};
type MessageEditEventData = MessageDeleteEventData & {
  text: string;
};
type DeliveryObservationData = {
  status?: string;
  messageId?: string;
  platformMessageId?: string;
  responsePhase?: string;
  target?: ResponseMessage["target"];
};

let stateDir: string | null = null;

beforeEach(async () => {
  stateDir = await createIsolatedRaviState("ravi-gateway-trace-test-");
  emitted.length = 0;
  emitMock.mockClear();
});

afterEach(async () => {
  await cleanupIsolatedRaviState(stateDir);
  stateDir = null;
});

function seedSession() {
  const sessionKey = "agent:main:whatsapp:dm:5511999999999";
  const sessionName = "main-dm-5511999999999";
  dbUpsertInstance({
    name: "main",
    instanceId: "11111111-1111-1111-1111-111111111111",
    channel: "whatsapp",
  });
  configStore.refresh();
  getOrCreateSession(sessionKey, "main", "/tmp/ravi-agent");
  updateSessionName(sessionKey, sessionName);
  return { sessionKey, sessionName };
}

function makeGateway(
  send: GatewaySend,
  overrides: {
    getActiveTarget?: () => ResponseMessage["target"] | undefined;
    clearActiveTarget?: () => void | Promise<void>;
    renewActiveTarget?: () => Promise<boolean>;
    sendTyping?: (instanceId: string, chatId: string, active?: boolean) => Promise<void>;
    deleteMessage?: (instanceId: string, chatId: string, messageId: string) => Promise<void>;
    editMessage?: (instanceId: string, chatId: string, messageId: string, text: string) => Promise<void>;
  } = {},
) {
  const gateway = new Gateway({
    omniSender: {
      send,
      sendTyping: overrides.sendTyping ?? mock(async () => {}),
      sendReaction: mock(async () => {}),
      deleteMessage: overrides.deleteMessage ?? mock(async () => {}),
      editMessage: overrides.editMessage ?? mock(async () => {}),
      sendMedia: mock(async () => ({})),
      markRead: mock(async () => {}),
    } as never,
    omniConsumer: {
      getActiveTarget: overrides.getActiveTarget ?? (() => undefined),
      clearActiveTarget: overrides.clearActiveTarget ?? (() => {}),
      renewActiveTarget: overrides.renewActiveTarget ?? mock(async () => false),
    } as never,
    emitEvent: emitMock,
  });
  (gateway as unknown as { running: boolean }).running = true;
  return gateway;
}

async function handleRuntimePresence(
  gateway: unknown,
  sessionName: string,
  data: RuntimePresenceEventData,
): Promise<void> {
  await (
    gateway as {
      handleRuntimePresenceEvent(sessionName: string, data: RuntimePresenceEventData): Promise<void>;
    }
  ).handleRuntimePresenceEvent(sessionName, data);
}

async function handleResponse(gateway: unknown, sessionName: string, response: ResponseMessage): Promise<void> {
  await (
    gateway as {
      handleResponseEvent(sessionName: string, response: ResponseMessage): Promise<void>;
    }
  ).handleResponseEvent(sessionName, response);
}

async function handleDeliveryObservation(
  gateway: unknown,
  sessionName: string,
  data: DeliveryObservationData,
): Promise<void> {
  await (
    gateway as {
      handleDeliveryObservationEvent(sessionName: string, data: Record<string, unknown>): Promise<void>;
    }
  ).handleDeliveryObservationEvent(sessionName, data as Record<string, unknown>);
}

async function handleMessageDelete(gateway: unknown, data: MessageDeleteEventData): Promise<void> {
  await (
    gateway as {
      handleMessageDeleteEvent(data: MessageDeleteEventData): Promise<void>;
    }
  ).handleMessageDeleteEvent(data);
}

async function handleMessageEdit(gateway: unknown, data: MessageEditEventData): Promise<void> {
  await (
    gateway as {
      handleMessageEditEvent(data: MessageEditEventData): Promise<void>;
    }
  ).handleMessageEditEvent(data);
}

async function wait(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

function makeResponse(overrides: Partial<ResponseMessage> = {}): ResponseMessage {
  return {
    response: "hello back",
    target: {
      channel: "whatsapp-baileys",
      accountId: "main",
      chatId: "5511999999999@s.whatsapp.net",
      sourceMessageId: "inbound-1",
    },
    _emitId: "emit-1",
    ...overrides,
  };
}

function makeOtherTarget(): NonNullable<ResponseMessage["target"]> {
  return {
    channel: "whatsapp-baileys",
    accountId: "main",
    chatId: "120363000000000000@g.us",
    sourceMessageId: "inbound-other",
  };
}

function makeInstanceAliasTarget(): NonNullable<ResponseMessage["target"]> {
  return {
    channel: "whatsapp",
    accountId: "11111111-1111-1111-1111-111111111111",
    instanceId: "11111111-1111-1111-1111-111111111111",
    chatId: "5511999999999@s.whatsapp.net",
    sourceMessageId: "inbound-instance-alias",
  };
}

function makeSlackTarget(): NonNullable<ResponseMessage["target"]> {
  return {
    channel: "slack",
    accountId: "ravi-rbbt-slack",
    instanceId: "slack-instance-1",
    chatId: "C123",
    threadId: "1783268187.075159",
    sourceMessageId: "1783268187.075159",
  };
}

describe("Gateway session trace instrumentation", () => {
  it("records response.emitted and delivery.delivered for successful channel delivery", async () => {
    const { sessionKey, sessionName } = seedSession();
    const send = mock(async () => ({ messageId: "outbound-1" }));
    const gateway = makeGateway(send);

    await handleResponse(gateway, sessionName, makeResponse());

    expect(send).toHaveBeenCalledWith(
      "11111111-1111-1111-1111-111111111111",
      "5511999999999@s.whatsapp.net",
      "hello back",
      undefined,
    );
    expect(emitted).toContainEqual([
      `ravi.session.${sessionName}.delivery`,
      expect.objectContaining({ status: "delivered", messageId: "outbound-1", emitId: "emit-1" }),
    ]);

    const events = listSessionEventsForTest(sessionKey);
    expect(events.map((event) => event.eventType)).toEqual(["response.emitted", "delivery.delivered"]);
    expect(events[0]?.messageId).toBe("inbound-1");
    expect(events[1]?.messageId).toBe("inbound-1");
    expect(events[1]?.payloadJson).toMatchObject({ deliveryMessageId: "outbound-1", status: "delivered" });
  });

  it("enriches gateway traces from canonical chat binding and message actor metadata", async () => {
    const { sessionKey, sessionName } = seedSession();
    const agentIdentity = upsertAgentPlatformIdentity({
      agentId: "main",
      channel: "whatsapp",
      instanceId: "11111111-1111-1111-1111-111111111111",
      platformUserId: "5511000000000@s.whatsapp.net",
      confidence: 1,
      linkedBy: "test",
      linkReason: "gateway_trace_test",
    });
    const chat = dbUpsertChat({
      channel: "whatsapp",
      instanceId: "11111111-1111-1111-1111-111111111111",
      platformChatId: "5511999999999@s.whatsapp.net",
      chatType: "dm",
    });
    attachChatToSession({
      sessionKey,
      chatId: chat.id,
      attachedByType: "system",
      attachedReason: "test_canonical_trace",
      setOutputTarget: true,
    });
    dbSaveMessageMeta("inbound-1", "5511999999999@s.whatsapp.net", {
      canonicalChatId: chat.id,
      actorType: "contact",
      contactId: "contact_1",
      rawSenderId: "5511999999999@s.whatsapp.net",
      normalizedSenderId: "5511999999999",
      identityProvenance: { source: "test" },
    });
    const gateway = makeGateway(mock(async () => ({ messageId: "outbound-1" })));

    await handleResponse(gateway, sessionName, makeResponse());

    const events = listSessionEventsForTest(sessionKey);
    expect(events.map((event) => event.eventType)).toEqual(["response.emitted", "delivery.delivered"]);
    for (const event of events) {
      expect(event.sourceChatId).toBe("5511999999999@s.whatsapp.net");
      expect(event.canonicalChatId).toBe(chat.id);
      expect(event.actorType).toBe("agent");
      expect(event.actorAgentId).toBe("main");
      expect(event.contactId).toBeNull();
      expect(event.platformIdentityId).toBe(agentIdentity.id);
      expect(event.rawSenderId).toBe("5511000000000@s.whatsapp.net");
      expect(event.normalizedSenderId).toBe("5511000000000");
    }
    expect(dbGetMessageMeta("outbound-1")).toMatchObject({
      canonicalChatId: chat.id,
      actorType: "agent",
      agentId: "main",
      platformIdentityId: agentIdentity.id,
    });
    expect(
      dbFindChatMessage({
        channel: "whatsapp-baileys",
        instanceId: "11111111-1111-1111-1111-111111111111",
        chatId: chat.id,
        providerMessageId: "outbound-1",
      }),
    ).toMatchObject({
      chatId: chat.id,
      actorType: "agent",
      agentId: "main",
      platformIdentityId: agentIdentity.id,
      providerMessageId: "outbound-1",
      content: { type: "text", text: "hello back" },
    });
  });

  it("deletes an own outbound message through omni and marks the canonical message row", async () => {
    const { sessionKey } = seedSession();
    const chat = dbUpsertChat({
      channel: "whatsapp",
      instanceId: "11111111-1111-1111-1111-111111111111",
      platformChatId: "120363000000000000@g.us",
      chatType: "group",
    });
    attachChatToSession({
      sessionKey,
      chatId: chat.id,
      attachedByType: "system",
      attachedReason: "test_delete_own_outbound",
      setOutputTarget: true,
    });
    const own = dbUpsertChatMessage({
      chatId: chat.id,
      channel: "whatsapp",
      instanceId: "11111111-1111-1111-1111-111111111111",
      providerMessageId: "outbound-delete-1",
      rawChatId: "120363000000000000@g.us",
      rawSenderId: "5511000000000@s.whatsapp.net",
      normalizedSenderId: "5511000000000",
      actorType: "agent",
      agentId: "main",
      messageType: "text",
      content: { type: "text", text: "mensagem errada" },
    }).message;
    const deleteMessage = mock(async () => {});
    const gateway = makeGateway(
      mock(async () => ({ messageId: "unused" })),
      { deleteMessage },
    );

    await handleMessageDelete(gateway, {
      channel: "whatsapp",
      accountId: "main",
      chatId: "group:120363000000000000",
      messageId: "outbound-delete-1",
      canonicalMessageId: own.id,
      replyTopic: "ravi._reply.test-delete",
    });

    expect(deleteMessage).toHaveBeenCalledWith(
      "11111111-1111-1111-1111-111111111111",
      "120363000000000000@g.us",
      "outbound-delete-1",
    );
    expect(dbGetChatMessage(own.id)?.deletedAt).toBeTruthy();
    expect(emitted).toContainEqual([
      "ravi._reply.test-delete",
      expect.objectContaining({
        success: true,
        messageId: "outbound-delete-1",
        canonicalMessageId: own.id,
      }),
    ]);
  });

  it("edits an own outbound message through omni and updates the canonical message row", async () => {
    const { sessionKey } = seedSession();
    const chat = dbUpsertChat({
      channel: "whatsapp",
      instanceId: "11111111-1111-1111-1111-111111111111",
      platformChatId: "120363000000000000@g.us",
      chatType: "group",
    });
    attachChatToSession({
      sessionKey,
      chatId: chat.id,
      attachedByType: "system",
      attachedReason: "test_edit_own_outbound",
      setOutputTarget: true,
    });
    const own = dbUpsertChatMessage({
      chatId: chat.id,
      channel: "whatsapp",
      instanceId: "11111111-1111-1111-1111-111111111111",
      providerMessageId: "outbound-edit-1",
      rawChatId: "120363000000000000@g.us",
      rawSenderId: "5511000000000@s.whatsapp.net",
      normalizedSenderId: "5511000000000",
      actorType: "agent",
      agentId: "main",
      messageType: "text",
      content: { type: "text", text: "mensagem errada" },
    }).message;
    const editMessage = mock(async () => {});
    const gateway = makeGateway(
      mock(async () => ({ messageId: "unused" })),
      { editMessage },
    );

    await handleMessageEdit(gateway, {
      channel: "whatsapp",
      accountId: "main",
      chatId: "group:120363000000000000",
      messageId: "outbound-edit-1",
      canonicalMessageId: own.id,
      text: "mensagem corrigida",
      replyTopic: "ravi._reply.test-edit",
    });

    expect(editMessage).toHaveBeenCalledWith(
      "11111111-1111-1111-1111-111111111111",
      "120363000000000000@g.us",
      "outbound-edit-1",
      "mensagem corrigida",
    );
    expect(dbGetChatMessage(own.id)?.content).toMatchObject({ text: "mensagem corrigida" });
    expect(dbGetChatMessage(own.id)?.editedAt).toBeTruthy();
    expect(emitted).toContainEqual([
      "ravi._reply.test-edit",
      expect.objectContaining({
        success: true,
        messageId: "outbound-edit-1",
        canonicalMessageId: own.id,
      }),
    ]);
  });

  it("updates outbound interaction projection only for resolved DM contact targets", async () => {
    const { sessionKey, sessionName } = seedSession();
    const contact = createContact({
      phone: "5511999999999",
      name: "Luis",
      status: "allowed",
      source: "manual",
    });
    const chat = dbUpsertChat({
      channel: "whatsapp",
      instanceId: "11111111-1111-1111-1111-111111111111",
      platformChatId: "5511999999999@s.whatsapp.net",
      chatType: "dm",
    });
    attachChatToSession({
      sessionKey,
      chatId: chat.id,
      attachedByType: "system",
      attachedReason: "test_dm_outbound_projection",
      setOutputTarget: true,
    });
    const gateway = makeGateway(mock(async () => ({ messageId: "outbound-dm-1" })));

    await handleResponse(
      gateway,
      sessionName,
      makeResponse({
        target: {
          ...makeResponse().target!,
          canonicalChatId: chat.id,
          contactId: contact.id,
        },
      }),
    );

    const updated = getContact(contact.id);
    expect(updated?.last_outbound_at).toBeTruthy();
    expect(updated?.interaction_count).toBe(1);
  });

  it("does not update outbound contact projection for group chat replies", async () => {
    const { sessionKey, sessionName } = seedSession();
    const contact = createContact({
      phone: "5511888888888",
      name: "Group Sender",
      status: "allowed",
      source: "manual",
    });
    const chat = dbUpsertChat({
      channel: "whatsapp",
      instanceId: "11111111-1111-1111-1111-111111111111",
      platformChatId: "120363000000000000@g.us",
      chatType: "group",
    });
    attachChatToSession({
      sessionKey,
      chatId: chat.id,
      attachedByType: "system",
      attachedReason: "test_group_outbound_projection",
      setOutputTarget: true,
    });
    const gateway = makeGateway(mock(async () => ({ messageId: "outbound-group-1" })));

    await handleResponse(
      gateway,
      sessionName,
      makeResponse({
        target: {
          channel: "whatsapp-baileys",
          accountId: "main",
          chatId: "120363000000000000@g.us",
          canonicalChatId: chat.id,
          contactId: contact.id,
          sourceMessageId: "inbound-group-1",
        },
      }),
    );

    const updated = getContact(contact.id);
    expect(updated?.last_outbound_at).toBeNull();
    expect(updated?.interaction_count).toBe(0);
  });

  it("resolves exact outbound group mentions from group participants", async () => {
    const oldApiUrl = process.env.OMNI_API_URL;
    const oldApiKey = process.env.OMNI_API_KEY;
    process.env.OMNI_API_URL = "http://omni.local";
    process.env.OMNI_API_KEY = "test-key";

    try {
      const { sessionName } = seedSession();
      const groupJid = "120363000000000000@g.us";
      upsertOmniGroupMetadata({
        accountId: "main",
        instanceId: "11111111-1111-1111-1111-111111111111",
        chatId: groupJid,
        channel: "whatsapp",
        name: "Ravi - Dev",
        participants: [
          { platformUserId: "91015272759397@lid", displayName: "Ravi Bot" },
          { platformUserId: "5511947879044@s.whatsapp.net", displayName: "Luís Filipe" },
        ],
        fetchedAt: Date.now(),
      });
      const send = mock(async (..._args: Parameters<GatewaySend>) => ({ messageId: "outbound-mentioned" }));
      const gateway = makeGateway(send);

      await handleResponse(
        gateway,
        sessionName,
        makeResponse({
          response: "oi @Luis @RaviBot @Luisalgo @12345",
          target: {
            channel: "whatsapp-baileys",
            accountId: "main",
            chatId: groupJid,
            sourceMessageId: "inbound-group",
          },
        }),
      );

      expect(send).toHaveBeenCalledTimes(1);
      const [, , text, options] = send.mock.calls[0] as Parameters<GatewaySend>;
      expect(text).toBe("oi @5511947879044 @91015272759397 @Luisalgo @12345");
      expect(options).toMatchObject({
        mentions: expect.arrayContaining([
          { id: "5511947879044@s.whatsapp.net", type: "user" },
          { id: "91015272759397@lid", type: "user" },
        ]),
      });
    } finally {
      if (oldApiUrl === undefined) delete process.env.OMNI_API_URL;
      else process.env.OMNI_API_URL = oldApiUrl;
      if (oldApiKey === undefined) delete process.env.OMNI_API_KEY;
      else process.env.OMNI_API_KEY = oldApiKey;
    }
  });

  it("uses native LID mentions for inline phone placeholders when group metadata maps phone to LID", async () => {
    const oldApiUrl = process.env.OMNI_API_URL;
    const oldApiKey = process.env.OMNI_API_KEY;
    process.env.OMNI_API_URL = "http://omni.local";
    process.env.OMNI_API_KEY = "test-key";

    try {
      const { sessionName } = seedSession();
      const groupJid = "120363000000000002@g.us";
      upsertOmniGroupMetadata({
        accountId: "main",
        instanceId: "11111111-1111-1111-1111-111111111111",
        chatId: groupJid,
        channel: "whatsapp",
        name: "Ravi - Dev",
        participants: [
          {
            platformUserId: "178035101794451",
            normalizedPlatformUserId: "5511947879044",
            mentionUserId: "5511947879044@s.whatsapp.net",
            displayName: "Luís Filipe",
          },
        ],
        fetchedAt: Date.now(),
      });
      const send = mock(async (..._args: Parameters<GatewaySend>) => ({ messageId: "outbound-lid-mention" }));
      const gateway = makeGateway(send);

      await handleResponse(
        gateway,
        sessionName,
        makeResponse({
          response: "@5511947879044, testa agora",
          target: {
            channel: "whatsapp-baileys",
            accountId: "main",
            chatId: groupJid,
            sourceMessageId: "inbound-group-lid-mention",
          },
        }),
      );

      expect(send).toHaveBeenCalledTimes(1);
      const [, , text, options] = send.mock.calls[0] as Parameters<GatewaySend>;
      expect(text).toBe("@178035101794451, testa agora");
      expect(options).toMatchObject({
        mentions: [{ id: "178035101794451@lid", type: "user" }],
      });
    } finally {
      if (oldApiUrl === undefined) delete process.env.OMNI_API_URL;
      else process.env.OMNI_API_URL = oldApiUrl;
      if (oldApiKey === undefined) delete process.env.OMNI_API_KEY;
      else process.env.OMNI_API_KEY = oldApiKey;
    }
  });

  it("falls back to native WhatsApp mention metadata for inline phone placeholders", async () => {
    const oldApiUrl = process.env.OMNI_API_URL;
    const oldApiKey = process.env.OMNI_API_KEY;
    process.env.OMNI_API_URL = "http://omni.local";
    process.env.OMNI_API_KEY = "test-key";

    try {
      const { sessionName } = seedSession();
      const groupJid = "120363000000000001@g.us";
      upsertOmniGroupMetadata({
        accountId: "main",
        instanceId: "11111111-1111-1111-1111-111111111111",
        chatId: groupJid,
        channel: "whatsapp",
        name: "Ravi - Dev",
        participants: [],
        fetchedAt: Date.now(),
      });
      const send = mock(async (..._args: Parameters<GatewaySend>) => ({ messageId: "outbound-phone-mention" }));
      const gateway = makeGateway(send);

      await handleResponse(
        gateway,
        sessionName,
        makeResponse({
          response: "@5511947879044, cola isso no terminal pra ver:",
          target: {
            channel: "whatsapp-baileys",
            accountId: "main",
            chatId: groupJid,
            sourceMessageId: "inbound-group-phone-mention",
          },
        }),
      );

      expect(send).toHaveBeenCalledTimes(1);
      const [, , text, options] = send.mock.calls[0] as Parameters<GatewaySend>;
      expect(text).toBe("@5511947879044, cola isso no terminal pra ver:");
      expect(options).toMatchObject({
        mentions: [{ id: "5511947879044@s.whatsapp.net", type: "user" }],
      });
    } finally {
      if (oldApiUrl === undefined) delete process.env.OMNI_API_URL;
      else process.env.OMNI_API_URL = oldApiUrl;
      if (oldApiKey === undefined) delete process.env.OMNI_API_KEY;
      else process.env.OMNI_API_KEY = oldApiKey;
    }
  });

  it("starts and stops typing at the attached output on a source-less CLI resume", async () => {
    const { sessionName } = seedSession();
    const sendTyping = mock(async (_instanceId: string, _chatId: string, _active?: boolean) => {});
    const target = makeResponse().target!;
    const gateway = makeGateway(
      mock(async () => ({ messageId: "outbound-1" })),
      { sendTyping },
    );
    await handleRuntimePresence(gateway, sessionName, { type: "tool.started", _replyTarget: target });
    expect(sendTyping).toHaveBeenCalledTimes(1);
    expect(sendTyping.mock.calls[0]).toEqual([expect.any(String), target.chatId, true]);
    await handleRuntimePresence(gateway, sessionName, { type: "turn.complete", _replyTarget: target });
    expect(sendTyping).toHaveBeenCalledTimes(2);
    expect(sendTyping.mock.calls[1]).toEqual([expect.any(String), target.chatId, false]);
  });

  it("renews active presence one second after a delivered response when runtime activity continues", async () => {
    const { sessionName } = seedSession();
    const send = mock(async () => ({ messageId: "outbound-1" }));
    const renewActiveTarget = mock(async () => true);
    const sendTyping = mock(async () => {});
    const target = makeResponse().target!;
    const gateway = makeGateway(send, { getActiveTarget: () => target, renewActiveTarget, sendTyping });

    await handleRuntimePresence(gateway, sessionName, { type: "assistant.message", _source: target });
    renewActiveTarget.mockClear();
    await handleResponse(gateway, sessionName, makeResponse({ target }));

    expect(renewActiveTarget).not.toHaveBeenCalled();
    await handleRuntimePresence(gateway, sessionName, { type: "tool.started", _source: target });
    // Two attempts after the delivery: ~100 ms and ~1 s.
    await wait(1_500);
    expect(renewActiveTarget).toHaveBeenCalledTimes(2);
    expect(sendTyping).not.toHaveBeenCalled();
  });

  it("renews presence from the delivery alone while the turn is still in flight", async () => {
    const { sessionName } = seedSession();
    const send = mock(async () => ({ messageId: "outbound-1" }));
    const renewActiveTarget = mock(async () => true);
    const sendTyping = mock(async () => {});
    const target = makeResponse().target!;
    const gateway = makeGateway(send, { getActiveTarget: () => target, renewActiveTarget, sendTyping });

    await handleRuntimePresence(gateway, sessionName, { type: "assistant.message", _source: target });
    renewActiveTarget.mockClear();
    sendTyping.mockClear();
    await handleResponse(gateway, sessionName, makeResponse({ target }));

    // The platform clears the indicator when the message is posted, and quiet work sends no runtime event
    // (2026-12-01: ~6 s with no indicator), so the delivery itself re-asserts it while the turn is in flight.
    await wait(1_500);
    expect(renewActiveTarget).toHaveBeenCalled();
  });

  it("forces delayed presence renewal from the response target when runtime activity continues cross-daemon", async () => {
    const { sessionName } = seedSession();
    const send = mock(async () => ({ messageId: "outbound-1" }));
    const renewActiveTarget = mock(async () => false);
    const sendTyping = mock(async () => {});
    const target = makeResponse().target!;
    const gateway = makeGateway(send, { renewActiveTarget, sendTyping });

    await handleRuntimePresence(gateway, sessionName, { type: "assistant.message", _source: target });
    renewActiveTarget.mockClear();
    sendTyping.mockClear();
    await handleResponse(gateway, sessionName, makeResponse({ target }));

    expect(sendTyping).not.toHaveBeenCalledWith(expect.any(String), expect.any(String), true);
    await handleRuntimePresence(gateway, sessionName, { type: "tool.started", _source: target });
    await wait(1_050);
    expect(renewActiveTarget).not.toHaveBeenCalled();
    expect(sendTyping).toHaveBeenCalledWith(
      "11111111-1111-1111-1111-111111111111",
      "5511999999999@s.whatsapp.net",
      true,
    );
  });

  it("does not renew a stale active target after a delivered non-final response", async () => {
    const { sessionName } = seedSession();
    const send = mock(async () => ({ messageId: "outbound-1" }));
    const renewActiveTarget = mock(async () => true);
    const sendTyping = mock(async () => {});
    const target = makeResponse().target!;
    const gateway = makeGateway(send, {
      getActiveTarget: () => makeOtherTarget(),
      renewActiveTarget,
      sendTyping,
    });

    await handleRuntimePresence(gateway, sessionName, { type: "assistant.message", _source: target });
    renewActiveTarget.mockClear();
    sendTyping.mockClear();
    await handleResponse(gateway, sessionName, makeResponse({ target }));

    await handleRuntimePresence(gateway, sessionName, { type: "tool.started", _source: target });
    await wait(1_050);
    expect(renewActiveTarget).not.toHaveBeenCalled();
    expect(sendTyping).toHaveBeenCalledWith(
      "11111111-1111-1111-1111-111111111111",
      "5511999999999@s.whatsapp.net",
      true,
    );
    expect(sendTyping).not.toHaveBeenCalledWith(
      "11111111-1111-1111-1111-111111111111",
      "120363000000000000@g.us",
      true,
    );
  });

  it("does not renew after a delivered final response when the turn completes within the grace window", async () => {
    const { sessionName } = seedSession();
    const send = mock(async () => ({ messageId: "outbound-1" }));
    const renewActiveTarget = mock(async () => true);
    const sendTyping = mock(async () => {});
    const target = makeResponse().target!;
    const gateway = makeGateway(send, { getActiveTarget: () => target, renewActiveTarget, sendTyping });

    await handleRuntimePresence(gateway, sessionName, { type: "assistant.message", _source: target });
    renewActiveTarget.mockClear();
    await handleResponse(gateway, sessionName, makeResponse({ target }));
    await handleRuntimePresence(gateway, sessionName, { type: "turn.complete", _source: target });
    await wait(1_050);

    expect(renewActiveTarget).not.toHaveBeenCalled();
    expect(sendTyping).not.toHaveBeenCalledWith(expect.any(String), expect.any(String), true);
  });

  it("renews native Slack presence from delivery alone while the turn is active", async () => {
    const { sessionName } = seedSession();
    const target = makeSlackTarget();
    const gateway = makeGateway(
      mock(async () => ({ messageId: "outbound-1" })),
      {
        renewActiveTarget: mock(async () => false),
      },
    );

    await handleRuntimePresence(gateway, sessionName, { type: "assistant.message", _source: target });
    emitted.length = 0;

    await handleDeliveryObservation(gateway, sessionName, {
      status: "delivered",
      platformMessageId: "1783269000.123456",
      target,
    });

    await wait(1_500);
    expect(emitted).toContainEqual([
      "ravi.channel.presence.slack",
      expect.objectContaining({
        sessionName,
        active: true,
        reason: "native-delivery-renew",
        target: expect.objectContaining({
          channel: "slack",
          chatId: "C123",
          statusAnchorKind: "last_outbound_message",
          statusAnchorMessageId: "1783269000.123456",
          sourceMessageId: "1783268187.075159",
        }),
      }),
    ]);
  });

  it("moves native Slack presence to a delivered commentary message immediately", async () => {
    const { sessionName } = seedSession();
    const target = makeSlackTarget();
    const gateway = makeGateway(
      mock(async () => ({ messageId: "outbound-1" })),
      {
        renewActiveTarget: mock(async () => false),
      },
    );

    await handleRuntimePresence(gateway, sessionName, { type: "assistant.message", _source: target });
    emitted.length = 0;

    await handleDeliveryObservation(gateway, sessionName, {
      status: "delivered",
      platformMessageId: "1783269000.123456",
      responsePhase: "commentary",
      target,
    });

    expect(emitted).toContainEqual([
      "ravi.channel.presence.slack",
      expect.objectContaining({
        sessionName,
        active: true,
        reason: "native-delivery-commentary",
        target: expect.objectContaining({
          channel: "slack",
          chatId: "C123",
          statusAnchorKind: "last_outbound_message",
          statusAnchorMessageId: "1783269000.123456",
          sourceMessageId: "1783268187.075159",
        }),
      }),
    ]);
  });

  it("does not reactivate native Slack presence for a delivered final answer", async () => {
    const { sessionName } = seedSession();
    const target = makeSlackTarget();
    const gateway = makeGateway(
      mock(async () => ({ messageId: "outbound-1" })),
      {
        renewActiveTarget: mock(async () => false),
      },
    );

    await handleRuntimePresence(gateway, sessionName, { type: "assistant.message", _source: target });
    emitted.length = 0;

    await handleDeliveryObservation(gateway, sessionName, {
      status: "delivered",
      platformMessageId: "1783269000.123456",
      responsePhase: "final_answer",
      target,
    });

    expect(emitted).not.toContainEqual([
      "ravi.channel.presence.slack",
      expect.objectContaining({
        active: true,
        target: expect.objectContaining({
          statusAnchorMessageId: "1783269000.123456",
        }),
      }),
    ]);
  });

  it("keeps native Slack presence on the delivered outbound anchor during later runtime activity", async () => {
    const { sessionName } = seedSession();
    const target = makeSlackTarget();
    delete target.threadId;
    const gateway = makeGateway(
      mock(async () => ({ messageId: "outbound-1" })),
      {
        renewActiveTarget: mock(async () => false),
      },
    );

    await handleRuntimePresence(gateway, sessionName, { type: "assistant.message", _source: target });
    await handleDeliveryObservation(gateway, sessionName, {
      status: "delivered",
      platformMessageId: "1783269000.123456",
      target,
    });
    emitted.length = 0;
    (
      gateway as unknown as {
        presenceRenewedAt: Map<string, number>;
      }
    ).presenceRenewedAt.set(sessionName, Date.now() - 5_000);

    await handleRuntimePresence(gateway, sessionName, { type: "tool.started", _source: target });

    expect(emitted).toContainEqual([
      "ravi.channel.presence.slack",
      expect.objectContaining({
        sessionName,
        active: true,
        reason: "runtime-tool.started",
        target: expect.objectContaining({
          channel: "slack",
          chatId: "C123",
          statusAnchorKind: "last_outbound_message",
          statusAnchorMessageId: "1783269000.123456",
          sourceMessageId: "1783268187.075159",
        }),
      }),
    ]);
    expect(emitted).not.toContainEqual([
      "ravi.channel.presence.slack",
      expect.objectContaining({
        sessionName,
        active: true,
        reason: "runtime-tool.started",
        target: expect.not.objectContaining({
          statusAnchorMessageId: "1783269000.123456",
        }),
      }),
    ]);
  });

  it("restores native Slack outbound anchors from trace after gateway restart", async () => {
    const { sessionName } = seedSession();
    const target = makeSlackTarget();
    delete target.threadId;
    recordDeliveryTrace({
      sessionName,
      delivery: {
        status: "delivered",
        messageId: "1783269000.123456",
        target,
      },
    });
    const gateway = makeGateway(
      mock(async () => ({ messageId: "outbound-1" })),
      {
        renewActiveTarget: mock(async () => false),
      },
    );

    await handleRuntimePresence(gateway, sessionName, { type: "tool.started", _source: target });

    expect(emitted).toContainEqual([
      "ravi.channel.presence.slack",
      expect.objectContaining({
        sessionName,
        active: true,
        reason: "runtime-tool.started",
        target: expect.objectContaining({
          channel: "slack",
          chatId: "C123",
          statusAnchorKind: "last_outbound_message",
          statusAnchorMessageId: "1783269000.123456",
          sourceMessageId: "1783268187.075159",
        }),
      }),
    ]);
  });

  it("clears the restored native Slack outbound anchor on terminal events after gateway restart", async () => {
    const { sessionName } = seedSession();
    const target = makeSlackTarget();
    delete target.threadId;
    recordDeliveryTrace({
      sessionName,
      delivery: {
        status: "delivered",
        messageId: "1783269000.123456",
        target,
      },
    });
    const gateway = makeGateway(mock(async () => ({ messageId: "outbound-1" })));

    await handleRuntimePresence(gateway, sessionName, { type: "turn.complete", _source: target });

    expect(emitted).toContainEqual([
      "ravi.channel.presence.slack",
      expect.objectContaining({
        sessionName,
        active: false,
        reason: "terminal-stop",
        target: expect.objectContaining({
          channel: "slack",
          chatId: "C123",
          statusAnchorKind: "last_outbound_message",
          statusAnchorMessageId: "1783269000.123456",
          sourceMessageId: "1783268187.075159",
        }),
      }),
    ]);
  });

  it.each(["prompt.published", "prompt.received"])(
    "starts native Slack presence on %s before execution",
    async (type) => {
      const { sessionName } = seedSession();
      const target = makeSlackTarget();
      const gateway = makeGateway(
        mock(async () => ({ messageId: "outbound-1" })),
        {
          renewActiveTarget: mock(async () => false),
        },
      );

      await handleRuntimePresence(gateway, sessionName, {
        type,
        _source: target,
      });

      expect(emitted).toContainEqual([
        "ravi.channel.presence.slack",
        expect.objectContaining({
          sessionName,
          active: true,
          reason: `runtime-${type}`,
          target: expect.objectContaining({
            channel: "slack",
            chatId: "C123",
            sourceMessageId: "1783268187.075159",
          }),
        }),
      ]);
    },
  );

  it("keeps native Slack presence on the person's message when a chat action posts a thread card", async () => {
    const { sessionName } = seedSession();
    const target = makeSlackTarget();
    delete target.threadId;
    const gateway = makeGateway(
      mock(async () => ({ messageId: "outbound-1" })),
      {
        renewActiveTarget: mock(async () => false),
      },
    );

    await handleRuntimePresence(gateway, sessionName, { type: "prompt.received", _source: target });
    await handleDeliveryObservation(gateway, sessionName, {
      status: "delivered",
      platformMessageId: "1783269000.555555",
      responsePhase: "chat_action",
      target,
    });
    emitted.length = 0;
    (
      gateway as unknown as {
        presenceRenewedAt: Map<string, number>;
      }
    ).presenceRenewedAt.set(sessionName, Date.now() - 5_000);

    await handleRuntimePresence(gateway, sessionName, { type: "tool.started", _source: target });

    const presence = emitted.filter(([topic]) => topic === "ravi.channel.presence.slack").map(([, payload]) => payload);
    expect(presence.length).toBeGreaterThan(0);
    for (const payload of presence) {
      expect(payload.active).toBe(true);
      expect((payload.target as Record<string, unknown>).statusAnchorMessageId).toBeUndefined();
      expect((payload.target as Record<string, unknown>).sourceMessageId).toBe("1783268187.075159");
    }
  });

  it("does not clear the queued message's indicator when an earlier turn ends", async () => {
    const { sessionName } = seedSession();
    const target = makeSlackTarget();
    delete target.threadId;
    const replyTarget = { ...target };
    delete replyTarget.sourceMessageId;
    const queuedTarget = { ...target, sourceMessageId: "1783269584.402329" };
    const gateway = makeGateway(
      mock(async () => ({ messageId: "outbound-1" })),
      {
        renewActiveTarget: mock(async () => false),
        clearActiveTarget: mock(async () => {}),
      },
    );

    // A turn with no inbound message (a system notice) is running on the bound output.
    await handleRuntimePresence(gateway, sessionName, { type: "prompt.received", _source: replyTarget });
    // The person writes while it runs: the prompt is queued and the indicator starts on their message.
    await handleRuntimePresence(gateway, sessionName, { type: "prompt.published", _source: queuedTarget });
    emitted.length = 0;

    // The earlier turn ends.
    await handleRuntimePresence(gateway, sessionName, { type: "turn.complete", _source: replyTarget });

    expect(emitted).not.toContainEqual(["ravi.channel.presence.slack", expect.objectContaining({ active: false })]);

    // The queued turn runs and ends: now the indicator stops on the person's message.
    await handleRuntimePresence(gateway, sessionName, { type: "prompt.received", _source: queuedTarget });
    await handleRuntimePresence(gateway, sessionName, { type: "turn.complete", _source: queuedTarget });

    expect(emitted).toContainEqual([
      "ravi.channel.presence.slack",
      expect.objectContaining({
        active: false,
        target: expect.objectContaining({ sourceMessageId: "1783269584.402329" }),
      }),
    ]);
  });

  it("keeps the person's indicator when an earlier turn ends after their message reached the live runtime", async () => {
    // 2026-12-04 10:55:15Z, session main: a thread notice (its own source, presence suppressed) was
    // running; the person's message was pushed into the live runtime, so prompt.received arrived for
    // it BEFORE the notice's turn.complete. The notice's terminal event then stopped the person's
    // indicator and marked the session terminal: no presence at all for the next two minutes of work.
    const { sessionName } = seedSession();
    const target = makeSlackTarget();
    delete target.threadId;
    const noticeTarget = { ...target, sourceMessageId: "1796269565.683289", suppressPresence: true };
    const personTarget = { ...target, sourceMessageId: "1796381713.599049" };
    const gateway = makeGateway(
      mock(async () => ({ messageId: "outbound-1" })),
      {
        renewActiveTarget: mock(async () => false),
        clearActiveTarget: mock(async () => {}),
      },
    );

    await handleRuntimePresence(gateway, sessionName, { type: "prompt.received", _source: noticeTarget });
    // Receipt before publish, as in the trace (the publish event is fire-and-forget).
    await handleRuntimePresence(gateway, sessionName, { type: "prompt.received", _source: personTarget });
    await handleRuntimePresence(gateway, sessionName, { type: "prompt.published", _source: personTarget });
    emitted.length = 0;

    // The notice's turn ends.
    await handleRuntimePresence(gateway, sessionName, { type: "turn.complete", _source: noticeTarget });
    expect(emitted).not.toContainEqual(["ravi.channel.presence.slack", expect.objectContaining({ active: false })]);

    // The person's turn keeps working: its activity renews the indicator (past the throttle and the
    // native status refresh window, so the renewal reaches the platform and proves the turn is live).
    const internals = gateway as unknown as {
      presenceRenewedAt: Map<string, number>;
      nativeStatusRefreshMs: number;
    };
    internals.presenceRenewedAt.set(sessionName, Date.now() - 5_000);
    internals.nativeStatusRefreshMs = 0;
    await handleRuntimePresence(gateway, sessionName, { type: "tool.started", _source: personTarget });
    expect(emitted).toContainEqual([
      "ravi.channel.presence.slack",
      expect.objectContaining({
        active: true,
        target: expect.objectContaining({ sourceMessageId: "1796381713.599049" }),
      }),
    ]);

    // Its own end stops it.
    emitted.length = 0;
    await handleRuntimePresence(gateway, sessionName, { type: "turn.complete", _source: personTarget });
    expect(emitted).toContainEqual([
      "ravi.channel.presence.slack",
      expect.objectContaining({
        active: false,
        target: expect.objectContaining({ sourceMessageId: "1796381713.599049" }),
      }),
    ]);
  });

  describe("a background notice's end while the person's turn is on", () => {
    // 2026-12-05 11:30:17Z, session main: a thread notice (presence suppressed, NO message id) was
    // running; Luís's message reached the live runtime (indicator set at .795); the runtime interrupted
    // the notice to take it and the notice's `turn.interrupted` stopped the indicator at .823 (28 ms).
    // The restarted runtime then answered him for 30 s with no indicator.
    function setup() {
      const { sessionName } = seedSession();
      const target = makeSlackTarget();
      delete target.threadId;
      const noticeTarget = { ...target, suppressPresence: true };
      delete (noticeTarget as { sourceMessageId?: string }).sourceMessageId;
      const personTarget = { ...target, sourceMessageId: "1796470217.468839" };
      const gateway = makeGateway(
        mock(async () => ({ messageId: "outbound-1" })),
        {
          renewActiveTarget: mock(async () => false),
          clearActiveTarget: mock(async () => {}),
        },
      );
      const internals = gateway as unknown as {
        presenceRenewedAt: Map<string, number>;
        nativeStatusRefreshMs: number;
        runningTurnSilenceMs: number;
        queuedPromptGraceMs: number;
      };
      return { sessionName, target, noticeTarget, personTarget, gateway, internals };
    }
    const presenceCalls = () =>
      emitted
        .filter(([topic]) => topic === "ravi.channel.presence.slack")
        .map(([, payload]) => (payload.active ? "set" : "clear"));

    for (const withId of [false, true]) {
      it(`keeps the indicator when the notice (${withId ? "with" : "without"} a message id) is interrupted to take the person's message`, async () => {
        const { sessionName, noticeTarget: bareNotice, personTarget, gateway, internals } = setup();
        const noticeTarget = withId ? { ...bareNotice, sourceMessageId: "1796269565.683289" } : bareNotice;
        await handleRuntimePresence(gateway, sessionName, { type: "prompt.received", _source: noticeTarget });
        await handleRuntimePresence(gateway, sessionName, { type: "prompt.published", _source: personTarget });
        await handleRuntimePresence(gateway, sessionName, { type: "prompt.received", _source: personTarget });
        expect(presenceCalls()).toContain("set");
        emitted.length = 0;
        await handleRuntimePresence(gateway, sessionName, { type: "turn.interrupted", _source: noticeTarget });
        expect(presenceCalls()).not.toContain("clear");

        // The restarted runtime works on the person's message: its activity renews the indicator.
        internals.presenceRenewedAt.set(sessionName, Date.now() - 5_000);
        internals.nativeStatusRefreshMs = 0;
        await handleRuntimePresence(gateway, sessionName, { type: "tool.started", _source: personTarget });
        expect(presenceCalls()).toContain("set");
        expect(presenceCalls()).not.toContain("clear");

        // The person's own end stops it.
        emitted.length = 0;
        await handleRuntimePresence(gateway, sessionName, { type: "turn.complete", _source: personTarget });
        expect(presenceCalls()).toContain("clear");
      });
    }

    it("keeps the indicator when a notice with no message id completes behind the person's turn", async () => {
      const { sessionName, noticeTarget, personTarget, gateway } = setup();
      await handleRuntimePresence(gateway, sessionName, { type: "prompt.received", _source: noticeTarget });
      await handleRuntimePresence(gateway, sessionName, { type: "prompt.received", _source: personTarget });
      emitted.length = 0;
      await handleRuntimePresence(gateway, sessionName, { type: "turn.complete", _source: noticeTarget });
      expect(presenceCalls()).not.toContain("clear");
      await handleRuntimePresence(gateway, sessionName, { type: "turn.complete", _source: personTarget });
      expect(presenceCalls()).toContain("clear");
    });

    it("keeps the queued message's indicator when the notice is interrupted before pickup, then bounds it", async () => {
      const { sessionName, noticeTarget, personTarget, gateway, internals } = setup();
      internals.queuedPromptGraceMs = 60;
      await handleRuntimePresence(gateway, sessionName, { type: "prompt.received", _source: noticeTarget });
      await handleRuntimePresence(gateway, sessionName, { type: "prompt.published", _source: personTarget });
      emitted.length = 0;
      await handleRuntimePresence(gateway, sessionName, { type: "turn.interrupted", _source: noticeTarget });
      expect(presenceCalls()).not.toContain("clear");
      await wait(300);
      expect(presenceCalls()).toContain("clear");
    });

    it("bounds the kept indicator by the running turn's silence deadline", async () => {
      const { sessionName, noticeTarget, personTarget, gateway, internals } = setup();
      internals.runningTurnSilenceMs = 40;
      await handleRuntimePresence(gateway, sessionName, { type: "prompt.received", _source: noticeTarget });
      await handleRuntimePresence(gateway, sessionName, { type: "prompt.received", _source: personTarget });
      emitted.length = 0;
      await handleRuntimePresence(gateway, sessionName, { type: "turn.interrupted", _source: noticeTarget });
      expect(presenceCalls()).not.toContain("clear");
      await wait(400);
      expect(presenceCalls()).toContain("clear");
    });

    it("still stops a notice's end when no person's turn is on", async () => {
      const { sessionName, noticeTarget, gateway } = setup();
      await handleRuntimePresence(gateway, sessionName, { type: "prompt.received", _source: noticeTarget });
      await handleRuntimePresence(gateway, sessionName, { type: "turn.interrupted", _source: noticeTarget });
      await handleRuntimePresence(gateway, sessionName, { type: "turn.complete", _source: noticeTarget });
      expect(presenceCalls()).not.toContain("set");
      const state = gateway as unknown as {
        terminalRuntimeSessions: Set<string>;
        runningTurnSilenceStops: Map<string, unknown>;
      };
      expect(state.terminalRuntimeSessions.has(sessionName)).toBe(true);
      expect(state.runningTurnSilenceStops.has(sessionName)).toBe(false);
    });
  });

  it("forgets a notice's session state once the notice ends with nobody else on", async () => {
    // Review of 0b213ef (Codex N7): a session that only runs notices kept its key forever.
    const { sessionName } = seedSession();
    const target = makeSlackTarget();
    delete target.threadId;
    const noticeTarget = { ...target, suppressPresence: true };
    delete (noticeTarget as { sourceMessageId?: string }).sourceMessageId;
    const gateway = makeGateway(
      mock(async () => ({ messageId: "outbound-1" })),
      {
        renewActiveTarget: mock(async () => false),
        clearActiveTarget: mock(async () => {}),
      },
    );
    await handleRuntimePresence(gateway, sessionName, { type: "prompt.received", _source: noticeTarget });
    await handleRuntimePresence(gateway, sessionName, { type: "turn.complete", _source: noticeTarget });
    const state = gateway as unknown as { noticeBehindPersonTurn: Set<string>; noticeKeptSilenceStop: Set<string> };
    expect(state.noticeBehindPersonTurn.has(sessionName)).toBe(false);
    expect(state.noticeKeptSilenceStop.has(sessionName)).toBe(false);
  });

  describe("a background notice never moves or stretches the person's indicator", () => {
    function setup() {
      const { sessionName } = seedSession();
      const target = makeSlackTarget();
      delete target.threadId;
      const noticeTarget = { ...target, suppressPresence: true };
      delete (noticeTarget as { sourceMessageId?: string }).sourceMessageId;
      const personA = { ...target, chatId: "DA", sourceMessageId: "100.001" };
      const personB = { ...target, chatId: "DB", sourceMessageId: "100.002" };
      const gateway = makeGateway(
        mock(async () => ({ messageId: "outbound-1" })),
        { renewActiveTarget: mock(async () => false), clearActiveTarget: mock(async () => {}) },
      );
      return { sessionName, target, noticeTarget, personA, personB, gateway };
    }
    const calls = (chatId: string, active: boolean) =>
      emitted.filter(
        ([topic, payload]) =>
          topic === "ravi.channel.presence.slack" &&
          payload.active === active &&
          (payload.target as { chatId?: string } | undefined)?.chatId === chatId,
      ).length;

    it("lights a second chat of the same session at once, with a notice in between", async () => {
      // Review of 8b3911b (Codex B1): with a notice between A and B, B got no set for its whole turn.
      const { sessionName, noticeTarget, personA, personB, gateway } = setup();
      await handleRuntimePresence(gateway, sessionName, { type: "prompt.received", _source: personA });
      await handleRuntimePresence(gateway, sessionName, { type: "prompt.received", _source: noticeTarget });
      await handleRuntimePresence(gateway, sessionName, { type: "prompt.published", _source: personB });
      await handleRuntimePresence(gateway, sessionName, { type: "prompt.received", _source: personB });
      expect(calls("DB", true)).toBeGreaterThan(0);
      await handleRuntimePresence(gateway, sessionName, { type: "turn.complete", _source: personA });
      expect(calls("DB", false)).toBe(0);
      await handleRuntimePresence(gateway, sessionName, { type: "turn.complete", _source: personB });
      expect(calls("DB", false)).toBeGreaterThan(0);
    });

    it("keeps a fixed deadline when a notice keeps ending over a silent person's turn", async () => {
      // Review of 8b3911b (Codex B2, security N1): each notice end re-armed a full deadline.
      const { sessionName, noticeTarget, personA, gateway } = setup();
      (gateway as unknown as { runningTurnSilenceMs: number }).runningTurnSilenceMs = 150;
      await handleRuntimePresence(gateway, sessionName, { type: "prompt.received", _source: noticeTarget });
      await handleRuntimePresence(gateway, sessionName, { type: "prompt.received", _source: personA });
      for (let i = 0; i < 8; i += 1) {
        await handleRuntimePresence(gateway, sessionName, { type: "turn.complete", _source: noticeTarget });
        await wait(50);
      }
      // 400 ms of person silence, well past the 150 ms deadline: it stopped while notices kept ending.
      expect(calls("DA", false)).toBeGreaterThan(0);
    });

    it("arms the kept deadline once: a later notice end keeps the same timer", async () => {
      // Review of 0b213ef (Sonnet N2): the "armed once" property, proved without wall-clock timing.
      const { sessionName, noticeTarget, personA, gateway } = setup();
      const state = gateway as unknown as { runningTurnSilenceStops: Map<string, unknown> };
      await handleRuntimePresence(gateway, sessionName, { type: "prompt.received", _source: noticeTarget });
      await handleRuntimePresence(gateway, sessionName, { type: "prompt.received", _source: personA });
      await handleRuntimePresence(gateway, sessionName, { type: "turn.complete", _source: noticeTarget });
      const first = state.runningTurnSilenceStops.get(sessionName);
      expect(first).toBeDefined();
      await handleRuntimePresence(gateway, sessionName, { type: "turn.complete", _source: noticeTarget });
      await handleRuntimePresence(gateway, sessionName, { type: "turn.interrupted", _source: noticeTarget });
      expect(state.runningTurnSilenceStops.get(sessionName)).toBe(first);
    });

    it("gives up a silent kept turn but keeps a queued person's indicator, bounded by the queue deadline", async () => {
      // Matrix (orphan person turn with a person queued): the kept deadline used to clear the queued person too.
      const { sessionName, noticeTarget, personA, personB, gateway } = setup();
      const internals = gateway as unknown as {
        runningTurnSilenceMs: number;
        queuedPromptGraceMs: number;
        queuedPromptMessages: Map<string, Set<string>>;
        runningPromptTurns: Map<string, string | null>;
      };
      internals.runningTurnSilenceMs = 40;
      internals.queuedPromptGraceMs = 5_000;
      await handleRuntimePresence(gateway, sessionName, { type: "prompt.received", _source: noticeTarget });
      await handleRuntimePresence(gateway, sessionName, { type: "prompt.received", _source: personA });
      await handleRuntimePresence(gateway, sessionName, { type: "turn.complete", _source: noticeTarget });
      await handleRuntimePresence(gateway, sessionName, { type: "prompt.published", _source: personB });
      await wait(300);
      expect(calls("DA", false)).toBe(0);
      expect(internals.runningPromptTurns.has(sessionName)).toBe(false);
      expect(internals.queuedPromptMessages.get(sessionName)?.has("100.002")).toBe(true);
      // The queue deadline now bounds the queued person's indicator; the pickup cancels it.
      expect(
        (gateway as unknown as { queuedPromptStops: Map<string, unknown> }).queuedPromptStops.has(sessionName),
      ).toBe(true);
      await handleRuntimePresence(gateway, sessionName, { type: "prompt.received", _source: personB });
      expect(
        (gateway as unknown as { queuedPromptStops: Map<string, unknown> }).queuedPromptStops.has(sessionName),
      ).toBe(false);
    });

    for (const order of ["person first", "notice first", "queued person"]) {
      it.each(["same", "different", "missing", "no source"])(
        `keeps the person's indicator when a cron start is rejected, ${order}, id=%s`,
        async (id) => {
          const { sessionName, personA, gateway } = setup();
          const source =
            id === "no source"
              ? undefined
              : {
                  ...personA,
                  suppressPresence: true,
                  sourceMessageId: id === "same" ? personA.sourceMessageId : id === "different" ? "100.002" : undefined,
                };
          const notice = (type: string) =>
            handleRuntimePresence(gateway, sessionName, { type, _source: source, noticeReceiptId: "cron-1" });
          const person = (type: string) => handleRuntimePresence(gateway, sessionName, { type, _source: personA });
          if (order === "notice first") await notice("prompt.received");
          await person(order === "queued person" ? "prompt.published" : "prompt.received");
          if (order !== "notice first") await notice("prompt.received");
          await notice("dispatch.start_rejected");
          const state = gateway as unknown as {
            activeRuntimeSessions: Set<string>;
            runningTurnSilenceStops: Map<string, unknown>;
            queuedPromptStops: Map<string, unknown>;
          };
          expect(state.activeRuntimeSessions.has(sessionName)).toBeTrue();
          const deadlines = order === "queued person" ? state.queuedPromptStops : state.runningTurnSilenceStops;
          expect(deadlines.has(sessionName)).toBeTrue();
          expect(calls("DA", true)).toBeGreaterThan(0);
          expect(calls("DA", false)).toBe(0);
          if (order === "queued person") await person("prompt.received");
          // A rejected notice cannot make an earlier background terminal look like a batch.
          await handleRuntimePresence(gateway, sessionName, {
            type: "turn.complete",
            _source: { ...personA, suppressPresence: true },
          });
          expect(calls("DA", false)).toBe(0);
          await person("turn.complete");
          expect(calls("DA", false)).toBe(1);
        },
      );
    }

    it("keeps a real batch end eligible when another notice is rejected under the same ID", async () => {
      const { sessionName, personA, gateway } = setup();
      const source = { ...personA, suppressPresence: true };
      await handleRuntimePresence(gateway, sessionName, { type: "prompt.received", _source: personA });
      for (const noticeReceiptId of ["batch", "refused"]) {
        await handleRuntimePresence(gateway, sessionName, {
          type: "prompt.received",
          _source: source,
          noticeReceiptId,
        });
      }
      await handleRuntimePresence(gateway, sessionName, {
        type: "dispatch.start_rejected",
        _source: source,
        noticeReceiptId: "refused",
      });
      expect(calls("DA", false)).toBe(0);
      await handleRuntimePresence(gateway, sessionName, { type: "turn.complete", _source: source });
      expect(calls("DA", false)).toBe(1);
    });

    it("ends the person's indicator when a notice taken in behind the person ends their batch", async () => {
      // Security N2: a batch [person, notice] ends with the last message's source (the notice).
      const { sessionName, noticeTarget, personA, gateway } = setup();
      await handleRuntimePresence(gateway, sessionName, { type: "prompt.received", _source: personA });
      await handleRuntimePresence(gateway, sessionName, { type: "prompt.received", _source: noticeTarget });
      await handleRuntimePresence(gateway, sessionName, { type: "turn.complete", _source: noticeTarget });
      expect(calls("DA", false)).toBeGreaterThan(0);
    });

    it("does not drop a queued person's message when a notice ends under the same id", async () => {
      // Codex N2: a notice may inherit a message id; its end removed the person's queued message.
      const { sessionName, noticeTarget, personA, gateway } = setup();
      await handleRuntimePresence(gateway, sessionName, { type: "prompt.published", _source: personA });
      await handleRuntimePresence(gateway, sessionName, {
        type: "turn.complete",
        _source: { ...noticeTarget, sourceMessageId: personA.sourceMessageId },
      });
      expect(calls("DA", false)).toBe(0);
      const state = gateway as unknown as { queuedPromptMessages: Map<string, Set<string>> };
      expect(state.queuedPromptMessages.get(sessionName)?.has("100.001")).toBe(true);
    });

    it("does not stop the person's indicator on a notice's silent answer", async () => {
      // Codex N1: a silent response with the notice's target stopped the person's indicator.
      const { sessionName, noticeTarget, personA, gateway } = setup();
      await handleRuntimePresence(gateway, sessionName, { type: "prompt.received", _source: noticeTarget });
      await handleRuntimePresence(gateway, sessionName, { type: "prompt.received", _source: personA });
      await handleResponse(gateway, sessionName, makeResponse({ response: SILENT_TOKEN, target: noticeTarget }));
      expect(calls("DA", false)).toBe(0);
    });
  });

  describe("a running turn kept on after an earlier turn's end", () => {
    function setup() {
      const { sessionName } = seedSession();
      const target = makeSlackTarget();
      delete target.threadId;
      const noticeTarget = { ...target, sourceMessageId: "1796269565.683289", suppressPresence: true };
      const personTarget = { ...target, sourceMessageId: "1796381713.599049" };
      const gateway = makeGateway(
        mock(async () => ({ messageId: "outbound-1" })),
        {
          renewActiveTarget: mock(async () => false),
          clearActiveTarget: mock(async () => {}),
        },
      );
      return { sessionName, target, noticeTarget, personTarget, gateway };
    }
    const stoppedOn = (id: string): [string, Record<string, unknown>] => [
      "ravi.channel.presence.slack",
      expect.objectContaining({ active: false, target: expect.objectContaining({ sourceMessageId: id }) }),
    ];

    it("stops when the running turn goes silent and its own end never arrives", async () => {
      const { sessionName, noticeTarget, personTarget, gateway } = setup();
      (gateway as unknown as { runningTurnSilenceMs: number }).runningTurnSilenceMs = 40;
      await handleRuntimePresence(gateway, sessionName, { type: "prompt.received", _source: noticeTarget });
      await handleRuntimePresence(gateway, sessionName, { type: "prompt.received", _source: personTarget });
      await handleRuntimePresence(gateway, sessionName, { type: "turn.complete", _source: noticeTarget });
      emitted.length = 0;
      await wait(400);
      expect(emitted).toContainEqual(stoppedOn("1796381713.599049"));
    });

    it("keeps it on while the running turn is still active", async () => {
      const { sessionName, noticeTarget, personTarget, gateway } = setup();
      (gateway as unknown as { runningTurnSilenceMs: number }).runningTurnSilenceMs = 150;
      await handleRuntimePresence(gateway, sessionName, { type: "prompt.received", _source: noticeTarget });
      await handleRuntimePresence(gateway, sessionName, { type: "prompt.received", _source: personTarget });
      await handleRuntimePresence(gateway, sessionName, { type: "turn.complete", _source: noticeTarget });
      emitted.length = 0;
      for (let i = 0; i < 4; i += 1) {
        await wait(60);
        await handleRuntimePresence(gateway, sessionName, { type: "tool.started", _source: personTarget });
      }
      expect(emitted).not.toContainEqual(["ravi.channel.presence.slack", expect.objectContaining({ active: false })]);
    });

    it("stops when the end names a message the runtime was never seen taking", async () => {
      // A merged batch can end under the id of a message other than the one received: that end is the
      // running turn's, not an earlier one's.
      const { sessionName, target, personTarget, gateway } = setup();
      await handleRuntimePresence(gateway, sessionName, { type: "prompt.received", _source: personTarget });
      emitted.length = 0;
      await handleRuntimePresence(gateway, sessionName, {
        type: "turn.complete",
        _source: { ...target, sourceMessageId: "1796381713.700000" },
      });
      expect(emitted).toContainEqual(["ravi.channel.presence.slack", expect.objectContaining({ active: false })]);
    });

    it("stops when the running turn ends with no message", async () => {
      const { sessionName, target, personTarget, gateway } = setup();
      const replyTarget = { ...target };
      delete replyTarget.sourceMessageId;
      await handleRuntimePresence(gateway, sessionName, { type: "prompt.received", _source: personTarget });
      emitted.length = 0;
      await handleRuntimePresence(gateway, sessionName, { type: "turn.complete", _source: replyTarget });
      expect(emitted).toContainEqual(["ravi.channel.presence.slack", expect.objectContaining({ active: false })]);
    });

    it("stops at the person's end when a background notice was pushed behind it", async () => {
      const { sessionName, noticeTarget, personTarget, gateway } = setup();
      await handleRuntimePresence(gateway, sessionName, { type: "prompt.received", _source: personTarget });
      await handleRuntimePresence(gateway, sessionName, { type: "prompt.received", _source: noticeTarget });
      emitted.length = 0;
      await handleRuntimePresence(gateway, sessionName, { type: "turn.complete", _source: personTarget });
      expect(emitted).toContainEqual(stoppedOn("1796381713.599049"));
    });
  });

  it("does not clear the queued WhatsApp message's typing when an earlier turn ends", async () => {
    const { sessionName } = seedSession();
    const queuedTarget = makeResponse().target!;
    const replyTarget = { ...queuedTarget };
    delete replyTarget.sourceMessageId;
    const clearActiveTarget = mock(async () => {});
    const gateway = makeGateway(
      mock(async () => ({ messageId: "outbound-1" })),
      {
        getActiveTarget: () => queuedTarget,
        renewActiveTarget: mock(async () => true),
        clearActiveTarget,
      },
    );

    await handleRuntimePresence(gateway, sessionName, { type: "prompt.received", _source: replyTarget });
    await handleRuntimePresence(gateway, sessionName, { type: "prompt.published", _source: queuedTarget });
    await handleRuntimePresence(gateway, sessionName, { type: "turn.complete", _source: replyTarget });

    expect(clearActiveTarget).not.toHaveBeenCalled();

    await handleRuntimePresence(gateway, sessionName, { type: "prompt.received", _source: queuedTarget });
    await handleRuntimePresence(gateway, sessionName, { type: "turn.complete", _source: queuedTarget });

    expect(clearActiveTarget).toHaveBeenCalledTimes(1);
  });

  it("stops the queued message's indicator when the runtime never picks the prompt up", async () => {
    const { sessionName } = seedSession();
    const target = makeSlackTarget();
    delete target.threadId;
    const replyTarget = { ...target };
    delete replyTarget.sourceMessageId;
    const queuedTarget = { ...target, sourceMessageId: "1783269584.402329" };
    const gateway = makeGateway(
      mock(async () => ({ messageId: "outbound-1" })),
      {
        renewActiveTarget: mock(async () => false),
        clearActiveTarget: mock(async () => {}),
      },
    );
    (gateway as unknown as { queuedPromptGraceMs: number }).queuedPromptGraceMs = 30;

    await handleRuntimePresence(gateway, sessionName, { type: "prompt.received", _source: replyTarget });
    await handleRuntimePresence(gateway, sessionName, { type: "prompt.published", _source: queuedTarget });
    await handleRuntimePresence(gateway, sessionName, { type: "turn.complete", _source: replyTarget });
    emitted.length = 0;

    // The queued prompt is dropped: no prompt.received ever arrives for it. Wide margin over the 30 ms
    // grace so a loaded machine does not make it flaky.
    await wait(400);

    expect(emitted).toContainEqual([
      "ravi.channel.presence.slack",
      expect.objectContaining({
        active: false,
        target: expect.objectContaining({ sourceMessageId: "1783269584.402329" }),
      }),
    ]);
  });

  it("keeps the indicator of a running turn when a burst left another message queued", async () => {
    const { sessionName } = seedSession();
    const target = makeSlackTarget();
    delete target.threadId;
    const replyTarget = { ...target };
    delete replyTarget.sourceMessageId;
    const secondTarget = { ...target, sourceMessageId: "1783269584.000002" };
    const thirdTarget = { ...target, sourceMessageId: "1783269584.000003" };
    const gateway = makeGateway(
      mock(async () => ({ messageId: "outbound-1" })),
      {
        renewActiveTarget: mock(async () => false),
        clearActiveTarget: mock(async () => {}),
      },
    );
    (gateway as unknown as { queuedPromptGraceMs: number }).queuedPromptGraceMs = 30;

    // An earlier turn runs; the person sends two messages in a row.
    await handleRuntimePresence(gateway, sessionName, { type: "prompt.received", _source: replyTarget });
    await handleRuntimePresence(gateway, sessionName, { type: "prompt.published", _source: secondTarget });
    await handleRuntimePresence(gateway, sessionName, { type: "prompt.published", _source: thirdTarget });
    // The earlier turn ends, then the runtime picks up the second message and works on it for long.
    await handleRuntimePresence(gateway, sessionName, { type: "turn.complete", _source: replyTarget });
    await handleRuntimePresence(gateway, sessionName, { type: "prompt.received", _source: secondTarget });
    emitted.length = 0;

    await wait(120);

    expect(emitted).not.toContainEqual(["ravi.channel.presence.slack", expect.objectContaining({ active: false })]);
  });

  it("keeps the other queued messages' indicator when one queued prompt fails before pickup", async () => {
    const { sessionName } = seedSession();
    const target = makeSlackTarget();
    delete target.threadId;
    const replyTarget = { ...target };
    delete replyTarget.sourceMessageId;
    const secondTarget = { ...target, sourceMessageId: "1783269584.000002" };
    const thirdTarget = { ...target, sourceMessageId: "1783269584.000003" };
    const gateway = makeGateway(
      mock(async () => ({ messageId: "outbound-1" })),
      {
        renewActiveTarget: mock(async () => false),
        clearActiveTarget: mock(async () => {}),
      },
    );
    (gateway as unknown as { queuedPromptGraceMs: number }).queuedPromptGraceMs = 30;

    await handleRuntimePresence(gateway, sessionName, { type: "prompt.received", _source: replyTarget });
    await handleRuntimePresence(gateway, sessionName, { type: "prompt.published", _source: secondTarget });
    await handleRuntimePresence(gateway, sessionName, { type: "prompt.published", _source: thirdTarget });
    emitted.length = 0;

    // The second message is dropped before pickup: its terminal event names it.
    await handleRuntimePresence(gateway, sessionName, { type: "turn.complete", _source: secondTarget });
    // The earlier turn is still running past the queue grace: nothing stops its indicator.
    await wait(120);

    expect(emitted).not.toContainEqual(["ravi.channel.presence.slack", expect.objectContaining({ active: false })]);
  });

  it("does not renew a stale anchor after a chat action when a newer message took over", async () => {
    const { sessionName } = seedSession();
    // A message id of its own: a renewal timer left by an earlier test cannot match it.
    const target = { ...makeSlackTarget(), sourceMessageId: "1783268999.000777" };
    delete target.threadId;
    const newerTarget = { ...target, sourceMessageId: "1783269584.402329" };
    const gateway = makeGateway(
      mock(async () => ({ messageId: "outbound-1" })),
      {
        renewActiveTarget: mock(async () => false),
      },
    );

    await handleRuntimePresence(gateway, sessionName, { type: "prompt.received", _source: target });
    await handleDeliveryObservation(gateway, sessionName, {
      status: "delivered",
      platformMessageId: "1783269000.555555",
      responsePhase: "chat_action",
      target,
    });
    // A newer message takes over the indicator before the renewal fires.
    await handleRuntimePresence(gateway, sessionName, { type: "prompt.published", _source: newerTarget });
    emitted.length = 0;
    await wait(2_000);

    expect(emitted).not.toContainEqual([
      "ravi.channel.presence.slack",
      expect.objectContaining({
        reason: "native-chat-action-renew",
        target: expect.objectContaining({ sourceMessageId: "1783268999.000777" }),
      }),
    ]);
  });

  it("keeps the running turn's indicator when the last queued prompt fails before pickup", async () => {
    const { sessionName } = seedSession();
    const target = makeSlackTarget();
    delete target.threadId;
    const replyTarget = { ...target };
    delete replyTarget.sourceMessageId;
    const queuedTarget = { ...target, sourceMessageId: "1783269584.000009" };
    const gateway = makeGateway(
      mock(async () => ({ messageId: "outbound-1" })),
      {
        renewActiveTarget: mock(async () => false),
        clearActiveTarget: mock(async () => {}),
      },
    );

    await handleRuntimePresence(gateway, sessionName, { type: "prompt.received", _source: replyTarget });
    await handleRuntimePresence(gateway, sessionName, { type: "prompt.published", _source: queuedTarget });
    emitted.length = 0;

    // The only queued prompt is dropped while the earlier turn still runs.
    await handleRuntimePresence(gateway, sessionName, { type: "turn.complete", _source: queuedTarget });

    expect(emitted).not.toContainEqual(["ravi.channel.presence.slack", expect.objectContaining({ active: false })]);
  });

  it("stops presence when the last queued prompt fails and no turn is running", async () => {
    const { sessionName } = seedSession();
    const target = makeSlackTarget();
    delete target.threadId;
    const queuedTarget = { ...target, sourceMessageId: "1783269584.000010" };
    const gateway = makeGateway(
      mock(async () => ({ messageId: "outbound-1" })),
      {
        renewActiveTarget: mock(async () => false),
        clearActiveTarget: mock(async () => {}),
      },
    );

    await handleRuntimePresence(gateway, sessionName, { type: "prompt.published", _source: queuedTarget });
    emitted.length = 0;

    await handleRuntimePresence(gateway, sessionName, { type: "turn.complete", _source: queuedTarget });

    expect(emitted).toContainEqual([
      "ravi.channel.presence.slack",
      expect.objectContaining({
        active: false,
        target: expect.objectContaining({ sourceMessageId: "1783269584.000010" }),
      }),
    ]);
  });

  it("does not arm the queue deadline when a late terminal of the earlier turn arrives during the next turn", async () => {
    const { sessionName } = seedSession();
    const target = makeSlackTarget();
    delete target.threadId;
    const replyTarget = { ...target };
    delete replyTarget.sourceMessageId;
    const secondTarget = { ...target, sourceMessageId: "1783269584.000021" };
    const thirdTarget = { ...target, sourceMessageId: "1783269584.000022" };
    const gateway = makeGateway(
      mock(async () => ({ messageId: "outbound-1" })),
      {
        renewActiveTarget: mock(async () => false),
        clearActiveTarget: mock(async () => {}),
      },
    );
    (gateway as unknown as { queuedPromptGraceMs: number }).queuedPromptGraceMs = 30;

    await handleRuntimePresence(gateway, sessionName, { type: "prompt.received", _source: replyTarget });
    await handleRuntimePresence(gateway, sessionName, { type: "prompt.published", _source: secondTarget });
    await handleRuntimePresence(gateway, sessionName, { type: "prompt.published", _source: thirdTarget });
    await handleRuntimePresence(gateway, sessionName, { type: "turn.complete", _source: replyTarget });
    await handleRuntimePresence(gateway, sessionName, { type: "prompt.received", _source: secondTarget });
    emitted.length = 0;

    // A duplicate terminal of the earlier turn arrives while the second message's turn runs.
    await handleRuntimePresence(gateway, sessionName, { type: "turn.complete", _source: replyTarget });
    await wait(150);

    expect(emitted).not.toContainEqual(["ravi.channel.presence.slack", expect.objectContaining({ active: false })]);
  });

  it("does not treat a late prompt.published as queued when the runtime already received it", async () => {
    const { sessionName } = seedSession();
    const target = makeSlackTarget();
    delete target.threadId;
    const gateway = makeGateway(
      mock(async () => ({ messageId: "outbound-1" })),
      {
        renewActiveTarget: mock(async () => false),
        clearActiveTarget: mock(async () => {}),
      },
    );

    // Idle session: the runtime receives the prompt before the publish event arrives.
    await handleRuntimePresence(gateway, sessionName, { type: "prompt.received", _source: target });
    await handleRuntimePresence(gateway, sessionName, { type: "prompt.published", _source: target });
    emitted.length = 0;

    // A terminal event without the message id (the runtime's own end of this turn) still stops it.
    const endTarget = { ...target };
    delete endTarget.sourceMessageId;
    await handleRuntimePresence(gateway, sessionName, { type: "turn.complete", _source: endTarget });

    expect(emitted).toContainEqual(["ravi.channel.presence.slack", expect.objectContaining({ active: false })]);
  });

  it("keeps the queued message's indicator when the earlier turn ends naming another message", async () => {
    const { sessionName } = seedSession();
    const target = makeSlackTarget();
    delete target.threadId;
    const earlierTarget = { ...target, sourceMessageId: "1783269000.000001" };
    const queuedTarget = { ...target, sourceMessageId: "1783269584.402329" };
    const gateway = makeGateway(
      mock(async () => ({ messageId: "outbound-1" })),
      {
        renewActiveTarget: mock(async () => false),
        clearActiveTarget: mock(async () => {}),
      },
    );

    await handleRuntimePresence(gateway, sessionName, { type: "prompt.received", _source: earlierTarget });
    await handleRuntimePresence(gateway, sessionName, { type: "prompt.published", _source: queuedTarget });
    emitted.length = 0;

    await handleRuntimePresence(gateway, sessionName, { type: "turn.complete", _source: earlierTarget });

    expect(emitted).not.toContainEqual(["ravi.channel.presence.slack", expect.objectContaining({ active: false })]);
  });

  it("renews presence on the person's message after a chat action card is delivered", async () => {
    const { sessionName } = seedSession();
    const target = makeSlackTarget();
    delete target.threadId;
    const gateway = makeGateway(
      mock(async () => ({ messageId: "outbound-1" })),
      {
        renewActiveTarget: mock(async () => false),
      },
    );

    await handleRuntimePresence(gateway, sessionName, { type: "prompt.received", _source: target });
    await handleDeliveryObservation(gateway, sessionName, {
      status: "delivered",
      platformMessageId: "1783269000.555555",
      responsePhase: "chat_action",
      target,
    });
    // Runtime activity continues after the card (a long reasoning step emits a status event).
    await handleRuntimePresence(gateway, sessionName, { type: "status", status: "thinking", _source: target });
    emitted.length = 0;
    // The post-delivery renewal runs at 100 ms and 1 s; wait with a wide margin so load does not make it flaky.
    await wait(2_000);

    expect(emitted).toContainEqual([
      "ravi.channel.presence.slack",
      expect.objectContaining({
        active: true,
        reason: "native-chat-action-renew",
        target: expect.objectContaining({ sourceMessageId: "1783268187.075159" }),
      }),
    ]);
  });

  it("starts the next native Slack prompt on the new inbound message even when an outbound anchor is remembered", async () => {
    const { sessionName } = seedSession();
    const target = makeSlackTarget();
    delete target.threadId;
    const gateway = makeGateway(
      mock(async () => ({ messageId: "outbound-1" })),
      {
        renewActiveTarget: mock(async () => false),
        clearActiveTarget: mock(async () => {}),
      },
    );

    await handleRuntimePresence(gateway, sessionName, { type: "assistant.message", _source: target });
    await handleRuntimePresence(gateway, sessionName, { type: "turn.complete", _source: target });
    await handleDeliveryObservation(gateway, sessionName, {
      status: "delivered",
      platformMessageId: "1783269000.123456",
      target,
    });
    emitted.length = 0;

    await handleRuntimePresence(gateway, sessionName, {
      type: "prompt.published",
      _source: { ...target, sourceMessageId: "1783269584.402329" },
    });

    const startPresence = emitted.find(
      ([topic, payload]) =>
        topic === "ravi.channel.presence.slack" &&
        payload.active === true &&
        payload.reason === "runtime-prompt.published",
    );
    expect(startPresence?.[1]).toEqual(
      expect.objectContaining({
        sessionName,
        active: true,
        reason: "runtime-prompt.published",
        target: expect.objectContaining({
          channel: "slack",
          chatId: "C123",
          sourceMessageId: "1783269584.402329",
        }),
      }),
    );
    expect((startPresence?.[1].target as Record<string, unknown> | undefined)?.statusAnchorMessageId).toBeUndefined();
  });

  it("clears the remembered native Slack outbound anchor on terminal events", async () => {
    const { sessionName } = seedSession();
    const target = makeSlackTarget();
    delete target.threadId;
    const gateway = makeGateway(
      mock(async () => ({ messageId: "outbound-1" })),
      {
        renewActiveTarget: mock(async () => false),
        clearActiveTarget: mock(async () => {}),
      },
    );

    await handleRuntimePresence(gateway, sessionName, { type: "assistant.message", _source: target });
    await handleDeliveryObservation(gateway, sessionName, {
      status: "delivered",
      platformMessageId: "1783269000.123456",
      target,
    });
    emitted.length = 0;

    await handleRuntimePresence(gateway, sessionName, { type: "turn.complete", _source: target });

    expect(emitted).toContainEqual([
      "ravi.channel.presence.slack",
      expect.objectContaining({
        sessionName,
        active: false,
        reason: "terminal-stop",
        target: expect.objectContaining({
          channel: "slack",
          chatId: "C123",
          statusAnchorKind: "last_outbound_message",
          statusAnchorMessageId: "1783269000.123456",
        }),
      }),
    ]);
  });

  it("forces native Slack presence clear on terminal events even when the boolean tracker was not primed", async () => {
    const { sessionName } = seedSession();
    const target = makeSlackTarget();
    const gateway = makeGateway(
      mock(async () => ({ messageId: "outbound-1" })),
      {
        renewActiveTarget: mock(async () => false),
      },
    );

    await handleRuntimePresence(gateway, sessionName, { type: "assistant.message", _source: target });
    emitted.length = 0;

    await handleRuntimePresence(gateway, sessionName, { type: "turn.complete", _source: target });

    expect(emitted).toContainEqual([
      "ravi.channel.presence.slack",
      expect.objectContaining({
        sessionName,
        active: false,
        reason: "terminal-stop",
        target: expect.objectContaining({
          channel: "slack",
          chatId: "C123",
        }),
      }),
    ]);
  });

  it("does not reactivate native Slack presence after terminal turn delivery", async () => {
    const { sessionName } = seedSession();
    const target = makeSlackTarget();
    const gateway = makeGateway(
      mock(async () => ({ messageId: "outbound-1" })),
      {
        renewActiveTarget: mock(async () => false),
        clearActiveTarget: mock(async () => {}),
      },
    );

    await handleRuntimePresence(gateway, sessionName, { type: "assistant.message", _source: target });
    await handleRuntimePresence(gateway, sessionName, { type: "turn.complete", _source: target });
    emitted.length = 0;

    await handleDeliveryObservation(gateway, sessionName, { status: "delivered", target });

    expect(emitted).not.toContainEqual([
      "ravi.channel.presence.slack",
      expect.objectContaining({
        active: true,
        reason: "native-delivery-renew",
      }),
    ]);
  });

  it("keeps presence active on interrupted turns instead of pausing", async () => {
    const { sessionName } = seedSession();
    const sendTyping = mock(async () => {});
    const renewActiveTarget = mock(async () => true);
    const clearActiveTarget = mock(() => {});
    const target = makeResponse().target!;
    const gateway = makeGateway(
      mock(async () => ({ messageId: "outbound-1" })),
      {
        sendTyping,
        getActiveTarget: () => target,
        renewActiveTarget,
        clearActiveTarget,
      },
    );

    await handleRuntimePresence(gateway, sessionName, { type: "turn.interrupted", _source: target });

    expect(renewActiveTarget).toHaveBeenCalledTimes(1);
    expect(clearActiveTarget).not.toHaveBeenCalled();
    expect(sendTyping).not.toHaveBeenCalledWith(expect.any(String), expect.any(String), false);
  });

  it("forces presence renewal from the event source on cross-daemon interrupts", async () => {
    const { sessionName } = seedSession();
    const sendTyping = mock(async () => {});
    const renewActiveTarget = mock(async () => false);
    const gateway = makeGateway(
      mock(async () => ({ messageId: "outbound-1" })),
      {
        sendTyping,
        renewActiveTarget,
      },
    );

    await handleRuntimePresence(gateway, sessionName, { type: "turn.interrupted", _source: makeResponse().target });

    expect(sendTyping).toHaveBeenCalledWith(
      "11111111-1111-1111-1111-111111111111",
      "5511999999999@s.whatsapp.net",
      true,
    );
  });

  it("keeps active presence through idle runtime status", async () => {
    const { sessionName } = seedSession();
    const sendTyping = mock(async () => {});
    const renewActiveTarget = mock(async () => true);
    const clearActiveTarget = mock(async () => {});
    const target = makeResponse().target!;
    const gateway = makeGateway(
      mock(async () => ({ messageId: "outbound-1" })),
      {
        sendTyping,
        getActiveTarget: () => target,
        renewActiveTarget,
        clearActiveTarget,
      },
    );

    await handleRuntimePresence(gateway, sessionName, { type: "assistant.message", _source: target });
    renewActiveTarget.mockClear();
    sendTyping.mockClear();
    await handleRuntimePresence(gateway, sessionName, { type: "status", status: "idle", _source: target });

    expect(renewActiveTarget).not.toHaveBeenCalled();
    expect(clearActiveTarget).not.toHaveBeenCalled();
    expect(sendTyping).not.toHaveBeenCalledWith(
      "11111111-1111-1111-1111-111111111111",
      "5511999999999@s.whatsapp.net",
      false,
    );
  });

  it("ignores raw provider terminal native events until canonical turn completion", async () => {
    const { sessionName } = seedSession();
    const sendTyping = mock(async () => {});
    const renewActiveTarget = mock(async () => true);
    const clearActiveTarget = mock(async () => {});
    const target = makeResponse().target!;
    const gateway = makeGateway(
      mock(async () => ({ messageId: "outbound-1" })),
      {
        sendTyping,
        getActiveTarget: () => target,
        renewActiveTarget,
        clearActiveTarget,
      },
    );

    await handleRuntimePresence(gateway, sessionName, { type: "assistant.message", _source: target });
    renewActiveTarget.mockClear();
    sendTyping.mockClear();
    await handleRuntimePresence(gateway, sessionName, {
      type: "provider.raw",
      nativeEvent: "turn.completed",
      _source: target,
    });

    expect(renewActiveTarget).not.toHaveBeenCalled();
    expect(clearActiveTarget).not.toHaveBeenCalled();
    expect(sendTyping).not.toHaveBeenCalledWith(
      "11111111-1111-1111-1111-111111111111",
      "5511999999999@s.whatsapp.net",
      false,
    );

    await handleRuntimePresence(gateway, sessionName, { type: "turn.complete", _source: target });

    expect(clearActiveTarget).toHaveBeenCalledTimes(1);
    expect(sendTyping).toHaveBeenCalledWith(
      "11111111-1111-1111-1111-111111111111",
      "5511999999999@s.whatsapp.net",
      false,
    );
  });

  it("does not repeat terminal presence stop for duplicate terminal events", async () => {
    const { sessionName } = seedSession();
    const sendTyping = mock(async () => {});
    const target = makeResponse().target!;
    let activeTarget: typeof target | undefined = target;
    const clearActiveTarget = mock(async () => {
      activeTarget = undefined;
    });
    const gateway = makeGateway(
      mock(async () => ({ messageId: "outbound-1" })),
      {
        sendTyping,
        getActiveTarget: () => activeTarget,
        clearActiveTarget,
      },
    );

    await handleRuntimePresence(gateway, sessionName, { type: "turn.complete", _source: target });
    sendTyping.mockClear();
    await handleRuntimePresence(gateway, sessionName, { type: "turn.completed", _source: target });

    expect(clearActiveTarget).toHaveBeenCalledTimes(1);
    expect(sendTyping).not.toHaveBeenCalled();
  });

  it.each(["dispatch.restart_suppressed", "dispatch.dropped", "dispatch.start_rejected"])(
    "stops presence when the dispatcher abandons the turn (%s)",
    async (type) => {
      const { sessionName } = seedSession();
      const sendTyping = mock(async () => {});
      const renewActiveTarget = mock(async () => true);
      const target = makeResponse().target!;
      let activeTarget: typeof target | undefined = target;
      const clearActiveTarget = mock(async () => {
        activeTarget = undefined;
      });
      const gateway = makeGateway(
        mock(async () => ({ messageId: "outbound-1" })),
        {
          sendTyping,
          getActiveTarget: () => activeTarget,
          renewActiveTarget,
          clearActiveTarget,
        },
      );

      await handleRuntimePresence(gateway, sessionName, { type: "tool.started", _source: target });
      renewActiveTarget.mockClear();
      await handleRuntimePresence(gateway, sessionName, { type, _source: target });

      expect(clearActiveTarget).toHaveBeenCalledTimes(1);
      expect(renewActiveTarget).not.toHaveBeenCalled();
    },
  );

  it("does not renew presence from raw provider events", async () => {
    const { sessionName } = seedSession();
    const sendTyping = mock(async () => {});
    const renewActiveTarget = mock(async () => true);
    const target = makeResponse().target!;
    const gateway = makeGateway(
      mock(async () => ({ messageId: "outbound-1" })),
      {
        sendTyping,
        getActiveTarget: () => target,
        renewActiveTarget,
      },
    );

    await handleRuntimePresence(gateway, sessionName, {
      type: "provider.raw",
      nativeEvent: "item.completed",
      _source: target,
    });

    expect(renewActiveTarget).not.toHaveBeenCalled();
    expect(sendTyping).not.toHaveBeenCalled();
  });

  it("does not expose typing for suppressed background runtime sources", async () => {
    const { sessionName } = seedSession();
    const sendTyping = mock(async () => {});
    const renewActiveTarget = mock(async () => true);
    const target = { ...makeResponse().target!, suppressPresence: true };
    const gateway = makeGateway(
      mock(async () => ({ messageId: "outbound-1" })),
      {
        sendTyping,
        getActiveTarget: () => target,
        renewActiveTarget,
      },
    );

    await handleRuntimePresence(gateway, sessionName, { type: "prompt.published", _source: target });
    await handleRuntimePresence(gateway, sessionName, { type: "tool.started", _source: target });

    expect(renewActiveTarget).not.toHaveBeenCalled();
    expect(sendTyping).not.toHaveBeenCalledWith(expect.any(String), expect.any(String), true);
  });

  it("does not force typing when a suppressed background turn is interrupted", async () => {
    const { sessionName } = seedSession();
    const sendTyping = mock(async () => {});
    const renewActiveTarget = mock(async () => false);
    const target = { ...makeResponse().target!, suppressPresence: true };
    const gateway = makeGateway(
      mock(async () => ({ messageId: "outbound-1" })),
      {
        sendTyping,
        renewActiveTarget,
      },
    );

    await handleRuntimePresence(gateway, sessionName, { type: "turn.interrupted", _source: target });

    expect(renewActiveTarget).not.toHaveBeenCalled();
    expect(sendTyping).not.toHaveBeenCalledWith(expect.any(String), expect.any(String), true);
  });

  it("renews active presence on runtime activity before the final response", async () => {
    const { sessionName } = seedSession();
    const sendTyping = mock(async () => {});
    const renewActiveTarget = mock(async () => true);
    const target = makeResponse().target!;
    const gateway = makeGateway(
      mock(async () => ({ messageId: "outbound-1" })),
      {
        sendTyping,
        getActiveTarget: () => target,
        renewActiveTarget,
      },
    );

    await handleRuntimePresence(gateway, sessionName, { type: "tool.started", _source: target });

    expect(renewActiveTarget).toHaveBeenCalledTimes(1);
    expect(sendTyping).not.toHaveBeenCalled();
  });

  it("uses the runtime event source instead of a stale active target", async () => {
    const { sessionName } = seedSession();
    const sendTyping = mock(async () => {});
    const renewActiveTarget = mock(async () => true);
    const target = makeResponse().target!;
    const gateway = makeGateway(
      mock(async () => ({ messageId: "outbound-1" })),
      {
        sendTyping,
        getActiveTarget: () => makeOtherTarget(),
        renewActiveTarget,
      },
    );

    await handleRuntimePresence(gateway, sessionName, { type: "tool.started", _source: target });

    expect(renewActiveTarget).not.toHaveBeenCalled();
    expect(sendTyping).toHaveBeenCalledWith(
      "11111111-1111-1111-1111-111111111111",
      "5511999999999@s.whatsapp.net",
      true,
    );
    expect(sendTyping).not.toHaveBeenCalledWith(
      "11111111-1111-1111-1111-111111111111",
      "120363000000000000@g.us",
      true,
    );
  });

  it("treats account-name and instance-id presence targets as the same chat", async () => {
    const { sessionName } = seedSession();
    const sendTyping = mock(async () => {});
    const renewActiveTarget = mock(async () => true);
    const gateway = makeGateway(
      mock(async () => ({ messageId: "outbound-1" })),
      {
        sendTyping,
        getActiveTarget: () => makeResponse().target,
        renewActiveTarget,
      },
    );

    await handleRuntimePresence(gateway, sessionName, {
      type: "tool.started",
      _source: makeInstanceAliasTarget(),
    });

    expect(renewActiveTarget).toHaveBeenCalledTimes(1);
    expect(sendTyping).not.toHaveBeenCalledWith(
      "11111111-1111-1111-1111-111111111111",
      "5511999999999@s.whatsapp.net",
      true,
    );
  });

  it("forces presence renewal from streamed activity when delivery runs outside the active consumer", async () => {
    const { sessionName } = seedSession();
    const sendTyping = mock(async () => {});
    const renewActiveTarget = mock(async () => false);
    const gateway = makeGateway(
      mock(async () => ({ messageId: "outbound-1" })),
      {
        sendTyping,
        renewActiveTarget,
      },
    );

    await handleRuntimePresence(gateway, sessionName, { type: "stream.chunk", _source: makeResponse().target });

    expect(sendTyping).toHaveBeenCalledWith(
      "11111111-1111-1111-1111-111111111111",
      "5511999999999@s.whatsapp.net",
      true,
    );
  });

  it("records presence trace for fallback typing renewal", async () => {
    const { sessionKey, sessionName } = seedSession();
    const sendTyping = mock(async () => {});
    const gateway = makeGateway(
      mock(async () => ({ messageId: "outbound-1" })),
      {
        sendTyping,
        renewActiveTarget: mock(async () => false),
      },
    );

    await handleRuntimePresence(gateway, sessionName, { type: "stream.chunk", _source: makeResponse().target });

    const presenceEvents = listSessionEventsForTest(sessionKey).filter((event) => event.eventGroup === "presence");
    expect(presenceEvents).toHaveLength(1);
    expect(presenceEvents[0]).toMatchObject({
      eventType: "presence.typing",
      status: "active",
      preview: "runtime-stream.chunk active",
    });
    expect(emitted).toContainEqual([
      "ravi.presence.typing",
      expect.objectContaining({
        sessionName,
        active: true,
        status: "active",
        reason: "runtime-stream.chunk",
      }),
    ]);
  });

  it("throttles repeated runtime activity presence renewals", async () => {
    const { sessionName } = seedSession();
    const sendTyping = mock(async () => {});
    const renewActiveTarget = mock(async () => true);
    const target = makeResponse().target!;
    const gateway = makeGateway(
      mock(async () => ({ messageId: "outbound-1" })),
      {
        sendTyping,
        getActiveTarget: () => target,
        renewActiveTarget,
      },
    );

    await handleRuntimePresence(gateway, sessionName, { type: "stream.chunk", _source: target });
    await handleRuntimePresence(gateway, sessionName, { type: "assistant.message", _source: target });

    expect(renewActiveTarget).toHaveBeenCalledTimes(1);
  });

  it("stops presence on completed turns", async () => {
    const { sessionName } = seedSession();
    const clearActiveTarget = mock(() => {});
    const target = makeResponse().target!;
    const gateway = makeGateway(
      mock(async () => ({ messageId: "outbound-1" })),
      {
        getActiveTarget: () => target,
        clearActiveTarget,
      },
    );

    await handleRuntimePresence(gateway, sessionName, { type: "turn.complete", _source: target });

    expect(clearActiveTarget).toHaveBeenCalledTimes(1);
  });

  it("records presence trace when terminal events clear an active target", async () => {
    const { sessionKey, sessionName } = seedSession();
    const clearActiveTarget = mock(async () => {});
    const target = makeResponse().target!;
    const gateway = makeGateway(
      mock(async () => ({ messageId: "outbound-1" })),
      {
        getActiveTarget: () => target,
        clearActiveTarget,
      },
    );

    await handleRuntimePresence(gateway, sessionName, { type: "turn.complete", _source: target });

    const presenceEvents = listSessionEventsForTest(sessionKey).filter((event) => event.eventGroup === "presence");
    expect(clearActiveTarget).toHaveBeenCalledTimes(1);
    expect(presenceEvents).toHaveLength(1);
    expect(presenceEvents[0]).toMatchObject({
      eventType: "presence.typing",
      status: "inactive",
      preview: "terminal-clear-active-target inactive",
    });
  });

  it("clears equivalent account-name and instance-id targets without duplicate fallback pauses", async () => {
    const { sessionName } = seedSession();
    const sendTyping = mock(async () => {});
    const clearActiveTarget = mock(() => {});
    const gateway = makeGateway(
      mock(async () => ({ messageId: "outbound-1" })),
      {
        sendTyping,
        getActiveTarget: () => makeResponse().target,
        clearActiveTarget,
      },
    );

    await handleRuntimePresence(gateway, sessionName, {
      type: "turn.complete",
      _source: makeInstanceAliasTarget(),
    });

    expect(clearActiveTarget).toHaveBeenCalledTimes(1);
    expect(sendTyping).toHaveBeenCalledTimes(1);
    expect(sendTyping).toHaveBeenCalledWith(
      "11111111-1111-1111-1111-111111111111",
      "5511999999999@s.whatsapp.net",
      false,
    );
  });

  it("stops presence immediately when the response is silent", async () => {
    const { sessionName } = seedSession();
    const send = mock(async () => ({ messageId: "outbound-1" }));
    const sendTyping = mock(async () => {});
    const target = makeResponse().target!;
    const gateway = makeGateway(send, { sendTyping });

    await handleRuntimePresence(gateway, sessionName, { type: "assistant.message", _source: target });
    sendTyping.mockClear();
    await handleResponse(gateway, sessionName, makeResponse({ response: SILENT_TOKEN, target }));

    expect(send).not.toHaveBeenCalled();
    expect(sendTyping).toHaveBeenCalledWith(
      "11111111-1111-1111-1111-111111111111",
      "5511999999999@s.whatsapp.net",
      false,
    );
    expect(emitted).toContainEqual([
      `ravi.session.${sessionName}.delivery`,
      expect.objectContaining({ status: "dropped", reason: "silent" }),
    ]);
  });

  it("drops spaced and truncated silence markers at the delivery boundary", async () => {
    const { sessionName } = seedSession();
    for (const marker of ["@@ SILENT @@", "@@SILEN", " @@SILENT@@ "]) {
      const send = mock(async () => ({ messageId: "outbound-1" }));
      const gateway = makeGateway(send);
      await handleResponse(gateway, sessionName, makeResponse({ response: marker }));

      expect(send).not.toHaveBeenCalled();
    }
  });

  it("drops a silence marker split across content parts", async () => {
    const { sessionName } = seedSession();
    const send = mock(async () => ({ messageId: "outbound-1" }));
    const gateway = makeGateway(send);

    await handleResponse(
      gateway,
      sessionName,
      makeResponse({
        response: "",
        content: [
          { type: "text", text: "@@SIL" },
          { type: "text", text: "ENT@@" },
        ],
      }),
    );

    expect(send).not.toHaveBeenCalled();
    expect(emitted).toContainEqual([
      `ravi.session.${sessionName}.delivery`,
      expect.objectContaining({ status: "dropped", reason: "silent" }),
    ]);
  });

  it("delivers text that cites the silence marker instead of deleting it", async () => {
    const { sessionName } = seedSession();
    const send = mock(async () => ({ messageId: "outbound-1" }));
    const gateway = makeGateway(send);
    const cited = "Para silenciar, responda @@SILENT@@ no fim da mensagem.";

    await handleResponse(gateway, sessionName, makeResponse({ response: cited }));

    expect(send).toHaveBeenCalledTimes(1);
    const [, , text] = send.mock.calls[0] as unknown as Parameters<GatewaySend>;
    expect(text).toBe(cited);
  });

  it("does not reactivate presence from late activity after a terminal runtime event", async () => {
    const { sessionName } = seedSession();
    const sendTyping = mock(async () => {});
    const renewActiveTarget = mock(async () => true);
    const clearActiveTarget = mock(() => {});
    const target = makeResponse().target!;
    const gateway = makeGateway(
      mock(async () => ({ messageId: "outbound-1" })),
      {
        sendTyping,
        getActiveTarget: () => target,
        renewActiveTarget,
        clearActiveTarget,
      },
    );

    await handleRuntimePresence(gateway, sessionName, { type: "assistant.message", _source: target });
    await handleRuntimePresence(gateway, sessionName, { type: "turn.complete", _source: target });
    renewActiveTarget.mockClear();
    sendTyping.mockClear();

    await handleRuntimePresence(gateway, sessionName, { type: "stream.chunk", _source: target });

    expect(renewActiveTarget).not.toHaveBeenCalled();
    expect(sendTyping).not.toHaveBeenCalledWith(expect.any(String), expect.any(String), true);
  });

  it("treats turn.completed as terminal for presence lifecycle", async () => {
    const { sessionName } = seedSession();
    const sendTyping = mock(async () => {});
    const renewActiveTarget = mock(async () => true);
    const clearActiveTarget = mock(() => {});
    const target = makeResponse().target!;
    const gateway = makeGateway(
      mock(async () => ({ messageId: "outbound-1" })),
      {
        sendTyping,
        getActiveTarget: () => target,
        renewActiveTarget,
        clearActiveTarget,
      },
    );

    await handleRuntimePresence(gateway, sessionName, { type: "assistant.message", _source: target });
    await handleRuntimePresence(gateway, sessionName, { type: "turn.completed", _source: target });
    renewActiveTarget.mockClear();
    sendTyping.mockClear();

    await handleRuntimePresence(gateway, sessionName, { type: "stream.chunk", _source: target });

    expect(clearActiveTarget).toHaveBeenCalledTimes(1);
    expect(renewActiveTarget).not.toHaveBeenCalled();
    expect(sendTyping).not.toHaveBeenCalledWith(expect.any(String), expect.any(String), true);
  });

  it("allows a new turn to start presence after the previous turn reached terminal state", async () => {
    const { sessionName } = seedSession();
    const sendTyping = mock(async () => {});
    const renewActiveTarget = mock(async () => true);
    const clearActiveTarget = mock(() => {});
    const target = makeResponse().target!;
    const gateway = makeGateway(
      mock(async () => ({ messageId: "outbound-1" })),
      {
        sendTyping,
        getActiveTarget: () => target,
        renewActiveTarget,
        clearActiveTarget,
      },
    );

    await handleRuntimePresence(gateway, sessionName, { type: "turn.complete", _source: target });
    renewActiveTarget.mockClear();
    sendTyping.mockClear();

    await handleRuntimePresence(gateway, sessionName, { type: "turn.started", _source: target });

    expect(renewActiveTarget).toHaveBeenCalledTimes(1);
    expect(sendTyping).not.toHaveBeenCalledWith(expect.any(String), expect.any(String), true);
  });

  it.each(["turn-first", "delivery-first"])(
    "records missing_instance against the exact completed cron (%s)",
    async (order) => {
      const { dbCreateCronJob, dbGetCronJob, dbListCronJobs } = await import("./cron/cron-db.js");
      const { admitCronRun, expectCronDelivery, getCronRun } = await import("./cron/run-db.js");
      const { CronRunner } = await import("./cron/runner.js");
      const { buildCronShowOutput } = await import("./cli/cron-show-output.js");
      const { sessionKey, sessionName } = seedSession();
      const send = mock(async () => ({ messageId: "unused" }));
      const job = dbCreateCronJob({
        name: "fixture",
        message: "check",
        schedule: { type: "at", at: Date.now() + 60_000 },
        ownerPrincipal: "unknown",
      });
      const ref = { runId: "admission", jobId: job.id };
      admitCronRun(ref.runId, job, sessionName, Date.now());
      expect(expectCronDelivery(ref, sessionName, "reply")).toBe(true);
      const complete = () =>
        new CronRunner().handleRuntimeEvent({
          topic: `ravi.session.${sessionName}.runtime`,
          data: {
            type: "turn.complete",
            _turnProvenance: { origin: "cron", automationId: `cron:${job.id}`, cronRunId: ref.runId },
          },
        });
      if (order === "turn-first") {
        await complete();
        expect(dbGetCronJob(job.id)).toMatchObject({ lastTurnStatus: "ok", lastDeliveryStatus: "pending" });
        expect(dbGetCronJob(job.id)?.lastStatus).toBeUndefined();
      }
      await handleResponse(
        makeGateway(send),
        sessionName,
        makeResponse({
          _emitId: "reply",
          _cronDelivery: ref,
          target: { channel: "fixture", accountId: "", chatId: "destination" },
        }),
      );
      expect(listSessionEventsForTest(sessionKey).map((row) => row.eventType)).toContain("delivery.dropped");
      if (order === "delivery-first") {
        expect(getCronRun(ref.runId)?.status).toBe("pending");
        await complete();
      }
      await complete();
      expect(send).not.toHaveBeenCalled();
      expect(getCronRun(ref.runId)).toMatchObject({
        turn_status: "ok",
        delivery_status: "dropped",
        delivery_reason: "missing_instance",
        status: "error",
        reported: 1,
      });
      const snapshot = dbGetCronJob(job.id)!;
      expect(snapshot).toMatchObject({
        lastTurnStatus: "ok",
        lastStatus: "error",
        lastDeliveryStatus: "dropped",
        lastDeliveryReason: "missing_instance",
      });
      expect(dbListCronJobs()).toContainEqual(snapshot);
      const detail = buildCronShowOutput(snapshot, "once", "main", { kind: "none" }).join("\n");
      expect(detail).toMatch(/Last status:\s+error/);
      expect(detail).toMatch(/Turn:\s+ok/);
      expect(detail).toMatch(/Delivery:\s+dropped/);
      expect(detail).toContain("missing_instance");
    },
  );

  it("records delivery.dropped when a response has no target", async () => {
    const { sessionKey, sessionName } = seedSession();
    const send = mock(async () => ({ messageId: "outbound-1" }));
    const gateway = makeGateway(send);

    await handleResponse(gateway, sessionName, makeResponse({ target: undefined }));

    expect(send).not.toHaveBeenCalled();
    expect(emitted).toContainEqual([
      `ravi.session.${sessionName}.delivery`,
      expect.objectContaining({ status: "dropped", reason: "missing_target" }),
    ]);
    expect(listSessionEventsForTest(sessionKey).map((event) => event.eventType)).toEqual([
      "response.emitted",
      "delivery.dropped",
    ]);
  });

  it("records delivery.failed when omni send throws", async () => {
    const { sessionKey, sessionName } = seedSession();
    const send = mock(async () => {
      throw new Error("send exploded");
    });
    const gateway = makeGateway(send);

    await handleResponse(gateway, sessionName, makeResponse());

    expect(emitted).toContainEqual([
      `ravi.session.${sessionName}.delivery`,
      expect.objectContaining({ status: "failed", reason: "send_error", error: "send exploded" }),
    ]);

    const events = listSessionEventsForTest(sessionKey);
    expect(events.map((event) => event.eventType)).toEqual(["response.emitted", "delivery.failed"]);
    expect(events[1]?.messageId).toBe("inbound-1");
    expect(events[1]?.error).toBe("send exploded");
  });
});

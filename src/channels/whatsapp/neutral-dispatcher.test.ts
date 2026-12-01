import { describe, expect, it } from "bun:test";
import type { NativeChannelDriverRuntime } from "../native/driver.js";
import { createWhatsAppNativeChannelDriver } from "./driver.js";
import type { WhatsAppInboundDeps } from "./inbound.js";
import { FakeWhatsAppTransport } from "./transport/fake.js";
import { ResolvedChannelIngressRequestSchema, type ChannelIngressResult } from "../backend.js";
import type { WhatsAppInboundDispatchInput } from "./inbound.js";
import {
  buildNativeIngressRequest,
  directMessagePorts,
  isNeutralDispatchEnabled,
  NeutralInboundDispatcher,
  opaqueBackendId,
  type NeutralDispatcherDeps,
} from "./neutral-dispatcher.js";
import type { InboundDispatchInput, InboundDispatchResult } from "./semantics/inbound-dispatch.js";

const CHAT = "5511900000002@s.whatsapp.net";

function input(overrides: Partial<WhatsAppInboundDispatchInput> = {}): WhatsAppInboundDispatchInput {
  return {
    instance: "main",
    accountId: "main",
    chatJid: CHAT,
    canonicalChatId: "chat_1",
    externalId: "3EB0A1B2C3D4",
    dedupKey: `main:${CHAT}:3EB0A1B2C3D4`,
    from: CHAT,
    senderPhone: "5511900000002",
    resolvedSenderPhone: "5511900000002",
    routePhone: "5511900000002",
    pushName: "Contact Two",
    text: "oi",
    content: { type: "text", text: "oi" },
    replyToId: undefined,
    msgTs: 1_796_070_099_000,
    actor: {
      actorType: "contact",
      actorAgentId: undefined,
      contactId: "contact_1",
      platformIdentityId: undefined,
      rawSenderId: "5511900000002",
      normalizedSenderId: "5511900000002",
    },
    actorMetadata: { actorType: "contact", contactId: "contact_1" } as WhatsAppInboundDispatchInput["actorMetadata"],
    providerSelfEcho: false,
    rawPayload: { pushName: "Contact Two" },
    provenance: { source: "whatsapp.native.message.received", eventId: "evt-1" } as never,
    announcedQuoteReply: false,
    ...overrides,
  };
}

type PublishResult = Extract<InboundDispatchResult, { kind: "publish" }>;

function publishResult(overrides: Partial<PublishResult> = {}): PublishResult {
  return {
    kind: "publish",
    delivery: "active",
    session: { key: "agent:main:whatsapp:main:dm:5511900000002", name: "main-whatsapp-5511900000002" },
    canonical: { chatId: "chat_1", messageId: "msg_1" },
    payload: {
      prompt: "[WhatsApp] oi",
      _humanUrgent: false,
      context: { channelId: "whatsapp", channelName: "WhatsApp", accountId: "main", instanceId: "main" },
    } as never,
    source: { channel: "whatsapp", accountId: "main", chatId: CHAT },
    replyAnnouncement: null,
    ...overrides,
  };
}

const accepted: ChannelIngressResult = {
  protocol: "ravi.channel.backend",
  schemaVersion: 1,
  requestId: "r",
  disposition: "accepted",
  binding: { channelInstanceId: "main", agentId: "main", chatId: "c", messageId: "m", sessionId: "s", turnId: "t" },
  acceptedAt: "2026-12-01T00:00:00.000Z",
} as never;

interface Harness {
  readonly dispatcher: NeutralInboundDispatcher;
  readonly dispatched: InboundDispatchInput[];
  readonly accepts: unknown[];
  readonly sentinel: Array<{ name: string; payload: unknown }>;
  readonly announcements: unknown[];
}

function harness(result: InboundDispatchResult | (() => never), deps: Partial<NeutralDispatcherDeps> = {}): Harness {
  const dispatched: InboundDispatchInput[] = [];
  const accepts: unknown[] = [];
  const sentinel: Array<{ name: string; payload: unknown }> = [];
  const announcements: unknown[] = [];
  const dispatcher = new NeutralInboundDispatcher(
    directMessagePorts(async () => {}),
    {
      readConfig: () => ({ routes: [], agents: {} }) as never,
      dispatch: (async (dispatchInput: InboundDispatchInput) => {
        dispatched.push(dispatchInput);
        return typeof result === "function" ? result() : result;
      }) as never,
      accept: async (request) => {
        accepts.push(request);
        return accepted;
      },
      publishSentinel: async (name, payload) => {
        sentinel.push({ name, payload });
      },
      sessionAgentId: () => "main",
      emitQuoteReply: (announcement) => {
        announcements.push(announcement);
      },
      now: () => 1_796_070_100_000,
      ...deps,
    },
  );
  return { dispatcher, dispatched, accepts, sentinel, announcements };
}

describe("native dispatcher: what it hands the neutral dispatch", () => {
  it("builds the dispatch input of a direct text message from the driver's normalized one", async () => {
    const h = harness(publishResult());
    await h.dispatcher.dispatch(input({ routePhoneAliases: ["100000000000002@lid"], replyToId: "q1" }));

    expect(h.dispatched).toHaveLength(1);
    expect(h.dispatched[0]).toMatchObject({
      channelType: "whatsapp",
      sessionChannel: "whatsapp",
      instanceId: "main",
      effectiveAccountId: "main",
      chatJid: CHAT,
      canonicalChatId: "chat_1",
      isGroup: false,
      sessionGroupId: undefined,
      threadId: undefined,
      routePhone: "5511900000002",
      routePhoneAliases: ["100000000000002@lid"],
      externalId: "3EB0A1B2C3D4",
      providerSelfEcho: false,
      editedMessageId: null,
      editInfo: null,
      quoteReplyAnnounced: false,
      event: { id: "evt-1", type: "message.received", timestamp: 1_796_070_099_000 },
      actor: { type: "contact", contactId: "contact_1", metadata: { actorType: "contact", contactId: "contact_1" } },
      message: {
        externalId: "3EB0A1B2C3D4",
        chatId: CHAT,
        from: CHAT,
        replyToId: "q1",
        content: { type: "text", text: "oi" },
      },
    });
  });

  it("tells the dispatch when the message is the account's own echo or its quote reply was already announced", async () => {
    const h = harness(publishResult());
    await h.dispatcher.dispatch(input({ providerSelfEcho: true, announcedQuoteReply: true }));
    expect(h.dispatched[0]).toMatchObject({ providerSelfEcho: true, quoteReplyAnnounced: true });
  });
});

describe("native dispatcher: what it publishes", () => {
  it("publishes an active message through the channel backend as a request the backend schema accepts", async () => {
    const h = harness(publishResult());
    expect(await h.dispatcher.dispatch(input())).toEqual({ status: "accepted" });

    expect(h.accepts).toHaveLength(1);
    const resolved = ResolvedChannelIngressRequestSchema.parse(h.accepts[0]);
    expect(resolved.request).toMatchObject({
      channelInstanceId: "main",
      agentId: "main",
      external: {
        channelKind: "whatsapp",
        connectionId: "main",
        conversationId: "5511900000002~40s.whatsapp.net",
        senderId: "5511900000002~40s.whatsapp.net",
        messageId: "3EB0A1B2C3D4",
      },
      content: [{ type: "text", text: "oi" }],
    });
    expect(resolved.session).toEqual({
      key: "agent:main:whatsapp:main:dm:5511900000002",
      name: "main-whatsapp-5511900000002",
    });
    expect(resolved.canonical).toEqual({ chatId: "chat_1", messageId: "msg_1" });
    expect(h.sentinel).toHaveLength(0);
  });

  it("uses the dedup key as the idempotency key: the same message gives the same request, another gives another", async () => {
    const one = buildNativeIngressRequest({ message: input(), agentId: "main", receivedAtMs: 1 });
    const again = buildNativeIngressRequest({ message: input(), agentId: "main", receivedAtMs: 99 });
    const other = buildNativeIngressRequest({
      message: input({ externalId: "B2", dedupKey: `main:${CHAT}:B2` }),
      agentId: "main",
      receivedAtMs: 1,
    });
    expect(again.idempotencyKey).toBe(one.idempotencyKey);
    expect(again.requestId).toBe(one.requestId);
    expect(other.idempotencyKey).not.toBe(one.idempotencyKey);
    // The same provider message id in another chat is another message.
    const otherChat = buildNativeIngressRequest({
      message: input({
        chatJid: "5511900000099@s.whatsapp.net",
        dedupKey: "main:5511900000099@s.whatsapp.net:3EB0A1B2C3D4",
      }),
      agentId: "main",
      receivedAtMs: 1,
    });
    expect(otherChat.idempotencyKey).not.toBe(one.idempotencyKey);
  });

  it("takes a duplicate receipt of the backend as done", async () => {
    const h = harness(publishResult(), {
      accept: async () => ({ ...accepted, disposition: "duplicate" }) as never,
    });
    expect(await h.dispatcher.dispatch(input())).toEqual({ status: "accepted" });
  });

  it("publishes a sentinel delivery silently and opens no turn through the backend", async () => {
    const h = harness(publishResult({ delivery: "sentinel", source: null }));
    expect(await h.dispatcher.dispatch(input())).toEqual({ status: "accepted" });
    expect(h.sentinel).toEqual([
      { name: "main-whatsapp-5511900000002", payload: expect.objectContaining({ prompt: "[WhatsApp] oi" }) },
    ]);
    expect(h.accepts).toHaveLength(0);
  });

  it("announces a quote reply to the approval flow, and a failing announcement never holds the message", async () => {
    const announcement = {
      targetMessageId: "q1",
      text: "aprovo",
      senderId: "5511900000002",
      senderJid: CHAT,
      instanceId: "main",
      accountId: "main",
    };
    const ok = harness(publishResult({ replyAnnouncement: announcement }));
    expect(await ok.dispatcher.dispatch(input())).toEqual({ status: "accepted" });
    expect(ok.announcements).toEqual([announcement]);

    const throwing = harness(publishResult({ replyAnnouncement: announcement }), {
      emitQuoteReply: () => {
        throw new Error("emitter down");
      },
    });
    expect(await throwing.dispatcher.dispatch(input())).toEqual({ status: "accepted" });
  });
});

describe("native dispatcher: the ack answers what really happened", () => {
  it("accepts a message held for review or stopped by a gate: both are terminal", async () => {
    expect(await harness({ kind: "pending", isNew: true }).dispatcher.dispatch(input())).toEqual({
      status: "accepted",
    });
    expect(await harness({ kind: "ignored", reason: "blocked" }).dispatcher.dispatch(input())).toEqual({
      status: "accepted",
    });
  });

  it("holds a failed dispatch with its stable reason, and never refuses it", async () => {
    expect(await harness({ kind: "failed", reason: "command_failed" }).dispatcher.dispatch(input())).toEqual({
      status: "retry",
      reason: "command_failed",
    });
    expect(
      await harness({ kind: "failed", reason: "message_meta_save_failed", error: new Error("db") }).dispatcher.dispatch(
        input(),
      ),
    ).toEqual({ status: "retry", reason: "message_meta_save_failed" });
  });

  it("holds the message when the dispatch throws", async () => {
    const h = harness(() => {
      throw new Error("route lookup failed");
    });
    expect(await h.dispatcher.dispatch(input())).toEqual({ status: "retry", reason: "dispatch_failed" });
  });

  it("holds the message when the backend throws or refuses it, and never answers rejected", async () => {
    const throwing = harness(publishResult(), {
      accept: async () => {
        throw new Error("db busy");
      },
    });
    expect(await throwing.dispatcher.dispatch(input())).toEqual({ status: "retry", reason: "ingress_failed" });

    const refusing = harness(publishResult(), {
      accept: async () =>
        ({
          ...accepted,
          disposition: "rejected",
          binding: undefined,
          error: { code: "NOT_FOUND", category: "validation", retryable: false },
        }) as never,
    });
    expect(await refusing.dispatcher.dispatch(input())).toEqual({ status: "retry", reason: "ingress_not_found" });
  });

  it("never hands the backend an empty source: an active delivery without one is held, a sentinel never reaches it", async () => {
    const noSource = harness(publishResult({ source: null }));
    expect(await noSource.dispatcher.dispatch(input())).toEqual({ status: "retry", reason: "source_unavailable" });
    expect(noSource.accepts).toHaveLength(0);

    const sentinel = harness(publishResult({ delivery: "sentinel", source: null }));
    expect(await sentinel.dispatcher.dispatch(input())).toEqual({ status: "accepted" });
    expect(sentinel.accepts).toHaveLength(0);
    expect(sentinel.sentinel).toHaveLength(1);
  });

  it("hands the backend the target the turn opens on, copied as is", async () => {
    const h = harness(publishResult());
    await h.dispatcher.dispatch(input());
    const resolved = ResolvedChannelIngressRequestSchema.parse(h.accepts[0]);
    expect(resolved.prompt.source).toEqual({ channel: "whatsapp", accountId: "main", chatId: CHAT });
  });

  it("logs a refusal of the backend with its code and request id, and never the text or the sender", async () => {
    const warnings: Array<{ message: string; fields: Record<string, unknown> }> = [];
    const h = harness(publishResult(), {
      accept: async () =>
        ({
          ...accepted,
          requestId: "whatsapp_request_abc",
          disposition: "rejected",
          binding: undefined,
          error: { code: "INVALID_REQUEST", category: "validation", retryable: false },
        }) as never,
      warn: (message, fields) => warnings.push({ message, fields }),
    });
    const secret = input({
      text: "segredo do cliente 4242",
      content: { type: "text", text: "segredo do cliente 4242" },
    });
    expect(await h.dispatcher.dispatch(secret)).toEqual({ status: "retry", reason: "ingress_invalid_request" });

    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.fields).toMatchObject({
      instance: "main",
      code: "INVALID_REQUEST",
      channelInstanceId: "main",
      requestId: "whatsapp_request_abc",
    });
    const logged = JSON.stringify(warnings);
    expect(logged).not.toContain("segredo");
    expect(logged).not.toContain("5511900000002");
    expect(logged).not.toContain("Contact Two");
  });

  it("holds the message when the session of the route cannot be found", async () => {
    const h = harness(publishResult(), { sessionAgentId: () => undefined });
    expect(await h.dispatcher.dispatch(input())).toEqual({ status: "retry", reason: "session_unavailable" });
    expect(h.accepts).toHaveLength(0);
  });

  it("holds a sentinel prompt that could not be published", async () => {
    const h = harness(publishResult({ delivery: "sentinel" }), {
      publishSentinel: async () => {
        throw new Error("nats down");
      },
    });
    expect(await h.dispatcher.dispatch(input())).toEqual({ status: "retry", reason: "publish_failed" });
  });

  it("holds a media message before it dispatches anything: media has its own slice", async () => {
    const h = harness(publishResult());
    const media = input({ content: { type: "image", text: "foto" } as never, mediaRef: "ref-1" });
    expect(await h.dispatcher.dispatch(media)).toEqual({ status: "retry", reason: "native_media_unsupported" });
    expect(h.dispatched).toHaveLength(0);
  });
});

describe("native dispatcher: opaque backend ids and the row flag", () => {
  it("turns provider ids into opaque URL-safe ids: no @, no colon, bounded, stable", () => {
    expect(opaqueBackendId(CHAT)).toBe("5511900000002~40s.whatsapp.net");
    expect(opaqueBackendId("5511900000002:12@s.whatsapp.net")).toBe("5511900000002~3a12~40s.whatsapp.net");
    expect(opaqueBackendId("@lid")).toBe("x~40lid");
    const long = opaqueBackendId(`${"a".repeat(200)}@x`);
    expect(long.length).toBeLessThanOrEqual(128);
    expect(long).toMatch(/^[A-Za-z0-9][A-Za-z0-9._~-]*$/);
    expect(opaqueBackendId(`${"a".repeat(200)}@x`)).toBe(long);
    expect(opaqueBackendId(`${"a".repeat(200)}@y`)).not.toBe(long);
  });

  it("is on only for a literal true in channels.defaults", () => {
    expect(isNeutralDispatchEnabled({})).toBe(false);
    expect(isNeutralDispatchEnabled({ defaults: { neutralDispatch: "true" } })).toBe(false);
    expect(isNeutralDispatchEnabled({ defaults: { neutralDispatch: 1 } })).toBe(false);
    expect(isNeutralDispatchEnabled({ defaults: { neutralDispatch: true } })).toBe(true);
  });
});

describe("native dispatcher: picked by the channel row, through the driver", () => {
  const hostLease = {
    ingress: async () => {
      throw new Error("the driver publishes through the channel backend, not host.ingress()");
    },
    interrupt: async () => {
      throw new Error("unused");
    },
    readback: async () => {
      throw new Error("unused");
    },
    registerOutputSink: () => () => {},
    registerRuntimeEventSink: () => () => {},
  };

  let ledgerWrites = 0;
  const stubDeps: Partial<WhatsAppInboundDeps> = {
    resolveInboundChat: (() => ({
      canonicalChat: { id: "chat_1" },
      senderPlatformIdentity: null,
      senderContact: { id: "contact_1" },
    })) as never,
    recordInboundLedger: (() => {
      ledgerWrites += 1;
    }) as never,
    grantQuoteReplyAnnouncement: () => null,
  };

  function wire(message: Record<string, unknown> = {}) {
    return {
      chat: CHAT,
      messageId: "3EB0A1B2C3D4",
      timestamp: 1_796_070_099_000,
      sender: { jid: CHAT },
      isGroup: false,
      isFromMe: false,
      addressingMode: "pn",
      pushName: "Contact Two",
      ingestMode: "realtime",
      body: { type: "text", text: "oi" },
      ...message,
    };
  }

  async function runtimeFor(defaults: Record<string, unknown> | undefined) {
    const fake = new FakeWhatsAppTransport({ now: () => 5_000 });
    const accepts: unknown[] = [];
    const bridged: unknown[] = [];
    const driver = createWhatsAppNativeChannelDriver({
      createTransport: () => fake,
      inbound: {
        deps: stubDeps,
        guardEffects: { answerLinkingDm: async () => false, interceptCloudChat: async () => false },
        neutralDispatch: {
          readConfig: () => ({ routes: [], agents: {} }) as never,
          dispatch: (async () => publishResult()) as never,
          accept: async (request) => {
            accepts.push(request);
            return accepted;
          },
          sessionAgentId: () => "main",
          emitQuoteReply: () => {},
        },
        legacyBridge: {
          readConfig: () => ({ instanceToAccount: { "11111111-2222-4333-8444-555555555555": "main" }, instances: {} }),
          publishDurable: async (event) => {
            bridged.push(event);
          },
        },
      },
    });
    const channel = { name: "main", provider: "whatsapp", ...(defaults ? { defaults } : {}) };
    const runtime = (await driver.createRuntime({ channel, host: hostLease } as never)) as NativeChannelDriverRuntime;
    await runtime.start();
    return { fake, runtime, accepts, bridged };
  }

  it("publishes through the channel backend when the row sets neutralDispatch, and marks the message read", async () => {
    const { fake, runtime, accepts, bridged } = await runtimeFor({ neutralDispatch: true });
    expect(await fake.emit("message", wire())).toEqual({ status: "accepted" });
    expect(accepts).toHaveLength(1);
    expect(bridged).toHaveLength(0);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(fake.calls.filter((call) => call.op === "markRead")).toHaveLength(1);
    await runtime.stop();
  });

  it("prefers the native dispatcher over the legacy bridge when the row sets both", async () => {
    const { fake, runtime, accepts, bridged } = await runtimeFor({ neutralDispatch: true, legacyOmniBridge: true });
    expect(await fake.emit("message", wire())).toEqual({ status: "accepted" });
    expect(accepts).toHaveLength(1);
    expect(bridged).toHaveLength(0);
    await runtime.stop();
  });

  it("still uses the legacy bridge when only that flag is set", async () => {
    const { fake, runtime, accepts, bridged } = await runtimeFor({ legacyOmniBridge: true });
    expect(await fake.emit("message", wire())).toEqual({ status: "accepted" });
    expect(accepts).toHaveLength(0);
    expect(bridged).toHaveLength(1);
    await runtime.stop();
  });

  it("stays inert without either flag: held before any write, nothing published", async () => {
    ledgerWrites = 0;
    const { fake, runtime, accepts, bridged } = await runtimeFor(undefined);
    expect(await fake.emit("message", wire())).toEqual({ status: "retry", reason: "dispatch_unavailable" });
    expect(ledgerWrites).toBe(0);
    expect(accepts).toHaveLength(0);
    expect(bridged).toHaveLength(0);
    await runtime.stop();
  });

  it("holds a media message in the native path, so the driver accepts nothing it cannot deliver yet", async () => {
    const { fake, runtime, accepts } = await runtimeFor({ neutralDispatch: true });
    const outcome = await fake.emit(
      "message",
      wire({ body: { type: "media", kind: "image", mimeType: "image/jpeg", mediaRef: "ref-1" } }),
    );
    expect(outcome).toEqual({ status: "retry", reason: "native_media_unsupported" });
    expect(accepts).toHaveLength(0);
    await runtime.stop();
  });
});

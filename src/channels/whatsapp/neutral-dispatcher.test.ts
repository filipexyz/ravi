import { describe, expect, it, spyOn } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { NativeChannelDriverRuntime } from "../native/driver.js";
import { createWhatsAppNativeChannelDriver, sidecarArgsFor } from "./driver.js";
import type { WhatsAppInboundDeps } from "./inbound.js";
import { FakeWhatsAppTransport } from "./transport/fake.js";
import { InboundMediaLoadError } from "./inbound-media-loader.js";
import { WhatsAppTransportError, type DownloadMediaArgs, type DownloadMediaResult } from "./transport/port.js";
import {
  ChannelIngressRequestSchema,
  ResolvedChannelIngressRequestSchema,
  type ChannelIngressResult,
} from "../backend.js";
import type { WhatsAppInboundDispatchInput } from "./inbound.js";
import {
  buildNativeIngressRequest,
  decodeOpaqueBackendId,
  directMessagePorts,
  dispatchFailureCause,
  isNeutralDispatchEnabled,
  nativeIngressText,
  NeutralInboundDispatcher,
  opaqueBackendId,
  type NeutralDispatcherDeps,
} from "./neutral-dispatcher.js";
import type { InboundDispatchInput, InboundDispatchResult } from "./semantics/inbound-dispatch.js";
import { logger } from "../../utils/logger.js";

const CHAT = "5511900000002@s.whatsapp.net";

function input(overrides: Partial<WhatsAppInboundDispatchInput> = {}): WhatsAppInboundDispatchInput {
  return {
    instance: "main",
    accountId: "main",
    chatJid: CHAT,
    canonicalChatId: "chat_1",
    canonicalMessageId: "cm_row_1",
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
    // The backend looks the message up by the canonical row the ledger wrote, never by the provider id.
    expect(resolved.canonical).toEqual({ chatId: "chat_1", messageId: "cm_row_1" });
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
    const errors: Array<{ message: string; fields: Record<string, unknown> }> = [];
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
      error: (message, fields) => errors.push({ message, fields }),
    });
    const secret = input({
      text: "segredo do cliente 4242",
      content: { type: "text", text: "segredo do cliente 4242" },
    });
    expect(await h.dispatcher.dispatch(secret)).toEqual({ status: "retry", reason: "ingress_invalid_request" });

    // A refusal a retry cannot fix is an error line: the operator has to act.
    expect(warnings).toHaveLength(0);
    expect(errors).toHaveLength(1);
    expect(errors[0]?.fields).toMatchObject({
      instance: "main",
      code: "INVALID_REQUEST",
      retryable: false,
      channelInstanceId: "main",
      requestId: "whatsapp_request_abc",
    });
    const logged = JSON.stringify([...warnings, ...errors]);
    expect(logged).not.toContain("segredo");
    expect(logged).not.toContain("5511900000002");
    expect(logged).not.toContain("Contact Two");
  });

  it("prints the request id of a refusal in the real log line, not [redacted:encoded-credential] (WA-9)", async () => {
    // The id the real builder makes for this message: `whatsapp_request_` and 32 hex characters, 49 characters of high
    // entropy that the redactor used to take for a credential, so the operator could not match this line to the backend's.
    const requestId = buildNativeIngressRequest({ message: input(), agentId: "main", receivedAtMs: 1 }).requestId;
    expect(requestId).toMatch(/^whatsapp_request_[0-9a-f]{32}$/);
    // The dispatcher's own logger (no `warn`/`error` injected), read on stderr as the operator reads it.
    logger.setLevel("info");
    logger.setTerminalStream("stderr");
    const spy = spyOn(process.stderr, "write").mockImplementation((() => true) as never);
    let lines = "";
    try {
      const h = harness(publishResult(), {
        accept: async () =>
          ({
            ...accepted,
            requestId,
            disposition: "rejected",
            binding: undefined,
            error: { code: "INVALID_REQUEST", category: "validation", retryable: false },
          }) as never,
      });
      await h.dispatcher.dispatch(input());
    } finally {
      lines = spy.mock.calls.map((call) => String(call[0] ?? "")).join("");
      spy.mockRestore();
    }
    expect(lines).toContain("The channel backend refused the message and a retry cannot fix it");
    expect(lines).toContain(`requestId=${requestId}`);
    expect(lines).not.toContain("[redacted:encoded-credential]");
  });

  it("warns about a retryable refusal and does not mark the line, then marks it on a final one until a message goes through", async () => {
    const warnings: string[] = [];
    const errors: string[] = [];
    let refusal: { code: string; retryable: boolean } | undefined = { code: "UNAVAILABLE", retryable: true };
    const h = harness(publishResult(), {
      accept: async () =>
        refusal === undefined
          ? accepted
          : ({
              ...accepted,
              disposition: "rejected",
              binding: undefined,
              error: {
                code: refusal.code,
                category: refusal.retryable ? "availability" : "internal",
                retryable: refusal.retryable,
              },
            } as never),
      warn: (message) => warnings.push(message),
      error: (message) => errors.push(message),
    });

    expect(await h.dispatcher.dispatch(input())).toEqual({ status: "retry", reason: "ingress_unavailable" });
    expect(warnings).toHaveLength(1);
    expect(errors).toHaveLength(0);
    expect(h.dispatcher.heldIngressRefusal()).toBeUndefined();

    refusal = { code: "INTERNAL", retryable: false };
    expect(await h.dispatcher.dispatch(input())).toEqual({ status: "retry", reason: "ingress_internal" });
    expect(errors).toHaveLength(1);
    expect(h.dispatcher.heldIngressRefusal()).toEqual({ code: "INTERNAL", at: 1_796_070_100_000 });

    refusal = undefined;
    expect(await h.dispatcher.dispatch(input())).toEqual({ status: "accepted" });
    expect(h.dispatcher.heldIngressRefusal()).toBeUndefined();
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

  it("serves the media kinds of the neutral block: the dispatch reads the sidecar reference as the media URL", async () => {
    for (const type of ["image", "video", "audio", "document", "sticker"]) {
      const h = harness(publishResult());
      const media = input({ content: { type, text: "legenda", mimeType: "x/y" } as never, mediaRef: "ref-1" });
      expect(await h.dispatcher.dispatch(media)).toEqual({ status: "accepted" });
      expect(h.dispatched).toHaveLength(1);
      expect(h.dispatched[0]?.message.content).toEqual({ type, text: "legenda", mimeType: "x/y", mediaUrl: "ref-1" });
    }
  });

  it("does not invent a media URL for text, and keeps a media message without a reference as it is", async () => {
    const text = harness(publishResult());
    await text.dispatcher.dispatch(input({ mediaRef: "stray" }));
    expect(text.dispatched[0]?.message.content).toEqual({ type: "text", text: "oi" });

    const bare = harness(publishResult());
    await bare.dispatcher.dispatch(input({ content: { type: "image" } as never }));
    expect(bare.dispatched[0]?.message.content).toEqual({ type: "image" });
  });

  it("holds what is not text or a served media kind (a reaction, a poll): not lost, not dispatched", async () => {
    for (const type of ["reaction", "poll", "edit", "location"]) {
      const h = harness(publishResult());
      const other = input({ content: { type } as never });
      expect(await h.dispatcher.dispatch(other)).toEqual({ status: "retry", reason: "native_media_unsupported" });
      expect(h.dispatched).toHaveLength(0);
    }
  });

  it("holds a message whose media could not be loaded, with the loader's stable reason", async () => {
    for (const reason of ["media_download_failed", "media_read_failed"] as const) {
      const h = harness(() => {
        throw new InboundMediaLoadError(reason);
      });
      const media = input({ content: { type: "image", mimeType: "image/jpeg" } as never, mediaRef: "ref-1" });
      expect(await h.dispatcher.dispatch(media)).toEqual({ status: "retry", reason });
      expect(h.accepts).toHaveLength(0);
    }
  });

  it("gives the dispatch the media loader it was built with, and no bytes without one", async () => {
    const request = { maxBytes: undefined, mimeType: "image/jpeg", externalId: "x", mediaUrl: "ref-1" };
    expect(
      await directMessagePorts(async () => {}).loadMedia({ ...request, instanceId: "main", chatId: CHAT }),
    ).toBeNull();
    const bytes = Buffer.from("b");
    const ports = directMessagePorts(
      async () => {},
      async () => bytes,
    );
    expect(await ports.loadMedia({ ...request, instanceId: "main", chatId: CHAT })).toBe(bytes);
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

  it("decodes an opaque id back to the provider id it came from, and nothing else", () => {
    for (const id of [CHAT, "100000000000004@lid", "5511900000002:12@s.whatsapp.net", "xavier@lid", "main"]) {
      expect(decodeOpaqueBackendId(opaqueBackendId(id))).toBe(id);
    }
    // A string the encoder never produces is not a chat.
    expect(decodeOpaqueBackendId("5511900000002@s.whatsapp.net")).toBeUndefined();
    expect(decodeOpaqueBackendId("5511900000002~41s.whatsapp.net")).toBeUndefined();
    expect(decodeOpaqueBackendId("~40lid")).toBeUndefined();
    // Two provider ids share this one: the chat is not guessed.
    expect(opaqueBackendId("x@lid")).toBe(opaqueBackendId("@lid"));
    expect(decodeOpaqueBackendId("x~40lid")).toBeUndefined();
    // Only printable ASCII comes back: an escape that decodes to a control character is refused.
    expect(decodeOpaqueBackendId("a~0a1")).toBeUndefined();
  });

  it("is on by default and off only for a literal false in channels.defaults", () => {
    expect(isNeutralDispatchEnabled({})).toBe(true);
    expect(isNeutralDispatchEnabled({ defaults: {} })).toBe(true);
    expect(isNeutralDispatchEnabled({ defaults: { account: { agent: "main" } } })).toBe(true);
    expect(isNeutralDispatchEnabled({ defaults: { neutralDispatch: true } })).toBe(true);
    expect(isNeutralDispatchEnabled({ defaults: { neutralDispatch: "false" } })).toBe(true);
    expect(isNeutralDispatchEnabled({ defaults: { neutralDispatch: 0 } })).toBe(true);
    expect(isNeutralDispatchEnabled({ defaults: { neutralDispatch: false } })).toBe(false);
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
      return { canonicalMessageId: "cm_test" };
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

  it("dispatches natively with no flag at all, and with only the account config in the defaults", async () => {
    for (const defaults of [undefined, { account: { agent: "main", dmPolicy: "closed" } }]) {
      const { fake, runtime, accepts, bridged } = await runtimeFor(defaults);
      expect(await fake.emit("message", wire())).toEqual({ status: "accepted" });
      expect(accepts).toHaveLength(1);
      expect(bridged).toHaveLength(0);
      await runtime.stop();
    }
  });

  it("keeps the legacy bridge out of a line that only sets legacyOmniBridge: the native dispatcher wins by default", async () => {
    const { fake, runtime, accepts, bridged } = await runtimeFor({ legacyOmniBridge: true });
    expect(await fake.emit("message", wire())).toEqual({ status: "accepted" });
    expect(accepts).toHaveLength(1);
    expect(bridged).toHaveLength(0);
    await runtime.stop();
  });

  it("prefers the native dispatcher over the legacy bridge when the row sets both", async () => {
    const { fake, runtime, accepts, bridged } = await runtimeFor({ neutralDispatch: true, legacyOmniBridge: true });
    expect(await fake.emit("message", wire())).toEqual({ status: "accepted" });
    expect(accepts).toHaveLength(1);
    expect(bridged).toHaveLength(0);
    await runtime.stop();
  });

  it("uses the legacy bridge only when the row switches the native dispatcher off and the bridge on", async () => {
    const { fake, runtime, accepts, bridged } = await runtimeFor({ neutralDispatch: false, legacyOmniBridge: true });
    expect(await fake.emit("message", wire())).toEqual({ status: "accepted" });
    expect(accepts).toHaveLength(0);
    expect(bridged).toHaveLength(1);
    await runtime.stop();
  });

  it("stays inert when the row switches the native dispatcher off and the bridge is not on: held before any write", async () => {
    ledgerWrites = 0;
    const { fake, runtime, accepts, bridged } = await runtimeFor({ neutralDispatch: false });
    expect(await fake.emit("message", wire())).toEqual({ status: "retry", reason: "dispatch_unavailable" });
    expect(ledgerWrites).toBe(0);
    expect(accepts).toHaveLength(0);
    expect(bridged).toHaveLength(0);
    await runtime.stop();
  });

  it("holds a message kind the native path does not serve yet, so the driver accepts nothing it cannot deliver", async () => {
    const { fake, runtime, accepts } = await runtimeFor({ neutralDispatch: true });
    const outcome = await fake.emit("message", wire({ body: { type: "other", kind: "poll" } }));
    expect(outcome).toEqual({ status: "retry", reason: "native_media_unsupported" });
    expect(accepts).toHaveLength(0);
    await runtime.stop();
  });

  describe("media, through the driver's own loader and the transport", () => {
    class DownloadingFake extends FakeWhatsAppTransport {
      readonly downloads: DownloadMediaArgs[] = [];
      behavior: (args: DownloadMediaArgs) => Promise<DownloadMediaResult> = async (args) => {
        await writeFile(args.destPath, "image bytes");
        return { path: args.destPath, bytes: 11, mimeType: "image/jpeg" };
      };
      override downloadMedia(args: DownloadMediaArgs): Promise<DownloadMediaResult> {
        this.downloads.push(args);
        return this.behavior(args);
      }
    }

    async function mediaRuntime(defaults: Record<string, unknown> = { neutralDispatch: true }): Promise<{
      fake: DownloadingFake;
      runtime: NativeChannelDriverRuntime;
      accepts: unknown[];
      loaded: Array<Buffer | null>;
      stateDir: string;
    }> {
      const stateDir = mkdtempSync(join(tmpdir(), "ravi-native-media-"));
      const fake = new DownloadingFake({ now: () => 5_000 });
      const accepts: unknown[] = [];
      const loaded: Array<Buffer | null> = [];
      const driver = createWhatsAppNativeChannelDriver({
        createTransport: () => fake,
        stateDir,
        inbound: {
          deps: stubDeps,
          guardEffects: { answerLinkingDm: async () => false, interceptCloudChat: async () => false },
          neutralDispatch: {
            readConfig: () => ({ routes: [], agents: {} }) as never,
            // The neutral dispatch asks the port for the bytes exactly like `processInboundMedia` does.
            dispatch: (async (
              dispatchInput: InboundDispatchInput,
              ports: { loadMedia: (r: never) => Promise<Buffer | null> },
            ) => {
              const content = dispatchInput.message.content;
              loaded.push(
                await ports.loadMedia({
                  maxBytes: undefined,
                  mimeType: content.mimeType ?? "application/octet-stream",
                  instanceId: dispatchInput.instanceId,
                  chatId: dispatchInput.chatJid,
                  externalId: dispatchInput.externalId,
                  mediaUrl: content.mediaUrl,
                } as never),
              );
              return publishResult();
            }) as never,
            accept: async (request) => {
              accepts.push(request);
              return accepted;
            },
            sessionAgentId: () => "main",
            emitQuoteReply: () => {},
          },
        },
      });
      const runtime = (await driver.createRuntime({
        channel: { name: "main", provider: "whatsapp", defaults },
        host: hostLease,
      } as never)) as NativeChannelDriverRuntime;
      await runtime.start();
      return { fake, runtime, accepts, loaded, stateDir };
    }

    const mediaMessage = wire({
      body: { type: "media", kind: "image", mimeType: "image/jpeg", caption: "foto", mediaRef: "ref-1" },
    });

    it("downloads the media the message carries into the instance's media directory and accepts the message", async () => {
      const { fake, runtime, accepts, loaded, stateDir } = await mediaRuntime();
      try {
        expect(await fake.emit("message", mediaMessage)).toEqual({ status: "accepted" });
        expect(loaded).toHaveLength(1);
        expect(loaded[0]?.toString()).toBe("image bytes");
        expect(fake.downloads).toHaveLength(1);
        expect(fake.downloads[0]?.mediaRef).toBe("ref-1");
        expect(
          fake.downloads[0]?.destPath.startsWith(join(stateDir, "channels", "whatsapp", "main", "media") + "/"),
        ).toBe(true);
        expect(accepts).toHaveLength(1);
      } finally {
        await runtime.stop();
        rmSync(stateDir, { recursive: true, force: true });
      }
    });

    it("serves the same media message on a line with no dispatcher flag at all", async () => {
      const { fake, runtime, accepts, loaded, stateDir } = await mediaRuntime({ account: { agent: "main" } });
      try {
        expect(await fake.emit("message", mediaMessage)).toEqual({ status: "accepted" });
        expect(loaded).toHaveLength(1);
        expect(accepts).toHaveLength(1);
      } finally {
        await runtime.stop();
        rmSync(stateDir, { recursive: true, force: true });
      }
    });

    it("holds the message, loses nothing, when the download fails in a way a retry can fix", async () => {
      const { fake, runtime, accepts, stateDir } = await mediaRuntime();
      try {
        fake.behavior = async () => {
          throw new WhatsAppTransportError("transport_unavailable", "the sidecar is restarting", true);
        };
        expect(await fake.emit("message", mediaMessage)).toEqual({ status: "retry", reason: "media_download_failed" });
        expect(accepts).toHaveLength(0);
        // The sidecar redelivers it and this time the download works.
        fake.behavior = async (args) => {
          await writeFile(args.destPath, "image bytes");
          return { path: args.destPath, bytes: 11, mimeType: "image/jpeg" };
        };
        expect(await fake.emit("message", mediaMessage)).toEqual({ status: "accepted" });
        expect(accepts).toHaveLength(1);
      } finally {
        await runtime.stop();
        rmSync(stateDir, { recursive: true, force: true });
      }
    });

    it("accepts a voice note with no caption: the backend gets a request its schema takes, named as the prompt names it", async () => {
      const { fake, runtime, accepts, loaded, stateDir } = await mediaRuntime();
      try {
        fake.behavior = async (args) => {
          await writeFile(args.destPath, "ogg bytes");
          return { path: args.destPath, bytes: 9, mimeType: "audio/ogg" };
        };
        const voiceNote = wire({
          messageId: "3EB0VOICE01",
          body: { type: "media", kind: "voice", mimeType: "audio/ogg; codecs=opus", durationSec: 4, mediaRef: "ref-9" },
        });
        expect(await fake.emit("message", voiceNote)).toEqual({ status: "accepted" });
        expect(loaded).toHaveLength(1);
        expect(accepts).toHaveLength(1);
        // Before the fix the text block was empty and this parse threw: the message was held for good.
        const resolved = ResolvedChannelIngressRequestSchema.parse(accepts[0]);
        expect(resolved.request.content).toEqual([{ type: "text", text: "[Audio]" }]);
      } finally {
        await runtime.stop();
        rmSync(stateDir, { recursive: true, force: true });
      }
    });

    it("starts the sidecar with the media directory it may read from and write to", () => {
      expect(sidecarArgsFor("/state", "main")).toEqual([
        "--device-db",
        "/state/channels/whatsapp/main/device.db",
        "--media-dir",
        "/state/channels/whatsapp/main/media",
      ]);
    });
  });
});

describe("native dispatcher: a media message with no caption is never an empty request", () => {
  const SERVED = [
    { kind: "image", content: { type: "image", mimeType: "image/jpeg" }, named: "[Image]" },
    { kind: "video", content: { type: "video", mimeType: "video/mp4" }, named: "[Video]" },
    { kind: "audio", content: { type: "audio", mimeType: "audio/mpeg" }, named: "[Audio]" },
    {
      kind: "voice note",
      content: { type: "audio", mimeType: "audio/ogg", isVoiceNote: true },
      named: "[Audio]",
    },
    { kind: "document", content: { type: "document", mimeType: "application/pdf" }, named: "[Document]" },
    { kind: "sticker", content: { type: "sticker", mimeType: "image/webp" }, named: "[Sticker]" },
  ] as const;

  for (const { kind, content, named } of SERVED) {
    for (const caption of [undefined, "olha isso"]) {
      for (const downloaded of [true, false]) {
        it(`${kind}, ${caption ? "with" : "without"} a caption, ${downloaded ? "downloaded" : "not downloaded"}: a request the schema takes`, () => {
          const message = input({
            text: caption,
            content: { ...content, ...(caption ? { text: caption } : {}) },
            ...(downloaded ? { mediaRef: "ref-1" } : {}),
          });
          const request = buildNativeIngressRequest({ message, agentId: "main", receivedAtMs: 1 });
          expect(() => ChannelIngressRequestSchema.parse(request)).not.toThrow();
          // A caption is kept as it is; without one, the media is named with the prompt's own words.
          expect(request.content).toEqual([{ type: "text", text: caption ?? named }]);
        });
      }
    }
  }

  it("names it from the message alone: a redelivery gives the same request, whatever the download did", () => {
    const voice = input({ text: undefined, content: { type: "audio", mimeType: "audio/ogg", isVoiceNote: true } });
    const first = buildNativeIngressRequest({ message: voice, agentId: "main", receivedAtMs: 1 });
    const again = buildNativeIngressRequest({
      message: { ...voice, mediaRef: "ref-2" },
      agentId: "main",
      receivedAtMs: 1,
    });
    expect(again).toEqual(first);
  });

  it("never yields an empty text, not even for a text message with no text", () => {
    expect(nativeIngressText({ text: "", content: { type: "text", text: "" } })).toBe("[message]");
    expect(nativeIngressText({ text: undefined, content: {} })).toBe("[message]");
    expect(nativeIngressText({ text: "oi", content: { type: "text", text: "oi" } })).toBe("oi");
  });

  it("publishes a caption-less image through a backend that parses with the real schema, and accepts it", async () => {
    const h = harness(publishResult(), {
      accept: async (request) => {
        ResolvedChannelIngressRequestSchema.parse(request);
        return accepted;
      },
    });
    const image = input({ text: undefined, content: { type: "image", mimeType: "image/jpeg" }, mediaRef: "ref-1" });
    expect(await h.dispatcher.dispatch(image)).toEqual({ status: "accepted" });
  });
});

describe("native dispatcher: a failure logs its stable cause, never the message or the sender", () => {
  function schemaRefusal(): Error {
    const empty = { ...buildNativeIngressRequest({ message: input(), agentId: "main", receivedAtMs: 1 }) };
    try {
      ChannelIngressRequestSchema.parse({ ...empty, content: [{ type: "text", text: "" }] });
    } catch (error) {
      return error as Error;
    }
    throw new Error("the schema took an empty text block");
  }

  function sqliteError(): Error {
    return Object.assign(
      new Error("UNIQUE constraint failed: chat_messages.platform_message_id for 5511900000002@s.whatsapp.net"),
      { name: "SQLiteError", code: "SQLITE_CONSTRAINT_UNIQUE" },
    );
  }

  it("names the field and the issue of a schema refusal", () => {
    expect(dispatchFailureCause(schemaRefusal())).toEqual({
      errorKind: "ZodError",
      issues: [{ code: "custom", path: "content.0.text", message: "channel text block must not be empty" }],
    });
  });

  it("gives an SQLite failure its code and message, with addresses and numbers masked", () => {
    const cause = dispatchFailureCause(sqliteError());
    expect(cause).toMatchObject({ errorKind: "SQLiteError", code: "SQLITE_CONSTRAINT_UNIQUE" });
    expect(String(cause.cause)).toContain("UNIQUE constraint failed: chat_messages.platform_message_id");
    // The shared redactor already masks a JID as an address-like token; the dispatcher masks what is left.
    expect(String(cause.cause)).toMatch(/\[redacted:(address|email)\]/);
    expect(JSON.stringify(cause)).not.toContain("5511900000002");
    expect(JSON.stringify(dispatchFailureCause(new Error("lid 100000000000002@lid and 5511900000002")))).not.toMatch(
      /100000000000002|5511900000002/,
    );
  });

  it("logs the cause on each held path: the dispatch, the backend and the sentinel publication", async () => {
    const secret = input({
      text: "segredo do cliente 4242",
      content: { type: "text", text: "segredo do cliente 4242" },
    });

    const dispatchWarnings: Array<Record<string, unknown>> = [];
    const throwing = harness(
      () => {
        throw sqliteError();
      },
      { warn: (_message, fields) => dispatchWarnings.push(fields) },
    );
    expect(await throwing.dispatcher.dispatch(secret)).toEqual({ status: "retry", reason: "dispatch_failed" });
    expect(dispatchWarnings).toEqual([
      expect.objectContaining({ instance: "main", errorKind: "SQLiteError", code: "SQLITE_CONSTRAINT_UNIQUE" }),
    ]);

    const backendWarnings: Array<Record<string, unknown>> = [];
    const refusing = harness(publishResult(), {
      accept: async () => {
        throw schemaRefusal();
      },
      warn: (_message, fields) => backendWarnings.push(fields),
    });
    expect(await refusing.dispatcher.dispatch(secret)).toEqual({ status: "retry", reason: "ingress_failed" });
    expect(backendWarnings).toEqual([
      {
        instance: "main",
        errorKind: "ZodError",
        issues: [{ code: "custom", path: "content.0.text", message: "channel text block must not be empty" }],
      },
    ]);

    const sentinelWarnings: Array<Record<string, unknown>> = [];
    const sentinel = harness(publishResult({ delivery: "sentinel" }), {
      publishSentinel: async () => {
        throw sqliteError();
      },
      warn: (_message, fields) => sentinelWarnings.push(fields),
    });
    expect(await sentinel.dispatcher.dispatch(secret)).toEqual({ status: "retry", reason: "publish_failed" });
    expect(sentinelWarnings).toEqual([
      expect.objectContaining({ errorKind: "SQLiteError", code: "SQLITE_CONSTRAINT_UNIQUE" }),
    ]);

    const logged = JSON.stringify([...dispatchWarnings, ...backendWarnings, ...sentinelWarnings]);
    expect(logged).not.toContain("segredo");
    expect(logged).not.toContain("5511900000002");
    expect(logged).not.toContain("Contact Two");
  });
});

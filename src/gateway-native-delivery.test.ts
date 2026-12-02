import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { configStore } from "./config-store.js";
import {
  getApprovalRequest,
  claimApprovalDecision,
  createApprovalRequest,
  recordApprovalDeliveries,
  expireApprovalRequest,
  recordApprovalGrantOutcome,
} from "./approval/store.js";
import type { ChannelOutboundJob } from "./channels/outbound-stream.js";
import type { NativeChannelDriverRuntime } from "./channels/native/driver.js";
import { processChannelOutboundJobAndCleanUp } from "./channels/outbound-consumer.js";
import { createWhatsAppNativeChannelDriver, sidecarArgsFor } from "./channels/whatsapp/driver.js";
import { FakeWhatsAppTransport } from "./channels/whatsapp/transport/fake.js";
import type { SlackTextSendInput } from "./channels/slack/text-send.js";
import * as slackTextSend from "./channels/slack/text-send.js";
import type { ResponseMessage } from "./runtime/message-types.js";
import { dbUpsertChannel, dbUpsertInstance, getDb } from "./router/router-db.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "./test/ravi-state.js";
import { tinyWebp } from "./test/webp.js";

const publishedJobs: ChannelOutboundJob[] = [];
const slackMediaSends: Array<Record<string, unknown>> = [];
const slackTextSends: SlackTextSendInput[] = [];
const decoder = new TextDecoder();
const acceptedMsgIds = new Set<string>();
let publishBehavior: "ok" | "timeoutOnceThenOk" | "timeoutAlwaysBeforePublish" | "failBeforePublish" = "ok";
let publishAttempts = 0;
const fakeJetStreamManager = {
  streams: {
    info: mock(async () => ({})),
    add: mock(async () => ({})),
  },
  consumers: {
    info: mock(async () => ({})),
    add: mock(async () => ({})),
  },
};
const fakeJetStream = {
  publish: mock(async (_subject: string, payload: Uint8Array, options?: { msgID?: string }) => {
    publishAttempts++;
    if (publishBehavior === "failBeforePublish") {
      throw new Error("stream unavailable");
    }
    if (publishBehavior === "timeoutAlwaysBeforePublish") {
      const error = new Error("TIMEOUT") as Error & { code?: string };
      error.code = "TIMEOUT";
      throw error;
    }

    const msgID = options?.msgID;
    if (!msgID || !acceptedMsgIds.has(msgID)) {
      if (msgID) acceptedMsgIds.add(msgID);
      publishedJobs.push(JSON.parse(decoder.decode(payload)) as ChannelOutboundJob);
    }

    if (publishBehavior === "timeoutOnceThenOk" && publishAttempts === 1) {
      const error = new Error("TIMEOUT") as Error & { code?: string };
      error.code = "TIMEOUT";
      throw error;
    }
  }),
};
const fakeNatsConnection = {
  jetstream: () => fakeJetStream,
  jetstreamManager: async () => fakeJetStreamManager,
};

mock.module("./nats.js", () => ({
  ensureConnected: mock(async () => fakeNatsConnection),
  getNats: mock(() => fakeNatsConnection),
  connectNats: mock(async () => {}),
  closeNats: mock(async () => {}),
  isExplicitConnect: mock(() => true),
  publish: mock(async () => {}),
  subscribe: mock(async function* () {}),
  nats: {
    emit: mock(async () => {}),
    subscribe: mock(async function* () {}),
    close: mock(async () => {}),
  },
}));

mock.module("./channels/slack/media.js", () => ({
  sendSlackMedia: mock(async (input: Record<string, unknown>) => {
    slackMediaSends.push(input);
    return {
      transport: "slack-native",
      provider: "slack",
      success: true,
      status: "sent",
      fileId: "F123",
      messageId: "1720000000.000100",
      raw: { ok: true },
    };
  }),
}));

let stateDir: string | null = null;
let sendSlackTextSpy: ReturnType<typeof spyOn> | undefined;

beforeEach(async () => {
  stateDir = await createIsolatedRaviState("ravi-gateway-native-test-");
  publishedJobs.length = 0;
  slackMediaSends.length = 0;
  slackTextSends.length = 0;
  sendSlackTextSpy?.mockRestore();
  sendSlackTextSpy = spyOn(slackTextSend, "sendSlackText").mockImplementation(async (input: SlackTextSendInput) => {
    slackTextSends.push(input);
    return {
      transport: "slack-native",
      provider: "slack",
      success: true,
      status: "sent",
      messageId: "1784000000.000100",
      raw: { ok: true },
    };
  });
  acceptedMsgIds.clear();
  publishBehavior = "ok";
  publishAttempts = 0;
  fakeJetStream.publish.mockClear();
});

afterEach(async () => {
  sendSlackTextSpy?.mockRestore();
  sendSlackTextSpy = undefined;
  await cleanupIsolatedRaviState(stateDir);
  stateDir = null;
});

async function createGateway() {
  const { Gateway } = await import("./gateway.js");
  const emitted: Array<[string, Record<string, unknown>]> = [];
  const omniSend = mock(async () => ({ messageId: "omni-1" }));
  const omniSendMedia = mock(async () => ({ messageId: "omni-media-1" }));
  const omniSendReaction = mock(async () => {});
  const omniEditMessage = mock(async () => {});
  const omniDeleteMessage = mock(async () => {});
  const omniSendSticker = mock(async () => ({ messageId: "omni-sticker-1" }));
  const gateway = new Gateway({
    omniSender: {
      send: omniSend,
      sendTyping: mock(async () => {}),
      sendReaction: omniSendReaction,
      deleteMessage: omniDeleteMessage,
      editMessage: omniEditMessage,
      sendMedia: omniSendMedia,
      sendSticker: omniSendSticker,
      markRead: mock(async () => {}),
    } as never,
    omniConsumer: {
      getActiveTarget: () => undefined,
      clearActiveTarget: () => {},
      renewActiveTarget: mock(async () => false),
    } as never,
    emitEvent: mock(async (topic: string, payload: Record<string, unknown>) => {
      emitted.push([topic, payload]);
    }),
  });
  return {
    gateway,
    emitted,
    omniSend,
    omniSendMedia,
    omniSendReaction,
    omniEditMessage,
    omniDeleteMessage,
    omniSendSticker,
  };
}

function ensureGatewaySession(sessionName: string): void {
  const now = Date.now();
  getDb()
    .prepare(
      `
      INSERT OR IGNORE INTO sessions (session_key, name, agent_id, agent_cwd, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `,
    )
    .run(`agent:main:${sessionName}`, sessionName, "main", "/tmp/ravi-gateway-test/main", now, now);
}

async function getPublishOutboxJob(idempotencyKey: string) {
  const { getChannelOutboundPublishJob } = await import("./channels/outbound-publish-outbox.js");
  return getChannelOutboundPublishJob(idempotencyKey);
}

async function reconcilePublishOutbox(
  options: { now?: () => number; emitEvent?: (topic: string, payload: Record<string, unknown>) => Promise<void> } = {},
) {
  const { reconcileDueChannelOutboundPublishes } = await import("./channels/outbound-publish-outbox.js");
  return reconcileDueChannelOutboundPublishes(options);
}

async function handleResponse(gateway: unknown, sessionName: string, response: ResponseMessage): Promise<void> {
  await (
    gateway as {
      handleResponseEvent(sessionName: string, response: ResponseMessage): Promise<void>;
    }
  ).handleResponseEvent(sessionName, response);
}

async function sendTyping(
  gateway: unknown,
  target: NonNullable<ResponseMessage["target"]>,
  active: boolean,
  metadata: { sessionName: string; reason: string },
): Promise<void> {
  await (
    gateway as {
      sendTyping(
        target: NonNullable<ResponseMessage["target"]>,
        active: boolean,
        metadata: { sessionName: string; reason: string },
      ): Promise<void>;
    }
  ).sendTyping(target, active, metadata);
}

describe("Gateway native channel outbound queue", () => {
  it("queues Slack responses through CHANNEL_OUTBOUND instead of Omni", async () => {
    const { gateway, emitted, omniSend } = await createGateway();

    await handleResponse(gateway, "main-slack", {
      _emitId: "emit-1",
      response: "oi slack",
      target: {
        channel: "slack",
        accountId: "slack",
        instanceId: "slack-main",
        chatId: "C123",
        canonicalChatId: "chat_slack_C123",
        threadId: "1710000000.000100",
      },
    });

    expect(omniSend).not.toHaveBeenCalled();
    expect(publishedJobs).toHaveLength(1);
    expect(publishedJobs[0]).toMatchObject({
      jobId: "runtime:main-slack:emit-1",
      status: "queued",
      request: {
        channelId: "slack",
        accountId: "slack",
        targetChatId: "C123",
        targetThreadId: "1710000000.000100",
        origin: {
          sessionName: "main-slack",
          emitId: "emit-1",
        },
        content: {
          type: "text",
          text: "oi slack",
        },
      },
    });
    expect(emitted[0]?.[0]).toBe("ravi.session.main-slack.delivery");
    expect(emitted[0]?.[1]).toMatchObject({
      status: "queued",
      reason: "native_channel_outbound",
      jobId: "runtime:main-slack:emit-1",
    });
    const record = await getPublishOutboxJob(publishedJobs[0]!.request.idempotencyKey);
    expect(record).toMatchObject({
      jobId: "runtime:main-slack:emit-1",
      status: "published",
    });
  });

  it("delivers nothing for a Library request turn: the request runner sends its answer back", async () => {
    const { gateway, emitted, omniSend } = await createGateway();

    await handleResponse(gateway, "main-request-abc", {
      _emitId: "emit-lr",
      response: "The close is on the 5th.",
      target: { channel: "library-request", accountId: "library-request", chatId: "request:abc" },
    });

    expect(omniSend).not.toHaveBeenCalled();
    expect(publishedJobs).toHaveLength(0);
    expect(emitted[0]?.[0]).toBe("ravi.session.main-request-abc.delivery");
    expect(emitted[0]?.[1]).toMatchObject({ status: "dropped", reason: "library_request" });
  });

  it("delivers response media to the WhatsApp target through Omni media without using session defaults", async () => {
    dbUpsertInstance({
      name: "main",
      instanceId: "11111111-1111-1111-1111-111111111111",
      channel: "whatsapp",
    });
    configStore.refresh();
    const { gateway, emitted, omniSend, omniSendMedia } = await createGateway();

    await handleResponse(gateway, "main-whatsapp", {
      _emitId: "emit-media-wa",
      response: "imagem pronta",
      content: [
        {
          type: "media",
          media: {
            type: "image",
            filePath: "/tmp/generated.png",
            filename: "generated.png",
            mimeType: "image/png",
            idempotencyKey: "media-key-wa",
          },
        },
        { type: "text", text: "imagem pronta" },
      ],
      target: {
        channel: "whatsapp",
        accountId: "main",
        instanceId: "11111111-1111-1111-1111-111111111111",
        chatId: "group:120363407390920496",
        canonicalChatId: "chat_whatsapp_source",
      },
    });

    expect(omniSendMedia).toHaveBeenCalledWith(
      "11111111-1111-1111-1111-111111111111",
      "120363407390920496@g.us",
      "/tmp/generated.png",
      "image",
      "generated.png",
      undefined,
      undefined,
    );
    expect(omniSend).toHaveBeenCalledWith(
      "11111111-1111-1111-1111-111111111111",
      "120363407390920496@g.us",
      "imagem pronta",
      undefined,
    );
    expect(emitted.map((entry) => entry[1].contentType)).toEqual(["media", "text"]);
    expect(emitted[0]?.[1]).toMatchObject({
      status: "delivered",
      target: {
        channel: "whatsapp",
        chatId: "group:120363407390920496",
        canonicalChatId: "chat_whatsapp_source",
      },
      mediaType: "image",
      filename: "generated.png",
    });
  });

  it("delivers media without leaking silent text parts split across content parts", async () => {
    dbUpsertInstance({
      name: "main",
      instanceId: "11111111-1111-1111-1111-111111111111",
      channel: "whatsapp",
    });
    configStore.refresh();
    const { gateway, emitted, omniSend, omniSendMedia } = await createGateway();

    await handleResponse(gateway, "main-whatsapp-silent-media", {
      _emitId: "emit-silent-media",
      response: "",
      content: [
        {
          type: "media",
          media: {
            type: "image",
            filePath: "/tmp/generated.png",
            filename: "generated.png",
            mimeType: "image/png",
            idempotencyKey: "media-key-silent",
          },
        },
        { type: "text", text: "@@SIL" },
        { type: "text", text: "ENT@@" },
      ],
      target: {
        channel: "whatsapp",
        accountId: "main",
        instanceId: "11111111-1111-1111-1111-111111111111",
        chatId: "group:120363407390920496",
      },
    });

    expect(omniSendMedia).toHaveBeenCalledTimes(1);
    expect(omniSend).not.toHaveBeenCalled();
    expect(emitted.map((entry) => entry[1].contentType)).toEqual(["media"]);
  });

  describe("a WhatsApp account follows its native channel mode", () => {
    const OMNI_UUID = "11111111-1111-1111-1111-111111111111";
    const target = {
      channel: "whatsapp",
      accountId: "main",
      instanceId: OMNI_UUID,
      chatId: "5511999999999",
      canonicalChatId: "chat_whatsapp_dm",
    };

    function registerWhatsAppAccount(channel?: { mode?: "active" | "shadow"; enabled?: boolean }) {
      dbUpsertInstance({ name: "main", instanceId: OMNI_UUID, channel: "whatsapp" });
      if (channel) dbUpsertChannel({ name: "main", provider: "whatsapp", ...channel });
      configStore.refresh();
    }

    it("queues the reply through CHANNEL_OUTBOUND when the native row is active", async () => {
      registerWhatsAppAccount({ mode: "active" });
      const { gateway, emitted, omniSend } = await createGateway();

      await handleResponse(gateway, "main-whatsapp", { _emitId: "emit-wa-native", response: "oi nativo", target });

      expect(omniSend).not.toHaveBeenCalled();
      expect(publishedJobs).toHaveLength(1);
      expect(publishedJobs[0]).toMatchObject({
        status: "queued",
        request: { channelId: "whatsapp", accountId: "main", content: { type: "text", text: "oi nativo" } },
      });
      expect(emitted[0]?.[1]).toMatchObject({ status: "queued", reason: "native_channel_outbound" });
    });

    it("keeps sending through Omni in shadow mode, with a disabled row and with no row", async () => {
      for (const channel of [{ mode: "shadow" as const }, { mode: "active" as const, enabled: false }, undefined]) {
        publishedJobs.length = 0;
        registerWhatsAppAccount(channel);
        const { gateway, omniSend } = await createGateway();

        await handleResponse(gateway, "main-whatsapp", { _emitId: "emit-wa-omni", response: "oi omni", target });

        expect(omniSend).toHaveBeenCalledWith(OMNI_UUID, "5511999999999", "oi omni", undefined);
        expect(publishedJobs).toHaveLength(0);
      }
    });
  });

  it("delivers response media to the Slack target natively and queues the Slack text part", async () => {
    const { gateway, emitted, omniSend, omniSendMedia } = await createGateway();

    await handleResponse(gateway, "main-slack", {
      _emitId: "emit-media-slack",
      response: "slack pronto",
      content: [
        {
          type: "media",
          media: {
            type: "image",
            filePath: "/tmp/generated-slack.png",
            filename: "generated-slack.png",
            mimeType: "image/png",
            idempotencyKey: "media-key-slack",
          },
        },
        { type: "text", text: "slack pronto" },
      ],
      target: {
        channel: "slack",
        accountId: "slack",
        instanceId: "slack-main",
        chatId: "C123",
        canonicalChatId: "chat_slack_C123",
        threadId: "1710000000.000100",
      },
    });

    expect(omniSend).not.toHaveBeenCalled();
    expect(omniSendMedia).not.toHaveBeenCalled();
    expect(slackMediaSends).toEqual([
      {
        accountId: "slack",
        chatId: "C123",
        threadId: "1710000000.000100",
        filePath: "/tmp/generated-slack.png",
        filename: "generated-slack.png",
        caption: undefined,
      },
    ]);
    expect(publishedJobs).toHaveLength(1);
    expect(publishedJobs[0]).toMatchObject({
      jobId: "runtime:main-slack:emit-media-slack:text:1",
      request: {
        targetChatId: "C123",
        targetThreadId: "1710000000.000100",
        content: { type: "text", text: "slack pronto" },
      },
    });
    expect(emitted.map((entry) => entry[1].contentType)).toEqual(["media", "text"]);
    expect(emitted[0]?.[1]).toMatchObject({
      status: "delivered",
      target: {
        channel: "slack",
        chatId: "C123",
        threadId: "1710000000.000100",
      },
      mediaType: "image",
      filename: "generated-slack.png",
      fileId: "F123",
    });
  });

  it("does not redeliver generated media after a gateway restart", async () => {
    const sessionName = "main-whatsapp-media-dedupe";
    ensureGatewaySession(sessionName);
    dbUpsertInstance({
      name: "main",
      instanceId: "11111111-1111-1111-1111-111111111111",
      channel: "whatsapp",
    });
    configStore.refresh();
    const firstGateway = await createGateway();
    const response: ResponseMessage = {
      _emitId: "media-duplicate-proof",
      response: "",
      content: [
        {
          type: "media",
          media: {
            type: "image",
            filePath: "/tmp/generated-dedupe.png",
            filename: "generated-dedupe.png",
            mimeType: "image/png",
            idempotencyKey: "runtime.generated_media:session:item:hash",
          },
        },
      ],
      target: {
        channel: "whatsapp",
        accountId: "main",
        instanceId: "11111111-1111-1111-1111-111111111111",
        chatId: "5511999999999@s.whatsapp.net",
        canonicalChatId: "chat_whatsapp_dedupe",
      },
    };

    await handleResponse(firstGateway.gateway, sessionName, response);
    const secondGateway = await createGateway();
    await handleResponse(secondGateway.gateway, sessionName, response);

    expect(firstGateway.omniSendMedia).toHaveBeenCalledTimes(1);
    expect(secondGateway.omniSendMedia).not.toHaveBeenCalled();
    expect(secondGateway.emitted.at(-1)?.[1]).toMatchObject({
      status: "dropped",
      reason: "duplicate_media",
      idempotencyKey: "runtime.generated_media:session:item:hash",
    });
  });

  it("retries JetStream publish ack timeouts with an idempotent msgID before marking queued", async () => {
    publishBehavior = "timeoutOnceThenOk";
    const { gateway, emitted } = await createGateway();

    await handleResponse(gateway, "main-slack", {
      _emitId: "emit-timeout",
      response: "oi slack",
      target: {
        channel: "slack",
        accountId: "slack",
        instanceId: "slack-main",
        chatId: "C123",
      },
    });

    expect(fakeJetStream.publish).toHaveBeenCalledTimes(2);
    expect(publishedJobs).toHaveLength(1);
    expect(publishedJobs[0]?.jobId).toBe("runtime:main-slack:emit-timeout");
    expect(emitted[0]?.[0]).toBe("ravi.session.main-slack.delivery");
    expect(emitted[0]?.[1]).toMatchObject({
      status: "queued",
      reason: "native_channel_outbound",
      jobId: "runtime:main-slack:emit-timeout",
    });
  });

  it("emits delivery.failed when JetStream publish ack keeps timing out without confirmation", async () => {
    publishBehavior = "timeoutAlwaysBeforePublish";
    const { gateway, emitted } = await createGateway();

    await handleResponse(gateway, "main-slack", {
      _emitId: "emit-timeout-fail",
      response: "oi slack",
      target: {
        channel: "slack",
        accountId: "slack",
        instanceId: "slack-main",
        chatId: "C123",
      },
    });

    expect(fakeJetStream.publish).toHaveBeenCalledTimes(3);
    expect(publishedJobs).toHaveLength(0);
    expect(emitted[0]?.[0]).toBe("ravi.session.main-slack.delivery");
    expect(emitted[0]?.[1]).toMatchObject({
      status: "failed",
      reason: "queue_error",
      jobId: "runtime:main-slack:emit-timeout-fail",
      error: "TIMEOUT",
      retryable: true,
    });
    expect(emitted[0]?.[1]).toHaveProperty("nextAttemptAt");
    const record = await getPublishOutboxJob("runtime:main-slack:emit-timeout-fail:slack:slack:C123:root");
    expect(record).toMatchObject({
      jobId: "runtime:main-slack:emit-timeout-fail",
      status: "pending",
      attemptCount: 1,
      lastErrorMessage: "TIMEOUT",
    });
  });

  it("persists and later republishes non-timeout native queue errors without duplicate provider sends", async () => {
    publishBehavior = "failBeforePublish";
    const { gateway, emitted } = await createGateway();

    await handleResponse(gateway, "main-slack", {
      _emitId: "emit-fail",
      response: "oi slack",
      target: {
        channel: "slack",
        accountId: "slack",
        instanceId: "slack-main",
        chatId: "C123",
      },
    });

    expect(publishedJobs).toHaveLength(0);
    expect(emitted[0]?.[0]).toBe("ravi.session.main-slack.delivery");
    expect(emitted[0]?.[1]).toMatchObject({
      status: "failed",
      reason: "queue_error",
      jobId: "runtime:main-slack:emit-fail",
      error: "stream unavailable",
      retryable: true,
    });
    const idempotencyKey = "runtime:main-slack:emit-fail:slack:slack:C123:root";
    expect(await getPublishOutboxJob(idempotencyKey)).toMatchObject({
      status: "pending",
      attemptCount: 1,
      lastErrorMessage: "stream unavailable",
    });

    publishBehavior = "ok";
    const reconciled = await reconcilePublishOutbox({
      now: () => Date.now() + 60_000,
      emitEvent: async (topic, payload) => {
        emitted.push([topic, payload]);
      },
    });

    expect(reconciled).toEqual({ attempted: 1, published: 1, failed: 0, coalesced: 0 });
    expect(publishedJobs).toHaveLength(1);
    expect(publishedJobs[0]?.jobId).toBe("runtime:main-slack:emit-fail");
    const publishedRecord = await getPublishOutboxJob(idempotencyKey);
    expect(publishedRecord).toMatchObject({
      status: "published",
      attemptCount: 1,
    });
    expect(publishedRecord?.lastErrorMessage).toBeUndefined();
    expect(emitted[1]?.[0]).toBe("ravi.session.main-slack.delivery");
    expect(emitted[1]?.[1]).toMatchObject({
      status: "queued",
      reason: "native_channel_outbound_reconciled",
      jobId: "runtime:main-slack:emit-fail",
    });

    const second = await reconcilePublishOutbox({ now: () => Date.now() + 120_000 });
    expect(second).toEqual({ attempted: 0, published: 0, failed: 0, coalesced: 0 });
    expect(publishedJobs).toHaveLength(1);
  });

  it("publishes Slack typing presence through the native channel presence topic", async () => {
    const { gateway, emitted, omniSend } = await createGateway();

    await sendTyping(
      gateway,
      {
        channel: "slack",
        accountId: "slack",
        instanceId: "slack-main",
        chatId: "C123",
        sourceMessageId: "1713000000.000100",
      },
      true,
      {
        sessionName: "main-slack",
        reason: "runtime-turn.started",
      },
    );

    expect(omniSend).not.toHaveBeenCalled();
    expect(emitted[0]?.[0]).toBe("ravi.channel.presence.slack");
    expect(emitted[0]?.[1]).toMatchObject({
      channelId: "slack",
      sessionName: "main-slack",
      active: true,
      reason: "runtime-turn.started",
      target: {
        channel: "slack",
        chatId: "C123",
        sourceMessageId: "1713000000.000100",
      },
    });
    expect(emitted[1]?.[0]).toBe("ravi.presence.typing");
    expect(emitted[1]?.[1]).toMatchObject({
      sessionName: "main-slack",
      active: true,
      status: "active",
      reason: "native:runtime-turn.started",
    });
  });
});

const OMNI_UUID = "11111111-1111-1111-1111-111111111111";

function seedNativeSlack(overrides: { credentialConnection?: string | null } = {}): void {
  dbUpsertChannel({
    name: "hana-slack",
    provider: "slack",
    enabled: true,
    ...(overrides.credentialConnection === null
      ? {}
      : { credentialConnection: overrides.credentialConnection ?? "hana-slack-secret" }),
  });
  configStore.refresh();
}

function seedOmniWhatsApp(): void {
  dbUpsertInstance({
    name: "main",
    instanceId: OMNI_UUID,
    channel: "whatsapp",
  });
  configStore.refresh();
}

type DirectSendTestRequest = {
  channel: string;
  accountId: string;
  to: string;
  text?: string;
  poll?: { name: string; values: string[] };
  replyTopic?: string;
  threadId?: string;
  blocks?: readonly Record<string, unknown>[];
  approvalRequestId?: string;
  privateTo?: readonly string[];
};

type ReactionTestRequest = {
  channel: string;
  accountId: string;
  chatId: string;
  messageId: string;
  emoji: string;
};

type MessageEditTestRequest = {
  channel?: string;
  accountId: string;
  chatId: string;
  messageId: string;
  text: string;
  canonicalMessageId?: string;
  replyTopic?: string;
};

type MessageDeleteTestRequest = {
  channel?: string;
  accountId: string;
  chatId: string;
  messageId: string;
  canonicalMessageId?: string;
  replyTopic?: string;
};

type StickerTestRequest = {
  channel: string;
  accountId: string;
  chatId: string;
  stickerId: string;
  label: string;
  filePath: string;
  mimeType: string;
  filename: string;
  replyTopic?: string;
};

async function handleDirectSend(gateway: unknown, data: DirectSendTestRequest): Promise<void> {
  await (gateway as { handleDirectSendEvent(data: DirectSendTestRequest): Promise<void> }).handleDirectSendEvent(data);
}

async function handleReaction(gateway: unknown, data: ReactionTestRequest): Promise<void> {
  await (gateway as { handleReactionEvent(data: ReactionTestRequest): Promise<void> }).handleReactionEvent(data);
}

async function handleMessageEdit(gateway: unknown, data: MessageEditTestRequest): Promise<void> {
  await (gateway as { handleMessageEditEvent(data: MessageEditTestRequest): Promise<void> }).handleMessageEditEvent(
    data,
  );
}

async function handleMessageDelete(gateway: unknown, data: MessageDeleteTestRequest): Promise<void> {
  await (
    gateway as { handleMessageDeleteEvent(data: MessageDeleteTestRequest): Promise<void> }
  ).handleMessageDeleteEvent(data);
}

async function handleSticker(gateway: unknown, data: StickerTestRequest): Promise<void> {
  await (gateway as { handleStickerSendEvent(data: StickerTestRequest): Promise<void> }).handleStickerSendEvent(data);
}

describe("Gateway native channel account actions", () => {
  beforeEach(() => {
    configStore.refresh();
  });

  it("delivers ravi.outbound.deliver through Slack native send for a channels-created account", async () => {
    seedNativeSlack();
    const { gateway, emitted, omniSend } = await createGateway();

    await handleDirectSend(gateway, {
      channel: "slack",
      accountId: "hana-slack",
      to: "C123",
      text: "hello native",
      replyTopic: "ravi.reply.native-send",
    });

    expect(omniSend).not.toHaveBeenCalled();
    expect(slackTextSends).toEqual([
      {
        accountId: "hana-slack",
        chatId: "C123",
        text: "hello native",
      },
    ]);
    expect(emitted).toEqual([["ravi.reply.native-send", { success: true, messageId: "1784000000.000100" }]]);
  });

  it("forwards Slack Block Kit blocks on native direct send", async () => {
    seedNativeSlack();
    const { gateway, emitted, omniSend } = await createGateway();
    const blocks = [{ type: "actions", elements: [{ type: "button", action_id: "ravi.approval.v1.approve" }] }];

    await handleDirectSend(gateway, {
      channel: "slack",
      accountId: "hana-slack",
      to: "C123",
      text: "Permission requested",
      threadId: "1783999999.000099",
      blocks,
      replyTopic: "ravi.reply.native-blocks",
    });

    expect(omniSend).not.toHaveBeenCalled();
    expect(slackTextSends).toEqual([
      {
        accountId: "hana-slack",
        chatId: "C123",
        text: "Permission requested",
        threadId: "1783999999.000099",
        blocks,
      },
    ]);
    expect(emitted).toEqual([["ravi.reply.native-blocks", { success: true, messageId: "1784000000.000100" }]]);
  });

  it("keeps Omni direct send for WhatsApp accounts", async () => {
    seedOmniWhatsApp();
    const { gateway, emitted, omniSend } = await createGateway();

    await handleDirectSend(gateway, {
      channel: "whatsapp",
      accountId: "main",
      to: "group:120363407390920496",
      text: "hello omni",
      replyTopic: "ravi.reply.omni-send",
    });

    expect(slackTextSends).toHaveLength(0);
    expect(omniSend).toHaveBeenCalledWith(
      "11111111-1111-1111-1111-111111111111",
      "120363407390920496@g.us",
      "hello omni",
      {
        mentions: undefined,
      },
    );
    expect(emitted[0]).toEqual(["ravi.reply.omni-send", { success: true, messageId: "omni-1" }]);
  });

  it("routes a thread id on Omni direct send only for approval cards", async () => {
    seedOmniWhatsApp();
    const { gateway, omniSend } = await createGateway();

    await handleDirectSend(gateway, {
      channel: "whatsapp",
      accountId: "main",
      to: "group:120363407390920496",
      text: "not an approval",
      threadId: "topic",
      replyTopic: "ravi.reply.omni-thread",
    });

    // Producers other than approval cards keep the delivery they had before this change.
    expect(omniSend).toHaveBeenCalledWith(
      "11111111-1111-1111-1111-111111111111",
      "120363407390920496@g.us",
      "not an approval",
      { mentions: undefined },
    );
  });

  it("records and closes an Omni approval delivered after its caller stopped waiting, retaining its topic", async () => {
    seedOmniWhatsApp();
    const { gateway, omniSend, omniEditMessage } = await createGateway();
    const chatId = "group:120363407390920496";
    createApprovalRequest({
      id: "late-omni",
      type: "permission",
      channel: "whatsapp",
      accountId: "main",
      chatId,
      threadId: "topic",
      createdAt: Date.now(),
      expiresAt: Date.now() + 1000,
    });
    expireApprovalRequest("late-omni", Date.now());
    await handleDirectSend(gateway, {
      channel: "whatsapp",
      accountId: "main",
      to: chatId,
      text: "approval?",
      threadId: "topic",
      approvalRequestId: "late-omni",
    });
    expect(getApprovalRequest("late-omni")).toMatchObject({ messageId: "omni-1", status: "expired" });
    expect(omniSend).toHaveBeenCalledWith(
      OMNI_UUID,
      "120363407390920496@g.us",
      "approval?",
      expect.objectContaining({ threadId: "topic" }),
    );
    expect(omniEditMessage).toHaveBeenCalledWith(
      OMNI_UUID,
      "120363407390920496@g.us",
      "omni-1",
      expect.stringContaining("encerrado"),
    );
  });

  it("persists and finalizes late private Slack cards without a request-reply listener", async () => {
    seedNativeSlack();
    const { gateway } = await createGateway();
    createApprovalRequest({
      id: "late-slack",
      type: "permission",
      channel: "slack",
      accountId: "hana-slack",
      chatId: "C123",
      createdAt: Date.now(),
      expiresAt: Date.now() + 1000,
    });
    const send = spyOn(slackTextSend, "sendSlackPrivateCards").mockImplementation(async () => {
      expireApprovalRequest("late-slack", Date.now());
      return {
        deliveries: [{ userId: "U_OWNER", kind: "dm" as const, chatId: "D_OWNER", messageId: "late-dm" }],
        failures: [],
      };
    });
    const edit = spyOn(slackTextSend, "updateSlackText").mockResolvedValue({} as never);
    try {
      await handleDirectSend(gateway, {
        channel: "slack",
        accountId: "hana-slack",
        to: "C123",
        text: "approval?",
        approvalRequestId: "late-slack",
        privateTo: ["U_OWNER"],
      });
      expect(getApprovalRequest("late-slack")).toMatchObject({ messageId: "late-dm", status: "expired" });
      expect(edit).toHaveBeenCalledWith(expect.objectContaining({ chatId: "D_OWNER", messageId: "late-dm" }), {
        authority: { kind: "internal-service", service: "approval-delivery" },
      });
    } finally {
      send.mockRestore();
      edit.mockRestore();
    }
  });

  it("keeps No instance for account when neither Omni nor a native channel exists", async () => {
    const { gateway, emitted, omniSend } = await createGateway();

    await handleDirectSend(gateway, {
      channel: "slack",
      accountId: "ghost",
      to: "C123",
      text: "nope",
      replyTopic: "ravi.reply.missing",
    });

    expect(omniSend).not.toHaveBeenCalled();
    expect(slackTextSends).toHaveLength(0);
    expect(emitted).toEqual([["ravi.reply.missing", { success: false, error: "No instance for account" }]]);
  });

  it("fails honestly when a native Slack account has no credential connection", async () => {
    seedNativeSlack({ credentialConnection: null });
    const { gateway, emitted, omniSend } = await createGateway();

    await handleDirectSend(gateway, {
      channel: "slack",
      accountId: "hana-slack",
      to: "C123",
      text: "hello",
      replyTopic: "ravi.reply.no-cred",
    });

    expect(omniSend).not.toHaveBeenCalled();
    expect(slackTextSends).toHaveLength(0);
    expect(emitted).toEqual([
      [
        "ravi.reply.no-cred",
        { success: false, error: "The Slack channel has no enabled brokered credential connection" },
      ],
    ]);
  });

  it("rejects Slack polls without inventing an Omni instance", async () => {
    seedNativeSlack();
    const { gateway, emitted, omniSend } = await createGateway();

    await handleDirectSend(gateway, {
      channel: "slack",
      accountId: "hana-slack",
      to: "C123",
      poll: { name: "lunch?", values: ["yes", "no"] },
      replyTopic: "ravi.reply.poll",
    });

    expect(omniSend).not.toHaveBeenCalled();
    expect(slackTextSends).toHaveLength(0);
    expect(emitted).toEqual([["ravi.reply.poll", { success: false, error: "Polls are not supported on Slack" }]]);
  });

  it("queues native Slack reactions instead of Omni", async () => {
    seedNativeSlack();
    const { gateway, omniSendReaction } = await createGateway();

    await handleReaction(gateway, {
      channel: "slack",
      accountId: "hana-slack",
      chatId: "C123",
      messageId: "1784000000.000100",
      emoji: "👍",
    });

    expect(omniSendReaction).not.toHaveBeenCalled();
    expect(publishedJobs).toHaveLength(1);
    expect(publishedJobs[0]).toMatchObject({
      status: "queued",
      request: {
        channelId: "slack",
        accountId: "hana-slack",
        instanceId: "hana-slack",
        targetChatId: "C123",
        content: {
          type: "chat_action",
          actionId: "message.react",
          providerMessageId: "1784000000.000100",
          emoji: "👍",
          operation: "add",
        },
      },
    });
  });

  it("queues native Slack edit and delete without marking Omni/canonical state", async () => {
    seedNativeSlack();
    const { gateway, emitted, omniEditMessage, omniDeleteMessage } = await createGateway();

    await handleMessageEdit(gateway, {
      channel: "slack",
      accountId: "hana-slack",
      chatId: "C123",
      messageId: "1784000000.000100",
      canonicalMessageId: "cm_edit",
      text: "edited",
      replyTopic: "ravi.reply.edit",
    });
    await handleMessageDelete(gateway, {
      channel: "slack",
      accountId: "hana-slack",
      chatId: "C123",
      messageId: "1784000000.000100",
      canonicalMessageId: "cm_delete",
      replyTopic: "ravi.reply.delete",
    });

    expect(omniEditMessage).not.toHaveBeenCalled();
    expect(omniDeleteMessage).not.toHaveBeenCalled();
    expect(publishedJobs).toHaveLength(2);
    expect(publishedJobs[0]?.request.content).toMatchObject({
      actionId: "message.edit",
      providerMessageId: "1784000000.000100",
      text: "edited",
    });
    expect(publishedJobs[1]?.request.content).toMatchObject({
      actionId: "message.delete",
      providerMessageId: "1784000000.000100",
    });
    expect(emitted[0]?.[0]).toBe("ravi.reply.edit");
    expect(emitted[0]?.[1]).toMatchObject({
      success: true,
      queued: true,
      executionMode: "durable",
      messageId: "1784000000.000100",
    });
    expect(emitted[1]?.[0]).toBe("ravi.reply.delete");
    expect(emitted[1]?.[1]).toMatchObject({
      success: true,
      queued: true,
      executionMode: "durable",
      messageId: "1784000000.000100",
    });
  });

  it("preserves Omni edit and delete for WhatsApp", async () => {
    seedOmniWhatsApp();
    const { gateway, emitted, omniEditMessage, omniDeleteMessage } = await createGateway();

    await handleMessageEdit(gateway, {
      channel: "whatsapp",
      accountId: "main",
      chatId: "group:120363407390920496",
      messageId: "wamid-1",
      text: "edited",
      replyTopic: "ravi.reply.omni-edit",
    });
    await handleMessageDelete(gateway, {
      channel: "whatsapp",
      accountId: "main",
      chatId: "group:120363407390920496",
      messageId: "wamid-1",
      replyTopic: "ravi.reply.omni-delete",
    });

    expect(omniEditMessage).toHaveBeenCalledWith(OMNI_UUID, "120363407390920496@g.us", "wamid-1", "edited");
    expect(omniDeleteMessage).toHaveBeenCalledWith(OMNI_UUID, "120363407390920496@g.us", "wamid-1");
    expect(publishedJobs).toHaveLength(0);
    expect(emitted[0]?.[1]).toMatchObject({ success: true, messageId: "wamid-1" });
    expect(emitted[1]?.[1]).toMatchObject({ success: true, messageId: "wamid-1" });
  });

  it("fails Slack stickers honestly without calling Omni", async () => {
    seedNativeSlack();
    const { gateway, emitted, omniSendSticker } = await createGateway();

    await handleSticker(gateway, {
      channel: "slack",
      accountId: "hana-slack",
      chatId: "C123",
      stickerId: "wave",
      label: "Wave",
      filePath: "/tmp/wave.webp",
      mimeType: "image/webp",
      filename: "wave.webp",
      replyTopic: "ravi.reply.sticker",
    });

    expect(omniSendSticker).not.toHaveBeenCalled();
    expect(emitted).toEqual([
      ["ravi.reply.sticker", { success: false, error: "Slack does not support Ravi stickers" }],
    ]);
  });
});

describe("Gateway stored Slack approval finalization", () => {
  const requestId = "approval-finalization-fixture";
  function seedApproval(grant = false) {
    const now = Date.now();
    createApprovalRequest({
      id: requestId,
      type: "plan",
      channel: "slack",
      accountId: "stored-account",
      chatId: "C_STORED",
      messageId: "legacy_1",
      ...(grant
        ? {
            grant: {
              capability: { permission: "use", objectType: "tool", objectId: "Bash" },
              targets: { agentId: "dev", chatId: "C_STORED", chatTags: [] },
              adminUserIds: ["U_OWNER"],
              allowed: ["exact"] as const,
              scopes: ["contact"] as const,
            },
          }
        : {}),
      createdAt: now,
      expiresAt: now + 60_000,
    });
    recordApprovalDeliveries(requestId, [
      {
        userId: "U_OWNER",
        kind: "dm",
        chatId: "D_STORED",
        messageId: "dm_stored_1",
        createdAt: now,
      },
    ]);
    return now;
  }
  async function finalize(gateway: unknown, payload: Record<string, unknown>) {
    await (
      gateway as { handleApprovalFinalizationEvent(input: Record<string, unknown>): Promise<void> }
    ).handleApprovalFinalizationEvent({ ...payload, replyTopic: "ravi._reply.approval-fixture" });
  }

  it("reconstructs terminal card content and destination from the stored approval, ignoring payload claims", async () => {
    const now = seedApproval();
    claimApprovalDecision({ id: requestId, decision: "approved", decidedBy: "U_OWNER", now });
    const update = spyOn(slackTextSend, "updateSlackText").mockResolvedValue({
      transport: "slack-native",
      provider: "slack",
      success: true,
      status: "updated",
      messageId: "dm_stored_1",
      raw: {},
    });
    try {
      const { gateway, emitted } = await createGateway();
      await finalize(gateway, {
        requestId,
        messageId: "dm_stored_1",
        accountId: "evil-account",
        chatId: "C_OTHER",
        text: "injected-text",
        blocks: [{ type: "actions" }],
      });
      expect(update).toHaveBeenCalledTimes(1);
      const [message, dependencies] = update.mock.calls[0]!;
      expect(message).toMatchObject({ accountId: "stored-account", chatId: "D_STORED", messageId: "dm_stored_1" });
      expect(message.text).toContain("Approved");
      expect(JSON.stringify(message)).not.toContain("injected-text");
      expect(JSON.stringify(message.blocks)).not.toContain('"type":"actions"');
      expect(dependencies).toEqual({ authority: { kind: "internal-service", service: "approval-delivery" } });
      expect(emitted).toEqual([["ravi._reply.approval-fixture", { success: true }]]);
    } finally {
      update.mockRestore();
    }
  });

  it("does not send pending, unknown or forged delivery targets", async () => {
    const now = seedApproval();
    const update = spyOn(slackTextSend, "updateSlackText");
    try {
      const { gateway, emitted } = await createGateway();
      await finalize(gateway, { requestId, messageId: "dm_stored_1" });
      claimApprovalDecision({ id: requestId, decision: "approved", decidedBy: "U_OWNER", now });
      await finalize(gateway, { requestId, messageId: "forged_message" });
      await finalize(gateway, { requestId: "missing-request", messageId: "dm_stored_1" });
      await finalize(gateway, { requestId, messageId: 17 });
      expect(update).not.toHaveBeenCalled();
      expect(emitted).toHaveLength(4);
      for (const [, result] of emitted)
        expect(result).toEqual({ success: false, error: "Approval finalization failed." });
    } finally {
      update.mockRestore();
    }
  });

  it("waits for the executor result and preserves the granted capability and scope on the final DM", async () => {
    const now = seedApproval(true);
    claimApprovalDecision({
      id: requestId,
      decision: "approved",
      decidedBy: "U_OWNER",
      grantIntent: "exact",
      grantScope: "contact",
      now,
    });
    const update = spyOn(slackTextSend, "updateSlackText").mockResolvedValue({
      transport: "slack-native",
      provider: "slack",
      success: true,
      status: "updated",
      messageId: "dm_stored_1",
      raw: {},
    });
    try {
      const { gateway, emitted } = await createGateway();
      await finalize(gateway, { requestId, messageId: "dm_stored_1" });
      expect(update).not.toHaveBeenCalled();
      expect(emitted[0]?.[1]).toMatchObject({ success: false });
      recordApprovalGrantOutcome(requestId, "applied");
      await finalize(gateway, { requestId, messageId: "dm_stored_1" });
      expect(update.mock.calls[0]?.[0].text).toContain("Granted use:tool:Bash");
      expect(update.mock.calls[0]?.[0].text).toContain("contact");
      expect(emitted[1]?.[1]).toEqual({ success: true });
    } finally {
      update.mockRestore();
    }
  });

  it("renders a timed-out DM card from stored expiration", async () => {
    const now = seedApproval();
    expireApprovalRequest(requestId, now + 60_001);
    const update = spyOn(slackTextSend, "updateSlackText").mockResolvedValue({
      transport: "slack-native",
      provider: "slack",
      success: true,
      status: "updated",
      messageId: "dm_stored_1",
      raw: {},
    });
    try {
      const { gateway } = await createGateway();
      await finalize(gateway, { requestId, messageId: "dm_stored_1" });
      expect(update.mock.calls[0]?.[0].text).toContain("Expired");
    } finally {
      update.mockRestore();
    }
  });
});

type MediaSendTestRequest = {
  channel: string;
  accountId: string;
  chatId: string;
  filePath: string;
  mimetype: string;
  type: "image" | "video" | "audio" | "document";
  filename: string;
  caption?: string;
  voiceNote?: boolean;
};

async function handleMediaSend(gateway: unknown, data: MediaSendTestRequest): Promise<void> {
  await (gateway as { handleMediaSendEvent(data: MediaSendTestRequest): Promise<void> }).handleMediaSendEvent(data);
}

describe("Gateway media producers route by the account's owner", () => {
  const CHAT = "5511900000001@s.whatsapp.net";
  const target = { channel: "whatsapp", accountId: "main", instanceId: OMNI_UUID, chatId: CHAT };
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function registerWhatsAppAccount(mode?: "active" | "shadow") {
    dbUpsertInstance({ name: "main", instanceId: OMNI_UUID, channel: "whatsapp" });
    if (mode) dbUpsertChannel({ name: "main", provider: "whatsapp", mode });
    configStore.refresh();
  }

  /** A real file outside the Ravi state directory, like the runtime's generated media in the temporary directory. */
  function generatedFile(name: string, bytes: string): string {
    const dir = mkdtempSync(join(tmpdir(), "gateway-media-producers-"));
    tempDirs.push(dir);
    const path = join(dir, name);
    writeFileSync(path, bytes);
    return path;
  }

  function stagedFiles(): string[] {
    const root = join(process.env.RAVI_STATE_DIR as string, "channels", "outbound-media");
    return existsSync(root) ? readdirSync(root) : [];
  }

  function mediaResponse(filePath: string, extra: Record<string, unknown> = {}): ResponseMessage {
    return {
      _emitId: "emit-media-native",
      response: "pronto",
      content: [
        {
          type: "media",
          media: {
            type: "image",
            filePath,
            filename: "generated.png",
            mimeType: "image/png",
            source: "runtime.generated_media",
            idempotencyKey: "runtime.generated_media:session:item:native",
            ...extra,
          },
        },
        { type: "text", text: "pronto" },
      ],
      target,
    } as ResponseMessage;
  }

  it("response media for an active native account becomes a media job and never calls the Omni", async () => {
    registerWhatsAppAccount("active");
    const file = generatedFile("generated.png", "PNG-BYTES");
    const { gateway, emitted, omniSendMedia } = await createGateway();

    await handleResponse(gateway, "main-whatsapp-native-media", mediaResponse(file));

    expect(omniSendMedia).not.toHaveBeenCalled();
    const mediaJobs = publishedJobs.filter((job) => job.request.content.type === "media");
    expect(mediaJobs).toHaveLength(1);
    const content = mediaJobs[0]!.request.content;
    if (content.type !== "media") throw new Error("not media");
    expect(content.media).toMatchObject({ kind: "image", filename: "generated.png", mimeType: "image/png" });
    expect(mediaJobs[0]!.request).toMatchObject({
      channelId: "whatsapp",
      accountId: "main",
      targetChatId: CHAT,
      idempotencyKey: "runtime.generated_media:session:item:native",
    });
    // The text part still goes through the same stream.
    expect(publishedJobs.some((job) => job.request.content.type === "text")).toBe(true);
    expect(emitted.find((entry) => entry[1].contentType === "media")?.[1]).toMatchObject({
      status: "queued",
      reason: "native_channel_outbound",
    });
  });

  it("a native line with no Omni instance: the media of a channel-backend turn reaches the line's sendMedia in the chat it came from", async () => {
    // Fake ids only (public repo). A native direct message's turn: the runtime defers its text to the channel backend
    // (empty `response`) and emits only the generated media, to the target the native dispatch put in the prompt.
    const LID = "100000000000005@lid";
    dbUpsertChannel({ name: "main", provider: "whatsapp", mode: "active" });
    configStore.refresh();
    const file = generatedFile("generated.png", "PNG-BACKEND-TURN");
    const { gateway } = await createGateway();

    await handleResponse(gateway, "native-agent-dm-000005", {
      _emitId: "media-backend-turn",
      response: "",
      content: [
        {
          type: "media",
          media: {
            type: "image",
            filePath: file,
            filename: "generated.png",
            mimeType: "image/png",
            source: "runtime.generated_media",
            idempotencyKey: "runtime.generated_media:session:item:backend-turn",
          },
        },
      ],
      target: { channel: "whatsapp", accountId: "main", chatId: LID },
    } as ResponseMessage);

    const mediaJobs = publishedJobs.filter((job) => job.request.content.type === "media");
    expect(mediaJobs).toHaveLength(1);
    expect(publishedJobs.filter((job) => job.request.content.type === "text")).toHaveLength(0);

    const stateDir = process.env.RAVI_STATE_DIR as string;
    const args = sidecarArgsFor(stateDir, "main");
    const fake = new FakeWhatsAppTransport({ now: () => 2_000, mediaDir: args[args.indexOf("--media-dir") + 1]! });
    const runtime = (await createWhatsAppNativeChannelDriver({ createTransport: () => fake, stateDir }).createRuntime({
      channel: { name: "main", provider: "whatsapp" },
      host: {
        ingress: async () => {
          throw new Error("unused");
        },
        interrupt: async () => {
          throw new Error("unused");
        },
        readback: async () => {
          throw new Error("unused");
        },
        registerOutputSink: () => () => {},
        registerRuntimeEventSink: () => () => {},
      },
    })) as NativeChannelDriverRuntime;
    await runtime.start();
    try {
      const result = await processChannelOutboundJobAndCleanUp(mediaJobs[0]!, {
        deliveries: [],
        mediaDeliveries: [runtime.media!],
        persistDelivery: false,
        outboundMediaRoot: join(stateDir, "channels", "outbound-media"),
        flushNats: async () => {},
        emitEvent: (async () => {}) as never,
        recordDeliveryTrace: () => null,
        knowledgeGuard: () => null,
      });
      expect(result).toMatchObject({ status: "delivered" });
      const sent = fake.sent.filter((entry) => entry.op === "sendMedia");
      expect(sent).toHaveLength(1);
      expect(sent[0]!.args).toMatchObject({ to: LID, kind: "image", mimeType: "image/png" });
    } finally {
      await runtime.stop();
    }
  });

  it("copies the generated file into the outbound area BEFORE deleting it", async () => {
    registerWhatsAppAccount("active");
    const file = generatedFile("generated.png", "PNG-BYTES-COPY");
    const { gateway } = await createGateway();

    await handleResponse(gateway, "main-whatsapp-native-media", mediaResponse(file));

    // The runtime's original is gone, and the staged copy has the same bytes.
    expect(existsSync(file)).toBe(false);
    const staged = stagedFiles();
    expect(staged).toHaveLength(1);
    expect(
      readFileSync(join(process.env.RAVI_STATE_DIR as string, "channels", "outbound-media", staged[0]!), "utf8"),
    ).toBe("PNG-BYTES-COPY");
  });

  it("keeps a file the agent produced elsewhere (only runtime-generated media is deleted)", async () => {
    registerWhatsAppAccount("active");
    const file = generatedFile("mine.png", "MINE");
    const { gateway } = await createGateway();

    await handleResponse(
      gateway,
      "main-whatsapp-native-media",
      mediaResponse(file, { source: "agent", idempotencyKey: "agent-media-key" }),
    );

    expect(existsSync(file)).toBe(true);
    expect(publishedJobs.filter((job) => job.request.content.type === "media")).toHaveLength(1);
  });

  it("a redelivered response is one message: the second attempt publishes nothing and says duplicate", async () => {
    registerWhatsAppAccount("active");
    const file = generatedFile("generated.png", "PNG-BYTES");
    const { gateway, emitted } = await createGateway();
    const response = mediaResponse(file);

    await handleResponse(gateway, "main-whatsapp-native-media", response);
    emitted.length = 0;
    await handleResponse(gateway, "main-whatsapp-native-media", response);

    expect(publishedJobs.filter((job) => job.request.content.type === "media")).toHaveLength(1);
    expect(emitted.find((entry) => entry[1].contentType === "media")?.[1]).toMatchObject({
      status: "dropped",
      reason: "duplicate_media",
    });
  });

  it("warns on the delivery event that the caption of an audio response is ignored", async () => {
    registerWhatsAppAccount("active");
    const file = generatedFile("nota.ogg", "OGG");
    const { gateway, emitted } = await createGateway();

    await handleResponse(
      gateway,
      "main-whatsapp-native-media",
      mediaResponse(file, {
        type: "audio",
        filename: "nota.ogg",
        mimeType: "audio/ogg",
        caption: "olha",
        voiceNote: true,
        idempotencyKey: "audio-key",
      }),
    );

    const media = emitted.find((entry) => entry[1].contentType === "media")?.[1];
    expect(media).toMatchObject({ status: "queued" });
    expect(String(media?.warning)).toContain("caption");
  });

  it("refuses a file from the Ravi state directory: nothing published, a final failure is emitted", async () => {
    registerWhatsAppAccount("active");
    const dir = join(process.env.RAVI_STATE_DIR as string, "gateway-guard");
    mkdirSync(dir, { recursive: true });
    const secret = join(dir, "device.db");
    writeFileSync(secret, "SECRET");
    const { gateway, emitted } = await createGateway();

    await handleResponse(gateway, "main-whatsapp-native-media", mediaResponse(secret));

    expect(publishedJobs.filter((job) => job.request.content.type === "media")).toHaveLength(0);
    expect(stagedFiles()).toHaveLength(0);
    expect(emitted.find((entry) => entry[1].contentType === "media")?.[1]).toMatchObject({
      status: "failed",
      reason: "send_error",
    });
    expect(String(emitted.find((entry) => entry[1].contentType === "media")?.[1].error)).toContain("state directory");
    // The refused file is not the runtime's to delete either.
    expect(existsSync(secret)).toBe(true);
  });

  it("a shadow account keeps the response media on the Omni, with the same arguments as before", async () => {
    registerWhatsAppAccount("shadow");
    const file = generatedFile("generated.png", "PNG");
    const { gateway, omniSendMedia } = await createGateway();

    await handleResponse(gateway, "main-whatsapp-native-media", mediaResponse(file));

    expect(publishedJobs.filter((job) => job.request.content.type === "media")).toHaveLength(0);
    expect(omniSendMedia).toHaveBeenCalledWith(OMNI_UUID, CHAT, file, "image", "generated.png", undefined, undefined);
  });

  it("the ravi.media.send event is no longer discarded for an active native account", async () => {
    registerWhatsAppAccount("active");
    const file = generatedFile("foto.png", "PNG-EVENT");
    const { gateway, omniSendMedia } = await createGateway();

    await handleMediaSend(gateway, {
      channel: "whatsapp",
      accountId: "main",
      chatId: CHAT,
      filePath: file,
      mimetype: "image/png",
      type: "image",
      filename: "foto.png",
      caption: "segue",
    });

    expect(omniSendMedia).not.toHaveBeenCalled();
    expect(publishedJobs).toHaveLength(1);
    const content = publishedJobs[0]!.request.content;
    if (content.type !== "media") throw new Error("not media");
    expect(content.media).toMatchObject({ kind: "image", filename: "foto.png", caption: "segue" });
    expect(publishedJobs[0]!.request).toMatchObject({ accountId: "main", targetChatId: CHAT });
    // The event's file is the sender's: it is still there.
    expect(existsSync(file)).toBe(true);
  });

  it("the ravi.media.send event for a shadow account stays on the Omni", async () => {
    registerWhatsAppAccount("shadow");
    const file = generatedFile("foto.png", "PNG-EVENT");
    const { gateway, omniSendMedia } = await createGateway();

    await handleMediaSend(gateway, {
      channel: "whatsapp",
      accountId: "main",
      chatId: CHAT,
      filePath: file,
      mimetype: "image/png",
      type: "image",
      filename: "foto.png",
    });

    expect(publishedJobs).toHaveLength(0);
    expect(omniSendMedia).toHaveBeenCalledWith(OMNI_UUID, CHAT, file, "image", "foto.png", undefined, undefined);
  });

  it("the ravi.media.send event refuses a file from the state directory", async () => {
    registerWhatsAppAccount("active");
    const dir = join(process.env.RAVI_STATE_DIR as string, "gateway-guard-event");
    mkdirSync(dir, { recursive: true });
    const secret = join(dir, "credentials.json");
    writeFileSync(secret, "{}");
    const { gateway } = await createGateway();

    await handleMediaSend(gateway, {
      channel: "whatsapp",
      accountId: "main",
      chatId: CHAT,
      filePath: secret,
      mimetype: "application/json",
      type: "document",
      filename: "credentials.json",
    });

    expect(publishedJobs).toHaveLength(0);
    expect(stagedFiles()).toHaveLength(0);
  });
});

describe("Gateway sticker producer routes by the account's owner", () => {
  const CHAT = "5511900000001@s.whatsapp.net";
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function registerWhatsAppAccount(mode?: "active" | "shadow") {
    dbUpsertInstance({ name: "main", instanceId: OMNI_UUID, channel: "whatsapp" });
    if (mode) dbUpsertChannel({ name: "main", provider: "whatsapp", mode });
    configStore.refresh();
  }

  /** A sticker file outside the Ravi state directory, like a catalog entry the operator keeps in a folder of their own. */
  function stickerFile(name: string, bytes: Buffer = tinyWebp()): string {
    const dir = mkdtempSync(join(tmpdir(), "gateway-sticker-producers-"));
    tempDirs.push(dir);
    const path = join(dir, name);
    writeFileSync(path, bytes);
    return path;
  }

  function stagedFiles(): string[] {
    const root = join(process.env.RAVI_STATE_DIR as string, "channels", "outbound-media");
    return existsSync(root) ? readdirSync(root) : [];
  }

  function stickerEvent(filePath: string, extra: Record<string, unknown> = {}): StickerTestRequest {
    return {
      channel: "whatsapp",
      accountId: "main",
      chatId: CHAT,
      stickerId: "wave",
      label: "Wave",
      filePath,
      mimeType: "image/webp",
      filename: "wave.webp",
      ...extra,
    } as StickerTestRequest;
  }

  // GOLDEN: the first three tests describe what the original code does for every account that is NOT owned by an
  // active native channel. They pass on the code before this change (checked against origin/dev), and must keep passing.
  it("an Omni account sends the sticker with the same arguments as before", async () => {
    registerWhatsAppAccount();
    const file = stickerFile("wave.webp");
    const { gateway, omniSendSticker, omniSendMedia, emitted } = await createGateway();

    await handleSticker(gateway, stickerEvent(file, { replyTopic: "ravi.reply.sticker" }));

    expect(omniSendSticker).toHaveBeenCalledTimes(1);
    expect(omniSendSticker).toHaveBeenCalledWith(OMNI_UUID, CHAT, file);
    expect(omniSendMedia).not.toHaveBeenCalled();
    expect(publishedJobs).toHaveLength(0);
    expect(emitted).toEqual([["ravi.reply.sticker", { success: true, messageId: "omni-sticker-1" }]]);
  });

  it("a shadow account keeps the sticker on the Omni, with the same arguments as before", async () => {
    registerWhatsAppAccount("shadow");
    const file = stickerFile("wave.webp");
    const { gateway, omniSendSticker } = await createGateway();

    await handleSticker(gateway, stickerEvent(file));

    expect(publishedJobs).toHaveLength(0);
    expect(omniSendSticker).toHaveBeenCalledTimes(1);
    expect(omniSendSticker).toHaveBeenCalledWith(OMNI_UUID, CHAT, file);
  });

  it("a group chat id is normalized for the Omni exactly as before", async () => {
    registerWhatsAppAccount();
    const file = stickerFile("wave.webp");
    const { gateway, omniSendSticker } = await createGateway();

    await handleSticker(gateway, stickerEvent(file, { chatId: "group:120363407390920496" }));

    expect(omniSendSticker).toHaveBeenCalledWith(OMNI_UUID, "120363407390920496@g.us", file);
  });

  it("an active native account queues a sticker job and never calls the Omni", async () => {
    registerWhatsAppAccount("active");
    const file = stickerFile("wave.webp", tinyWebp(200));
    const { gateway, omniSendSticker, omniSendMedia, emitted } = await createGateway();

    await handleSticker(
      gateway,
      stickerEvent(file, { replyTopic: "ravi.reply.sticker", mimeType: "application/octet-stream" }),
    );

    expect(omniSendSticker).not.toHaveBeenCalled();
    expect(omniSendMedia).not.toHaveBeenCalled();
    expect(publishedJobs).toHaveLength(1);
    const job = publishedJobs[0]!;
    expect(job.request).toMatchObject({ channelId: "whatsapp", accountId: "main", targetChatId: CHAT });
    const content = job.request.content;
    if (content.type !== "media") throw new Error("not media");
    // Whatever mime type the catalog stored, a sticker travels as the WebP image it is checked to be.
    expect(content.media).toMatchObject({ kind: "sticker", filename: "wave.webp", mimeType: "image/webp", size: 200 });
    expect(content.media.caption).toBeUndefined();
    expect(emitted).toEqual([["ravi.reply.sticker", { success: true, queued: true, jobId: job.jobId }]]);
    // The sticker is the catalog's: it stays where it is. A copy sits in the outbound area for the runner.
    expect(existsSync(file)).toBe(true);
    expect(stagedFiles()).toHaveLength(1);
  });

  it("a sticker event with no reply topic is no longer dropped for an active native account", async () => {
    registerWhatsAppAccount("active");
    const file = stickerFile("wave.webp");
    const { gateway } = await createGateway();

    await handleSticker(gateway, stickerEvent(file));

    expect(publishedJobs).toHaveLength(1);
  });

  it("refuses a file that is not a WebP image, before copying it, and says so on the reply topic", async () => {
    registerWhatsAppAccount("active");
    const png = stickerFile("wave.webp", Buffer.from("\x89PNG\r\n\x1a\n-----------"));
    const { gateway, emitted, omniSendSticker } = await createGateway();

    await handleSticker(gateway, stickerEvent(png, { replyTopic: "ravi.reply.sticker" }));

    expect(publishedJobs).toHaveLength(0);
    expect(stagedFiles()).toHaveLength(0);
    expect(omniSendSticker).not.toHaveBeenCalled();
    expect(emitted).toEqual([
      ["ravi.reply.sticker", { success: false, error: "the sticker must be a WebP image (convert it to WebP first)" }],
    ]);
  });

  it("refuses a sticker over the limit with the driver's own words", async () => {
    registerWhatsAppAccount("active");
    const big = stickerFile("big.webp", tinyWebp(1024 * 1024 + 1));
    const { gateway, emitted } = await createGateway();

    await handleSticker(gateway, stickerEvent(big, { replyTopic: "ravi.reply.sticker" }));

    expect(publishedJobs).toHaveLength(0);
    expect(stagedFiles()).toHaveLength(0);
    expect(emitted).toEqual([
      ["ravi.reply.sticker", { success: false, error: "the sticker is larger than 1048576 bytes" }],
    ]);
  });

  it("refuses a sticker from the Ravi state directory", async () => {
    registerWhatsAppAccount("active");
    const dir = join(process.env.RAVI_STATE_DIR as string, "gateway-guard-sticker");
    mkdirSync(dir, { recursive: true });
    const inside = join(dir, "wave.webp");
    writeFileSync(inside, tinyWebp());
    const { gateway, emitted } = await createGateway();

    await handleSticker(gateway, stickerEvent(inside, { replyTopic: "ravi.reply.sticker" }));

    expect(publishedJobs).toHaveLength(0);
    expect(stagedFiles()).toHaveLength(0);
    expect(String(emitted[0]?.[1].error)).toContain("state directory");
  });

  it("Slack still says it does not support stickers", async () => {
    seedNativeSlack();
    const { gateway, emitted } = await createGateway();

    await handleSticker(
      gateway,
      stickerEvent("/tmp/wave.webp", {
        channel: "slack",
        accountId: "hana-slack",
        chatId: "C123",
        replyTopic: "ravi.reply.sticker",
      }),
    );

    expect(publishedJobs).toHaveLength(0);
    expect(emitted).toEqual([
      ["ravi.reply.sticker", { success: false, error: "Slack does not support Ravi stickers" }],
    ]);
  });
});

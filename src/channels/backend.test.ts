import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  closeRouterDb,
  dbCreateAgent,
  dbGetChannelBackendIngressReceipt,
  dbGetChatMessage,
  dbGetSessionOutputAttachment,
  dbUpsertChat,
  dbUpsertChatMessage,
  getDb,
} from "../router/router-db.js";
import { closeSessionStore, getOrCreateSession } from "../router/sessions.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import {
  acceptChannelIngress,
  acceptResolvedChannelIngress,
  ingressFailureFrames,
  CHANNEL_BACKEND_PROTOCOL,
  CHANNEL_BACKEND_SCHEMA_VERSION,
  ChannelOutputSinkRegistry,
  resumePendingChannelIngressPublications,
  startChannelBackendPublicationReconciler,
  setChannelBackendPromptPublisherForTests,
  type ChannelBackendPromptPublisher,
  type ChannelIngressRequest,
  type ChannelOutputEnvelope,
  type ResolvedChannelIngressRequest,
} from "./backend.js";
import {
  CHANNEL_RUNTIME_EVENTS_PROTOCOL,
  CHANNEL_RUNTIME_EVENTS_SCHEMA_VERSION,
  ChannelRuntimeEventSinkRegistry,
  projectChannelRuntimeEvent,
  readChannelRuntime,
  type KnownChannelRuntimeEvent,
} from "./runtime-events.js";
import {
  CHANNEL_OUTPUT_HANDOFF_CAPABILITY,
  ChannelOutputHandoffError,
  createChannelOutputHandoffIdentity,
  type ChannelOutputEmissionContext,
} from "./output-handoff.js";
import {
  buildNativeIngressRequest,
  NeutralInboundDispatcher,
  directMessagePorts,
} from "./whatsapp/neutral-dispatcher.js";
import type { WhatsAppInboundDispatchInput } from "./whatsapp/inbound.js";
import { recordInboundLedger } from "./whatsapp/semantics/inbound-ledger.js";
import { createWhatsAppNativeChannelDriver } from "./whatsapp/driver.js";
import { FakeWhatsAppTransport } from "./whatsapp/transport/fake.js";
import { createNativeChannelDriverHostLease } from "./native/host.js";
import type { NativeChannelDriverRuntime } from "./native/driver.js";
import { processChannelOutboundJob } from "./outbound-consumer.js";
import type { ChannelOutboundJob } from "./outbound-stream.js";
import { formatInboundContent, processInboundMedia } from "./whatsapp/semantics/inbound-media.js";
import { logger } from "../utils/logger.js";

let stateDir: string | null = null;

beforeEach(async () => {
  stateDir = await createIsolatedRaviState("ravi-channel-backend-");
  dbCreateAgent({
    id: "agent-a",
    name: "Agent A",
    cwd: "/tmp/ravi-channel-agent-a",
  });
});

afterEach(async () => {
  setChannelBackendPromptPublisherForTests();
  await cleanupIsolatedRaviState(stateDir);
  stateDir = null;
});

describe("channel backend ingress", () => {
  it("persists canonical local ids and publishes one content-bearing prompt", async () => {
    const published: Array<{
      sessionName: string;
      payload: Record<string, unknown>;
      messageId?: string;
    }> = [];
    setChannelBackendPromptPublisherForTests(async (sessionName, payload, options) => {
      published.push({ sessionName, payload, messageId: options?.messageId });
    });

    const result = await acceptChannelIngress(request());

    expect(result).toMatchObject({
      disposition: "accepted",
      requestId: "request-a",
      binding: {
        channelInstanceId: "channel-instance-a",
        agentId: "agent-a",
      },
    });
    expect(result.binding?.chatId).toMatch(/^chat_[0-9a-f]{24}$/);
    expect(result.binding?.messageId).toMatch(/^cm_[0-9a-f]{24}$/);
    expect(result.binding?.sessionId).toMatch(/^channel-[0-9a-f]{24}$/);
    expect(result.binding?.turnId).toMatch(/^turn_[0-9a-f]{24}$/);

    const receipt = dbGetChannelBackendIngressReceipt("channel-instance-a", "idempotency-a");
    expect(receipt).toMatchObject({
      state: "published",
      chatId: result.binding?.chatId,
      messageId: result.binding?.messageId,
      sessionName: result.binding?.sessionId,
      turnId: result.binding?.turnId,
    });
    expect(dbGetChatMessage(result.binding!.messageId)?.content).toEqual({
      blocks: [{ type: "text", text: "fixture input" }],
    });
    expect(dbGetSessionOutputAttachment(receipt!.sessionKey)).toMatchObject({
      chatId: result.binding?.chatId,
      sessionKey: receipt!.sessionKey,
      attachedReason: "channel_backend",
    });
    expect(published).toHaveLength(1);
    expect(published[0]).toMatchObject({
      sessionName: result.binding?.sessionId,
      messageId: receipt?.id,
      payload: {
        prompt: "fixture input",
        _channelBackend: {
          ingressRequestId: "request-a",
          binding: result.binding,
          target: {
            channelKind: "custom",
            connectionId: "connection-a",
            conversationId: "external-conversation-a",
          },
        },
      },
    });
  });

  it("carries an accepted binding into runtime lifecycle readback", async () => {
    setChannelBackendPromptPublisherForTests(mock(async () => {}));
    const result = await acceptChannelIngress(request());
    if (!result.binding) throw new Error("accepted ingress did not return a binding");

    const target = {
      channelKind: "custom",
      connectionId: "connection-a",
      conversationId: "external-conversation-a",
    };
    const events: KnownChannelRuntimeEvent[] = [];
    const sinks = new ChannelRuntimeEventSinkRegistry();
    const unregister = sinks.register(target, {
      async emit(event) {
        events.push(event);
      },
    });

    try {
      await projectChannelRuntimeEvent({
        metadata: {
          protocol: CHANNEL_BACKEND_PROTOCOL,
          schemaVersion: CHANNEL_BACKEND_SCHEMA_VERSION,
          ingressRequestId: result.requestId,
          correlationId: result.requestId,
          binding: result.binding,
          target,
        },
        event: { type: "text.delta", text: "Hello" },
        occurredAt: Date.parse("2026-07-24T18:00:01.000Z"),
        sinks,
      });
      await projectChannelRuntimeEvent({
        metadata: {
          protocol: CHANNEL_BACKEND_PROTOCOL,
          schemaVersion: CHANNEL_BACKEND_SCHEMA_VERSION,
          ingressRequestId: result.requestId,
          correlationId: result.requestId,
          binding: result.binding,
          target,
        },
        event: {
          type: "assistant.message",
          text: "Still working.",
          metadata: {
            item: {
              id: "commentary-a",
              phase: "commentary",
            },
          },
        },
        occurredAt: Date.parse("2026-07-24T18:00:02.000Z"),
        sinks,
      });
    } finally {
      unregister();
    }

    expect(events.map(({ kind }) => kind)).toEqual([
      "turn.state_changed",
      "turn.assistant_delta",
      "turn.assistant_message",
    ]);
    expect(events.at(-1)).toMatchObject({
      payload: {
        phase: "commentary",
        content: [{ type: "text", text: "Still working." }],
      },
    });
    expect(
      readChannelRuntime({
        protocol: CHANNEL_RUNTIME_EVENTS_PROTOCOL,
        schemaVersion: CHANNEL_RUNTIME_EVENTS_SCHEMA_VERSION,
        requestId: "runtime-readback-a",
        binding: result.binding,
      }),
    ).toMatchObject({
      binding: result.binding,
      state: "running",
      lastSequence: 3,
    });
  });

  it("returns one stable binding across retries and process restarts", async () => {
    const publisher = mock(async () => {});
    setChannelBackendPromptPublisherForTests(publisher);

    const first = await acceptChannelIngress(request());
    closeSessionStore();
    closeRouterDb();
    const duplicate = await acceptChannelIngress(
      request({
        requestId: "request-retry",
        receivedAt: "2026-07-24T18:00:05.000Z",
      }),
    );

    expect(duplicate.disposition).toBe("duplicate");
    expect(duplicate.requestId).toBe("request-retry");
    expect(duplicate.binding).toEqual(first.binding);
    expect(publisher).toHaveBeenCalledTimes(1);
  });

  it("fails closed when an idempotency key is reused with different content", async () => {
    const publisher = mock(async () => {});
    setChannelBackendPromptPublisherForTests(publisher);

    await acceptChannelIngress(request());
    const conflict = await acceptChannelIngress(
      request({
        requestId: "request-conflict",
        content: [{ type: "text", text: "different" }],
      }),
    );

    expect(conflict).toMatchObject({
      disposition: "rejected",
      requestId: "request-conflict",
      error: {
        code: "IDEMPOTENCY_CONFLICT",
        category: "validation",
        retryable: false,
      },
    });
    expect(conflict.binding).toBeUndefined();
    expect(publisher).toHaveBeenCalledTimes(1);
  });

  it("keeps acceptance durable when publication is temporarily unavailable", async () => {
    let attempts = 0;
    const publisher: ChannelBackendPromptPublisher = async () => {
      attempts++;
      if (attempts === 1) throw new Error("nats unavailable");
    };
    setChannelBackendPromptPublisherForTests(publisher);

    const unavailable = await acceptChannelIngress(request());
    expect(unavailable).toMatchObject({
      disposition: "rejected",
      error: {
        code: "UNAVAILABLE",
        category: "availability",
        retryable: true,
      },
    });
    expect(dbGetChannelBackendIngressReceipt("channel-instance-a", "idempotency-a")).toMatchObject({
      state: "accepted",
    });

    const recovered = await acceptChannelIngress(
      request({
        requestId: "request-retry",
        receivedAt: "2026-07-24T18:00:05.000Z",
      }),
    );
    expect(recovered.disposition).toBe("duplicate");
    expect(recovered.binding).toBeDefined();
    expect(dbGetChannelBackendIngressReceipt("channel-instance-a", "idempotency-a")).toMatchObject({
      state: "published",
    });
    expect(attempts).toBe(2);
  });

  it("allows only one concurrent caller to publish the accepted message", async () => {
    let releasePublish!: () => void;
    const publishGate = new Promise<void>((resolve) => {
      releasePublish = resolve;
    });
    const publisher = mock(async () => {
      await publishGate;
    });
    setChannelBackendPromptPublisherForTests(publisher);

    const first = acceptChannelIngress(request());
    await waitUntil(() => publisher.mock.calls.length === 1);
    const duplicate = await acceptChannelIngress(
      request({
        requestId: "request-concurrent",
        receivedAt: "2026-07-24T18:00:05.000Z",
      }),
    );
    releasePublish();

    expect((await first).disposition).toBe("accepted");
    expect(duplicate.disposition).toBe("duplicate");
    expect(publisher).toHaveBeenCalledTimes(1);
  });

  it("reuses provider-normalized Chat, Message, Session, and prompt through resolved ingress", async () => {
    const publishPrompt = mock(
      async (_sessionName: string, _payload: Record<string, unknown>, _options?: { messageId?: string }) => {},
    );
    const resolved = resolvedRequest();

    const result = await acceptResolvedChannelIngress(resolved, { publishPrompt });
    const duplicate = await acceptResolvedChannelIngress(
      {
        ...resolved,
        request: {
          ...resolved.request,
          requestId: "resolved-request-retry",
        },
      },
      { publishPrompt },
    );

    expect(result).toMatchObject({
      disposition: "accepted",
      binding: {
        chatId: resolved.canonical.chatId,
        messageId: resolved.canonical.messageId,
        sessionId: resolved.session.name,
      },
    });
    expect(duplicate).toMatchObject({
      disposition: "duplicate",
      binding: result.binding,
    });
    expect(dbGetChatMessage(resolved.canonical.messageId)).toMatchObject({
      chatId: resolved.canonical.chatId,
      channel: "slack",
      instanceId: "channel-instance-a",
    });
    expect(dbGetChannelBackendIngressReceipt("channel-instance-a", "resolved-idempotency-a")).toMatchObject({
      state: "published",
      chatId: resolved.canonical.chatId,
      messageId: resolved.canonical.messageId,
      sessionKey: resolved.session.key,
      sessionName: resolved.session.name,
      prompt: resolved.prompt,
    });
    expect(publishPrompt).toHaveBeenCalledTimes(1);
    expect(publishPrompt.mock.calls[0]?.[1]).toMatchObject({
      ...resolved.prompt,
      _channelBackend: {
        binding: result.binding,
      },
    });
  });

  it("rejects a resolved session owned by another agent before saving a receipt", async () => {
    dbCreateAgent({ id: "agent-b", name: "Agent B", cwd: "/tmp/ravi-channel-agent-b" });
    const resolved = resolvedRequest();
    const publishPrompt = mock(
      async (_sessionName: string, _payload: Record<string, unknown>, _options?: { messageId?: string }) => {},
    );

    const rejected = await acceptResolvedChannelIngress(
      { ...resolved, request: { ...resolved.request, agentId: "agent-b" } },
      { publishPrompt },
    );

    expect(rejected).toMatchObject({
      disposition: "rejected",
      error: { code: "INVALID_REQUEST", retryable: false },
    });
    expect(dbGetChannelBackendIngressReceipt("channel-instance-a", "resolved-idempotency-a")).toBeNull();
    expect(publishPrompt).not.toHaveBeenCalled();

    // Once routing is corrected, the same message is accepted, not an
    // IDEMPOTENCY_CONFLICT left behind by the rejected attempt.
    const accepted = await acceptResolvedChannelIngress(resolved, { publishPrompt });
    expect(accepted).toMatchObject({ disposition: "accepted" });
    expect(publishPrompt).toHaveBeenCalledTimes(1);
  });

  it("resumes a durable resolved prompt after publication failure and process restart", async () => {
    const rejected = await acceptResolvedChannelIngress(resolvedRequest(), {
      publishPrompt: async () => {
        throw new Error("publisher unavailable");
      },
    });
    expect(rejected).toMatchObject({
      disposition: "rejected",
      error: {
        code: "UNAVAILABLE",
        retryable: true,
      },
    });
    expect(dbGetChannelBackendIngressReceipt("channel-instance-a", "resolved-idempotency-a")).toMatchObject({
      state: "accepted",
      prompt: {
        prompt: "normalized provider prompt",
      },
    });

    closeSessionStore();
    closeRouterDb();
    const publishPrompt = mock(
      async (_sessionName: string, _payload: Record<string, unknown>, _options?: { messageId?: string }) => {},
    );
    const resumed = await resumePendingChannelIngressPublications({ publishPrompt });

    expect(resumed).toEqual({
      scanned: 1,
      published: 1,
      busy: 0,
      failed: 0,
    });
    expect(publishPrompt).toHaveBeenCalledTimes(1);
    expect(publishPrompt.mock.calls[0]?.[1]).toMatchObject({
      prompt: "normalized provider prompt",
      _channelBackend: {
        target: {
          channelKind: "slack",
          connectionId: "connection-a",
          conversationId: "C123",
        },
      },
    });
    expect(dbGetChannelBackendIngressReceipt("channel-instance-a", "resolved-idempotency-a")).toMatchObject({
      state: "published",
    });
  });
});

describe("channel backend output sinks", () => {
  it("reports whether a validated envelope reached a registered local sink", async () => {
    const registry = new ChannelOutputSinkRegistry();
    const envelope = outputEnvelope();
    const emit = mock(async () => {});

    expect(await registry.tryEmit(envelope)).toBe(false);
    const unregister = registry.register(envelope.target, { emit });
    expect(await registry.tryEmit(envelope)).toBe(true);
    expect(emit).toHaveBeenCalledWith(envelope);

    unregister();
    expect(await registry.tryEmit(envelope)).toBe(false);
  });

  it("forwards the restriction through both entry points and rejects unknown capability before invocation", async () => {
    const registry = new ChannelOutputSinkRegistry();
    const envelope = outputEnvelope();
    const context = {
      capability: CHANNEL_OUTPUT_HANDOFF_CAPABILITY,
      expectedRequestFingerprint: "a".repeat(64),
    };
    const generic = mock(async () => {});
    const unregister = registry.register(envelope.target, { emit: generic });
    await expect(registry.emit(envelope, context)).rejects.toMatchObject({
      evidence: {
        disposition: "not_started",
        code: "UNSUPPORTED_CAPABILITY",
      },
    });
    await expect(registry.tryEmit(envelope, context)).rejects.toMatchObject({
      evidence: {
        disposition: "not_started",
        code: "UNSUPPORTED_CAPABILITY",
      },
    });
    expect(generic).not.toHaveBeenCalled();
    unregister();
    const restrictions: Array<ChannelOutputEmissionContext | undefined> = [];
    registry.register(envelope.target, {
      handoffCapability: CHANNEL_OUTPUT_HANDOFF_CAPABILITY,
      async emit(_output, restriction) {
        restrictions.push(restriction);
      },
    });
    await expect(registry.emit(envelope, context)).resolves.toBeUndefined();
    await expect(registry.tryEmit(envelope, context)).resolves.toBe(true);
    expect(restrictions).toEqual([context, context]);
  });

  it.each([
    ["without a restriction", "a".repeat(64), undefined],
    ["with a matching fingerprint", "a".repeat(64), "a".repeat(64)],
    ["with a mismatching fingerprint", "b".repeat(64), "a".repeat(64)],
  ] as const)(
    "preserves unfinished unknown evidence %s",
    async (_name, requestFingerprint, expectedRequestFingerprint) => {
      const registry = new ChannelOutputSinkRegistry();
      const envelope = outputEnvelope();
      const evidence = {
        capability: CHANNEL_OUTPUT_HANDOFF_CAPABILITY,
        schemaVersion: 1 as const,
        identity: createChannelOutputHandoffIdentity(envelope),
        idempotencyKey: envelope.outputId,
        requestFingerprint,
        disposition: "unknown" as const,
        operationFinished: false,
        code: "OUTCOME_UNKNOWN" as const,
      };
      const context =
        expectedRequestFingerprint === undefined
          ? undefined
          : {
              capability: CHANNEL_OUTPUT_HANDOFF_CAPABILITY,
              expectedRequestFingerprint,
            };
      const restrictions: Array<ChannelOutputEmissionContext | undefined> = [];
      registry.register(envelope.target, {
        handoffCapability: CHANNEL_OUTPUT_HANDOFF_CAPABILITY,
        async emit(_output, restriction) {
          restrictions.push(restriction);
          throw new ChannelOutputHandoffError(evidence);
        },
      });

      for (const method of ["emit", "tryEmit"] as const) {
        await expect(registry[method](envelope, context)).rejects.toHaveProperty("evidence", evidence);
      }
      expect(restrictions).toEqual([context, context]);
      expect(context?.expectedRequestFingerprint).toBe(expectedRequestFingerprint);
    },
  );

  it("normalizes a finished pre-save fingerprint mismatch to conflict", async () => {
    const registry = new ChannelOutputSinkRegistry();
    const envelope = outputEnvelope();
    const evidence = {
      capability: CHANNEL_OUTPUT_HANDOFF_CAPABILITY,
      schemaVersion: 1 as const,
      identity: createChannelOutputHandoffIdentity(envelope),
      idempotencyKey: envelope.outputId,
      requestFingerprint: "b".repeat(64),
      disposition: "finished_pre_save_missing" as const,
      operationFinished: true as const,
      code: "SQLITE_BUSY" as const,
    };
    const context = {
      capability: CHANNEL_OUTPUT_HANDOFF_CAPABILITY,
      expectedRequestFingerprint: "a".repeat(64),
    };
    registry.register(envelope.target, {
      handoffCapability: CHANNEL_OUTPUT_HANDOFF_CAPABILITY,
      async emit() {
        throw new ChannelOutputHandoffError(evidence);
      },
    });

    for (const method of ["emit", "tryEmit"] as const) {
      await expect(registry[method](envelope, context)).rejects.toHaveProperty("evidence", {
        ...evidence,
        disposition: "conflict",
        code: "REQUEST_FINGERPRINT_CONFLICT",
      });
    }
    expect(context.expectedRequestFingerprint).toBe("a".repeat(64));
  });
});

function request(overrides: Partial<ChannelIngressRequest> = {}): ChannelIngressRequest {
  return {
    protocol: CHANNEL_BACKEND_PROTOCOL,
    schemaVersion: CHANNEL_BACKEND_SCHEMA_VERSION,
    requestId: "request-a",
    idempotencyKey: "idempotency-a",
    localActorId: "actor-a",
    channelInstanceId: "channel-instance-a",
    agentId: "agent-a",
    external: {
      channelKind: "custom",
      connectionId: "connection-a",
      conversationId: "external-conversation-a",
      senderId: "external-sender-a",
      messageId: "external-message-a",
    },
    content: [{ type: "text", text: "fixture input" }],
    receivedAt: "2026-07-24T18:00:00.000Z",
    ...overrides,
  };
}

function resolvedRequest(): ResolvedChannelIngressRequest {
  const chat = dbUpsertChat({
    channel: "slack",
    instanceId: "channel-instance-a",
    platformChatId: "C123",
    chatType: "group",
    seenAt: Date.parse("2026-07-24T18:00:00.000Z"),
  });
  const message = dbUpsertChatMessage({
    chatId: chat.id,
    channel: "slack",
    instanceId: "channel-instance-a",
    providerMessageId: "1713000000.000100",
    rawChatId: "C123",
    rawSenderId: "U123",
    normalizedSenderId: "U123",
    actorType: "unknown",
    content: {
      type: "text",
      text: "fixture input",
    },
    providerTimestamp: Date.parse("2026-07-24T18:00:00.000Z"),
    ingestedAt: Date.parse("2026-07-24T18:00:00.000Z"),
  });
  const session = getOrCreateSession(
    "agent:agent-a:slack:channel-instance-a:group:C123",
    "agent-a",
    "/tmp/ravi-channel-agent-a",
    {
      name: "resolved-session-a",
      channel: "slack",
      accountId: "connection-a",
      chatType: "group",
      lastChannel: "slack",
      lastAccountId: "connection-a",
      lastTo: "C123",
    },
  );
  return {
    request: request({
      requestId: "resolved-request-a",
      idempotencyKey: "resolved-idempotency-a",
      external: {
        channelKind: "slack",
        connectionId: "connection-a",
        conversationId: "C123",
        senderId: "U123",
        messageId: "1713000000.000100",
      },
    }),
    canonical: {
      chatId: chat.id,
      messageId: message.canonicalMessageId,
    },
    session: {
      key: session.sessionKey,
      name: session.name!,
    },
    prompt: {
      prompt: "normalized provider prompt",
      source: {
        channel: "slack",
        accountId: "connection-a",
        instanceId: "channel-instance-a",
        chatId: "C123",
        canonicalChatId: chat.id,
      },
      context: {
        channelId: "slack",
        accountId: "connection-a",
        instanceId: "channel-instance-a",
        chatId: "C123",
        messageId: "1713000000.000100",
      },
      deliveryBarrier: "after_tool",
      deliveryBarrierSource: "default",
    },
  };
}

function outputEnvelope(): ChannelOutputEnvelope {
  return {
    protocol: CHANNEL_BACKEND_PROTOCOL,
    schemaVersion: CHANNEL_BACKEND_SCHEMA_VERSION,
    outputId: "output-a",
    correlationId: "request-a",
    binding: {
      channelInstanceId: "channel-instance-a",
      agentId: "agent-a",
      chatId: "chat-a",
      messageId: "message-a",
      sessionId: "session-a",
      turnId: "turn-a",
    },
    target: {
      channelKind: "custom",
      connectionId: "connection-a",
      conversationId: "external-conversation-a",
    },
    kind: "assistant_message",
    content: [{ type: "text", text: "fixture output" }],
    emittedAt: "2026-07-24T18:00:02.000Z",
  };
}

async function waitUntil(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (predicate()) return;
    await sleep(1);
  }
  throw new Error("condition was not reached");
}

describe("channel backend publication drain", () => {
  it("stops the timer and awaits already admitted publication without re-running queued work", async () => {
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    let tick!: () => void;
    const reconcile = mock(async () => {
      await pending;
      return { scanned: 1, published: 1, busy: 0, failed: 0 };
    });
    const cancel = mock(() => {});
    const stop = startChannelBackendPublicationReconciler({
      reconcile,
      clearInterval: cancel,
      setInterval: (callback) => {
        tick = callback;
        return {} as ReturnType<typeof setInterval>;
      },
    });
    let drained = false;
    const stopping = stop().then(() => {
      drained = true;
    });
    tick();
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(reconcile).toHaveBeenCalledTimes(1);
    await Promise.resolve();
    expect(drained).toBe(false);
    finish();
    await stopping;
    expect(drained).toBe(true);
  });

  it("blocks proof when reconciliation catches a failed record", async () => {
    const stop = startChannelBackendPublicationReconciler({
      reconcile: async () => ({ scanned: 1, published: 0, busy: 0, failed: 1 }),
      setInterval: () => ({}) as ReturnType<typeof setInterval>,
      clearInterval: () => {},
    });
    await expect(stop()).rejects.toThrow("WORK_DRAIN_UNPROVEN");
  });
});

describe("channel backend ingress from a native channel line", () => {
  // A native WhatsApp line has no Omni instance: the line id is the channel instance. Fake ids only (public repo).
  const lid = "100000000000001@lid";

  function nativeResolved(options: { messageInstance?: string } = {}): ResolvedChannelIngressRequest {
    dbCreateAgent({ id: "native-agent", name: "Native Agent", cwd: "/tmp/ravi-native-agent" });
    const chat = dbUpsertChat({
      channel: "whatsapp",
      instanceId: "hana",
      platformChatId: lid,
      chatType: "dm",
      seenAt: Date.parse("2026-12-02T01:51:42.000Z"),
    });
    const stored = dbUpsertChatMessage({
      chatId: chat.id,
      channel: "whatsapp",
      instanceId: options.messageInstance ?? "hana",
      providerMessageId: "3EB0NATIVE01",
      rawChatId: lid,
      rawSenderId: "100000000000001",
      normalizedSenderId: "100000000000001",
      actorType: "contact",
      content: { type: "text", text: "oi" },
      providerTimestamp: Date.parse("2026-12-02T01:51:42.000Z"),
      ingestedAt: Date.parse("2026-12-02T01:51:42.000Z"),
    });
    const session = getOrCreateSession(
      "agent:native-agent:dm:5511900000009",
      "native-agent",
      "/tmp/ravi-native-agent",
      {
        name: "native-agent-dm-000009",
      },
    );
    const request = buildNativeIngressRequest({
      message: {
        instance: "hana",
        accountId: "hana",
        chatJid: lid,
        externalId: "3EB0NATIVE01",
        dedupKey: `hana:${lid}:3EB0NATIVE01`,
        from: "100000000000001",
        senderPhone: "5511900000009",
        text: "oi",
        actor: { actorType: "contact", contactId: "contact-native" },
      } as never,
      agentId: "native-agent",
      receivedAtMs: Date.parse("2026-12-02T01:51:42.000Z"),
    });
    return {
      request,
      canonical: { chatId: chat.id, messageId: stored.message.id },
      session: { key: session.sessionKey, name: session.name ?? "native-agent-dm-000009" },
      prompt: { prompt: "oi", source: { channel: "whatsapp", accountId: "hana", chatId: lid }, context: {} },
    } as ResolvedChannelIngressRequest;
  }

  function captureStderr(): { text: () => string; restore: () => void } {
    logger.setLevel("info");
    logger.setTerminalStream("stderr");
    const spy = spyOn(process.stderr, "write").mockImplementation((() => true) as never);
    let captured = "";
    return {
      text: () => captured,
      // Read the calls before restoring: mockRestore clears them.
      restore: () => {
        captured = spy.mock.calls.map((call) => String(call[0] ?? "")).join("");
        spy.mockRestore();
      },
    };
  }

  it("accepts a direct message of a native line end to end and publishes one prompt", async () => {
    const publishPrompt = mock(async () => {});
    const resolved = nativeResolved();

    const result = await acceptResolvedChannelIngress(resolved, { publishPrompt });

    expect(result).toMatchObject({
      disposition: "accepted",
      binding: { channelInstanceId: "hana", agentId: "native-agent", messageId: resolved.canonical.messageId },
    });
    expect(dbGetChannelBackendIngressReceipt("hana", resolved.request.idempotencyKey)).toMatchObject({
      state: "published",
      messageId: resolved.canonical.messageId,
    });
    expect(publishPrompt).toHaveBeenCalledTimes(1);
  });

  it("logs the real cause and the throw site of a persistence failure, never a placeholder", async () => {
    // A canonical message of another line is a deterministic persistence failure with a real message.
    const resolved = nativeResolved({ messageInstance: "another-line" });
    const stderr = captureStderr();
    let result: Awaited<ReturnType<typeof acceptResolvedChannelIngress>>;
    try {
      result = await acceptResolvedChannelIngress(resolved, { publishPrompt: async () => {} });
    } finally {
      stderr.restore();
    }

    expect(result).toMatchObject({ disposition: "rejected", error: { code: "INTERNAL", retryable: false } });
    const output = stderr.text();
    expect(output).toContain("Channel ingress persistence failed");
    expect(output).toContain("does not match provider scope");
    expect(output).not.toContain("Error object has no message or cause");
    expect(output).toContain("throw site");
    expect(output).toMatch(/frames=.*at /);
    expect(output).not.toContain('oi"');
  });

  it("keeps the request id readable on the failure lines and never prints the session key built from the number (WA-4, WA-9)", async () => {
    // The failure lines of the ingress carry the request id (so the operator can match the dispatcher's line to the
    // backend's) and the session by a keyed reference, never by `agent:<agent>:dm:<number>`.
    const resolved = nativeResolved({ messageInstance: "another-line" });
    const stderr = captureStderr();
    try {
      await acceptResolvedChannelIngress(resolved, { publishPrompt: async () => {} });
    } finally {
      stderr.restore();
    }
    const failure = stderr.text();
    expect(resolved.request.requestId).toMatch(/^whatsapp_request_[0-9a-f]{32}$/);
    expect(failure).toContain(`requestId=${resolved.request.requestId}`);
    expect(failure).not.toContain("[redacted:encoded-credential]");

    // A resolved session whose name is not the stored one is refused before the receipt: the error line (which prints a short allowlist of fields) names neither the number nor the key.
    const mismatched = resolved;
    const mismatch = captureStderr();
    try {
      await acceptResolvedChannelIngress(
        { ...mismatched, session: { ...mismatched.session, name: "another-session-name" } },
        { publishPrompt: async () => {} },
      );
    } finally {
      mismatch.restore();
    }
    const refused = mismatch.text();
    expect(refused).toContain("resolved session does not match the request agent");
    expect(refused).toContain(`requestId=${mismatched.request.requestId}`);
    expect(refused).not.toContain("5511900000009");
    expect(refused).not.toContain(mismatched.session.key);
  });

  it("answers a busy database as retryable UNAVAILABLE, not as a final INTERNAL", async () => {
    const resolved = nativeResolved();
    const routerDb = await import("../router/router-db.js");
    const busy = spyOn(routerDb, "dbAcceptChannelBackendIngress").mockImplementation(() => {
      throw new Error("database is locked");
    });
    const stderr = captureStderr();
    let result: Awaited<ReturnType<typeof acceptResolvedChannelIngress>>;
    try {
      result = await acceptResolvedChannelIngress(resolved, { publishPrompt: async () => {} });
    } finally {
      stderr.restore();
      busy.mockRestore();
    }

    expect(result).toMatchObject({
      disposition: "rejected",
      error: { code: "UNAVAILABLE", category: "availability", retryable: true },
    });
    expect(stderr.text()).toContain("database is locked");
  });

  it("never saves or publishes twice when a busy database makes the dispatcher retry the same message", async () => {
    const publishPrompt = mock(async () => {});
    const resolved = nativeResolved();
    const routerDb = await import("../router/router-db.js");
    const original = routerDb.dbAcceptChannelBackendIngress;
    // Worst case of a lock: the write committed, but the caller saw "database is locked" and answered retryable.
    const committedThenBusy = spyOn(routerDb, "dbAcceptChannelBackendIngress").mockImplementationOnce((input) => {
      original(input);
      throw new Error("database is locked");
    });
    const stderr = captureStderr();
    let first: Awaited<ReturnType<typeof acceptResolvedChannelIngress>>;
    try {
      first = await acceptResolvedChannelIngress(resolved, { publishPrompt });
    } finally {
      stderr.restore();
    }
    expect(first).toMatchObject({ disposition: "rejected", error: { code: "UNAVAILABLE", retryable: true } });

    // The dispatcher retries the same request (same idempotency key), then WhatsApp redelivers it once more.
    const retry = await acceptResolvedChannelIngress(resolved, { publishPrompt });
    const redelivery = await acceptResolvedChannelIngress(
      { ...resolved, request: { ...resolved.request, requestId: "whatsapp_request_redelivery" } },
      { publishPrompt },
    );
    committedThenBusy.mockRestore();

    expect(retry.disposition).toBe("duplicate");
    expect(redelivery).toMatchObject({ disposition: "duplicate", binding: retry.binding });
    expect(publishPrompt).toHaveBeenCalledTimes(1);
    const receipts = getDb()
      .prepare("SELECT COUNT(*) AS n FROM channel_backend_ingress_receipts WHERE channel_instance_id = ?")
      .get("hana") as { n: number };
    expect(receipts.n).toBe(1);
  });

  it("keeps only the top frames of a stack, without the message line, with home paths redacted", () => {
    const error = new Error("secret-looking provider text");
    error.stack = [
      "Error: secret-looking provider text",
      ...Array.from({ length: 10 }, (_, index) => `    at fn${index} (/Users/someone/src/file.ts:${index}:1)`),
    ].join("\n");

    const frames = ingressFailureFrames(error);

    expect(frames).toHaveLength(6);
    expect(frames[0]).toBe("at fn0 (/Users/[redacted:user]/src/file.ts:0:1)");
    expect(frames.join(" ")).not.toContain("secret-looking");
    expect(ingressFailureFrames("not an error")).toEqual([]);
  });
});

describe("native WhatsApp direct message, ledger to backend", () => {
  // Fake ids only (public repo). The line is a native channel line with no Omni instance.
  const lid = "100000000000002@lid";
  const providerId = "3EB0NATIVE02";
  const at = Date.parse("2026-12-02T12:02:41.000Z");

  it("hands the backend the ledger's canonical row, not the provider id, and the message reaches the agent", async () => {
    dbCreateAgent({ id: "native-agent", name: "Native Agent", cwd: "/tmp/ravi-native-agent" });
    const chat = dbUpsertChat({
      channel: "whatsapp",
      instanceId: "hana",
      platformChatId: lid,
      chatType: "dm",
      seenAt: at,
    });
    const session = getOrCreateSession(
      "agent:native-agent:dm:5511900000010",
      "native-agent",
      "/tmp/ravi-native-agent",
      {
        name: "native-agent-dm-000010",
      },
    );

    // The real ledger write, as the native inbound does it.
    const ledger = recordInboundLedger({
      canonicalChatId: chat.id,
      channel: "whatsapp",
      instanceId: "hana",
      accountId: "hana",
      chatJid: lid,
      isGroup: false,
      from: lid,
      externalId: providerId,
      content: { type: "text", text: "oi" },
      replyToId: undefined,
      editInfo: null,
      editOriginalMessageMessageId: null,
      rawPayload: {},
      resolvedSenderPhone: "5511900000010",
      actor: {
        actorType: "unknown",
        actorAgentId: undefined,
        contactId: undefined,
        platformIdentityId: undefined,
        rawSenderId: "100000000000002",
        normalizedSenderId: "100000000000002",
      },
      msgTs: at,
      provenance: {
        source: "whatsapp.native.message.received",
        eventId: "evt-native-2",
        subject: "whatsapp.native",
        channelType: "whatsapp",
        ingestMode: "realtime",
      },
    });
    expect(ledger.canonicalMessageId).not.toBe(providerId);

    const published: string[] = [];
    setChannelBackendPromptPublisherForTests(async (sessionName) => {
      published.push(sessionName);
    });
    // The neutral dispatch only knows the provider id: its `canonical.messageId` is the WhatsApp id, as in production.
    const dispatcher = new NeutralInboundDispatcher(
      directMessagePorts(async () => {}),
      {
        readConfig: () => ({}) as never,
        dispatch: (async () => ({
          kind: "publish",
          delivery: "active",
          session: { key: session.sessionKey, name: session.name ?? "native-agent-dm-000010" },
          canonical: { chatId: chat.id, messageId: providerId },
          source: { channel: "whatsapp", accountId: "hana", chatId: lid },
          replyAnnouncement: null,
          payload: { prompt: "oi", source: { channel: "whatsapp", accountId: "hana", chatId: lid }, context: {} },
        })) as never,
        sessionAgentId: async () => "native-agent",
      },
    );
    const message = {
      instance: "hana",
      accountId: "hana",
      chatJid: lid,
      canonicalChatId: chat.id,
      canonicalMessageId: ledger.canonicalMessageId,
      externalId: providerId,
      dedupKey: `hana:${lid}:${providerId}`,
      from: lid,
      senderPhone: "5511900000010",
      resolvedSenderPhone: "5511900000010",
      routePhone: "5511900000010",
      text: "oi",
      content: { type: "text", text: "oi" },
      replyToId: undefined,
      msgTs: at,
      actor: { actorType: "unknown", rawSenderId: "100000000000002", normalizedSenderId: "100000000000002" },
      actorMetadata: { actorType: "unknown" },
      providerSelfEcho: false,
      rawPayload: {},
      provenance: { source: "whatsapp.native.message.received", eventId: "evt-native-2" },
      announcedQuoteReply: false,
    } as unknown as WhatsAppInboundDispatchInput;

    expect(await dispatcher.dispatch(message)).toEqual({ status: "accepted" });
    expect(dispatcher.heldIngressRefusal()).toBeUndefined();
    expect(published).toEqual([session.name ?? "native-agent-dm-000010"]);
    const request = buildNativeIngressRequest({ message, agentId: "native-agent", receivedAtMs: at });
    expect(dbGetChannelBackendIngressReceipt("hana", request.idempotencyKey)).toMatchObject({
      state: "published",
      messageId: ledger.canonicalMessageId,
    });
  });

  it("names the key it did not find when the canonical message id is not a row id", async () => {
    dbCreateAgent({ id: "native-agent", name: "Native Agent", cwd: "/tmp/ravi-native-agent" });
    const chat = dbUpsertChat({
      channel: "whatsapp",
      instanceId: "hana",
      platformChatId: lid,
      chatType: "dm",
      seenAt: at,
    });
    const session = getOrCreateSession(
      "agent:native-agent:dm:5511900000011",
      "native-agent",
      "/tmp/ravi-native-agent",
      {
        name: "native-agent-dm-000011",
      },
    );
    const request = buildNativeIngressRequest({
      message: {
        instance: "hana",
        accountId: "hana",
        chatJid: lid,
        externalId: providerId,
        dedupKey: `hana:${lid}:${providerId}`,
        from: lid,
        senderPhone: "5511900000011",
        text: "oi",
        actor: { actorType: "unknown" },
      } as never,
      agentId: "native-agent",
      receivedAtMs: at,
    });
    const stderr: string[] = [];
    logger.setLevel("info");
    logger.setTerminalStream("stderr");
    const spy = spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => {
      stderr.push(String(chunk));
      return true;
    }) as never);
    let result: Awaited<ReturnType<typeof acceptResolvedChannelIngress>>;
    try {
      result = await acceptResolvedChannelIngress(
        {
          request,
          canonical: { chatId: chat.id, messageId: providerId },
          session: { key: session.sessionKey, name: session.name ?? "native-agent-dm-000011" },
          prompt: { prompt: "oi", source: { channel: "whatsapp", accountId: "hana", chatId: lid }, context: {} },
        } as never,
        { publishPrompt: async () => {} },
      );
    } finally {
      spy.mockRestore();
    }
    expect(result).toMatchObject({ disposition: "rejected", error: { code: "INTERNAL" } });
    const log = stderr.join("");
    expect(log).toContain(`Canonical Channel ingress Message not found: messageId=${providerId} chatId=${chat.id}`);
    expect(log).toContain("channel=whatsapp channelInstanceId=hana");
    expect(log).not.toContain("5511900000011");
  });
});

describe("native WhatsApp direct message, agent reply back to the chat", () => {
  // Fake ids only (public repo). The line is a native channel line with no Omni instance.
  const LINE = "main";
  const LID = "100000000000003@lid";
  const at = Date.parse("2026-12-02T13:51:00.000Z");

  async function startNativeLine(options: { readonly connectionId?: string } = {}) {
    dbCreateAgent({ id: "native-agent", name: "Native Agent", cwd: "/tmp/ravi-native-agent" });
    const chat = dbUpsertChat({
      channel: "whatsapp",
      instanceId: LINE,
      platformChatId: LID,
      chatType: "dm",
      seenAt: at,
    });
    const session = getOrCreateSession("agent:native-agent:dm:000003", "native-agent", "/tmp/ravi-native-agent", {
      name: "native-agent-dm-000003",
    });
    const sessionName = session.name ?? "native-agent-dm-000003";
    const prompts: Array<Record<string, unknown>> = [];
    setChannelBackendPromptPublisherForTests(async (_sessionName, payload) => {
      prompts.push(payload as Record<string, unknown>);
    });
    const jobs: ChannelOutboundJob[] = [];
    const fake = new FakeWhatsAppTransport({ now: () => at });
    const lease = createNativeChannelDriverHostLease({
      channel: { name: LINE, provider: "whatsapp", createdAt: 0, updatedAt: 0 },
      provider: "whatsapp",
    });
    const host = options.connectionId
      ? {
          ...lease.host,
          registerOutputSink: (_target: never, sink: never) =>
            lease.host.registerOutputSink({ channelKind: "whatsapp", connectionId: options.connectionId! }, sink),
          registerRuntimeEventSink: (_target: never, sink: never) =>
            lease.host.registerRuntimeEventSink({ channelKind: "whatsapp", connectionId: options.connectionId! }, sink),
        }
      : lease.host;
    const driver = createWhatsAppNativeChannelDriver({
      createTransport: () => fake,
      stateDir: stateDir!,
      now: () => at,
      readChannel: () => ({ name: LINE, provider: "whatsapp", mode: "active", createdAt: 0, updatedAt: 0 }) as never,
      inbound: {
        deps: {
          resolveInboundChat: (() => ({
            canonicalChat: { id: chat.id },
            senderPlatformIdentity: null,
            senderContact: null,
          })) as never,
        },
        guardEffects: { answerLinkingDm: async () => false, interceptCloudChat: async () => false },
        neutralDispatch: {
          readConfig: () => ({}) as never,
          // Route resolution is not under test: the line's route sends this chat to the agent's session.
          dispatch: (async () => ({
            kind: "publish",
            delivery: "active",
            session: { key: session.sessionKey, name: sessionName },
            canonical: { chatId: chat.id, messageId: "unused" },
            source: { channel: "whatsapp", accountId: LINE, chatId: LID },
            replyAnnouncement: null,
            payload: { prompt: "oi", source: { channel: "whatsapp", accountId: LINE, chatId: LID }, context: {} },
          })) as never,
          sessionAgentId: async () => "native-agent",
        },
      },
      output: {
        publishOutbound: async (job) => {
          jobs.push(job);
          return undefined;
        },
      },
    });
    const runtime = (await driver.createRuntime({
      channel: { name: LINE, provider: "whatsapp", mode: "active" },
      host: host as never,
    })) as NativeChannelDriverRuntime;
    await runtime.start();
    return { fake, runtime, lease, prompts, jobs, sessionName };
  }

  async function sendDirectMessage(fake: FakeWhatsAppTransport) {
    return fake.emit("message", {
      chat: LID,
      messageId: "3EB0NATIVE03",
      timestamp: at,
      sender: { jid: LID },
      isGroup: false,
      isFromMe: false,
      addressingMode: "lid",
      ingestMode: "realtime",
      body: { type: "text", text: "oi" },
    });
  }

  function deliver(job: ChannelOutboundJob, runtime: NativeChannelDriverRuntime) {
    return processChannelOutboundJob(job, {
      deliveries: [runtime.delivery!],
      flushNats: async () => {},
      emitEvent: (async () => {}) as never,
      recordDeliveryTrace: () => null,
      knowledgeGuard: () => null,
    });
  }

  it("the agent's answer to a native direct message is delivered by the line's own transport to the chat it came from", async () => {
    const line = await startNativeLine();
    try {
      await sendDirectMessage(line.fake);
      expect(line.prompts).toHaveLength(1);
      const metadata = line.prompts[0]!._channelBackend as Parameters<typeof projectChannelRuntimeEvent>[0]["metadata"];
      // The turn runs: progress and status events reach the line's runtime-event sink (dropped, not failed), then the
      // final answer reaches its output sink.
      await projectChannelRuntimeEvent({ metadata, event: { type: "text.delta", text: "Olá" }, occurredAt: at + 1 });
      await projectChannelRuntimeEvent({
        metadata,
        event: { type: "turn.complete" } as never,
        responseText: "Olá! Recebi sua mensagem.",
        occurredAt: at + 2,
      });

      expect(line.jobs).toHaveLength(1);
      const job = line.jobs[0]!;
      expect(job.request).toMatchObject({
        channelId: "whatsapp",
        accountId: LINE,
        targetChatId: LID,
        origin: { sessionName: line.sessionName, responsePhase: "final_answer" },
        content: { type: "text", text: "Olá! Recebi sua mensagem." },
      });
      expect(job.request.target.canonicalChatId).toBe(metadata.binding.chatId);

      const result = await deliver(job, line.runtime);
      expect(result).toMatchObject({ status: "delivered" });
      const sent = line.fake.sent.filter((entry) => entry.op === "sendText");
      expect(sent).toHaveLength(1);
      expect(sent[0]!.args).toMatchObject({ to: LID, text: "Olá! Recebi sua mensagem." });
    } finally {
      await line.runtime.stop();
      line.lease.dispose();
    }
  });

  it("sends the final answer only: the narration between tool calls never reaches the chat", async () => {
    const line = await startNativeLine();
    try {
      await sendDirectMessage(line.fake);
      const metadata = line.prompts[0]!._channelBackend as Parameters<typeof projectChannelRuntimeEvent>[0]["metadata"];
      await projectChannelRuntimeEvent({
        metadata,
        event: {
          type: "assistant.message",
          text: "Vou olhar o histórico primeiro.",
          metadata: { item: { id: "commentary-1", phase: "commentary" } },
        } as never,
        occurredAt: at + 1,
      });
      expect(line.jobs).toHaveLength(0);
      await projectChannelRuntimeEvent({
        metadata,
        event: { type: "turn.complete" } as never,
        responseText: "Pronto.",
        occurredAt: at + 2,
      });
      expect(line.jobs.map((job) => job.request.origin.responsePhase)).toEqual(["final_answer"]);
    } finally {
      await line.runtime.stop();
      line.lease.dispose();
    }
  });

  it("a failed turn tells the chat with the safe error, through the same sink", async () => {
    const line = await startNativeLine();
    try {
      await sendDirectMessage(line.fake);
      const metadata = line.prompts[0]!._channelBackend as Parameters<typeof projectChannelRuntimeEvent>[0]["metadata"];
      await projectChannelRuntimeEvent({
        metadata,
        event: {
          type: "turn.failed",
          error: "provider exploded with a secret-looking detail",
          recoverable: true,
        } as never,
        occurredAt: at + 2,
      });
      expect(line.jobs).toHaveLength(1);
      expect(line.jobs[0]!.request).toMatchObject({ targetChatId: LID, origin: { responsePhase: "safe_error" } });
      const text = (line.jobs[0]!.request.content as { text: string }).text;
      expect(text).not.toContain("secret-looking");
    } finally {
      await line.runtime.stop();
      line.lease.dispose();
    }
  });

  it("finds no sink once the line stops: its answer is not handed to a dead transport", async () => {
    const line = await startNativeLine();
    try {
      await sendDirectMessage(line.fake);
      const metadata = line.prompts[0]!._channelBackend as Parameters<typeof projectChannelRuntimeEvent>[0]["metadata"];
      // Stopping the runtime alone unregisters its sinks: the host lease is still alive here.
      await line.runtime.stop();
      await expect(
        projectChannelRuntimeEvent({
          metadata,
          event: { type: "turn.complete" } as never,
          responseText: "tarde",
          occurredAt: at + 3,
        }),
      ).rejects.toThrow("sink is unavailable");
      expect(line.jobs).toHaveLength(0);
    } finally {
      try {
        await line.runtime.stop();
      } finally {
        line.lease.dispose();
      }
    }
  });

  it("refuses, before anything is queued, a destination that does not decode to a WhatsApp chat", async () => {
    const line = await startNativeLine();
    try {
      await sendDirectMessage(line.fake);
      const accepted = line.prompts[0]!._channelBackend as Parameters<typeof projectChannelRuntimeEvent>[0]["metadata"];
      // A shortened (digested) conversation id decodes to itself, which is not a chat id.
      const metadata = {
        ...accepted,
        target: { ...accepted.target, conversationId: `${"a".repeat(95)}_${"0".repeat(32)}` },
      };
      await expect(
        projectChannelRuntimeEvent({
          metadata,
          event: { type: "turn.complete" } as never,
          responseText: "Olá",
          occurredAt: at + 2,
        }),
      ).rejects.toThrow();
      expect(line.jobs).toHaveLength(0);
    } finally {
      await line.runtime.stop();
      line.lease.dispose();
    }
  });

  it("a sink registered under another connection id is the production failure: SINK_UNAVAILABLE, nothing queued", async () => {
    const line = await startNativeLine({ connectionId: "another-line" });
    try {
      await sendDirectMessage(line.fake);
      const metadata = line.prompts[0]!._channelBackend as Parameters<typeof projectChannelRuntimeEvent>[0]["metadata"];
      await expect(
        projectChannelRuntimeEvent({ metadata, event: { type: "text.delta", text: "Olá" }, occurredAt: at + 1 }),
      ).rejects.toThrow("sink is unavailable");
      expect(line.jobs).toHaveLength(0);
    } finally {
      await line.runtime.stop();
      line.lease.dispose();
    }
  });
});

describe("native WhatsApp media with no caption, ledger to backend to agent", () => {
  // Fake ids only (public repo). A voice note, an audio or a sticker never has a caption; most photos have none.
  const lid = "100000000000003@lid";
  const at = Date.parse("2026-12-02T14:00:00.000Z");
  const KINDS = [
    { kind: "voice note", content: { type: "audio", mimeType: "audio/ogg", isVoiceNote: true }, named: "[Audio]" },
    { kind: "audio", content: { type: "audio", mimeType: "audio/mpeg" }, named: "[Audio]" },
    { kind: "image", content: { type: "image", mimeType: "image/jpeg" }, named: "[Image]" },
    { kind: "video", content: { type: "video", mimeType: "video/mp4" }, named: "[Video]" },
    { kind: "document", content: { type: "document", mimeType: "application/pdf" }, named: "[Document]" },
    { kind: "sticker", content: { type: "sticker", mimeType: "image/webp" }, named: "[Sticker]" },
  ] as const;

  for (const [index, { kind, content, named }] of KINDS.entries()) {
    it(`a ${kind} reaches the agent once, described, and a redelivery is not a second turn`, async () => {
      const agentCwd = mkdtempSync(join(tmpdir(), "ravi-native-media-agent-"));
      const savedKeys = { groq: process.env.GROQ_API_KEY, openai: process.env.OPENAI_API_KEY };
      // The transcription is unavailable, as on a machine with no key: the audio must still reach the agent.
      delete process.env.GROQ_API_KEY;
      delete process.env.OPENAI_API_KEY;
      try {
        const providerId = `3EB0MEDIA0${index}`;
        dbCreateAgent({ id: "native-agent", name: "Native Agent", cwd: agentCwd });
        const chat = dbUpsertChat({
          channel: "whatsapp",
          instanceId: "hana",
          platformChatId: lid,
          chatType: "dm",
          seenAt: at,
        });
        const session = getOrCreateSession("agent:native-agent:dm:5511900000020", "native-agent", agentCwd, {
          name: "native-agent-dm-000020",
        });
        const ledgerInput = {
          canonicalChatId: chat.id,
          channel: "whatsapp",
          instanceId: "hana",
          accountId: "hana",
          chatJid: lid,
          isGroup: false,
          from: lid,
          externalId: providerId,
          content,
          replyToId: undefined,
          editInfo: null,
          editOriginalMessageMessageId: null,
          rawPayload: {},
          resolvedSenderPhone: "5511900000020",
          actor: {
            actorType: "unknown",
            actorAgentId: undefined,
            contactId: undefined,
            platformIdentityId: undefined,
            rawSenderId: "100000000000003",
            normalizedSenderId: "100000000000003",
          },
          msgTs: at,
          provenance: {
            source: "whatsapp.native.message.received",
            eventId: `evt-media-${index}`,
            subject: "whatsapp.native",
            channelType: "whatsapp",
            ingestMode: "realtime",
          },
        } as Parameters<typeof recordInboundLedger>[0];
        // The message was first seen before the fix (its ledger row exists, the backend refused it), and comes back
        // on the redelivery the WhatsApp does at reconnection.
        const firstSeen = recordInboundLedger(ledgerInput);
        const ledger = recordInboundLedger(ledgerInput);
        expect(ledger.canonicalMessageId).toBe(firstSeen.canonicalMessageId);

        // What the agent reads: the real media block over the downloaded bytes, the prompt words of the Omni path.
        const media = await processInboundMedia({
          content: { ...content, mediaUrl: "ref-1" },
          externalId: providerId,
          agentCwd,
          loadBuffer: async () => Buffer.from(`${kind} bytes`),
        });
        const agentText = formatInboundContent(content, media);

        const published: Array<{ sessionName: string; prompt: unknown }> = [];
        setChannelBackendPromptPublisherForTests(async (sessionName, payload) => {
          published.push({ sessionName, prompt: payload.prompt });
        });
        const sessionName = session.name ?? "native-agent-dm-000020";
        const dispatcher = new NeutralInboundDispatcher(
          directMessagePorts(async () => {}),
          {
            readConfig: () => ({}) as never,
            dispatch: (async () => ({
              kind: "publish",
              delivery: "active",
              session: { key: session.sessionKey, name: sessionName },
              canonical: { chatId: chat.id, messageId: providerId },
              source: { channel: "whatsapp", accountId: "hana", chatId: lid },
              replyAnnouncement: null,
              payload: {
                prompt: agentText,
                source: { channel: "whatsapp", accountId: "hana", chatId: lid },
                context: {},
              },
            })) as never,
            sessionAgentId: async () => "native-agent",
          },
        );
        const message = {
          instance: "hana",
          accountId: "hana",
          chatJid: lid,
          canonicalChatId: chat.id,
          canonicalMessageId: ledger.canonicalMessageId,
          externalId: providerId,
          dedupKey: `hana:${lid}:${providerId}`,
          from: lid,
          senderPhone: "5511900000020",
          resolvedSenderPhone: "5511900000020",
          routePhone: "5511900000020",
          text: undefined,
          content,
          mediaRef: "ref-1",
          replyToId: undefined,
          msgTs: at,
          actor: { actorType: "unknown", rawSenderId: "100000000000003", normalizedSenderId: "100000000000003" },
          actorMetadata: { actorType: "unknown" },
          providerSelfEcho: false,
          rawPayload: {},
          provenance: { source: "whatsapp.native.message.received", eventId: `evt-media-${index}` },
          announcedQuoteReply: false,
        } as unknown as WhatsAppInboundDispatchInput;

        expect(await dispatcher.dispatch(message)).toEqual({ status: "accepted" });
        expect(dispatcher.heldIngressRefusal()).toBeUndefined();
        expect(published).toEqual([{ sessionName, prompt: agentText }]);
        if (content.type === "audio") {
          // No transcript without a key: the agent gets the audio file to work with.
          expect(media?.transcript).toBeUndefined();
          expect(agentText).toBe(`[Audio]\nfile: ${media?.localPath}`);
        } else {
          expect(agentText).toBe(`${named.slice(0, -1)}: ${media?.localPath}]`);
        }
        const request = buildNativeIngressRequest({ message, agentId: "native-agent", receivedAtMs: at });
        expect(request.content).toEqual([{ type: "text", text: named }]);
        expect(dbGetChannelBackendIngressReceipt("hana", request.idempotencyKey)).toMatchObject({
          state: "published",
          messageId: ledger.canonicalMessageId,
        });

        // The WhatsApp redelivers it again (the ack was lost): the same request, no second turn.
        expect(await dispatcher.dispatch(message)).toEqual({ status: "accepted" });
        expect(published).toHaveLength(1);
      } finally {
        if (savedKeys.groq === undefined) delete process.env.GROQ_API_KEY;
        else process.env.GROQ_API_KEY = savedKeys.groq;
        if (savedKeys.openai === undefined) delete process.env.OPENAI_API_KEY;
        else process.env.OPENAI_API_KEY = savedKeys.openai;
        rmSync(agentCwd, { recursive: true, force: true });
      }
    });
  }
});

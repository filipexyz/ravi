import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import { attachChatToSession, getOrCreateSession } from "../router/sessions.js";
import { closeRouterDb, dbUpsertChat, dbUpsertChatMessage, getDb } from "../router/router-db.js";
import { SlackWebApiClient } from "./slack/client.js";
import { claimCardEdit, dueCardRetries, isCardEditPending } from "./slack/thread-card-store.js";
import { SlackChatActionDelivery } from "./slack/socket-mode.js";
import { createSlackThreadLifecycle, getSlackThreadLifecycle } from "./slack/thread-lifecycle-store.js";
import type { NativeChatActionDelivery, NativeTextDelivery } from "./native/types.js";
import {
  ChannelOutboundConsumer,
  type ChannelOutboundConsumerOptions,
  acknowledgeChannelOutboundMessage,
  channelOutboundRequestFingerprint,
  guardChannelOutboundJob,
  missingAdapterRetryDelayMs,
  persistDeliveredMessage,
  resetMissingAdapterWarningsForTests,
  warnMissingAdapter,
  persistDeliveredChatAction,
  processChannelOutboundJob as processChannelOutboundJobWithNats,
  resetUnrecordedFinalRefusalsForTests,
} from "./outbound-consumer.js";
import {
  getChannelOutboundReceipt,
  markChannelOutboundReceiptTerminalError,
  pruneExpiredChannelOutboundReceipts,
  sqliteChannelOutboundReceiptStore,
  type ChannelOutboundReceiptStore,
  getChannelOutboundFinalFailure,
} from "./outbound-receipts.js";
import type { ChannelOutboundJob } from "./outbound-stream.js";
import { getChannelOutboundPublishJob, saveChannelOutboundPublishJob } from "./outbound-publish-outbox.js";
import { upsertGuardedSession } from "../knowledge/egress/guard.js";
import { closeKnowledgeDb, getKnowledgeDbPath } from "../knowledge/store/db.js";
import { existsSync } from "node:fs";

function processChannelOutboundJob(job: ChannelOutboundJob, options: ChannelOutboundConsumerOptions) {
  return processChannelOutboundJobWithNats(job, {
    flushNats: async () => {},
    // Unit tests must never write delivery traces into the operator's live
    // Ravi database. Tests that exercise trace behavior pass an explicit spy.
    recordDeliveryTrace: () => null,
    ...options,
  });
}

describe("channel outbound consumer", () => {
  it("delivers text with the matching native adapter and emits delivery telemetry without direct presence renewal", async () => {
    const emitEvent = mock(async () => {});
    const job = makeJob();
    job.request.origin.responsePhase = "commentary";
    job.request.origin.traceTurnId = "turn-canonical";
    const delivery: NativeTextDelivery = {
      channelId: "slack",
      supports: (target) => target.channel === "slack",
      deliverText: mock(async () => ({
        provider: "slack",
        messageId: "slack:C123:1711111111.000100",
        platformMessageId: "1711111111.000100",
      })),
    };

    const result = await processChannelOutboundJob(job, {
      deliveries: [delivery],
      emitEvent,
      persistDelivery: false,
    });

    expect(result).toMatchObject({ disposition: "ack", status: "delivered", retryable: false });
    expect(delivery.deliverText).toHaveBeenCalledWith({
      sessionName: "ravi-channels",
      emitId: "emit_1",
      idempotencyKey: "runtime:ravi-channels:emit_1:slack:T1:C123:1711111111.000010",
      target: {
        channel: "slack",
        accountId: "T1",
        instanceId: "slack-main",
        chatId: "C123",
        threadId: "1711111111.000010",
      },
      text: "hello Slack",
    });
    expect(emitEvent).not.toHaveBeenCalledWith("ravi.channel.presence.slack", expect.anything());
    expect(emitEvent).toHaveBeenCalledWith(
      "ravi.session.ravi-channels.delivery",
      expect.objectContaining({
        status: "delivered",
        provider: "slack",
        messageId: "slack:C123:1711111111.000100",
        providerMessageId: "1711111111.000100",
        platformMessageId: "1711111111.000100",
        responsePhase: "commentary",
        traceTurnId: "turn-canonical",
        idempotencyKey: "runtime:ravi-channels:emit_1:slack:T1:C123:1711111111.000010",
        jobId: "runtime:ravi-channels:emit_1",
      }),
    );
  });

  it("holds a send whose Knowledge guard lookup throws, instead of sending it unguarded", async () => {
    const emitEvent = mock(async () => {});
    const delivery: NativeTextDelivery = {
      channelId: "slack",
      supports: (target) => target.channel === "slack",
      deliverText: mock(async () => ({
        provider: "slack",
        messageId: "slack:C123:1711111111.000100",
        platformMessageId: "1711111111.000100",
      })),
    };

    const result = await processChannelOutboundJob(makeJob(), {
      deliveries: [delivery],
      emitEvent,
      persistDelivery: false,
      knowledgeGuard: () => {
        throw new Error("disk I/O error");
      },
    });

    expect(result).toMatchObject({ disposition: "nak", status: "failed", retryable: true, phase: "knowledge_guard" });
    expect(result.error).toContain("disk I/O error");
    expect(delivery.deliverText).not.toHaveBeenCalled();
    expect(emitEvent).not.toHaveBeenCalledWith(expect.stringContaining(".delivery"), expect.anything());
  });

  it("judges the guard as of when the reply was produced, so a redelivery after the TTL cannot release it", async () => {
    const produced = 1_800_000_000_000;
    const ttl = 30 * 60_000;
    const asOfSeen: Array<number | undefined> = [];
    const guardRow = {
      sessionName: "s",
      agentId: "a",
      instanceId: "T1",
      channel: "slack",
      chatId: "C123",
      normalizedChatId: "C123",
      contactId: "c",
      guardedUntil: produced + ttl,
    };
    const delivery: NativeTextDelivery = {
      channelId: "slack",
      supports: (target) => target.channel === "slack",
      deliverText: mock(async () => ({
        provider: "slack",
        messageId: "slack:C123:1711111111.000100",
        platformMessageId: "1711111111.000100",
      })),
    };
    const job = makeJob();
    job.createdAt = produced;
    job.request.content = { type: "text", text: "veja https://acme.ravi.page/x" };

    // Redelivered 31 minutes later: a lookup at "now" would find the row expired and release the text.
    const result = await processChannelOutboundJob(job, {
      deliveries: [delivery],
      emitEvent: mock(async () => {}),
      persistDelivery: false,
      now: () => produced + ttl + 60_000,
      knowledgeGuard: (_channel, _chatId, asOf) => {
        asOfSeen.push(asOf);
        return asOf !== undefined && asOf < guardRow.guardedUntil ? guardRow : null;
      },
      guardKnowledgeText: () => "veja [link removido]",
    });

    expect(result).toMatchObject({ disposition: "ack", status: "delivered" });
    expect(asOfSeen).toEqual([produced]);
    expect((delivery.deliverText as ReturnType<typeof mock>).mock.calls[0]?.[0]).toMatchObject({
      text: "veja [link removido]",
    });
  });

  it("never judges the guard as of a future creation time", () => {
    const seen: Array<number | undefined> = [];
    const job = makeJob();
    job.createdAt = 2_000_000_000_000;
    guardChannelOutboundJob(job, {
      now: () => 1_900_000_000_000,
      knowledgeGuard: (_channel, _chatId, asOf) => {
        seen.push(asOf);
        return null;
      },
    });
    expect(seen).toEqual([1_900_000_000_000]);
  });

  it("lets a media caption guard lookup error propagate to the processor", () => {
    const job = makeJob();
    job.request.content = {
      type: "media",
      media: { kind: "image", path: "/tmp/x.png", caption: "see https://acme.ravi.page/x" },
    } as never;
    expect(() =>
      guardChannelOutboundJob(job, {
        knowledgeGuard: () => {
          throw new Error("disk I/O error");
        },
      }),
    ).toThrow("disk I/O error");
  });

  it("drain preserves a pending queue item with no adapter and does not ACK it", async () => {
    const consumer = new ChannelOutboundConsumer({
      deliveries: [],
      persistDelivery: false,
      knowledgeGuard: () => null,
      emitEvent: async () => {},
      flushNats: async () => {},
      recordDeliveryTrace: () => null,
    });
    const message = { ack: mock(() => {}), nak: mock(() => {}) };
    await consumer.processMessage(makeJob(), message);
    expect(await consumer.requestDrain()).toMatchObject({ completed: 1 });
    expect(message.ack).not.toHaveBeenCalled();
    expect(message.nak).toHaveBeenCalledTimes(1);
    await expect(consumer.processMessage(makeJob(), message)).rejects.toThrow("WORK_DRAIN_ADMISSION_CLOSED");
    expect(message.nak).toHaveBeenCalledTimes(1);
  });

  it("naks missing-adapter failures with bounded backoff instead of acknowledging terminal loss", async () => {
    const emitEvent = mock(async () => {});
    const result = await processChannelOutboundJob(makeJob(), {
      deliveries: [],
      emitEvent,
      persistDelivery: false,
      deliveryAttempt: 2,
    });

    expect(result).toMatchObject({
      disposition: "nak",
      status: "failed",
      retryable: true,
      phase: "adapter_lookup",
      nakDelayMs: 60_000,
    });
    expect(emitEvent).toHaveBeenCalledWith(
      "ravi.session.ravi-channels.delivery",
      expect.objectContaining({
        status: "failed",
        reason: "missing_adapter",
        retryable: true,
        retryDelayMs: 60_000,
        deliveryAttempt: 2,
      }),
    );
  });

  it("recovers a missing-adapter redelivery when the matching adapter appears later", async () => {
    const emitEvent = mock(async () => {});
    const missing = await processChannelOutboundJob(makeJob(), {
      deliveries: [],
      emitEvent,
      persistDelivery: false,
      deliveryAttempt: 1,
    });
    const delivery = makeDelivery();
    const delivered = await processChannelOutboundJob(makeJob(), {
      deliveries: [delivery],
      emitEvent,
      persistDelivery: false,
      deliveryAttempt: 2,
    });

    expect(missing).toMatchObject({
      disposition: "nak",
      retryable: true,
      nakDelayMs: 30_000,
    });
    expect(delivered).toEqual({ disposition: "ack", status: "delivered", retryable: false });
    expect(delivery.deliverText).toHaveBeenCalledTimes(1);
  });

  it("applies the retry delay to JetStream NAKs", () => {
    const ack = mock(() => {});
    const nak = mock((_delayMs?: number) => {});

    acknowledgeChannelOutboundMessage(
      { ack, nak },
      { disposition: "nak", status: "failed", retryable: true, nakDelayMs: 120_000 },
    );

    expect(ack).not.toHaveBeenCalled();
    expect(nak).toHaveBeenCalledWith(120_000);
    expect(missingAdapterRetryDelayMs(10)).toBe(300_000);
  });

  it("warns about a reply with no adapter at most once a minute per channel", () => {
    resetMissingAdapterWarningsForTests();
    const fields = { jobId: "job-1", deliveryAttempt: 1, retryDelayMs: 30_000 };
    expect(warnMissingAdapter("slack", fields, 1_000)).toBe(true);
    expect(warnMissingAdapter("slack", { ...fields, jobId: "job-2" }, 30_000)).toBe(false);
    expect(warnMissingAdapter("example", fields, 30_000)).toBe(true);
    expect(warnMissingAdapter("slack", fields, 61_001)).toBe(true);
    resetMissingAdapterWarningsForTests();
  });

  it("naks retryable adapter send failures", async () => {
    const emitEvent = mock(async () => {});
    const delivery: NativeTextDelivery = {
      channelId: "slack",
      supports: () => true,
      deliverText: mock(async () => {
        throw new Error("slack unavailable");
      }),
    };

    const result = await processChannelOutboundJob(makeJob(), {
      deliveries: [delivery],
      emitEvent,
      persistDelivery: false,
    });

    expect(result).toMatchObject({
      disposition: "nak",
      status: "failed",
      retryable: true,
      error: "slack unavailable",
    });
    expect(emitEvent).toHaveBeenCalledWith(
      "ravi.session.ravi-channels.delivery",
      expect.objectContaining({
        status: "failed",
        reason: "send_error",
        error: "slack unavailable",
      }),
    );
  });

  it("emits retry telemetry without persisting duplicate failure traces", async () => {
    const emitEvent = mock(async () => {});
    const recordDeliveryTrace = mock(() => null);
    const delivery: NativeTextDelivery = {
      channelId: "slack",
      supports: () => true,
      deliverText: mock(async () => {
        throw new Error("slack unavailable");
      }),
    };

    const first = await processChannelOutboundJob(makeJob(), {
      deliveries: [delivery],
      emitEvent,
      persistDelivery: false,
      deliveryAttempt: 1,
      recordDeliveryTrace,
    });
    const retry = await processChannelOutboundJob(makeJob(), {
      deliveries: [delivery],
      emitEvent,
      persistDelivery: false,
      deliveryAttempt: 2,
      recordDeliveryTrace,
    });

    expect(first).toMatchObject({ disposition: "nak", retryable: true, phase: "send" });
    expect(retry).toMatchObject({ disposition: "nak", retryable: true, phase: "send" });
    // A send the runner will retry is not a refusal.
    expect(getChannelOutboundFinalFailure(makeJob().request.idempotencyKey)).toBeNull();
    expect(recordDeliveryTrace).toHaveBeenCalledTimes(1);
    expect(emitEvent).toHaveBeenCalledWith(
      "ravi.session.ravi-channels.delivery",
      expect.objectContaining({ status: "failed", reason: "send_error", retryable: true }),
    );
  });

  it("records a send the channel refused for good as a final refusal, and a retryable one as nothing", async () => {
    const refusing: NativeTextDelivery = {
      channelId: "slack",
      supports: () => true,
      deliverText: mock(async () => {
        throw new Error("Slack chat.postMessage failed: account_inactive");
      }),
    };
    const refusedJob = withKey(makeJob(), "final-refusal-key");
    const refused = await processChannelOutboundJob(refusedJob, {
      deliveries: [refusing],
      emitEvent: mock(async () => {}),
    });
    expect(refused).toMatchObject({ disposition: "ack", retryable: false, phase: "send" });
    // Acknowledged and never sent again: recorded with the error (a thread completion reads it as refused).
    expect(getChannelOutboundFinalFailure(refusedJob.request.idempotencyKey)?.error).toContain("account_inactive");

    const flaky: NativeTextDelivery = {
      channelId: "slack",
      supports: () => true,
      deliverText: mock(async () => {
        throw new Error("slack unavailable");
      }),
    };
    const retriedJob = withKey(makeJob(), "retryable-key");
    const retried = await processChannelOutboundJob(retriedJob, {
      deliveries: [flaky],
      emitEvent: mock(async () => {}),
    });
    expect(retried).toMatchObject({ disposition: "nak", retryable: true });
    expect(getChannelOutboundFinalFailure(retriedJob.request.idempotencyKey)).toBeNull();
  });

  it("keeps the job (nak) when the final refusal cannot be recorded, and records it on the redelivery without sending", async () => {
    resetUnrecordedFinalRefusalsForTests();
    const refusing: NativeTextDelivery = {
      channelId: "slack",
      supports: () => true,
      deliverText: mock(async () => {
        throw new Error("Slack chat.postMessage failed: account_inactive");
      }),
    };
    const job = withKey(makeJob(), "final-refusal-write-fails");
    const brokenStore: ChannelOutboundReceiptStore = {
      ...sqliteChannelOutboundReceiptStore,
      releaseClaimAsFinal: () => {
        throw new Error("database is locked");
      },
    };

    const kept = await processChannelOutboundJob(job, {
      deliveries: [refusing],
      emitEvent: mock(async () => {}),
      receiptStore: brokenStore,
    });
    // Never acknowledged as refused without the record: an acknowledged job with a released claim reads as "retrying".
    expect(kept).toMatchObject({ disposition: "nak", status: "failed" });
    expect(getChannelOutboundFinalFailure(job.request.idempotencyKey)).toBeNull();

    // Still unable to write: the job stays, the transport is not called again.
    const stillKept = await processChannelOutboundJob(job, {
      deliveries: [refusing],
      emitEvent: mock(async () => {}),
      receiptStore: brokenStore,
    });
    expect(stillKept).toMatchObject({ disposition: "nak", phase: "receipt_write" });
    expect(refusing.deliverText).toHaveBeenCalledTimes(1);

    // The redelivery records the refusal it knows and acknowledges it, without sending again.
    const recorded = await processChannelOutboundJob(job, { deliveries: [refusing], emitEvent: mock(async () => {}) });
    expect(recorded).toMatchObject({ disposition: "ack", retryable: false, status: "failed" });
    expect(getChannelOutboundFinalFailure(job.request.idempotencyKey)?.error).toContain("account_inactive");
    expect(refusing.deliverText).toHaveBeenCalledTimes(1);
  });

  it("converges to a recorded refusal when another runner, without the lost refusal, sends again and is refused again", async () => {
    resetUnrecordedFinalRefusalsForTests();
    const notPaired: NativeTextDelivery = {
      channelId: "slack",
      supports: () => true,
      deliverText: mock(async () => {
        throw new Error("Slack chat.postMessage failed: account_inactive");
      }),
    };
    const job = withKey(makeJob(), "refusal-lost-across-runners");
    const brokenStore: ChannelOutboundReceiptStore = {
      ...sqliteChannelOutboundReceiptStore,
      releaseClaimAsFinal: () => {
        throw new Error("database is locked");
      },
    };
    const first = await processChannelOutboundJob(job, {
      deliveries: [notPaired],
      emitEvent: mock(async () => {}),
      receiptStore: brokenStore,
    });
    expect(first).toMatchObject({ disposition: "nak" });
    // Another runner process: it never saw the refusal the first one could not write.
    resetUnrecordedFinalRefusalsForTests();

    const second = await processChannelOutboundJob(job, {
      deliveries: [notPaired],
      emitEvent: mock(async () => {}),
      now: () => Date.now() + 6 * 60_000,
    });

    expect(second).toMatchObject({ disposition: "ack", retryable: false, status: "failed" });
    expect(getChannelOutboundFinalFailure(job.request.idempotencyKey)?.error).toContain("account_inactive");
    // At most one more attempt, refused again; a third delivery never reaches the transport.
    expect(notPaired.deliverText).toHaveBeenCalledTimes(2);
    await processChannelOutboundJob(job, { deliveries: [notPaired], emitEvent: mock(async () => {}) });
    expect(notPaired.deliverText).toHaveBeenCalledTimes(2);
  });

  it("keeps the receipt of a send that asks for it (retainReceipt) through the receipt pruning, with its message id", async () => {
    const delivery: NativeTextDelivery = {
      channelId: "slack",
      supports: () => true,
      deliverText: mock(async () => ({ provider: "slack", messageId: "m1", platformMessageId: "1796.000001" })),
    };
    const kept = withKey(makeJob(), "notice-kept");
    kept.request.retainReceipt = true;
    const plain = withKey(makeJob(), "notice-plain");
    await processChannelOutboundJob(kept, {
      deliveries: [delivery],
      emitEvent: mock(async () => {}),
      persistDeliveredMessage: () => ({}),
    });
    await processChannelOutboundJob(plain, {
      deliveries: [delivery],
      emitEvent: mock(async () => {}),
      persistDeliveredMessage: () => ({}),
    });

    const later = Date.now() + 60 * 24 * 60 * 60_000;
    pruneExpiredChannelOutboundReceipts(later - 1, later);

    expect(getChannelOutboundReceipt("notice-kept")).toMatchObject({
      retainIdentity: true,
      platformMessageId: "1796.000001",
    });
    expect(getChannelOutboundReceipt("notice-plain")).toBeNull();
  });

  it("never sends again a job the channel already refused for good (an acknowledgement lost after the refusal)", async () => {
    let calls = 0;
    const flipping: NativeTextDelivery = {
      channelId: "slack",
      supports: () => true,
      deliverText: mock(async () => {
        calls++;
        if (calls === 1) throw new Error("Slack chat.postMessage failed: account_inactive");
        return { provider: "slack", messageId: "m1", platformMessageId: "1.2" };
      }),
    };
    const job = withKey(makeJob(), "refused-then-redelivered");
    const first = await processChannelOutboundJob(job, { deliveries: [flipping], emitEvent: mock(async () => {}) });
    expect(first).toMatchObject({ disposition: "ack", retryable: false });

    const redelivered = await processChannelOutboundJob(job, {
      deliveries: [flipping],
      emitEvent: mock(async () => {}),
      now: () => Date.now() + 6 * 60_000,
    });
    expect(redelivered).toMatchObject({ disposition: "ack", status: "failed", retryable: false });
    expect(calls).toBe(1);
  });

  it("acknowledges permanent Slack text authentication failures instead of redelivering forever", async () => {
    const emitEvent = mock(async () => {});
    const delivery: NativeTextDelivery = {
      channelId: "slack",
      supports: () => true,
      deliverText: mock(async () => {
        throw new Error("Slack chat.postMessage failed: account_inactive");
      }),
    };

    const result = await processChannelOutboundJob(makeJob(), {
      deliveries: [delivery],
      emitEvent,
      persistDelivery: false,
    });

    expect(result).toMatchObject({
      disposition: "ack",
      status: "failed",
      retryable: false,
      phase: "send",
    });
    expect(emitEvent).toHaveBeenCalledWith(
      "ravi.session.ravi-channels.delivery",
      expect.objectContaining({
        status: "failed",
        retryable: false,
        unavailableReasonCode: "missing_connection",
      }),
    );
  });

  it("invokes Slack reactions.add for scoped native DM and channel react jobs", async () => {
    const addReaction = mock(async () => ({ ok: true }));
    const delivery = new SlackChatActionDelivery({ addReaction } as never, {
      accountId: "hana-slack",
      routeAccountId: "hana-slack",
      instanceId: "hana-slack",
      connection: "hana-slack-secret",
      instanceAliases: ["0bc9635c-1ee9-42e3-9112-95be9cdb0334", "hana-slack"],
    });
    const wrongWorkspace = new SlackChatActionDelivery(
      {
        addReaction: mock(async () => {
          throw new Error("wrong Slack workspace");
        }),
      } as never,
      {
        accountId: "other-slack",
        routeAccountId: "other-slack",
        instanceId: "other-slack",
        connection: "other-secret",
        instanceAliases: ["11111111-2222-3333-4444-555555555555", "other-slack"],
      },
    );
    const emitEvent = mock(async () => {});

    const dm = await processChannelOutboundJob(
      makeReactJob({
        accountId: "hana-slack",
        instanceId: "0bc9635c-1ee9-42e3-9112-95be9cdb0334",
        chatId: "D123~1711111111.000100",
        canonicalChatId: "chat_slack_D123",
        emoji: "👍",
      }),
      {
        deliveries: [],
        actionDeliveries: [wrongWorkspace, delivery],
        emitEvent,
        persistDelivery: false,
      },
    );
    const channel = await processChannelOutboundJob(
      makeReactJob({
        accountId: "hana-slack",
        instanceId: "hana-slack",
        chatId: "C123#1711111110.000010",
        canonicalChatId: "chat_slack_C123",
        emoji: "thumbsup",
        providerMessageId: "1711111111.000200",
      }),
      {
        deliveries: [],
        actionDeliveries: [wrongWorkspace, delivery],
        emitEvent,
        persistDelivery: false,
      },
    );

    expect(dm).toEqual({ disposition: "ack", status: "delivered", retryable: false });
    expect(channel).toEqual({ disposition: "ack", status: "delivered", retryable: false });
    expect(addReaction).toHaveBeenNthCalledWith(1, {
      channel: "D123",
      timestamp: "1711111111.000100",
      name: "+1",
    });
    expect(addReaction).toHaveBeenNthCalledWith(2, {
      channel: "C123",
      timestamp: "1711111111.000200",
      name: "+1",
    });
    expect(emitEvent).toHaveBeenCalledWith(
      "ravi.session.ravi-channels.delivery",
      expect.objectContaining({
        status: "delivered",
        actionId: "message.react",
        providerMessageId: "1711111111.000100",
      }),
    );
  });

  it("treats a Slack react payload with ok:false as a terminal send failure", async () => {
    const emitEvent = mock(async () => {});
    const addReaction = mock(async () => ({ ok: false, error: "invalid_name" }));
    const delivery = new SlackChatActionDelivery({ addReaction } as never, {
      accountId: "hana-slack",
      instanceId: "hana-slack",
      connection: "hana-slack",
      instanceAliases: ["hana-slack"],
    });

    const result = await processChannelOutboundJob(
      makeReactJob({
        accountId: "hana-slack",
        instanceId: "hana-slack",
        chatId: "D123",
        emoji: "thumbsup",
      }),
      {
        deliveries: [],
        actionDeliveries: [delivery],
        emitEvent,
        persistDelivery: false,
      },
    );

    expect(addReaction).toHaveBeenCalledWith({
      channel: "D123",
      timestamp: "1711111111.000100",
      name: "+1",
    });
    expect(result).toMatchObject({
      disposition: "ack",
      status: "failed",
      retryable: false,
      phase: "send",
      error: expect.stringContaining("invalid_name"),
    });
    expect(emitEvent).toHaveBeenCalledWith(
      "ravi.session.ravi-channels.delivery",
      expect.objectContaining({
        status: "failed",
        reason: "send_error",
        retryable: false,
        unavailableReasonCode: "invalid_target",
        actionId: "message.react",
      }),
    );
  });

  it("rejects persist of a Slack react that Slack did not accept", () => {
    expect(() =>
      persistDeliveredChatAction(makeReactJob(), {
        provider: "slack",
        platformMessageId: "1711111111.000100",
        raw: { ok: false, error: "invalid_name" },
      }),
    ).toThrow(/Slack reaction was not accepted: invalid_name/);
    expect(
      persistDeliveredChatAction(makeReactJob(), {
        provider: "slack",
        platformMessageId: "1711111111.000100",
        raw: { ok: false, error: "already_reacted" },
      }),
    ).toMatchObject({ platformMessageId: "1711111111.000100" });
  });

  it("acks a terminal Slack react failure instead of treating the queue as success", async () => {
    const emitEvent = mock(async () => {});
    const delivery = new SlackChatActionDelivery(
      {
        addReaction: mock(async () => {
          throw new Error("Slack reactions.add failed: invalid_name");
        }),
      } as never,
      {
        accountId: "hana-slack",
        instanceId: "hana-slack",
        connection: "hana-slack",
        instanceAliases: ["hana-slack"],
      },
    );

    const result = await processChannelOutboundJob(
      makeReactJob({
        accountId: "hana-slack",
        instanceId: "hana-slack",
        chatId: "D123",
        emoji: "thumbsup",
      }),
      {
        deliveries: [],
        actionDeliveries: [delivery],
        emitEvent,
        persistDelivery: false,
      },
    );

    expect(result).toMatchObject({
      disposition: "ack",
      status: "failed",
      retryable: false,
      phase: "send",
      error: expect.stringContaining("invalid_name"),
    });
    expect(emitEvent).toHaveBeenCalledWith(
      "ravi.session.ravi-channels.delivery",
      expect.objectContaining({
        status: "failed",
        reason: "send_error",
        retryable: false,
        unavailableReasonCode: "invalid_target",
        actionId: "message.react",
      }),
    );
  });

  it("dispatches chat actions only through a matching native action adapter", async () => {
    const emitEvent = mock(async () => {});
    const actionDelivery = makeActionDelivery();
    const job = makeActionJob();

    const result = await processChannelOutboundJob(job, {
      deliveries: [],
      actionDeliveries: [actionDelivery],
      emitEvent,
      persistDelivery: false,
    });

    expect(result).toEqual({ disposition: "ack", status: "delivered", retryable: false });
    expect(actionDelivery.executeChatAction).toHaveBeenCalledWith({
      sessionName: "ravi-channels",
      emitId: "chat-action:test",
      idempotencyKey: job.request.idempotencyKey,
      target: job.request.target,
      action: job.request.content,
    });
    expect(emitEvent).toHaveBeenCalledWith(
      "ravi.session.ravi-channels.delivery",
      expect.objectContaining({
        status: "delivered",
        contentType: "chat_action",
        actionId: "message.edit",
        providerMessageId: "1711111111.000100",
      }),
    );
  });

  it("acknowledges terminal Slack action permission failures with a stable reason code", async () => {
    const emitEvent = mock(async () => {});
    const actionDelivery = makeActionDelivery();
    actionDelivery.executeChatAction = mock(async () => {
      throw new Error("Slack chat.update failed: missing_scope (needed=chat:write)");
    });

    const result = await processChannelOutboundJob(makeActionJob(), {
      deliveries: [],
      actionDeliveries: [actionDelivery],
      emitEvent,
      persistDelivery: false,
    });

    expect(result).toMatchObject({
      disposition: "ack",
      status: "failed",
      retryable: false,
      phase: "send",
    });
    expect(emitEvent).toHaveBeenCalledWith(
      "ravi.session.ravi-channels.delivery",
      expect.objectContaining({
        status: "failed",
        retryable: false,
        unavailableReasonCode: "missing_scope",
      }),
    );
  });

  describe("durable post-send receipts", () => {
    let stateDir: string | null = null;

    beforeEach(async () => {
      stateDir = await createIsolatedRaviState("ravi-outbound-receipts-");
    });

    afterEach(async () => {
      await cleanupIsolatedRaviState(stateDir);
      stateDir = null;
    });

    function managedEdit() {
      const record = createSlackThreadLifecycle({
        requestId: "slack-thread:inactive",
        parentSessionKey: "ravi-channels",
        parentSessionName: "ravi-channels",
        accountId: "T1",
        instanceId: "slack-main",
        platformChatId: "C123",
        initialPrompt: "Test edit",
      });
      const revision = claimCardEdit(record, "first", "running", Date.now());
      const base = makeActionJob();
      const action = base.request.content;
      if (!revision || action.type !== "chat_action" || action.actionId !== "message.edit")
        throw new Error("bad fixture");
      const job: ChannelOutboundJob = {
        ...base,
        request: {
          ...base.request,
          content: { ...action, threadCard: { status: "open" }, threadCardRevision: revision },
        },
      };
      return { job, record };
    }

    function editOptions(reply: () => Promise<Response>) {
      const client = new SlackWebApiClient({
        appToken: "fixture",
        botToken: "fixture",
        fetchImpl: Object.assign(reply, { preconnect: () => {} }),
      });
      return {
        deliveries: [],
        actionDeliveries: [new SlackChatActionDelivery(client)],
        persistDeliveredChatAction: mock(() => ({ canonicalMessageId: "cm_123" })),
        emitEvent: mock(async () => {}),
      };
    }

    it("records is_inactive before ACK and never reclaims the same card after restart", async () => {
      const { job, record } = managedEdit();
      const reply = mock(async () => Response.json({ ok: false, error: "is_inactive" }));
      const options = editOptions(reply);
      const failed = { disposition: "ack", status: "failed", retryable: false, phase: "send" };
      expect(await processChannelOutboundJob(job, options)).toMatchObject(failed);
      expect(options.persistDeliveredChatAction).not.toHaveBeenCalled();
      const key = job.request.idempotencyKey;
      const owner = getChannelOutboundReceipt(key)?.claimOwner;
      expect(owner).toBeTruthy();
      closeRouterDb();
      resetUnrecordedFinalRefusalsForTests();
      expect(getChannelOutboundFinalFailure(key)?.error).toContain("is_inactive");
      const later = Date.now() + 3_600_000;
      expect(dueCardRetries(later)).not.toContain(record.requestId);
      expect(claimCardEdit(record, "first", "running", later)).toBeNull();
      expect(await processChannelOutboundJob(job, { ...editOptions(reply), now: () => later })).toMatchObject(failed);
      expect(getChannelOutboundReceipt(key)?.claimOwner).toBe(owner);
      expect(reply).toHaveBeenCalledTimes(1);
    });

    it("keeps the is_inactive refusal across restart if releasing the claim fails", async () => {
      const { job } = managedEdit();
      const reply = mock(async () => Response.json({ ok: false, error: "is_inactive" }));
      const first = await processChannelOutboundJob(job, {
        ...editOptions(reply),
        receiptStore: {
          ...sqliteChannelOutboundReceiptStore,
          releaseClaimAsFinal: () => {
            throw new Error("claim release unavailable");
          },
        },
      });
      expect(first.disposition).toBe("nak");
      resetUnrecordedFinalRefusalsForTests();
      closeRouterDb();
      expect(await processChannelOutboundJob(job, editOptions(reply))).toMatchObject({
        disposition: "ack",
        status: "failed",
        retryable: false,
        error: "Slack chat.update failed: is_inactive",
      });
      expect(reply).toHaveBeenCalledTimes(1);
    });

    it("rolls back the is_inactive refusal if stopping the revision fails", async () => {
      const { job, record } = managedEdit();
      getDb().exec(`CREATE TEMP TRIGGER fail_stop BEFORE UPDATE OF retry_at ON slack_thread_card_updates
        WHEN NEW.retry_at IS NULL BEGIN SELECT RAISE(ABORT, 'cannot stop card'); END`);
      const options = editOptions(async () => Response.json({ ok: false, error: "is_inactive" }));
      expect(await processChannelOutboundJob(job, options)).toMatchObject({ disposition: "nak", retryable: true });
      closeRouterDb();
      expect(getChannelOutboundFinalFailure(job.request.idempotencyKey)).toBeNull();
      expect(isCardEditPending(record.requestId, "first")).toBe(true);
    });

    it("retries transient card edits even if the error detail mentions is_inactive", async () => {
      const { job, record } = managedEdit();
      const reply = mock(async () => Response.json({ ok: false, error: "internal_error", provided: "is_inactive" }));
      expect(await processChannelOutboundJob(job, editOptions(reply))).toMatchObject({
        disposition: "nak",
        retryable: true,
        phase: "send",
      });
      closeRouterDb();
      expect(getChannelOutboundFinalFailure(job.request.idempotencyKey)).toBeNull();
      expect(isCardEditPending(record.requestId, "first")).toBe(true);
      const retry = editOptions(async () => Response.json({ ok: true, channel: "C123", ts: "1711111111.000100" }));
      expect(await processChannelOutboundJob(job, { ...retry, now: () => Date.now() + 60_000 })).toMatchObject({
        disposition: "ack",
        status: "delivered",
      });
      expect(retry.persistDeliveredChatAction).toHaveBeenCalledTimes(1);
      expect(isCardEditPending(record.requestId, "first")).toBe(false);
    });

    it("drain waits for an admitted delivery callback and its durable complete receipt before ACK", async () => {
      let finishCallback!: () => void;
      const callback = new Promise<void>((resolve) => {
        finishCallback = resolve;
      });
      const job = makeJob();
      const consumer = new ChannelOutboundConsumer({
        deliveries: [makeDelivery()],
        emitEvent: async () => callback,
        flushNats: async () => {},
        recordDeliveryTrace: () => null,
        knowledgeGuard: () => null,
        persistDeliveredMessage: () => ({ canonicalMessageId: "message-drain" }),
      });
      const message = { ack: mock(() => {}), nak: mock(() => {}) };
      const processing = consumer.processMessage(job, message);
      const draining = consumer.requestDrain();
      expect(consumer.drainStatus()).toMatchObject({ phase: "draining", pending: 1 });
      expect(message.ack).not.toHaveBeenCalled();
      finishCallback();
      await processing;
      expect(await draining).toMatchObject({ completed: 1 });
      expect(getChannelOutboundReceipt(job.request.idempotencyKey)?.state).toBe("complete");
      expect(message.ack).toHaveBeenCalledTimes(1);
    });

    it("a caught receipt failure blocks drain while retaining the queue for retry", async () => {
      const consumer = new ChannelOutboundConsumer({
        deliveries: [makeDelivery()],
        emitEvent: async () => {},
        flushNats: async () => {},
        recordDeliveryTrace: () => null,
        knowledgeGuard: () => null,
        receiptStore: {
          ...sqliteChannelOutboundReceiptStore,
          recordSent: () => {
            throw new Error("receipt failed");
          },
        },
      });
      const message = { ack: mock(() => {}), nak: mock(() => {}) };
      const result = await consumer.processMessage(makeJob(), message);
      expect(result.phase).toBe("receipt_write");
      expect(message.ack).not.toHaveBeenCalled();
      expect(message.nak).toHaveBeenCalledTimes(1);
      await expect(consumer.requestDrain()).rejects.toThrow("WORK_DRAIN_UNPROVEN");
    });

    it.each(["persisted", "failed"] as const)(
      "drain requires a claimed missing-adapter job's error record to persist: %s",
      async (persistence) => {
        const job = makeJob();
        sqliteChannelOutboundReceiptStore.claim({
          idempotencyKey: job.request.idempotencyKey,
          requestFingerprint: channelOutboundRequestFingerprint(job),
          owner: "previous-consumer",
          jobId: job.jobId,
          requestId: job.request.requestId,
          sessionName: job.request.origin.sessionName,
          provider: "slack",
          now: 100,
        });
        const recordError = mock<ChannelOutboundReceiptStore["recordError"]>((...args) => {
          if (persistence === "failed") throw new Error("receipt error persistence unavailable");
          return sqliteChannelOutboundReceiptStore.recordError(...args);
        });
        const consumer = new ChannelOutboundConsumer({
          deliveries: [],
          emitEvent: async () => {},
          flushNats: async () => {},
          recordDeliveryTrace: () => null,
          knowledgeGuard: () => null,
          receiptStore: { ...sqliteChannelOutboundReceiptStore, recordError },
        });
        const message = { ack: mock(() => {}), nak: mock(() => {}) };
        const result = await consumer.processMessage(job, message, 2);
        expect(recordError).toHaveBeenCalledTimes(1);
        expect(message.ack).not.toHaveBeenCalled();
        expect(message.nak).toHaveBeenCalledWith(60_000);
        expect(result).toMatchObject({ disposition: "nak", retryable: true, nakDelayMs: 60_000 });
        expect(getChannelOutboundReceipt(job.request.idempotencyKey)?.state).toBe("claimed");
        if (persistence === "failed") {
          expect(result).toMatchObject({
            phase: "receipt_write",
            error: "No native delivery adapter registered for claimed channel: slack",
          });
          await expect(consumer.requestDrain()).rejects.toThrow("WORK_DRAIN_UNPROVEN");
          expect(consumer.drainStatus().failures).toContain("outbound-receipt_write");
        } else {
          expect(result.phase).toBe("adapter_lookup");
          expect(getChannelOutboundReceipt(job.request.idempotencyKey)?.lastErrorPhase).toBe("adapter_lookup");
          expect(await consumer.requestDrain()).toMatchObject({ accepted: 1, completed: 1 });
        }
      },
    );

    it("resumes terminal suppression after telemetry failure without sending or reopening the outbox", async () => {
      const job = makeJob();
      const fingerprint = channelOutboundRequestFingerprint(job);
      saveChannelOutboundPublishJob(job, 100);
      sqliteChannelOutboundReceiptStore.claim({
        idempotencyKey: job.request.idempotencyKey,
        requestFingerprint: fingerprint,
        owner: "policy-runner",
        jobId: job.jobId,
        requestId: job.request.requestId,
        sessionName: job.request.origin.sessionName,
        provider: "slack",
        now: 100,
      });
      sqliteChannelOutboundReceiptStore.markSuppressed({
        idempotencyKey: job.request.idempotencyKey,
        requestFingerprint: fingerprint,
        owner: "policy-runner",
        reason: "slack_bot_reply_cooldown",
        suppressedAt: 110,
      });
      const delivery = makeDelivery();
      const first = await processChannelOutboundJob(job, {
        deliveries: [delivery],
        emitEvent: async () => {
          throw new Error("telemetry disconnected");
        },
      });
      expect(first).toMatchObject({ disposition: "nak", phase: "telemetry_emit" });
      const emitEvent = mock(async () => {});
      const retried = await processChannelOutboundJob(job, { deliveries: [delivery], emitEvent, now: () => 900_000 });
      expect(retried).toMatchObject({ disposition: "ack", status: "dropped", retryable: false });
      expect(delivery.deliverText).not.toHaveBeenCalled();
      expect(getChannelOutboundReceipt(job.request.idempotencyKey)).toMatchObject({
        state: "suppressed",
        completedAt: 110,
      });
      expect(getChannelOutboundPublishJob(job.request.idempotencyKey)).toMatchObject({ status: "suppressed" });
      expect(emitEvent).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          status: "dropped",
          policyDisposition: "suppressed",
          reason: "slack_bot_reply_cooldown",
        }),
      );
    });

    it("retries only telemetry for a permanent integrity tombstone without policy suppression", async () => {
      const job = makeJob();
      const fingerprint = channelOutboundRequestFingerprint(job);
      const reason = "slack_bot_reply_egress_content_conflict";
      saveChannelOutboundPublishJob(job, 100);
      sqliteChannelOutboundReceiptStore.claim({
        idempotencyKey: job.request.idempotencyKey,
        requestFingerprint: fingerprint,
        owner: "integrity-runner",
        jobId: job.jobId,
        requestId: job.request.requestId,
        sessionName: job.request.origin.sessionName,
        provider: "slack",
        now: 100,
      });
      sqliteChannelOutboundReceiptStore.markSuppressed({
        idempotencyKey: job.request.idempotencyKey,
        requestFingerprint: fingerprint,
        owner: "integrity-runner",
        reason,
        suppressedAt: 110,
      });
      const delivery = makeDelivery();
      const first = await processChannelOutboundJob(job, {
        deliveries: [delivery],
        emitEvent: async () => {
          throw new Error("telemetry disconnected");
        },
      });
      expect(first).toMatchObject({ disposition: "nak", status: "failed", retryable: false, phase: "telemetry_emit" });
      const ack = mock(() => {});
      const nak = mock((_delayMs?: number) => {});
      acknowledgeChannelOutboundMessage({ ack, nak }, first);
      expect(ack).not.toHaveBeenCalled();
      expect(nak).toHaveBeenCalledWith(2000);
      const emitEvent = mock(async (_topic: string, _data: Record<string, unknown>) => {});
      const retried = await processChannelOutboundJob(job, { deliveries: [delivery], emitEvent });
      expect(retried).toMatchObject({ disposition: "ack", status: "failed", retryable: false, error: reason });
      expect(delivery.deliverText).not.toHaveBeenCalled();
      expect(getChannelOutboundReceipt(job.request.idempotencyKey)?.suppressionReason).toBe(reason);
      expect(getChannelOutboundPublishJob(job.request.idempotencyKey)?.status).toBe("pending");
      expect(emitEvent.mock.calls[0]?.[1]).toMatchObject({ status: "failed", reason, retryable: false });
      expect(emitEvent.mock.calls[0]?.[1].policyDisposition).toBeUndefined();
    });

    it("delivers once from a fresh ledger and exposes canonical provider identity in telemetry", async () => {
      const delivery = makeDelivery();
      const emitEvent = mock(async () => {});
      const persist = mock(() => ({
        canonicalMessageId: "cm_123",
        platformMessageId: "1711111111.000100",
        providerTimestamp: 1_711_111_111_000,
      }));
      const recordTrace = mock(() => null);

      const first = await processChannelOutboundJob(makeJob(), {
        deliveries: [delivery],
        emitEvent,
        persistDeliveredMessage: persist,
        recordDeliveryTrace: recordTrace,
      });
      const repeated = await processChannelOutboundJob(makeJob(), {
        deliveries: [delivery],
        emitEvent,
        persistDeliveredMessage: persist,
        recordDeliveryTrace: recordTrace,
      });

      expect(first).toEqual({ disposition: "ack", status: "delivered", retryable: false });
      expect(repeated).toEqual({ disposition: "ack", status: "delivered", retryable: false });
      expect(delivery.deliverText).toHaveBeenCalledTimes(1);
      expect(persist).toHaveBeenCalledTimes(1);
      expect(recordTrace).toHaveBeenCalledTimes(1);
      expect(emitEvent).toHaveBeenCalledTimes(1);
      expect(emitEvent).toHaveBeenCalledWith(
        "ravi.session.ravi-channels.delivery",
        expect.objectContaining({
          canonicalMessageId: "cm_123",
          messageId: "slack:C123:1711111111.000100",
          platformMessageId: "1711111111.000100",
          providerMessageId: "1711111111.000100",
          providerTimestamp: 1_711_111_111_000,
          idempotencyKey: makeJob().request.idempotencyKey,
        }),
      );
      expect(recordTrace).toHaveBeenCalledWith(
        expect.objectContaining({
          delivery: expect.objectContaining({
            canonicalMessageId: "cm_123",
            platformMessageId: "1711111111.000100",
            providerMessageId: "1711111111.000100",
            providerTimestamp: 1_711_111_111_000,
            idempotencyKey: makeJob().request.idempotencyKey,
          }),
        }),
      );
      expect(getChannelOutboundReceipt(makeJob().request.idempotencyKey)).toMatchObject({
        state: "complete",
        canonicalMessageId: "cm_123",
        platformMessageId: "1711111111.000100",
        providerTimestamp: 1_711_111_111_000,
      });
    });

    it("marks a scoped Slack react complete only after reactions.add succeeds", async () => {
      const addReaction = mock(async () => ({ ok: true }));
      const delivery = new SlackChatActionDelivery({ addReaction } as never, {
        accountId: "hana-slack",
        instanceId: "hana-slack",
        instanceAliases: ["0bc9635c-1ee9-42e3-9112-95be9cdb0334", "hana-slack"],
      });
      const job = makeReactJob({
        accountId: "hana-slack",
        instanceId: "0bc9635c-1ee9-42e3-9112-95be9cdb0334",
        chatId: "D123",
        emoji: "thumbsup",
      });

      const first = await processChannelOutboundJob(job, {
        deliveries: [],
        actionDeliveries: [delivery],
        emitEvent: mock(async () => {}),
        recordDeliveryTrace: () => null,
      });
      const repeated = await processChannelOutboundJob(job, {
        deliveries: [],
        actionDeliveries: [delivery],
        emitEvent: mock(async () => {}),
        recordDeliveryTrace: () => null,
      });

      expect(first).toEqual({ disposition: "ack", status: "delivered", retryable: false });
      expect(repeated).toEqual({ disposition: "ack", status: "delivered", retryable: false });
      expect(addReaction).toHaveBeenCalledTimes(1);
      expect(addReaction).toHaveBeenCalledWith({
        channel: "D123",
        timestamp: "1711111111.000100",
        name: "+1",
      });
      expect(getChannelOutboundReceipt(job.request.idempotencyKey)).toMatchObject({
        state: "complete",
        platformMessageId: "1711111111.000100",
      });
      expect(getChannelOutboundReceipt(job.request.idempotencyKey)?.lastErrorMessage).toBeUndefined();
    });

    it("does not treat a completed react receipt with a terminal send error as delivered", async () => {
      const delivery = new SlackChatActionDelivery({
        addReaction: mock(async () => {
          throw new Error("must not call Slack after a terminal receipt");
        }),
      } as never);
      sqliteChannelOutboundReceiptStore.claim({
        idempotencyKey: makeReactJob().request.idempotencyKey,
        requestFingerprint: channelOutboundRequestFingerprint(makeReactJob()),
        owner: "runner-1",
        jobId: makeReactJob().jobId,
        requestId: makeReactJob().request.requestId,
        sessionName: "ravi-channels",
        provider: "slack",
      });
      sqliteChannelOutboundReceiptStore.recordSent({
        idempotencyKey: makeReactJob().request.idempotencyKey,
        requestFingerprint: channelOutboundRequestFingerprint(makeReactJob()),
        owner: "runner-1",
        provider: "slack",
        platformMessageId: "1711111111.000100",
        sentAt: 100,
      });
      markChannelOutboundReceiptTerminalError(
        makeReactJob().request.idempotencyKey,
        "send",
        "Slack reactions.add failed: invalid_name",
        120,
      );

      const result = await processChannelOutboundJob(makeReactJob(), {
        deliveries: [],
        actionDeliveries: [delivery],
        emitEvent: mock(async () => {}),
        recordDeliveryTrace: () => null,
      });

      expect(result).toMatchObject({
        disposition: "ack",
        status: "failed",
        retryable: false,
        error: "Slack reactions.add failed: invalid_name",
        phase: "send",
      });
    });

    it("uses the receipt ledger to execute and persist a native chat action once", async () => {
      const delivery = makeActionDelivery();
      const persist = mock(() => ({
        canonicalMessageId: "cm_123",
        platformMessageId: "1711111111.000100",
      }));
      const emitEvent = mock(async () => {});
      const recordTrace = mock(() => null);

      const first = await processChannelOutboundJob(makeActionJob(), {
        deliveries: [],
        actionDeliveries: [delivery],
        persistDeliveredChatAction: persist,
        emitEvent,
        recordDeliveryTrace: recordTrace,
      });
      const repeated = await processChannelOutboundJob(makeActionJob(), {
        deliveries: [],
        actionDeliveries: [delivery],
        persistDeliveredChatAction: persist,
        emitEvent,
        recordDeliveryTrace: recordTrace,
      });

      expect(first).toEqual({ disposition: "ack", status: "delivered", retryable: false });
      expect(repeated).toEqual({ disposition: "ack", status: "delivered", retryable: false });
      expect(delivery.executeChatAction).toHaveBeenCalledTimes(1);
      expect(persist).toHaveBeenCalledTimes(1);
      expect(emitEvent).toHaveBeenCalledTimes(1);
      expect(getChannelOutboundReceipt(makeActionJob().request.idempotencyKey)).toMatchObject({
        state: "complete",
        canonicalMessageId: "cm_123",
        platformMessageId: "1711111111.000100",
      });
    });

    it("persists a created Slack root before handing the thread request to the daemon", async () => {
      getOrCreateSession("ravi-channels", "main", "/tmp/main", { name: "ravi-channels" });
      const rootChat = dbUpsertChat({
        channel: "slack",
        instanceId: "slack-main",
        platformChatId: "C123",
        chatType: "channel",
      });
      attachChatToSession({
        sessionKey: "ravi-channels",
        chatId: rootChat.id,
        attachedByType: "system",
        setOutputTarget: true,
      });
      createSlackThreadLifecycle({
        requestId: "slack-thread:req-1",
        parentSessionKey: "ravi-channels",
        parentSessionName: "ravi-channels",
        accountId: "T1",
        instanceId: "slack-main",
        platformChatId: "C123",
        rootCanonicalChatId: rootChat.id,
        initialPrompt: "Investigate this branch",
      });
      const delivery: NativeChatActionDelivery = {
        channelId: "slack",
        supports: () => true,
        executeChatAction: mock(async () => ({
          provider: "slack",
          messageId: "1713000000.000100",
          platformMessageId: "1713000000.000100",
          providerTimestamp: 1_713_000_000_000,
        })),
      };
      const emitEvent = mock(async () => {});
      const job = makeThreadCreateJob();

      const first = await processChannelOutboundJob(job, {
        deliveries: [],
        actionDeliveries: [delivery],
        emitEvent,
        recordDeliveryTrace: () => null,
      });
      const repeated = await processChannelOutboundJob(job, {
        deliveries: [],
        actionDeliveries: [delivery],
        emitEvent,
        recordDeliveryTrace: () => null,
      });

      expect(first).toEqual({ disposition: "ack", status: "delivered", retryable: false });
      expect(repeated).toEqual({ disposition: "ack", status: "delivered", retryable: false });
      expect(delivery.executeChatAction).toHaveBeenCalledTimes(1);
      expect(getSlackThreadLifecycle("slack-thread:req-1")).toMatchObject({
        status: "root_delivered",
        providerThreadId: "1713000000.000100",
        canonicalRootMessageId: expect.any(String),
      });
      expect(emitEvent).toHaveBeenCalledWith(
        "ravi.session.ravi-channels.delivery",
        expect.objectContaining({
          status: "delivered",
          requestId: "slack-thread:req-1",
          actionId: "thread.create",
          providerMessageId: "1713000000.000100",
        }),
      );
    });

    it("naks an emit failure and resumes telemetry without sending or persisting twice", async () => {
      const delivery = makeDelivery();
      let emitAttempts = 0;
      const emitEvent = mock(async () => {
        emitAttempts++;
        if (emitAttempts === 1) throw new Error("NATS unavailable");
      });
      const persist = mock(() => ({
        canonicalMessageId: "cm_123",
        platformMessageId: "1711111111.000100",
        providerTimestamp: 1_711_111_111_000,
      }));
      const recordTrace = mock(() => null);

      const failed = await processChannelOutboundJob(makeJob(), {
        deliveries: [delivery],
        emitEvent,
        persistDeliveredMessage: persist,
        recordDeliveryTrace: recordTrace,
      });
      expect(failed).toMatchObject({
        disposition: "nak",
        status: "delivered",
        retryable: true,
        phase: "telemetry_emit",
        error: "NATS unavailable",
      });
      expect(getChannelOutboundReceipt(makeJob().request.idempotencyKey)).toMatchObject({
        state: "persisted",
        lastErrorPhase: "telemetry_emit",
        traceRecordedAt: expect.any(Number),
      });

      const retried = await processChannelOutboundJob(makeJob(), {
        deliveries: [delivery],
        emitEvent,
        persistDeliveredMessage: persist,
        recordDeliveryTrace: recordTrace,
      });

      expect(retried).toEqual({ disposition: "ack", status: "delivered", retryable: false });
      expect(delivery.deliverText).toHaveBeenCalledTimes(1);
      expect(persist).toHaveBeenCalledTimes(1);
      expect(recordTrace).toHaveBeenCalledTimes(1);
      expect(emitEvent).toHaveBeenCalledTimes(2);
      expect(getChannelOutboundReceipt(makeJob().request.idempotencyKey)).toMatchObject({ state: "complete" });
    });

    it("waits for the NATS flush before completing and re-emits telemetry after a failed flush", async () => {
      const order: string[] = [];
      const delivery = makeDelivery();
      const emitEvent = mock(async () => {
        order.push("emit");
      });
      let flushAttempts = 0;
      const flushNats = mock(async () => {
        order.push("flush");
        flushAttempts++;
        if (flushAttempts === 1) throw new Error("NATS flush unavailable");
      });
      const receiptStore: ChannelOutboundReceiptStore = {
        ...sqliteChannelOutboundReceiptStore,
        markComplete: (idempotencyKey, completedAt) => {
          order.push("complete");
          return sqliteChannelOutboundReceiptStore.markComplete(idempotencyKey, completedAt);
        },
      };

      const failed = await processChannelOutboundJob(makeJob(), {
        deliveries: [delivery],
        emitEvent,
        flushNats,
        receiptStore,
        persistDeliveredMessage: () => ({}),
        recordDeliveryTrace: () => null,
      });

      expect(failed).toMatchObject({
        disposition: "nak",
        status: "delivered",
        retryable: true,
        phase: "telemetry_emit",
        error: "NATS flush unavailable",
      });
      expect(order).toEqual(["emit", "flush"]);
      expect(getChannelOutboundReceipt(makeJob().request.idempotencyKey)).toMatchObject({
        state: "persisted",
        lastErrorPhase: "telemetry_emit",
      });

      const retried = await processChannelOutboundJob(makeJob(), {
        deliveries: [delivery],
        emitEvent,
        flushNats,
        receiptStore,
        persistDeliveredMessage: () => ({}),
        recordDeliveryTrace: () => null,
      });

      expect(retried).toEqual({ disposition: "ack", status: "delivered", retryable: false });
      expect(order).toEqual(["emit", "flush", "emit", "flush", "complete"]);
      expect(delivery.deliverText).toHaveBeenCalledTimes(1);
      expect(emitEvent).toHaveBeenCalledTimes(2);
      expect(flushNats).toHaveBeenCalledTimes(2);
      expect(getChannelOutboundReceipt(makeJob().request.idempotencyKey)).toMatchObject({ state: "complete" });
    });

    it("naks canonical persistence failure and resumes it without a second provider send", async () => {
      const delivery = makeDelivery();
      let persistAttempts = 0;
      const persist = mock(() => {
        persistAttempts++;
        if (persistAttempts === 1) throw new Error("SQLite busy");
        return {
          canonicalMessageId: "cm_123",
          platformMessageId: "1711111111.000100",
          providerTimestamp: 1_711_111_111_000,
        };
      });
      const emitEvent = mock(async () => {});
      const recordTrace = mock(() => null);

      const failed = await processChannelOutboundJob(makeJob(), {
        deliveries: [delivery],
        emitEvent,
        persistDeliveredMessage: persist,
        recordDeliveryTrace: recordTrace,
      });
      expect(failed).toMatchObject({
        disposition: "nak",
        status: "delivered",
        retryable: true,
        phase: "canonical_persist",
        error: "SQLite busy",
      });
      expect(getChannelOutboundReceipt(makeJob().request.idempotencyKey)).toMatchObject({
        state: "sent",
        lastErrorPhase: "canonical_persist",
      });

      const retried = await processChannelOutboundJob(makeJob(), {
        deliveries: [delivery],
        emitEvent,
        persistDeliveredMessage: persist,
        recordDeliveryTrace: recordTrace,
      });

      expect(retried).toEqual({ disposition: "ack", status: "delivered", retryable: false });
      expect(delivery.deliverText).toHaveBeenCalledTimes(1);
      expect(persist).toHaveBeenCalledTimes(2);
      expect(recordTrace).toHaveBeenCalledTimes(1);
      expect(emitEvent).toHaveBeenCalledTimes(1);
    });

    it("allows only one active runner to call the provider for an idempotency key", async () => {
      let releaseSend!: () => void;
      let markStarted!: () => void;
      const sendReleased = new Promise<void>((resolve) => {
        releaseSend = resolve;
      });
      const sendStarted = new Promise<void>((resolve) => {
        markStarted = resolve;
      });
      const delivery: NativeTextDelivery = {
        channelId: "slack",
        supports: () => true,
        deliverText: mock(async () => {
          markStarted();
          await sendReleased;
          return {
            provider: "slack",
            platformMessageId: "1711111111.000100",
            providerTimestamp: 1_711_111_111_000,
          };
        }),
      };
      const emitEvent = mock(async () => {});
      const persist = mock(() => ({}));
      const firstRun = processChannelOutboundJob(makeJob(), {
        deliveries: [delivery],
        emitEvent,
        persistDeliveredMessage: persist,
        recordDeliveryTrace: () => null,
      });
      await sendStarted;

      const contender = await processChannelOutboundJob(makeJob(), {
        deliveries: [delivery],
        emitEvent,
        persistDeliveredMessage: persist,
        recordDeliveryTrace: () => null,
      });
      expect(contender).toMatchObject({
        disposition: "nak",
        retryable: true,
        phase: "receipt_claim",
      });
      expect(delivery.deliverText).toHaveBeenCalledTimes(1);

      releaseSend();
      await expect(firstRun).resolves.toEqual({ disposition: "ack", status: "delivered", retryable: false });
      expect(delivery.deliverText).toHaveBeenCalledTimes(1);
    });

    it("reclaims an expired lease and reuses the same provider idempotency token", async () => {
      const job = makeJob();
      const fingerprint = channelOutboundRequestFingerprint(job);
      sqliteChannelOutboundReceiptStore.claim({
        idempotencyKey: job.request.idempotencyKey,
        requestFingerprint: fingerprint,
        owner: "dead-runner",
        jobId: job.jobId,
        requestId: job.request.requestId,
        sessionName: job.request.origin.sessionName,
        provider: "slack",
        now: 1,
        leaseMs: 1,
      });
      const delivery = makeDelivery();

      const result = await processChannelOutboundJob(job, {
        deliveries: [delivery],
        emitEvent: async () => {},
        persistDeliveredMessage: () => ({}),
        recordDeliveryTrace: () => null,
      });

      expect(result).toEqual({ disposition: "ack", status: "delivered", retryable: false });
      expect(delivery.deliverText).toHaveBeenCalledWith(
        expect.objectContaining({ idempotencyKey: job.request.idempotencyKey }),
      );
      expect(getChannelOutboundReceipt(job.request.idempotencyKey)).toMatchObject({ state: "complete" });
    });

    it("fails closed when the same idempotency key carries different content", async () => {
      const delivery = makeDelivery();
      const emitEvent = mock(async () => {});
      const firstJob = makeJob();
      const conflictingJob = makeJob();
      if (conflictingJob.request.content.type !== "text") throw new Error("Expected text fixture");
      conflictingJob.request.content.text = "different content";

      await processChannelOutboundJob(firstJob, {
        deliveries: [delivery],
        emitEvent,
        persistDeliveredMessage: () => ({}),
        recordDeliveryTrace: () => null,
      });
      const result = await processChannelOutboundJob(conflictingJob, {
        deliveries: [delivery],
        emitEvent,
        persistDeliveredMessage: () => ({}),
        recordDeliveryTrace: () => null,
      });

      expect(result).toMatchObject({
        disposition: "ack",
        status: "failed",
        retryable: false,
        phase: "receipt_claim",
      });
      expect(delivery.deliverText).toHaveBeenCalledTimes(1);
      expect(emitEvent).toHaveBeenLastCalledWith(
        "ravi.session.ravi-channels.delivery",
        expect.objectContaining({ status: "failed", reason: "idempotency_conflict" }),
      );
    });

    it("recovers a receipt write failure after lease expiry without reporting send_error", async () => {
      const delivery = makeDelivery();
      const emitEvent = mock(async () => {});
      let failReceiptWrite = true;
      const receiptStore: ChannelOutboundReceiptStore = {
        ...sqliteChannelOutboundReceiptStore,
        recordSent: (input) => {
          if (failReceiptWrite) {
            failReceiptWrite = false;
            throw new Error("receipt disk unavailable");
          }
          return sqliteChannelOutboundReceiptStore.recordSent(input);
        },
      };

      const failed = await processChannelOutboundJob(makeJob(), {
        deliveries: [delivery],
        emitEvent,
        receiptStore,
        claimLeaseMs: 1,
        persistDeliveredMessage: () => ({}),
        recordDeliveryTrace: () => null,
      });
      expect(failed).toMatchObject({
        disposition: "nak",
        status: "delivered",
        phase: "receipt_write",
        error: "receipt disk unavailable",
      });
      expect(getChannelOutboundReceipt(makeJob().request.idempotencyKey)).toMatchObject({
        state: "claimed",
        lastErrorPhase: "receipt_write",
      });
      expect(emitEvent).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ reason: "send_error" }));

      await new Promise((resolve) => setTimeout(resolve, 5));
      const retried = await processChannelOutboundJob(makeJob(), {
        deliveries: [delivery],
        emitEvent,
        receiptStore,
        claimLeaseMs: 1,
        persistDeliveredMessage: () => ({}),
        recordDeliveryTrace: () => null,
      });
      expect(retried).toEqual({ disposition: "ack", status: "delivered", retryable: false });
      expect(delivery.deliverText).toHaveBeenCalledTimes(2);
      expect(delivery.deliverText).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({ idempotencyKey: makeJob().request.idempotencyKey }),
      );
      expect(delivery.deliverText).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ idempotencyKey: makeJob().request.idempotencyKey }),
      );
    });

    it("retries an at-least-once trace after trace recording fails", async () => {
      const delivery = makeDelivery();
      let traceAttempts = 0;
      const recordTrace = mock(() => {
        traceAttempts++;
        if (traceAttempts === 1) throw new Error("trace unavailable");
        return null;
      });
      const emitEvent = mock(async () => {});
      const persist = mock(() => ({}));

      const failed = await processChannelOutboundJob(makeJob(), {
        deliveries: [delivery],
        emitEvent,
        persistDeliveredMessage: persist,
        recordDeliveryTrace: recordTrace,
      });
      expect(failed).toMatchObject({ disposition: "nak", phase: "trace_record", status: "delivered" });

      const retried = await processChannelOutboundJob(makeJob(), {
        deliveries: [delivery],
        emitEvent,
        persistDeliveredMessage: persist,
        recordDeliveryTrace: recordTrace,
      });
      expect(retried).toEqual({ disposition: "ack", status: "delivered", retryable: false });
      expect(delivery.deliverText).toHaveBeenCalledTimes(1);
      expect(persist).toHaveBeenCalledTimes(1);
      expect(recordTrace).toHaveBeenCalledTimes(2);
      expect(emitEvent).toHaveBeenCalledTimes(1);
    });

    it("treats delivery telemetry as at-least-once when completing its receipt fails", async () => {
      const delivery = makeDelivery();
      const emitEvent = mock(async () => {});
      const persist = mock(() => ({}));
      const recordTrace = mock(() => null);
      let failComplete = true;
      const receiptStore: ChannelOutboundReceiptStore = {
        ...sqliteChannelOutboundReceiptStore,
        markComplete: (idempotencyKey, completedAt) => {
          if (failComplete) {
            failComplete = false;
            throw new Error("complete write failed");
          }
          return sqliteChannelOutboundReceiptStore.markComplete(idempotencyKey, completedAt);
        },
      };

      const failed = await processChannelOutboundJob(makeJob(), {
        deliveries: [delivery],
        emitEvent,
        receiptStore,
        persistDeliveredMessage: persist,
        recordDeliveryTrace: recordTrace,
      });
      expect(failed).toMatchObject({ disposition: "nak", phase: "receipt_complete", status: "delivered" });

      const retried = await processChannelOutboundJob(makeJob(), {
        deliveries: [delivery],
        emitEvent,
        receiptStore,
        persistDeliveredMessage: persist,
        recordDeliveryTrace: recordTrace,
      });
      expect(retried).toEqual({ disposition: "ack", status: "delivered", retryable: false });
      expect(delivery.deliverText).toHaveBeenCalledTimes(1);
      expect(persist).toHaveBeenCalledTimes(1);
      expect(recordTrace).toHaveBeenCalledTimes(1);
      expect(emitEvent).toHaveBeenCalledTimes(2);
      expect(emitEvent).toHaveBeenNthCalledWith(
        2,
        "ravi.session.ravi-channels.delivery",
        expect.objectContaining({ idempotencyKey: makeJob().request.idempotencyKey }),
      );
    });

    it("completes without canonical identity when the provider omits its platform message id", async () => {
      const delivery: NativeTextDelivery = {
        channelId: "slack",
        supports: () => true,
        deliverText: mock(async () => ({ provider: "slack", messageId: "delivery-only" })),
      };
      const persist = mock(() => ({}));

      const result = await processChannelOutboundJob(makeJob(), {
        deliveries: [delivery],
        emitEvent: async () => {},
        persistDeliveredMessage: persist,
        recordDeliveryTrace: () => null,
      });

      expect(result).toEqual({ disposition: "ack", status: "delivered", retryable: false });
      expect(persist).toHaveBeenCalledWith(makeJob(), { provider: "slack", messageId: "delivery-only" }, "hello Slack");
      expect(getChannelOutboundReceipt(makeJob().request.idempotencyKey)).toMatchObject({
        state: "complete",
        deliveryMessageId: "delivery-only",
      });
      expect(getChannelOutboundReceipt(makeJob().request.idempotencyKey)?.platformMessageId).toBeUndefined();
      expect(getChannelOutboundReceipt(makeJob().request.idempotencyKey)?.canonicalMessageId).toBeUndefined();
    });

    it("acks an unmatchable canonical delivery after send without calling the provider again", async () => {
      const job = makeJob();
      job.request.origin.canonicalMessageId = "cm_missing";
      job.request.target.canonicalChatId = "chat_123";
      const delivery = makeDelivery();
      const emitEvent = mock(async () => {});
      const recordTrace = mock(() => null);

      const first = await processChannelOutboundJob(job, {
        deliveries: [delivery],
        emitEvent,
        flushNats: async () => {},
        recordDeliveryTrace: recordTrace,
      });
      const repeated = await processChannelOutboundJob(job, {
        deliveries: [delivery],
        emitEvent,
        flushNats: async () => {},
        recordDeliveryTrace: recordTrace,
      });

      expect(first).toMatchObject({
        disposition: "ack",
        status: "delivered",
        retryable: false,
        phase: "canonical_persist",
        error: "Canonical outbound message not found: cm_missing",
      });
      expect(repeated).toEqual({ disposition: "ack", status: "delivered", retryable: false });
      expect(delivery.deliverText).toHaveBeenCalledTimes(1);
      expect(recordTrace).toHaveBeenCalledTimes(1);
      expect(emitEvent).toHaveBeenCalledTimes(1);
      expect(emitEvent).toHaveBeenCalledWith(
        "ravi.session.ravi-channels.delivery",
        expect.objectContaining({
          status: "delivered",
          reason: "canonical_persist_rejected",
          phase: "canonical_persist",
          canonicalPersistence: "rejected",
          retryable: false,
          providerMessageId: "1711111111.000100",
          idempotencyKey: job.request.idempotencyKey,
        }),
      );
      expect(getChannelOutboundReceipt(job.request.idempotencyKey)).toMatchObject({
        state: "complete",
        lastErrorPhase: "canonical_persist",
        lastErrorMessage: "Canonical outbound message not found: cm_missing",
      });
      expect(getChannelOutboundReceipt(job.request.idempotencyKey)?.persistedAt).toBeUndefined();
    });

    it("retries only the operator record when permanent canonical rejection telemetry is unavailable", async () => {
      const job = makeJob();
      job.request.origin.canonicalMessageId = "cm_missing";
      job.request.target.canonicalChatId = "chat_123";
      const delivery = makeDelivery();
      const emitEvent = mock(async () => {});
      const recordTrace = mock(() => null);
      let flushAttempts = 0;
      const flushNats = mock(async () => {
        flushAttempts++;
        if (flushAttempts === 1) throw new Error("NATS flush unavailable");
      });

      const failed = await processChannelOutboundJob(job, {
        deliveries: [delivery],
        emitEvent,
        flushNats,
        recordDeliveryTrace: recordTrace,
      });
      expect(failed).toMatchObject({
        disposition: "nak",
        status: "delivered",
        retryable: true,
        phase: "telemetry_emit",
        error: "NATS flush unavailable",
      });
      expect(getChannelOutboundReceipt(job.request.idempotencyKey)).toMatchObject({
        state: "sent",
        lastErrorPhase: "canonical_persist",
        lastErrorMessage: "Canonical outbound message not found: cm_missing",
      });

      const retried = await processChannelOutboundJob(job, {
        deliveries: [delivery],
        emitEvent,
        flushNats,
        recordDeliveryTrace: recordTrace,
      });
      expect(retried).toMatchObject({
        disposition: "ack",
        status: "delivered",
        retryable: false,
        phase: "canonical_persist",
      });
      expect(delivery.deliverText).toHaveBeenCalledTimes(1);
      expect(emitEvent).toHaveBeenCalledTimes(2);
      expect(recordTrace).toHaveBeenCalledTimes(2);
      expect(getChannelOutboundReceipt(job.request.idempotencyKey)).toMatchObject({
        state: "complete",
        lastErrorPhase: "canonical_persist",
        lastErrorMessage: "Canonical outbound message not found: cm_missing",
      });
    });

    it("keeps terminal delivery bound to the accepted canonical chat after the session moves", async () => {
      getOrCreateSession("ravi-channels", "main", "/tmp/main", { name: "ravi-channels" });
      const acceptedChat = dbUpsertChat({
        channel: "slack",
        instanceId: "slack-main",
        platformChatId: "C123",
        chatType: "channel",
      });
      attachChatToSession({
        sessionKey: "ravi-channels",
        chatId: acceptedChat.id,
        attachedByType: "system",
        setOutputTarget: true,
      });
      const assistant = dbUpsertChatMessage({
        chatId: acceptedChat.id,
        channel: "slack",
        instanceId: "slack-main",
        providerMessageId: "channel-runtime-assistant",
        rawChatId: "C123",
        actorType: "agent",
        agentId: "main",
        originSessionKey: "ravi-channels",
        messageType: "text",
        content: { blocks: [{ type: "text", text: "hello Slack" }] },
        rawProvenance: { source: "channel.runtime" },
      });
      const movedChat = dbUpsertChat({
        channel: "slack",
        instanceId: "slack-main",
        platformChatId: "C456",
        chatType: "channel",
      });
      attachChatToSession({
        sessionKey: "ravi-channels",
        chatId: movedChat.id,
        attachedByType: "system",
        setOutputTarget: true,
      });
      const job = makeJob();
      job.request.origin.responsePhase = "final_answer";
      job.request.origin.canonicalMessageId = assistant.canonicalMessageId;
      job.request.target.canonicalChatId = acceptedChat.id;
      const delivery = makeDelivery();

      const result = await processChannelOutboundJob(job, {
        deliveries: [delivery],
        emitEvent: async () => {},
        recordDeliveryTrace: () => null,
      });

      expect(result).toEqual({ disposition: "ack", status: "delivered", retryable: false });
      expect(delivery.deliverText).toHaveBeenCalledTimes(1);
      expect(getChannelOutboundReceipt(job.request.idempotencyKey)).toMatchObject({
        state: "complete",
        canonicalMessageId: assistant.canonicalMessageId,
      });
    });
  });

  it("records the sent provider id as Ravi's, and a failing record never fails the delivery", () => {
    const recordSentMessage = mock(() => undefined);
    const dependencies = {
      resolveContext: () => ({
        agentId: "main",
        canonicalChatId: "chat_123",
        originSessionKey: "agent:main:slack:slack-main:C123",
        agentIdentity: null,
      }),
      getChatMessage: mock(() => null),
      saveMessageMeta: mock(() => undefined) as never,
      upsertChatMessage: mock(() => ({ canonicalMessageId: "cm_1", providerMessageId: "1711111111.000100" })) as never,
      recordSentMessage: recordSentMessage as never,
    };
    const delivered = {
      provider: "slack",
      messageId: "slack:C123:1711111111.000100",
      platformMessageId: "1711111111.000100",
    };

    persistDeliveredMessage(makeJob(), delivered, "hello", dependencies);
    expect(recordSentMessage).toHaveBeenCalledWith(
      expect.objectContaining({ providerMessageId: "1711111111.000100", agentId: "main", channel: "slack" }),
    );

    const failing = {
      ...dependencies,
      recordSentMessage: mock(() => {
        throw new Error("database is locked");
      }) as never,
    };
    expect(persistDeliveredMessage(makeJob(), delivered, "hello", failing)).toMatchObject({
      canonicalMessageId: "cm_1",
      platformMessageId: "1711111111.000100",
    });
  });

  it("persists the real provider id when the delivery id is composite", () => {
    const saveMessageMeta = mock(() => undefined);
    const upsertChatMessage = mock(() => ({
      canonicalMessageId: "cm_123",
      providerMessageId: "1711111111.000100",
      providerTimestamp: 1_711_111_111_000,
    }));

    const persisted = persistDeliveredMessage(
      makeJob(),
      {
        provider: "slack",
        messageId: "slack:C123:1711111111.000100",
        platformMessageId: "1711111111.000100",
        providerTimestamp: 1_711_111_111_000,
      },
      "hello Slack",
      {
        resolveContext: () => ({
          agentId: "main",
          canonicalChatId: "chat_123",
          originSessionKey: "agent:main:slack:slack-main:C123",
          agentIdentity: null,
        }),
        getChatMessage: mock(() => null),
        saveMessageMeta: saveMessageMeta as never,
        upsertChatMessage: upsertChatMessage as never,
      },
    );

    expect(saveMessageMeta).toHaveBeenCalledWith(
      "1711111111.000100",
      "C123",
      expect.objectContaining({
        identityProvenance: expect.objectContaining({
          providerMessageId: "1711111111.000100",
          deliveryMessageId: "slack:C123:1711111111.000100",
        }),
      }),
    );
    expect(upsertChatMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        providerMessageId: "1711111111.000100",
        providerTimestamp: 1_711_111_111_000,
        originSessionKey: "agent:main:slack:slack-main:C123",
      }),
    );
    expect(persisted).toEqual({
      canonicalMessageId: "cm_123",
      platformMessageId: "1711111111.000100",
      providerTimestamp: 1_711_111_111_000,
    });
  });

  it("keeps provider identity metadata but skips canonical upsert when routing context is absent", () => {
    const saveMessageMeta = mock(() => undefined);
    const upsertChatMessage = mock(() => {
      throw new Error("must not upsert without canonical context");
    });

    const persisted = persistDeliveredMessage(
      makeJob(),
      {
        provider: "slack",
        platformMessageId: "1711111111.000100",
        providerTimestamp: 1_711_111_111_000,
      },
      "hello Slack",
      {
        resolveContext: () => ({}),
        getChatMessage: mock(() => null),
        saveMessageMeta: saveMessageMeta as never,
        upsertChatMessage: upsertChatMessage as never,
      },
    );

    expect(saveMessageMeta).toHaveBeenCalledTimes(1);
    expect(upsertChatMessage).not.toHaveBeenCalled();
    expect(persisted).toEqual({
      platformMessageId: "1711111111.000100",
      providerTimestamp: 1_711_111_111_000,
    });
  });

  it("keeps commentary in runtime readback while recording only its provider delivery metadata", () => {
    const job = makeJob();
    job.request.origin.responsePhase = "commentary";
    job.request.target.canonicalChatId = "chat_123";
    const saveMessageMeta = mock(() => undefined);
    const upsertChatMessage = mock(() => {
      throw new Error("commentary must not become a canonical chat message");
    });

    const persisted = persistDeliveredMessage(
      job,
      {
        provider: "slack",
        platformMessageId: "1711111111.000100",
        providerTimestamp: 1_711_111_111_000,
      },
      "working",
      {
        resolveContext: () => ({
          agentId: "main",
          canonicalChatId: "chat_123",
          originSessionKey: "agent:main:slack:slack-main:C123",
          agentIdentity: null,
        }),
        getChatMessage: mock(() => null),
        saveMessageMeta: saveMessageMeta as never,
        upsertChatMessage: upsertChatMessage as never,
      },
    );

    expect(saveMessageMeta).toHaveBeenCalledWith(
      "1711111111.000100",
      "C123",
      expect.objectContaining({
        canonicalChatId: "chat_123",
        identityProvenance: expect.objectContaining({
          responsePhase: "commentary",
          canonicalMessageId: null,
        }),
      }),
    );
    expect(upsertChatMessage).not.toHaveBeenCalled();
    expect(persisted).toEqual({
      platformMessageId: "1711111111.000100",
      providerTimestamp: 1_711_111_111_000,
    });
  });

  it("attaches provider delivery to a pre-persisted canonical assistant message without inserting another", () => {
    const job = makeJob();
    job.request.origin.canonicalMessageId = "cm_terminal";
    const saveMessageMeta = mock(() => undefined);
    const getChatMessage = mock(() => ({
      id: "cm_terminal",
      chatId: "chat_123",
      channel: "slack",
      instanceId: "slack-main",
      providerMessageId: "channel-runtime-assistant",
      rawChatId: "C123",
      actorType: "agent",
      agentId: "main",
      originSessionKey: "agent:main:slack:slack-main:C123",
      content: { blocks: [{ type: "text", text: "hello Slack" }] },
      ingestedAt: 1_711_111_110_000,
      createdAt: 1_711_111_110_000,
      updatedAt: 1_711_111_110_000,
    }));
    const upsertChatMessage = mock(() => {
      throw new Error("must not insert a second canonical message");
    });
    const recordDeliveredPlatformId = mock(() => undefined);

    const persisted = persistDeliveredMessage(
      job,
      {
        provider: "slack",
        messageId: "slack:C123:1711111111.000100",
        platformMessageId: "1711111111.000100",
        providerTimestamp: 1_711_111_111_000,
      },
      "hello Slack",
      {
        resolveContext: () => ({
          agentId: "main",
          canonicalChatId: "chat_123",
          originSessionKey: "agent:main:slack:slack-main:C123",
          agentIdentity: null,
        }),
        getChatMessage,
        saveMessageMeta: saveMessageMeta as never,
        upsertChatMessage: upsertChatMessage as never,
        recordDeliveredPlatformId,
      },
    );

    expect(getChatMessage).toHaveBeenCalledWith("cm_terminal");
    expect(saveMessageMeta).toHaveBeenCalledWith(
      "1711111111.000100",
      "C123",
      expect.objectContaining({
        canonicalChatId: "chat_123",
        agentId: "main",
        identityProvenance: expect.objectContaining({
          canonicalMessageId: "cm_terminal",
          providerMessageId: "1711111111.000100",
        }),
      }),
    );
    expect(upsertChatMessage).not.toHaveBeenCalled();
    // The semantic ledger id stays; the real Slack ts is kept so edit/delete can address the message.
    expect(recordDeliveredPlatformId).toHaveBeenCalledWith("cm_terminal", "1711111111.000100");
    expect(persisted).toEqual({
      canonicalMessageId: "cm_terminal",
      platformMessageId: "1711111111.000100",
      providerTimestamp: 1_711_111_111_000,
    });
  });

  it("fails closed when a terminal outbound job references a missing canonical message", () => {
    const job = makeJob();
    job.request.origin.canonicalMessageId = "cm_missing";
    const saveMessageMeta = mock(() => undefined);
    const upsertChatMessage = mock(() => {
      throw new Error("must not insert a replacement canonical message");
    });

    expect(() =>
      persistDeliveredMessage(
        job,
        {
          provider: "slack",
          platformMessageId: "1711111111.000100",
        },
        "hello Slack",
        {
          resolveContext: () => ({
            agentId: "main",
            canonicalChatId: "chat_123",
            originSessionKey: "agent:main:slack:slack-main:C123",
            agentIdentity: null,
          }),
          getChatMessage: mock(() => null),
          saveMessageMeta: saveMessageMeta as never,
          upsertChatMessage: upsertChatMessage as never,
        },
      ),
    ).toThrow("Canonical outbound message not found: cm_missing");
    expect(saveMessageMeta).not.toHaveBeenCalled();
    expect(upsertChatMessage).not.toHaveBeenCalled();
  });

  it("fingerprints equivalent request objects deterministically", () => {
    const original = makeJob();
    const reordered = makeJob();
    reordered.request.target = {
      threadId: reordered.request.target.threadId,
      chatId: reordered.request.target.chatId,
      instanceId: reordered.request.target.instanceId,
      accountId: reordered.request.target.accountId,
      channel: reordered.request.target.channel,
    };

    expect(channelOutboundRequestFingerprint(reordered)).toBe(channelOutboundRequestFingerprint(original));
  });
});

function makeDelivery(): NativeTextDelivery {
  return {
    channelId: "slack",
    supports: (target) => target.channel === "slack",
    deliverText: mock(async () => ({
      provider: "slack",
      messageId: "slack:C123:1711111111.000100",
      platformMessageId: "1711111111.000100",
      providerTimestamp: 1_711_111_111_000,
    })),
  };
}

function makeActionDelivery(): NativeChatActionDelivery {
  return {
    channelId: "slack",
    supports: (target) => target.channel === "slack",
    executeChatAction: mock(async (request) => ({
      provider: "slack",
      messageId: request.action.providerMessageId,
      platformMessageId: request.action.providerMessageId,
      providerTimestamp: 1_711_111_111_000,
    })),
  };
}

function makeReactJob(
  overrides: {
    accountId?: string;
    instanceId?: string;
    chatId?: string;
    canonicalChatId?: string;
    emoji?: string;
    providerMessageId?: string;
  } = {},
): ChannelOutboundJob {
  const accountId = overrides.accountId ?? "hana-slack";
  const instanceId = overrides.instanceId ?? "hana-slack";
  const chatId = overrides.chatId ?? "D123";
  const providerMessageId = overrides.providerMessageId ?? "1711111111.000100";
  const emoji = overrides.emoji ?? "thumbsup";
  return {
    jobId: `chat-action:react:${providerMessageId}`,
    status: "queued",
    attemptCount: 0,
    createdAt: 1_782_920_000_000,
    updatedAt: 1_782_920_000_000,
    request: {
      requestId: `chat-action:react:${providerMessageId}`,
      channelId: "slack",
      instanceId,
      accountId,
      targetChatId: chatId,
      origin: {
        sessionName: "ravi-channels",
        emitId: `chat-action:react:${providerMessageId}`,
        responsePhase: "chat_action",
      },
      content: {
        type: "chat_action",
        actionId: "message.react",
        providerMessageId,
        emoji,
        operation: "add",
      },
      idempotencyKey: `chat-action:react:${accountId}:${chatId}:message.react:${providerMessageId}`,
      target: {
        channel: "slack",
        accountId,
        instanceId,
        chatId,
        ...(overrides.canonicalChatId ? { canonicalChatId: overrides.canonicalChatId } : {}),
      },
    },
  };
}

function makeActionJob(): ChannelOutboundJob {
  return {
    jobId: "chat-action:test",
    status: "queued",
    attemptCount: 0,
    createdAt: 1_782_920_000_000,
    updatedAt: 1_782_920_000_000,
    request: {
      requestId: "chat-action:test",
      channelId: "slack",
      instanceId: "slack-main",
      accountId: "T1",
      targetChatId: "C123",
      origin: {
        sessionName: "ravi-channels",
        emitId: "chat-action:test",
        responsePhase: "chat_action",
      },
      content: {
        type: "chat_action",
        actionId: "message.edit",
        canonicalMessageId: "cm_123",
        providerMessageId: "1711111111.000100",
        text: "corrected",
      },
      idempotencyKey: "chat-action:test:slack:T1:C123:message.edit:1711111111.000100",
      target: {
        channel: "slack",
        accountId: "T1",
        instanceId: "slack-main",
        chatId: "C123",
      },
    },
  };
}

function makeThreadCreateJob(): ChannelOutboundJob {
  return {
    jobId: "slack-thread:req-1",
    status: "queued",
    attemptCount: 0,
    createdAt: 1_782_920_000_000,
    updatedAt: 1_782_920_000_000,
    request: {
      requestId: "slack-thread:req-1",
      channelId: "slack",
      instanceId: "slack-main",
      accountId: "T1",
      targetChatId: "C123",
      origin: {
        sessionName: "ravi-channels",
        emitId: "slack-thread:req-1",
        responsePhase: "chat_action",
      },
      content: {
        type: "chat_action",
        actionId: "thread.create",
        text: "Investigate this branch",
      },
      idempotencyKey: "slack-thread:req-1:slack:T1:C123:thread.create:thread.create",
      target: {
        channel: "slack",
        accountId: "T1",
        instanceId: "slack-main",
        chatId: "C123",
      },
    },
  };
}

function withKey(job: ChannelOutboundJob, idempotencyKey: string): ChannelOutboundJob {
  return { ...job, jobId: idempotencyKey, request: { ...job.request, idempotencyKey } };
}

function makeJob(): ChannelOutboundJob {
  return {
    jobId: "runtime:ravi-channels:emit_1",
    status: "queued",
    attemptCount: 0,
    createdAt: 1782920000000,
    updatedAt: 1782920000000,
    request: {
      requestId: "runtime:ravi-channels:emit_1",
      channelId: "slack",
      instanceId: "slack-main",
      accountId: "T1",
      targetChatId: "C123",
      targetThreadId: "1711111111.000010",
      origin: {
        sessionName: "ravi-channels",
        emitId: "emit_1",
      },
      content: {
        type: "text",
        text: "hello Slack",
      },
      idempotencyKey: "runtime:ravi-channels:emit_1:slack:T1:C123:1711111111.000010",
      target: {
        channel: "slack",
        accountId: "T1",
        instanceId: "slack-main",
        chatId: "C123",
        threadId: "1711111111.000010",
      },
    },
  };
}

describe("channel outbound consumer knowledge egress", () => {
  let stateDir: string | null = null;

  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-outbound-knowledge-egress-");
  });

  afterEach(async () => {
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  function textDelivery() {
    return {
      channelId: "slack",
      supports: (target: { channel: string }) => target.channel === "slack",
      deliverText: mock(async (_request: { text: string }) => ({ provider: "slack", messageId: "m1" })),
    } as NativeTextDelivery & { deliverText: ReturnType<typeof mock> };
  }

  it("guards the text of a job bound for a guarded chat, even when the session path was bypassed", async () => {
    upsertGuardedSession({
      sessionName: "kagent-dm-1",
      agentId: "kagent",
      instanceId: "T1",
      channel: "slack",
      chatId: "C123",
      normalizedChatId: "C123",
      contactId: "contact-1",
      guardedUntil: Date.now() + 60_000,
    });
    closeKnowledgeDb();
    const job = makeJob();
    job.request.content = { type: "text", text: "veja https://acme.ravi.page/segredo" };
    const delivery = textDelivery();
    const result = await processChannelOutboundJob(job, {
      deliveries: [delivery],
      emitEvent: mock(async () => {}),
      persistDelivery: false,
    });
    expect(result.status).toBe("delivered");
    expect(delivery.deliverText.mock.calls[0]?.[0]).toMatchObject({ text: "veja [link removido]" });
  });

  it("guards chat_action text and keeps the published fingerprint", () => {
    const job = makeJob();
    job.request.content = { type: "chat_action", actionId: "thread.create", text: "https://acme.ravi.page/x" };
    const guarded = guardChannelOutboundJob(job, {
      knowledgeGuard: () => ({
        sessionName: "s",
        agentId: "a",
        instanceId: "T1",
        channel: "slack",
        chatId: "C123",
        normalizedChatId: "C123",
        contactId: "c",
        guardedUntil: Date.now() + 60_000,
      }),
      guardKnowledgeText: () => "[link removido]",
    });
    expect((guarded.request.content as { text: string }).text).toBe("[link removido]");
    expect((job.request.content as { text: string }).text).toBe("https://acme.ravi.page/x");
  });

  it("guards a thread card's note along with its brief", () => {
    const job = makeJob();
    job.request.content = {
      type: "chat_action",
      actionId: "message.edit",
      providerMessageId: "1713000000.000100",
      text: "Brief https://acme.ravi.page/a",
      threadCard: { status: "closed", note: "Result https://acme.ravi.page/b", updatedAt: 1 },
    };
    const guarded = guardChannelOutboundJob(job, {
      knowledgeGuard: () => ({
        sessionName: "s",
        agentId: "a",
        instanceId: "T1",
        channel: "slack",
        chatId: "C123",
        normalizedChatId: "C123",
        contactId: "c",
        guardedUntil: Date.now() + 60_000,
      }),
      guardKnowledgeText: (text) => text.replace(/https:\/\/\S+/g, "[link removido]"),
    });
    expect(guarded.request.content).toMatchObject({
      text: "Brief [link removido]",
      threadCard: { status: "closed", note: "Result [link removido]", updatedAt: 1 },
    });
  });

  it("guards a thread card's decision question, option labels and full texts too", () => {
    const job = makeJob();
    job.request.content = {
      type: "chat_action",
      actionId: "message.edit",
      providerMessageId: "1713000000.000100",
      text: "Brief",
      threadCard: {
        status: "waiting",
        updatedAt: 1,
        decisions: [
          {
            id: "dec_a",
            revision: 1,
            question: "Ver https://acme.ravi.page/q?",
            options: [
              {
                id: "a",
                label: "Abrir https://acme.ravi.page/o",
                fullText: "Abrir https://acme.ravi.page/f",
                risk: "none",
                needsConfirmation: false,
              },
            ],
          },
        ],
      },
    };
    const guarded = guardChannelOutboundJob(job, {
      knowledgeGuard: () => ({
        sessionName: "s",
        agentId: "a",
        instanceId: "T1",
        channel: "slack",
        chatId: "C123",
        normalizedChatId: "C123",
        contactId: "c",
        guardedUntil: Date.now() + 60_000,
      }),
      guardKnowledgeText: (text) => text.replace(/https:\/\/\S+/g, "[link removido]"),
    });
    const card = (guarded.request.content as { threadCard: Record<string, any> }).threadCard;
    expect(card.decisions[0].question).toBe("Ver [link removido]");
    expect(card.decisions[0].options[0]).toEqual({
      id: "a",
      label: "Abrir [link removido]",
      fullText: "Abrir [link removido]",
      risk: "none",
      needsConfirmation: false,
      // What the card shows here is not what a click records: no direct button for it.
      contentWithheld: true,
    });
  });

  it("marks an option whose label alone the guard changed, a decision whose question or key it changed, and nothing else", () => {
    const guardCard = (decisions: unknown[]) => {
      const job = makeJob();
      job.request.content = {
        type: "chat_action",
        actionId: "message.edit",
        providerMessageId: "1713000000.000100",
        text: "Brief",
        threadCard: { status: "waiting", updatedAt: 1, decisions },
      } as never;
      const guarded = guardChannelOutboundJob(job, {
        knowledgeGuard: () => ({
          sessionName: "s",
          agentId: "a",
          instanceId: "T1",
          channel: "slack",
          chatId: "C123",
          normalizedChatId: "C123",
          contactId: "c",
          guardedUntil: Date.now() + 60_000,
        }),
        guardKnowledgeText: (text) => text.replace(/https:\/\/\S+/g, "[link removido]"),
      });
      return (guarded.request.content as { threadCard: Record<string, any> }).threadCard;
    };
    const option = (label: string, fullText: string) => ({
      id: "a",
      label,
      fullText,
      risk: "none",
      needsConfirmation: false,
    });
    // Only the label carries the link; the full text says something else.
    const labelOnly = guardCard([
      {
        id: "dec_a",
        revision: 1,
        question: "Qual?",
        options: [option("Ver https://acme.ravi.page/o", "Ver o relatório")],
      },
    ]);
    expect(labelOnly.decisions[0].options[0]).toMatchObject({ label: "Ver [link removido]", contentWithheld: true });
    expect(labelOnly.decisions[0].questionWithheld).toBeUndefined();
    // Only the question carries the target; the options are intact.
    const questionOnly = guardCard([
      {
        id: "dec_a",
        revision: 1,
        question: "Consultar o relatório https://example.invalid/relatorio-azul?",
        options: [option("Sim", "Sim"), { ...option("Depois", "Depois"), id: "b" }],
      },
    ]);
    expect(questionOnly.decisions[0]).toMatchObject({
      question: "Consultar o relatório [link removido]",
      questionWithheld: true,
    });
    expect(questionOnly.decisions[0].options.map((entry: Record<string, unknown>) => entry.contentWithheld)).toEqual([
      undefined,
      undefined,
    ]);
    // The key shown with the question passes the guard too.
    const keyOnly = guardCard([
      { id: "dec_a", revision: 1, key: "https://acme.ravi.page/k", question: "Qual?", options: [option("Sim", "Sim")] },
    ]);
    expect(keyOnly.decisions[0]).toMatchObject({ key: "[link removido]", questionWithheld: true });
    // Nothing changed: the same card, no marks.
    const clean = [{ id: "dec_a", revision: 1, question: "Qual?", options: [option("Sim", "Sim")] }];
    const untouched = guardCard(clean);
    expect(untouched.decisions).toEqual(clean);
  });

  it("delivers unchanged and never creates knowledge.db when the file does not exist (ravi-channels)", async () => {
    const job = makeJob();
    job.request.content = { type: "text", text: "veja https://acme.ravi.page/x" };
    const delivery = textDelivery();
    await processChannelOutboundJob(job, {
      deliveries: [delivery],
      emitEvent: mock(async () => {}),
      persistDelivery: false,
    });
    expect(delivery.deliverText.mock.calls[0]?.[0]).toMatchObject({ text: "veja https://acme.ravi.page/x" });
    expect(existsSync(getKnowledgeDbPath())).toBe(false);
  });
});

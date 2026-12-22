import { beginQuotaEpisode, quotaEpisode, heldQuotaNotice } from "./credential-episode.js";
import * as hostLoop from "./host-event-loop.js";
import * as providerRegistry from "./provider-registry.js";
import { dbCreateContext } from "../router/router-db.js";
import { createApprovalRequest } from "../approval/store.js";
import { SessionPromptPublishTimeoutError } from "../omni/session-stream.js";
import * as modelBrokerPlanning from "./model-broker-planning.js";
import { RuntimePromptSubscription } from "./prompt-subscription.js";
import { buildChannelTurnOrigin, buildSessionRelayTurnOrigin } from "./turn-origin.js";
import { createRuntimeBootEpoch, createRuntimeTurnAttempt, getRuntimeTurnAttempt } from "./crash-recovery-store.js";
import {
  buildOrphanedRestartTurnInput,
  classifyOrphanedRestartPublishFailure,
  createLedgerOrphanedRestartTurnDeps,
  recoverOrphanedRestartTurns,
} from "./restart-turn-recovery.js";
import {
  buildDaemonRestartResumePrompt,
  deliverDaemonRestartSessionEvent,
  RESTART_TURN_AUTHORITY_METADATA_KEY,
} from "./daemon-restart-resume.js";
import { dbCompleteTask, dbCreateTask, dbDispatchTask } from "../tasks/task-db.js";
import {
  getDb,
  dbGetDaemonRestartPendingMessages,
  dbGetDaemonRestartSessionSnapshot,
  dbListEligibleDaemonRestartSessionSnapshots,
  dbHasDaemonRestartResumeDelivery,
  dbMarkDaemonRestartResumeDelivered,
  dbRecordDaemonRestartSessionSnapshot,
  dbUpsertDaemonRestartEpoch,
} from "../router/router-db.js";
import {
  preserveRejectedRuntimeStart,
  commitRestartLedgerReceipts,
  restartLedgerDelivered,
  retainedBootstrap,
  waitingBootstrapNotes,
} from "./start-admission-inbox.js";
import { acknowledgeRestartHandoffs, registerRestartHandoff, settleRestartHandoffs } from "./restart-handoff.js";
import { listSessionEventsForTest } from "../test/session-trace-events.js";
import { getRecentHistory } from "../db.js";
import {
  ensureLocalInboxSchema,
  findLocalInboxItemByDedupeKey,
  listLocalInboxItems,
  markLocalInboxItem,
  recordLocalInboxSystemEvent,
} from "../inbox/local-db.js";
import { bootstrapBinding, type RuntimeLaunchPrompt } from "./message-types.js";
import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import { listRecentSessionEventsByType } from "../session-trace/session-trace-db.js";
import { reviewStartFailure } from "../handoffs/review-liveness.js";
import { reviewThreadKey } from "../handoffs/review-dispatch.js";
import * as launcher from "./session-launcher.js";
import type { ReviewResumePorts } from "../handoffs/review-resume.js";
import { tryEnterReviewAttempt } from "../handoffs/review-attempt.js";
import { buildChannelTextOutboundJob, CHANNEL_OUTBOUND_MAX_AGE_MS } from "../channels/outbound-stream.js";
import { Gateway } from "../gateway.js";
import {
  getChannelOutboundPublishJob,
  saveChannelOutboundPublishJob,
  sqliteChannelOutboundPublishOutboxStore,
} from "../channels/outbound-publish-outbox.js";
import type { ResponseMessage } from "./message-types.js";
import { writeCachedActorBinding } from "../cloud-auth/actor-bindings.js";
import { getUserMessagesAfterMessageId } from "../db.js";
import { configStore } from "../config-store.js";
import { createContact } from "../contacts.js";
import { nats } from "../nats.js";
import { closeRouterDb } from "../router/router-db.js";
import {
  createFailureNotice,
  failureNoticeSource,
  observeFailureNoticeDelivery,
  publishFailureNotice as publish,
  trackFailureRecovery,
  settleFailureRecovery,
} from "./failure-notice.js";
import { renameSessionName, getOrCreateSession } from "../router/sessions.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import * as hooks from "../apps/hooks/prompt-preamble.js";
import { RuntimeCrashRecoveryCoordinator } from "./crash-recovery.js";
import {
  createRuntimeCredential,
  recordRuntimeCredentialFailure,
  resetRuntimeCredentialHealth,
} from "./credential-store.js";
import { dbCreateAgent } from "../router/router-db.js";
import { inspectRuntimeCredentialPools, selectRuntimeCredential } from "./credential-pool.js";
import { RuntimeCredentialUnavailableError } from "./credential-unavailable.js";
import {
  createQueuedRuntimeUserMessage,
  createRuntimeMessageGenerator,
  isCurrentBootstrapInput,
} from "./delivery-queue.js";
import { getRuntimeLiveState } from "./live-state.js";
import { RETAINED_REQUEST_TTL_MS } from "./retained-request-expiry.js";
import type { RuntimeHostStreamingSession, RuntimeUserMessage } from "./host-session.js";
import * as runtimeRequestBuilder from "./runtime-request-builder.js";
import { RuntimeSessionDispatcher } from "./session-dispatcher.js";
import * as sessionLauncher from "./session-launcher.js";
import { startRuntimeSession } from "./session-launcher.js";
import { RuntimeStartCapacityError } from "./start-admission.js";
import { slackReviewThreadStart } from "../channels/slack/thread-request-identity.js";
import { credentialHoldExpired } from "./retained-request-expiry.js";
import { recordSessionEvent } from "../session-trace/session-trace-db.js";

// Restart events name their destination agent (spec daemon/restart/crash-recovery).
function restartWake(
  input: Parameters<typeof buildDaemonRestartResumePrompt>[0] & {
    mode: "continue" | "pending_only" | "verify_continue";
  },
) {
  const wake = buildDaemonRestartResumePrompt(input);
  wake._daemonRestartResume!.destinationAgentId = "main";
  return wake;
}
const crashRecoveryStub = { acceptingDeliveries: true } as unknown as RuntimeCrashRecoveryCoordinator;
const SESSION_KEY = "agent:main:main";
const SOURCE = { channel: "slack", accountId: "ravi-slack", chatId: "C0CREDWAIT" };

let stateDir: string | null = null;
let responses: Array<Record<string, unknown>>;
let runtimeEvents: Array<Record<string, unknown>>;

beforeEach(async () => {
  stateDir = await createIsolatedRaviState("ravi-credential-wait-dispatcher-");
  getOrCreateSession(SESSION_KEY, "main", stateDir, { name: "main" });
  configStore.refresh();
  const config = configStore.getConfig();
  spyOn(configStore, "getConfig").mockReturnValue({
    ...config,
    defaultAgent: "main",
    agents: { main: { id: "main", cwd: stateDir, provider: "claude", model: "sonnet" } },
  });
  responses = [];
  runtimeEvents = [];
  spyOn(nats, "emit").mockImplementation(async (topic: string, data: Record<string, unknown>) => {
    if (topic.endsWith(".response")) responses.push(data);
  });
});

afterEach(async () => {
  mock.restore();
  await cleanupIsolatedRaviState(stateDir);
  stateDir = null;
});

describe("failure notices across runtime owners", () => {
  function publishFailureNotice(
    input: { source: ReturnType<typeof failureNoticeSource>; provider: string; error: string; held?: boolean },
    send: (id: string) => Promise<void>,
  ) {
    return publish(createFailureNotice(input.source, input.provider, input.error, input.held), send);
  }
  const failure = { provider: "first", source: SOURCE, error: "HTTP 503 Service unavailable" };
  const sent = async (emitId: string) => {
    responses.push({ emitId });
  };
  it("reconnects after 45 cron and 17 relay failures without queuing automatic errors or losing human notices", async () => {
    const cause = "workspace routing discovery failed";
    const start = Date.now();
    const clock = spyOn(Date, "now").mockReturnValue(start);
    const enqueue = async (emitId: string) => {
      saveChannelOutboundPublishJob(
        buildChannelTextOutboundJob({
          sessionName: "main",
          target: SOURCE,
          text: "notice",
          emitId,
          requestId: emitId,
          idempotencyKey: emitId,
        }),
      );
      await sent(emitId);
    };
    const human = { source: SOURCE, prompt: "[System] Inform: quoted by a person" };
    const notice = createFailureNotice(failureNoticeSource(human), failure.provider, cause);
    try {
      for (let i = 0; i < 62; i++) {
        clock.mockReturnValue(start + i * 7 * 60000);
        if (i === 31) closeRouterDb();
        const automated =
          i < 45 ? { _cron: true } : { _turnOrigin: buildSessionRelayTurnOrigin("inform", { agentId: "worker" }) };
        const source = failureNoticeSource({ ...human, ...automated });
        expect(await publish(createFailureNotice(source, failure.provider, cause), enqueue)).toBe(false);
        expect(await publish(notice, enqueue, "human-" + i)).toBe(i === 0);
      }
      expect(responses).toEqual([{ emitId: "human-0" }]);
      expect(getChannelOutboundPublishJob("human-0")?.status).toBe("pending");
      expect(getDb().query("SELECT delivered FROM runtime_failure_notices WHERE emit_id=?").get("human-0")).toEqual({
        delivered: 0,
      });
      // A distinct intervention and real alerts still get their own jobs.
      expect(await publish(createFailureNotice(SOURCE, failure.provider, "401 Unauthorized"), enqueue, "access")).toBe(
        true,
      );
      await enqueue("critical");
      expect(getChannelOutboundPublishJob("critical")?.status).toBe("pending");
      observeFailureNoticeDelivery({ emitId: "human-0", status: "delivered" });
      expect(await publish(notice, enqueue)).toBe(false);
      expect(trackFailureRecovery(failure.provider, SOURCE, "reply", true)).toBe(true);
      observeFailureNoticeDelivery({ emitId: "reply", status: "delivered", target: SOURCE });
      expect(await publish(notice, enqueue, "new-episode")).toBe(true);
      expect(responses.map((r) => r.emitId)).toEqual(["human-0", "access", "critical", "new-episode"]);
    } finally {
      clock.mockRestore();
    }
  });

  it("bounds the saved lease, ignores replays and releases only definitive failures", async () => {
    const start = Date.now();
    const clock = spyOn(Date, "now").mockReturnValue(start);
    const notice = createFailureNotice(SOURCE, failure.provider, failure.error);
    const save = async (emitId: string) => {
      saveChannelOutboundPublishJob(
        buildChannelTextOutboundJob({
          sessionName: "main",
          target: SOURCE,
          text: "notice",
          emitId,
          requestId: emitId,
          idempotencyKey: emitId,
        }),
      );
    };
    try {
      expect(await publish(notice, sent, "never-saved")).toBe(true);
      const saved = start + 300000;
      clock.mockReturnValue(saved);
      expect(await publish(notice, save, "saved")).toBe(true);
      observeFailureNoticeDelivery({ emitId: "saved", status: "failed", retryable: true });
      clock.mockReturnValue(saved + CHANNEL_OUTBOUND_MAX_AGE_MS - 1);
      expect(await publish(notice, sent)).toBe(false);
      await save("saved");
      clock.mockReturnValue(saved + CHANNEL_OUTBOUND_MAX_AGE_MS);
      expect(await publish(notice, save, "replacement")).toBe(true);
      observeFailureNoticeDelivery({ emitId: "saved", status: "failed" });
      expect(await publish(notice, sent)).toBe(false);
      observeFailureNoticeDelivery({ emitId: "replacement", status: "failed", retryable: false });
      expect(await publish(notice, sent)).toBe(true);
    } finally {
      clock.mockRestore();
    }
  });

  it("reserves once under contention, persists across restart and opens again on recovery", async () => {
    const results = await Promise.all(Array.from({ length: 30 }, () => publishFailureNotice(failure, sent)));
    expect(results.filter(Boolean)).toHaveLength(1);
    observeFailureNoticeDelivery({ ...responses[0], status: "delivered" });
    closeRouterDb();
    expect(await publishFailureNotice({ ...failure, error: "Error: Connection error." }, sent)).toBe(false);
    expect(await publishFailureNotice({ ...failure, error: "connect ECONNREFUSED 127.0.0.1:8080" }, sent)).toBe(false);
    expect(
      await publishFailureNotice({ ...failure, error: "You've hit your session limit - resets 4:20pm" }, sent),
    ).toBe(false);
    expect(
      await publishFailureNotice({ ...failure, error: "You've hit your session limit - resets 5:20pm" }, sent),
    ).toBe(false);
    expect(trackFailureRecovery("other", SOURCE, "unrelated", true)).toBe(false);
    expect(await publishFailureNotice(failure, sent)).toBe(false);
    expect(trackFailureRecovery(failure.provider, SOURCE, "visible", true)).toBe(true);
    observeFailureNoticeDelivery({ emitId: "visible", target: SOURCE, status: "delivered" });
    expect(await publishFailureNotice(failure, sent)).toBe(true);
    expect(responses).toHaveLength(2);
  });

  it("isolates accounts, instances, chats, threads and providers even when session names are reused", async () => {
    for (const override of [
      {},
      { accountId: "other" },
      { instanceId: "other" },
      { chatId: "other" },
      { threadId: "one" },
      { threadId: "two" },
      { channel: "other" },
    ]) {
      const input = { ...failure, source: { ...SOURCE, ...override } };
      expect(await publishFailureNotice(input, sent)).toBe(true);
      expect(await publishFailureNotice(input, sent)).toBe(false);
    }
    expect(await publishFailureNotice({ ...failure, provider: "second" }, sent)).toBe(true);
  });

  it("updates for intervention and actual queue disposition, not wording or oscillation", async () => {
    const auth = { ...failure, error: "401 Unauthorized", held: true };
    for (const input of [{ ...failure, held: true }, auth, auth, { ...failure, held: true }, failure, failure]) {
      await publishFailureNotice(input, sent);
    }
    expect(responses).toHaveLength(3);
    for (const error of ["local invariant A", "local invariant B", "local invariant A"])
      await publishFailureNotice({ ...failure, error }, sent);
    expect(responses).toHaveLength(5);
    for (const error of ["HTTP 400 Bad Request", "HTTP 400 Bad Request"])
      await publishFailureNotice({ ...failure, error }, sent);
    expect(responses).toHaveLength(7);
    expect(JSON.stringify(getDb().query("SELECT * FROM runtime_failure_notices").all())).not.toContain("invariant");
  });

  it("does not reassign an active terminal ID across states or accounts, even after reopening", async () => {
    const initial = createFailureNotice(SOURCE, "first", failure.error);
    const changed = createFailureNotice(SOURCE, "first", failure.error, true);
    const other = createFailureNotice({ ...SOURCE, accountId: "other" }, "first", failure.error);
    expect(await publish(initial, sent, "terminal")).toBe(true);
    closeRouterDb();
    for (const notice of [initial, changed, other]) expect(await publish(notice, sent, "terminal")).toBe(false);
    observeFailureNoticeDelivery({ emitId: "terminal", status: "delivered" });
    expect(await publish(initial, sent, "again")).toBe(false);
    expect(await publish(changed, sent, "held")).toBe(true);
    expect(await publish(other, sent, "other")).toBe(true);
    observeFailureNoticeDelivery({ emitId: "terminal", status: "failed" });
    expect(await publish(other, sent, "retry")).toBe(false);
    expect(responses).toEqual([{ emitId: "terminal" }, { emitId: "held" }, { emitId: "other" }]);
  });

  it("accepts a human chat on a new adapter and excludes local surfaces even with a chat id", () => {
    const custom = { ...SOURCE, channel: "custom", actorType: "contact" as const };
    expect(failureNoticeSource({ source: custom, prompt: "hello" })).toEqual(custom);
    expect(
      failureNoticeSource({ source: { ...custom, channel: "local" }, _suppressFailureNotice: true, prompt: "hello" }),
    ).toBeUndefined();
    expect(failureNoticeSource({ source: custom, prompt: "hello", _cliDestination: true })).toBeUndefined();
  });

  it("keeps all announced actions until four quiet hours without extending pending sends", async () => {
    const now = spyOn(Date, "now").mockReturnValue(Date.now());
    const start = Date.now();
    const access = { ...failure, error: "401 Unauthorized" };
    try {
      for (const item of [access, failure]) {
        expect(await publishFailureNotice(item, sent)).toBe(true);
        observeFailureNoticeDelivery({ ...responses.at(-1), status: "delivered" });
      }
      now.mockReturnValue(start + 3 * 3600000);
      expect(await publishFailureNotice(failure, sent)).toBe(false);
      now.mockReturnValue(start + 5 * 3600000);
      expect(await publishFailureNotice(access, sent)).toBe(false);
      now.mockReturnValue(start + 10 * 3600000);
      expect(await publishFailureNotice(access, sent)).toBe(true);
    } finally {
      now.mockRestore();
    }
  });

  it("requires completion and a delivered text receipt for exactly the captured destination and generation", async () => {
    expect(await publishFailureNotice(failure, sent)).toBe(true);
    observeFailureNoticeDelivery({ ...responses[0], status: "delivered" });
    const receipt = { target: SOURCE, status: "delivered" };
    const stage = (id: string) => trackFailureRecovery(failure.provider, SOURCE, id, false);
    for (const id of ["failed", "early", "late"]) expect(stage(id)).toBe(true);
    settleFailureRecovery("failed", "completed");
    observeFailureNoticeDelivery({ ...receipt, emitId: "failed", status: "failed" });
    observeFailureNoticeDelivery({ ...receipt, emitId: "failed" });
    settleFailureRecovery("late", "completed");
    observeFailureNoticeDelivery({ ...receipt, emitId: "late", target: { ...SOURCE, threadId: "other" } });
    observeFailureNoticeDelivery({ ...receipt, emitId: "early", contentType: "media" });
    observeFailureNoticeDelivery({ ...receipt, emitId: "early:text:0", contentType: "text" });
    expect(await publishFailureNotice(failure, sent)).toBe(false);
    closeRouterDb();
    settleFailureRecovery("early", "completed");
    expect(await publishFailureNotice(failure, sent)).toBe(true);
    observeFailureNoticeDelivery({ ...receipt, emitId: "late" });
    expect(await publishFailureNotice(failure, sent)).toBe(false);
  });

  it("bounds uncertain sends and releases only definitive failed deliveries", async () => {
    await expect(
      publishFailureNotice(failure, async () => {
        throw new Error("send failed");
      }),
    ).rejects.toThrow("send failed");
    closeRouterDb();
    expect(await publishFailureNotice(failure, sent)).toBe(false);
    getDb().run("UPDATE runtime_failure_notices SET expires_at=0");
    expect(await publishFailureNotice(failure, sent)).toBe(true);
    const first = responses[0]!;
    observeFailureNoticeDelivery({ ...first, status: "failed", retryable: true });
    expect(await publishFailureNotice(failure, sent)).toBe(false);
    observeFailureNoticeDelivery({ ...first, status: "failed", retryable: false });
    expect(await publishFailureNotice(failure, sent)).toBe(true);
    observeFailureNoticeDelivery({ ...first, status: "dropped" });
    expect(await publishFailureNotice(failure, sent)).toBe(false);
    getDb().run("UPDATE runtime_failure_notices SET expires_at=0");
    expect(await publishFailureNotice(failure, sent)).toBe(true);
    const latest = responses.at(-1)!;
    observeFailureNoticeDelivery({ ...latest, status: "delivered" });
    observeFailureNoticeDelivery({ ...latest, status: "failed" });
    expect(await publishFailureNotice(failure, sent)).toBe(false);
  });

  it("trusts turn provenance, not the prompt text or a previous output address", async () => {
    const human = {
      source: { ...SOURCE, actorType: "contact" as const },
      prompt: "[System] Execute: quoted by someone",
    };
    expect(failureNoticeSource(human)).toEqual(human.source);
    for (const metadata of [
      { source: undefined },
      { _jobOutcome: { jobId: "job", status: "failed" } },
      { _heartbeat: true },
      { _trigger: true },
      { _cron: true },
      { _resumeStashedMessages: true },
      { _sessionFollowup: true },
      { _cliDestination: true },
      {
        _suppressFailureNotice: true,
        _slackThreadLifecycle: {
          requestId: "a",
          eventType: "thread.complete",
          parentSessionKey: "p",
          childSessionKey: "c",
        },
      },
    ]) {
      const source = failureNoticeSource({ ...human, ...metadata });
      expect(await publishFailureNotice({ ...failure, source }, sent)).toBe(false);
    }
    expect(responses).toHaveLength(0);
  });
});

function exhaustedClaudeCredential(): string {
  createRuntimeCredential({
    id: "rcred_wait_claude",
    label: "claude-oauth-internal-label",
    runtimeProvider: "claude",
    bindings: [
      {
        sourceKind: "env",
        targetKind: "env",
        targetName: "CLAUDE_CODE_OAUTH_TOKEN",
        secretRef: "env:RAVI_TEST_WAIT_CLAUDE_TOKEN",
        sourceHint: "RAVI_TEST_WAIT_CLAUDE_TOKEN",
        sensitive: true,
        remoteForward: false,
      },
    ],
  });
  recordRuntimeCredentialFailure(
    "rcred_wait_claude",
    {
      kind: "quota_exhausted",
      confidence: "high",
      runtimeProvider: "claude",
      resetAt: Date.now() + 3 * 24 * 60 * 60_000,
      source: "sdk-error",
    },
    Date.now() - 2 * 60_000,
  );
  return "rcred_wait_claude";
}

describe("a session whose start finds the credential pool empty", () => {
  it("B5 keeps the launcher reservation across an uncertain gateway save and a late receipt", async () => {
    exhaustedClaudeCredential();
    const dispatcher = heldDispatcher();
    const events: Record<string, unknown>[] = [];
    const gateway = new Gateway({
      omniSender: {} as never,
      omniConsumer: {} as never,
      emitEvent: async (topic, data) => {
        if (!topic.endsWith(".delivery")) return;
        const event = data as Record<string, unknown>;
        events.push(event);
        observeFailureNoticeDelivery(event);
      },
    }) as unknown as {
      deliverResponseTextPart(
        sessionName: string,
        response: ResponseMessage,
        target: typeof SOURCE,
        text: string,
        partIndex: number,
        totalParts: number,
        guard: null,
      ): Promise<void>;
    };
    const store = sqliteChannelOutboundPublishOutboxStore;
    const save = spyOn(store, "save").mockImplementation((job, at) => {
      saveChannelOutboundPublishJob(job, at);
      throw Object.assign(new Error("lost save confirmation"), { code: "SQLITE_BUSY" });
    });
    const readback = spyOn(store, "get").mockImplementation(() => {
      throw new Error("readback unavailable");
    });
    const ask = (prompt: string) => dispatcher.handlePromptImmediate("main", { prompt, source: SOURCE });
    try {
      await ask("one");
      expect(responses).toHaveLength(1);
      const response = responses[0] as unknown as ResponseMessage;
      await gateway.deliverResponseTextPart("main", response, SOURCE, String(response.response), 0, 1, null);
      readback.mockRestore();
      expect(save).toHaveBeenCalledTimes(1);
      const job = save.mock.calls[0]![0];
      expect(getChannelOutboundPublishJob(job.request.idempotencyKey)?.status).toBe("pending");
      expect(events[0]).toMatchObject({ reason: "local_outbox_error", emitId: response._emitId });
      await ask("two before receipt");
      expect(responses).toHaveLength(1);
      expect(events[0]).toMatchObject({ status: "unknown", handoffDisposition: "unknown" });
      observeFailureNoticeDelivery({ emitId: response._emitId, status: "delivered", target: job.request.target });
      const row = getDb()
        .query("SELECT delivered, expires_at FROM runtime_failure_notices WHERE emit_id=?")
        .get(String(response._emitId));
      expect(row).toMatchObject({ delivered: 1, expires_at: expect.any(Number) });
      await ask("three after receipt");
      expect(responses).toHaveLength(1);
      expect(dispatcher.stashedMessages.get("main")).toHaveLength(3);
    } finally {
      dispatcher.stopPoolReclaimer();
    }
  });

  it("notifies each simultaneous conversation once from pending and stashed originals, including a rebuilt start", async () => {
    exhaustedClaudeCredential();
    const dispatcher = heldDispatcher();
    const second = { ...SOURCE, threadId: "second" };
    try {
      await Promise.all(
        [SOURCE, second, second].map((source, i) =>
          dispatcher.handlePromptImmediate("main", { prompt: "ask " + i, source }),
        ),
      );
      expect(dispatcher.stashedMessages.get("main")).toHaveLength(3);
      expect(responses).toHaveLength(2);
      expect(responses.map((r) => r.target)).toEqual(
        expect.arrayContaining([expect.objectContaining(SOURCE), expect.objectContaining(second)]),
      );
      expect(responses.every((r) => String(r.response).includes("na fila"))).toBe(true);
      const held = dispatcher.stashedMessages.get("main")!;
      const ids = held.map((m) => m.pendingId);
      await dispatcher.startStreamingSession("main", {
        prompt: "recheck",
        _resumeStashedMessages: true,
        _agentId: "main",
      });
      expect(responses).toHaveLength(2);
      expect(dispatcher.stashedMessages.get("main")?.map((m) => m.pendingId)).toEqual(ids);
    } finally {
      dispatcher.stopPoolReclaimer();
    }
  });

  it("keeps internal cloud results and unknown bots out of the new attachment's human reservation", async () => {
    exhaustedClaudeCredential();
    const dispatcher = heldDispatcher();
    const moved = { ...SOURCE, chatId: "new-attachment" };
    try {
      for (const source of [
        { ...SOURCE, actorType: "system" },
        { ...moved, actorType: "system" },
        { ...moved, actorType: "unknown", identityProvenance: { senderKind: "bot" } },
      ])
        await dispatcher.handlePromptImmediate("main", { prompt: "result", source, deliveryBarrier: "after_response" });
      expect(responses).toHaveLength(0);
      await dispatcher.handlePromptImmediate("main", {
        prompt: "anonymous",
        source: { ...moved, actorType: "unknown", identityProvenance: { senderKind: "user" } },
      });
      expect(responses).toHaveLength(1);
      expect(responses[0]?.target).toMatchObject(moved);
    } finally {
      dispatcher.stopPoolReclaimer();
    }
  });

  it("holds each request but only notifies the originating conversation once across starts", async () => {
    exhaustedClaudeCredential();
    const dispatcher = heldDispatcher();
    try {
      for (const prompt of [
        { prompt: "first", source: SOURCE },
        { prompt: "another", source: SOURCE },
        { prompt: "wake", _jobOutcome: { jobId: "j", status: "failed" }, source: SOURCE },
        { prompt: "internal" },
      ])
        await dispatcher.handlePromptImmediate("main", prompt);
      expect(runtimeEvents.filter((e) => e.type === "turn.failed")).toHaveLength(4);
      expect(responses).toHaveLength(1);
      expect(dispatcher.stashedMessages.get("main")).toHaveLength(4);
    } finally {
      dispatcher.stopPoolReclaimer();
    }
  });

  it("keeps the message, tells the chat once with the outage, and resumes by itself when a credential is usable (no restart)", async () => {
    const credentialId = exhaustedClaudeCredential();
    const dispatcher = new RuntimeSessionDispatcher({
      instanceId: "test",
      maxConcurrentSessions: 10,
      interactiveReservedSessions: 0,
      safeEmit: async (_topic, data) => {
        runtimeEvents.push(data);
      },
      notifyRuntimeRecoveryExhausted: async () => {},
      getConfigModel: () => "sonnet",
      crashRecovery: crashRecoveryStub,
      runtimeCredentialRecheckMs: 3_600_000,
    });

    await dispatcher.handlePromptImmediate("main", { prompt: "continua", source: SOURCE });

    // The chat learns the kind of outage and that the message waits, not the label.
    const failure = listRecentSessionEventsByType(SESSION_KEY, "runtime.start", { limit: 1 })[0];
    expect(failure?.payloadJson).toMatchObject({ credentialHold: true, credentialFailureKind: "usage_limit" });
    expect(reviewStartFailure(failure)?.reason).toBe("held");
    expect(responses).toHaveLength(1);
    const notice = String(responses[0]!.response);
    // Portuguese, the reason and when it comes back (the reset is 3 days away), never the label.
    expect(notice).toContain("Atingi o limite de uso do serviço de IA. O limite deve ser renovado em cerca de 3 dias.");
    expect(notice).toContain("Sua mensagem está na fila por até 4 horas.");
    expect(notice).not.toContain("claude-oauth-internal-label");
    expect(runtimeEvents.find((event) => event.type === "turn.failed")).toMatchObject({ credentialHold: true });

    // The message is held and the session waits for the pool.
    expect(dispatcher.stashedMessages.get("main")?.map((message) => message.message.content)).toEqual([
      expect.stringContaining("continua"),
    ]);
    expect(dispatcher.credentialWaiter.has("main")).toBe(true);

    // Still empty: nothing starts.
    const start = spyOn(dispatcher, "startStreamingSession").mockResolvedValue();
    expect(await dispatcher.credentialWaiter.check("main")).toBe("waiting");
    expect(start).not.toHaveBeenCalled();

    // A credential becomes usable (operator added one, or the window reset): the
    // waiter's own pool read sees it and the held message starts again.
    resetRuntimeCredentialHealth(credentialId);
    expect(await dispatcher.credentialWaiter.check("main")).toBe("resumed");
    expect(start).toHaveBeenCalledTimes(1);
    const [sessionName, resumePrompt] = start.mock.calls[0]!;
    expect(sessionName).toBe("main");
    expect(resumePrompt._resumeStashedMessages).toBe(true);
    expect(resumePrompt.prompt).toContain("continua");
    dispatcher.stopPoolReclaimer();
  });

  // Agents and the operator read the live state (`ravi sessions`): it used to repeat the chat notice
  // (02/12/2026 error inventory, E4). It carries the start failure's cause now.
  it("leaves the start failure's cause in the live state, not the chat notice", async () => {
    exhaustedClaudeCredential();
    const dispatcher = new RuntimeSessionDispatcher({
      instanceId: "test",
      maxConcurrentSessions: 10,
      interactiveReservedSessions: 0,
      safeEmit: async (_topic, data) => {
        runtimeEvents.push(data);
      },
      notifyRuntimeRecoveryExhausted: async () => {},
      getConfigModel: () => "sonnet",
      crashRecovery: crashRecoveryStub,
      runtimeCredentialRecheckMs: 3_600_000,
    });

    await dispatcher.handlePromptImmediate("main", { prompt: "continua", source: SOURCE });

    expect(String(responses[0]?.response)).toContain("Atingi o limite de uso");
    const live = getRuntimeLiveState("main");
    expect(live?.activity).toBe("blocked");
    expect(live?.summary).toContain("No managed runtime credential could be resolved");
    expect(live?.summary).not.toContain("Atingi o limite de uso");
    dispatcher.stopPoolReclaimer();
  });

  it("drops a held message past the 4 h deadline with the expiry notice, and does not run it when a credential returns", async () => {
    const credentialId = exhaustedClaudeCredential();
    let now = Date.now();
    const dispatcher = new RuntimeSessionDispatcher({
      instanceId: "test",
      maxConcurrentSessions: 10,
      interactiveReservedSessions: 0,
      safeEmit: async (_topic, data) => {
        runtimeEvents.push(data);
      },
      notifyRuntimeRecoveryExhausted: async () => {},
      getConfigModel: () => "sonnet",
      crashRecovery: crashRecoveryStub,
      runtimeCredentialRecheckMs: 3_600_000,
      now: () => now,
    });
    const expiryEvents: Array<Record<string, unknown>> = [];
    (nats.emit as unknown as { mockImplementation: (fn: unknown) => void }).mockImplementation(
      async (topic: string, data: Record<string, unknown>) => {
        if (topic.endsWith(".response")) responses.push(data);
        if (topic.endsWith(".runtime") && data.type === "dispatch.resume_expired") expiryEvents.push(data);
      },
    );

    await dispatcher.handlePromptImmediate("main", { prompt: "mergeia", source: SOURCE });
    const held = dispatcher.stashedMessages.get("main");
    expect(held).toHaveLength(1);
    const receipt = held![0]!.pendingId;
    expect(receipt).toBeTruthy();

    // The pool comes back only after the deadline (a weekly limit resets days later).
    resetRuntimeCredentialHealth(credentialId);
    now = held![0]!.queuedAt! + 4 * 60 * 60_000 + 60_000;
    const start = spyOn(dispatcher, "startStreamingSession").mockResolvedValue();
    expect(await dispatcher.credentialWaiter.check("main")).toBe("released");

    expect(start).not.toHaveBeenCalled();
    expect(dispatcher.stashedMessages.has("main")).toBe(false);
    expect(expiryEvents).toEqual([expect.objectContaining({ receipt, cause: "credential" })]);
    expect(responses.at(-1)).toMatchObject({
      response: `Seu pedido salvo (recibo ${receipt}) não pôde ser retomado a tempo por falta de credencial do modelo. Se ainda precisar, envie de novo.`,
      target: SOURCE,
    });
    dispatcher.stopPoolReclaimer();
  });

  it("expires only the current owner's held messages past the deadline and keeps another owner's held work silent", async () => {
    const credentialId = exhaustedClaudeCredential();
    let now = Date.now();
    const dispatcher = new RuntimeSessionDispatcher({
      instanceId: "test",
      maxConcurrentSessions: 10,
      interactiveReservedSessions: 0,
      safeEmit: async (_topic, data) => {
        runtimeEvents.push(data);
      },
      notifyRuntimeRecoveryExhausted: async () => {},
      getConfigModel: () => "sonnet",
      crashRecovery: crashRecoveryStub,
      runtimeCredentialRecheckMs: 3_600_000,
      now: () => now,
    });
    const expiryEvents: Array<Record<string, unknown>> = [];
    (nats.emit as unknown as { mockImplementation: (fn: unknown) => void }).mockImplementation(
      async (topic: string, data: Record<string, unknown>) => {
        if (topic.endsWith(".response")) responses.push(data);
        if (topic.endsWith(".runtime") && data.type === "dispatch.resume_expired") expiryEvents.push(data);
      },
    );
    try {
      await dispatcher.handlePromptImmediate("main", { prompt: "mine", source: SOURCE });
      const held = dispatcher.stashedMessages.get("main")!;
      expect(held).toHaveLength(1);
      const ownReceipt = held[0]!.pendingId;
      const queuedAt = held[0]!.queuedAt!;
      const foreignSource = { ...SOURCE, chatId: "C0FOREIGN" };
      // Synthetic atoms restored for another session key, and for another agent under the same key.
      const foreign = {
        ...createQueuedRuntimeUserMessage({ prompt: "foreign", source: foreignSource }),
        queuedAt,
        restoredFor: { sessionKey: "retired", agentId: "main" },
      };
      const otherAgent = {
        ...createQueuedRuntimeUserMessage({ prompt: "other", source: foreignSource }),
        queuedAt,
        restoredFor: { sessionKey: SESSION_KEY, agentId: "other" },
      };
      held.push(foreign, otherAgent);

      resetRuntimeCredentialHealth(credentialId);
      now = queuedAt + 4 * 60 * 60_000 + 60_000;
      const start = spyOn(dispatcher, "startStreamingSession").mockResolvedValue();
      expect(await dispatcher.credentialWaiter.check("main")).toBe("released");

      expect(start).not.toHaveBeenCalled();
      expect(dispatcher.stashedMessages.get("main")).toEqual([foreign, otherAgent]);
      expect(expiryEvents).toEqual([expect.objectContaining({ receipt: ownReceipt, cause: "credential" })]);
      expect(responses.filter((r) => (r.target as { chatId?: string } | undefined)?.chatId === "C0FOREIGN")).toEqual(
        [],
      );
    } finally {
      dispatcher.stopPoolReclaimer();
    }
  });

  for (const [label, offset, expires] of [
    ["one minute before", -60_000, false],
    ["exactly at", 0, true],
    ["one minute after", 60_000, true],
  ] as const) {
    it(`B25 enforces the credential deadline ${label} the limit when the name returns to its owner after the wait was cancelled`, async () => {
      const credentialId = exhaustedClaudeCredential();
      let now = Date.now();
      const dispatcher = new RuntimeSessionDispatcher({
        instanceId: "test",
        maxConcurrentSessions: 10,
        interactiveReservedSessions: 0,
        safeEmit: async (_topic, data) => {
          runtimeEvents.push(data);
        },
        notifyRuntimeRecoveryExhausted: async () => {},
        getConfigModel: () => "sonnet",
        crashRecovery: crashRecoveryStub,
        runtimeCredentialRecheckMs: 3_600_000,
        now: () => now,
      });
      const expiryEvents: Array<Record<string, unknown>> = [];
      (nats.emit as unknown as { mockImplementation: (fn: unknown) => void }).mockImplementation(
        async (topic: string, data: Record<string, unknown>) => {
          if (topic.endsWith(".response")) responses.push(data);
          if (topic.endsWith(".runtime") && data.type === "dispatch.resume_expired") expiryEvents.push(data);
        },
      );
      try {
        await dispatcher.handlePromptImmediate("main", { prompt: "old", source: SOURCE });
        const held = dispatcher.stashedMessages.get("main")!;
        expect(held).toHaveLength(1);
        expect(held[0]!.credentialHeld).toBe(true);
        const oldReceipt = held[0]!.pendingId;
        const queuedAt = held[0]!.queuedAt!;
        const foreign = {
          ...createQueuedRuntimeUserMessage({ prompt: "foreign", source: { ...SOURCE, chatId: "C0FOREIGN" } }),
          queuedAt,
          credentialHeld: true as const,
          restoredFor: { sessionKey: "retired", agentId: "main" },
        };
        held.push(foreign);

        // The name leaves its owner: the recheck cancels the wait and the held atoms stay.
        renameSessionName(SESSION_KEY, "elsewhere");
        expect(await dispatcher.credentialWaiter.check("main")).toBe("released");
        expect(dispatcher.credentialWaiter.has("main")).toBe(false);
        expect(dispatcher.stashedMessages.get("main")).toHaveLength(2);

        // Later the same session takes the name back and a new request arrives with a usable credential.
        now = queuedAt + 4 * 60 * 60_000 + offset;
        renameSessionName(SESSION_KEY, "main");
        resetRuntimeCredentialHealth(credentialId);
        let atLaunch: Array<string | undefined> | undefined;
        let launchedPrompt: string | undefined;
        const start = spyOn(launcher, "startRuntimeSession").mockImplementation(async (options) => {
          atLaunch = (options.stashedMessages.get("main") ?? []).map((m) => m.pendingId);
          launchedPrompt = options.prompt.prompt;
        });
        await dispatcher.handlePromptImmediate("main", { prompt: "new", source: SOURCE });

        expect(start).toHaveBeenCalledTimes(1);
        expect(launchedPrompt).toContain("new");
        expect(atLaunch).toEqual(expires ? [foreign.pendingId] : [oldReceipt, foreign.pendingId]);
        expect(expiryEvents).toEqual(
          expires ? [expect.objectContaining({ receipt: oldReceipt, cause: "credential" })] : [],
        );
        expect(responses.filter((r) => (r.target as { chatId?: string } | undefined)?.chatId === "C0FOREIGN")).toEqual(
          [],
        );
      } finally {
        dispatcher.stopPoolReclaimer();
      }
    });
  }

  it("keeps a cold restart replay's owner-bound atoms held when the start fails before the provider handoff", async () => {
    const dispatcher = new RuntimeSessionDispatcher({
      instanceId: "test",
      maxConcurrentSessions: 10,
      interactiveReservedSessions: 0,
      safeEmit: async () => {},
      notifyRuntimeRecoveryExhausted: async () => {},
      getConfigModel: () => "sonnet",
      crashRecovery: crashRecoveryStub,
      runtimeCredentialRecheckMs: 3_600_000,
    });
    try {
      const restored = {
        ...createQueuedRuntimeUserMessage({ prompt: "restored input", source: SOURCE }),
        restoredFor: { sessionKey: SESSION_KEY, agentId: "main" },
      };
      dispatcher.stashedMessages.set("main", [restored]);
      // A non-credential failure before any input reaches the generator (for example an invalid model selector).
      spyOn(runtimeRequestBuilder, "buildRuntimeStartRequest").mockRejectedValue(new Error("invalid model selector"));
      await dispatcher.startStreamingSession("main", {
        prompt: "resume",
        _agentId: "main",
        _resumeStashedMessages: true,
        _daemonRestartResume: { restartEpoch: "update_test", sessionKey: SESSION_KEY, destinationAgentId: "main" },
      });
      expect(dispatcher.streamingSessions.has("main")).toBe(false);
      expect(dispatcher.stashedMessages.get("main")?.map((m) => m.pendingId)).toEqual([restored.pendingId]);
      expect(dispatcher.stashedMessages.get("main")?.[0]?.restoredFor).toEqual({
        sessionKey: SESSION_KEY,
        agentId: "main",
      });
    } finally {
      dispatcher.stopPoolReclaimer();
    }
  });

  function heldDispatcher(
    bootstrapState?: () => "active" | "cancelled" | "retired",
    crashRecovery = crashRecoveryStub,
    isRuntimeSessionHeld?: (sessionName: string) => boolean,
  ) {
    return new RuntimeSessionDispatcher({
      bootstrapState,
      isRuntimeSessionHeld,
      instanceId: "test",
      maxConcurrentSessions: 10,
      interactiveReservedSessions: 0,
      safeEmit: async (_topic, data) => {
        runtimeEvents.push(data);
      },
      notifyRuntimeRecoveryExhausted: async () => {},
      getConfigModel: () => "sonnet",
      crashRecovery,
      runtimeCredentialRecheckMs: 3_600_000,
    });
  }

  const quotaOwner = { sessionKey: SESSION_KEY, agentId: "main", runtimeProvider: "claude" as const, model: "sonnet" };
  function rejectedAccount() {
    const id = exhaustedClaudeCredential();
    const reset = Date.now() + 90 * 60_000;
    recordRuntimeCredentialFailure(id, {
      kind: "quota_exhausted",
      runtimeProvider: "claude",
      scope: "account",
      source: "sdk-error",
      confidence: "high",
      retryableByCredential: true,
      resetAt: reset,
    });
    return { id, reset };
  }

  it.each([
    "idle",
    // Someone is on a voice call with it. The hold keeps the handle out of pool
    // reclaim, but the rejected account must still be retired for the next turn.
    "held on a call",
    "active",
    "approval",
    "pending ids",
    "abort",
    "crash",
    "tool",
    "background",
    "tool result",
    "unmanaged",
    "broker",
    "no window",
    "stale owner",
    "missing session",
    "approval during preflight",
    "reset during preflight",
  ])("dispatches an ordinary message after a sibling account rejection (%s)", async (mode) => {
    const { id } = rejectedAccount();
    const dispatcher = heldDispatcher(undefined, crashRecoveryStub, mode === "held on a call" ? () => true : undefined);
    const start = spyOn(dispatcher, "startStreamingSession").mockResolvedValue();
    const name = mode === "missing session" ? "no-such-session" : "main";
    const interrupt = mock(async () => {});
    const live: RuntimeHostStreamingSession = {
      sessionKey: mode === "stale owner" ? "previous-session" : SESSION_KEY,
      agentId: "main",
      currentModel: "sonnet",
      queryHandle: { provider: "claude", events: (async function* () {})(), interrupt },
      abortController: new AbortController(),
      pendingMessages: [],
      pushMessage: null,
      pendingWake: false,
      starting: false,
      done: false,
      turnActive: mode === "active",
      compacting: false,
      interrupted: false,
      currentToolSafety: null,
      onTurnComplete: null,
      lastActivity: Date.now(),
      toolRunning: mode === "tool",
      toolResultDeliveryPending: mode === "tool result",
      pendingAbort: mode === "abort",
      currentTurnPendingIds: mode === "pending ids" ? ["pending"] : [],
      currentCrashRecoveryAttemptId: mode === "crash" ? "in-flight" : undefined,
      pendingBackgroundTasks:
        mode === "background" ? new Map([["task", { taskId: "task", startedAt: Date.now() }]]) : undefined,
      currentRuntimeCredential:
        mode === "unmanaged"
          ? undefined
          : {
              credentialId: id,
              runtimeProvider: "claude",
              authMethod: mode === "broker" ? "model-broker" : "oauth",
              label: "slot",
              fingerprint: "fixture",
              resolvedEnv: {},
              sensitiveEnvKeys: [],
              remoteForwardEnvKeys: [],
              bindings: [],
            },
    };
    const openApproval = () => {
      live.currentRuntimeContextKey = "rctx-pending";
      dbCreateContext({
        contextId: "approval-owner",
        contextKey: "rctx-pending",
        kind: "turn-runtime",
        sessionName: name,
        capabilities: [],
        createdAt: Date.now(),
      });
      createApprovalRequest({
        id: "waiting",
        type: "permission",
        ...SOURCE,
        sessionName: name,
        agentId: "main",
        callerContextId: "approval-owner",
        createdAt: Date.now(),
        expiresAt: Date.now() + 300_000,
      });
    };
    if (mode === "approval") openApproval();
    if (mode === "no window") resetRuntimeCredentialHealth(id);
    const plan = spyOn(modelBrokerPlanning, "planRuntimeModelBrokerRoute").mockImplementation(async () => {
      if (mode === "approval during preflight") openApproval();
      if (mode === "reset during preflight") resetRuntimeCredentialHealth(id);
      return undefined;
    });
    dispatcher.streamingSessions.set(name, live);
    const prompt = {
      prompt: "same conversation",
      source: SOURCE,
      deliveryBarrier: "after_response" as const,
      _agentId: "main",
    };
    try {
      await dispatcher.handlePromptImmediate(name, prompt);
      if (mode === "idle" || mode === "held on a call") {
        expect(live.internalAbortReason).toBe("runtime_credential_limit");
        expect(interrupt).toHaveBeenCalledTimes(1);
        expect(live.abortController.signal.aborted).toBe(true);
        expect(dispatcher.streamingSessions.has(name)).toBe(false);
        expect(start).toHaveBeenCalledTimes(1);
        const restart = start.mock.calls[0]?.[1];
        expect(restart).toMatchObject({ source: SOURCE, deliveryBarrier: "after_response" });
        expect(restart?.prompt.split("\n").at(-1)).toBe(prompt.prompt);
        expect(quotaEpisode(quotaOwner)?.first_slot).toBe(id);
      } else {
        if (mode.endsWith("during preflight")) expect(plan).toHaveBeenCalledTimes(1);
        if (mode === "no window") expect(plan).not.toHaveBeenCalled();
        if (
          [
            "approval",
            "approval during preflight",
            "pending ids",
            "abort",
            "crash",
            "background",
            "tool result",
          ].includes(mode)
        ) {
          // Run the delayed recovery decision against the same live state.
          await dispatcher["recoverIdleGapSession"](name, live, SESSION_KEY);
        }
        expect(dispatcher.streamingSessions.get(name)).toBe(live);
        expect(live.abortController.signal.aborted).toBe(false);
        expect(interrupt).not.toHaveBeenCalled();
        expect(start).not.toHaveBeenCalled();
        expect(live.pendingMessages.map((m) => String(m.message.content).split("\n").at(-1))).toEqual([prompt.prompt]);
        expect(quotaEpisode(quotaOwner)).toBeNull();
      }
    } finally {
      // A queued idle fixture has no consumer. Never let its recovery timer
      // launch a new provider against the next test's isolated database.
      if (live.idleGapRecoveryTimer) clearTimeout(live.idleGapRecoveryTimer);
      dispatcher.stopPoolReclaimer();
    }
  });

  it("marks the actual launcher hold with the rejecting turn and its provider clock", async () => {
    const { id, reset } = rejectedAccount();
    const episode = beginQuotaEpisode(quotaOwner, id, "first-turn")!;
    const dispatcher = heldDispatcher();
    try {
      expect(heldQuotaNotice(SESSION_KEY, "first-turn")).toBeUndefined();
      await dispatcher.handlePromptImmediate("main", { prompt: "kept", source: SOURCE });
      expect(dispatcher.credentialWaiter.has("main")).toBe(true);
      expect(dispatcher.stashedMessages.get("main")?.map((m) => String(m.message.content).split("\n").at(-1))).toEqual([
        "kept",
      ]);
      expect(quotaEpisode(quotaOwner)).toMatchObject({ episode: episode.episode, held: 1, provider_reset: reset });
      expect(heldQuotaNotice(SESSION_KEY, "first-turn")?.text).toContain(
        new Date(reset).toISOString().slice(0, 16).replace("T", " ") + " UTC",
      );
      expect(responses).toHaveLength(1);
    } finally {
      dispatcher.stopPoolReclaimer();
    }
  });

  it.each(["human", "operator", "internal", "cron", "sentinel", "done", "replaced"])(
    "emits the actual switch once for the admitted launch source (%s)",
    async (mode) => {
      const { id } = rejectedAccount();
      const episode = beginQuotaEpisode(quotaOwner, id, "first-turn")!;
      createRuntimeCredential({
        id: "peer",
        label: "fixture-peer",
        runtimeProvider: "claude",
        agentAllowlist: ["main"],
        modelAllowlist: ["sonnet"],
        bindings: [
          {
            sourceKind: "provider-profile",
            targetKind: "auth-profile",
            targetName: "profile",
            secretRef: "file:/fixture",
            sensitive: true,
            remoteForward: false,
          },
        ],
      });
      const provider = providerRegistry.createRuntimeProvider("claude");
      spyOn(providerRegistry, "createRuntimeProvider").mockReturnValue(provider);
      const live = new Map<string, RuntimeHostStreamingSession>();
      const started = spyOn(provider, "startSession").mockImplementation(() => {
        if (mode === "done") live.get("main")!.done = true;
        if (mode === "replaced") live.set("main", { ...live.get("main")! });
        return { provider: "claude", events: (async function* () {})(), interrupt: async () => {} };
      });
      const loop = spyOn(hostLoop, "runRuntimeEventLoop").mockResolvedValue();
      if (mode === "sentinel") {
        const config = configStore.getConfig();
        spyOn(configStore, "getConfig").mockReturnValue({
          ...config,
          agents: { main: { ...config.agents.main!, mode: "sentinel" } },
        });
      }
      const target = { ...SOURCE, threadId: "original" };
      const original: RuntimeLaunchPrompt = {
        prompt: "original",
        source: target,
        ...(mode === "operator" ? { _operatorPrivateReader: true } : {}),
        ...(mode === "internal" ? { source: { ...target, actorType: "system" as const } } : {}),
        ...(mode === "cron" ? { _jobId: "job" } : {}),
      };
      for (let i = 0; i < 2; i++) {
        const stash = new Map([["main", [createQueuedRuntimeUserMessage(original)]]]);
        await startRuntimeSession({
          sessionName: "main",
          prompt: { prompt: "restart", _resumeStashedMessages: true, source: { ...SOURCE, threadId: "wrong" } },
          configModel: "sonnet",
          instanceId: "test",
          streamingSessions: live,
          stashedMessages: stash,
          safeEmit: async () => {},
          drainPendingStarts: () => {},
          crashRecovery: crashRecoveryStub,
        });
        expect(started).toHaveBeenCalledTimes(i + 1);
        expect(loop.mock.calls[i]?.[0].streaming.quotaEpisodeId).toBe(episode.episode);
        expect(loop.mock.calls[i]?.[0].streaming.currentRuntimeCredential?.credentialId).toBe("peer");
        live.get("main")?.abortController.abort();
        live.clear();
      }
      if (mode === "human" || mode === "operator") {
        expect(responses).toHaveLength(1);
        expect(responses[0]).toMatchObject({ target, _emitId: episode.episode });
        expect(String(responses[0]?.response)).toContain("Retomei seu pedido");
        expect(String(responses[0]?.response).includes("conta")).toBe(mode === "operator");
      } else expect(responses).toEqual([]);
    },
  );

  function reviewDispatcher(reviewResume?: ReviewResumePorts, now?: () => number) {
    return new RuntimeSessionDispatcher({
      now,
      reviewResume: reviewResume && {
        ...reviewResume,
        threadStart: (prompt) =>
          prompt._slackThreadLifecycle?.eventType === "thread.created" ? prompt._slackThreadLifecycle : undefined,
      },
      instanceId: "test",
      maxConcurrentSessions: 10,
      interactiveReservedSessions: 0,
      safeEmit: async (_topic, data) => {
        runtimeEvents.push(data);
      },
      notifyRuntimeRecoveryExhausted: async () => {},
      getConfigModel: () => "sonnet",
      crashRecovery: crashRecoveryStub,
      runtimeCredentialRecheckMs: 3_600_000,
    });
  }

  for (const model of ["opus", "sonnet"]) {
    it(`holds ${model} when only main has access and resumes once for the original reviewer (#1484, #1486)`, async () => {
      const key = "agent:reviewer:held";
      const name = "held-review";
      const reviewer = { id: "reviewer", cwd: stateDir!, provider: "claude", model };
      dbCreateAgent(reviewer);
      const config = configStore.getConfig();
      spyOn(configStore, "getConfig").mockReturnValue({ ...config, agents: { ...config.agents, reviewer } });
      getOrCreateSession(key, reviewer.id, reviewer.cwd, { name, modelOverride: model });
      // Only fixture bindings. No secret is resolved and the launch after recovery is intercepted.
      for (let n = 0; n < 12; n++) {
        const envName = `RAVI_TEST_SCOPE_${n}`;
        createRuntimeCredential({
          id: `rcred_scope_${n}`,
          label: `fixture-scope-${n}`,
          runtimeProvider: "claude",
          authMethod: "oauth",
          agentAllowlist: [n === 0 ? "main" : "reviewer"],
          enabled: n < 6,
          status: n === 0 ? "healthy" : n < 6 ? "exhausted" : "disabled",
          bindings: [
            {
              sourceKind: "env",
              targetKind: "env",
              targetName: "CLAUDE_CODE_OAUTH_TOKEN",
              secretRef: `env:${envName}`,
              sourceHint: envName,
              sensitive: true,
              remoteForward: false,
            },
          ],
        });
      }
      const request = { runtimeProvider: "claude", model, agentId: reviewer.id };
      expect(selectRuntimeCredential({ ...request, agentId: "main" }).credential?.id).toBe("rcred_scope_0");
      const denied = selectRuntimeCredential(request);
      expect(denied.credential).toBeNull();
      expect(denied.rejected.filter((r) => r.reason === "agent_not_allowed").map((r) => r.credentialId)).toEqual([
        "rcred_scope_0",
      ]);
      expect(denied.rejected.filter((r) => r.reason === "status:exhausted")).toHaveLength(5);
      expect(denied.rejected.filter((r) => r.reason === "disabled")).toHaveLength(6);
      const sha = "b".repeat(40);
      const target = { repo: "o/r", pr: 1484, sha };
      const binding = {
        requestId: reviewThreadKey(target),
        childSessionKey: key,
        parentSessionKey: SESSION_KEY,
        eventType: "thread.created",
      };
      const readPull = mock(async () => ({ state: "open" as const, headSha: sha }));
      const dispatcher = reviewDispatcher({
        readThread: () => ({
          ...binding,
          createdAt: 1,
          status: "open",
          initialPrompt: `Revisão independente: o/r #1484 @ bbbbbbb\n- SHA a revisar: ${sha}`,
        }),
        requestIdForKey: (_, k) => k,
        followedRepositories: () => new Set(["o/r"]),
        readPull,
      });
      try {
        await dispatcher.handlePromptImmediate(name, {
          prompt: "review once",
          _agentId: reviewer.id,
          _slackThreadLifecycle: binding,
        });
        expect(dispatcher.credentialWaiter.snapshot()[0]?.selection).toMatchObject(request);
        const event = listRecentSessionEventsByType(key, "runtime.start", { limit: 1 })[0];
        expect(reviewStartFailure(event)).toMatchObject({
          reason: "held",
          agentRestricted: true,
          quotaExhausted: true,
        });
        const start = spyOn(launcher, "startRuntimeSession").mockResolvedValue();
        for (let tick = 0; tick < 2; tick++) expect(await dispatcher.credentialWaiter.check(name)).toBe("waiting");
        expect(start).not.toHaveBeenCalled();
        expect(readPull).not.toHaveBeenCalled();
        expect(dispatcher.stashedMessages.get(name)).toHaveLength(1);
        // Only the fixture's quota changes. The allowlist on every entry is unchanged.
        resetRuntimeCredentialHealth("rcred_scope_1");
        expect(selectRuntimeCredential(request).credential?.id).toBe("rcred_scope_1");
        expect(await dispatcher.credentialWaiter.check(name)).toBe("resumed");
        expect(await dispatcher.credentialWaiter.check(name)).toBe("released");
        expect(readPull).toHaveBeenCalledTimes(1);
        expect(start).toHaveBeenCalledTimes(1);
        expect(start.mock.calls[0]?.[0]).toMatchObject({
          sessionName: name,
          prompt: { _agentId: "reviewer", _resumeStashedMessages: true },
        });
      } finally {
        dispatcher.stopPoolReclaimer();
      }
    });
  }

  it("reconciles the existing review hold before launch, retains it on read failure and preserves a sibling prompt", async () => {
    const id = exhaustedClaudeCredential();
    const sha = "a".repeat(40);
    const requestId = reviewThreadKey({ repo: "o/r", pr: 1484, sha });
    const binding = {
      requestId,
      childSessionKey: SESSION_KEY,
      parentSessionKey: "parent",
      eventType: "thread.created",
    };
    let attempts = 0;
    const dispatcher = reviewDispatcher({
      readThread: () => ({
        ...binding,
        createdAt: 1,
        status: "open",
        initialPrompt: `Revisão independente: o/r #1484 @ aaaaaaa\n- SHA a revisar: ${sha}`,
      }),
      requestIdForKey: (_, key) => key,
      followedRepositories: () => new Set(["o/r"]),
      readPull: async () => {
        if (++attempts === 1) throw new Error("temporary failure");
        return { state: "open", headSha: "b".repeat(40) };
      },
    });
    try {
      await dispatcher.handlePromptImmediate("main", {
        prompt: "old review",
        source: SOURCE,
        _slackThreadLifecycle: binding,
      });
      const start = spyOn(launcher, "startRuntimeSession").mockResolvedValue();
      resetRuntimeCredentialHealth(id);
      expect(await dispatcher.credentialWaiter.check("main")).toBe("waiting");
      expect(start).not.toHaveBeenCalled();
      expect(dispatcher.stashedMessages.get("main")).toHaveLength(1);
      dispatcher.stashedMessages.get("main")!.push(createQueuedRuntimeUserMessage({ prompt: "keep me" }));
      expect(await dispatcher.credentialWaiter.check("main")).toBe("resumed");
      expect(start).toHaveBeenCalledTimes(1);
      expect(start.mock.calls[0]![0].prompt.prompt).toBe("keep me");
      expect(dispatcher.stashedMessages.get("main")).toHaveLength(1);
    } finally {
      dispatcher.stopPoolReclaimer();
    }
  });

  it("drops a restored credential hold past its deadline when a held review prunes the stash before the first start (N1)", async () => {
    const id = exhaustedClaudeCredential();
    const sha = "c".repeat(40);
    const binding = {
      requestId: reviewThreadKey({ repo: "o/r", pr: 1484, sha }),
      childSessionKey: SESSION_KEY,
      parentSessionKey: "parent",
      eventType: "thread.created",
    };
    const expired: Array<Record<string, unknown>> = [];
    (nats.emit as unknown as { mockImplementation: (fn: unknown) => void }).mockImplementation(
      async (topic: string, data: Record<string, unknown>) => {
        if (topic.endsWith(".response")) responses.push(data);
        if (topic.endsWith(".runtime") && data.type === "dispatch.resume_expired") expired.push(data);
      },
    );
    const dispatcher = reviewDispatcher({
      readThread: () => ({
        ...binding,
        createdAt: 1,
        status: "open",
        initialPrompt: `Revisão independente: o/r #1484 @ ccccccc\n- SHA a revisar: ${sha}`,
      }),
      requestIdForKey: (_, key) => key,
      followedRepositories: () => new Set(["o/r"]),
      readPull: async () => ({ state: "open", headSha: sha }),
    });
    try {
      await dispatcher.handlePromptImmediate("main", {
        prompt: "held review",
        source: SOURCE,
        _slackThreadLifecycle: binding,
      });
      expect(dispatcher.stashedMessages.get("main")).toHaveLength(1);
      // Restored by a planned update short of its deadline; 100 ms past it by the clock
      // when the held review prunes the stash. The deadline is never extended.
      const now = Date.now();
      const restored = {
        ...createQueuedRuntimeUserMessage({ prompt: "restored hold", source: SOURCE }),
        credentialHeld: true as const,
        queuedAt: now - 4 * 60 * 60_000 - 100,
      };
      dispatcher.stashedMessages.get("main")!.push(restored);
      const start = spyOn(launcher, "startRuntimeSession").mockResolvedValue();
      resetRuntimeCredentialHealth(id);
      expect(await dispatcher.credentialWaiter.check("main")).toBe("resumed");
      expect(expired.map((e) => e.receipt)).toContain(restored.pendingId);
      for (const call of start.mock.calls)
        expect((call[0].stashedMessages.get("main") ?? []).map((m) => m.pendingId)).not.toContain(restored.pendingId);
    } finally {
      dispatcher.stopPoolReclaimer();
    }
  });

  it("keeps a manual thread's first instruction through its confirmed restart start, then expires it by the clock in a new wait (B26)", async () => {
    const deadline = 1_800_000_000_000;
    let clock = deadline - 250;
    const binding = {
      requestId: "manual-thread-request",
      childSessionKey: SESSION_KEY,
      parentSessionKey: "parent",
      eventType: "thread.created",
    };
    // The real Slack adapter: any created thread bootstrapped by the channel is a held start.
    const dispatcher = new RuntimeSessionDispatcher({
      now: () => clock,
      reviewResume: {
        threadStart: slackReviewThreadStart,
        readThread: () => {
          // Verifying the thread takes long enough to cross the held request's deadline.
          clock = deadline + 1;
          return { ...binding, createdAt: 1, status: "open", initialPrompt: "Corrija o README" };
        },
        requestIdForKey: (_, key) => key,
        followedRepositories: () => new Set<string>(),
        readPull: async () => ({ state: "open", headSha: "a".repeat(40) }),
      },
      instanceId: "test",
      maxConcurrentSessions: 10,
      interactiveReservedSessions: 0,
      safeEmit: async (_topic, data) => {
        runtimeEvents.push(data);
      },
      notifyRuntimeRecoveryExhausted: async () => {},
      getConfigModel: () => "sonnet",
      crashRecovery: crashRecoveryStub,
      runtimeCredentialRecheckMs: 3_600_000,
    });
    const expired: Array<Record<string, unknown>> = [];
    (nats.emit as unknown as { mockImplementation: (fn: unknown) => void }).mockImplementation(
      async (topic: string, data: Record<string, unknown>) => {
        if (topic.endsWith(".response")) responses.push(data);
        if (topic.endsWith(".runtime") && data.type === "dispatch.resume_expired") expired.push(data);
      },
    );
    const restartEpoch = "manual-thread-epoch";
    const first = {
      ...createQueuedRuntimeUserMessage({
        prompt: "Corrija o README",
        source: SOURCE,
        _slackThreadLifecycle: binding,
        _turnOrigin: buildChannelTurnOrigin("session.bootstrap", { type: "agent", id: "main" }, "root-context"),
      }),
      credentialHeld: true as const,
      queuedAt: deadline - 4 * 60 * 60_000,
    };
    dbUpsertDaemonRestartEpoch({ restartEpoch, reason: "update", createdAt: deadline - 120_000 });
    dbRecordDaemonRestartSessionSnapshot({
      restartEpoch,
      sessionKey: SESSION_KEY,
      sessionName: "main",
      activity: "queued",
      nonIdle: true,
      lastActivityAt: deadline - 120_000,
      stoppedAt: deadline - 120_000,
      pendingMessages: [first],
      metadata: { crashRecoveryRestartResumeMode: "pending_only" },
    });
    const start = spyOn(launcher, "startRuntimeSession").mockResolvedValue();
    try {
      await dispatcher.handlePromptImmediate("main", {
        ...restartWake({
          restartEpoch,
          reason: "update",
          sessionKey: SESSION_KEY,
          plannedUpdate: true,
          mode: "pending_only",
        }),
        _agentId: "main",
      });
      // Admitted short of the deadline: its own start keeps it even after the deadline passed.
      expect(clock).toBe(deadline + 1);
      expect(start).toHaveBeenCalledTimes(1);
      const launched = start.mock.calls[0]![0].stashedMessages.get("main") ?? [];
      expect(launched.map((m) => m.pendingId)).toEqual([first.pendingId]);
      expect(expired).toEqual([]);
      // That start finds no credential: a new wait. The clock decides; nothing renews four hours.
      const stash = new Map([["main", launched.map((m) => ({ ...m }))]]);
      sessionLauncher.holdStartForRuntimeCredential(
        {
          sessionName: "main",
          prompt: { prompt: "start" },
          stashedMessages: stash,
          holdForRuntimeCredential: () => {},
        },
        [],
        { runtimeProvider: "claude", model: "sonnet", agentId: "main" } as never,
        { sessionKey: SESSION_KEY, agentId: "main" },
      );
      const rearmed = stash.get("main")![0]!;
      expect(rearmed.credentialAdmittedAt).toBeUndefined();
      expect(rearmed.queuedAt).toBe(first.queuedAt);
      expect(credentialHoldExpired(rearmed, clock)).toBe(true);
    } finally {
      start.mockRestore();
      dispatcher.stopPoolReclaimer();
    }
  });

  it("drops a manual thread's first instruction when its own start runs past the five-minute grace, and wakes the lost task once (B26, N1)", async () => {
    const deadline = 1_800_000_000_000;
    let clock = deadline - 250;
    const wakes: Array<{ name: string; taskIds: unknown }> = [];
    const binding = {
      requestId: "manual-thread-request",
      childSessionKey: SESSION_KEY,
      parentSessionKey: "parent",
      eventType: "thread.created",
    };
    // The real Slack adapter: any created thread bootstrapped by the channel is a held start.
    const dispatcher = new RuntimeSessionDispatcher({
      now: () => clock,
      reviewResume: {
        threadStart: slackReviewThreadStart,
        readThread: () => {
          // Verifying the thread takes longer than the grace of the confirmed admission.
          clock = deadline - 250 + 5 * 60_000 + 1;
          return { ...binding, createdAt: 1, status: "open", initialPrompt: "Corrija o README" };
        },
        requestIdForKey: (_, key) => key,
        followedRepositories: () => new Set<string>(),
        readPull: async () => ({ state: "open", headSha: "a".repeat(40) }),
      },
      instanceId: "test",
      maxConcurrentSessions: 10,
      interactiveReservedSessions: 0,
      safeEmit: async (_topic, data) => {
        runtimeEvents.push(data);
      },
      notifyRuntimeRecoveryExhausted: async () => {},
      getConfigModel: () => "sonnet",
      crashRecovery: crashRecoveryStub,
      runtimeCredentialRecheckMs: 3_600_000,
      publishBackgroundWake: async (name, data) => {
        wakes.push({ name, taskIds: (data._backgroundTask as { taskIds?: unknown } | undefined)?.taskIds });
      },
    });
    const expired: Array<Record<string, unknown>> = [];
    (nats.emit as unknown as { mockImplementation: (fn: unknown) => void }).mockImplementation(
      async (topic: string, data: Record<string, unknown>) => {
        if (topic.endsWith(".response")) responses.push(data);
        if (topic.endsWith(".runtime") && data.type === "dispatch.resume_expired") expired.push(data);
      },
    );
    const restartEpoch = "manual-thread-epoch";
    const first = {
      ...createQueuedRuntimeUserMessage({
        prompt: "Corrija o README",
        source: SOURCE,
        _slackThreadLifecycle: binding,
        _turnOrigin: buildChannelTurnOrigin("session.bootstrap", { type: "agent", id: "main" }, "root-context"),
      }),
      credentialHeld: true as const,
      queuedAt: deadline - 4 * 60 * 60_000,
    };
    dbUpsertDaemonRestartEpoch({ restartEpoch, reason: "update", createdAt: deadline - 120_000 });
    dbRecordDaemonRestartSessionSnapshot({
      restartEpoch,
      sessionKey: SESSION_KEY,
      sessionName: "main",
      activity: "queued",
      nonIdle: true,
      lastActivityAt: deadline - 120_000,
      stoppedAt: deadline - 120_000,
      pendingMessages: [first],
      metadata: { crashRecoveryRestartResumeMode: "pending_only" },
    });
    // The receipt reported a lost task to this restart turn.
    recordSessionEvent({
      sessionKey: SESSION_KEY,
      sessionName: "main",
      agentId: "main",
      eventType: "background_task.lost",
      eventGroup: "session",
      timestamp: deadline - 100_000,
      payloadJson: { taskId: "lost-1", restartEpoch, reason: "reported_by_restart_turn" },
    });
    const start = spyOn(launcher, "startRuntimeSession").mockResolvedValue();
    try {
      await dispatcher.handlePromptImmediate("main", {
        ...restartWake({
          restartEpoch,
          reason: "update",
          sessionKey: SESSION_KEY,
          plannedUpdate: true,
          mode: "pending_only",
        }),
        _agentId: "main",
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
      for (const call of start.mock.calls)
        expect((call[0].stashedMessages.get("main") ?? []).map((m) => m.pendingId)).not.toContain(first.pendingId);
      expect(expired.map((e) => e.receipt)).toEqual([first.pendingId]);
      expect(wakes).toEqual([{ name: "main", taskIds: ["lost-1"] }]);
    } finally {
      start.mockRestore();
      dispatcher.stopPoolReclaimer();
    }
  });

  it("judges a confirmed restart admission's grace at its bounds (N1)", () => {
    const now = 1_800_000_000_000;
    const ttl = 4 * 60 * 60_000;
    const grace = 5 * 60_000;
    // Short of the deadline when admitted, already past it by the clock.
    const hold = { credentialHeld: true as const, queuedAt: now - ttl - 1 };
    expect(credentialHoldExpired(hold, now)).toBe(true);
    expect(credentialHoldExpired({ ...hold, credentialAdmittedAt: now - 2 }, now)).toBe(false);
    // Exactly five minutes after the admission the grace still holds; one more millisecond and the clock decides.
    const late = { credentialHeld: true as const, queuedAt: now - grace - ttl + 1 };
    expect(credentialHoldExpired({ ...late, credentialAdmittedAt: now - grace }, now)).toBe(false);
    expect(credentialHoldExpired({ ...late, credentialAdmittedAt: now - grace - 1 }, now)).toBe(true);
    // A future, non-finite or non-numeric instant never stands in for the clock.
    expect(credentialHoldExpired({ ...hold, credentialAdmittedAt: now + 1 }, now)).toBe(true);
    expect(credentialHoldExpired({ ...hold, credentialAdmittedAt: Number.NaN }, now)).toBe(true);
    expect(credentialHoldExpired({ ...hold, credentialAdmittedAt: "x" as unknown as number }, now)).toBe(true);
  });

  it("expires a legacy held atom without a queued time by the wait's start in the prune (N4)", () => {
    const dispatcher = reviewDispatcher();
    try {
      const legacy = {
        ...createQueuedRuntimeUserMessage({ prompt: "legacy", source: SOURCE }),
        credentialHeld: true as const,
      };
      delete (legacy as { queuedAt?: number }).queuedAt;
      dispatcher.stashedMessages.set("main", [legacy]);
      const now = Date.now();
      const expired = (
        dispatcher as unknown as {
          pruneHeldMessages(name: string, input: { cutoff: number; holdSince: number }): unknown[];
        }
      ).pruneHeldMessages("main", { cutoff: now - 1000, holdSince: now - 2000 });
      expect(expired).toHaveLength(1);
      expect(dispatcher.stashedMessages.has("main")).toBe(false);
    } finally {
      dispatcher.stopPoolReclaimer();
    }
  });

  it("gives the restart turn's report back when a credential wait expires its last restored hold (B26)", async () => {
    exhaustedClaudeCredential();
    const restartEpoch = "timer-epoch";
    const wakes: Array<{ name: string; taskIds: unknown }> = [];
    const dispatcher = new RuntimeSessionDispatcher({
      instanceId: "test",
      maxConcurrentSessions: 10,
      interactiveReservedSessions: 0,
      safeEmit: async () => {},
      notifyRuntimeRecoveryExhausted: async () => {},
      getConfigModel: () => "sonnet",
      crashRecovery: crashRecoveryStub,
      runtimeCredentialRecheckMs: 3_600_000,
      publishBackgroundWake: async (name, data) => {
        wakes.push({ name, taskIds: (data._backgroundTask as { taskIds?: unknown } | undefined)?.taskIds });
      },
    });
    try {
      recordSessionEvent({
        sessionKey: SESSION_KEY,
        sessionName: "main",
        agentId: "main",
        eventType: "background_task.lost",
        eventGroup: "session",
        timestamp: Date.now() - 60_000,
        payloadJson: { taskId: "lost-1", restartEpoch, reason: "reported_by_restart_turn" },
      });
      // Confirmed and started, then the start found no credential: a new wait judged by the clock.
      const restored = {
        ...createQueuedRuntimeUserMessage({ prompt: "restored", source: SOURCE }),
        credentialHeld: true as const,
        queuedAt: Date.now() - 4 * 60 * 60_000 - 1,
        restoredRestartEpoch: restartEpoch,
        restoredFor: { sessionKey: SESSION_KEY, agentId: "main" },
      };
      dispatcher.stashedMessages.set("main", [restored]);
      dispatcher.credentialWaiter.arm("main", { runtimeProvider: "claude", model: "sonnet", agentId: "main" } as never);
      await dispatcher.credentialWaiter.check("main");
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(dispatcher.stashedMessages.has("main")).toBe(false);
      expect(wakes).toEqual([{ name: "main", taskIds: ["lost-1"] }]);
      // A second check finds nothing left and does not wake again.
      await dispatcher.credentialWaiter.check("main");
      expect(wakes).toHaveLength(1);
    } finally {
      dispatcher.stopPoolReclaimer();
    }
  });

  it("never lets a restart grace keep an authenticated review past its deadline (B28)", async () => {
    exhaustedClaudeCredential();
    const sha = "e".repeat(40);
    const binding = {
      requestId: reviewThreadKey({ repo: "o/r", pr: 1484, sha }),
      childSessionKey: SESSION_KEY,
      parentSessionKey: "parent",
      eventType: "thread.created",
    };
    const dispatcher = reviewDispatcher({
      readThread: () => ({
        ...binding,
        createdAt: 1,
        status: "open",
        initialPrompt: `Revisão independente: o/r #1484 @ eeeeeee\n- SHA a revisar: ${sha}`,
      }),
      requestIdForKey: (_, key) => key,
      followedRepositories: () => new Set(["o/r"]),
      readPull: async () => ({ state: "open", headSha: sha }),
    });
    try {
      // A real held review, then aged: confirmed 100 ms ago, past its deadline by the clock.
      await dispatcher.handlePromptImmediate("main", {
        prompt: "review",
        source: SOURCE,
        _slackThreadLifecycle: binding,
      });
      const now = Date.now();
      const stamp = { queuedAt: now - 4 * 60 * 60_000 - 1, credentialAdmittedAt: now - 100 };
      const review = { ...dispatcher.stashedMessages.get("main")![0]!, ...stamp };
      const ordinary = {
        ...createQueuedRuntimeUserMessage({ prompt: "ordinary", source: SOURCE }),
        credentialHeld: true as const,
        ...stamp,
      };
      const admission = dispatcher as unknown as {
        expireCredentialHoldsAtAdmission(name: string): Array<{ pendingId?: string }>;
        pruneHeldMessages(name: string): Array<{ pendingId?: string }>;
      };
      dispatcher.stashedMessages.set("main", [review, ordinary]);
      expect(admission.expireCredentialHoldsAtAdmission("main").map((m) => m.pendingId)).toEqual([review.pendingId]);
      dispatcher.stashedMessages.set("main", [{ ...review }, { ...ordinary }]);
      expect(admission.pruneHeldMessages("main").map((m) => m.pendingId)).toEqual([review.pendingId]);
      expect((dispatcher.stashedMessages.get("main") ?? []).map((m) => m.pendingId)).toEqual([ordinary.pendingId]);
    } finally {
      dispatcher.stopPoolReclaimer();
    }
  });

  async function obsoleteReviewHold(sha: string) {
    const id = exhaustedClaudeCredential();
    const binding = {
      requestId: reviewThreadKey({ repo: "o/r", pr: 1464, sha }),
      childSessionKey: SESSION_KEY,
      parentSessionKey: "parent",
      eventType: "thread.created",
    };
    const dispatcher = reviewDispatcher({
      readThread: () => ({
        ...binding,
        createdAt: 1,
        status: "open",
        initialPrompt: `Revisão independente: o/r #1464 @ ${sha.slice(0, 7)}\n- SHA a revisar: ${sha}`,
      }),
      requestIdForKey: (_, key) => key,
      followedRepositories: () => new Set(["o/r"]),
      // The pull request moved on: the held review is obsolete and leaves the stash.
      readPull: async () => ({ state: "open", headSha: "f".repeat(40) }),
    });
    await dispatcher.handlePromptImmediate("main", {
      prompt: "old review",
      source: SOURCE,
      _slackThreadLifecycle: binding,
    });
    expect(dispatcher.stashedMessages.get("main")).toHaveLength(1);
    resetRuntimeCredentialHealth(id);
    return dispatcher;
  }

  it("rebuilds the resumed start from the current owner's held atoms only after pruning a review", async () => {
    const dispatcher = await obsoleteReviewHold("d".repeat(40));
    try {
      const foreignSource = { ...SOURCE, chatId: "C0FOREIGN" };
      const foreign = {
        ...createQueuedRuntimeUserMessage({ prompt: "foreign", source: foreignSource }),
        restoredFor: { sessionKey: "retired", agentId: "main" },
      };
      dispatcher.stashedMessages
        .get("main")!
        .push(createQueuedRuntimeUserMessage({ prompt: "keep me", source: SOURCE }), foreign);
      const start = spyOn(launcher, "startRuntimeSession").mockResolvedValue();
      expect(await dispatcher.credentialWaiter.check("main")).toBe("resumed");
      expect(start).toHaveBeenCalledTimes(1);
      const launched = start.mock.calls[0]![0].prompt;
      expect(launched.prompt).toBe("keep me");
      expect(launched.source).toEqual(SOURCE);
      expect(dispatcher.stashedMessages.get("main")?.map((m) => m.message.content)).toEqual(["keep me", "foreign"]);
    } finally {
      dispatcher.stopPoolReclaimer();
    }
  });

  it("keeps a restart replay's destination and restart contract when a held review is pruned before launch", async () => {
    const dispatcher = await obsoleteReviewHold("e".repeat(40));
    try {
      dispatcher.stashedMessages
        .get("main")!
        .push(createQueuedRuntimeUserMessage({ prompt: "keep me", source: SOURCE }));
      const restart = { restartEpoch: "update_test", sessionKey: SESSION_KEY, destinationAgentId: "main" };
      const start = spyOn(launcher, "startRuntimeSession").mockResolvedValue();
      dispatcher.credentialWaiter.cancel("main");
      await dispatcher.startStreamingSession("main", {
        prompt: "resume",
        _agentId: "main",
        _resumeStashedMessages: true,
        _daemonRestartResume: restart,
      });
      expect(start).toHaveBeenCalledTimes(1);
      const launched = start.mock.calls[0]![0].prompt;
      expect(launched.prompt).toBe("keep me");
      expect(launched._agentId).toBe("main");
      expect(launched._daemonRestartResume).toEqual(restart);
      expect(launched._resumeStashedMessages).toBe(true);
    } finally {
      dispatcher.stopPoolReclaimer();
    }
  });

  it("N5 ends a restart replay whose only held atom was an obsolete review without launching or keeping it", async () => {
    const dispatcher = await obsoleteReviewHold("9".repeat(40));
    try {
      const foreign = {
        ...createQueuedRuntimeUserMessage({ prompt: "foreign", source: { ...SOURCE, chatId: "C0FOREIGN" } }),
        restoredFor: { sessionKey: "retired", agentId: "main" },
      };
      dispatcher.stashedMessages.get("main")!.push(foreign);
      const start = spyOn(launcher, "startRuntimeSession").mockResolvedValue();
      dispatcher.credentialWaiter.cancel("main");
      await dispatcher.startStreamingSession("main", {
        prompt: "resume",
        _agentId: "main",
        _resumeStashedMessages: true,
        _daemonRestartResume: { restartEpoch: "update_test", sessionKey: SESSION_KEY, destinationAgentId: "main" },
      });
      // The owner's work was the obsolete review, already closed by reconciliation: nothing runs,
      // the other owner's atom stays held for it, and the slot is released.
      expect(start).not.toHaveBeenCalled();
      expect(dispatcher.stashedMessages.get("main")).toEqual([foreign]);
      expect(dispatcher.getRuntimeSessionPoolSnapshot().pendingStarts).toBe(0);
    } finally {
      dispatcher.stopPoolReclaimer();
    }
  });

  it("waits while a liveness pass holds the review attempt, then resumes once (#1480 exclusion)", async () => {
    const id = exhaustedClaudeCredential();
    const sha = "c".repeat(40);
    const binding = {
      requestId: reviewThreadKey({ repo: "o/r", pr: 1484, sha }),
      parentSessionKey: "parent",
      childSessionKey: SESSION_KEY,
      eventType: "thread.created",
    };
    const review = { prompt: "held review", source: SOURCE, _slackThreadLifecycle: binding };
    let reads = 0;
    const dispatcher = reviewDispatcher({
      readThread: () => ({
        ...binding,
        status: "open",
        createdAt: 1,
        initialPrompt: `Revisão independente: o/r #1484 @ ccccccc\n- SHA a revisar: ${sha}`,
      }),
      requestIdForKey: (_, key) => key,
      followedRepositories: () => new Set(["o/r"]),
      readPull: async () => {
        reads++;
        return { state: "open", headSha: sha };
      },
    });
    try {
      await dispatcher.handlePromptImmediate("main", review);
      const start = spyOn(launcher, "startRuntimeSession").mockResolvedValue();
      resetRuntimeCredentialHealth(id);
      const leave = tryEnterReviewAttempt(binding.requestId)!;
      expect(await dispatcher.credentialWaiter.check("main")).toBe("waiting");
      expect(start).not.toHaveBeenCalled();
      expect(reads).toBe(0);
      expect(dispatcher.stashedMessages.get("main")).toHaveLength(1);
      leave();
      expect(await dispatcher.credentialWaiter.check("main")).toBe("resumed");
      expect(start).toHaveBeenCalledTimes(1);
      // The dispatcher released the attempt after the launch: liveness may enter again.
      const again = tryEnterReviewAttempt(binding.requestId);
      expect(again).not.toBeNull();
      again?.();
    } finally {
      dispatcher.stopPoolReclaimer();
    }
  });

  for (const scenario of [
    "expiry",
    "redelivery",
    "redelivery with later closure",
    "redelivery with moved head",
    "follow-up",
  ]) {
    it(`reconciles a held review on ${scenario} without losing ordinary messages`, async () => {
      const id = exhaustedClaudeCredential();
      const sha = "c".repeat(40);
      const binding = {
        requestId: reviewThreadKey({ repo: "o/r", pr: 1484, sha }),
        parentSessionKey: "parent",
        childSessionKey: SESSION_KEY,
        eventType: "thread.created",
      };
      const review = { prompt: "held review", source: SOURCE, _slackThreadLifecycle: binding };
      let now = Date.now();
      let closed = false;
      let reads = 0;
      const redelivery = scenario.startsWith("redelivery");
      const dispatcher = reviewDispatcher(
        {
          readThread: () => ({
            ...binding,
            status: closed ? "closed" : "open",
            createdAt: 1,
            initialPrompt: `Revisão independente: o/r #1484 @ ccccccc\n- SHA a revisar: ${sha}`,
          }),
          requestIdForKey: (_, key) => key,
          followedRepositories: () => new Set(["o/r"]),
          readPull: async () => {
            reads++;
            if (scenario === "follow-up" && reads === 1) throw new Error("read timed out");
            if (redelivery && reads === 1) {
              closed = scenario === "redelivery";
              const stash = dispatcher.stashedMessages.get("main")!;
              stash.push(createQueuedRuntimeUserMessage(review), createQueuedRuntimeUserMessage({ prompt: "sibling" }));
            }
            // Both copies now share a single check at the next admission.
            if (reads === 2 && scenario === "redelivery with later closure") closed = true;
            if (reads === 2 && scenario === "redelivery with moved head")
              return { state: "open", headSha: "d".repeat(40) };
            return { state: "open", headSha: sha };
          },
        },
        () => now,
      );
      try {
        await dispatcher.handlePromptImmediate("main", review);
        const start = spyOn(launcher, "startRuntimeSession").mockResolvedValue();
        if (scenario === "expiry") {
          now = dispatcher.stashedMessages.get("main")![0]!.queuedAt! + 241 * 60_000;
          expect(await dispatcher.credentialWaiter.check("main")).toBe("released");
          expect(listRecentSessionEventsByType(SESSION_KEY, "review.start.ended")[0]).toMatchObject({
            status: "expired",
            payloadJson: { requestId: binding.requestId },
          });
          expect(start).not.toHaveBeenCalled();
          return;
        }
        resetRuntimeCredentialHealth(id);
        if (redelivery) {
          expect(await dispatcher.credentialWaiter.check("main")).toBe("waiting");
        } else {
          await dispatcher.handlePromptImmediate("main", { prompt: "sibling", source: SOURCE });
        }
        expect(start).not.toHaveBeenCalled();
        expect(await dispatcher.credentialWaiter.check("main")).toBe("resumed");
        expect(start).toHaveBeenCalledTimes(1);
        const resumed = start.mock.calls[0]![0].prompt;
        expect(resumed.prompt).toContain("sibling");
        if (redelivery) {
          expect(reads).toBe(scenario === "redelivery" ? 1 : 2);
          expect(dispatcher.stashedMessages.get("main")?.map((item) => item.launchPrompt?.prompt)).toEqual(["sibling"]);
          expect(resumed.prompt).not.toContain("held review");
          expect(listRecentSessionEventsByType(SESSION_KEY, "review.start.ended")[0]).toMatchObject({
            status: "obsolete",
            payloadJson: { requestId: binding.requestId },
          });
        } else {
          expect(resumed.prompt).toContain("held review");
          expect(
            getUserMessagesAfterMessageId("main", 0, 10).filter((row) => row.content.includes("sibling")),
          ).toHaveLength(1);
        }
      } finally {
        dispatcher.stopPoolReclaimer();
      }
    });
  }

  // Exercise the same two inputs as the launcher: a main prompt and the actual
  // queue drained by the generator. No adapter is started.
  async function deliveredText({ sessionName, prompt, stashedMessages }: launcher.StartRuntimeSessionOptions) {
    const session: RuntimeHostStreamingSession = {
      sessionKey: SESSION_KEY,
      agentId: "main",
      queryHandle: { provider: "codex", events: (async function* () {})(), interrupt: async () => {} },
      starting: false,
      abortController: new AbortController(),
      pushMessage: null,
      pendingWake: false,
      pendingMessages: prompt._resumeStashedMessages ? [] : [createQueuedRuntimeUserMessage(prompt)],
      currentModel: "fixture",
      toolRunning: false,
      lastActivity: Date.now(),
      done: false,
      interrupted: false,
      turnActive: false,
      compacting: false,
      onTurnComplete: null,
      currentToolSafety: null,
      pendingAbort: false,
    };
    let left = session.pendingMessages.length + (stashedMessages.get(sessionName)?.length ?? 0);
    const generator = createRuntimeMessageGenerator({ sessionName, session, stashedMessages });
    const turns: string[] = [];
    try {
      while (left > 0) {
        const result = await generator.next();
        if (result.done || !session.currentTurnPendingIds?.length) throw new Error("Missing delivery");
        turns.push(result.value.message.content);
        left -= session.currentTurnPendingIds.length;
        session.onTurnComplete?.();
      }
      return turns.join("\n");
    } finally {
      session.done = true;
      await generator.return(undefined);
    }
  }

  async function heldReviewCase() {
    const id = exhaustedClaudeCredential();
    const sha = "e".repeat(40);
    const binding = {
      requestId: reviewThreadKey({ repo: "o/r", pr: 1487, sha }),
      parentSessionKey: "parent",
      childSessionKey: SESSION_KEY,
      eventType: "thread.created",
    };
    const review = { prompt: "fixture-review", source: SOURCE, _slackThreadLifecycle: binding };
    const state = { now: Date.now(), head: sha, onRead: async () => {} };
    const readPull = mock(async () => {
      await state.onRead();
      return { state: "open" as const, headSha: state.head };
    });
    const dispatcher = reviewDispatcher(
      {
        readThread: () => ({
          ...binding,
          status: "open",
          createdAt: 1,
          initialPrompt: `Revisão independente: o/r #1487 @ eeeeeee\n- SHA a revisar: ${sha}`,
        }),
        requestIdForKey: (_, key) => key,
        followedRepositories: () => new Set(["o/r"]),
        readPull,
      },
      () => state.now,
    );
    await dispatcher.handlePromptImmediate("main", review);
    const first = dispatcher.stashedMessages.get("main")![0]!;
    const deadline = first.queuedAt! + RETAINED_REQUEST_TTL_MS;
    const start = spyOn(launcher, "startRuntimeSession").mockResolvedValue();
    resetRuntimeCredentialHealth(id);
    const check = () => dispatcher.credentialWaiter.check("main");
    const send = (prompt = review) => dispatcher.handlePromptImmediate("main", prompt);
    const ended = () => listRecentSessionEventsByType(SESSION_KEY, "review.start.ended");
    const delivered = async () => {
      expect(start).toHaveBeenCalledTimes(1);
      return deliveredText(start.mock.calls[0]![0]);
    };
    return { dispatcher, review, state, readPull, deadline, first, start, check, send, ended, delivered };
  }

  for (const entry of ["timer", "fresh prompt"]) {
    for (const offset of [0, 1]) {
      it(`B1 checks the original deadline after the PR read via ${entry} at deadline + ${offset}ms`, async () => {
        const f = await heldReviewCase();
        try {
          f.state.now = f.deadline - 1;
          f.state.onRead = async () => {
            f.state.now = f.deadline + offset;
          };
          const sibling = { prompt: "fixture-sibling", source: SOURCE };
          if (entry === "timer") {
            f.dispatcher.stashedMessages
              .get("main")!
              .push({ ...createQueuedRuntimeUserMessage(sibling), queuedAt: f.deadline - 10 });
            await f.check();
          } else {
            await f.dispatcher.handlePromptImmediate("main", sibling);
          }
          expect(f.readPull).toHaveBeenCalledTimes(1);
          expect(f.ended()).toMatchObject([
            { status: "expired", payloadJson: { requestId: f.review._slackThreadLifecycle.requestId } },
          ]);
          const text = await f.delivered();
          expect(text.match(/fixture-sibling/g)).toHaveLength(1);
          expect(text).not.toContain("fixture-review");
        } finally {
          f.dispatcher.stopPoolReclaimer();
        }
      });
    }
  }

  for (const expire of [false, true]) {
    it(`B2 groups queued redeliveries by first deadline with expired=${expire}`, async () => {
      const f = await heldReviewCase();
      try {
        const stash = f.dispatcher.stashedMessages.get("main")!;
        // A replay can precede the older copy after restoring a queue.
        stash.unshift({ ...createQueuedRuntimeUserMessage(f.review), queuedAt: f.deadline - 30 });
        stash.push({ ...createQueuedRuntimeUserMessage({ prompt: "fixture-sibling" }), queuedAt: f.deadline - 10 });
        f.state.now = f.deadline - (expire ? 0 : 1);
        await f.check();
        expect(f.readPull).toHaveBeenCalledTimes(expire ? 0 : 1);
        const text = await f.delivered();
        expect(text.match(/fixture-sibling/g)).toHaveLength(1);
        expect(text.match(/fixture-review/g) ?? []).toHaveLength(expire ? 0 : 1);
        if (expire) {
          expect(f.ended()).toMatchObject([{ status: "expired" }]);
          await f.send();
          expect(f.start).toHaveBeenCalledTimes(1);
        } else expect(f.ended()).toHaveLength(0);
      } finally {
        f.dispatcher.stopPoolReclaimer();
      }
    });
  }

  it("B2 retains the first deadline for a normal redelivery during an open PR read", async () => {
    const f = await heldReviewCase();
    try {
      f.state.now = f.deadline - 1;
      f.state.onRead = async () => {
        await f.send();
        await f.dispatcher.handlePromptImmediate("main", { prompt: "fixture-sibling", source: SOURCE });
        for (const item of f.dispatcher.stashedMessages.get("main")!) if (item !== f.first) item.queuedAt = f.state.now;
      };
      expect(await f.check()).toBe("waiting");
      expect(f.start).not.toHaveBeenCalled();
      f.state.now = f.deadline;
      await f.check();
      expect(f.readPull).toHaveBeenCalledTimes(1);
      expect(f.ended()).toMatchObject([{ status: "expired" }]);
      const text = await f.delivered();
      expect(text).toContain("fixture-sibling");
      expect(text).not.toContain("fixture-review");
    } finally {
      f.dispatcher.stopPoolReclaimer();
    }
  });

  for (const scenario of ["moved", "moved with sibling", "current", "expired", "unread"]) {
    it(`B3 includes the main redelivery in the same admission for ${scenario}`, async () => {
      const f = await heldReviewCase();
      try {
        if (scenario.startsWith("moved")) f.state.head = "f".repeat(40);
        if (scenario === "moved with sibling")
          f.dispatcher.stashedMessages.get("main")!.push(createQueuedRuntimeUserMessage({ prompt: "fixture-sibling" }));
        if (scenario === "expired") f.state.now = f.deadline;
        if (scenario === "unread")
          f.state.onRead = async () => {
            throw new Error("read failed");
          };
        await f.send();
        const deferred = listRecentSessionEventsByType(SESSION_KEY, "review.start.deferred");
        expect(deferred.map((event) => event.status)).toEqual(scenario === "unread" ? ["verification_pending"] : []);
        if (scenario === "unread") {
          expect(f.start).not.toHaveBeenCalled();
          expect(f.dispatcher.stashedMessages.get("main")).toEqual([f.first]);
          expect(f.ended()).toHaveLength(0);
          return;
        }
        if (scenario === "current") {
          const text = await f.delivered();
          expect(text.match(/fixture-review/g)).toHaveLength(1);
          expect(f.ended()).toHaveLength(0);
          return;
        }
        expect(f.ended()).toMatchObject([{ status: scenario === "expired" ? "expired" : "obsolete" }]);
        if (scenario === "moved with sibling") {
          const text = await f.delivered();
          expect(text.match(/fixture-sibling/g)).toHaveLength(1);
          expect(text).not.toContain("fixture-review");
        } else {
          expect(f.dispatcher.stashedMessages.has("main")).toBe(false);
          expect(f.start).not.toHaveBeenCalled();
          await f.send();
          expect(f.start).not.toHaveBeenCalled();
        }
      } finally {
        f.dispatcher.stopPoolReclaimer();
      }
    });
  }

  for (const status of ["closed", "open"]) {
    it(`checks a ${status} review already held before credentials return`, async () => {
      const id = exhaustedClaudeCredential();
      const sha = "d".repeat(40);
      const binding = {
        requestId: reviewThreadKey({ repo: "o/r", pr: 1484, sha }),
        parentSessionKey: "parent",
        childSessionKey: SESSION_KEY,
        eventType: "thread.created",
      };
      const readPull = mock(async () => ({ state: "open" as const, headSha: sha }));
      let threadStatus = "open";
      const dispatcher = reviewDispatcher({
        readThread: () => ({
          ...binding,
          status: threadStatus,
          createdAt: 1,
          initialPrompt: `Revisão independente: o/r #1484 @ ddddddd\n- SHA a revisar: ${sha}`,
        }),
        requestIdForKey: (_, key) => key,
        followedRepositories: () => new Set(["o/r"]),
        readPull,
      });
      try {
        await dispatcher.handlePromptImmediate("main", {
          prompt: "review",
          source: SOURCE,
          _slackThreadLifecycle: binding,
        });
        expect(dispatcher.stashedMessages.get("main")).toHaveLength(1);
        threadStatus = status;
        const start = spyOn(launcher, "startRuntimeSession").mockResolvedValue();
        expect(await dispatcher.credentialWaiter.check("main")).toBe(status === "closed" ? "released" : "waiting");
        expect(readPull).not.toHaveBeenCalled();
        resetRuntimeCredentialHealth(id);
        expect(await dispatcher.credentialWaiter.check("main")).toBe(status === "closed" ? "released" : "resumed");
        expect(start).toHaveBeenCalledTimes(status === "closed" ? 0 : 1);
        expect(readPull).toHaveBeenCalledTimes(status === "closed" ? 0 : 1);
        if (status === "closed") expect(dispatcher.stashedMessages.has("main")).toBe(false);
      } finally {
        dispatcher.stopPoolReclaimer();
      }
    });
  }

  const liveRoot: RuntimeLaunchPrompt = {
    prompt: "original",
    _turnOrigin: buildChannelTurnOrigin("session.bootstrap", { type: "agent", id: "main" }, "root-context"),
  };

  it.each(["cancelled", "retired"] as const)(
    "rejects %s after asynchronous preparation before reserving a slot",
    async (state) => {
      let closed = false;
      const dispatcher = heldDispatcher(() => (closed ? state : "active"));
      spyOn(hooks, "appPromptHooksOn").mockReturnValue(true);
      spyOn(hooks, "withAppPromptHooks").mockImplementation(async (prompt) => {
        await Promise.resolve();
        closed = true;
        return prompt;
      });
      const start = spyOn(dispatcher, "startStreamingSession").mockResolvedValue();
      dispatcher.heldSkipTurnMessages.set("main", ["independent"]);
      try {
        await expect(dispatcher.handlePrompt("main", liveRoot)).rejects.toThrow("Session bootstrap was cancelled");
        expect(start).not.toHaveBeenCalled();
        expect(dispatcher.heldSkipTurnMessages.get("main")).toEqual(["independent"]);
      } finally {
        dispatcher.stopPoolReclaimer();
      }
    },
  );

  it.each([false, true])("rechecks a live credential hold without a receipt, cancelled=%s", async (cancel) => {
    const credential = exhaustedClaudeCredential();
    let closed = false;
    const dispatcher = heldDispatcher(() => (closed ? "cancelled" : "active"));
    try {
      await dispatcher.handlePrompt("main", liveRoot);
      expect(dispatcher.credentialWaiter.has("main")).toBe(true);
      dispatcher.stashedMessages.get("main")!.push(createQueuedRuntimeUserMessage({ prompt: "unrelated" }));
      closed = cancel;
      resetRuntimeCredentialHealth(credential);
      const start = spyOn(dispatcher, "startStreamingSession").mockResolvedValue();
      expect(await dispatcher.credentialWaiter.check("main")).toBe("resumed");
      expect(start).toHaveBeenCalledTimes(1);
      expect(start.mock.calls[0]![1].prompt).toContain("unrelated");
      expect(start.mock.calls[0]![1].prompt.includes("original")).toBe(!cancel);
    } finally {
      dispatcher.stopPoolReclaimer();
    }
  });

  it.each(["live", "retained", "cancel live", "cancel retained", "cancel relay", "cancel during prepare"])(
    "rechecks a copied input on a live queue, %s",
    async (mode) => {
      let cancelled = false;
      const bootstrapState = () => (cancelled ? ("cancelled" as const) : ("active" as const));
      const dispatcher = heldDispatcher(bootstrapState);
      const session = {
        sessionKey: SESSION_KEY,
        agentId: "main",
        traceRunId: "live",
        currentModel: "sonnet",
        queryHandle: { provider: "claude" },
        pendingMessages: [],
        starting: false,
        done: false,
        turnActive: false,
        abortController: new AbortController(),
        lastActivity: Date.now(),
      } as unknown as RuntimeHostStreamingSession;
      dispatcher.streamingSessions.set("main", session);
      const root = { ...liveRoot, deliveryBarrier: "after_response" as const };
      const relay = {
        prompt: "old relay",
        deliveryBarrier: "after_response" as const,
        _turnOrigin: buildSessionRelayTurnOrigin("execute", { agentId: "helper" }),
      };
      const subscription = new RuntimePromptSubscription({
        isRunning: () => true,
        canAcceptPrompt: () => true,
        getStreamingSessionCount: () => 1,
        markConsumerReady: () => {},
        bootstrapState,
        bootstrapRunId: () => session.traceRunId,
        handlePrompt: (name, prompt, _receipt, dependency) => dispatcher.handlePrompt(name, prompt, dependency),
      });
      const retained = !mode.includes("live");
      const prepared: string[] = [];
      const aborted: string[] = [];
      const generator = createRuntimeMessageGenerator({
        sessionName: "main",
        session,
        stashedMessages: dispatcher.stashedMessages,
        beforeTurnStart: ({ deliverableMessages }) => {
          prepared.push(deliverableMessages[0]!.message.content);
        },
        traceTurnStart: async () => {
          if (mode === "cancel during prepare" && !cancelled) {
            cancelled = true;
            session.pendingMessages.push(
              createQueuedRuntimeUserMessage({
                prompt: "fresh",
                deliveryBarrier: "after_response",
                source: { ...SOURCE, actorType: "contact" },
              }),
            );
          }
          return {
            turnId: "fixture",
            startedAt: Date.now(),
            crashRecoveryAttemptId: "attempt",
            userPromptSha256: "user",
            systemPromptSha256: "system",
            requestBlobSha256: "blob",
          };
        },
        onBootstrapCancelled: (id) => {
          aborted.push(id);
        },
      });
      try {
        if (retained) {
          const saved = preserveRejectedRuntimeStart({ key: "root", sessionName: "main", prompt: root }).item;
          preserveRejectedRuntimeStart({
            key: "relay",
            sessionName: "main",
            prompt: relay,
            waitingForBootstrap: saved.id,
          });
          await subscription.resumeRetainedStarts();
        } else await dispatcher.handlePrompt("main", root);
        expect(session.pendingMessages).toHaveLength(1);
        expect(session.pendingMessages[0]?.launchPrompt?.[bootstrapBinding]?.original).toEqual(root);
        if (mode === "cancel relay") {
          expect((await generator.next()).value?.message.content).toContain(root.prompt);
          expect(retainedBootstrap(SESSION_KEY)?.admitted).toBe(true);
          await subscription.resumeRetainedStarts();
          expect(session.pendingMessages.at(-1)?.retainedSupplement).toBe(true);
          session.turnActive = false;
          session.onTurnComplete?.();
        }
        const queuedId = session.pendingMessages.at(-1)?.pendingId;
        const cancel = mode.startsWith("cancel");
        cancelled = cancel && mode !== "cancel during prepare";
        if (cancelled)
          await dispatcher.handlePrompt("main", {
            prompt: "fresh",
            deliveryBarrier: "after_response",
            source: { ...SOURCE, actorType: "contact" },
          });
        const input = await generator.next();
        expect(input.value?.message.content).toContain(cancel ? "fresh" : root.prompt);
        expect(prepared.some((text) => text.includes("old relay"))).toBe(false);
        const dropped = listSessionEventsForTest(SESSION_KEY).filter(
          (event) => event.eventType === "dispatch.bound_input_dropped",
        );
        expect(dropped).toHaveLength(cancel && mode !== "cancel during prepare" ? 1 : 0);
        if (dropped.length)
          expect(dropped[0]?.payloadJson).toMatchObject({
            pendingId: queuedId,
            reason: "bootstrap_cancelled_before_yield",
          });
        const history = getRecentHistory("main");
        expect(history.some((row) => row.content.includes("old relay"))).toBe(false);
        expect(history.some((row) => row.content.includes("original"))).toBe(!cancel || mode === "cancel relay");
        expect(aborted).toEqual(mode === "cancel during prepare" ? ["attempt"] : []);
        if (retained) expect(retainedBootstrap(SESSION_KEY)?.admitted).toBe(!cancel || mode === "cancel relay");
        expect(session.pendingMessages).toHaveLength(1);
      } finally {
        session.done = true;
        session.turnActive = false;
        session.onTurnComplete?.();
        await generator.return(undefined);
        dispatcher.stopPoolReclaimer();
      }
    },
  );

  it("starts a fresh session before any inbox operation when restoring held notes", async () => {
    const dispatcher = heldDispatcher(() => "active");
    const start = spyOn(dispatcher, "startStreamingSession").mockResolvedValue();
    try {
      await dispatcher.handlePromptImmediate("main", { prompt: "first ordinary turn" });
      expect(start).toHaveBeenCalledTimes(1);
      expect(start.mock.calls[0]![1].prompt).toBe("first ordinary turn");
      expect(dispatcher.heldSkipTurnMessages.has("main")).toBe(false);
      expect(retainedBootstrap(SESSION_KEY)).toBeNull();
    } finally {
      dispatcher.stopPoolReclaimer();
    }
  });

  function admittedRoot() {
    const saved = preserveRejectedRuntimeStart({ key: "root", sessionName: "main", prompt: liveRoot }).item;
    markLocalInboxItem(saved.id, "done", { eventType: "resume_resumed", payload: { bootstrapPendingId: saved.id } });
    recordLocalInboxSystemEvent(saved.id, "bootstrap_yielded", {
      sessionKey: SESSION_KEY,
      runId: "first",
      pendingId: saved.id,
    });
    expect(retainedBootstrap(SESSION_KEY)?.admitted).toBe(true);
    return saved.id;
  }

  function retainedSubscription(
    dispatcher: RuntimeSessionDispatcher,
    bootstrapState: () => "active" | "cancelled" | "retired",
    startCapacityRetryDelaysMs?: number[],
  ) {
    return new RuntimePromptSubscription({
      startCapacityRetryDelaysMs,
      isRunning: () => true,
      canAcceptPrompt: () => true,
      getStreamingSessionCount: () => 0,
      markConsumerReady: () => {},
      bootstrapState,
      handlePrompt: (name, prompt, _receipt, dependency) => dispatcher.handlePrompt(name, prompt, dependency),
    });
  }

  it.each(["slot returns", "exhausted", "broker unavailable", "live planner failure"])(
    "retries a refused cold restart before ACK, %s",
    async (mode) => {
      const exhausted = mode === "exhausted";
      const receipt = admittedRoot();
      const state = () => "active" as const;
      const dispatcher = heldDispatcher(state);
      const subscription = retainedSubscription(dispatcher, state, [1, 1]);
      const restartEpoch = "pool-race";
      const now = Date.now();
      dbUpsertDaemonRestartEpoch({ restartEpoch, reason: "test", createdAt: now });
      dbRecordDaemonRestartSessionSnapshot({
        restartEpoch,
        sessionName: "main",
        sessionKey: SESSION_KEY,
        activity: "running",
        nonIdle: true,
        stoppedAt: now,
        lastActivityAt: now,
        metadata: { currentTurnPendingIds: [receipt] },
        pendingMessages: [],
      });
      const wake = {
        ...restartWake({
          restartEpoch,
          sessionKey: SESSION_KEY,
          reason: "test",
          mode: "verify_continue",
        }),
        _turnOrigin: liveRoot._turnOrigin,
      };
      const ack = mock(() => {});
      const nak = mock(() => {});
      const delivery = () =>
        (subscription as any).dispatchPrompt("main", wake, { ack, nak, info: { streamSequence: 52 } });
      if (mode === "live planner failure") {
        const pushMessage = mock(() => {});
        const live = {
          sessionKey: SESSION_KEY,
          agentId: "main",
          currentModel: "sonnet",
          queryHandle: { provider: "claude" },
          pendingMessages: [],
          pushMessage,
          starting: false,
          turnActive: false,
          done: false,
          abortController: new AbortController(),
          lastActivity: Date.now(),
        } as unknown as RuntimeHostStreamingSession;
        dispatcher.streamingSessions.set("main", live);
        const plan = spyOn(modelBrokerPlanning, "planRuntimeModelBrokerRoute").mockResolvedValue(undefined);
        plan.mockRejectedValueOnce(new Error("temporary live route failure"));
        const launch = spyOn(dispatcher, "startStreamingSession").mockResolvedValue();
        try {
          await delivery();
          expect(nak).toHaveBeenCalledTimes(1);
          expect(ack).not.toHaveBeenCalled();
          expect(live.pendingMessages).toHaveLength(0);
          expect(pushMessage).not.toHaveBeenCalled();
          await delivery();
          await delivery();
          expect(ack).toHaveBeenCalledTimes(2);
          expect(plan).toHaveBeenCalledTimes(2);
          expect(launch).not.toHaveBeenCalled();
          expect(pushMessage).toHaveBeenCalledTimes(1);
          expect(live.pendingMessages.map((m) => m.message.content)).toEqual([wake.prompt]);
        } finally {
          dispatcher.stopPoolReclaimer();
        }
        return;
      }
      if (mode === "broker unavailable") {
        const prior = createQueuedRuntimeUserMessage({ prompt: "earlier work" });
        dispatcher.stashedMessages.set("main", [prior]);
        const plan = spyOn(modelBrokerPlanning, "planRuntimeModelBrokerRoute").mockResolvedValue(undefined);
        plan.mockRejectedValueOnce(new Error("temporary planning failure"));
        const launch = spyOn(dispatcher, "startStreamingSession").mockResolvedValue();
        try {
          await delivery();
          expect(nak).toHaveBeenCalledTimes(1);
          expect(ack).not.toHaveBeenCalled();
          expect(launch).not.toHaveBeenCalled();
          expect(dispatcher.stashedMessages.get("main")).toEqual([prior]);
          await delivery();
          await delivery();
          expect(ack).toHaveBeenCalledTimes(2);
          expect(nak).toHaveBeenCalledTimes(1);
          expect(plan).toHaveBeenCalledTimes(2);
          expect(launch).toHaveBeenCalledTimes(1);
          const queued = dispatcher.stashedMessages.get("main")!;
          expect(queued[0]).toBe(prior);
          expect(queued.map((m) => m.message.content)).toEqual(["earlier work", wake.prompt]);
          expect(queued[1]?.launchPrompt?.[bootstrapBinding]?.dependency).toBe(receipt);
        } finally {
          dispatcher.stopPoolReclaimer();
        }
        return;
      }
      const start = dispatcher.startStreamingSession.bind(dispatcher);
      const ids: string[] = [];
      const launch = spyOn(sessionLauncher, "startRuntimeSession").mockResolvedValue();
      // The subscription saw a free slot. Refuse the actual reservation until the final attempt.
      spyOn(dispatcher as any, "hasRuntimeSessionPoolSlotForStart").mockImplementation(
        () => !exhausted && ids.length === 3,
      );
      spyOn(dispatcher, "startStreamingSession").mockImplementation(async (name, prompt, options) => {
        const messages = dispatcher.stashedMessages.get(name)!;
        expect(messages.map((m) => m.message.content)).toEqual([wake.prompt]);
        ids.push(messages[0]!.pendingId!);
        return start(name, prompt, options);
      });
      try {
        await delivery();
        expect(ids).toHaveLength(3);
        expect(new Set(ids).size).toBe(1);
        expect(ack).toHaveBeenCalledTimes(1);
        await delivery();
        expect(ack).toHaveBeenCalledTimes(2);
        expect(ids).toHaveLength(3);
        expect(launch).toHaveBeenCalledTimes(exhausted ? 0 : 1);
        expect(dispatcher.stashedMessages.has("main")).toBe(!exhausted);
        const saved = listLocalInboxItems().filter(
          (item) => item.sourceType === "runtime_start_rejected" && item.status === "open",
        );
        expect(saved).toHaveLength(exhausted ? 1 : 0);
        if (exhausted) expect(saved[0]?.metadata).toMatchObject({ prompt: wake, providerHandoff: false });
      } finally {
        dispatcher.stopPoolReclaimer();
      }
    },
  );

  it.each([
    "claimed",
    "applied",
    "uncertain",
    "connect",
    "infrastructure",
    "budget",
    "failed",
    "closed",
    "close before yield",
    "other id",
    "other epoch",
  ] as const)("verifies an orphaned first turn without a shutdown snapshot, %s", async (mode) => {
    const noSend = mode === "failed" || mode === "connect" || mode === "budget" || mode === "infrastructure";
    const receipt = admittedRoot();
    const now = Date.now();
    const startedAt = now - 135_000;
    for (const [bootEpoch, lastHeartbeatAt] of [
      ["dead", now - 130_000],
      ["live", now],
    ] as const) {
      createRuntimeBootEpoch({
        bootEpoch,
        instanceId: bootEpoch,
        pid: 4242,
        startedAt: lastHeartbeatAt - 600_000,
        lastHeartbeatAt,
        leaseExpiresAt: lastHeartbeatAt + 120_000,
      });
    }
    createRuntimeTurnAttempt({
      attemptId: "root-attempt",
      turnId: "first-turn",
      runId: "first",
      sessionKey: SESSION_KEY,
      sessionName: "main",
      agentId: "main",
      provider: "codex",
      model: "test",
      bootEpoch: "dead",
      startedAt,
      lastHeartbeatAt: startedAt,
      leaseExpiresAt: startedAt + 120_000,
      requestBlobSha256: "root-request",
      originKind: "agent",
      deliveryBarrier: "after_response",
      source: SOURCE,
      pendingIds: [mode === "other id" ? "different" : receipt],
      metadata: { [RESTART_TURN_AUTHORITY_METADATA_KEY]: { v: 1, _turnOrigin: liveRoot._turnOrigin } },
    });
    let closed = mode === "closed";
    const state = () => (closed ? ("cancelled" as const) : ("active" as const));
    const dispatcher = heldDispatcher(state);
    const start = spyOn(dispatcher, "startStreamingSession").mockResolvedValue();
    const subscription = retainedSubscription(dispatcher, state);
    const ack = mock(() => {});
    const restartEpoch = "orphan";
    let wake: RuntimeLaunchPrompt | undefined;
    const send = async () => (subscription as any).dispatchPrompt("main", wake, { ack, info: { streamSequence: 101 } });
    try {
      const outcome = await recoverOrphanedRestartTurns(
        { restartEpoch, currentBootEpoch: "live", windowMs: 3600000 },
        {
          ...createLedgerOrphanedRestartTurnDeps("live", { now: () => now, runMetadata: { restartEpoch } }),
          hasDelivery: () => false,
          resolveSessionName: () => "main",
          isTerminalTaskSession: () => false,
          deliver: async ({ verdict }) => {
            wake = buildOrphanedRestartTurnInput({
              restartEpoch: mode === "other epoch" ? "unclaimed" : restartEpoch,
              reason: "test",
              verdict,
            });
            // The boot publisher names the destination agent (restart-boot).
            if (wake?._daemonRestartResume) wake._daemonRestartResume.destinationAgentId = "main";
            if (mode === "claimed") await send();
            if (mode === "failed") return classifyOrphanedRestartPublishFailure(new Error("refused"));
            if (mode === "uncertain" || mode === "connect" || mode === "budget" || mode === "infrastructure") {
              return classifyOrphanedRestartPublishFailure(
                new SessionPromptPublishTimeoutError({
                  phase: mode === "uncertain" ? "publish" : mode,
                  attempts: mode === "uncertain" ? 1 : 0,
                  messageId: undefined,
                  waitedMs: 1000,
                  cause: new Error("timeout"),
                }),
              );
            }
            return true;
          },
        },
      );
      if (mode === "uncertain" || noSend) {
        expect(outcome.resumed).toEqual([]);
        expect(outcome.skipped).toMatchObject([
          { reason: mode === "uncertain" ? "publish_uncertain" : "publish_failed" },
        ]);
      } else expect(outcome.resumed).toEqual(["main"]);
      if (mode !== "claimed") await send();
      expect(ack).toHaveBeenCalledTimes(1);
      if (closed || noSend || mode === "other id" || mode === "other epoch") {
        expect(start).not.toHaveBeenCalled();
        expect(dispatcher.stashedMessages.has("main")).toBe(false);
        return;
      }
      expect(start).toHaveBeenCalledTimes(1);
      const [only] = dispatcher.stashedMessages.get("main")!;
      expect(only?.launchPrompt?.[bootstrapBinding]?.dependency).toBe(receipt);
      expect(only?.launchPrompt?._turnOrigin).toEqual(liveRoot._turnOrigin);
      expect(only?.pendingId).not.toBe(receipt);
      const session = {
        sessionKey: SESSION_KEY,
        agentId: "main",
        queryHandle: { provider: "codex" },
        pendingMessages: [],
        starting: false,
        turnActive: false,
        done: false,
        abortController: new AbortController(),
      } as unknown as RuntimeHostStreamingSession;
      const generator = createRuntimeMessageGenerator({
        sessionName: "main",
        session,
        stashedMessages: dispatcher.stashedMessages,
      });
      closed = mode === "close before yield";
      if (closed)
        dispatcher.stashedMessages.get("main")!.push(createQueuedRuntimeUserMessage({ prompt: "separate input" }));
      const output = (await generator.next()).value!.message.content;
      expect(output).toBe(closed ? "separate input" : wake!.prompt);
      if (!closed) expect(output).toContain("confira o estado real");
      session.turnActive = false;
      session.onTurnComplete?.();
      session.done = true;
      expect((await generator.next()).done).toBe(true);
      expect(session.pendingMessages).toEqual([]);
    } finally {
      dispatcher.stopPoolReclaimer();
    }
  });

  it.each([
    "continue",
    "verify_continue",
    "pending_only",
    "closed",
    "alone",
    "alone duplicate queued",
    "alone duplicate drained",
    "successor duplicate queued",
    "successor duplicate drained",
    "launcher failure duplicate drained",
    "accepted then error duplicate drained",
    "replacement duplicate drained",
    "alone closed",
    "alone archived",
    "alone previously held",
    "mismatch",
    "alone pending",
    "empty",
    "empty closed",
    "empty mismatched",
    "independent",
    "independent duplicate drained",
    "independent twins duplicate drained",
  ] as const)("continues an admitted root exactly once without replaying it, %s", async (mode) => {
    const receipt = admittedRoot();
    const closed = mode === "closed" || mode === "alone closed" || mode === "empty closed";
    const bootstrapState = () => (closed ? ("cancelled" as const) : ("active" as const));
    const dispatcher = heldDispatcher(bootstrapState);
    const subscription = retainedSubscription(dispatcher, bootstrapState);
    const realStart = dispatcher.startStreamingSession.bind(dispatcher);
    const start = spyOn(dispatcher, "startStreamingSession").mockResolvedValue();
    const now = Date.now();
    const restartEpoch = "during-root";
    const follow = { prompt: "queued detail", deliveryBarrier: "after_task" as const };
    const successor = {
      ...createQueuedRuntimeUserMessage(follow),
      retainedSupplement: true,
      bootstrapInput: { original: follow, dependency: receipt },
    };
    const root = {
      ...createQueuedRuntimeUserMessage(liveRoot),
      pendingId: mode === "mismatch" ? "unrelated" : receipt,
      bootstrapInput: { original: liveRoot, receipt },
    };
    dbUpsertDaemonRestartEpoch({ restartEpoch, reason: "test", createdAt: now });
    dbRecordDaemonRestartSessionSnapshot({
      restartEpoch,
      sessionName: "main",
      sessionKey: SESSION_KEY,
      activity: "running",
      nonIdle: true,
      stoppedAt: now,
      lastActivityAt: now,
      metadata:
        mode === "alone previously held"
          ? { stashed: true }
          : { currentTurnPendingIds: [mode === "empty mismatched" ? "other" : receipt] },
      pendingMessages: mode.startsWith("empty")
        ? []
        : mode === "continue"
          ? [root, successor]
          : mode.startsWith("independent")
            ? [
                root,
                createQueuedRuntimeUserMessage({ prompt: "independent" }),
                // Another request with the same words owns its own pending ID.
                ...(mode.includes("twins") ? [createQueuedRuntimeUserMessage({ prompt: "independent" })] : []),
              ]
            : mode.startsWith("alone") || mode === "mismatch"
              ? [root]
              : [successor],
    });
    const assignment = { sessionName: "main", agentId: "main", assignedBy: "test" };
    const task =
      mode === "verify_continue" ? dbCreateTask({ title: "Interrupted", instructions: "Finish" }).task : undefined;
    if (task) dbDispatchTask(task.id, assignment);
    const wake = {
      ...restartWake({
        restartEpoch,
        sessionKey: SESSION_KEY,
        reason: "test",
        mode:
          mode === "closed" || mode === "verify_continue" || mode.startsWith("empty")
            ? "verify_continue"
            : mode === "pending_only" || mode === "alone pending"
              ? "pending_only"
              : "continue",
        evidence: ["tool started"],
        taskBarrierTaskId: task?.id,
      }),
      _turnOrigin: liveRoot._turnOrigin,
    };
    try {
      // A refused restart with inherited authority must never shadow the real receipt.
      const refused = preserveRejectedRuntimeStart({ key: "refused-wake", sessionName: "main", prompt: wake }).item;
      markLocalInboxItem(refused.id, "done");
      expect(retainedBootstrap(SESSION_KEY)?.item.id).toBe(receipt);
      if (mode === "alone archived") markLocalInboxItem(receipt, "archived");
      const ack = mock(() => {});
      const session = {
        sessionKey: SESSION_KEY,
        agentId: "main",
        queryHandle: { provider: "codex", interrupt: async () => {} },
        pendingMessages: [],
        starting: false,
        turnActive: false,
        done: false,
        abortController: new AbortController(),
      } as unknown as RuntimeHostStreamingSession;
      if (mode === "accepted then error duplicate drained") {
        const nak = mock(() => {});
        start.mockImplementationOnce(async () => {
          dispatcher.streamingSessions.set("main", session);
          throw new Error("report failed after admission");
        });
        await (subscription as any).dispatchPrompt("main", wake, { ack, nak, info: { streamSequence: 42 } });
        expect(nak).toHaveBeenCalledTimes(1);
        expect(ack).not.toHaveBeenCalled();
        expect(dispatcher.stashedMessages.get("main")).toHaveLength(2);
      }
      if (mode === "launcher failure duplicate drained") {
        // Invalidate the preflight identity after the reservation. The real
        // launcher rejects before installing a consumer or touching a provider.
        const nak = mock(() => {});
        start.mockImplementationOnce((name, prompt, options) =>
          realStart(name, { ...prompt, _modelBrokerTurnId: "invalidated-route" }, options),
        );
        await (subscription as any).dispatchPrompt("main", wake, { ack, nak, info: { streamSequence: 42 } });
        expect(start).toHaveBeenCalledTimes(1);
        expect(nak).toHaveBeenCalledTimes(1);
        expect(ack).not.toHaveBeenCalled();
        expect(dispatcher.streamingSessions.has("main")).toBe(false);
        expect(dispatcher.stashedMessages.has("main")).toBe(false);
        start.mockClear();
      }
      if (mode === "replacement duplicate drained") {
        // Another start installs an idle broker session during cold planning.
        // The selected agent has no broker and must replace that session.
        spyOn(modelBrokerPlanning, "planRuntimeModelBrokerRoute").mockImplementationOnce(async () => {
          await Promise.resolve();
          dispatcher.streamingSessions.set("main", {
            sessionKey: SESSION_KEY,
            agentId: "main",
            currentModel: "sonnet",
            queryHandle: { provider: "claude", interrupt: async () => {} },
            currentRuntimeCredential: { authMethod: "model-broker" },
            pendingMessages: [],
            starting: false,
            turnActive: false,
            done: false,
            abortController: new AbortController(),
            lastActivity: Date.now(),
          } as unknown as RuntimeHostStreamingSession);
          return undefined;
        });
      }
      await (subscription as any).dispatchPrompt("main", wake, { ack, info: { streamSequence: 42 } });
      expect(ack).toHaveBeenCalledTimes(1);
      if (
        closed ||
        mode === "empty mismatched" ||
        mode === "alone archived" ||
        mode === "alone previously held" ||
        mode === "mismatch" ||
        mode === "alone pending"
      ) {
        expect(start).not.toHaveBeenCalled();
        expect(dispatcher.stashedMessages.has("main")).toBe(false);
        const skipped = listSessionEventsForTest(SESSION_KEY).filter((e) => e.eventType === "dispatch.restart_skipped");
        expect(skipped).toHaveLength(1);
        expect(skipped[0]?.payloadJson).toMatchObject({
          restartEpoch,
          skippedReason: mode === "alone pending" ? "no_pending_input" : "bootstrap_not_current",
        });
        return;
      }
      expect(start).toHaveBeenCalledTimes(1);
      if (mode === "replacement duplicate drained") {
        expect(start.mock.calls[0]?.[2]?.retainReleasedSlot).toBe(true);
        expect(dispatcher.streamingSessions.has("main")).toBe(false);
      }
      const messages = dispatcher.stashedMessages.get("main")!;
      const texts = messages.map((m) => m.message.content);
      if (mode.endsWith("duplicate queued")) {
        await (subscription as any).dispatchPrompt("main", wake, { ack, info: { streamSequence: 42 } });
        expect(ack).toHaveBeenCalledTimes(2);
        expect(dispatcher.stashedMessages.get("main")).toBe(messages);
        expect(start).toHaveBeenCalledTimes(1);
      }
      const independent = mode.startsWith("independent");
      const hasSuccessor = !mode.startsWith("alone") && !independent && mode !== "empty";
      const twins = mode.includes("twins");
      const preceding = hasSuccessor
        ? [follow.prompt]
        : independent
          ? twins
            ? ["independent", "independent"]
            : ["independent"]
          : [];
      expect(texts).toEqual(mode === "pending_only" ? preceding : [...preceding, wake.prompt]);
      if (hasSuccessor) expect(messages[0]?.pendingId).toBe(successor.pendingId);
      if (mode !== "pending_only") {
        const continuation = messages.at(-1)!;
        expect(continuation.launchPrompt?._turnOrigin).toEqual(liveRoot._turnOrigin);
        expect(continuation.launchPrompt?.[bootstrapBinding]?.dependency).toBe(receipt);
        expect(continuation.pendingId).not.toBe(receipt);
      }
      const generator = createRuntimeMessageGenerator({
        sessionName: "main",
        session,
        stashedMessages: dispatcher.stashedMessages,
      });
      let winnerPull: ReturnType<typeof generator.next> | undefined;
      // Race a separate consumer's first pull against a prepared attempt.
      // The duplicate must be sealed before its adapter can see any text.
      if (mode === "alone duplicate drained") {
        const contender = heldDispatcher(bootstrapState);
        const launch = spyOn(contender, "startStreamingSession").mockResolvedValue();
        const losing = { ...session, pendingMessages: [] as RuntimeUserMessage[] };
        const reasons: string[] = [];
        const next = createQueuedRuntimeUserMessage({ prompt: "independent after duplicate" });
        const competing = createRuntimeMessageGenerator({
          sessionName: "main",
          session: losing,
          stashedMessages: contender.stashedMessages,
          traceTurnStart: async ({ deliverableMessages }) => {
            if (deliverableMessages[0]?.pendingId !== next.pendingId) {
              losing.currentCrashRecoveryAttemptId = "duplicate-attempt";
              winnerPull = generator.next();
              await winnerPull;
            }
            return undefined;
          },
          onBootstrapCancelled: (attemptId, reason) => {
            expect(attemptId).toBe("duplicate-attempt");
            reasons.push(reason);
          },
        });
        try {
          await contender.handlePrompt("main", wake);
          expect(launch).toHaveBeenCalledTimes(1);
          losing.pendingMessages.push(next);
          expect((await competing.next()).value?.message.content).toBe(next.message.content);
          expect(reasons).toEqual(["restart_input_already_delivered"]);
        } finally {
          losing.done = true;
          losing.onTurnComplete?.();
          await competing.return(undefined);
          contender.stopPoolReclaimer();
        }
      }
      // Two ordinary inputs are one provider turn, each still its own atom.
      const expected = task
        ? [wake.prompt, follow.prompt]
        : twins
          ? [texts.slice(0, 2).join("\n\n"), texts[2]!]
          : texts;
      for (const [index, content] of expected.entries()) {
        expect((await (index === 0 && winnerPull ? winnerPull : generator.next())).value?.message.content).toBe(
          content,
        );
        if (task && index === 0) {
          expect(messages[1]?.taskBarrierTaskId).toBe(task.id);
          expect(content).toContain("tool started");
          expect(content).toContain("confira o estado real");
          dbCompleteTask(task.id, { ...assignment, message: "done" });
        }
        // The provider took the turn: only now a redelivered wake must not restore its inputs again.
        acknowledgeRestartHandoffs(session);
        session.turnActive = false;
        session.onTurnComplete?.();
      }
      session.done = true;
      expect((await generator.next()).done).toBe(true);
      expect(session.pendingMessages).toHaveLength(0);
      if (
        mode === "launcher failure duplicate drained" ||
        mode === "accepted then error duplicate drained" ||
        mode === "replacement duplicate drained"
      ) {
        const delivered = getDb()
          .prepare(`
          SELECT json_extract(payload_json, '$.pendingId') AS id, COUNT(*) AS n FROM inbox_item_events
          WHERE item_id = ? AND event_type = 'bootstrap_restart_yielded' GROUP BY 1
        `)
          .all(receipt);
        expect(delivered).toHaveLength(2);
        expect(delivered).toEqual(expect.arrayContaining(messages.map((message) => ({ id: message.pendingId, n: 1 }))));
      }
      if (independent) {
        // The ledger holds exactly the restored ordinary inputs: not the wake, not the root.
        const ledger = findLocalInboxItemByDedupeKey(
          `restart-input-ledger:${JSON.stringify([SESSION_KEY, restartEpoch])}`,
        );
        const recorded = getDb()
          .prepare(
            "SELECT json_extract(payload_json, '$.pendingId') AS id FROM inbox_item_events WHERE item_id = ? AND event_type = 'bootstrap_restart_yielded'",
          )
          .all(ledger!.id)
          .map((row) => (row as { id: string }).id)
          .sort();
        expect(recorded).toEqual(
          messages
            .slice(0, twins ? 2 : 1)
            .map((message) => message.pendingId!)
            .sort(),
        );
      }
      if (mode.endsWith("duplicate drained")) {
        // A fresh consumer has no in-memory record of the previous handoff.
        const next = heldDispatcher(bootstrapState);
        const again = spyOn(next, "startStreamingSession").mockResolvedValue();
        try {
          await (retainedSubscription(next, bootstrapState) as any).dispatchPrompt("main", wake, {
            ack,
            info: { streamSequence: 42 },
          });
          expect(ack).toHaveBeenCalledTimes(2);
          expect(again).not.toHaveBeenCalled();
          expect(next.stashedMessages.has("main")).toBe(false);
          const skipped = listSessionEventsForTest(SESSION_KEY).filter(
            (e) => e.eventType === "dispatch.restart_skipped",
          );
          expect(skipped.at(-1)?.payloadJson).toMatchObject({ skippedReason: "restart_input_already_delivered" });
        } finally {
          next.stopPoolReclaimer();
        }
      }
      markLocalInboxItem(receipt, "archived");
      expect(messages.filter(isCurrentBootstrapInput).map((m) => m.message.content)).toEqual(
        independent ? (twins ? ["independent", "independent"] : ["independent"]) : [],
      );
    } finally {
      dispatcher.stopPoolReclaimer();
    }
  });

  it("scopes an ordinary restart handoff to its session, epoch and pending ID", () => {
    const input = (sessionKey: string, restartEpoch: string, pendingId: string) => ({
      sessionKey,
      restartEpoch,
      pendingId,
    });
    expect(restartLedgerDelivered(input(SESSION_KEY, "epoch-1", "pending-a"))).toBe(false);
    commitRestartLedgerReceipts([input(SESSION_KEY, "epoch-1", "pending-a")]);
    expect(restartLedgerDelivered(input(SESSION_KEY, "epoch-1", "pending-a"))).toBe(true);
    // A distinct request, a later restart and another session each start unrecorded.
    expect(restartLedgerDelivered(input(SESSION_KEY, "epoch-1", "pending-b"))).toBe(false);
    expect(restartLedgerDelivered(input(SESSION_KEY, "epoch-2", "pending-a"))).toBe(false);
    expect(restartLedgerDelivered(input("agent:other:main", "epoch-1", "pending-a"))).toBe(false);
    // Reading never creates the ledger.
    expect(restartLedgerDelivered(input(SESSION_KEY, "epoch-3", "pending-a"))).toBe(false);
    expect(
      findLocalInboxItemByDedupeKey(`restart-input-ledger:${JSON.stringify([SESSION_KEY, "epoch-3"])}`),
    ).toBeNull();
  });

  it("settles every input of one turn together, and a failed write marks none and keeps the registrations", () => {
    const epoch = "epoch-settle";
    const ids = ["older", "newest"];
    for (const id of ids) registerRestartHandoff(SESSION_KEY, id, epoch);
    ensureLocalInboxSchema();
    const real = getDb();
    // The second event of the batch cannot be written: the whole turn must roll back.
    real.exec(`CREATE TRIGGER fail_second_receipt BEFORE INSERT ON inbox_item_events
      WHEN NEW.event_type = 'bootstrap_restart_yielded' AND json_extract(NEW.payload_json, '$.pendingId') = 'newest'
      BEGIN SELECT RAISE(ABORT, 'receipt write refused'); END`);
    try {
      expect(() => settleRestartHandoffs(SESSION_KEY, ["older", "newest"])).toThrow();
      for (const id of ids) {
        expect(restartLedgerDelivered({ sessionKey: SESSION_KEY, restartEpoch: epoch, pendingId: id })).toBe(false);
      }
    } finally {
      real.exec("DROP TRIGGER fail_second_receipt");
    }
    // The registrations survived, so the next attempt settles the folded and the newest input alike.
    settleRestartHandoffs(SESSION_KEY, ["older", "newest", undefined]);
    for (const id of ids) {
      expect(restartLedgerDelivered({ sessionKey: SESSION_KEY, restartEpoch: epoch, pendingId: id })).toBe(true);
    }
    // Settled once: nothing is left to write.
    expect(() => settleRestartHandoffs(SESSION_KEY, ids)).not.toThrow();
  });

  it("B2: a retained first instruction that was never admitted keeps its own receipt and never enters the ledger", async () => {
    // The saved root is resumed but the provider has not taken it: no first-yield event.
    const saved = preserveRejectedRuntimeStart({ key: "root-b2", sessionName: "main", prompt: liveRoot }).item;
    markLocalInboxItem(saved.id, "done", { eventType: "resume_resumed", payload: { bootstrapPendingId: saved.id } });
    expect(retainedBootstrap(SESSION_KEY)?.admitted).toBe(false);
    const dispatcher = heldDispatcher(() => "active" as const);
    const now = Date.now();
    const restartEpoch = "during-unadmitted-root";
    const root = {
      ...createQueuedRuntimeUserMessage(liveRoot),
      pendingId: saved.id,
      bootstrapInput: { original: liveRoot, receipt: saved.id },
    };
    dbUpsertDaemonRestartEpoch({ restartEpoch, reason: "test", createdAt: now });
    dbRecordDaemonRestartSessionSnapshot({
      restartEpoch,
      sessionName: "main",
      sessionKey: SESSION_KEY,
      activity: "running",
      nonIdle: true,
      stoppedAt: now,
      lastActivityAt: now,
      metadata: {},
      pendingMessages: [root, createQueuedRuntimeUserMessage({ prompt: "independent" })],
    });
    try {
      const wake = {
        ...buildDaemonRestartResumePrompt({
          restartEpoch,
          sessionKey: SESSION_KEY,
          reason: "test",
          mode: "pending_only",
          evidence: [],
        }),
        _turnOrigin: liveRoot._turnOrigin,
      };
      const prepared = (dispatcher as any).prepareDaemonRestartResumePrompt("main", wake, null);
      const ids = prepared.messages.map((message: RuntimeUserMessage) => message.pendingId as string);
      expect(ids).toContain(saved.id);
      expect(ids).toHaveLength(2);
      // The provider takes the turn: the independent input is owed a ledger receipt, the root is not.
      settleRestartHandoffs(SESSION_KEY, ids);
      const delivered = (pendingId: string) =>
        restartLedgerDelivered({ sessionKey: SESSION_KEY, restartEpoch, pendingId });
      expect(delivered(saved.id)).toBe(false);
      expect(ids.filter((id: string) => id !== saved.id).map(delivered)).toEqual([true]);
    } finally {
      dispatcher.stopPoolReclaimer();
    }
  });

  it("keeps only the unaccepted suffix when task release fails after the first start", async () => {
    const dispatcher = heldDispatcher();
    const queued = ["first", "second"].map((text) => {
      const wake = restartWake({
        restartEpoch: text,
        sessionKey: SESSION_KEY,
        reason: "test",
        mode: "pending_only",
      });
      const follow = { prompt: text, deliveryBarrier: "after_task" as const };
      return {
        prompt: { ...wake, ...follow, _resumeStashedMessages: true },
        restartMessages: [{ ...createQueuedRuntimeUserMessage(follow), pendingId: text }],
      };
    });
    dispatcher.deferredAfterTaskStarts.set("main", [...queued]);
    const accepted: string[] = [];
    let fail = true;
    spyOn(dispatcher, "startStreamingSession").mockImplementation(async () => {
      const pending = dispatcher.stashedMessages.get("main")!;
      if (fail && accepted.length) {
        fail = false;
        throw new Error("second start refused");
      }
      accepted.push(...pending.map((entry) => entry.pendingId!));
      dispatcher.stashedMessages.delete("main");
    });
    const release = () => dispatcher.startDeferredAfterTaskSessionIfDeliverable("main");
    try {
      await expect(release()).rejects.toThrow("second start refused");
      expect(dispatcher.deferredAfterTaskStarts.get("main")).toEqual([queued[1]!]);
      expect(dispatcher.stashedMessages.has("main")).toBe(false);
      await Promise.all([release(), release()]);
      expect(accepted).toEqual(["first", "second"]);
      expect(dispatcher.deferredAfterTaskStarts.has("main")).toBe(false);
    } finally {
      dispatcher.stopPoolReclaimer();
    }
  });

  it.each(["ordinary", "bound", "archived tail", "launch refused", "validation failed"])(
    "releases a pending-only successor once after a task, %s",
    async (kind) => {
      const state = () => "active" as const;
      const dispatcher = heldDispatcher(state);
      const subscription = retainedSubscription(dispatcher, state);
      const launch = spyOn(dispatcher, "startStreamingSession").mockResolvedValue();
      const assignment = { sessionName: "main", agentId: "main", assignedBy: "test" };
      const blocker = dbCreateTask({ title: "Blocker", instructions: "Finish" }).task;
      dbDispatchTask(blocker.id, assignment);
      const restartEpoch = "waiting-for-task";
      const now = Date.now();
      const follow = { prompt: "queued successor", deliveryBarrier: "after_task" as const };
      const dependency = kind === "bound" ? admittedRoot() : undefined;
      const successor = {
        ...createQueuedRuntimeUserMessage(follow),
        ...(dependency ? { retainedSupplement: true, bootstrapInput: { original: follow, dependency } } : {}),
      };
      const tailRoot = kind === "archived tail" ? admittedRoot() : undefined;
      const tail = { prompt: "bound tail", deliveryBarrier: "after_task" as const };
      const pendingMessages = [successor];
      if (tailRoot)
        pendingMessages.push({
          ...createQueuedRuntimeUserMessage(tail),
          retainedSupplement: true,
          bootstrapInput: { original: tail, dependency: tailRoot },
        });
      dbUpsertDaemonRestartEpoch({ restartEpoch, reason: "test", createdAt: now });
      dbRecordDaemonRestartSessionSnapshot({
        restartEpoch,
        sessionName: "main",
        sessionKey: SESSION_KEY,
        activity: "queued",
        nonIdle: true,
        stoppedAt: now,
        lastActivityAt: now,
        pendingMessages,
      });
      const wake = restartWake({
        restartEpoch,
        sessionKey: SESSION_KEY,
        reason: "test",
        mode: "pending_only",
      });
      const ack = mock(() => {});
      const send = () => (subscription as any).dispatchPrompt("main", wake, { ack, info: { streamSequence: 107 } });
      const session = {
        sessionKey: SESSION_KEY,
        agentId: "main",
        queryHandle: { provider: "codex" },
        pendingMessages: [],
        starting: false,
        turnActive: false,
        done: false,
        abortController: new AbortController(),
      } as unknown as RuntimeHostStreamingSession;
      const generator = createRuntimeMessageGenerator({
        sessionName: "main",
        session,
        stashedMessages: dispatcher.stashedMessages,
      });
      try {
        await send();
        await send();
        expect(ack).toHaveBeenCalledTimes(2);
        await dispatcher.startDeferredAfterTaskSessionIfDeliverable("main");
        expect(launch).not.toHaveBeenCalled();
        expect(dispatcher.deferredAfterTaskStarts.get("main")).toHaveLength(1);
        dbUpsertDaemonRestartEpoch({ restartEpoch: "while-waiting", reason: "test", createdAt: now });
        dispatcher.recordDaemonRestartSnapshot({ restartEpoch: "while-waiting", reason: "test" });
        expect(dbGetDaemonRestartPendingMessages("while-waiting", SESSION_KEY)).toMatchObject(
          pendingMessages.map(({ pendingId }) => ({ pendingId })),
        );
        expect(
          dbGetDaemonRestartSessionSnapshot("while-waiting", SESSION_KEY)?.metadata?.crashRecoveryRestartResumeMode,
        ).toBe("pending_only");
        if (tailRoot) markLocalInboxItem(tailRoot, "archived");
        dbCompleteTask(blocker.id, { ...assignment, message: "done" });
        const release = () => dispatcher.startDeferredAfterTaskSessionIfDeliverable("main");
        if (kind === "launch refused" || kind === "validation failed") {
          const saved = dispatcher.deferredAfterTaskStarts.get("main")![0]!.restartMessages![0]!;
          if (kind === "launch refused") launch.mockRejectedValueOnce(new Error("launch refused"));
          else
            saved.refreshBoundNotes = () => {
              throw new Error("validation failed");
            };
          await expect(release()).rejects.toThrow(kind);
          expect(dispatcher.deferredAfterTaskStarts.get("main")?.[0]?.restartMessages?.[0]).toBe(saved);
          expect(dispatcher.stashedMessages.has("main")).toBe(false);
          delete saved.refreshBoundNotes;
          await send();
          expect(dispatcher.deferredAfterTaskStarts.get("main")).toHaveLength(1);
        }
        await Promise.all([release(), release()]);
        expect(dispatcher.deferredAfterTaskStarts.has("main")).toBe(false);
        expect(launch).toHaveBeenCalledTimes(kind === "launch refused" ? 2 : 1);
        expect(launch.mock.calls.at(-1)?.[1][bootstrapBinding]?.dependency).toBe(dependency);
        const queue = dispatcher.stashedMessages.get("main");
        expect(queue).toHaveLength(1);
        expect(queue?.[0]?.pendingId).toBe(successor.pendingId);
        expect(queue?.[0]?.launchPrompt?.[bootstrapBinding]?.dependency).toBe(dependency);
        expect((await generator.next()).value?.message.content).toBe(follow.prompt);
        session.turnActive = false;
        session.onTurnComplete?.();
        session.done = true;
        expect((await generator.next()).done).toBe(true);
        expect(session.pendingMessages).toHaveLength(0);
      } finally {
        dispatcher.stopPoolReclaimer();
      }
    },
  );

  it("releases a pending-only successor on the pool sweep when a slot returns after the task", async () => {
    const state = () => "active" as const;
    const dispatcher = new RuntimeSessionDispatcher({
      bootstrapState: state,
      instanceId: "test",
      maxConcurrentSessions: 10,
      interactiveReservedSessions: 0,
      safeEmit: async (_topic, data) => {
        runtimeEvents.push(data);
      },
      notifyRuntimeRecoveryExhausted: async () => {},
      getConfigModel: () => "sonnet",
      crashRecovery: crashRecoveryStub,
      runtimeCredentialRecheckMs: 3_600_000,
      reclaimIntervalMs: 5,
    });
    const subscription = retainedSubscription(dispatcher, state);
    const launch = spyOn(dispatcher, "startStreamingSession").mockResolvedValue();
    let poolFull = false;
    const canAccept = dispatcher.canAcceptRuntimePrompt.bind(dispatcher);
    spyOn(dispatcher, "canAcceptRuntimePrompt").mockImplementation((name) => !poolFull && canAccept(name));
    const assignment = { sessionName: "main", agentId: "main", assignedBy: "test" };
    const blocker = dbCreateTask({ title: "Blocker", instructions: "Finish" }).task;
    dbDispatchTask(blocker.id, assignment);
    const restartEpoch = "sweep-after-task";
    const now = Date.now();
    const follow = { prompt: "queued successor", deliveryBarrier: "after_task" as const };
    const successor = createQueuedRuntimeUserMessage(follow);
    dbUpsertDaemonRestartEpoch({ restartEpoch, reason: "test", createdAt: now });
    dbRecordDaemonRestartSessionSnapshot({
      restartEpoch,
      sessionName: "main",
      sessionKey: SESSION_KEY,
      activity: "queued",
      nonIdle: true,
      stoppedAt: now,
      lastActivityAt: now,
      pendingMessages: [successor],
    });
    const wake = restartWake({
      restartEpoch,
      sessionKey: SESSION_KEY,
      reason: "test",
      mode: "pending_only",
    });
    const ack = mock(() => {});
    const waitUntil = async (done: () => boolean) => {
      for (let i = 0; i < 200 && !done(); i++) await new Promise((resolve) => setTimeout(resolve, 5));
    };
    try {
      await (subscription as any).dispatchPrompt("main", wake, { ack, info: { streamSequence: 108 } });
      expect(ack).toHaveBeenCalledTimes(1);
      expect(dispatcher.deferredAfterTaskStarts.get("main")).toHaveLength(1);
      // The last task ends while the pool is full: its terminal event finds no slot.
      poolFull = true;
      dbCompleteTask(blocker.id, { ...assignment, message: "done" });
      await dispatcher.startDeferredAfterTaskSessionIfDeliverable("main");
      dispatcher.startPoolReclaimer();
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(launch).not.toHaveBeenCalled();
      expect(dispatcher.deferredAfterTaskStarts.get("main")).toHaveLength(1);
      // Only the sweep can release it now; no task event repeats.
      poolFull = false;
      await waitUntil(() => !dispatcher.deferredAfterTaskStarts.has("main"));
      expect(dispatcher.deferredAfterTaskStarts.has("main")).toBe(false);
      expect(launch).toHaveBeenCalledTimes(1);
      const queue = dispatcher.stashedMessages.get("main");
      expect(queue).toHaveLength(1);
      expect(queue?.[0]?.pendingId).toBe(successor.pendingId);
    } finally {
      dispatcher.stopPoolReclaimer();
    }
  });

  it.each([
    "queued",
    "starting",
    "replay",
    "other turn",
    "pending only",
    "closed",
    "archived",
    "after tool",
    "after tool with successor",
    "after tool with queue retry",
    "after tool with lost queue ACK",
    "after tool with notice retry",
  ] as const)("keeps one authorized verification through a second restart, %s", async (phase) => {
    const receipt = admittedRoot();
    let closed = false;
    const state = () => (closed ? ("cancelled" as const) : ("active" as const));
    const first = heldDispatcher(state);
    const second = heldDispatcher(state);
    const start = spyOn(first, "startStreamingSession").mockResolvedValue();
    const resume = spyOn(second, "startStreamingSession").mockResolvedValue();
    const now = Date.now();
    const snapshot = {
      sessionName: "main",
      sessionKey: SESSION_KEY,
      activity: "running",
      nonIdle: true,
      lastActivityAt: now,
      stoppedAt: now,
    };
    const session = {
      sessionKey: SESSION_KEY,
      agentId: "main",
      queryHandle: { provider: "codex" },
      pendingMessages: [],
      starting: false,
      turnActive: false,
      done: false,
      abortController: new AbortController(),
    } as unknown as RuntimeHostStreamingSession;
    const generator = createRuntimeMessageGenerator({
      sessionName: "main",
      session,
      stashedMessages: second.stashedMessages,
    });
    try {
      const original = {
        ...restartWake({
          restartEpoch: "first",
          sessionKey: SESSION_KEY,
          reason: "first",
          mode: "verify_continue",
          taskBarrierTaskId: "interrupted-task",
          evidence: ["original evidence"],
        }),
        _turnOrigin: liveRoot._turnOrigin,
      };
      dbUpsertDaemonRestartEpoch({ restartEpoch: "first", reason: "test", createdAt: now });
      dbRecordDaemonRestartSessionSnapshot({
        ...snapshot,
        restartEpoch: "first",
        metadata: { currentTurnPendingIds: [receipt] },
        pendingMessages: [],
      });
      await first.handlePrompt("main", original);
      expect(start).toHaveBeenCalledTimes(1);
      const previous = first.stashedMessages.get("main")![0]!;
      expect(previous.launchPrompt?.[bootstrapBinding]?.dependency).toBe(receipt);
      dbUpsertDaemonRestartEpoch({ restartEpoch: "second", reason: "test", createdAt: now });
      const afterTool = phase.startsWith("after tool");
      const withSuccessor = afterTool && phase !== "after tool";
      if (afterTool) {
        first.stashedMessages.delete("main");
        first.streamingSessions.set("main", {
          ...session,
          turnActive: true,
          pendingMessages: withSuccessor
            ? [
                previous,
                createQueuedRuntimeUserMessage({ prompt: "independent successor", deliveryBarrier: "after_response" }),
              ]
            : [previous],
          currentTurnPendingIds: [previous.pendingId!],
          currentTurnToolStarted: true,
          currentCrashRecoveryAttemptId: "interrupted-verification",
        });
        expect(first.recordDaemonRestartSnapshot({ restartEpoch: "second", reason: "test" })).toBe(1);
      } else if (phase === "replay" || phase === "other turn") {
        dbRecordDaemonRestartSessionSnapshot({
          ...snapshot,
          restartEpoch: "second",
          metadata: {
            turnActive: true,
            currentTurnPendingIds: [phase === "replay" ? previous.pendingId : "another"],
          },
          pendingMessages: [{ ...previous, bootstrapInput: { original, dependency: receipt } }],
        });
      } else {
        if (phase === "starting") first.inFlightStartPrompts.set("main", start.mock.calls[0]![1]);
        expect(first.recordDaemonRestartSnapshot({ restartEpoch: "second", reason: "test" })).toBe(1);
      }
      closed = phase === "closed";
      if (phase === "archived") markLocalInboxItem(receipt, "archived");
      if (afterTool) {
        const published: RuntimeLaunchPrompt[] = [];
        let failQueue = phase === "after tool with queue retry";
        const retryNotice = phase === "after tool with notice retry";
        const loseQueueAck = phase === "after tool with lost queue ACK";
        const accepted = new Set<string>();
        const pulls: string[] = [];
        const queueAttempts: (string | undefined)[] = [];
        const noticeIds: (string | undefined)[] = [];
        const eligible = () => dbListEligibleDaemonRestartSessionSnapshots({ restartEpoch: "second" });
        const publish = (saved = dbGetDaemonRestartSessionSnapshot("second", SESSION_KEY)!) =>
          deliverDaemonRestartSessionEvent(
            {
              sessionName: "main",
              sessionKey: SESSION_KEY,
              kind: "active",
              restartEpoch: "second",
              reason: "second",
              snapshot: saved,
            },
            {
              reloadEligible: loseQueueAck ? () => eligible()[0] : undefined,
              hasDelivery: dbHasDaemonRestartResumeDelivery,
              markDelivered: dbMarkDaemonRestartResumeDelivered,
              isTerminalTaskSession: () => false,
              resolveSource: () => undefined,
              judgeInterruptedAttempt: ({ attemptId }) => {
                expect(attemptId).toBe("interrupted-verification");
                return { kind: "notice", attempt: { attemptId } as never, fenceReason: "resume_loop" };
              },
              publish: async (_name, payload, _reason, options) => {
                if (withSuccessor && payload._daemonRestartResume?.noticeOnly) {
                  noticeIds.push(options?.messageId);
                  if (retryNotice && noticeIds.length <= 2) throw new Error("notice connection refused");
                }
                if (failQueue && payload._daemonRestartResume?.pendingOnly)
                  throw new Error("queue publication refused");
                if (loseQueueAck) {
                  if (payload._daemonRestartResume?.pendingOnly) queueAttempts.push(options?.messageId);
                  if (options?.messageId && accepted.has(options.messageId)) return;
                  if (options?.messageId) accepted.add(options.messageId);
                  published.push(payload);
                  // The consumer can already finish before the publisher sees the timeout.
                  await second.handlePrompt("main", {
                    ...payload,
                    _daemonRestartResume: { ...payload._daemonRestartResume!, destinationAgentId: "main" },
                  });
                  if (!payload._daemonRestartResume?.pendingOnly) return;
                  for (const _message of published) {
                    pulls.push(String((await generator.next()).value?.message.content));
                    session.turnActive = false;
                    session.onTurnComplete?.();
                  }
                  throw new Error("queue ACK lost after delivery");
                }
                published.push(payload);
              },
            },
          );
        if (failQueue) {
          expect((await publish()).status).toBe("partial");
          expect(dbHasDaemonRestartResumeDelivery("second", SESSION_KEY)).toBe(false);
          expect(dbGetDaemonRestartSessionSnapshot("second", SESSION_KEY)?.metadata?.loopNoticeDeliveredFor).toBe(
            "interrupted-verification",
          );
          failQueue = false;
        }
        if (retryNotice) {
          expect((await publish()).status).toBe("partial");
          expect(published).toHaveLength(1);
          expect(published[0]!._daemonRestartResume?.pendingOnly).toBe(true);
          expect(dbHasDaemonRestartResumeDelivery("second", SESSION_KEY)).toBe(true);
          const remaining = eligible();
          expect(remaining).toHaveLength(1);
          expect(await publish(remaining[0])).toMatchObject({ status: "partial", deliveryKind: "notice" });
          expect(await publish(eligible()[0])).toMatchObject({ status: "delivered", deliveryKind: "notice" });
          expect(noticeIds[0]).toBeTruthy();
          expect(noticeIds).toEqual([noticeIds[0], noticeIds[0], noticeIds[0]]);
        } else {
          expect((await publish()).status).toBe("delivered");
        }
        expect(eligible()).toHaveLength(0);
        expect((await publish()).status).toBe("already_delivered");
        expect(published).toHaveLength(withSuccessor ? 2 : 1);
        expect(published[retryNotice ? 1 : 0]!._daemonRestartResume?.noticeOnly).toBe(true);
        if (withSuccessor) expect(published[retryNotice ? 0 : 1]!._daemonRestartResume?.pendingOnly).toBe(true);
        if (loseQueueAck) {
          expect(queueAttempts).toHaveLength(2);
          expect(queueAttempts[0]).toBeTruthy();
          expect(queueAttempts[1]).toBe(queueAttempts[0]);
          expect(accepted.size).toBe(2);
          expect(pulls).toEqual([published[0]!.prompt, "independent successor"]);
          session.done = true;
          expect((await generator.next()).done).toBe(true);
          return;
        }
        // The boot publisher names the destination agent (restart-boot); this harness publishes raw.
        for (const payload of published)
          await second.handlePrompt("main", {
            ...payload,
            _daemonRestartResume: { ...payload._daemonRestartResume!, destinationAgentId: "main" },
          });
        const expected = published.map((payload) =>
          payload._daemonRestartResume?.noticeOnly ? payload.prompt : "independent successor",
        );
        expect(second.stashedMessages.get("main")?.map((message) => message.message.content)).toEqual(expected);
        for (const text of expected) {
          expect((await generator.next()).value?.message.content).toBe(text);
          session.turnActive = false;
          session.onTurnComplete?.();
        }
        session.done = true;
        expect((await generator.next()).done).toBe(true);
        expect(session.pendingMessages).toHaveLength(0);
        return;
      }
      const wake = restartWake({
        restartEpoch: "second",
        sessionKey: SESSION_KEY,
        reason: "second",
        mode: phase === "pending only" ? "pending_only" : "continue",
        evidence: ["second action"],
        taskBarrierTaskId: "interrupted-task",
      });
      await second.handlePrompt("main", wake);
      if (closed || phase === "archived") {
        expect(resume).not.toHaveBeenCalled();
        expect(second.stashedMessages.has("main")).toBe(false);
        return;
      }
      expect(resume).toHaveBeenCalledTimes(1);
      const queued = second.stashedMessages.get("main")!;
      expect(queued[0]?.pendingId).toBe(previous.pendingId);
      expect(queued[0]?.launchPrompt?.[bootstrapBinding]?.dependency).toBe(receipt);
      expect(queued[0]?.launchPrompt?._turnOrigin).toEqual(liveRoot._turnOrigin);
      expect(queued[0]?.taskBarrierTaskId).toBe("interrupted-task");
      const expected = phase === "other turn" ? [original.prompt, wake.prompt] : [original.prompt];
      expect(queued.map((message) => message.message.content)).toEqual(expected);
      for (const content of expected) {
        expect((await generator.next()).value?.message.content).toBe(content);
        session.turnActive = false;
        session.onTurnComplete?.();
      }
      session.done = true;
      expect((await generator.next()).done).toBe(true);
      expect(session.pendingMessages).toHaveLength(0);
    } finally {
      session.done = true;
      session.onTurnComplete?.();
      await generator.return(undefined);
      first.stopPoolReclaimer();
      second.stopPoolReclaimer();
    }
  });

  it.each(["bound first", "independent first", "close after refusal", "close during refusal"])(
    "restores only consumed notes after a partial capacity refusal, %s",
    async (order) => {
      const receipt = admittedRoot();
      let closed = false;
      const bootstrapState = () => (closed ? ("cancelled" as const) : ("active" as const));
      const dispatcher = heldDispatcher(bootstrapState);
      const subscription = retainedSubscription(dispatcher, bootstrapState);
      const bound = () => dispatcher.handlePrompt("main", { prompt: "bound-note", _skipTurn: true }, receipt);
      const independent = () => dispatcher.handlePrompt("main", { prompt: "free-note", _skipTurn: true });
      const notes = order === "independent first" ? [independent, bound] : [bound, independent];
      try {
        for (const submit of notes) await submit();
        const initial = dispatcher.heldSkipTurnMessages.get("main")!;
        preserveRejectedRuntimeStart({
          key: "next",
          sessionName: "main",
          prompt: { prompt: "next detail" },
          waitingForBootstrap: receipt,
        });
        const start = spyOn(dispatcher, "startStreamingSession").mockResolvedValue();
        start.mockImplementationOnce(async () => {
          expect(dispatcher.heldSkipTurnMessages.get("main")).toEqual(["free-note"]);
          closed = order === "close during refusal";
          throw new RuntimeStartCapacityError({
            reason: "pool_full",
            lane: "background",
            active: 1,
            reserved: 0,
            max: 1,
            backgroundLimit: 1,
            queuePosition: null,
            occupants: [],
            largestConsumer: null,
          });
        });
        const attempts = () => start.mock.calls.map(([, prompt]) => prompt._runtimePrompt ?? prompt.prompt);
        expect((await subscription.resumeRetainedStarts()).map((decision) => decision.outcome)).toEqual(["deferred"]);
        expect(attempts()[0]).toContain("bound-note");
        expect(attempts()[0]).not.toContain("free-note");
        expect(dispatcher.heldSkipTurnMessages.get("main")).toEqual(closed ? ["free-note"] : initial);
        closed = order.startsWith("close");
        expect((await subscription.resumeRetainedStarts()).map((decision) => decision.outcome)).toEqual([
          closed ? "invalid" : "resumed",
        ]);
        await subscription.resumeRetainedStarts();
        await dispatcher.handlePrompt("main", { prompt: "ordinary" });
        await dispatcher.handlePrompt("main", { prompt: "last" });
        const delivered = attempts().slice(1);
        expect(delivered).toHaveLength(closed ? 2 : 3);
        if (!closed) {
          expect(delivered[0]).toContain("next detail");
          expect(delivered[0]).toContain("bound-note");
          expect(delivered[0]).not.toContain("free-note");
        }
        expect(delivered.at(-2)).toContain("ordinary");
        expect(delivered.at(-2)).toContain("free-note");
        expect(delivered.join(" ").match(/free-note/g)).toHaveLength(1);
        expect(delivered.join(" ").match(/bound-note/g) ?? []).toHaveLength(closed ? 0 : 1);
        expect(dispatcher.heldSkipTurnMessages.has("main")).toBe(false);
      } finally {
        dispatcher.stopPoolReclaimer();
      }
    },
  );

  async function holdNote(dispatcher: RuntimeSessionDispatcher, receipt: string, key: string, text = key) {
    const { item } = preserveRejectedRuntimeStart({
      key,
      sessionName: "main",
      waitingForBootstrap: receipt,
      prompt: { prompt: text, _skipTurn: true, source: { ...SOURCE, sourceMessageId: key } },
    });
    const decisions = await retainedSubscription(dispatcher, () => "active").resumeRetainedStarts();
    expect(decisions.some((decision) => decision.outcome === "resumed")).toBe(true);
    return item.id;
  }

  it.each(["archived", "dismissed"] as const)(
    "filters an individually %s note in memory and after restart",
    async (status) => {
      const receipt = admittedRoot();
      const first = heldDispatcher(() => "active");
      const after = heldDispatcher(() => "active");
      try {
        const id = await holdNote(first, receipt, "abandoned detail");
        const valid = await holdNote(first, receipt, "valid detail");
        markLocalInboxItem(id, status);
        expect(waitingBootstrapNotes(SESSION_KEY, receipt).map((note) => note.id)).toEqual([valid]);
        for (const dispatcher of [first, after]) {
          const start = spyOn(dispatcher, "startStreamingSession").mockResolvedValue();
          await dispatcher.handlePrompt("main", { prompt: "carrier" });
          const text = start.mock.calls[0]![1]._runtimePrompt;
          expect(text).toContain("valid detail");
          expect(text).not.toContain("abandoned detail");
        }
      } finally {
        first.stopPoolReclaimer();
        after.stopPoolReclaimer();
      }
    },
  );

  it("keeps the waiting reference across app preparation and transfers only the snapshotted note", async () => {
    const receipt = admittedRoot();
    const first = heldDispatcher(() => "active");
    const after = heldDispatcher(() => "active");
    const waiting = () => waitingBootstrapNotes(SESSION_KEY, receipt).map((note) => note.id);
    try {
      const id = await holdNote(first, receipt, "first detail");
      const start = spyOn(first, "startStreamingSession").mockResolvedValue();
      spyOn(hooks, "appPromptHooksOn").mockReturnValue(true);
      let during: string[] = [];
      spyOn(hooks, "withAppPromptHooks").mockImplementation(async (prompt) => {
        during = waiting();
        return prompt;
      });
      await first.handlePrompt("main", { prompt: "carrier" });
      expect(during).toEqual([id]);
      const message = createQueuedRuntimeUserMessage(start.mock.calls[0]![1]);
      expect(message.message.content).toContain("first detail");
      const later = await holdNote(first, receipt, "second detail");
      expect(waiting()).toEqual([id, later]);
      const restartEpoch = "note-transfer";
      dbUpsertDaemonRestartEpoch({ restartEpoch, reason: "test", createdAt: Date.now() });
      first.stashedMessages.set("main", [message]);
      expect(first.recordDaemonRestartSnapshot({ restartEpoch, reason: "test" })).toBe(1);
      expect(waiting()).toEqual([later]);
      // Model a crash after committing the snapshot but before pruning the checkpoint.
      recordLocalInboxSystemEvent(receipt, "bootstrap_notes_waiting", { ids: [id, later] });
      expect(waiting()).toEqual([later]);
      const next = spyOn(after, "startStreamingSession").mockResolvedValue();
      await after.handlePrompt("main", { prompt: "ordinary" });
      expect(next.mock.calls[0]![1]._runtimePrompt).toContain("second detail");
      expect(next.mock.calls[0]![1]._runtimePrompt).not.toContain("first detail");
    } finally {
      first.stopPoolReclaimer();
      after.stopPoolReclaimer();
    }
  });

  it("restores only valid notes when planning fails before admission", async () => {
    const receipt = admittedRoot();
    const dispatcher = heldDispatcher(() => "active");
    const launch = spyOn(dispatcher, "startStreamingSession").mockResolvedValue();
    try {
      const first = await holdNote(dispatcher, receipt, "first");
      const archived = await holdNote(dispatcher, receipt, "archived");
      const plan = spyOn(modelBrokerPlanning, "planRuntimeModelBrokerRoute").mockResolvedValue(undefined);
      plan.mockImplementationOnce(async () => {
        markLocalInboxItem(archived, "archived");
        throw new Error("temporary planning failure");
      });
      const send = () => dispatcher.handlePrompt("main", { prompt: "request" }, receipt);
      await expect(send()).rejects.toThrow("temporary planning failure");
      expect(launch).not.toHaveBeenCalled();
      await send();
      expect(launch).toHaveBeenCalledTimes(1);
      const saved = createQueuedRuntimeUserMessage(launch.mock.calls[0]![1]);
      expect(saved.boundNotes?.map((note) => note.inboxId)).toEqual([first]);
      expect(dispatcher.heldSkipTurnMessages.has("main")).toBe(false);
    } finally {
      dispatcher.stopPoolReclaimer();
    }
  });

  for (const carrier of ["ordinary", "supplement"] as const) {
    it.each([
      "both",
      "archive first",
      "dismiss second",
      "close",
      "during preparation",
      "archive during preparation",
    ] as const)(`revalidates two equal notes in a saved ${carrier} carrier, %s`, async (mode) => {
      const receipt = admittedRoot();
      let closed = false;
      const state = () => (closed ? ("cancelled" as const) : ("active" as const));
      const first = heldDispatcher(state);
      const after = heldDispatcher(state);
      const start = spyOn(first, "startStreamingSession").mockResolvedValue();
      const resume = spyOn(after, "startStreamingSession").mockResolvedValue();
      const session = {
        sessionKey: SESSION_KEY,
        agentId: "main",
        queryHandle: { provider: "codex" },
        pendingMessages: [],
        starting: false,
        turnActive: false,
        done: false,
        abortController: new AbortController(),
      } as unknown as RuntimeHostStreamingSession;
      const history = () =>
        getRecentHistory("main")
          .filter((row) => row.content.includes("equal note"))
          .map((row) => row.source_message_id);
      let prepared = 0;
      const reasons: string[] = [];
      let archiveDuringPreparation: string | undefined;
      const generator = createRuntimeMessageGenerator({
        sessionName: "main",
        session,
        stashedMessages: after.stashedMessages,
        traceTurnStart: async () => ({
          turnId: "fixture",
          startedAt: Date.now(),
          crashRecoveryAttemptId: "unused",
          userPromptSha256: "user",
          systemPromptSha256: "system",
          requestBlobSha256: "blob",
        }),
        onBootstrapCancelled: (_id, reason) => {
          reasons.push(reason);
        },
        transformTurnPrompt: async ({ combinedPrompt }) => {
          prepared++;
          if (mode === "during preparation" && prepared === 1) closed = true;
          if (archiveDuringPreparation && prepared === 1) markLocalInboxItem(archiveDuringPreparation, "archived");
          return combinedPrompt;
        },
      });
      try {
        const one = await holdNote(first, receipt, "one", "equal note");
        if (carrier === "ordinary") await first.handlePrompt("main", { prompt: "independent note", _skipTurn: true });
        const two = await holdNote(first, receipt, "two", "equal note");
        await first.handlePrompt(
          "main",
          { prompt: "own request", source: { ...SOURCE, sourceMessageId: "request" } },
          carrier === "supplement" ? receipt : undefined,
        );
        const saved = createQueuedRuntimeUserMessage(start.mock.calls[0]![1]);
        expect(saved.boundNotes?.map((n) => n.inboxId)).toEqual([one, two]);
        expect(saved.message.content.match(/equal note/g)).toHaveLength(2);
        first.stashedMessages.set("main", [saved]);
        const restartEpoch = "saved-carrier";
        dbUpsertDaemonRestartEpoch({ restartEpoch, reason: "test", createdAt: Date.now() });
        expect(first.recordDaemonRestartSnapshot({ restartEpoch, reason: "test" })).toBe(1);
        first.stopPoolReclaimer();
        const hook = spyOn(hooks, "withAppPromptHooks");
        if (mode === "archive during preparation") {
          archiveDuringPreparation = one;
          spyOn(hooks, "appPromptHooksOn").mockReturnValue(true);
        }
        if (mode === "archive first") markLocalInboxItem(one, "archived");
        if (mode === "dismiss second") markLocalInboxItem(two, "dismissed");
        closed = mode === "close";
        const wake = restartWake({
          restartEpoch,
          sessionKey: SESSION_KEY,
          reason: "test",
          mode: "pending_only",
        });
        await after.handlePrompt("main", wake);
        expect(history()).toEqual([]);
        if (closed && carrier === "supplement") {
          expect(resume).not.toHaveBeenCalled();
          return;
        }
        expect(resume).toHaveBeenCalledTimes(1);
        const expected =
          mode === "archive first" || mode === "archive during preparation"
            ? ["two"]
            : mode === "dismiss second"
              ? ["one"]
              : mode === "both"
                ? ["one", "two"]
                : [];
        if (mode === "during preparation" && carrier === "supplement") {
          after.stashedMessages.get("main")!.push(createQueuedRuntimeUserMessage({ prompt: "next independent turn" }));
        }
        const text = (await generator.next()).value!.message.content;
        const cancelled = closed && carrier === "supplement";
        expect(text).toContain(cancelled ? "next independent turn" : "own request");
        if (cancelled) expect(text).not.toContain("own request");
        expect(text.match(/equal note/g) ?? []).toHaveLength(expected.length);
        if (carrier === "ordinary") expect(text.match(/independent note/g)).toHaveLength(1);
        expect(history()).toEqual(expected);
        const changed = mode.endsWith("during preparation");
        expect(prepared).toBe(changed ? 2 : 1);
        expect(reasons).toEqual(
          changed ? [cancelled ? "bootstrap_cancelled_before_yield" : "bound_notes_changed"] : [],
        );
        expect(hook).not.toHaveBeenCalled();
        const drops = listSessionEventsForTest(SESSION_KEY)
          .filter((event) => event.eventType === "dispatch.bound_input_dropped")
          .flatMap(({ payloadJson }) =>
            payloadJson &&
            typeof payloadJson === "object" &&
            !Array.isArray(payloadJson) &&
            typeof payloadJson.inboxId === "string"
              ? [payloadJson]
              : [],
          );
        const removed =
          cancelled || mode === "both" ? [] : closed ? [one, two] : [mode === "dismiss second" ? two : one];
        expect(drops.map((drop) => drop?.inboxId).sort()).toEqual(removed.sort());
        for (const drop of drops) {
          expect(drop).toMatchObject({
            receipt,
            dependency: receipt,
            reason: closed ? "bootstrap_not_current" : "bound_note_unavailable",
          });
          expect(JSON.stringify(drop)).not.toContain("equal note");
        }
        session.done = true;
        session.turnActive = false;
        session.onTurnComplete?.();
        expect((await generator.next()).done).toBe(true);
        expect(session.pendingMessages).toHaveLength(0);
        expect(waitingBootstrapNotes(SESSION_KEY, receipt)).toEqual([]);
      } finally {
        session.done = true;
        session.onTurnComplete?.();
        await generator.return(undefined);
        first.stopPoolReclaimer();
        after.stopPoolReclaimer();
      }
    });
  }

  it.each(["ordinary", "supplement", "cancelled", "retired"])(
    "records a held note only at handoff with its own source after restart, %s",
    async (mode) => {
      const receipt = admittedRoot();
      let closed = false;
      const state = () =>
        closed ? (mode === "retired" ? ("retired" as const) : ("cancelled" as const)) : ("active" as const);
      const first = heldDispatcher(state);
      const dispatcher = heldDispatcher(state);
      const after = heldDispatcher(state);
      const start = spyOn(dispatcher, "startStreamingSession").mockResolvedValue();
      const session = {
        sessionKey: SESSION_KEY,
        agentId: "main",
        queryHandle: { provider: "codex" },
        pendingMessages: [],
        starting: false,
        turnActive: false,
        done: false,
        abortController: new AbortController(),
      } as unknown as RuntimeHostStreamingSession;
      const generator = createRuntimeMessageGenerator({ sessionName: "main", session, stashedMessages: new Map() });
      const history = () => getRecentHistory("main").filter((row) => row.content.includes("held detail"));
      try {
        for (const id of ["one", "two"]) {
          preserveRejectedRuntimeStart({
            key: id,
            sessionName: "main",
            waitingForBootstrap: receipt,
            prompt: {
              prompt: "held detail",
              _skipTurn: true,
              source: { ...SOURCE, sourceMessageId: id },
            },
          });
          expect(
            (await retainedSubscription(first, state).resumeRetainedStarts()).some(
              (decision) => decision.outcome === "resumed",
            ),
          ).toBe(true);
        }
        expect(history()).toHaveLength(0);
        first.stopPoolReclaimer();
        closed = mode === "retired";
        await dispatcher.handlePrompt(
          "main",
          { prompt: "carrier", source: { ...SOURCE, sourceMessageId: "carrier" } },
          mode === "ordinary" || closed ? undefined : receipt,
        );
        const input = createQueuedRuntimeUserMessage(start.mock.calls[0]![1]);
        expect(input.message.content.includes("held detail")).toBe(!closed);
        expect(history()).toHaveLength(0);
        session.pendingMessages.push(input);
        if (mode === "cancelled") {
          closed = true;
          session.pendingMessages.push(createQueuedRuntimeUserMessage({ prompt: "independent" }));
        }
        const output = (await generator.next()).value!.message.content;
        expect(output.includes("held detail")).toBe(!closed);
        expect(history().map((row) => row.source_message_id)).toEqual(closed ? [] : ["one", "two"]);
        expect(history().every((row) => row.chat_id === SOURCE.chatId && row.account_id === SOURCE.accountId)).toBe(
          true,
        );
        const next = spyOn(after, "startStreamingSession").mockResolvedValue();
        await after.handlePrompt("main", { prompt: "later" });
        expect(next.mock.calls[0]![1]._runtimePrompt ?? "").not.toContain("held detail");
      } finally {
        session.done = true;
        session.turnActive = false;
        session.onTurnComplete?.();
        await generator.return(undefined);
        first.stopPoolReclaimer();
        dispatcher.stopPoolReclaimer();
        after.stopPoolReclaimer();
      }
    },
  );

  it.each([false, true])("revalidates a retained no-turn note before merging it, retired=%s", async (retired) => {
    let closed = false;
    const dispatcher = heldDispatcher(() => (closed ? "retired" : "active"));
    const saved = preserveRejectedRuntimeStart({ key: "root", sessionName: "main", prompt: liveRoot }).item;
    markLocalInboxItem(saved.id, "done", { eventType: "resume_resumed", payload: { bootstrapRunId: "first" } });
    recordLocalInboxSystemEvent(saved.id, "bootstrap_yielded", {
      sessionKey: SESSION_KEY,
      runId: "first",
      pendingId: "A",
    });
    try {
      await dispatcher.handlePrompt("main", { prompt: "old note", _skipTurn: true }, saved.id);
      closed = retired;
      const start = spyOn(dispatcher, "startStreamingSession").mockResolvedValue();
      await dispatcher.handlePrompt("main", { prompt: "fresh" });
      expect(start).toHaveBeenCalledTimes(1);
      const prompt = start.mock.calls[0]![1];
      expect((prompt._runtimePrompt ?? prompt.prompt).includes("old note")).toBe(!retired);
      expect(getRecentHistory("main").some((row) => row.content.includes("old note"))).toBe(false);
    } finally {
      dispatcher.stopPoolReclaimer();
    }
  });

  it.each(["resume", "cancel", "restart", "archive", "closed restart"])(
    "checks the exact first input after a credential hold, %s",
    async (mode) => {
      const restart = mode !== "resume" && mode !== "cancel";
      const cancel = mode === "cancel" || mode === "archive" || mode === "closed restart";
      const credential = exhaustedClaudeCredential();
      let cancelled = false;
      const bootstrapState = () => (cancelled ? ("cancelled" as const) : ("active" as const));
      const recovery = new RuntimeCrashRecoveryCoordinator({ instanceId: "fixture" });
      recovery.start();
      let dispatcher = heldDispatcher(bootstrapState, recovery);
      const root: RuntimeLaunchPrompt = {
        prompt: "Read only. Keep all processes intact.",
        _turnOrigin: buildChannelTurnOrigin("session.bootstrap", { type: "agent", id: "main" }, "root-context"),
        deliveryBarrier: "after_tool",
      };
      const follow: RuntimeLaunchPrompt = {
        prompt: "include yesterday",
        _turnOrigin: buildSessionRelayTurnOrigin("execute", { agentId: "helper" }),
        deliveryBarrier: "after_response",
      };
      const saved = preserveRejectedRuntimeStart({ key: "root", sessionName: "main", prompt: root }).item;
      preserveRejectedRuntimeStart({
        key: "follow",
        sessionName: "main",
        prompt: follow,
        waitingForBootstrap: saved.id,
      });
      const ran: RuntimeLaunchPrompt[] = [];
      const subscription = new RuntimePromptSubscription({
        isRunning: () => true,
        canAcceptPrompt: () => true,
        getStreamingSessionCount: () => 0,
        markConsumerReady: () => {},
        bootstrapState,
        bootstrapRunId: () => undefined,
        bootstrapHeldInput: (name, prompt) => dispatcher.heldBootstrapInput(name, prompt),
        handlePrompt: async (name, prompt) => {
          if (prompt._daemonRestartResume) return dispatcher.handlePrompt(name, prompt);
          ran.push(prompt[bootstrapBinding]?.original ?? prompt);
          if (prompt.prompt === root.prompt) await dispatcher.handlePrompt(name, prompt);
        },
      });
      try {
        await subscription.resumeRetainedStarts();
        expect(ran).toEqual([root]);
        expect(dispatcher.credentialWaiter.has("main")).toBe(true);
        const held = dispatcher.stashedMessages.get("main")![0]!;
        expect(held.launchPrompt?._turnOrigin).toEqual(root._turnOrigin);
        expect(held.message.content).toContain(root.prompt);
        const restartEpoch = "fixture-epoch";
        if (restart) {
          dbUpsertDaemonRestartEpoch({ restartEpoch, reason: "test", createdAt: Date.now() });
          dispatcher.stopPoolReclaimer();
          expect(dispatcher.recordDaemonRestartSnapshot({ restartEpoch, reason: "test" })).toBe(1);
          dispatcher = heldDispatcher(bootstrapState, recovery);
          expect(dispatcher.credentialWaiter.has("main")).toBe(false);
          expect(dispatcher.stashedMessages.size).toBe(0);
        }
        if (mode === "archive") markLocalInboxItem(saved.id, "archived");
        cancelled = mode === "cancel" || mode === "closed restart";
        resetRuntimeCredentialHealth(credential);
        const attempt = {
          requestBlobSha256: "fixture",
          sessionKey: SESSION_KEY,
          agentId: "main",
          provider: "codex",
          model: "test",
          originKind: "agent" as const,
          deliveryBarrier: "after_tool" as const,
        };
        recovery.startTurnAttempt({ ...attempt, turnId: "other", runId: "unrelated", pendingIds: ["other"] });
        recordLocalInboxSystemEvent(saved.id, "bootstrap_yielded", {
          sessionKey: SESSION_KEY,
          runId: "recovery",
          pendingId: "other",
          attemptId: "unrelated",
        });
        expect(retainedBootstrap(SESSION_KEY)?.admitted).toBe(false);
        await subscription.resumeRetainedStarts();
        expect(ran).toEqual([root]);
        // The fake provider consumes the actual waiter stash with the production generator.
        const start = spyOn(dispatcher, "startStreamingSession").mockImplementation(async (sessionName, prompt) => {
          expect(prompt._resumeStashedMessages).toBe(true);
          const session = {
            sessionKey: SESSION_KEY,
            agentId: "main",
            traceRunId: "recovery",
            queryHandle: { provider: "codex" },
            pendingMessages: [],
            starting: false,
            done: false,
            turnActive: false,
            abortController: new AbortController(),
          } as unknown as RuntimeHostStreamingSession;
          const generator = createRuntimeMessageGenerator({
            sessionName,
            session,
            stashedMessages: dispatcher.stashedMessages,
            traceTurnStart: ({ deliverableMessages }) => {
              const row = recovery.startTurnAttempt({
                ...attempt,
                turnId: "first",
                runId: "recovery",
                pendingIds: deliverableMessages.map((m) => m.pendingId!),
              });
              return {
                turnId: row.turnId,
                startedAt: row.startedAt,
                crashRecoveryAttemptId: row.attemptId,
                userPromptSha256: "user",
                systemPromptSha256: "system",
                requestBlobSha256: "fixture",
              };
            },
          });
          const next = await generator.next();
          expect(next.value?.message.content).toContain(root.prompt);
          expect(next.value?.message.content).not.toContain("Daemon reiniciou");
          expect(getRuntimeTurnAttempt(session.currentCrashRecoveryAttemptId!)?.pendingIds).toEqual([held.pendingId!]);
          session.done = true;
          session.turnActive = false;
          session.onTurnComplete?.();
          expect((await generator.next()).done).toBe(true);
        });
        if (restart) {
          const wake = restartWake({
            restartEpoch,
            reason: "test",
            sessionKey: SESSION_KEY,
            mode: "continue",
          });
          const ack = mock(() => {});
          for (const seq of [4, 5]) {
            await (subscription as any).dispatchPrompt("main", wake, { ack, info: { streamSequence: seq } });
          }
          expect(ack).toHaveBeenCalledTimes(2);
        } else {
          expect(await dispatcher.credentialWaiter.check("main")).toBe("resumed");
        }
        if (cancel) {
          expect(start).not.toHaveBeenCalled();
          expect(dispatcher.stashedMessages.has("main")).toBe(false);
          await subscription.resumeRetainedStarts();
          expect(ran).toEqual([root]);
          return;
        }
        expect(start).toHaveBeenCalledTimes(1);
        expect(start.mock.calls[0]![1]._turnOrigin).toEqual(root._turnOrigin);
        await subscription.resumeRetainedStarts();
        await subscription.resumeRetainedStarts();
        expect(ran).toEqual([root, follow]);
        expect(listLocalInboxItems().filter((item) => item.sourceType === "runtime_start_rejected")).toHaveLength(0);
      } finally {
        dispatcher.stopPoolReclaimer();
        recovery.stopGracefully();
      }
    },
  );

  it("keeps every message sent while the failing start was running (none is lost)", async () => {
    exhaustedClaudeCredential();
    const dispatcher = heldDispatcher();
    await Promise.all([
      dispatcher.handlePromptImmediate("main", { prompt: "first", source: SOURCE }),
      dispatcher.handlePromptImmediate("main", { prompt: "second", source: SOURCE }),
      dispatcher.handlePromptImmediate("main", { prompt: "third", source: SOURCE }),
    ]);
    // Messages that reach the dispatcher while the start runs are held by it
    // (ahead of the launch prompt, as a successful start would deliver them);
    // the launch prompt and anything in the start's own queue join them.
    const held = (dispatcher.stashedMessages.get("main") ?? []).map((message) =>
      String(message.message.content).split("\n").at(-1),
    );
    expect([...held].sort()).toEqual(["first", "second", "third"]);
    expect(responses).toHaveLength(1);
    expect(dispatcher.credentialWaiter.has("main")).toBe(true);
    dispatcher.stopPoolReclaimer();
  });

  it("resumes through normal admission and keeps holding when the runtime pool is full", async () => {
    const credentialId = exhaustedClaudeCredential();
    const dispatcher = heldDispatcher();
    await dispatcher.handlePromptImmediate("main", { prompt: "continua", source: SOURCE });
    resetRuntimeCredentialHealth(credentialId);

    const start = spyOn(dispatcher, "startStreamingSession").mockImplementation(async () => {
      throw new RuntimeStartCapacityError({ reason: "pool_full", active: 1, reserved: 0, max: 1 } as never);
    });
    expect(await dispatcher.credentialWaiter.check("main")).toBe("waiting");
    // No retained slot: the resume asked for a normal one.
    expect(start.mock.calls[0]![2]).toEqual({ retainReleasedSlot: false });
    expect(dispatcher.credentialWaiter.has("main")).toBe(true);
    expect(dispatcher.stashedMessages.get("main")).toHaveLength(1);

    start.mockResolvedValue();
    expect(await dispatcher.credentialWaiter.check("main")).toBe("resumed");
    dispatcher.stopPoolReclaimer();
  });
});

describe("start failure without a credential hold", () => {
  it.each([false, true])("notifies only the originals owned by the failed start (resume=%p)", async (resume) => {
    const prior = { ...SOURCE, threadId: "retained" };
    const original = createQueuedRuntimeUserMessage({ prompt: "earlier", source: prior });
    const stashedMessages = new Map([["main", [original]]]);
    spyOn(runtimeRequestBuilder, "buildRuntimeStartRequest").mockImplementation(async () => {
      throw new Error("HTTP 503 Service unavailable");
    });
    await startRuntimeSession({
      sessionName: "main",
      prompt: { prompt: "launch", source: SOURCE, _resumeStashedMessages: resume },
      configModel: "sonnet",
      instanceId: "test",
      streamingSessions: new Map(),
      stashedMessages,
      safeEmit: async () => {},
      drainPendingStarts: () => {},
      crashRecovery: crashRecoveryStub,
    });
    expect(responses.map((item) => item.target)).toEqual([resume ? prior : SOURCE]);
    expect(stashedMessages.get("main")).toEqual([original]);
  });
});

describe("startRuntimeSession with an empty credential pool", () => {
  it("B24 resumes only the matching credential queue while preserving another owner under the same name", async () => {
    const own = {
      ...createQueuedRuntimeUserMessage({ prompt: "owned", source: SOURCE }),
      restoredFor: { sessionKey: SESSION_KEY, agentId: "main" },
    };
    const foreign = {
      ...createQueuedRuntimeUserMessage({ prompt: "foreign", source: SOURCE }),
      restoredFor: { sessionKey: "retired", agentId: "main" },
    };
    const otherAgent = {
      ...createQueuedRuntimeUserMessage({ prompt: "other", source: SOURCE }),
      restoredFor: { sessionKey: SESSION_KEY, agentId: "other" },
    };
    const stash = new Map<string, RuntimeUserMessage[]>([["main", [foreign, own, otherAgent]]]);
    let captured: RuntimeHostStreamingSession | undefined;
    const holds: string[] = [];
    spyOn(runtimeRequestBuilder, "buildRuntimeStartRequest").mockImplementation(async ({ streamingSession }) => {
      captured = streamingSession;
      throw new RuntimeCredentialUnavailableError({
        message: "unavailable",
        selection: { runtimeProvider: "claude", model: "sonnet", agentId: "main" },
        outage: { kind: "usage_limit" },
        now: Date.now(),
      });
    });
    await startRuntimeSession({
      sessionName: "main",
      prompt: { prompt: "owned", source: SOURCE, _resumeStashedMessages: true },
      configModel: "sonnet",
      instanceId: "test",
      streamingSessions: new Map(),
      stashedMessages: stash,
      safeEmit: async () => {},
      drainPendingStarts: () => {},
      holdForRuntimeCredential: ({ sessionName }) => {
        holds.push(sessionName);
        return true;
      },
      crashRecovery: crashRecoveryStub,
    });
    expect(holds).toEqual(["main"]);
    expect(stash.get("main")!.map((m) => m.pendingId)).toEqual([
      foreign.pendingId,
      own.pendingId,
      otherAgent.pendingId,
    ]);
    // Only the owned atom is held for this credential; the others keep their own state.
    expect(stash.get("main")!.map((m) => m.credentialHeld)).toEqual([undefined, true, undefined]);
    const session = captured!;
    expect(session.done).toBe(true);
    await createRuntimeMessageGenerator({ sessionName: "main", session, stashedMessages: stash }).next();
    expect(session.pendingMessages.map((m) => m.pendingId)).toEqual([own.pendingId]);
    expect(stash.get("main")).toEqual([foreign, otherAgent]);
  });

  it("B24 discards the old credential check when the name changes during the pool read", async () => {
    const dispatcher = new RuntimeSessionDispatcher({
      instanceId: "test",
      maxConcurrentSessions: 10,
      interactiveReservedSessions: 0,
      safeEmit: async () => {},
      notifyRuntimeRecoveryExhausted: async () => {},
      getConfigModel: () => "sonnet",
      crashRecovery: crashRecoveryStub,
      runtimeCredentialRecheckMs: 3_600_000,
      isRuntimeCredentialAvailable: async () => {
        renameSessionName(SESSION_KEY, "retired");
        getOrCreateSession("agent:main:replacement", "main", stateDir!, { name: "main" });
        return true;
      },
    });
    try {
      const start = spyOn(dispatcher, "startStreamingSession").mockResolvedValue(undefined);
      const held = {
        ...createQueuedRuntimeUserMessage({ prompt: "held", source: SOURCE }),
        restoredFor: { sessionKey: SESSION_KEY, agentId: "main" },
      };
      dispatcher.stashedMessages.set("main", [held]);
      dispatcher.credentialWaiter.arm("main", { runtimeProvider: "claude", model: "sonnet", agentId: "main" });
      expect(await dispatcher.credentialWaiter.check("main")).toBe("released");
      expect(start).not.toHaveBeenCalled();
      expect(dispatcher.stashedMessages.get("main")).toEqual([held]);
    } finally {
      dispatcher.stopPoolReclaimer();
    }
  });

  it.each(["handle", "key"] as const)(
    "B24 rejects a stale credential hold after replacement of the %s",
    async (mode) => {
      const streams: Parameters<typeof startRuntimeSession>[0]["streamingSessions"] = new Map();
      const prior = createQueuedRuntimeUserMessage({ prompt: "replacement" });
      const stash = new Map([["main", [prior]]]);
      const holds: string[] = [];
      spyOn(runtimeRequestBuilder, "buildRuntimeStartRequest").mockImplementation(async ({ streamingSession }) => {
        if (mode === "key") {
          renameSessionName(SESSION_KEY, "retired");
          getOrCreateSession("agent:main:replacement", "main", stateDir!, { name: "main" });
        } else streams.set("main", { ...streamingSession, pendingMessages: [prior] });
        throw new RuntimeCredentialUnavailableError({
          message: "unavailable",
          selection: { runtimeProvider: "claude", model: "sonnet", agentId: "main" },
          outage: { kind: "usage_limit" },
          now: Date.now(),
        });
      });
      await startRuntimeSession({
        sessionName: "main",
        prompt: { prompt: "original", source: SOURCE },
        configModel: "sonnet",
        instanceId: "test",
        streamingSessions: streams,
        stashedMessages: stash,
        safeEmit: async () => {},
        drainPendingStarts: () => {},
        holdForRuntimeCredential: ({ sessionName }) => {
          holds.push(sessionName);
          return true;
        },
        crashRecovery: crashRecoveryStub,
      });
      expect(holds).toEqual([]);
      expect(stash.get("main")).toEqual([prior]);
      if (mode === "handle") expect(streams.get("main")?.pendingMessages).toEqual([prior]);
    },
  );
  it("holds a message appended to the starting session's own queue (backoff hand-off, restart resume)", async () => {
    spyOn(runtimeRequestBuilder, "buildRuntimeStartRequest").mockImplementation(async (options) => {
      // What appendUniqueRuntimeMessages does for a live, not-done session while it starts.
      options.streamingSession.pendingMessages.push(
        createQueuedRuntimeUserMessage({ prompt: "arrived during start", source: SOURCE }),
      );
      throw new RuntimeCredentialUnavailableError({
        message: "No managed runtime credential could be resolved for provider claude model sonnet.",
        selection: { runtimeProvider: "claude", model: "sonnet", agentId: "main" },
        outage: { kind: "usage_limit" },
        now: Date.now(),
      });
    });
    const stashedMessages = new Map<string, RuntimeUserMessage[]>();
    const holds: string[] = [];
    await startRuntimeSession({
      sessionName: "main",
      prompt: { prompt: "launch", source: SOURCE },
      configModel: "sonnet",
      instanceId: "test",
      streamingSessions: new Map(),
      stashedMessages,
      safeEmit: async () => {},
      drainPendingStarts: () => {},
      holdForRuntimeCredential: ({ sessionName }) => {
        holds.push(sessionName);
        return true;
      },
      crashRecovery: crashRecoveryStub,
    });
    expect(holds).toEqual(["main"]);
    const held = (stashedMessages.get("main") ?? []).map((message) =>
      String(message.message.content).split("\n").at(-1),
    );
    expect(held).toEqual(["launch", "arrived during start"]);
    expect(String(responses.at(-1)?.response)).toContain("Sua mensagem está na fila por até 4 horas");
  });

  // The operator reading alone (their own direct chat) also reads why the start failed.
  it.each([true, false])(
    "adds the cause of a failed start only for the operator reading alone (%p)",
    async (operator) => {
      const cause = "No managed runtime credential could be resolved for provider claude model sonnet.";
      spyOn(runtimeRequestBuilder, "buildRuntimeStartRequest").mockImplementation(async () => {
        throw new RuntimeCredentialUnavailableError({
          message: cause,
          selection: { runtimeProvider: "claude", model: "sonnet", agentId: "main" },
          outage: { kind: "usage_limit" },
          now: Date.now(),
        });
      });
      await startRuntimeSession({
        sessionName: "main",
        prompt: { prompt: "launch", source: SOURCE, ...(operator ? { _operatorPrivateReader: true } : {}) },
        configModel: "sonnet",
        instanceId: "test",
        streamingSessions: new Map(),
        stashedMessages: new Map(),
        safeEmit: async () => {},
        drainPendingStarts: () => {},
        holdForRuntimeCredential: () => true,
        crashRecovery: crashRecoveryStub,
      });
      const notice = String(responses.at(-1)?.response);
      // What the person reads comes first, the wait notice included; the cause sits under it.
      const person = "⚠️ Sua mensagem está na fila por até 4 horas. Atingi o limite de uso do serviço de IA.";
      expect(notice).toBe(operator ? `${person}\nCausa: ${cause}` : person);
    },
  );
});

// The whole path, with the real dispatcher deciding who reads: the operator's own direct chat gets
// the cause of a failed start; a group the owner writes in and a client's direct chat get the
// sentence only (review N3 of #1225).
describe("who reads a failed start's cause, through the real dispatcher", () => {
  it.each([
    { name: "the operator's own direct chat", who: "owner", group: false, cause: true },
    { name: "a group the owner writes in", who: "owner", group: true, cause: false },
    { name: "a client's direct chat", who: "client", group: false, cause: false },
  ])("$name", async ({ who, group, cause }) => {
    exhaustedClaudeCredential();
    const owner = createContact({
      phone: "5511900000201",
      name: "Owner",
      tags: ["permission-owner"],
      status: "allowed",
    });
    const client = createContact({ phone: "5511900000202", name: "Client", status: "allowed" });
    // The owner is linked to the active login, as the Knowledge classifier requires.
    writeCachedActorBinding({
      contactId: owner.id,
      actorPrincipal: `contact:${owner.id}`,
      consoleUserId: "user_owner",
      orgId: "org_owner",
      installationId: "ins_owner",
    });
    const contactId = who === "owner" ? owner.id : client.id;
    const chatId = group ? "C0GROUPCHAT" : `D0${who.toUpperCase()}DM`;
    const dispatcher = new RuntimeSessionDispatcher({
      instanceId: "test",
      maxConcurrentSessions: 10,
      interactiveReservedSessions: 0,
      safeEmit: async () => {},
      notifyRuntimeRecoveryExhausted: async () => {},
      getConfigModel: () => "sonnet",
      crashRecovery: crashRecoveryStub,
      runtimeCredentialRecheckMs: 3_600_000,
    });

    await dispatcher.handlePromptImmediate("main", {
      prompt: "continua",
      source: { ...SOURCE, chatId, contactId },
      context: {
        channelId: "slack",
        channelName: "Slack",
        accountId: "ravi-slack",
        chatId,
        messageId: "1",
        senderId: contactId,
        isGroup: group,
        timestamp: 0,
        contactId,
      },
    });

    expect(responses).toHaveLength(1);
    const notice = String(responses[0]!.response);
    const [personLine, ...operatorLines] = notice.split("\n");
    expect(personLine).toContain("Atingi o limite de uso do serviço de IA.");
    expect(personLine).toContain("Sua mensagem está na fila por até 4 horas");
    if (cause) {
      expect(operatorLines).toHaveLength(1);
      expect(operatorLines[0]).toStartWith("Causa: No managed runtime credential could be resolved");
      // The operator reads which credential; nobody else does.
      expect(operatorLines[0]).toContain("claude-oauth-internal-label");
    } else {
      expect(operatorLines).toEqual([]);
      expect(notice).not.toContain("claude-oauth-internal-label");
    }
    dispatcher.stopPoolReclaimer();
  });
});

describe("inspectRuntimeCredentialPools", () => {
  it("counts a credential refused only for its allowlists as usable (the probe has no agent)", () => {
    createRuntimeCredential({
      id: "rcred_scoped_claude",
      label: "claude-main-only",
      runtimeProvider: "claude",
      agentAllowlist: ["main"],
      bindings: [
        {
          sourceKind: "env",
          targetKind: "env",
          targetName: "CLAUDE_CODE_OAUTH_TOKEN",
          secretRef: "env:RAVI_TEST_SCOPED_CLAUDE_TOKEN",
          sourceHint: "RAVI_TEST_SCOPED_CLAUDE_TOKEN",
          sensitive: true,
          remoteForward: false,
        },
      ],
    });
    const [pool] = inspectRuntimeCredentialPools();
    expect(pool).toMatchObject({ runtimeProvider: "claude", total: 1, usable: 1, rejected: [] });
    expect(pool!.outage).toBeUndefined();
  });

  it("reports the outage when every usable credential failed", () => {
    exhaustedClaudeCredential();
    const [pool] = inspectRuntimeCredentialPools();
    expect(pool).toMatchObject({ runtimeProvider: "claude", total: 1, usable: 0 });
    expect(pool!.outage?.kind).toBe("usage_limit");
  });
});

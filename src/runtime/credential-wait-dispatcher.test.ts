import {
  claimSlackThreadCreation,
  createSlackThreadLifecycle,
  markSlackThreadRootDelivered,
} from "../channels/slack/thread-lifecycle-store.js";
import { slackReviewThreadStart, slackThreadRequestIdForKey } from "../channels/slack/thread-request-identity.js";
import { beginQuotaEpisode, quotaEpisode, heldQuotaNotice } from "./credential-episode.js";
import * as hostLoop from "./host-event-loop.js";
import * as providerRegistry from "./provider-registry.js";
import { dbCreateContext } from "../router/router-db.js";
import { createApprovalRequest } from "../approval/store.js";
import { SessionPromptPublishTimeoutError } from "../omni/session-stream.js";
import * as modelBrokerPlanning from "./model-broker-planning.js";
import { RuntimePromptSubscription } from "./prompt-subscription.js";
import * as traceEvents from "../session-trace/runtime-trace.js";
import * as liveState from "./live-state.js";
import { markDebounceAttempt, pruneDebounceReceipts, releaseDebounce, stageDebounce } from "./debounce-store.js";
import { applyWorkControl } from "./work-pause.js";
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
import * as historyStore from "../db.js";
import {
  ensureLocalInboxSchema,
  findLocalInboxItemByDedupeKey,
  listLocalInboxItems,
  markLocalInboxItem,
  recordLocalInboxSystemEvent,
} from "../inbox/local-db.js";
import { bootstrapBinding, CancelledBootstrapInput, type RuntimeLaunchPrompt } from "./message-types.js";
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
import {
  closeSessionStore,
  deleteSession,
  getOrCreateSession,
  getSession,
  renameSessionName,
  updateSessionRuntimeProviderOverride,
} from "../router/sessions.js";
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
  prepareRuntimeInterruptSuccessor,
} from "./delivery-queue.js";
import { getRuntimeLiveState } from "./live-state.js";
import { RETAINED_REQUEST_TTL_MS } from "./retained-request-expiry.js";
import type { RuntimeHostStreamingSession, RuntimeUserMessage } from "./host-session.js";
import * as runtimeRequestBuilder from "./runtime-request-builder.js";
import { RuntimeSessionDispatcher } from "./session-dispatcher.js";
import * as sessionLauncher from "./session-launcher.js";
import { startRuntimeSession } from "./session-launcher.js";
import { RuntimePlanningFailure, RuntimeStartCapacityError } from "./start-admission.js";

const crashRecoveryStub = { acceptingDeliveries: true } as unknown as RuntimeCrashRecoveryCoordinator;
const SESSION_KEY = "agent:main:main";
const SOURCE = { channel: "slack", accountId: "ravi-slack", chatId: "C0CREDWAIT" };

let stateDir: string | null = null;
let responses: Array<Record<string, unknown>>;
let runtimeEvents: Array<Record<string, unknown>>;

function useDispatcherState() {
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
}

describe("failure notices across runtime owners", () => {
  useDispatcherState();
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
  useDispatcherState();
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

    expect(dispatcher.stashedMessages.get("main")?.[0]?.queueOwner).toEqual({
      sessionKey: SESSION_KEY,
      createdAt: getSession(SESSION_KEY)!.createdAt,
      agentId: "main",
      executorId: "main",
    });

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

  for (const reason of ["expired", "obsolete"] as const) {
    it(`never spends the failed review's retry on its successor after the PR read — ${reason}`, async () => {
      const f = await heldReviewCase();
      const dispatcher = f.dispatcher;
      try {
        dispatcher.credentialWaiter.cancel("main");
        const next = createQueuedRuntimeUserMessage({ prompt: "independent", source: SOURCE });
        dispatcher.stashedMessages.set("main", [f.first, next]);
        dispatcher["capacityBlockedRestarts"].set("main", undefined);
        f.state.now = f.deadline - 1;
        f.start.mockRejectedValueOnce(new Error("planning failed before registration"));
        dispatcher.drainPendingStarts();
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(dispatcher["capacityBlockedRestarts"].get("main")).toBe(f.first);
        f.state.onRead = async () => {
          if (reason === "expired") f.state.now = f.deadline;
          else f.state.head = "f".repeat(40);
        };
        dispatcher.drainPendingStarts();
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(f.readPull).toHaveBeenCalledTimes(2);
        expect(f.ended()).toMatchObject([{ status: reason }]);
        expect(f.start).toHaveBeenCalledTimes(1);
        expect(dispatcher.stashedMessages.get("main")).toEqual([next]);
        expect(dispatcher.credentialWaiter.has("main")).toBe(false);
        expect(dispatcher["capacityBlockedRestarts"].has("main")).toBe(false);
        await dispatcher["restartStashedSession"]("main", "runtime_credential_quota_exhausted");
        expect(f.start).toHaveBeenCalledTimes(2);
      } finally {
        dispatcher.stopPoolReclaimer();
      }
    });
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
        ...buildDaemonRestartResumePrompt({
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
      ...buildDaemonRestartResumePrompt({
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
      const wake = buildDaemonRestartResumePrompt({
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
      const wake = buildDaemonRestartResumePrompt({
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
    const wake = buildDaemonRestartResumePrompt({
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
      sessionCreatedAt: getSession(SESSION_KEY)!.createdAt,
      sessionAgentId: getSession(SESSION_KEY)!.agentId,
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
        ...buildDaemonRestartResumePrompt({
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
              publish: async (_name, payload, options) => {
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
                  await second.handlePrompt("main", payload);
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
        for (const payload of published) await second.handlePrompt("main", payload);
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
      const wake = buildDaemonRestartResumePrompt({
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
        const wake = buildDaemonRestartResumePrompt({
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
          const wake = buildDaemonRestartResumePrompt({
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
  useDispatcherState();
  it("abandons a prepared request if the original name moves before provider start", async () => {
    // Historical comparison trees predate both host-only markers.
    const { recoveryTarget } = await import("./message-types.js");
    const { RecoveryTargetChanged } = await import("./start-admission.js");
    const { drainReleasedWork } = await import("./work-pause.js");
    const original = getOrCreateSession(SESSION_KEY, "main", stateDir!, { name: "main" });
    const streamingSessions = new Map<string, RuntimeHostStreamingSession>();
    const queued = () =>
      getDb()
        .query(`SELECT session_key, session_created_at, state, admitted, json_extract(payload, '$.prompt') AS text
        FROM work_pause_inputs`)
        .all();
    const drain = mock(() => ({ handles: streamingSessions.size, rows: queued() }));
    const started = mock((): never => {
      throw new Error("unexpected provider start");
    });
    const build = spyOn(runtimeRequestBuilder, "buildRuntimeStartRequest").mockImplementation(async (options) => {
      spyOn(options.runtimeProvider, "startSession").mockImplementation(started);
      // The first delivery still has a transport owner. Only the already
      // accepted successor needs a new owner when preparation is abandoned.
      options.streamingSession.pendingMessages.push(
        createQueuedRuntimeUserMessage({
          prompt: "accepted successor",
          [recoveryTarget]: { sessionKey: SESSION_KEY, createdAt: original.createdAt },
        }),
      );
      renameSessionName(SESSION_KEY, "moved");
      getOrCreateSession("agent:main:other", "main", stateDir!, { name: "main" });
      return { runtimeRequest: {} } as never;
    });
    await expect(
      startRuntimeSession({
        sessionName: "main",
        prompt: {
          prompt: "only original",
          [recoveryTarget]: { sessionKey: SESSION_KEY, createdAt: original.createdAt },
        },
        configModel: "sonnet",
        instanceId: "test",
        streamingSessions,
        stashedMessages: new Map(),
        safeEmit: async () => {},
        drainPendingStarts: drain,
        crashRecovery: crashRecoveryStub,
      }),
    ).rejects.toBeInstanceOf(RecoveryTargetChanged);
    expect(build).toHaveBeenCalledTimes(1);
    expect(started).not.toHaveBeenCalled();
    expect(streamingSessions.size).toBe(0);
    expect(drain).toHaveBeenCalledTimes(1);
    const waiting = {
      session_key: SESSION_KEY,
      session_created_at: original.createdAt,
      state: "waiting",
      admitted: 1,
      text: "accepted successor",
    };
    expect(drain.mock.results[0]?.value).toEqual({ handles: 0, rows: [waiting] });
    closeSessionStore();
    closeRouterDb();
    expect(queued()).toEqual([waiting]);
    const deliver = mock(
      async (_name: string, _prompt: RuntimeLaunchPrompt, _admitted: boolean, _key: string, _createdAt: number) => {},
    );
    await drainReleasedWork(deliver);
    await drainReleasedWork(deliver);
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(deliver).toHaveBeenCalledWith(
      "moved",
      expect.objectContaining({ prompt: "accepted successor" }),
      true,
      SESSION_KEY,
      original.createdAt,
    );
    expect(queued()).toEqual([{ ...waiting, state: "accepted" }]);
  });

  it("does not announce registration when broker preflight fails", async () => {
    const registered = mock(() => {});
    const streamingSessions = new Map<string, RuntimeHostStreamingSession>();
    await expect(
      startRuntimeSession({
        sessionName: "main",
        prompt: { prompt: "launch", source: SOURCE, _modelBrokerTurnId: "invalidated-route" },
        configModel: "sonnet",
        instanceId: "test",
        streamingSessions,
        onRuntimeRegistered: registered,
        stashedMessages: new Map(),
        safeEmit: async () => {},
        drainPendingStarts: () => {},
        crashRecovery: crashRecoveryStub,
      }),
    ).rejects.toThrow("preflight identity is no longer valid");
    expect(registered).not.toHaveBeenCalled();
    expect(streamingSessions.has("main")).toBe(false);
  });

  it.each([false, true])("notifies only the originals owned by the failed start (resume=%p)", async (resume) => {
    const prior = { ...SOURCE, threadId: "retained" };
    const original = createQueuedRuntimeUserMessage({ prompt: "earlier", source: prior });
    const stashedMessages = new Map([["main", [original]]]);
    const streamingSessions = new Map<string, RuntimeHostStreamingSession>();
    const stages: string[] = [];
    spyOn(runtimeRequestBuilder, "buildRuntimeStartRequest").mockImplementation(async () => {
      stages.push("build");
      throw new Error("HTTP 503 Service unavailable");
    });
    await startRuntimeSession({
      sessionName: "main",
      prompt: { prompt: "launch", source: SOURCE, _resumeStashedMessages: resume },
      configModel: "sonnet",
      instanceId: "test",
      streamingSessions,
      onRuntimeRegistered: () => {
        stages.push(streamingSessions.has("main") ? "registered" : "premature");
      },
      stashedMessages,
      safeEmit: async () => {},
      drainPendingStarts: () => {},
      crashRecovery: crashRecoveryStub,
    });
    expect(stages).toEqual(["registered", "build"]);
    expect(responses.map((item) => item.target)).toEqual([resume ? prior : SOURCE]);
    expect(stashedMessages.get("main")).toEqual([original]);
  });
});

describe("startRuntimeSession with an empty credential pool", () => {
  useDispatcherState();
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
  useDispatcherState();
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
  useDispatcherState();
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

// Exercise the same two inputs as the launcher: a main prompt and the actual
// queue drained by the generator. No adapter is started.
async function deliveredText(
  {
    sessionName,
    prompt,
    stashedMessages,
    beforeStashPull,
  }: Pick<launcher.StartRuntimeSessionOptions, "sessionName" | "prompt" | "stashedMessages" | "beforeStashPull">,
  sessionKey = SESSION_KEY,
) {
  const session: RuntimeHostStreamingSession = {
    sessionKey,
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
  const generator = createRuntimeMessageGenerator({
    sessionName,
    session,
    stashedMessages,
    beforeStashPull: () => {
      beforeStashPull?.();
      left = session.pendingMessages.length + (stashedMessages.get(sessionName)?.length ?? 0);
    },
  });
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

describe("recovery admission under contention", () => {
  useDispatcherState();
  it("keeps a paused input accepted even if its journal fails", async () => {
    const dispatcher = dispatcherForRecovery();
    const journal = mock(() => {
      throw new Error("journal unavailable");
    });
    const control = mock(() => {});
    const session = { sessionKey: SESSION_KEY, queryHandle: { control } } as unknown as RuntimeHostStreamingSession;
    try {
      applyWorkControl(SESSION_KEY, "owner", "hold", "!pause");
      expect(
        await dispatcher["tryNativeRuntimeSteer"](
          "main",
          session,
          { prompt: "held" },
          "after_tool",
          SESSION_KEY,
          journal,
        ),
      ).toBe("accepted");
      expect(journal).toHaveBeenCalledTimes(1);
      expect(control).not.toHaveBeenCalled();
      expect(getDb().query("SELECT state FROM work_pause_inputs").all()).toEqual([{ state: "waiting" }]);
    } finally {
      dispatcher.shutdownAll();
    }
  });

  it("erases uncertain text at 24 hours without making the receipt replayable", () => {
    stageDebounce(SESSION_KEY, "waiting", { prompt: "pending" });
    stageDebounce(SESSION_KEY, "unknown", { prompt: "private" });
    markDebounceAttempt(["unknown"], true, "main");
    const now = Date.now();
    getDb().query("UPDATE runtime_debounce_inputs SET updated_at=?").run(now);
    const clock = spyOn(Date, "now").mockReturnValue(now + 86_400_000 - 1);
    try {
      pruneDebounceReceipts();
      expect(getDb().query("SELECT COUNT(payload) AS n FROM runtime_debounce_inputs").get()).toEqual({ n: 2 });
      clock.mockReturnValue(now + 86_400_000);
      pruneDebounceReceipts();
      releaseDebounce();
      expect(getDb().query("SELECT receipt,state,payload FROM runtime_debounce_inputs").all()).toEqual([
        { receipt: "unknown", state: "attempting", payload: null },
      ]);
      expect(getDb().query("SELECT receipt FROM work_pause_inputs").all()).toEqual([{ receipt: "waiting" }]);
    } finally {
      clock.mockRestore();
    }
  });

  it("recovers a real broker planning rejection exactly once after debounce", async () => {
    const dispatcher = dispatcherForRecovery();
    const launch = spyOn(dispatcher, "startStreamingSession").mockResolvedValue();
    const failure = new Error("broker unavailable");
    const plan = spyOn(modelBrokerPlanning, "planRuntimeModelBrokerRoute").mockResolvedValue(undefined);
    const sub = new RuntimePromptSubscription({
      isRunning: () => true,
      canAcceptPrompt: () => true,
      getStreamingSessionCount: () => dispatcher.streamingSessions.size,
      markConsumerReady: () => {},
      handlePrompt: (name, prompt, receipt, supplement, defer) =>
        dispatcher.handlePrompt(name, receipt ? { ...prompt, _workReceipt: receipt } : prompt, supplement, defer),
    });
    const input: RuntimeLaunchPrompt = {
      prompt: "pending text",
      source: { ...SOURCE, actorType: "contact", contactId: "person" },
      deliveryBarrier: "after_tool",
    };
    const msg = { info: { streamSequence: 17 }, ack: mock(() => {}), nak: mock(() => {}), working: mock(() => {}) };
    const send = async () => {
      sub["schedulePromptDispatch"]("main", structuredClone(input), msg as never);
      await sub["sessionDispatchTails"].get("main");
    };
    try {
      configStore.getConfig().agents.main!.debounceMs = 90000;
      dispatcher.streamingSessions.set("main", {
        sessionKey: SESSION_KEY,
        agentId: "main",
        turnActive: true,
        done: false,
        lastActivity: Date.now(),
        currentSource: input.source,
        queryHandle: { provider: "claude", concurrentInputStrategy: "native_steer", control: mock(() => {}) },
        pendingMessages: [],
        currentCrashRecoveryAttemptId: "active",
      } as unknown as RuntimeHostStreamingSession);
      await send();
      expect(dispatcher.debounceStates.has("main")).toBe(true);
      expect(plan).not.toHaveBeenCalled();
      // Observe the transition inside the transaction, before reject transfers ownership.
      getDb().exec(`CREATE TEMP TABLE transitions(state TEXT);
        CREATE TEMP TRIGGER track_attempt AFTER UPDATE OF state ON runtime_debounce_inputs
        BEGIN INSERT INTO transitions VALUES(NEW.state); END`);
      plan.mockRejectedValueOnce(failure);
      await dispatcher.flushDebounce("main");
      expect(plan).toHaveBeenCalledTimes(1);
      expect(getDb().query("SELECT state FROM transitions ORDER BY rowid").all()).toEqual([
        { state: "attempting" },
        { state: "waiting" },
      ]);
      expect(msg.nak).toHaveBeenCalledTimes(1);
      expect(msg.ack).not.toHaveBeenCalled();
      expect(launch).not.toHaveBeenCalled();
      dispatcher.streamingSessions.clear();
      expect(getDb().query("SELECT state,admitted FROM work_pause_inputs").all()).toEqual([
        { state: "waiting", admitted: 0 },
      ]);
      releaseDebounce();
      await sub["drainReleased"]();
      await send();
      releaseDebounce();
      await sub["drainReleased"]();
      expect(msg.ack).toHaveBeenCalledTimes(1);
      expect(launch).toHaveBeenCalledTimes(1);
      expect(launch.mock.calls[0]![1].prompt).toContain(input.prompt);
      expect(getDb().query("SELECT state FROM work_pause_inputs").all()).toEqual([{ state: "accepted" }]);
    } finally {
      dispatcher.streamingSessions.clear();
      dispatcher.shutdownAll();
    }
  });

  it("preserves the original broker error without a transport receipt", async () => {
    const dispatcher = dispatcherForRecovery();
    const failure = new Error("broker unavailable");
    const plan = spyOn(modelBrokerPlanning, "planRuntimeModelBrokerRoute").mockRejectedValueOnce(failure);
    try {
      const result = await dispatcher.handlePrompt("main", { prompt: "direct" }).catch((error: unknown) => error);
      expect(result instanceof Error && result.name).toBe("Error");
      expect(result).toBe(failure);
      expect(plan).toHaveBeenCalledTimes(1);
    } finally {
      dispatcher.shutdownAll();
    }
  });

  it("readmits released debounce inputs once and rechecks thread.created before a bootstrap", async () => {
    const name = "review-child";
    const providerThreadId = "1713000000.000100";
    const childSessionKey = `${SESSION_KEY}:thread:${providerThreadId}`;
    getOrCreateSession(childSessionKey, "main", stateDir!, { name });
    const sha = "a".repeat(40);
    const requestId = slackThreadRequestIdForKey(SESSION_KEY, reviewThreadKey({ repo: "filipexyz/ravi", pr: 42, sha }));
    const initialPrompt = `Revisão independente: filipexyz/ravi #42 @ aaaaaaa\n- SHA a revisar: ${sha}`;
    const metadata = {
      eventType: "thread.created",
      requestId,
      parentSessionKey: SESSION_KEY,
      childSessionKey,
      providerThreadId,
    };
    const ordinary = { prompt: "ordinary", source: SOURCE };
    const unbound = { prompt: "metadata only", source: SOURCE, _slackThreadLifecycle: metadata };
    const bootstrap: RuntimeLaunchPrompt = {
      prompt: `[System] Execute: [from: main] ${initialPrompt}`,
      source: { ...SOURCE, actorAgentId: "main" },
      _turnOrigin: buildChannelTurnOrigin("session.bootstrap", { type: "agent", id: "main" }),
      _slackThreadLifecycle: metadata,
    };
    configStore.getConfig().agents.main!.debounceMs = 90_000;
    const delivered: string[] = [];
    const host = () => {
      const dispatcher = dispatcherForRecovery();
      dispatcher.streamingSessions.set(name, { sessionKey: childSessionKey } as RuntimeHostStreamingSession);
      spyOn(dispatcher, "handlePromptImmediate").mockImplementation(async (_, prompt) => {
        delivered.push(prompt.prompt);
      });
      const sub = new RuntimePromptSubscription({
        isRunning: () => true,
        canAcceptPrompt: () => true,
        getStreamingSessionCount: () => 1,
        markConsumerReady: () => {},
        handlePrompt: (session, prompt, receipt, supplement, defer) =>
          dispatcher.handlePrompt(session, receipt ? { ...prompt, _workReceipt: receipt } : prompt, supplement, defer),
      });
      return {
        dispatcher,
        drain: () => sub["drainReleased"](),
        async send(prompt: RuntimeLaunchPrompt, streamSequence: number) {
          const ack = mock(() => {});
          const msg = { info: { streamSequence }, ack, nak: mock(() => {}), working: mock(() => {}) };
          sub["schedulePromptDispatch"](name, structuredClone(prompt), msg as never);
          await sub["sessionDispatchTails"].get(name);
          return ack;
        },
        stop() {
          dispatcher.streamingSessions.clear();
          dispatcher.shutdownAll();
        },
      };
    };
    const live = host();
    try {
      expect(await live.send(ordinary, 1)).not.toHaveBeenCalled();
      expect(await live.send(unbound, 2)).not.toHaveBeenCalled();
      expect(live.dispatcher.debounceStates.get(name)?.messages).toHaveLength(2);
      expect(delivered).toEqual([]);
      for (const state of live.dispatcher.debounceStates.values()) clearTimeout(state.timer);
      closeSessionStore();
      closeRouterDb();
      releaseDebounce();
    } finally {
      live.stop();
    }

    // The request did not identify a review at intake. It does now.
    createSlackThreadLifecycle({
      requestId,
      initialPrompt,
      parentSessionKey: SESSION_KEY,
      parentSessionName: "main",
      accountId: "test",
      instanceId: "test",
      platformChatId: "D123",
    });
    markSlackThreadRootDelivered({ requestId, providerThreadId });
    expect(claimSlackThreadCreation({ requestId })?.status).toBe("starting");
    const next = host();
    try {
      await next.drain();
      expect(delivered).toEqual(["ordinary"]);
      expect(next.dispatcher.debounceStates.size).toBe(0);
      expect(getDb().query("SELECT admitted,state FROM work_pause_inputs ORDER BY rowid").all()).toEqual([
        { admitted: 0, state: "accepted" },
        { admitted: 0, state: "claimed" },
      ]);
      // A refused identity cannot consume the real bootstrap's one claim.
      expect(await next.send(bootstrap, 3)).toHaveBeenCalledTimes(1);
      expect(await next.send(bootstrap, 4)).toHaveBeenCalledTimes(1);
      expect(await next.send(ordinary, 1)).toHaveBeenCalledTimes(1);
      expect(await next.send(unbound, 2)).toHaveBeenCalledTimes(1);
      await next.drain();
      expect(next.dispatcher.debounceStates.size).toBe(0);
      expect(delivered).toEqual(["ordinary", bootstrap.prompt]);
    } finally {
      next.stop();
    }
  });

  it("stages live bot input before ACK and releases it on the next bot boot", async () => {
    const { RaviBot } = await import("../bot.js");
    const { logger } = await import("../utils/logger.js");
    spyOn(logger, "setLevel").mockImplementation(() => {});
    configStore.getConfig().agents.main!.debounceMs = 90_000;
    const makeBot = () =>
      new RaviBot({
        config: { apiKey: "", model: "test-model", logLevel: "error" },
        onFatalRuntimeError: mock(() => {}),
      });
    const original = makeBot();
    const dispatcher = original["sessionDispatcher"];
    const intake = original["promptSubscription"];
    const immediate = spyOn(dispatcher, "handlePromptImmediate").mockResolvedValue();
    const msg = { info: { streamSequence: 42 }, ack: mock(() => {}), nak: mock(() => {}), working: mock(() => {}) };
    original["running"] = true;
    spyOn(original["crashRecovery"], "admitDelivery").mockReturnValue(true);
    dispatcher.streamingSessions.set("main", { sessionKey: SESSION_KEY } as RuntimeHostStreamingSession);
    try {
      intake["schedulePromptDispatch"]("main", { prompt: "survives host loss", source: SOURCE }, msg as never);
      await intake["sessionDispatchTails"].get("main");
      expect(immediate).not.toHaveBeenCalled();
      expect(msg.ack).not.toHaveBeenCalled();
      expect(msg.nak).not.toHaveBeenCalled();
      expect(getDb().query("SELECT session_key,state FROM runtime_debounce_inputs").all()).toEqual([
        { session_key: SESSION_KEY, state: "waiting" },
      ]);
      // Model a lost host without a graceful flush. Only the new bot owns recovery.
      original["running"] = false;
      for (const state of dispatcher.debounceStates.values()) clearTimeout(state.timer);
      const next = makeBot();
      const sub = next["promptSubscription"];
      spyOn(sub, "subscribe").mockImplementation(() => {});
      spyOn(sub, "startHealthCheck").mockImplementation(() => {});
      spyOn(next["hostSubscriptions"], "startAll").mockImplementation(() => {});
      spyOn(next["sessionDispatcher"], "startPoolReclaimer").mockImplementation(() => {});
      try {
        await next.start();
        expect(getDb().query("SELECT session_key,state,admitted FROM work_pause_inputs").all()).toEqual([
          { session_key: SESSION_KEY, state: "waiting", admitted: 0 },
        ]);
        const deliver = spyOn(next["sessionDispatcher"], "handlePromptImmediate").mockResolvedValue();
        await sub["drainReleased"]();
        await sub["drainReleased"]();
        expect(deliver.mock.calls.map(([name, prompt]) => [name, prompt.prompt])).toEqual([
          ["main", "survives host loss"],
        ]);
      } finally {
        await next.stop();
      }
    } finally {
      dispatcher.streamingSessions.clear();
      dispatcher.shutdownAll();
    }
  });

  for (const wait of [1, 2]) {
    for (const resume of ["auto", "manual"]) {
      for (const change of ["free", "full", "recreate", "after save", "pause"]) {
        it(`binds live capacity retry — ${wait} — ${resume} — ${change}`, async () => {
          const dispatcher = dispatcherForRecovery({ maxConcurrentSessions: 1, interactiveReservedSessions: 0 });
          const original = getOrCreateSession(SESSION_KEY, "main", stateDir!, { name: "main" });
          const launch = spyOn(launcher, "startRuntimeSession").mockResolvedValue();
          spyOn(modelBrokerPlanning, "planRuntimeModelBrokerRoute").mockResolvedValue(undefined);
          const msg = {
            info: { streamSequence: 19 },
            ack: mock(() => {}),
            nak: mock(() => {}),
            working: mock(() => {}),
          };
          const input = { prompt: "only for original" };
          const sub = new RuntimePromptSubscription({
            isRunning: () => true,
            canAcceptPrompt: () => true,
            getStreamingSessionCount: () => dispatcher.streamingSessions.size,
            markConsumerReady: () => {},
            startCapacityRetryDelaysMs: [1, 1],
            handlePrompt: (name, prompt, receipt, supplement, defer) =>
              dispatcher.handlePrompt(name, { ...prompt, _workReceipt: receipt }, supplement, defer),
          });
          const send = async () => {
            sub["schedulePromptDispatch"]("main", input, msg as never);
            await sub["sessionDispatchTails"].get("main");
          };
          const move = () => {
            if (change === "recreate") {
              expect(deleteSession(SESSION_KEY)).toBeTrue();
              getOrCreateSession(SESSION_KEY, "main", stateDir!, { name: "main" });
              return;
            }
            renameSessionName(SESSION_KEY, "moved");
            getOrCreateSession("agent:main:replacement", "main", stateDir!, { name: "main" });
          };
          const retries: number[] = [];
          spyOn(nats, "emit").mockImplementation(async (_topic: string, data: Record<string, unknown>) => {
            if (data.type !== "dispatch.start_retry") return;
            retries.push(Number(data.attempt));
            if (data.attempt !== wait || change === "after save") return;
            move();
            if (change === "free") dispatcher.streamingSessions.clear();
            if (change === "pause") applyWorkControl("agent:main:replacement", "owner", "p", "!pause");
          });
          try {
            dispatcher.streamingSessions.set("busy", {
              turnActive: true,
              pendingMessages: [],
              lastActivity: Date.now(),
              agentId: "main",
              queryHandle: { provider: "codex" },
            } as unknown as RuntimeHostStreamingSession);
            await send();
            expect(retries).toContain(wait);
            if (change === "after save") move();
            expect(launch).not.toHaveBeenCalled();
            const items = listLocalInboxItems().filter((i) => i.sourceType === "runtime_start_rejected");
            expect(items).toHaveLength(1);
            const item = items[0]!;
            expect(item.metadata.sessionKey).toBe(SESSION_KEY);
            expect(item.metadata.sessionCreatedAt).toBe(original.createdAt);
            expect(msg.ack).toHaveBeenCalledTimes(1);
            dispatcher.streamingSessions.clear();
            await send();
            expect(msg.ack).toHaveBeenCalledTimes(2);
            expect(launch).not.toHaveBeenCalled();
            if (resume === "manual") {
              const { SessionRetainedCommands } = await import("../cli/commands/sessions-retained.js");
              const { runWithContext } = await import("../cli/context.js");
              const publishSessionPrompt = mock(async () => {});
              const cmd = new SessionRetainedCommands({ publishSessionPrompt });
              const result = await runWithContext({}, () => cmd.resume(item.id, true, true, true)).catch((e) => e.code);
              if (change === "recreate") expect(result).toBe("RETAINED_START_INVALID");
              else expect(result).toMatchObject({ ok: true, sessionName: "moved" });
              expect(publishSessionPrompt).not.toHaveBeenCalled();
            }
            for (let i = 0; i < 2; i++) {
              await sub.resumeRetainedStarts();
              await sub["drainReleased"]();
            }
            await send();
            expect(launch.mock.calls.map(([opts]) => opts.sessionName)).toEqual(change === "recreate" ? [] : ["moved"]);
            if (change !== "recreate") expect(launch.mock.calls[0]![0].prompt.prompt).toContain(input.prompt);
          } finally {
            dispatcher.streamingSessions.clear();
            dispatcher.shutdownAll();
          }
        });
      }
    }
  }

  function liveIntake(dispatcher: RuntimeSessionDispatcher) {
    const sub = new RuntimePromptSubscription({
      isRunning: () => true,
      canAcceptPrompt: () => true,
      getStreamingSessionCount: () => dispatcher.streamingSessions.size,
      stopPausedWork: (keys) => dispatcher.stopPausedWork(keys),
      retryPausedSuccessors: () => dispatcher.retryPausedSuccessors(),
      markConsumerReady: () => {},
      startCapacityRetryDelaysMs: [],
      handlePrompt: (name, prompt, receipt, supplement, defer) =>
        dispatcher.handlePrompt(name, receipt ? { ...prompt, _workReceipt: receipt } : prompt, supplement, defer),
    });
    const msg = {
      subject: "session.main.prompt",
      info: { streamSequence: 72 },
      ack: mock(() => {}),
      nak: mock(() => {}),
      working: mock(() => {}),
    };
    const send = async (prompt: RuntimeLaunchPrompt, name = "main") => {
      sub["schedulePromptDispatch"](name, structuredClone(prompt), msg as never);
      await sub["sessionDispatchTails"].get(name);
    };
    return { sub, send, msg };
  }

  function changeOwner(change: string) {
    if (change === "stable") return;
    if (change === "recreate") {
      expect(deleteSession(SESSION_KEY)).toBeTrue();
      getOrCreateSession(SESSION_KEY, "main", stateDir!, { name: "main" });
      // Make the control deterministic even within a single clock tick.
      getDb().query("UPDATE sessions SET created_at=created_at+1000 WHERE session_key=?").run(SESSION_KEY);
      return;
    }
    renameSessionName(SESSION_KEY, "moved");
    if (change !== "vacant") getOrCreateSession("agent:main:other", "main", stateDir!, { name: "main" });
  }

  for (const change of ["stable", "vacant", "reuse", "recreate"]) {
    for (const when of ["during", "after"]) {
      it(`B9 direct redelivery — ${change} — ${when}`, async () => {
        const dispatcher = dispatcherForRecovery();
        const { sub, send, msg } = liveIntake(dispatcher);
        const input = { prompt: "only-original" };
        const launch = spyOn(launcher, "startRuntimeSession").mockResolvedValue();
        let down = true;
        let first = true;
        spyOn(modelBrokerPlanning, "planRuntimeModelBrokerRoute").mockImplementation(async () => {
          if (first && when === "during") changeOwner(change);
          first = false;
          if (down) throw new Error("broker offline");
          return undefined;
        });
        try {
          await send(input);
          if (when === "after") changeOwner(change);
          // There may never be another transport delivery. The first failure
          // must already have an owner that survives stream expiry.
          const saved = listLocalInboxItems().filter((item) => item.sourceType === "runtime_start_rejected");
          expect(saved).toHaveLength(1);
          expect(saved[0]!.metadata.sessionKey).toBe(SESSION_KEY);
          expect(msg.ack).toHaveBeenCalledTimes(1);
          expect(msg.nak).not.toHaveBeenCalled();
          closeSessionStore();
          closeRouterDb();
          await send(input);
          const later = Date.now() + 65_000;
          const clock = spyOn(Date, "now").mockReturnValue(later);
          try {
            await sub.resumeRetainedStarts();
            expect(launch).not.toHaveBeenCalled();
            if (change !== "recreate")
              expect(listLocalInboxItems().find((row) => row.id === saved[0]!.id)?.status).toBe("open");
          } finally {
            clock.mockRestore();
          }
          down = false;
          await sub.resumeRetainedStarts();
          await sub.resumeRetainedStarts();
          await send(input);
          expect(msg.ack).toHaveBeenCalledTimes(3);
          expect(
            launch.mock.calls.map(([o]) => [
              o.sessionName,
              o.prompt.prompt.includes(input.prompt) ? input.prompt : "missing",
            ]),
          ).toEqual(change === "recreate" ? [] : [[change === "stable" ? "main" : "moved", input.prompt]]);
        } finally {
          dispatcher.shutdownAll();
        }
      });
    }
  }

  for (const change of ["stable", "reuse", "recreate"]) {
    for (const order of ["replacement first", "original first"]) {
      it(`B10 notes after failed plan — ${change} — ${order}`, async () => {
        const dispatcher = dispatcherForRecovery();
        const { sub } = liveIntake(dispatcher);
        const plan = spyOn(modelBrokerPlanning, "planRuntimeModelBrokerRoute").mockResolvedValue(undefined);
        const observed: string[] = [];
        spyOn(dispatcher, "startStreamingSession").mockImplementation(async (name, prompt) => {
          for (const word of (prompt._runtimePrompt ?? prompt.prompt).match(
            /alpha-note|beta-note|carrier-A|replacement-B/g,
          ) ?? [])
            observed.push(name + "/" + word);
        });
        try {
          for (const prompt of ["alpha-note", "beta-note"])
            await dispatcher.handlePrompt("main", { prompt, _skipTurn: true });
          stageDebounce(SESSION_KEY, "restore-before-rename", { prompt: "carrier-A" });
          releaseDebounce();
          plan.mockRejectedValueOnce(new Error("offline"));
          await sub["drainReleased"]();
          expect(observed).toEqual([]);
          changeOwner(change);
          const replacement = () => dispatcher.handlePrompt("main", { prompt: "replacement-B" });
          if (order === "replacement first" && change !== "stable") await replacement();
          await sub["drainReleased"]();
          await sub["drainReleased"]();
          if (order === "original first" && change !== "stable") await replacement();
          const name = change === "stable" ? "main" : "moved";
          const expected =
            change === "recreate" ? [] : [name + "/alpha-note", name + "/beta-note", name + "/carrier-A"];
          if (change !== "stable") {
            if (order === "replacement first") expected.unshift("main/replacement-B");
            else expected.push("main/replacement-B");
          }
          expect(observed).toEqual(expected);
        } finally {
          dispatcher.shutdownAll();
        }
      });
    }
  }

  for (const change of ["stable", "reuse before", "reuse after", "recreate", "during check"]) {
    it(`B11 login recovery — ${change}`, async () => {
      const credential = exhaustedClaudeCredential();
      const dispatcher = dispatcherForRecovery({
        getConfigModel: () => "sonnet",
        runtimeCredentialRecheckMs: 3_600_000,
        ...(change === "during check"
          ? {
              isRuntimeCredentialAvailable: async () => {
                if (dispatcher.credentialWaiter.has("main")) changeOwner(change);
                return true;
              },
            }
          : {}),
      });
      const { send, msg } = liveIntake(dispatcher);
      const observed: string[] = [];
      try {
        await send({ prompt: "original-A", source: SOURCE });
        expect(msg.ack).toHaveBeenCalledTimes(1);
        expect(dispatcher.credentialWaiter.has("main")).toBe(true);
        if (change !== "during check") changeOwner(change);
        resetRuntimeCredentialHealth(credential);
        spyOn(launcher, "startRuntimeSession").mockImplementation(async (options) => {
          const key =
            options.sessionName === "main" && change !== "stable" && change !== "recreate"
              ? "agent:main:other"
              : SESSION_KEY;
          const text = await deliveredText(options, key);
          for (const word of text.match(/original-A|replacement-B/g) ?? [])
            observed.push(options.sessionName + "/" + word);
        });
        const replacement = () => dispatcher.handlePrompt("main", { prompt: "replacement-B" });
        if (change === "reuse before") await replacement();
        for (let sweep = 0; sweep < 2; sweep++) {
          for (const wait of dispatcher.credentialWaiter.snapshot())
            await dispatcher.credentialWaiter.check(wait.sessionName);
        }
        if (change !== "stable" && change !== "reuse before") await replacement();
        const expected =
          change === "stable"
            ? ["main/original-A"]
            : change === "recreate"
              ? ["main/replacement-B"]
              : change === "reuse before"
                ? ["main/replacement-B", "moved/original-A"]
                : ["moved/original-A", "main/replacement-B"];
        expect(observed).toEqual(expected);
        expect(dispatcher.stashedMessages.size).toBe(0);
        expect(dispatcher.credentialWaiter.snapshot()).toHaveLength(0);
      } finally {
        dispatcher.shutdownAll();
      }
    });
  }

  it("B11 stable credential checks visit only their own queue", async () => {
    const { recoveryTarget } = await import("./message-types.js");
    const dispatcher = dispatcherForRecovery({ isRuntimeCredentialAvailable: async () => false });
    try {
      for (const name of ["main", "neighbor"]) {
        const sessionKey = name === "main" ? SESSION_KEY : "agent:main:neighbor";
        const { createdAt } = getOrCreateSession(sessionKey, "main", stateDir!, { name });
        const atom = createQueuedRuntimeUserMessage({ prompt: name, [recoveryTarget]: { sessionKey, createdAt } });
        dispatcher.stashedMessages.set(name, [atom]);
        dispatcher.credentialWaiter.arm(name, { runtimeProvider: "codex" });
      }
      const fullScan = spyOn(dispatcher.credentialWaiter, "snapshot");
      expect(await dispatcher.credentialWaiter.check("main")).toBe("waiting");
      expect(fullScan).not.toHaveBeenCalled();
    } finally {
      dispatcher.shutdownAll();
    }
  });

  it("B11 checks each atom when a replacement opens the generator before a sweep", async () => {
    const { recoveryTarget } = await import("./message-types.js");
    const original = getOrCreateSession(SESSION_KEY, "main", stateDir!, { name: "main" });
    const atom = createQueuedRuntimeUserMessage({
      prompt: "private-A",
      [recoveryTarget]: { sessionKey: SESSION_KEY, createdAt: original.createdAt },
    });
    const stash = new Map([["main", [atom]]]);
    changeOwner("reuse");
    const session = {
      sessionKey: "agent:main:other",
      agentId: "main",
      queryHandle: { provider: "codex" },
      abortController: new AbortController(),
      pendingMessages: [createQueuedRuntimeUserMessage({ prompt: "replacement-B" })],
      starting: false,
      done: false,
      turnActive: false,
    } as unknown as RuntimeHostStreamingSession;
    const generator = createRuntimeMessageGenerator({ sessionName: "main", session, stashedMessages: stash });
    try {
      expect((await generator.next()).value?.message.content).toBe("replacement-B");
      expect(stash.get("main")).toEqual([atom]);
    } finally {
      session.done = true;
      session.onTurnComplete?.();
      await generator.return(undefined);
    }
  });

  for (const scenario of ["empty", "occupied"]) {
    it(`COR-B1 preserves the original deadline after a move — ${scenario}`, async () => {
      const types = await import("./message-types.js");
      const start = Date.now();
      let now = start;
      const dispatcher = dispatcherForRecovery({ now: () => now, isRuntimeCredentialAvailable: async () => false });
      const { createdAt } = getOrCreateSession(SESSION_KEY, "main", stateDir!, { name: "main" });
      const atom = (prompt: string) =>
        createQueuedRuntimeUserMessage({ prompt, [types.recoveryTarget]: { sessionKey: SESSION_KEY, createdAt } });
      const first = atom("older");
      // Exercise holdSince independently of the usual per-input timestamp.
      delete first.queuedAt;
      const selection = { runtimeProvider: "codex" as const };
      const waiter = dispatcher.credentialWaiter;
      try {
        dispatcher.stashedMessages.set("main", [first]);
        waiter.arm("main", selection);
        now += 60000;
        changeOwner("reuse");
        const next = atom("newer");
        next.queuedAt = now;
        const occupied = scenario === "occupied";
        if (occupied) {
          dispatcher.stashedMessages.set("moved", [next]);
          waiter.arm("moved", selection);
        }
        await waiter.check("main");
        expect(waiter.snapshot().map(({ sessionName, since }) => [sessionName, since])).toEqual([["moved", start]]);
        now = start + RETAINED_REQUEST_TTL_MS - 1;
        await waiter.check("moved");
        expect(dispatcher.stashedMessages.get("moved")?.map((m) => m.pendingId)).toEqual(
          occupied ? [first.pendingId, next.pendingId] : [first.pendingId],
        );
        now++;
        await waiter.check("moved");
        expect(dispatcher.stashedMessages.get("moved") ?? []).toEqual(occupied ? [next] : []);
        now += 60000;
        await waiter.check("moved");
        expect(dispatcher.stashedMessages.size).toBe(0);
        expect(waiter.snapshot()).toEqual([]);
      } finally {
        dispatcher.shutdownAll();
      }
    });
  }

  for (const kind of ["restart", "storage", "ordinary"]) {
    it(`COR-B2 planning refusal has one owner — ${kind}`, async () => {
      const dispatcher = dispatcherForRecovery();
      const { send, msg } = liveIntake(dispatcher);
      const dispatch = spyOn(dispatcher, "handlePrompt").mockRejectedValue(
        new RuntimePlanningFailure(new Error(kind === "storage" ? "database or disk is full" : "broker offline")),
      );
      const failed: unknown[] = [];
      (nats.emit as unknown as { mockImplementation(fn: unknown): void }).mockImplementation(
        async (_topic: string, data: Record<string, unknown>) => {
          if (data.type === "turn.failed") failed.push(data.recoverable);
        },
      );
      try {
        await send({
          prompt: "owned",
          source: SOURCE,
          ...(kind === "restart" ? { _daemonRestartResume: { restartEpoch: "saved", sessionKey: SESSION_KEY } } : {}),
        });
        expect(dispatch).toHaveBeenCalledTimes(1);
        expect(listLocalInboxItems().filter((i) => i.sourceType === "runtime_start_rejected")).toHaveLength(
          kind === "ordinary" ? 1 : 0,
        );
        expect(msg.ack).toHaveBeenCalledTimes(kind === "restart" ? 0 : 1);
        expect(msg.nak).toHaveBeenCalledTimes(kind === "restart" ? 1 : 0);
        if (kind === "restart") expect(msg.nak).toHaveBeenCalledWith(5000);
        expect(failed).toEqual(kind === "storage" ? [false] : []);
      } finally {
        dispatcher.shutdownAll();
      }
    });
  }

  it("B11 rejects a stale input target inside a current snapshot", () => {
    const { createdAt } = getOrCreateSession(SESSION_KEY, "main", stateDir!, { name: "main" });
    const queueOwner = { sessionKey: SESSION_KEY, createdAt, agentId: "main", executorId: "main" };
    const dispatcher = dispatcherForRecovery();
    try {
      // Keep both owner bindings current. Only the input target changes.
      for (const stale of [false, true]) {
        const restartEpoch = stale ? "old-target" : "current-target";
        const now = Date.now();
        const input = createQueuedRuntimeUserMessage({ prompt: "held-original" });
        input.queueOwner = queueOwner;
        input.restartTarget = { sessionKey: SESSION_KEY, createdAt: stale ? createdAt - 1 : createdAt };
        dbUpsertDaemonRestartEpoch({ restartEpoch, reason: "test", createdAt: now });
        dbRecordDaemonRestartSessionSnapshot({
          restartEpoch,
          sessionName: "main",
          sessionKey: SESSION_KEY,
          activity: "running",
          nonIdle: true,
          stoppedAt: now,
          lastActivityAt: now,
          metadata: { queueOwner },
          pendingMessages: [input],
        });
        const wake = buildDaemonRestartResumePrompt({
          restartEpoch,
          sessionKey: SESSION_KEY,
          reason: "test",
          mode: "pending_only",
        });
        const prepared = dispatcher["prepareDaemonRestartResumePrompt"]("main", wake, null);
        if (stale) expect(prepared).toBeNull();
        else expect(prepared?.messages.map((m) => m.pendingId)).toEqual([input.pendingId]);
      }
    } finally {
      dispatcher.shutdownAll();
    }
  });

  for (const change of ["stable", "vacant", "reuse", "recreate", "recreate after snapshot", "expired"]) {
    it(`B11 stopped waiter restores only the saved generation — ${change}`, async () => {
      const credential = exhaustedClaudeCredential();
      const first = dispatcherForRecovery({ getConfigModel: () => "sonnet" });
      const { send, msg } = liveIntake(first);
      const epoch = "held-epoch";
      const { createdAt } = getOrCreateSession(SESSION_KEY, "main", stateDir!, { name: "main" });
      const now = Date.now();
      const moved = change === "reuse" || change === "vacant";
      const name = moved ? "moved" : "main";
      const next = dispatcherForRecovery({
        now: () => (change === "expired" ? now + RETAINED_REQUEST_TTL_MS + 60000 : Date.now()),
      });
      try {
        await send({ prompt: "held-original", source: SOURCE });
        expect(msg.ack).toHaveBeenCalledTimes(1);
        expect(first.credentialWaiter.has("main")).toBeTrue();
        const original = first.stashedMessages.get("main")![0]!;
        if (moved || change === "recreate") changeOwner(change);
        dbUpsertDaemonRestartEpoch({ restartEpoch: epoch, reason: "test", createdAt: now });
        first.stopPoolReclaimer();
        first.recordDaemonRestartSnapshot({ restartEpoch: epoch, reason: "test" });
        first.shutdownAll();
        resetRuntimeCredentialHealth(credential);
        closeSessionStore();
        closeRouterDb();
        const replacement = dbGetDaemonRestartPendingMessages(epoch, "agent:main:other");
        expect(replacement).toEqual([]);
        const saved = dbGetDaemonRestartPendingMessages(epoch, SESSION_KEY);
        if (change === "recreate") {
          expect(saved).toEqual([]);
          return;
        }
        expect(dbGetDaemonRestartSessionSnapshot(epoch, SESSION_KEY)?.sessionName).toEqual(name);
        expect(saved).toMatchObject([
          {
            pendingId: original.pendingId,
            restartTarget: { sessionKey: SESSION_KEY, createdAt },
            credentialDeadline: original.queuedAt! + RETAINED_REQUEST_TTL_MS,
          },
        ]);
        if (change === "recreate after snapshot") changeOwner("recreate");
        const wake = buildDaemonRestartResumePrompt({
          restartEpoch: epoch,
          sessionKey: SESSION_KEY,
          reason: "test",
          mode: "pending_only",
        });
        if (change === "recreate after snapshot") {
          expect(next["prepareDaemonRestartResumePrompt"]("main", wake, null)).toBeNull();
        }
        const seen: string[] = [];
        spyOn(launcher, "startRuntimeSession").mockImplementation(async (options) => {
          const text = await deliveredText(options);
          for (const word of text.match(/held-original/g) ?? []) seen.push(options.sessionName + "/" + word);
        });
        for (let read = 0; read < 2; read++) await next.handlePrompt(name, structuredClone(wake));
        expect(seen).toEqual(
          change === "recreate after snapshot" || change === "expired" ? [] : [name + "/held-original"],
        );
      } finally {
        first.shutdownAll();
        next.shutdownAll();
      }
    });
  }

  for (const phase of ["live", "pending", "new arrival", "still unavailable"]) {
    it(`B11 moved input keeps a consumer — ${phase}`, async () => {
      const credential = exhaustedClaudeCredential();
      const dispatcher = dispatcherForRecovery({ getConfigModel: () => "sonnet" });
      const { send, msg } = liveIntake(dispatcher);
      const waiter = dispatcher.credentialWaiter;
      try {
        await send({ prompt: "first-held", source: SOURCE });
        expect(msg.ack).toHaveBeenCalledTimes(1);
        const first = dispatcher.stashedMessages.get("main")![0]!;
        changeOwner("vacant");
        if (phase === "live" || phase === "pending") {
          if (phase === "pending") dispatcher.pendingStartSessions.add("moved");
          const live = {
            sessionKey: SESSION_KEY,
            agentId: "main",
            queryHandle: { provider: "codex" },
            abortController: new AbortController(),
            pendingMessages: [createQueuedRuntimeUserMessage({ prompt: "already-running" })],
            starting: false,
            done: false,
            turnActive: false,
          } as unknown as RuntimeHostStreamingSession;
          const generator = createRuntimeMessageGenerator({
            sessionName: "moved",
            session: live,
            stashedMessages: dispatcher.stashedMessages,
          });
          try {
            expect((await generator.next()).value?.message.content).toBe("already-running");
            live.onTurnComplete?.();
            // The provider is already waiting for its next input before the transfer.
            const waiting = generator.next();
            await new Promise<void>((resolve) => setImmediate(resolve));
            expect(typeof live.pushMessage).toBe("function");
            if (phase === "live") dispatcher.streamingSessions.set("moved", live);
            await waiter.check("main");
            if (phase === "pending") {
              expect(await waiter.check("moved")).toBe("waiting");
              expect(waiter.has("moved")).toBeTrue();
              dispatcher.pendingStartSessions.delete("moved");
              dispatcher.streamingSessions.set("moved", live);
            }
            await waiter.check("moved");
            await waiter.check("moved");
            const received = live.pendingMessages.filter((m) => m.pendingId === first.pendingId);
            expect(received).toHaveLength(1);
            expect(live.pushMessage).toBeNull();
            expect((await waiting).value?.message.content.match(/first-held/g)).toEqual(["first-held"]);
            live.onTurnComplete?.();
            live.done = true;
            expect((await generator.next()).done).toBeTrue();
            expect(live.pendingMessages).toHaveLength(0);
          } finally {
            live.done = true;
            live.onTurnComplete?.();
            live.pushMessage?.(null);
            await generator.return(undefined);
            dispatcher.streamingSessions.clear();
          }
        } else {
          const seen: string[] = [];
          const arrival = () => dispatcher.handlePrompt("moved", { prompt: "second-new", source: SOURCE });
          if (phase === "still unavailable") {
            await arrival();
            expect(dispatcher.stashedMessages.get("moved")?.map((m) => m.pendingId)[0]).toBe(first.pendingId);
          }
          resetRuntimeCredentialHealth(credential);
          spyOn(launcher, "startRuntimeSession").mockImplementation(async (options) => {
            seen.push(...((await deliveredText(options)).match(/first-held|second-new/g) ?? []));
          });
          if (phase === "new arrival") await arrival();
          for (let i = 0; i < 2; i++) await waiter.check("moved");
          expect(seen).toEqual(["first-held", "second-new"]);
        }
        expect(dispatcher.stashedMessages.size).toBe(0);
        expect(waiter.snapshot()).toEqual([]);
      } finally {
        dispatcher.shutdownAll();
      }
    });
  }

  // Compare the entire payload, allowing only the host's two leading context lines.
  function restoredInputText(text: string | undefined) {
    return text?.replace(/^\[session surface\] [^\n]*\n/, "").replace(/^\[knowledge\] [^\n]*\n/, "");
  }

  async function publishedHold(change = "reuse", second = false, steering = false) {
    const credential = exhaustedClaudeCredential();
    const first = dispatcherForRecovery({ getConfigModel: () => "sonnet" });
    const epoch = "published-hold";
    try {
      const intake = liveIntake(first);
      await intake.send(
        steering
          ? steeringPrompt("held-original")
          : { prompt: "held-original", source: SOURCE, deliveryBarrier: "after_response" },
      );
      if (second) {
        intake.msg.info.streamSequence++;
        await intake.send(
          steering
            ? steeringPrompt("held-second")
            : {
                prompt: "held-second",
                source: { ...SOURCE, sourceMessageId: "second" },
                deliveryBarrier: "after_response",
              },
        );
        expect(first.stashedMessages.get("main")).toHaveLength(2);
      }
      const held = first.stashedMessages.get("main")![0]!;
      dbUpsertDaemonRestartEpoch({ restartEpoch: epoch, reason: "test", createdAt: Date.now() });
      first.stopPoolReclaimer();
      first.recordDaemonRestartSnapshot({ restartEpoch: epoch, reason: "test" });
      resetRuntimeCredentialHealth(credential);
      const sent: RuntimeLaunchPrompt[] = [];
      await deliverDaemonRestartSessionEvent(
        {
          sessionName: "main",
          sessionKey: SESSION_KEY,
          kind: "active",
          restartEpoch: epoch,
          reason: "test",
          snapshot: dbGetDaemonRestartSessionSnapshot(epoch, SESSION_KEY)!,
        },
        {
          hasDelivery: dbHasDaemonRestartResumeDelivery,
          markDelivered: dbMarkDaemonRestartResumeDelivered,
          isTerminalTaskSession: () => false,
          resolveSource: () => undefined,
          publish: async (_name, payload) => {
            sent.push(payload);
          },
        },
      );
      expect(sent).toHaveLength(1);
      expect(dbListEligibleDaemonRestartSessionSnapshots({ restartEpoch: epoch })).toHaveLength(0);
      changeOwner(change);
      return { wake: sent[0]!, epoch, id: held.pendingId!, deadline: held.queuedAt! + RETAINED_REQUEST_TTL_MS };
    } finally {
      first.shutdownAll();
    }
  }

  function refuseClaim() {
    getDb().exec(`CREATE TEMP TRIGGER refuse_claim BEFORE UPDATE OF metadata_json ON daemon_restart_session_snapshots
      WHEN json_array_length(NEW.metadata_json,'$.claimedHeldInputs')>0
      BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END`);
  }

  function claimed(epoch: string) {
    return dbGetDaemonRestartSessionSnapshot(epoch, SESSION_KEY)?.metadata?.claimedHeldInputs ?? [];
  }

  function releasedTexts() {
    const seen: string[] = [];
    spyOn(launcher, "startRuntimeSession").mockImplementation(async (options) => {
      seen.push(options.sessionName + "/" + restoredInputText(await deliveredText(options)));
    });
    return seen;
  }

  it("SEC-N15 skips a write transaction without a blocking pause", async () => {
    const { holdPausedAtom } = await import("./work-pause.js");
    const { wake, epoch } = await publishedHold();
    const dispatcher = dispatcherForRecovery();
    const atom = dispatcher["prepareDaemonRestartResumePrompt"]("moved", wake, null)!.messages[0]!;
    const txn = spyOn(getDb(), "transaction");
    try {
      expect(holdPausedAtom(SESSION_KEY, atom)).toBeFalse();
      expect(txn).toHaveBeenCalledTimes(0);
      expect(claimed(epoch)).toEqual([]);
    } finally {
      txn.mockRestore();
      dispatcher.shutdownAll();
    }
  });

  it("SEC-N15 keeps failed broker reporting out of local abandonment", async () => {
    const registry = await import("./model-broker-registry.js");
    const unavailable = spyOn(registry, "createModelBroker").mockImplementation(() => {
      throw new Error("offline broker fixture");
    });
    const dispatcher = dispatcherForRecovery({ getConfigModel: () => "sonnet" });
    spyOn(modelBrokerPlanning, "planRuntimeModelBrokerRoute").mockResolvedValue(undefined);
    spyOn(runtimeRequestBuilder, "buildRuntimeStartRequest").mockImplementation(async () => {
      applyWorkControl(SESSION_KEY, "owner", "hold", "!pause");
      return {
        runtimeRequest: {},
        runtimeCredentialAttempt: {
          authMethod: "model-broker",
          attemptId: "broker-attempt",
          modelBrokerId: "broker",
          modelBrokerLeaseId: "lease",
          modelBrokerRuntimeId: "runtime",
          modelBrokerSessionKey: SESSION_KEY,
          modelBrokerTurnId: "turn",
        },
      } as never;
    });
    try {
      await liveIntake(dispatcher).send({ prompt: "broker hold" });
      expect(unavailable).toHaveBeenCalledTimes(1);
      expect(dispatcher["pendingAbandonments"].size).toBe(0);
      expect(dispatcher.streamingSessions.size).toBe(0);
    } finally {
      dispatcher.shutdownAll();
    }
  });

  async function pauseMoved(sub: RuntimePromptSubscription, now: number, name = "moved") {
    const grantors = await import("../approval/grantor.js");
    const owners = await import("../permissions/source/owner-contacts.js");
    const control = { ack: mock(() => {}), nak: mock(() => {}) };
    spyOn(grantors, "resolveVerifiedSenderOwner").mockReturnValue({ ownerType: "contact", ownerId: "owner" });
    spyOn(owners, "isInstallationOwnerContact").mockReturnValue(true);
    await sub["acceptControl"](
      name,
      {
        prompt: "!pause",
        _workControl: "!pause",
        source: { ...SOURCE, actorType: "contact", contactId: "owner", sourceMessageId: "pause" },
        context: {
          ...SOURCE,
          channelId: SOURCE.chatId,
          channelName: "fixture",
          actorType: "contact",
          contactId: "owner",
          senderId: "sender",
          messageId: "pause",
          isGroup: false,
          timestamp: now,
        },
      },
      control as never,
    );
    return control;
  }

  function releaseMoved(now: number) {
    const pause = getDb()
      .query("SELECT id,surface FROM work_pauses WHERE root=? AND ended IS NULL")
      .get(SESSION_KEY) as { id: string; surface: string };
    expect(
      applyWorkControl(SESSION_KEY, "owner", "release", "!resume " + pause.id, now, pause.surface).resumed,
    ).toBeTrue();
  }

  function clearPauseFaults() {
    getDb().exec("DROP TRIGGER IF EXISTS refuse_input; DROP TRIGGER IF EXISTS refuse_claim");
  }

  for (const phase of ["prepared", "attempted", "absent", "other", "claim", "insert"]) {
    it(`B11 owner pauses while launch prepares a restart — ${phase}`, async () => {
      const { wake, epoch, id } = await publishedHold();
      const fault = phase === "claim" || phase === "insert";
      if (!fault) {
        const [saved] = dbGetDaemonRestartPendingMessages(epoch, SESSION_KEY) as RuntimeUserMessage[];
        const metadata = {
          ...dbGetDaemonRestartSessionSnapshot(epoch, SESSION_KEY)?.metadata,
          currentTurnPendingIds: [phase === "other" ? "other" : id],
          currentTurnHandedOff: phase === "absent" ? undefined : phase === "attempted",
        };
        getDb()
          .query(
            "UPDATE daemon_restart_session_snapshots SET pending_messages_json=?,metadata_json=? WHERE restart_epoch=? AND session_key=?",
          )
          .run(
            JSON.stringify([{ ...saved, clientMessageId: "prepared-client" }]),
            JSON.stringify(metadata),
            epoch,
            SESSION_KEY,
          );
      }
      let now = Date.now();
      const dispatcher = dispatcherForRecovery({
        getConfigModel: () => "sonnet",
        now: () => now,
        safeEmit: async (_topic, data) => {
          runtimeEvents.push(data);
        },
      });
      const { send, sub, msg } = liveIntake(dispatcher);
      let control!: Awaited<ReturnType<typeof pauseMoved>>;
      const started = mock((): never => {
        throw new Error("unexpected provider start");
      });
      spyOn(modelBrokerPlanning, "planRuntimeModelBrokerRoute").mockResolvedValue(undefined);
      const build = spyOn(runtimeRequestBuilder, "buildRuntimeStartRequest").mockImplementation(async (options) => {
        spyOn(options.runtimeProvider, "startSession").mockImplementation(started);
        if (phase === "claim") refuseClaim();
        if (phase === "insert")
          getDb().exec(`CREATE TEMP TRIGGER refuse_input BEFORE INSERT ON work_pause_inputs
          WHEN NEW.state='waiting' BEGIN SELECT RAISE(ABORT,'database or disk is full'); END`);
        control = await pauseMoved(sub, now);
        return { runtimeRequest: {} } as never;
      });
      const rows = () => {
        // The launcher stores a separate notice. Check every admitted input,
        // including its complete body after stripping the host context lines.
        const inputs = getDb()
          .query(`SELECT state, payload FROM work_pause_inputs
            WHERE admitted=1 AND json_extract(payload,'$._daemonRestartResume') IS NULL`)
          .all() as { state: string; payload: string }[];
        return inputs.map(({ state, payload }) => ({ state, text: restoredInputText(JSON.parse(payload).prompt) }));
      };
      try {
        await send(wake);
        expect(build).toHaveBeenCalledTimes(1);
        expect(control.ack).toHaveBeenCalledTimes(fault ? 0 : 1);
        expect(control.nak).toHaveBeenCalledTimes(fault ? 1 : 0);
        expect(msg.ack).toHaveBeenCalledTimes(fault ? 0 : 1);
        expect(started).not.toHaveBeenCalled();
        expect(runtimeEvents.filter((e) => e.type === "turn.failed")).toEqual([]);
        expect(claimed(epoch)).toEqual(fault ? [] : [id]);
        expect(dispatcher.streamingSessions.size).toBe(0);
        expect(dispatcher.stashedMessages.has("moved")).toBeFalse();
        expect(dispatcher.startReservations.size).toBe(0);
        now += 61000;
        getDb().exec("DROP TRIGGER IF EXISTS refuse_input; DROP TRIGGER IF EXISTS refuse_claim");
        const seen = releasedTexts();
        await sub["drainReleased"]();
        expect(msg.ack).toHaveBeenCalledTimes(1);
        expect(claimed(epoch)).toEqual([id]);
        const deliver = fault || phase === "prepared";
        expect(rows()).toEqual([{ state: deliver ? "waiting" : "recorded", text: "held-original" }]);
        const pause = getDb()
          .query("SELECT id,surface FROM work_pauses WHERE root=? AND ended IS NULL")
          .get(SESSION_KEY) as { id: string; surface: string };
        expect(
          applyWorkControl(SESSION_KEY, "owner", "release", "!resume " + pause.id, now, pause.surface).resumed,
        ).toBeTrue();
        await sub["drainReleased"]();
        await sub["drainReleased"]();
        msg.info.streamSequence++;
        await send(wake);
        expect(seen).toEqual(deliver ? ["moved/held-original"] : []);
        expect(rows()).toEqual([{ state: deliver ? "accepted" : "recorded", text: "held-original" }]);
        expect(msg.ack).toHaveBeenCalledTimes(2);
        expect(msg.nak).not.toHaveBeenCalled();
      } finally {
        getDb().exec("DROP TRIGGER IF EXISTS refuse_input; DROP TRIGGER IF EXISTS refuse_claim");
        dispatcher.shutdownAll();
      }
    });
  }

  async function bootRecoveryFixture() {
    const { RaviBot } = await import("../bot.js");
    const { logger } = await import("../utils/logger.js");
    spyOn(logger, "setLevel").mockImplementation(() => {});
    const bot = new RaviBot({
      config: { apiKey: "", model: "sonnet", logLevel: "error" },
      onFatalRuntimeError: mock(() => {}),
    });
    const sub = bot["promptSubscription"];
    spyOn(sub, "subscribe").mockImplementation(() => {});
    spyOn(sub, "startHealthCheck").mockImplementation(() => {});
    spyOn(bot["hostSubscriptions"], "startAll").mockImplementation(() => {});
    spyOn(bot["sessionDispatcher"], "startPoolReclaimer").mockImplementation(() => {});
    await bot.start();
    return bot;
  }

  for (const recover of ["stop", "boot", "preparation"]) {
    for (const release of ["before", "after"]) {
      for (const text of ["same", "refreshed"]) {
        it(`SEC-N16 keeps one owner across epochs — ${recover} — ${release} — ${text}`, async () => {
          const { wake, epoch, id } = await publishedHold();
          const original = await bootRecoveryFixture();
          const sub = original["promptSubscription"];
          const dispatcher = original["sessionDispatcher"];
          const restart = { restartEpoch: "next-epoch", reason: "planned" };
          dbUpsertDaemonRestartEpoch({ ...restart, createdAt: Date.now() });
          const transport = (streamSequence: number) => ({
            subject: "session.main.prompt",
            info: { streamSequence },
            ack: mock(() => {}),
            nak: mock(() => {}),
            working: mock(() => {}),
          });
          const dispatch = async (
            subscription: RuntimePromptSubscription,
            name: string,
            prompt: RuntimeLaunchPrompt,
            sequence: number,
          ) => {
            const msg = transport(sequence);
            subscription["schedulePromptDispatch"](name, structuredClone(prompt), msg as never);
            await subscription["sessionDispatchTails"].get(name);
            expect(msg.nak).not.toHaveBeenCalled();
            return msg;
          };
          const interrupt = async (copy: RuntimeUserMessage) => {
            expect(copy.restartReceipt).toMatchObject({ epoch, key: SESSION_KEY, id });
            if (text === "refreshed") {
              const launch = copy.launchPrompt!;
              const refreshed = (launch._runtimePrompt ?? launch.prompt).replace(
                "held-original",
                "held-original refreshed",
              );
              copy.launchPrompt = {
                ...launch,
                prompt: "held-original refreshed",
                _runtimePrompt: refreshed,
                _workReceipt: undefined,
              };
              copy.message = { ...copy.message, content: refreshed };
            }
            refuseClaim();
            const control = await pauseMoved(sub, Date.now());
            expect(control.nak).toHaveBeenCalledTimes(1);
            expect(claimed(epoch)).toEqual([]);
          };
          spyOn(modelBrokerPlanning, "planRuntimeModelBrokerRoute").mockResolvedValue(undefined);
          let duplicate: ReturnType<typeof transport> | undefined;
          try {
            if (recover === "preparation") {
              spyOn(runtimeRequestBuilder, "buildRuntimeStartRequest").mockImplementation(async (options) => {
                spyOn(options.runtimeProvider, "startSession").mockImplementation((): never => {
                  throw new Error("Paused start");
                });
                await interrupt(dispatcher.stashedMessages.get("moved")![0]!);
                clearPauseFaults();
                return { runtimeRequest: {} } as never;
              });
              expect((await dispatch(sub, "main", wake, 120)).ack).toHaveBeenCalledTimes(1);
              expect(claimed(epoch)).toEqual([id]);
            } else {
              const live = existingConsumer();
              live.queryHandle.interrupt = async () => {};
              dispatcher.streamingSessions.set("moved", live);
              expect((await dispatch(sub, "main", wake, 120)).ack).toHaveBeenCalledTimes(1);
              await interrupt(live.pendingMessages[0]!);
              duplicate = await dispatch(sub, "main", wake, 121);
              expect(duplicate.ack).not.toHaveBeenCalled();
              if (recover === "stop") clearPauseFaults();
              live.currentCrashRecoveryTerminal = {
                status: "complete",
                completedAt: Date.now(),
                startedTool: false,
                materializedOutput: false,
              };
              live.pendingMessages.push(
                createQueuedRuntimeUserMessage({
                  prompt: "independent",
                  source: { ...SOURCE, sourceMessageId: "other-id" },
                }),
              );
            }
          } finally {
            await original.stop({ restart });
            closeSessionStore();
          }
          const next = await bootRecoveryFixture();
          const intake = next["promptSubscription"];
          const turns: string[] = [];
          spyOn(launcher, "startRuntimeSession").mockImplementation(async (options) => {
            turns.push(await deliveredText(options));
          });
          try {
            if (duplicate) expect(duplicate.ack).toHaveBeenCalledTimes(recover === "stop" ? 1 : 0);
            expect(claimed(epoch)).toEqual([id]);
            const saved = dbGetDaemonRestartPendingMessages(restart.restartEpoch, SESSION_KEY) as RuntimeUserMessage[];
            const copy = saved.find((m) => m.pendingId === id)!;
            expect(copy.restartReceipt).toMatchObject({ epoch, key: SESSION_KEY, id });
            expect(copy.message.content).toContain(text === "same" ? "held-original" : "held-original refreshed");
            const resume = async () => {
              releaseMoved(Date.now());
              await intake["drainReleased"]();
              await intake["drainReleased"]();
            };
            if (release === "before") await resume();
            const sent: RuntimeLaunchPrompt[] = [];
            await deliverDaemonRestartSessionEvent(
              {
                sessionName: "moved",
                sessionKey: SESSION_KEY,
                kind: "active",
                ...restart,
                snapshot: dbGetDaemonRestartSessionSnapshot(restart.restartEpoch, SESSION_KEY)!,
              },
              {
                hasDelivery: dbHasDaemonRestartResumeDelivery,
                markDelivered: dbMarkDaemonRestartResumeDelivered,
                isTerminalTaskSession: () => false,
                resolveSource: () => undefined,
                publish: async (_name, payload) => {
                  sent.push(payload);
                },
              },
            );
            let plannedCopies = 0;
            if (release === "after") {
              expect(sent).toHaveLength(0);
              await resume();
            } else {
              expect(sent).toHaveLength(1);
              const planned = next["sessionDispatcher"]["prepareDaemonRestartResumePrompt"]("moved", sent[0]!, null);
              plannedCopies = planned?.messages.filter((m) => m.pendingId === id).length ?? 0;
              // A preparation snapshot can also carry a continuation. Reject a stale
              // plan before the collector waits for an extra turn on the old tree.
              if (recover === "preparation") expect(plannedCopies).toEqual(0);
              expect((await dispatch(intake, "moved", sent[0]!, 122)).ack).toHaveBeenCalledTimes(1);
            }
            await intake["drainReleased"]();
            const bodies = turns.flatMap((turn) => turn.match(/held-original(?: refreshed)?|independent/g) ?? []);
            expect(bodies).toEqual(recover === "preparation" ? ["held-original"] : ["held-original", "independent"]);
            expect(claimed(epoch)).toEqual([id]);
            expect(plannedCopies).toEqual(0);
            expect(claimed(restart.restartEpoch)).toEqual([]);
            expect(
              getDb()
                .query("SELECT state FROM work_pause_inputs WHERE admitted=1 AND state!='recorded' ORDER BY rowid")
                .all(),
            ).toEqual(
              Array.from({ length: release === "after" && recover !== "preparation" ? 2 : 1 }, () => ({
                state: "accepted",
              })),
            );
          } finally {
            await next.stop();
            closeSessionStore();
          }
        });
      }
    }
  }

  for (const recovery of ["stop", "boot"]) {
    for (const fault of recovery === "stop" ? ["claim", "insert", "busy"] : ["claim", "insert"]) {
      it(`SEC-N14 recovers a paused restart without transport replay — ${recovery} — ${fault}`, async () => {
        const { wake, epoch, id } = await publishedHold();
        const boot = bootRecoveryFixture;
        const seen = releasedTexts();
        const original = await boot();
        const sub = original["promptSubscription"];
        const pause = applyWorkControl(SESSION_KEY, "owner", "hold", "!pause");
        const msg = {
          subject: "session.main.prompt",
          info: { streamSequence: 123 },
          ack: mock(() => {}),
          nak: mock(() => {}),
          working: mock(() => {}),
        };
        const rows = () => getDb().query("SELECT state FROM work_pause_inputs WHERE admitted=1 ORDER BY rowid").all();
        const restart = { restartEpoch: "next-boot", reason: "planned" };
        dbUpsertDaemonRestartEpoch({ ...restart, createdAt: Date.now() });
        try {
          const dispatch = async () => {
            sub["schedulePromptDispatch"]("main", structuredClone(wake), msg as never);
            await sub["sessionDispatchTails"].get("main");
          };
          if (fault === "claim") refuseClaim();
          else if (fault === "insert")
            getDb().exec(`CREATE TEMP TRIGGER refuse_input BEFORE INSERT ON work_pause_inputs
            WHEN NEW.state='waiting' BEGIN SELECT RAISE(ABORT,'database or disk is full'); END`);
          if (fault === "busy") {
            // A real competing writer holds the lock across the transfer, then releases before stop.
            const { Database } = await import("bun:sqlite");
            const db = getDb();
            const timeout = db.query("PRAGMA busy_timeout").get() as { timeout: number };
            const writer = new Database(db.filename, { create: false, readwrite: true });
            try {
              db.exec("PRAGMA busy_timeout = 0");
              writer.exec("BEGIN IMMEDIATE");
              await dispatch();
              const group = [...sub["pendingRestarts"].values()][0];
              expect(group?.pending.cause).toMatchObject({ code: "SQLITE_BUSY" });
            } finally {
              writer.close();
              db.exec("PRAGMA busy_timeout = " + timeout.timeout);
            }
          } else await dispatch();
          expect(msg.ack).not.toHaveBeenCalled();
          expect(msg.nak).not.toHaveBeenCalled();
          expect(sub["pendingRestarts"].size).toBe(1);
          expect(claimed(epoch)).toEqual([]);
          expect(rows()).toEqual([]);
          if (recovery === "stop")
            getDb().exec("DROP TRIGGER IF EXISTS refuse_claim; DROP TRIGGER IF EXISTS refuse_input");
        } finally {
          // No maintenance tick. A TEMP trigger left in place fails until this connection closes.
          await original.stop({ restart });
          closeSessionStore();
        }
        expect(msg.ack).toHaveBeenCalledTimes(recovery === "stop" ? 1 : 0);
        expect(claimed(epoch)).toEqual(recovery === "stop" ? [id] : []);
        expect(rows()).toEqual(recovery === "stop" ? [{ state: "waiting" }] : []);
        closeRouterDb();
        // No transport subscription, no resending the published wake and no access to the old ACK.
        const recovered = await boot();
        try {
          expect(claimed(epoch)).toEqual([id]);
          expect(rows()).toEqual([{ state: "waiting" }]);
          expect(seen).toEqual([]);
          expect(applyWorkControl(SESSION_KEY, "owner", "release", "!resume " + pause.id).resumed).toBeTrue();
          await recovered["promptSubscription"]["drainReleased"]();
          await recovered["promptSubscription"]["drainReleased"]();
          expect(rows()).toEqual([{ state: "accepted" }]);
          expect(seen).toEqual(["moved/held-original"]);
        } finally {
          await recovered.stop();
          closeSessionStore();
        }
        const again = await boot();
        try {
          const intake = again["promptSubscription"];
          await intake["drainReleased"]();
          expect(seen).toEqual(["moved/held-original"]);
          // Only after recovery has succeeded independently, send a fresh duplicate.
          const duplicate = { ...msg, info: { streamSequence: 124 }, ack: mock(() => {}), nak: mock(() => {}) };
          intake["schedulePromptDispatch"]("main", structuredClone(wake), duplicate as never);
          await intake["sessionDispatchTails"].get("main");
          await intake["drainReleased"]();
          expect(duplicate.ack).toHaveBeenCalledTimes(1);
          expect(duplicate.nak).not.toHaveBeenCalled();
          expect(rows()).toEqual([{ state: "accepted" }]);
          expect(claimed(epoch)).toEqual([id]);
          expect(seen).toEqual(["moved/held-original"]);
          expect(msg.ack).toHaveBeenCalledTimes(recovery === "stop" ? 1 : 0);
          expect(msg.nak).not.toHaveBeenCalled();
        } finally {
          await again.stop();
          closeSessionStore();
        }
      });
    }
  }

  it("SEC-N12 groups failed deliveries by snapshot and settles each ACK", async () => {
    const { PendingRestartTransfer } = await import("./work-pause.js");
    const { wake, epoch, id } = await publishedHold("stable");
    const dispatcher = dispatcherForRecovery();
    const { send, msg, sub } = liveIntake(dispatcher);
    const other = { ...msg, ack: mock(() => {}), nak: mock(() => {}), working: mock(() => {}) };
    const pause = applyWorkControl(SESSION_KEY, "owner", "hold", "!pause");
    const seen = releasedTexts();
    const retry = spyOn(PendingRestartTransfer.prototype, "retry");
    try {
      refuseClaim();
      await send(wake);
      sub["schedulePromptDispatch"]("main", structuredClone(wake), other as never);
      await sub["sessionDispatchTails"].get("main");
      expect(sub["pendingRestarts"].size).toBe(1);
      await sub["drainReleased"]();
      expect(retry).toHaveBeenCalledTimes(1);
      expect(claimed(epoch)).toEqual([]);
      for (const delivery of [msg, other]) {
        expect(delivery.working).toHaveBeenCalledTimes(1);
        expect(delivery.ack).not.toHaveBeenCalled();
        expect(delivery.nak).not.toHaveBeenCalled();
      }
      getDb().exec("DROP TRIGGER refuse_claim");
      await sub["drainReleased"]();
      expect(claimed(epoch)).toEqual([id]);
      expect(sub["pendingRestarts"].size).toBe(0);
      expect(seen).toEqual([]);
      expect(applyWorkControl(SESSION_KEY, "owner", "release", "!resume " + pause.id).resumed).toBeTrue();
      await sub["drainReleased"]();
      await sub["drainReleased"]();
      expect(retry).toHaveBeenCalledTimes(2);
      expect(msg.ack).toHaveBeenCalledTimes(1);
      expect(other.ack).toHaveBeenCalledTimes(1);
      expect(seen).toEqual(["main/held-original"]);
    } finally {
      retry.mockRestore();
      getDb().exec("DROP TRIGGER IF EXISTS refuse_claim");
      dispatcher.shutdownAll();
    }
  });

  function steeringPrompt(prompt: string): RuntimeLaunchPrompt {
    const sender = { actorType: "contact" as const, contactId: "person", normalizedSenderId: "person" };
    const chat = {
      channel: "custom",
      accountId: "account",
      chatId: "chat",
      instanceId: "instance",
      canonicalChatId: "chat",
    };
    const messageId = "message-" + prompt;
    return {
      prompt,
      deliveryBarrier: "after_tool",
      source: { ...chat, ...sender, sourceMessageId: messageId },
      context: {
        ...chat,
        ...sender,
        channelId: "custom",
        channelName: "Custom",
        messageId,
        senderId: "person",
        isGroup: false,
        timestamp: 1,
      },
      _agentId: "main",
      _channelBackend: {
        protocol: "ravi.channel.backend",
        schemaVersion: 1,
        ingressRequestId: "request-" + prompt,
        correlationId: "correlation-" + prompt,
        binding: {
          channelInstanceId: "instance",
          agentId: "main",
          chatId: "chat",
          messageId,
          sessionId: SESSION_KEY,
          turnId: "turn-" + prompt,
        },
        target: { channelKind: "custom", connectionId: "account", conversationId: "chat" },
      },
    };
  }

  for (const position of ["first", "second", "both", "neither"]) {
    it(`SEC-N13 interrupt steering preserves pending receipts — ${position}`, () => {
      const active = createQueuedRuntimeUserMessage(steeringPrompt("active"));
      const first = createQueuedRuntimeUserMessage(steeringPrompt("first"));
      const second = createQueuedRuntimeUserMessage(steeringPrompt("second"));
      for (const atom of [first, second]) {
        if (position === "both" || position === atom.message.content)
          atom.restartReceipt = { epoch: "interrupt", key: SESSION_KEY, id: atom.pendingId! };
      }
      const session = existingConsumer([active, first, second]);
      session.currentTurnPendingIds = [active.pendingId!];
      session.currentTurnProviderAcknowledged = true;
      session.turnActive = true;
      const next = prepareRuntimeInterruptSuccessor("main", session);
      const fold = position === "neither";
      expect(next?.message.message.content).toEqual(fold ? "first\n\nsecond" : "first");
      expect(next?.coalescedMessages).toEqual(fold ? [first] : []);
      expect(session.pendingMessages.map((m) => m.pendingId)).toEqual(
        fold ? [active.pendingId, second.pendingId] : [active.pendingId, first.pendingId, second.pendingId],
      );
    });
  }

  for (const change of ["vacant", "reuse"]) {
    it(`SEC-N22 paused restart follows a still valid owner after live ACK — ${change}`, async () => {
      const { epoch, id, wake } = await publishedHold("stable");
      const types = await import("./message-types.js");
      const restart = { restartEpoch: "renamed-live", reason: "planned" };
      const first = await bootRecoveryFixture();
      const dispatcher = first["sessionDispatcher"];
      const live = existingConsumer();
      live.queryHandle.interrupt = async () => {};
      dispatcher.streamingSessions.set("main", live);
      const sub = first["promptSubscription"];
      const msg = {
        subject: "session.main.prompt",
        info: { streamSequence: 151 },
        ack: mock(() => {}),
        nak: mock(() => {}),
        working: mock(() => {}),
      };
      const { createdAt } = getOrCreateSession(SESSION_KEY, "main", stateDir!, { name: "main" });
      const target = { sessionKey: SESSION_KEY, createdAt };
      spyOn(modelBrokerPlanning, "planRuntimeModelBrokerRoute").mockResolvedValue(undefined);
      dbUpsertDaemonRestartEpoch({ ...restart, createdAt: Date.now() });
      try {
        const pending: RuntimeLaunchPrompt = {
          ...wake,
          _daemonRestartResume: { ...wake._daemonRestartResume!, pendingOnly: true },
        };
        sub["schedulePromptDispatch"]("main", structuredClone(pending), msg as never);
        await sub["sessionDispatchTails"].get("main");
        expect(msg.ack).toHaveBeenCalledTimes(1);
        const queued = live.pendingMessages.find((m) => m.pendingId === id)!;
        expect(queued.launchPrompt?.[types.recoveryTarget]).toEqual(target);
        expect(queued.restartReceipt).toMatchObject({ epoch, key: SESSION_KEY, id });
        changeOwner(change);
        const control = await pauseMoved(sub, Date.now());
        expect(control.ack).toHaveBeenCalledTimes(1);
        expect(live.pendingMessages).toContain(queued);
        expect(claimed(epoch)).toEqual([]);
        live.currentCrashRecoveryTerminal = {
          status: "complete",
          completedAt: Date.now(),
          startedTool: false,
          materializedOutput: false,
        };
      } finally {
        await first.stop({ restart });
        closeSessionStore();
        closeRouterDb();
      }

      const next = await bootRecoveryFixture();
      try {
        const snapshot = dbGetDaemonRestartSessionSnapshot(restart.restartEpoch, SESSION_KEY);
        expect(snapshot?.sessionName ?? "missing owner").toBe("moved");
        const saved = dbGetDaemonRestartPendingMessages(restart.restartEpoch, SESSION_KEY) as RuntimeUserMessage[];
        expect(saved.map((m) => m.pendingId)).toEqual([id]);
        expect(saved[0]!.restartTarget).toEqual(target);
        expect(saved[0]!.restartReceipt).toMatchObject({ epoch, key: SESSION_KEY, id });
        for (const key of ["main", "agent:main:other"])
          expect(dbGetDaemonRestartPendingMessages(restart.restartEpoch, key)).toEqual([]);
        const publish = mock(async () => {});
        const reconcile = () =>
          deliverDaemonRestartSessionEvent(
            { ...restart, sessionName: "moved", sessionKey: SESSION_KEY, kind: "active", snapshot: snapshot! },
            {
              hasDelivery: dbHasDaemonRestartResumeDelivery,
              markDelivered: dbMarkDaemonRestartResumeDelivered,
              isTerminalTaskSession: () => false,
              resolveSource: () => undefined,
              publish,
            },
          );
        const rows = () =>
          getDb()
            .query(
              "SELECT state,session_key AS sessionKey,session_created_at AS createdAt FROM work_pause_inputs WHERE state!='recorded'",
            )
            .all();
        const seen = releasedTexts();
        expect((await reconcile()).status).toBe("paused");
        expect(rows()).toEqual([{ ...target, state: "waiting" }]);
        expect(claimed(epoch)).toEqual([id]);
        expect(seen).toEqual([]);
        releaseMoved(Date.now());
        await next["promptSubscription"]["drainReleased"]();
        expect((await reconcile()).status).toBe("paused");
        await next["promptSubscription"]["drainReleased"]();
        expect(publish).not.toHaveBeenCalled();
        expect(seen).toEqual(["moved/held-original"]);
        expect(rows()).toEqual([{ ...target, state: "accepted" }]);
        expect(claimed(epoch)).toEqual([id]);
        expect(msg.ack).toHaveBeenCalledTimes(1);
        expect(msg.nak).not.toHaveBeenCalled();
      } finally {
        await next.stop();
      }
    });
  }

  it("CONC-B1 transfers only the owed part of a published group and fences a late copy", async () => {
    const { mergeRuntimeSteeringCohort } = await import("./delivery-queue.js");
    const { wake, epoch, id: heldId } = await publishedHold("stable");
    const [held] = dbGetDaemonRestartPendingMessages(epoch, SESSION_KEY) as RuntimeUserMessage[];
    const input = (body: string): RuntimeUserMessage => ({
      ...createQueuedRuntimeUserMessage(steeringPrompt(body)),
      restartTarget: held!.restartTarget,
    });
    const spent = input("consumed");
    const owed = input("still owed");
    const group = mergeRuntimeSteeringCohort([spent, owed], owed);
    const replay = { ...input("replay"), replay: true };
    const attempted = { ...input("attempted"), clientMessageId: "already handed off" };
    const ledger = (pendingId: string) => ({ sessionKey: SESSION_KEY, restartEpoch: epoch, pendingId });
    commitRestartLedgerReceipts([ledger(spent.pendingId!)]);
    const items = [held, group, replay, attempted];
    getDb()
      .query(
        "UPDATE daemon_restart_session_snapshots SET pending_messages_json=?,pending_message_count=? WHERE restart_epoch=? AND session_key=?",
      )
      .run(JSON.stringify(items), items.length, epoch, SESSION_KEY);
    const dispatcher = dispatcherForRecovery();
    const { send, msg, sub } = liveIntake(dispatcher);
    const paused = applyWorkControl(SESSION_KEY, "owner", "pause-group", "!pause");
    const seen = releasedTexts();
    const stored = () =>
      getDb()
        .query(
          "SELECT state,json_extract(payload,'$.prompt') AS body FROM work_pause_inputs WHERE admitted=1 ORDER BY rowid",
        )
        .all();
    try {
      // Fail after the credential claim. Both ownership domains must roll back.
      getDb().exec(`CREATE TEMP TRIGGER refuse_input BEFORE INSERT ON work_pause_inputs
        WHEN json_extract(NEW.payload,'$.prompt')='still owed' BEGIN SELECT RAISE(ABORT,'database or disk is full'); END`);
      await send(wake);
      expect(msg.ack).not.toHaveBeenCalled();
      expect(stored()).toEqual([]);
      expect(claimed(epoch)).toEqual([]);
      clearPauseFaults();
      await sub["drainReleased"]();
      msg.info.streamSequence++;
      await send(wake);
      expect(msg.ack).toHaveBeenCalledTimes(2);
      expect(msg.nak).not.toHaveBeenCalled();
      expect(stored()).toEqual([
        { body: held!.launchPrompt!.prompt, state: "waiting" },
        { body: "still owed", state: "waiting" },
        { body: "replay", state: "recorded" },
        { body: "attempted", state: "recorded" },
      ]);
      expect(claimed(epoch)).toEqual([heldId, owed.pendingId, replay.pendingId, attempted.pendingId]);
      expect(restartLedgerDelivered(ledger(spent.pendingId!))).toBeTrue();
      expect(restartLedgerDelivered(ledger(owed.pendingId!))).toBeFalse();
      expect(restartLedgerDelivered(ledger(heldId))).toBeFalse();
      expect(applyWorkControl(SESSION_KEY, "owner", "resume-group", "!resume " + paused.id).resumed).toBeTrue();
      await sub["drainReleased"]();
      await sub["drainReleased"]();
      expect(seen).toEqual(["main/held-original", "main/still owed"]);
      expect(dispatcher["prepareDaemonRestartResumePrompt"]("main", structuredClone(wake), null)).toBeNull();
      const independent = input("new input");
      const copy = { ...owed, restartEpoch: epoch };
      const session = existingConsumer([copy, independent]);
      const generator = createRuntimeMessageGenerator({ sessionName: "main", session, stashedMessages: new Map() });
      try {
        expect((await generator.next()).value?.message.content).toBe("new input");
        expect(session.currentTurnPendingIds).toEqual([independent.pendingId!]);
        session.onTurnComplete?.();
      } finally {
        await generator.return(undefined);
      }
    } finally {
      clearPauseFaults();
      dispatcher.shutdownAll();
    }
  });

  for (const refusal of [true, false]) {
    it(`SEC-N24 snapshot without an attempt after terminal confirmation — ${refusal ? "refused" : "persisted"}`, async () => {
      const { wake, epoch } = await publishedHold("stable");
      const [saved] = dbGetDaemonRestartPendingMessages(epoch, SESSION_KEY) as RuntimeUserMessage[];
      const ordinary = (body: string) => ({
        ...createQueuedRuntimeUserMessage(steeringPrompt(body)),
        restartTarget: saved!.restartTarget,
      });
      const prior = ordinary("confirmed");
      const sibling = ordinary("independent");
      const id = prior.pendingId!;
      const ledger = { sessionKey: SESSION_KEY, restartEpoch: epoch, pendingId: id };
      const live = { ...prior, restartEpoch: epoch };
      getDb()
        .query(
          "UPDATE daemon_restart_session_snapshots SET pending_messages_json=?,pending_message_count=2 WHERE restart_epoch=? AND session_key=?",
        )
        .run(JSON.stringify([prior, sibling]), epoch, SESSION_KEY);
      registerRestartHandoff(SESSION_KEY, id, epoch);
      const session = existingConsumer([live]);
      const generator = createRuntimeMessageGenerator({ sessionName: "main", session, stashedMessages: new Map() });
      const bodies: string[] = [];
      try {
        const pull = await generator.next();
        bodies.push(pull.value!.message.content);
        expect(session.currentTurnPendingIds).toEqual([id]);
        expect(live.restartAttempt).toBeTruthy();
        expect(prior.restartAttempt).toBeUndefined();
        if (refusal)
          getDb().exec(`CREATE TEMP TRIGGER refuse_event BEFORE INSERT ON inbox_item_events
            WHEN NEW.event_type='bootstrap_restart_yielded' BEGIN SELECT RAISE(ABORT,'write refused'); END`);
        acknowledgeRestartHandoffs(session);
        acknowledgeRestartHandoffs(session);
        expect(session.restartTurnTaken).toBeTrue();
        session.onTurnComplete?.();
      } finally {
        await generator.return(undefined);
        if (refusal) getDb().exec("DROP TRIGGER IF EXISTS refuse_event");
      }
      expect(restartLedgerDelivered(ledger)).toBe(!refusal);
      const dispatcher = dispatcherForRecovery();
      const { sub, send, msg } = liveIntake(dispatcher);
      const held = applyWorkControl(SESSION_KEY, "owner", "pause-terminal", "!pause");
      const seen = releasedTexts();
      const states = () =>
        getDb()
          .query("SELECT json_extract(payload,'$.prompt'),state FROM work_pause_inputs WHERE admitted=1 ORDER BY rowid")
          .values();
      try {
        await send(wake);
        msg.info.streamSequence++;
        await send(wake);
        expect(msg.ack).toHaveBeenCalledTimes(2);
        const waiting = states();
        expect(applyWorkControl(SESSION_KEY, "owner", "release-terminal", "!resume " + held.id).resumed).toBeTrue();
        await sub["drainReleased"]();
        await sub["drainReleased"]();
        expect({ waiting, bodies, seen }).toEqual({
          waiting: [["independent", "waiting"]],
          bodies: ["confirmed"],
          seen: ["main/independent"],
        });
        expect(states()).toEqual([["independent", "accepted"]]);
        expect(claimed(epoch)).toEqual([sibling.pendingId!]);
        expect(restartLedgerDelivered(ledger)).toBe(!refusal);
        expect(dispatcher["prepareDaemonRestartResumePrompt"]("main", structuredClone(wake), null)).toBeNull();
      } finally {
        dispatcher.shutdownAll();
      }
    });
  }

  for (const change of ["vacant", "reuse"]) {
    it(`CONC-B2 only ordinary work follows a rename after release — ${change}`, async () => {
      const { wake, epoch } = await publishedHold("stable");
      const [held] = dbGetDaemonRestartPendingMessages(epoch, SESSION_KEY) as RuntimeUserMessage[];
      const due = createQueuedRuntimeUserMessage(steeringPrompt("ordinary"));
      due.restartTarget = held!.restartTarget;
      getDb()
        .query(
          "UPDATE daemon_restart_session_snapshots SET pending_messages_json=? WHERE restart_epoch=? AND session_key=?",
        )
        .run(JSON.stringify([due]), epoch, SESSION_KEY);
      changeOwner(change);
      const pause = applyWorkControl(SESSION_KEY, "owner", "hold-old", "!pause");
      expect(applyWorkControl(SESSION_KEY, "owner", "release-old", "!resume " + pause.id).resumed).toBeTrue();
      const dispatcher = dispatcherForRecovery();
      const { send, msg } = liveIntake(dispatcher);
      const seen: string[] = [];
      spyOn(launcher, "startRuntimeSession").mockImplementation(async (options) => {
        seen.push(options.sessionName + "/" + restoredInputText(await deliveredText(options)));
        settleRestartHandoffs(SESSION_KEY, [due.pendingId]);
      });
      try {
        await send(wake);
        msg.info.streamSequence++;
        await send(wake);
        expect(msg.ack).toHaveBeenCalledTimes(2);
        expect(seen).toEqual(["moved/ordinary"]);
        expect(claimed(epoch)).toEqual([]);
        expect(
          restartLedgerDelivered({ sessionKey: SESSION_KEY, restartEpoch: epoch, pendingId: due.pendingId! }),
        ).toBeTrue();
      } finally {
        dispatcher.shutdownAll();
      }
    });
  }

  it("SEC-N27 a renamed paused group transfers only eligible ordinary parts", async () => {
    const { mergeRuntimeSteeringCohort } = await import("./delivery-queue.js");
    const { wake, epoch } = await publishedHold("stable");
    const [held] = dbGetDaemonRestartPendingMessages(epoch, SESSION_KEY) as RuntimeUserMessage[];
    const target = held!.restartTarget!;
    const part = (prompt: string): RuntimeUserMessage => ({
      ...createQueuedRuntimeUserMessage(steeringPrompt(prompt)),
      restartTarget: target,
    });
    const due = part("due");
    const frozen = part("name-bound");
    frozen.launchPrompt = { ...frozen.launchPrompt!, _decisionDeliveryId: "bound" };
    const foreign = part("foreign");
    foreign.restartTarget = { ...target, sessionKey: "agent:main:other" };
    const stale = part("stale");
    stale.restartTarget = { ...target, createdAt: target.createdAt - 1 };
    const supplement = part("supplement");
    supplement.retainedSupplement = true;
    const group = mergeRuntimeSteeringCohort([foreign, stale, frozen, supplement, due], due);
    getDb()
      .query(
        "UPDATE daemon_restart_session_snapshots SET pending_messages_json=? WHERE restart_epoch=? AND session_key=?",
      )
      .run(JSON.stringify([group]), epoch, SESSION_KEY);
    changeOwner("reuse");
    const dispatcher = dispatcherForRecovery();
    const { send, msg, sub } = liveIntake(dispatcher);
    const seen = releasedTexts();
    try {
      const pause = applyWorkControl(SESSION_KEY, "owner", "hold-group", "!pause");
      await send(wake);
      expect(msg.ack).toHaveBeenCalledTimes(1);
      expect(claimed(epoch)).toEqual([due.pendingId!]);
      expect(applyWorkControl(SESSION_KEY, "owner", "release-group", "!resume " + pause.id).resumed).toBeTrue();
      await sub["drainReleased"]();
      await sub["drainReleased"]();
      expect(seen).toEqual(["moved/due"]);
    } finally {
      dispatcher.shutdownAll();
    }
  });

  it("SEC-N23 an already folded credential carrier retains its single claim", async () => {
    const { mergeRuntimeSteeringCohort } = await import("./delivery-queue.js");
    const { wake, epoch, id } = await publishedHold("stable");
    const [held] = dbGetDaemonRestartPendingMessages(epoch, SESSION_KEY) as RuntimeUserMessage[];
    const part = createQueuedRuntimeUserMessage(steeringPrompt("earlier part"));
    const carrier = mergeRuntimeSteeringCohort([part, held!], held!);
    commitRestartLedgerReceipts([{ sessionKey: SESSION_KEY, restartEpoch: epoch, pendingId: part.pendingId! }]);
    getDb()
      .query(
        "UPDATE daemon_restart_session_snapshots SET pending_messages_json=? WHERE restart_epoch=? AND session_key=?",
      )
      .run(JSON.stringify([carrier]), epoch, SESSION_KEY);
    const dispatcher = dispatcherForRecovery();
    try {
      const plan = dispatcher["prepareDaemonRestartResumePrompt"](
        "main",
        {
          ...wake,
          _daemonRestartResume: { ...wake._daemonRestartResume!, pendingOnly: true },
        },
        null,
      );
      expect(plan?.messages.map((m) => m.restartReceipt?.id)).toEqual([id]);
      expect(plan?.messages[0]?.message.content).toBe(carrier.message.content);
    } finally {
      dispatcher.shutdownAll();
    }
  });

  it("SEC-N24 keeps a consumed ordinary copy out of a live pause", async () => {
    const { holdPausedAtom } = await import("./work-pause.js");
    const { epoch } = await publishedHold("stable");
    const atom = createQueuedRuntimeUserMessage({ prompt: "already consumed" });
    atom.restartEpoch = epoch;
    const input = { sessionKey: SESSION_KEY, restartEpoch: epoch, pendingId: atom.pendingId! };
    registerRestartHandoff(SESSION_KEY, atom.pendingId!, epoch);
    settleRestartHandoffs(SESSION_KEY, [atom.pendingId]);
    expect(restartLedgerDelivered(input)).toBeTrue();
    // Confirmation also survives the end of a turn in this process when
    // SQLite refused its provider receipt. Use two copies of that attempt.
    const handoff = await import("./restart-handoff.js");
    const confirmed = createQueuedRuntimeUserMessage({ prompt: "confirmed in memory" });
    confirmed.restartEpoch = epoch;
    confirmed.restartAttempt = "confirmed";
    registerRestartHandoff(SESSION_KEY, confirmed.pendingId!, epoch);
    const ids = [confirmed.pendingId];
    const turn = {
      sessionKey: SESSION_KEY,
      restartReceiptPendingIds: ids,
      restartReceiptAttempt: confirmed.restartAttempt,
    };
    handoff.claimRestartHandoffs(SESSION_KEY, ids, turn, confirmed.restartAttempt);
    getDb().exec(`CREATE TEMP TRIGGER refuse_event BEFORE INSERT ON inbox_item_events
      WHEN NEW.event_type = 'bootstrap_restart_yielded' BEGIN SELECT RAISE(ABORT, 'write refused'); END`);
    try {
      handoff.acknowledgeRestartHandoffs(turn);
    } finally {
      getDb().exec("DROP TRIGGER refuse_event");
      handoff.releaseRestartHandoffs(SESSION_KEY, ids, turn);
    }
    expect(restartLedgerDelivered({ ...input, pendingId: confirmed.pendingId! })).toBeFalse();
    applyWorkControl(SESSION_KEY, "owner", "live", "!pause");
    for (const copy of [atom, { ...atom }, confirmed, { ...confirmed }])
      expect(holdPausedAtom(SESSION_KEY, copy)).toBeTrue();
    expect(getDb().query("SELECT state FROM work_pause_inputs").all()).toEqual([]);
    expect(claimed(epoch)).toEqual([]);
  });

  it("COR-N13 filters the renamed stash by the original owner's consumption", async () => {
    const { recoveryTarget } = await import("./message-types.js");
    const dispatcher = dispatcherForRecovery();
    const { createdAt } = getOrCreateSession(SESSION_KEY, "main", stateDir!, { name: "main" });
    const atom = createQueuedRuntimeUserMessage({
      prompt: "spent",
      [recoveryTarget]: { sessionKey: SESSION_KEY, createdAt },
    });
    const fresh = createQueuedRuntimeUserMessage({
      prompt: "new",
      [recoveryTarget]: { sessionKey: SESSION_KEY, createdAt },
    });
    atom.restartEpoch = "previous";
    registerRestartHandoff(SESSION_KEY, atom.pendingId!, atom.restartEpoch);
    settleRestartHandoffs(SESSION_KEY, [atom.pendingId]);
    dispatcher.stashedMessages.set("main", [atom, fresh]);
    changeOwner("reuse");
    const restart = { restartEpoch: "renamed-stash", reason: "planned" };
    try {
      dbUpsertDaemonRestartEpoch({ ...restart, createdAt: Date.now() });
      dispatcher.recordDaemonRestartSnapshot(restart);
      const saved = dbGetDaemonRestartPendingMessages(restart.restartEpoch, SESSION_KEY) as RuntimeUserMessage[];
      expect(saved.map((m) => m.message.content)).toEqual(["new"]);
    } finally {
      dispatcher.shutdownAll();
    }
  });

  it("COR-N13 partitions a foreign duplicate before deduplicating the stash", async () => {
    const { recoveryTarget } = await import("./message-types.js");
    const { createdAt } = getOrCreateSession(SESSION_KEY, "main", stateDir!, { name: "main" });
    const mine = createQueuedRuntimeUserMessage({
      prompt: "mine",
      [recoveryTarget]: { sessionKey: SESSION_KEY, createdAt },
    });
    const foreign = createQueuedRuntimeUserMessage({
      prompt: "foreign",
      [recoveryTarget]: { sessionKey: "another", createdAt },
    });
    foreign.pendingId = mine.pendingId;
    mine.restartEpoch = foreign.restartEpoch = "partition";
    const stash = new Map([["main", [foreign, mine]]]);
    const session = existingConsumer();
    const generator = createRuntimeMessageGenerator({ sessionName: "main", session, stashedMessages: stash });
    try {
      expect((await generator.next()).value?.message.content).toBe("mine");
      expect(stash.get("main")).toEqual([foreign]);
      session.onTurnComplete?.();
    } finally {
      await generator.return(undefined);
    }
  });

  it("COR-N12 a second pause before claim and a reboot release only the matching generation once", async () => {
    const { reconcilePausedSnapshot, drainReleasedWork } = await import("./work-pause.js");
    const { createdAt } = getOrCreateSession(SESSION_KEY, "main", stateDir!, { name: "main" });
    const atom = (id: string, created: number) => {
      const item = createQueuedRuntimeUserMessage({ ...steeringPrompt(id), prompt: "same body" });
      item.restartTarget = { sessionKey: SESSION_KEY, createdAt: created };
      return item;
    };
    const old = atom("old", createdAt - 1);
    const done = atom("done", createdAt);
    done.clientMessageId = "already-sent";
    const due = atom("due", createdAt);
    const load = mock(() => [old, done, due]);
    const reconcile = () => reconcilePausedSnapshot("mixed-generation", SESSION_KEY, load, [], undefined);
    const state = () =>
      getDb()
        .query(
          `SELECT receipt,session_key,session_created_at,state,json_extract(payload,'$.source.sourceMessageId') AS id
           FROM work_pause_inputs ORDER BY rowid`,
        )
        .values();
    const pause = (id: string) => applyWorkControl(SESSION_KEY, "owner", "hold-" + id, "!pause").id!;
    const resume = (id: string) =>
      expect(applyWorkControl(SESSION_KEY, "owner", "release-" + id, "!resume " + id).resumed).toBeTrue();
    const first = pause("first");
    expect(reconcile()).toBeTrue();
    const receipts = state().map((row) => row[0]);
    expect(new Set(receipts).size).toBe(3);
    const check = (status: string) =>
      expect(state()).toEqual([
        [receipts[0], SESSION_KEY, createdAt - 1, "waiting", "message-old"],
        [receipts[1], SESSION_KEY, createdAt, "recorded", "message-done"],
        [receipts[2], SESSION_KEY, createdAt, status, "message-due"],
      ]);
    check("waiting");
    const seen: unknown[][] = [];
    const drain = (lane?: Parameters<typeof drainReleasedWork>[1]) =>
      drainReleasedWork(async (name, prompt, admitted, key, generation) => {
        const text = await deliveredText({ sessionName: name, prompt, stashedMessages: new Map() }, key);
        seen.push([name, key, generation, admitted, prompt.source?.sourceMessageId, restoredInputText(text)]);
      }, lane);
    resume(first);
    let second = "";
    await drain({
      busy: () => false,
      canClaim: () => true,
      beforeNext: async () => {},
      inLane: async (name, work) => {
        expect(name).toBe("main");
        second = pause("second");
        await work();
      },
    });
    expect(second).toBeTruthy();
    expect(second).not.toBe(first);
    check("waiting");
    changeOwner("reuse");
    closeSessionStore();
    closeRouterDb();
    expect(reconcile()).toBeTrue();
    await drain();
    await drain();
    expect(seen).toEqual([]);
    check("waiting");
    resume(second);
    await drain();
    await drain();
    check("accepted");
    const third = pause("third");
    closeSessionStore();
    closeRouterDb();
    expect(reconcile()).toBeTrue();
    resume(third);
    await drain();
    await drain();
    expect(load).toHaveBeenCalledTimes(1);
    expect(seen).toEqual([["moved", SESSION_KEY, createdAt, true, "message-due", "same body"]]);
    check("accepted");
  });

  it("SEC-N18 paused boot keeps the saved generation and rejects a foreign key", async () => {
    const { markUnhandedAfterFailure } = await import("./host-session.js");
    const { reconcilePausedSnapshot, drainReleasedWork } = await import("./work-pause.js");
    const { created } = getDb()
      .query("SELECT created_at AS created FROM sessions WHERE session_key=?")
      .get(SESSION_KEY) as { created: number };
    const prior = createQueuedRuntimeUserMessage(steeringPrompt("prior"));
    prior.clientMessageId = "spent";
    const old = createQueuedRuntimeUserMessage(steeringPrompt("old"));
    old.clientMessageId = "prepared";
    old.restartTarget = { sessionKey: SESSION_KEY, createdAt: created - 1 };
    const foreign = createQueuedRuntimeUserMessage(steeringPrompt("foreign"));
    foreign.restartTarget = { sessionKey: "different", createdAt: created };
    const atoms = [prior, old, foreign];
    markUnhandedAfterFailure({ currentTurnHandedOff: false, currentTurnPendingIds: [old.pendingId!] }, atoms);
    const pause = applyWorkControl(SESSION_KEY, "owner", "hold", "!pause");
    expect(reconcilePausedSnapshot("old-generation", SESSION_KEY, () => atoms, undefined, undefined)).toBeTrue();
    const states = () =>
      getDb().query("SELECT state, session_created_at AS created FROM work_pause_inputs ORDER BY rowid").all();
    const rows = states();
    expect(rows).toEqual([
      { state: "recorded", created },
      { state: "waiting", created: created - 1 },
    ]);
    expect(applyWorkControl(SESSION_KEY, "owner", "release", "!resume " + pause.id).resumed).toBeTrue();
    const run = mock(async () => {});
    await drainReleasedWork(run);
    const reload = mock(() => atoms);
    expect(reconcilePausedSnapshot("old-generation", SESSION_KEY, reload, undefined, undefined)).toBeTrue();
    expect(reload).not.toHaveBeenCalled();
    await drainReleasedWork(run);
    expect(run).not.toHaveBeenCalled();
    expect(states()).toEqual(rows);
  });

  it("SEC-N18 failed group evidence excludes prior attempts and ends at the first pull", async () => {
    const { markUnhandedAfterFailure } = await import("./host-session.js");
    const { snapshotAttempted } = await import("./work-pause.js");
    const atom = (text: string) => createQueuedRuntimeUserMessage(steeringPrompt(text));
    const prior = atom("prior");
    prior.clientMessageId = "prior";
    const prepared = atom("prepared");
    prepared.clientMessageId = "prepared";
    const replay = atom("replay");
    replay.replay = true;
    const yielded = atom("yielded");
    yielded.yieldedRequest = "yielded";
    const committed = atom("committed");
    committed.restartReceipt = { epoch: "original", key: SESSION_KEY, id: committed.pendingId!, committed: true };
    const group = [prior, prepared, replay, yielded, committed];
    const currentTurnPendingIds = [prepared.pendingId!];
    for (const currentTurnHandedOff of [true, undefined, false]) {
      markUnhandedAfterFailure({ currentTurnPendingIds, currentTurnHandedOff }, group);
      const marked = group.filter((m) => m.unhandedAfterFailure).map((m) => m.message.content);
      expect("marked=" + marked.join(",")).toBe(currentTurnHandedOff === false ? "marked=prepared" : "marked=");
    }
    const withoutPrompt: RuntimeUserMessage = { ...atom("no prompt"), launchPrompt: undefined };
    const unrelated = { ...prior };
    markUnhandedAfterFailure({ currentTurnPendingIds: [], currentTurnHandedOff: false }, [unrelated, withoutPrompt]);
    expect(unrelated.unhandedAfterFailure).toBeUndefined();
    expect(withoutPrompt.unhandedAfterFailure).toBeUndefined();
    markUnhandedAfterFailure({ currentTurnPendingIds: [unrelated.pendingId!], currentTurnHandedOff: false }, [
      unrelated,
    ]);
    expect(unrelated.unhandedAfterFailure).toBeTrue();
    expect(snapshotAttempted(prior, false, false)).toBeTrue();
    expect(snapshotAttempted(prepared, false, undefined)).toBeFalse();
    expect(snapshotAttempted(prepared, true, true)).toBeTrue();
    expect(snapshotAttempted(prepared, true, undefined)).toBeTrue();
    expect(snapshotAttempted(prepared, true, false)).toBeFalse();
    const session = existingConsumer([prepared]);
    const input = createRuntimeMessageGenerator({ sessionName: "main", session, stashedMessages: new Map() });
    try {
      expect((await input.next()).done).toBeFalse();
      expect(session.currentTurnPendingIds).toEqual(currentTurnPendingIds);
      expect(prepared.unhandedAfterFailure).toBeUndefined();
      expect(snapshotAttempted(prepared, false, undefined)).toBeTrue();
    } finally {
      session.onTurnComplete?.();
      await input.return(undefined);
    }
  });

  for (const path of ["control", "host", "retry"]) {
    it(`SEC-N13 separates failed preparation from an unrelated client ID — ${path}`, () => {
      const dispatcher = dispatcherForRecovery();
      const attempted = createQueuedRuntimeUserMessage(steeringPrompt("prior"));
      const prepared = createQueuedRuntimeUserMessage(steeringPrompt("prepared"));
      attempted.clientMessageId = "prior-client";
      prepared.clientMessageId = "prepared-client";
      prepared.unhandedAfterFailure = true;
      const restart = { prompt: "resume", _resumeStashedMessages: true };
      try {
        applyWorkControl(SESSION_KEY, "owner", "hold", "!pause");
        dispatcher.stashedMessages.set("main", [attempted]);
        expect(dispatcher["holdPausedRecovery"]("main", restart, SESSION_KEY)).toBeFalse();
        dispatcher.stashedMessages.set("main", [attempted, prepared]);
        if (path === "retry") {
          getDb().exec(`CREATE TEMP TRIGGER refuse_input BEFORE INSERT ON work_pause_inputs
            WHEN NEW.state='waiting' BEGIN SELECT RAISE(ABORT,'database or disk is full'); END`);
        }
        if (path === "control") dispatcher.stopPausedWork([SESSION_KEY]);
        else expect(dispatcher["holdPausedRecovery"]("main", restart, SESSION_KEY)).toBeTrue();
        if (path === "retry") {
          expect(dispatcher["failedSuccessorTransfers"].size).toBe(1);
          expect(getDb().query("SELECT state FROM work_pause_inputs").all()).toEqual([]);
          clearPauseFaults();
          dispatcher.retryPausedSuccessors();
          dispatcher.retryPausedSuccessors();
        }
        const rows = getDb().query("SELECT state FROM work_pause_inputs ORDER BY rowid").all() as { state: string }[];
        expect("attempts=" + rows.map((row) => row.state).join(",")).toBe("attempts=recorded,waiting");
        expect(dispatcher.stashedMessages.size).toBe(0);
        expect(dispatcher["failedSuccessorTransfers"].size).toBe(0);
      } finally {
        clearPauseFaults();
        dispatcher.shutdownAll();
      }
    });
  }

  for (const event of ["preparing", "unacknowledged", "acknowledged"]) {
    it(`CONC-N1 interrupt across restart receipts — ${event}`, () => {
      const active = createQueuedRuntimeUserMessage(steeringPrompt("active"));
      const next = createQueuedRuntimeUserMessage(steeringPrompt("next"));
      const fresh = createQueuedRuntimeUserMessage(steeringPrompt("fresh"));
      const session = existingConsumer([active, next, fresh]);
      active.restartReceipt = {
        epoch: "restart",
        key: SESSION_KEY,
        id: active.pendingId!,
        committed: event !== "preparing",
      };
      next.restartReceipt = { epoch: "restart", key: SESSION_KEY, id: next.pendingId! };
      session.currentTurnPendingIds = [active.pendingId!];
      session.currentTurnHandedOff = event !== "preparing";
      session.currentTurnProviderAcknowledged = event === "acknowledged";
      session.turnActive = true;
      const successor = prepareRuntimeInterruptSuccessor("main", session);
      expect("interrupt selection=" + (successor?.message.message.content ?? "deferred")).toBe(
        event === "acknowledged" ? "interrupt selection=next" : "interrupt selection=deferred",
      );
      expect(session.pendingMessages).toEqual([active, next, fresh]);
      expect(session.currentTurnSuperseded).toBeFalsy();
    });
  }

  it("CONC-N1 failed claim keeps the preparing input ahead of a fresh interrupt", async () => {
    const { stashPendingRuntimeMessages } = await import("./host-session.js");
    const { wake, epoch, id } = await publishedHold("reuse", false, true);
    const dispatcher = dispatcherForRecovery();
    const first = dispatcher["prepareDaemonRestartResumePrompt"]("moved", wake, null)!.messages[0]!;
    const later = createQueuedRuntimeUserMessage(steeringPrompt("held-second"));
    const session = existingConsumer([first]);
    const { stashedMessages } = dispatcher;
    let selected = "not checked";
    const generator = createRuntimeMessageGenerator({
      sessionName: "moved",
      session,
      stashedMessages,
      transformTurnPrompt: ({ combinedPrompt }) => {
        session.pendingMessages.push(later);
        const next = prepareRuntimeInterruptSuccessor("moved", session);
        selected = next ? "interrupt" : "defer";
        // Reproduce the dispatcher's supersession decision before the final claim.
        if (next) session.currentTurnSuperseded = true;
        refuseClaim();
        return combinedPrompt;
      },
    });
    try {
      await expect(generator.next()).rejects.toThrow("database or disk is full");
      expect(session.durableTurnPreparationFailed).toBeTrue();
      expect(claimed(epoch)).toEqual([]);
      const kept = stashPendingRuntimeMessages("moved", session, stashedMessages);
      expect(`claim failure: ${selected}, kept=${kept}`).toBe("claim failure: defer, kept=2");
      expect(stashedMessages.get("moved")?.map((m) => m.pendingId)).toEqual([id, later.pendingId]);
      clearPauseFaults();
      const live = existingConsumer();
      const retry = createRuntimeMessageGenerator({ sessionName: "moved", session: live, stashedMessages });
      const bodies: string[] = [];
      for (const expected of [id, later.pendingId]) {
        bodies.push((await retry.next()).value?.message.content ?? "");
        expect(live.currentTurnPendingIds).toEqual([expected!]);
        live.onTurnComplete?.();
      }
      await retry.return(undefined);
      expect(bodies.flatMap((body) => body.match(/held-original|held-second/g) ?? [])).toEqual([
        "held-original",
        "held-second",
      ]);
      expect(claimed(epoch)).toEqual([id]);
    } finally {
      clearPauseFaults();
      dispatcher.shutdownAll();
    }
  });

  for (const order of ["restored first", "fresh first", "two restored", "two fresh"]) {
    const phases = order === "two fresh" ? ["healthy"] : ["healthy", "paused", "between pulls", "second preparation"];
    if (order === "restored first")
      phases.push(
        "trace blocked",
        "boot prepared",
        "boot queued",
        "boot missing target",
        "published",
        "published repair",
        "published recreated",
        "published vacant",
        "published reused",
        "published vacant repair",
        "published reused repair",
      );
    for (const scenario of phases) {
      const published = scenario.startsWith("published");
      const renamed = scenario.startsWith("published vacant") || scenario.startsWith("published reused");
      const destination = renamed ? "renamed" : "moved";
      const repair = published && scenario.endsWith(" repair");
      const traceFault = scenario === "trace blocked" || published;
      const reboot = scenario.startsWith("boot ") || published;
      const blocked = traceFault || reboot;
      const phase = scenario === "boot queued" ? "between pulls" : blocked ? "second preparation" : scenario;
      const label = published
        ? `${renamed ? "CONC-B2" : "CONC-B1"} pause after publication — ${scenario}`
        : blocked
          ? `SEC-N18 occupied recovery slot — ${scenario}`
          : `SEC-N13 compatible inputs after ACK — ${order} — ${phase}`;
      it(label, async () => {
        const pause = phase !== "healthy";
        const late = phase === "between pulls" || phase === "second preparation";
        const freshOnly = order === "two fresh";
        const restoredOnly = order === "two restored";
        const held = freshOnly ? undefined : await publishedHold("reuse", restoredOnly, true);
        if (!held) changeOwner("reuse");
        const ids = held
          ? (dbGetDaemonRestartPendingMessages(held.epoch, SESSION_KEY) as RuntimeUserMessage[]).map(
              (m) => m.pendingId!,
            )
          : [];
        expect(ids.length).toBe(restoredOnly ? 2 : freshOnly ? 0 : 1);
        let now = Date.now();
        const makeDispatcher = () => dispatcherForRecovery({ getConfigModel: () => "sonnet", now: () => now });
        let dispatcher = makeDispatcher();
        let { sub } = liveIntake(dispatcher);
        let secondId: string | undefined;
        let traceFailures = 0;
        let blockedTarget: RuntimeUserMessage["restartTarget"];
        const loop = spyOn(hostLoop, "runRuntimeEventLoop");
        const delivered: string[] = [];
        const release = mock(() => {});
        const commit = mock(() => {});
        const initialPull = Promise.withResolvers<void>();
        const resumedPull = Promise.withResolvers<void>();
        let control: Awaited<ReturnType<typeof pauseMoved>> | undefined;
        let starts = 0;
        const firstClaims = late && order !== "fresh first" ? ids.slice(0, 1) : [];
        const owner = getDb()
          .query("SELECT session_key, created_at AS session_created_at FROM sessions WHERE session_key=?")
          .get(SESSION_KEY) as { session_key: string; session_created_at: number };
        const firstBody = order === "fresh first" ? "held-second" : "held-original";
        const markers = () => delivered.flatMap((body) => body.match(/held-original|held-second/g) ?? []);
        const pulls: string[][] = [];
        const failWaiting = async () => {
          getDb().exec(`CREATE TEMP TRIGGER refuse_input BEFORE INSERT ON work_pause_inputs
            WHEN NEW.state='waiting' BEGIN SELECT RAISE(ABORT,'database or disk is full'); END`);
          control = await pauseMoved(sub, now);
        };
        spyOn(modelBrokerPlanning, "planRuntimeModelBrokerRoute").mockResolvedValue(undefined);
        spyOn(runtimeRequestBuilder, "buildRuntimeStartRequest").mockImplementation(async (options) => {
          const original = starts++ === 0;
          if (renamed && !original) {
            expect(options.sessionName).toBe(destination);
            expect(options.streamingSession.sessionKey).toBe(SESSION_KEY);
          }
          const session = options.streamingSession;
          const input = createRuntimeMessageGenerator({
            sessionName: options.sessionName,
            session,
            stashedMessages: options.stashedMessages,
            beforeStashPull: options.beforeStashPull,
            traceTurnStart: async ({ combinedPrompt, deliverableMessages }) => {
              if (!traceFault || !original || delivered.length !== 1) return;
              const { recordAdapterRequestTrace } = await import("../session-trace/runtime-trace.js");
              const db = getDb();
              db.exec(`CREATE TEMP TRIGGER reject_second_trace BEFORE INSERT ON session_turns
                WHEN NEW.turn_id='refused-B' BEGIN SELECT RAISE(ABORT,'trace write refused'); END`);
              try {
                const trace = recordAdapterRequestTrace({
                  sessionKey: SESSION_KEY,
                  sessionName: "moved",
                  turnId: "refused-B",
                  prompt: combinedPrompt,
                  systemPrompt: "fixture",
                  cwd: stateDir!,
                  resume: false,
                  fork: false,
                  hasHooks: false,
                  pluginNames: [],
                  mcpServerNames: [],
                  hasRemoteSpawn: false,
                  pendingIds: deliverableMessages.map((m) => m.pendingId!),
                });
                if (!trace) {
                  traceFailures++;
                  throw new Error("Failed to persist the adapter request for runtime turn refused-B");
                }
                return trace;
              } finally {
                db.exec("DROP TRIGGER reject_second_trace");
              }
            },
            transformTurnPrompt: async ({ combinedPrompt }) => {
              if (
                original &&
                !control &&
                (phase === "paused" || (phase === "second preparation" && delivered.length === 1))
              ) {
                if (!traceFault) await failWaiting();
                return { prompt: combinedPrompt, release, commit };
              }
              return combinedPrompt;
            },
          });
          spyOn(options.runtimeProvider, "startSession").mockReturnValue({
            provider: "claude",
            interrupt: async () => {},
            events: (async function* () {
              await (original ? initialPull : resumedPull).promise;
              // Observe every provider pull, including a legitimate fold after release.
              for (;;) {
                const next = await input.next();
                if (next.done) break;
                delivered.push(next.value.message.content);
                const turn = new Set(session.currentTurnPendingIds);
                pulls.push([...turn]);
                if (blocked && original && delivered.length === 1) {
                  // A is running. Reserve the other slot through normal interactive admission.
                  secondId = session.pendingMessages.find((m) => m.message.content.includes("held-second"))?.pendingId;
                  expect(secondId).toBeTruthy();
                  if (scenario === "boot missing target") {
                    // Ordinary intake may already have bound B. Exercise the host fallback in isolation.
                    const types = await import("./message-types.js");
                    const second = session.pendingMessages.find((m) => m.pendingId === secondId)!;
                    delete second.launchPrompt![types.recoveryTarget];
                    expect(second.launchPrompt![types.recoveryTarget]).toBeUndefined();
                  }
                  expect(await dispatcher["reserveRuntimeSessionStart"]("busy", steeringPrompt("busy"))).toBeTrue();
                  expect(dispatcher["getRuntimeSessionPoolUsedSlots"]()).toBe(2);
                }
                if (original && phase === "between pulls" && delivered.length === 1) await failWaiting();
                const last = session.pendingMessages.every((m) => m.pendingId && turn.has(m.pendingId));
                session.onTurnComplete?.();
                if (last) session.done = true;
              }
              yield* [];
            })(),
          });
          return { runtimeRequest: {}, toolContext: {} } as never;
        });
        const a = held?.wake ?? steeringPrompt("held-original");
        const b = steeringPrompt("held-second");
        const requests = restoredOnly ? [a] : order === "fresh first" ? [b, a] : [a, b];
        const receipts = requests.map((request, index) => {
          const name = request === held?.wake ? "main" : "moved";
          const msg = {
            subject: "session." + name + ".prompt",
            info: { streamSequence: 100 + index },
            ack: mock(() => {}),
            nak: mock(() => {}),
            working: mock(() => {}),
          };
          return { request, name, msg };
        });
        const checkAcks = () => {
          for (const { msg } of receipts) {
            expect(msg.ack).toHaveBeenCalledTimes(1);
            expect(msg.nak).not.toHaveBeenCalled();
          }
        };
        try {
          for (const { request, name, msg } of receipts) {
            sub["schedulePromptDispatch"](name, structuredClone(request), msg as never);
            await sub["sessionDispatchTails"].get(name);
          }
          checkAcks();
          expect(loop).toHaveBeenCalledTimes(1);
          initialPull.resolve();
          try {
            await loop.mock.results[0]!.value;
          } catch (error) {
            if (!pause) throw error;
            expect(String(error)).toContain(
              traceFault ? "Failed to persist the adapter request" : "database or disk is full",
            );
          }
          const rows = () =>
            getDb().query("SELECT state FROM work_pause_inputs WHERE state!='recorded' ORDER BY rowid").all();
          if (pause) {
            if (blocked) {
              expect(dispatcher.streamingSessions.size).toBe(0);
              expect([...dispatcher.startReservations]).toEqual(["busy"]);
              expect(dispatcher["capacityBlockedRestarts"].has("moved")).toBeTrue();
              expect(dispatcher["failedSuccessorTransfers"].size).toBe(0);
              const stash = dispatcher.stashedMessages.get("moved")!;
              expect(stash.map((m) => m.pendingId)).toEqual([secondId!]);
              const types = await import("./message-types.js");
              blockedTarget = stash[0]!.launchPrompt?.[types.recoveryTarget];
              // A prepared copy can already be marked by the stash helper. The queued
              // input has no client ID, so only the host finalizer can mark it here.
              if (scenario === "boot queued" || scenario === "boot missing target") {
                expect(stash[0]!.unhandedAfterFailure ? "host marked" : "host unmarked").toBe("host marked");
              }
              if (scenario === "boot missing target") {
                const bound =
                  blockedTarget?.sessionKey === owner.session_key &&
                  blockedTarget.createdAt === owner.session_created_at;
                expect(bound ? "host bound" : "host unbound").toBe("host bound");
              }
              expect(!!stash[0]!.clientMessageId).toBe(phase === "second preparation");
              expect(traceFailures).toBe(traceFault ? 1 : 0);
              if (traceFault && !published) {
                control = await pauseMoved(sub, now);
                expect(control.ack).toHaveBeenCalledTimes(1);
              }
            }
            if (!published) expect(control?.nak).toHaveBeenCalledTimes(traceFault ? 0 : 1);
            expect(release).toHaveBeenCalledTimes(phase === "between pulls" ? 0 : 1);
            expect(commit).not.toHaveBeenCalled();
            expect(markers()).toEqual(late ? [firstBody] : []);
            expect(claimed(held!.epoch)).toEqual(firstClaims);
            if (late) {
              expect(pulls).toHaveLength(1);
              expect(pulls[0]).toHaveLength(1);
              if (firstClaims.length) expect(pulls[0]).toEqual(firstClaims);
            }
            if (!traceFault) {
              expect(rows()).toEqual([]);
              now += 61_000;
              await sub["drainReleased"]();
              await sub["drainReleased"]();
              expect(rows()).toEqual([]);
              expect(claimed(held!.epoch)).toEqual(firstClaims);
              clearPauseFaults();
            }
            if (blocked && !published) dispatcher["releaseRuntimeSessionStartReservation"]("busy");
            const deliveries: Array<(typeof receipts)[number]["msg"]> = [];
            let publishedWake: RuntimeLaunchPrompt | undefined;
            if (reboot) {
              expect(dispatcher["capacityBlockedRestarts"].has("moved")).toBeTrue();
              const restart = { restartEpoch: "blocked-boot", reason: "planned" };
              dbUpsertDaemonRestartEpoch({ ...restart, createdAt: Date.now() });
              dispatcher.stopPoolReclaimer();
              expect(dispatcher.recordDaemonRestartSnapshot(restart)).toBe(1);
              // Releasing busy first would drain the old host's blocked restart.
              // Let shutdown cancel the reservation without admitting a new turn.
              dispatcher.shutdownAll();
              expect(loop).toHaveBeenCalledTimes(1);
              closeSessionStore();
              closeRouterDb();
              dispatcher = makeDispatcher();
              sub = liveIntake(dispatcher).sub;
              const snapshot = dbGetDaemonRestartSessionSnapshot(restart.restartEpoch, SESSION_KEY)!;
              const saved = dbGetDaemonRestartPendingMessages(
                restart.restartEpoch,
                SESSION_KEY,
              ) as RuntimeUserMessage[];
              expect(saved.map((m) => m.pendingId)).toEqual([secondId!]);
              const savedSecond = saved[0]!;
              expect(savedSecond.unhandedAfterFailure).toBeTrue();
              expect({
                session_key: savedSecond.restartTarget?.sessionKey,
                session_created_at: savedSecond.restartTarget?.createdAt,
              }).toEqual(owner);
              expect(!!savedSecond.clientMessageId).toBe(phase === "second preparation");
              expect(snapshot.metadata?.currentTurnPendingIds ?? []).toEqual([]);
              const sent: RuntimeLaunchPrompt[] = [];
              const publish = mock(async (_name: string, payload: RuntimeLaunchPrompt) => {
                sent.push(payload);
              });
              await deliverDaemonRestartSessionEvent(
                { sessionName: "moved", sessionKey: SESSION_KEY, kind: "active", ...restart, snapshot },
                {
                  hasDelivery: dbHasDaemonRestartResumeDelivery,
                  markDelivered: dbMarkDaemonRestartResumeDelivered,
                  isTerminalTaskSession: () => false,
                  resolveSource: () => undefined,
                  publish,
                },
              );
              if (published) {
                expect(savedSecond.credentialDeadline).toBeUndefined();
                expect(sent).toHaveLength(1);
                publishedWake = structuredClone(sent[0]!);
                expect(dbHasDaemonRestartResumeDelivery(restart.restartEpoch, SESSION_KEY)).toBeTrue();
                const ledger = { sessionKey: SESSION_KEY, restartEpoch: restart.restartEpoch, pendingId: secondId! };
                expect(restartLedgerDelivered(ledger)).toBeFalse();
                // Keep the subject on the original name. Change ownership before intake captures it.
                if (renamed) {
                  renameSessionName(SESSION_KEY, destination);
                  if (scenario.startsWith("published reused"))
                    getOrCreateSession("agent:main:replacement", "main", stateDir!, { name: "moved" });
                }
                if (scenario === "published recreated") {
                  getDb().query("UPDATE sessions SET created_at=created_at+1000 WHERE session_key=?").run(SESSION_KEY);
                }
                const enqueue = (streamSequence: number) => {
                  const msg = {
                    subject: "session.moved.prompt",
                    info: { streamSequence },
                    ack: mock(() => {}),
                    nak: mock(() => {}),
                    working: mock(() => {}),
                  };
                  deliveries.push(msg);
                  sub["schedulePromptDispatch"]("moved", structuredClone(sent[0]!), msg as never);
                  return sub["sessionDispatchTails"].get("moved")!;
                };
                const tail = Promise.withResolvers<void>();
                sub["sessionDispatchTails"].set("moved", tail.promise);
                const dispatch = enqueue(300);
                try {
                  control = await pauseMoved(sub, now, destination);
                  expect(control.ack).toHaveBeenCalledTimes(1);
                  expect(control.nak).not.toHaveBeenCalled();
                  expect(deliveries[0]!.ack).not.toHaveBeenCalled();
                  if (repair) {
                    getDb().exec(`CREATE TEMP TRIGGER refuse_input BEFORE INSERT ON work_pause_inputs
                      WHEN NEW.state='waiting' BEGIN SELECT RAISE(ABORT,'database or disk is full'); END`);
                  }
                } finally {
                  tail.resolve();
                }
                await dispatch;
                if (repair) {
                  await sub["drainReleased"]();
                  expect(deliveries[0]!.ack).not.toHaveBeenCalled();
                  expect(claimed(restart.restartEpoch)).toEqual([]);
                  expect(rows()).toEqual([]);
                  clearPauseFaults();
                  await sub["drainReleased"]();
                }
                await enqueue(300);
                await enqueue(301);
                expect(sub["pendingRestarts"].size).toBe(0);
                expect(restartLedgerDelivered(ledger)).toBeFalse();
                for (const msg of deliveries) {
                  expect(msg.ack).toHaveBeenCalledTimes(1);
                  expect(msg.nak).not.toHaveBeenCalled();
                }
              } else {
                expect(publish).not.toHaveBeenCalled();
                expect(
                  getDb()
                    .query("SELECT COUNT(*) AS n FROM work_pause_snapshots WHERE restart_epoch=?")
                    .get(restart.restartEpoch),
                ).toEqual({ n: 1 });
              }
            }
            await sub["drainReleased"]();
            expect(markers()).toEqual(late ? [firstBody] : []);
            const waiting = rows();
            const waitingOwners = getDb()
              .query("SELECT session_key, session_created_at FROM work_pause_inputs WHERE state='waiting'")
              .all();
            const waitingClaims = claimed(held!.epoch);
            const secondRow = () =>
              getDb()
                .query(
                  "SELECT state FROM work_pause_inputs WHERE json_extract(payload,'$.prompt') LIKE '%held-second%'",
                )
                .all() as { state: string }[];
            const beforeRelease = blocked
              ? secondRow()
                  .map((row) => row.state)
                  .join(",")
              : "";
            releaseMoved(now);
            if (renamed) {
              const first = sub["drainReleased"]();
              await sub["drainReleased"]();
              await first;
            } else await sub["drainReleased"]();
            await sub["drainReleased"]();
            resumedPull.resolve();
            for (const result of loop.mock.results.slice(1)) await result.value;
            await sub["drainReleased"]();
            for (const msg of deliveries) expect(msg.ack).toHaveBeenCalledTimes(1);
            if (scenario === "published recreated") {
              expect(rows()).toEqual([]);
              expect(claimed("blocked-boot")).toEqual([]);
              expect(markers()).toEqual(["held-original"]);
              expect(claimed(held!.epoch)).toEqual(ids);
              checkAcks();
              return;
            }
            if (blocked) {
              const result = `B=${beforeRelease}->${secondRow()
                .map((row) => row.state)
                .join(",")} bodies=${markers().join(",")}`;
              expect(result).toBe("B=waiting->accepted bodies=held-original,held-second");
              if (published) {
                expect(claimed("blocked-boot")).toEqual([secondId!]);
                // Replan a fresh transport copy after release, without intake receipt deduplication.
                expect(dispatcher["prepareDaemonRestartResumePrompt"](destination, publishedWake!, null)).toBeNull();
              }
              expect(blockedTarget).toEqual({ sessionKey: owner.session_key, createdAt: owner.session_created_at });
              expect(dispatcher["capacityBlockedRestarts"].size).toBe(0);
              expect(dispatcher.pendingStartSessions.size).toBe(0);
            }
            if (late) {
              const trace = `successor pulls=${pulls.length} bodies=${markers().join(",")} waiting=${waiting.length}`;
              expect(trace).toBe(
                `successor pulls=2 bodies=${firstBody},${order === "fresh first" ? "held-original" : "held-second"} waiting=1`,
              );
              expect(waitingOwners).toEqual([owner]);
              expect(waitingClaims).toEqual(ids);
              expect(pulls[1]).toHaveLength(1);
              expect(pulls[1]).not.toEqual(pulls[0]);
            }
            expect(markers().sort()).toEqual(["held-original", "held-second"]);
            expect(waiting).toEqual(Array(late ? 1 : 2).fill({ state: "waiting" }));
            expect(rows()).toEqual(Array(late ? 1 : 2).fill({ state: "accepted" }));
          } else {
            expect(delivered.length).toEqual(freshOnly ? 1 : 2);
            if (freshOnly) expect(delivered[0]).toContain("[queued messages]");
          }
          expect(markers()).toEqual(
            order === "fresh first" ? ["held-second", "held-original"] : ["held-original", "held-second"],
          );
          if (held) expect(claimed(held.epoch)).toEqual(ids);
          checkAcks();
          expect(dispatcher.streamingSessions.size).toBe(0);
          expect(dispatcher.stashedMessages.size).toBe(0);
          expect(dispatcher.startReservations.size).toBe(0);
          expect(dispatcher["failedSuccessorTransfers"].size).toBe(0);
        } finally {
          initialPull.resolve();
          resumedPull.resolve();
          clearPauseFaults();
          dispatcher.shutdownAll();
        }
      });
    }
  }

  for (const fault of ["claim", "insert"]) {
    it(`SEC-N13 host recovers through an active pause after ACK — ${fault}`, async () => {
      const { wake, epoch, id } = await publishedHold();
      let now = Date.now();
      const dispatcher = dispatcherForRecovery({ getConfigModel: () => "sonnet", now: () => now });
      const { send, msg, sub } = liveIntake(dispatcher);
      const loop = spyOn(hostLoop, "runRuntimeEventLoop");
      const delivered: string[] = [];
      let pull!: () => void;
      const afterControl = new Promise<void>((resolve) => {
        pull = resolve;
      });
      spyOn(modelBrokerPlanning, "planRuntimeModelBrokerRoute").mockResolvedValue(undefined);
      spyOn(runtimeRequestBuilder, "buildRuntimeStartRequest").mockImplementation(async (options) => {
        // Both event loops consume the real launcher queues. Only the provider is simulated.
        const session = options.streamingSession;
        const input = createRuntimeMessageGenerator({
          sessionName: options.sessionName,
          session,
          stashedMessages: options.stashedMessages,
          beforeStashPull: options.beforeStashPull,
        });
        spyOn(options.runtimeProvider, "startSession").mockReturnValue({
          provider: "claude",
          interrupt: async () => {},
          events: (async function* () {
            await afterControl;
            const next = await input.next();
            if (!next.done) {
              delivered.push(options.sessionName + "/" + restoredInputText(next.value.message.content));
              session.onTurnComplete?.();
              session.done = true;
              await input.next();
            }
            yield* [];
          })(),
        });
        return { runtimeRequest: {}, toolContext: {} } as never;
      });
      try {
        await send(wake);
        expect(msg.ack).toHaveBeenCalledTimes(1);
        expect(loop).toHaveBeenCalledTimes(1);
        if (fault === "claim") refuseClaim();
        else
          getDb().exec(`CREATE TEMP TRIGGER refuse_input BEFORE INSERT ON work_pause_inputs
          WHEN NEW.state='waiting' BEGIN SELECT RAISE(ABORT,'database or disk is full'); END`);
        const control = await pauseMoved(sub, now);
        expect(control.nak).toHaveBeenCalledTimes(1);
        pull();
        try {
          await loop.mock.results[0]!.value;
        } catch (error) {
          expect(String(error)).toContain("database or disk is full");
        }
        expect(claimed(epoch)).toEqual([]);
        expect(delivered).toEqual([]);
        expect(dispatcher.streamingSessions.size).toBe(0);
        now += 61_000;
        await sub["drainReleased"]();
        expect(claimed(epoch)).toEqual([]);
        clearPauseFaults();
        // The control and wake are never redelivered. Stay paused through storage recovery.
        await sub["drainReleased"]();
        expect(claimed(epoch)).toEqual([id]);
        expect(delivered).toEqual([]);
        expect(getDb().query("SELECT state FROM work_pause_inputs").all()).toEqual([{ state: "waiting" }]);
        releaseMoved(now);
        await sub["drainReleased"]();
        await sub["drainReleased"]();
        expect(loop).toHaveBeenCalledTimes(2);
        await loop.mock.results[1]!.value;
        expect(delivered).toEqual(["moved/held-original"]);
        expect(claimed(epoch)).toEqual([id]);
        expect(getDb().query("SELECT state FROM work_pause_inputs").all()).toEqual([{ state: "accepted" }]);
        expect(dispatcher.stashedMessages.size).toBe(0);
        expect(dispatcher.startReservations.size).toBe(0);
        expect(dispatcher["failedSuccessorTransfers"].size).toBe(0);
        expect(msg.ack).toHaveBeenCalledTimes(1);
        expect(msg.nak).not.toHaveBeenCalled();
      } finally {
        pull();
        clearPauseFaults();
        dispatcher.shutdownAll();
      }
    });

    for (const order of ["queue", "wake", "deferred"]) {
      it(`B11 second paused input rolls back the whole batch — ${order} — ${fault}`, async () => {
        const { wake, epoch, id } = await publishedHold("reuse", true);
        const saved = dbGetDaemonRestartPendingMessages(epoch, SESSION_KEY) as RuntimeUserMessage[];
        const ids = saved.map((m) => m.pendingId);
        expect(ids).toHaveLength(2);
        expect(ids[0]).toBe(id);
        expect(ids[1]).not.toBe(id);
        const now = Date.now();
        const dispatcher = dispatcherForRecovery({ getConfigModel: () => "sonnet" });
        const { send, sub, msg } = liveIntake(dispatcher);
        const rows = () =>
          getDb().query("SELECT state FROM work_pause_inputs WHERE state != 'recorded' ORDER BY rowid").all();
        spyOn(modelBrokerPlanning, "planRuntimeModelBrokerRoute").mockResolvedValue(undefined);
        if (fault === "claim")
          getDb().exec(`CREATE TEMP TRIGGER refuse_claim BEFORE UPDATE OF metadata_json ON daemon_restart_session_snapshots
          WHEN json_array_length(NEW.metadata_json,'$.claimedHeldInputs')=2
          BEGIN SELECT RAISE(ABORT,'database or disk is full'); END`);
        else
          getDb().exec(`CREATE TEMP TRIGGER refuse_input BEFORE INSERT ON work_pause_inputs
          WHEN NEW.state='waiting' AND instr(NEW.payload,'held-second')>0
          BEGIN SELECT RAISE(ABORT,'database or disk is full'); END`);
        const build = spyOn(runtimeRequestBuilder, "buildRuntimeStartRequest").mockImplementation(async (options) => {
          spyOn(options.runtimeProvider, "startSession").mockImplementation((): never => {
            throw new Error("Unexpected provider start");
          });
          await pauseMoved(sub, now);
          return { runtimeRequest: {} } as never;
        });
        try {
          if (order === "deferred") {
            const redirected: RuntimeLaunchPrompt = {
              ...wake,
              _daemonRestartResume: { ...wake._daemonRestartResume!, pendingOnly: true },
            };
            const start = dispatcher["prepareDaemonRestartResumePrompt"]("moved", redirected, null)!;
            dispatcher.deferredAfterTaskStarts.set("moved", [
              { prompt: start.prompt, restartMessages: start.messages },
            ]);
          }
          if (order !== "queue") await pauseMoved(sub, now);
          if (order !== "deferred") await send(wake);
          expect(build).toHaveBeenCalledTimes(order === "queue" ? 1 : 0);
          expect(msg.ack).not.toHaveBeenCalled();
          expect(claimed(epoch)).toEqual([]);
          expect(rows()).toEqual([]);
          if (order === "deferred") {
            expect(
              dispatcher.deferredAfterTaskStarts.get("moved")![0]!.restartMessages!.map((m) => m.pendingId),
            ).toEqual(ids);
          }
          clearPauseFaults();
          const seen = releasedTexts();
          if (order === "deferred") dispatcher.stopPausedWork([SESSION_KEY]);
          await sub["drainReleased"]();
          expect(dispatcher.deferredAfterTaskStarts.size).toBe(0);
          expect(msg.ack).toHaveBeenCalledTimes(order === "deferred" ? 0 : 1);
          expect(claimed(epoch)).toEqual(ids);
          expect(rows()).toEqual([{ state: "waiting" }, { state: "waiting" }]);
          expect(seen).toEqual([]);
          releaseMoved(now + 61000);
          await sub["drainReleased"]();
          await sub["drainReleased"]();
          msg.info.streamSequence++;
          await send(wake);
          expect(msg.ack).toHaveBeenCalledTimes(order === "deferred" ? 1 : 2);
          expect(msg.nak).not.toHaveBeenCalled();
          expect(seen).toEqual(["moved/held-original", "moved/held-second"]);
          expect(claimed(epoch)).toEqual(ids);
          expect(rows()).toEqual([{ state: "accepted" }, { state: "accepted" }]);
        } finally {
          clearPauseFaults();
          dispatcher.shutdownAll();
        }
      });
    }
  }

  for (const stage of ["intake", "handoff"]) {
    it(`B11 mixed queue preserves ordinary inputs on rollback — ${stage}`, async () => {
      const { wake, epoch, id } = await publishedHold();
      const dispatcher = dispatcherForRecovery();
      const atom = dispatcher["prepareDaemonRestartResumePrompt"]("moved", wake, null)!.messages[0]!;
      const ordinary = createQueuedRuntimeUserMessage({
        prompt: "second-ordinary",
        source: SOURCE,
        deliveryBarrier: "after_response",
      });
      const session = existingConsumer([atom, ordinary]);
      const release = mock(() => {});
      const commit = mock(() => {});
      const pause = () => applyWorkControl(SESSION_KEY, "owner", "hold", "!pause");
      if (stage === "intake") pause();
      getDb().exec(`CREATE TEMP TRIGGER refuse_input BEFORE INSERT ON work_pause_inputs
         WHEN instr(NEW.payload,'second-ordinary')>0
         BEGIN SELECT RAISE(ABORT,'second write failed'); END`);
      try {
        const input = createRuntimeMessageGenerator({
          sessionName: "moved",
          session,
          stashedMessages: dispatcher.stashedMessages,
          transformTurnPrompt: ({ combinedPrompt }) => {
            pause();
            return { prompt: combinedPrompt, release, commit };
          },
        });
        await expect(input.next()).rejects.toThrow("second write failed");
        expect(claimed(epoch)).toEqual([]);
        expect(getDb().query("SELECT state FROM work_pause_inputs").all()).toEqual([]);
        expect(session.pendingMessages.map((m) => m.pendingId)).toEqual([id, ordinary.pendingId]);
        expect(session.durableTurnPreparationFailed).toBeTrue();
        expect(commit).not.toHaveBeenCalled();
        expect(release).toHaveBeenCalledTimes(stage === "handoff" ? 1 : 0);
      } finally {
        clearPauseFaults();
        dispatcher.shutdownAll();
      }
    });
  }

  for (const destination of ["generator", "pause", "committed"]) {
    it(`SEC-N16 claims the original pending receipt across epochs — ${destination}`, async () => {
      const { wake, epoch, id } = await publishedHold();
      const dispatcher = dispatcherForRecovery();
      const first = dispatcher["prepareDaemonRestartResumePrompt"]("moved", wake, null)!.messages[0]!;
      const e2 = "epoch-2";
      const { dbClaimRestartHeldInputs } = await import("../router/router-db.js");
      if (destination === "committed") {
        dbClaimRestartHeldInputs([first.restartReceipt!]);
        first.restartReceipt!.committed = true;
      }
      dispatcher.stashedMessages.set("moved", [first]);
      dbUpsertDaemonRestartEpoch({ restartEpoch: e2, reason: "test", createdAt: Date.now() });
      dispatcher.recordDaemonRestartSnapshot({ restartEpoch: e2, reason: "test" });
      dispatcher.stashedMessages.clear();
      const next: RuntimeLaunchPrompt = {
        ...wake,
        _daemonRestartResume: { ...wake._daemonRestartResume!, restartEpoch: e2, pendingOnly: true },
      };
      try {
        if (destination === "pause") {
          const { holdPausedInput } = await import("./work-pause.js");
          applyWorkControl(SESSION_KEY, "owner", "hold", "!pause");
          refuseClaim();
          expect(() => holdPausedInput(SESSION_KEY, next, { admitted: true })).toThrow();
          expect(claimed(epoch)).toEqual([]);
          expect(claimed(e2)).toEqual([]);
          clearPauseFaults();
          expect(holdPausedInput(SESSION_KEY, next, { admitted: true })).toBeTrue();
        } else {
          const messages = dispatcher["prepareDaemonRestartResumePrompt"]("moved", next, null)?.messages ?? [];
          expect(messages.map((m) => m.restartReceipt?.epoch)).toEqual([destination === "committed" ? e2 : epoch]);
          const session = existingConsumer(messages);
          const input = createRuntimeMessageGenerator({
            sessionName: "moved",
            session,
            stashedMessages: dispatcher.stashedMessages,
          });
          expect(restoredInputText((await input.next()).value?.message.content)).toBe("held-original");
          session.onTurnComplete?.();
          await input.return(undefined);
        }
        expect(claimed(epoch)).toEqual([id]);
        expect(claimed(e2)).toEqual(destination === "committed" ? [id] : []);
        expect(dispatcher["prepareDaemonRestartResumePrompt"]("moved", next, null)).toBeNull();
      } finally {
        clearPauseFaults();
        dispatcher.shutdownAll();
      }
    });
  }

  it("SEC-N13 host retries a failed first receipt read after the wake ACK", async () => {
    const router = await import("../router/router-db.js");
    const { wake, epoch, id } = await publishedHold();
    const dispatcher = dispatcherForRecovery({ getConfigModel: () => "sonnet" });
    const { send, msg } = liveIntake(dispatcher);
    let pull!: () => void;
    const afterAck = new Promise<void>((resolve) => {
      pull = resolve;
    });
    const loop = spyOn(hostLoop, "runRuntimeEventLoop");
    spyOn(modelBrokerPlanning, "planRuntimeModelBrokerRoute").mockResolvedValue(undefined);
    spyOn(runtimeRequestBuilder, "buildRuntimeStartRequest").mockImplementation(async (options) => {
      const input = createRuntimeMessageGenerator({
        sessionName: options.sessionName,
        session: options.streamingSession,
        stashedMessages: options.stashedMessages,
        beforeStashPull: options.beforeStashPull,
      });
      spyOn(options.runtimeProvider, "startSession").mockReturnValue({
        provider: "claude",
        interrupt: async () => {},
        events: (async function* () {
          await afterAck;
          if (!(await input.next()).done) throw new Error("Unexpected delivery before recovery");
          yield* [];
        })(),
      });
      return { runtimeRequest: {}, toolContext: {} } as never;
    });
    try {
      await send(wake);
      expect(msg.ack).toHaveBeenCalledTimes(1);
      expect(loop).toHaveBeenCalledTimes(1);
      expect(claimed(epoch)).toEqual([]);
      const failure = new Error("restart receipt read failed");
      const read = spyOn(router, "dbRestartHeldInputClaimed").mockImplementationOnce(() => {
        read.mockRestore();
        throw failure;
      });
      // Only the replacement provider is a delivery sink. The first event loop
      // must rebuild the queue and request that replacement without another wake.
      const seen = releasedTexts();
      pull();
      try {
        await loop.mock.results[0]!.value;
      } catch (error) {
        if (error !== failure) throw error;
      }
      expect(seen).toEqual(["moved/held-original"]);
      expect(claimed(epoch)).toEqual([id]);
      expect(dispatcher.streamingSessions.size).toBe(0);
      expect(dispatcher.stashedMessages.size).toBe(0);
      expect(dispatcher.startReservations.size).toBe(0);
      expect(msg.ack).toHaveBeenCalledTimes(1);
      expect(msg.nak).not.toHaveBeenCalled();
    } finally {
      pull();
      dispatcher.shutdownAll();
    }
  });

  it("SEC-N13 retries an unavailable receipt read before the first pull", async () => {
    const router = await import("../router/router-db.js");
    const { stashPendingRuntimeMessages } = await import("./host-session.js");
    const { wake, epoch, id } = await publishedHold();
    const dispatcher = dispatcherForRecovery();
    const atom = dispatcher["prepareDaemonRestartResumePrompt"]("moved", wake, null)!.messages[0]!;
    const session = existingConsumer([atom]);
    const stashedMessages = dispatcher.stashedMessages;
    const run = (session: RuntimeHostStreamingSession) =>
      createRuntimeMessageGenerator({ sessionName: "moved", session, stashedMessages });
    const read = spyOn(router, "dbRestartHeldInputClaimed").mockImplementationOnce(() => {
      throw new Error("restart receipt read failed");
    });
    try {
      await expect(run(session).next()).rejects.toThrow("restart receipt read failed");
      expect(session.durableTurnPreparationFailed).toBeTrue();
      expect(claimed(epoch)).toEqual([]);
      expect(stashPendingRuntimeMessages("moved", session, stashedMessages)).toBe(1);
      const next = existingConsumer();
      const retry = run(next);
      expect(restoredInputText((await retry.next()).value?.message.content)).toBe("held-original");
      next.onTurnComplete?.();
      await retry.return(undefined);
      expect(claimed(epoch)).toEqual([id]);
    } finally {
      read.mockRestore();
      dispatcher.shutdownAll();
    }
  });

  for (const phase of ["intake", "handoff"]) {
    for (const fault of ["claim", "insert"]) {
      it(`SEC-N13 paused generator rollback — ${phase} — ${fault}`, async () => {
        const { stashPendingRuntimeMessages } = await import("./host-session.js");
        const { wake, epoch, id } = await publishedHold();
        const dispatcher = dispatcherForRecovery();
        const atom = dispatcher["prepareDaemonRestartResumePrompt"]("moved", wake, null)!.messages[0]!;
        const session = existingConsumer([atom]);
        const stashedMessages = dispatcher.stashedMessages;
        const commit = mock(() => {});
        const release = mock(() => {});
        let pauseId: string | undefined;
        const pause = () => {
          pauseId = applyWorkControl(SESSION_KEY, "owner", "hold", "!pause").id;
        };
        try {
          if (phase === "intake") pause();
          if (fault === "claim") refuseClaim();
          else
            getDb().exec(`CREATE TEMP TRIGGER refuse_input BEFORE INSERT ON work_pause_inputs
            BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END`);
          const generator = createRuntimeMessageGenerator({
            sessionName: "moved",
            session,
            stashedMessages,
            transformTurnPrompt: ({ combinedPrompt }) => {
              pause();
              return { prompt: combinedPrompt, commit, release };
            },
          });
          await expect(generator.next()).rejects.toThrow("database or disk is full");
          expect(claimed(epoch)).toEqual([]);
          expect(getDb().query("SELECT state FROM work_pause_inputs").all()).toEqual([]);
          expect(session.pendingMessages.map((m) => m.pendingId)).toEqual([id]);
          expect(session.durableTurnPreparationFailed).toBeTrue();
          expect(commit).not.toHaveBeenCalled();
          expect(release).toHaveBeenCalledTimes(phase === "handoff" ? 1 : 0);
          expect(stashPendingRuntimeMessages("moved", session, stashedMessages)).toBe(1);
          getDb().exec("DROP TRIGGER IF EXISTS refuse_input; DROP TRIGGER IF EXISTS refuse_claim");
          expect(applyWorkControl(SESSION_KEY, "owner", "release", "!resume " + pauseId).resumed).toBeTrue();
          const next = existingConsumer();
          const retry = createRuntimeMessageGenerator({ sessionName: "moved", session: next, stashedMessages });
          expect(restoredInputText((await retry.next()).value?.message.content)).toBe("held-original");
          next.onTurnComplete?.();
          await retry.return(undefined);
          expect(claimed(epoch)).toEqual([id]);
          expect(dispatcher["prepareDaemonRestartResumePrompt"]("moved", wake, null)).toBeNull();
        } finally {
          getDb().exec("DROP TRIGGER IF EXISTS refuse_input; DROP TRIGGER IF EXISTS refuse_claim");
          dispatcher.shutdownAll();
        }
      });
    }
  }

  for (const fault of ["insert", "claim", "notice"]) {
    for (const change of ["stable", "reuse"]) {
      it(`B11 durable pause retry — ${fault} — ${change}`, async () => {
        const { wake, epoch, id, deadline } = await publishedHold(change);
        let now = deadline - 120000;
        const dispatcher = dispatcherForRecovery({ now: () => now });
        const { send, msg, sub } = liveIntake(dispatcher);
        const seen = releasedTexts();
        let pauseId: string | undefined;
        const pause = () => {
          pauseId = applyWorkControl(SESSION_KEY, "owner", "hold", "!pause").id;
        };
        if (change === "stable") pause();
        spyOn(modelBrokerPlanning, "planRuntimeModelBrokerRoute").mockImplementation(async () => {
          if (!pauseId) pause();
          return undefined;
        });
        if (fault === "claim") refuseClaim();
        else
          getDb().exec(`CREATE TEMP TRIGGER refuse_input BEFORE INSERT ON work_pause_inputs
          WHEN NEW.state='${fault === "insert" ? "waiting" : "recorded"}'
          BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END`);
        try {
          await send(wake);
          expect(pauseId).toBeDefined();
          const committed = fault === "notice";
          expect(claimed(epoch)).toEqual(committed ? [id] : []);
          expect(getDb().query("SELECT state FROM work_pause_inputs").all()).toEqual(
            committed ? [{ state: "waiting" }] : [],
          );
          expect(msg.ack).toHaveBeenCalledTimes(committed ? 1 : 0);
          expect(msg.nak).not.toHaveBeenCalled();
          await sub["drainReleased"]();
          expect(seen).toEqual([]);
          expect(msg.ack).toHaveBeenCalledTimes(committed ? 1 : 0);
          // Withhold all redelivery beyond stream retention, even across owner release.
          now += 61000;
          expect(applyWorkControl(SESSION_KEY, "owner", "release", "!resume " + pauseId).resumed).toBeTrue();
          getDb().exec("DROP TRIGGER IF EXISTS refuse_input; DROP TRIGGER IF EXISTS refuse_claim");
          await sub["drainReleased"]();
          await sub["drainReleased"]();
          expect(claimed(epoch)).toEqual([id]);
          expect(msg.ack).toHaveBeenCalledTimes(1);
          expect(seen).toEqual([(change === "stable" ? "main" : "moved") + "/held-original"]);
          await send(wake);
          expect(msg.ack).toHaveBeenCalledTimes(2);
          expect(seen).toHaveLength(1);
          expect(getDb().query("SELECT state FROM work_pause_inputs WHERE state='accepted'").all()).toHaveLength(1);
        } finally {
          getDb().exec("DROP TRIGGER IF EXISTS refuse_input; DROP TRIGGER IF EXISTS refuse_claim");
          dispatcher.shutdownAll();
        }
      });
    }
  }

  for (const marker of ["prepared", "attempted", "absent", "other"]) {
    it(`B11 client id after publication — ${marker}`, async () => {
      const { wake, epoch, id } = await publishedHold();
      const [saved] = dbGetDaemonRestartPendingMessages(epoch, SESSION_KEY) as RuntimeUserMessage[];
      const atom = { ...saved!, clientMessageId: "prepared-client" };
      const frozen = {
        ...atom,
        pendingId: "frozen",
        clientMessageId: undefined,
        launchPrompt: { prompt: "do not move", _decisionDeliveryId: "decision" },
      };
      // Keep the valid original in this batch so the wake itself is routed.
      // Only the paused transfer sees the two mismatched siblings.
      const target = atom.restartTarget!;
      const sibling = { ...atom, clientMessageId: undefined, launchPrompt: { prompt: "wrong target" } };
      const inputs = [
        atom,
        frozen,
        { ...sibling, pendingId: "stale", restartTarget: { ...target, createdAt: target.createdAt + 1 } },
        { ...sibling, pendingId: "foreign", restartTarget: { ...target, sessionKey: "agent:main:other" } },
      ];
      const metadata = {
        ...dbGetDaemonRestartSessionSnapshot(epoch, SESSION_KEY)?.metadata,
        currentTurnPendingIds: [marker === "other" ? "sibling" : id],
        currentTurnHandedOff: marker === "absent" ? undefined : marker === "attempted",
      };
      getDb()
        .query(
          "UPDATE daemon_restart_session_snapshots SET pending_messages_json=?, pending_message_count=?,metadata_json=? WHERE restart_epoch=? AND session_key=?",
        )
        .run(JSON.stringify(inputs), inputs.length, JSON.stringify(metadata), epoch, SESSION_KEY);
      const dispatcher = dispatcherForRecovery();
      const { send, msg, sub } = liveIntake(dispatcher);
      const seen = releasedTexts();
      const pause = applyWorkControl(SESSION_KEY, "owner", "hold", "!pause");
      try {
        await send(wake);
        await send(wake);
        expect(msg.ack).toHaveBeenCalledTimes(2);
        expect(claimed(epoch)).toEqual([id]);
        const stored = getDb()
          .query(
            "SELECT session_key, session_created_at, state FROM work_pause_inputs WHERE admitted=1 AND json_extract(payload, '$.prompt')=?",
          )
          .all(atom.launchPrompt!.prompt);
        expect(stored).toEqual([
          {
            session_key: SESSION_KEY,
            session_created_at: target.createdAt,
            state: marker === "prepared" ? "waiting" : "recorded",
          },
        ]);
        expect(applyWorkControl(SESSION_KEY, "owner", "release", "!resume " + pause.id).resumed).toBeTrue();
        await sub["drainReleased"]();
        await sub["drainReleased"]();
        expect(seen).toEqual(marker === "prepared" ? ["moved/held-original"] : []);
        expect(msg.nak).not.toHaveBeenCalled();
      } finally {
        dispatcher.shutdownAll();
      }
    });
  }

  // Freeze only the adapter boundary. Both handles must be registered by the
  // launcher, with queue IDs and host targets assigned by real intake.
  function snapshotHost(onPrepare?: () => void, sequence = 0, fence?: RuntimeHostStreamingSession["toolEffectFence"]) {
    const recovery = fence
      ? new RuntimeCrashRecoveryCoordinator({
          instanceId: "test",
          setInterval: () => ({}),
          clearInterval: () => {},
        })
      : undefined;
    recovery?.start();
    const firstExit = Promise.withResolvers<void>();
    const dispatcher = dispatcherForRecovery({
      getConfigModel: () => "sonnet",
      crashRecovery: recovery ?? crashRecoveryStub,
    });
    const { sub } = liveIntake(dispatcher);
    const loop = spyOn(hostLoop, "runRuntimeEventLoop");
    const finish = Promise.withResolvers<void>();
    const inputs = new Map<string, ReturnType<typeof createRuntimeMessageGenerator>>();
    const pulls: Promise<unknown>[] = [];
    let preparing: (() => void) | undefined;
    spyOn(modelBrokerPlanning, "planRuntimeModelBrokerRoute").mockResolvedValue(undefined);
    spyOn(runtimeRequestBuilder, "buildRuntimeStartRequest").mockImplementation(async (options) => {
      const session = options.streamingSession;
      const first = recovery && inputs.size === 0;
      inputs.set(
        options.sessionName,
        createRuntimeMessageGenerator({
          traceTurnStart: first
            ? async ({ combinedPrompt, deliverableMessages }) => {
                const { recordAdapterRequestTrace } = await import("../session-trace/runtime-trace.js");
                const pendingIds = deliverableMessages.map((m) => m.pendingId!);
                const identity = {
                  sessionKey: session.sessionKey,
                  sessionName: options.sessionName,
                  agentId: session.agentId,
                  runId: session.traceRunId!,
                  provider: "claude",
                  model: "sonnet",
                  pendingIds,
                };
                const trace = recordAdapterRequestTrace({
                  ...identity,
                  turnId: "split-before-handoff",
                  prompt: combinedPrompt,
                  systemPrompt: "fixture",
                  cwd: stateDir!,
                  resume: false,
                  fork: false,
                  hasHooks: false,
                  pluginNames: [],
                  mcpServerNames: [],
                  hasRemoteSpawn: false,
                })!;
                const attempt = recovery.startTurnAttempt({
                  ...identity,
                  turnId: trace.turnId,
                  startedAt: trace.startedAt,
                  requestBlobSha256: trace.requestBlobSha256,
                  originKind: "human",
                  deliveryBarrier: "after_response",
                });
                session.toolEffectFence = fence;
                return { ...trace, crashRecoveryAttemptId: attempt.attemptId };
              }
            : undefined,
          sessionName: options.sessionName,
          session,
          stashedMessages: options.stashedMessages,
          beforeStashPull: options.beforeStashPull,
          afterTurnEnd: () => {
            session.turnActive = false;
          },
          transformTurnPrompt: async ({ combinedPrompt }) => {
            onPrepare?.();
            if (preparing) {
              preparing();
              await finish.promise;
            }
            return combinedPrompt;
          },
        }),
      );
      spyOn(options.runtimeProvider, "startSession").mockReturnValue({
        provider: "claude",
        interrupt: async () => {},
        events: (async function* () {
          await (first ? firstExit.promise : finish.promise);
          yield* [];
        })(),
      });
      return { runtimeRequest: {}, toolContext: {} } as never;
    });
    const send = async (name: string, prompt: RuntimeLaunchPrompt) => {
      const msg = {
        subject: "session." + name + ".prompt",
        info: { streamSequence: ++sequence },
        ack: mock(() => {}),
        nak: mock(() => {}),
        working: mock(() => {}),
      };
      sub["schedulePromptDispatch"](name, prompt, msg as never);
      await sub["sessionDispatchTails"].get(name);
      expect(msg.ack).toHaveBeenCalledTimes(1);
      expect(msg.nak).not.toHaveBeenCalled();
    };
    const enter = async (name: string, text: string, phase: string, prompt = steeringPrompt(text)) => {
      await send(name, prompt);
      const session = dispatcher.streamingSessions.get(name)!;
      expect(session.sessionKey).toBe(SESSION_KEY);
      const input = inputs.get(name)!;
      const ready = Promise.withResolvers<void>();
      preparing = phase === "prepared" ? ready.resolve : undefined;
      const pull = input.next();
      pulls.push(pull);
      if (preparing) {
        await Promise.race([ready.promise, pull]);
      } else {
        expect((await pull).done).toBeFalse();
      }
      expect(session.currentTurnHandedOff).toBe(phase !== "prepared");
      expect(session.pendingMessages[0]?.clientMessageId).toBeTruthy();
      expect(session.currentTurnPendingIds).toEqual([session.pendingMessages[0]!.pendingId!]);
      if (phase === "idle") {
        session.onTurnComplete!();
        pulls.push(input.next());
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(session.pendingMessages).toEqual([]);
        expect(session.turnActive).toBeFalse();
        expect(session.pushMessage).toBeTruthy();
      }
    };
    const close = async () => {
      dispatcher.shutdownAll();
      firstExit.resolve();
      finish.resolve();
      await Promise.all(pulls);
      for (const input of inputs.values()) await input.return(undefined);
      await Promise.all(loop.mock.results.map((result) => result.value));
      if (recovery?.acceptingDeliveries) recovery.stopGracefully("fixture_finished");
    };
    const endFirst = async () => {
      const firstLoop = loop.mock.results[0]!.value;
      firstExit.resolve();
      await firstLoop;
    };
    return { dispatcher, enter, send, close, inputs, sub, endFirst };
  }

  for (const phase of ["direct", "occupied", "repause", "handoff", "stable", "busy stable", "prepared"]) {
    it(`REV-B2 live pause keeps its receipt — ${phase}`, async () => {
      const { createdAt } = getOrCreateSession(SESSION_KEY, "removed", stateDir!);
      const config = configStore.getConfig();
      const configured = spyOn(configStore, "getConfig").mockReturnValue(config);
      const change = () =>
        configured.mockReturnValue({
          ...config,
          agents: { ...config.agents, removed: { ...config.agents.main!, id: "removed" } },
        });
      const first = snapshotHost();
      const owner = { sessionKey: SESSION_KEY, createdAt, agentId: "removed", executorId: "main" };
      const rows = () =>
        getDb()
          .query(`SELECT receipt,state,admitted,queue_binding,
        json_extract(payload,'$.pendingId') AS id FROM work_pause_inputs ORDER BY rowid`)
          .all() as {
          receipt: string;
          state: string;
          admitted: number;
          queue_binding: string | null;
          id: string | null;
        }[];
      let id: string;
      let receipt: string;
      const prepared = phase === "prepared";
      const request = { prompt: "owed live request", deliveryBarrier: "after_response" as const };
      try {
        if (prepared) await first.enter("main", "owed", "prepared", request);
        else {
          await first.enter("main", "sent", "sent", { prompt: "already sent", deliveryBarrier: "after_response" });
          await first.send("main", request);
        }
        const live = first.dispatcher.streamingSessions.get("main")!;
        const next = live.pendingMessages.at(-1)!;
        id = next.pendingId!;
        expect(next.queueOwner).toEqual(owner);
        const control = await pauseMoved(first.sub, Date.now(), "main");
        expect(control.nak).not.toHaveBeenCalled();
        expect(control.ack).toHaveBeenCalledTimes(1);
        const waiting = rows().filter((row) => row.state === "waiting");
        expect(waiting).toHaveLength(1);
        receipt = waiting[0]!.receipt;
        expect(JSON.parse(waiting[0]!.queue_binding!)).toEqual({ owner, pendingId: id });
        expect(first.dispatcher.streamingSessions.has("main")).toBeFalse();
      } finally {
        await first.close();
      }
      closeSessionStore();
      closeRouterDb();
      const busy = ["occupied", "repause", "handoff", "busy stable"].includes(phase);
      const stable = phase === "stable" || phase === "busy stable";
      if (!busy && !stable) change();
      releaseMoved(Date.now());
      let atHandoff = false;
      const next = snapshotHost(() => {
        if (atHandoff) change();
      }, 100);
      try {
        if (busy) await next.enter("main", "busy", "sent", { prompt: "busy", deliveryBarrier: "after_response" });
        const drain = () => next.sub["drainReleased"]();
        await drain();
        await drain();
        const live = next.dispatcher.streamingSessions.get("main");
        if (busy || stable) {
          expect(live?.agentId).toBe("main");
          const queued = live!.pendingMessages.at(-1)!;
          expect(queued.pendingId).toBe(id);
          expect(queued.pauseReceipt).toBe(receipt);
          expect(rows().find((row) => row.receipt === receipt)?.state).toBe("accepted");
          if (phase === "occupied") {
            change();
            const restartEpoch = "busy-receipt";
            dbUpsertDaemonRestartEpoch({ restartEpoch, reason: "test", createdAt: Date.now() });
            next.dispatcher.recordDaemonRestartSnapshot({ restartEpoch, reason: "test" });
            expect(dbGetDaemonRestartSessionSnapshot(restartEpoch, SESSION_KEY)).toBeNull();
          } else if (phase === "repause") {
            const hold = applyWorkControl(SESSION_KEY, "owner", "hold-again", "!pause");
            next.dispatcher.stopPausedWork([SESSION_KEY]);
            expect(
              rows()
                .filter((row) => row.state === "waiting")
                .map((row) => row.receipt),
            ).toEqual([receipt]);
            change();
            expect(applyWorkControl(SESSION_KEY, "owner", "release-again", "!resume " + hold.id).resumed).toBeTrue();
            await drain();
          } else {
            if (busy) live!.onTurnComplete!();
            atHandoff = phase === "handoff";
            const delivered = await next.inputs.get("main")!.next();
            if (stable) {
              expect(delivered.value?.message.content).toContain(request.prompt);
              expect(live!.currentTurnPendingIds).toEqual([id]);
              live!.onTurnComplete!();
            } else expect(delivered.done).toBeTrue();
          }
        } else expect(live).toBeUndefined();
        configured.mockReturnValue(config);
        closeSessionStore();
        closeRouterDb();
        await drain();
        const all = rows();
        // Count the already delivered turn separately, including the second busy turn on another pause.
        expect(all).toHaveLength(prepared ? 1 : phase === "repause" ? 3 : 2);
        const other = all.filter((row) => row.receipt !== receipt);
        expect(other.every((row) => row.state === "recorded" && row.admitted === 1)).toBeTrue();
        const own = all.filter((row) => row.receipt === receipt);
        if (stable) expect(own.map((row) => row.state)).toEqual(["accepted"]);
        else expect(own).toEqual([{ receipt, state: "recorded", admitted: 0, id, queue_binding: null }]);
        const notices = listLocalInboxItems().filter((item) => item.sourceType === "runtime_agent_changed");
        expect(notices.map((item) => item.assignedToAgentId)).toEqual(stable ? [] : ["removed"]);
        expect(JSON.stringify(notices)).not.toContain(request.prompt);
      } finally {
        await next.close();
      }
    });
  }

  it("COR-N2 skips an inconsistent binding and still releases a healthy row", async () => {
    const { drainReleasedWork, scheduleWorkSuccessors } = await import("./work-pause.js");
    const owner = {
      sessionKey: SESSION_KEY,
      createdAt: getSession(SESSION_KEY)!.createdAt,
      agentId: "main",
      executorId: "main",
    };
    const atoms = ["broken", "healthy"].map((prompt) => ({
      ...createQueuedRuntimeUserMessage({ prompt, _workReceipt: prompt }),
      queueOwner: owner,
    }));
    scheduleWorkSuccessors(SESSION_KEY, atoms);
    getDb().exec(
      "UPDATE work_pause_inputs SET queue_binding=json_set(queue_binding,'$.owner.sessionKey','other') WHERE receipt='broken'",
    );
    const seen: string[] = [];
    for (let i = 0; i < 2; i++)
      await drainReleasedWork(async (_name, prompt) => {
        seen.push(prompt.prompt);
      });
    expect(seen).toEqual(["healthy"]);
    expect(getDb().query("SELECT state FROM work_pause_inputs WHERE receipt='broken'").get()).toEqual({
      state: "waiting",
    });
  });

  it("SEG-N4 refuses a missing or unrelated receipt and never reopens a terminal row", async () => {
    const { drainReleasedWork, scheduleWorkSuccessors } = await import("./work-pause.js");
    const owner = {
      sessionKey: SESSION_KEY,
      createdAt: getSession(SESSION_KEY)!.createdAt,
      agentId: "main",
      executorId: "main",
    };
    const original = { ...createQueuedRuntimeUserMessage({ prompt: "owned", _workReceipt: "R" }), queueOwner: owner };
    scheduleWorkSuccessors(SESSION_KEY, [original]);
    const released: RuntimeUserMessage[] = [];
    await drainReleasedWork(async (_name, prompt) => {
      released.push(createQueuedRuntimeUserMessage(prompt));
    });
    const atom = released[0]!;
    expect(atom.pauseReceipt).toBe("R");
    const state = () => getDb().query("SELECT receipt,state FROM work_pause_inputs").all();
    const transfer = (m: RuntimeUserMessage) => scheduleWorkSuccessors(SESSION_KEY, [m]);
    expect(() => transfer({ ...atom, pendingId: "another" })).toThrow("Pause receipt no longer owns this input");
    expect(() => transfer({ ...atom, pauseReceipt: "missing" })).toThrow("Pause receipt no longer owns this input");
    expect(() => transfer({ ...atom, queueOwner: { ...owner, executorId: "replacement" } })).toThrow(
      "Pause receipt no longer owns this input",
    );
    expect(state()).toEqual([{ receipt: "R", state: "accepted" }]);
    transfer(atom);
    transfer(atom);
    expect(state()).toEqual([{ receipt: "R", state: "waiting" }]);
    getDb().exec("UPDATE work_pause_inputs SET state='recorded' WHERE receipt='R'");
    transfer(atom);
    expect(state()).toEqual([{ receipt: "R", state: "recorded" }]);
  });

  for (const kind of ["bootstrap", "supplement", "ordinary"]) {
    it(`SEG-N6 keeps independent steering envelopes through a pause — ${kind}`, async () => {
      const { scheduleWorkSuccessors } = await import("./work-pause.js");
      const { bindQueueOwner } = await import("./host-session.js");
      const first = createQueuedRuntimeUserMessage(steeringPrompt("first"));
      const second = createQueuedRuntimeUserMessage(steeringPrompt("second"));
      if (kind === "bootstrap") first.bootstrapInput = { original: first.launchPrompt!, receipt: first.pendingId! };
      if (kind === "supplement") first.retainedSupplement = true;
      const live = existingConsumer([first, second]);
      bindQueueOwner(live, live.pendingMessages);
      const input = createRuntimeMessageGenerator({
        sessionName: "main",
        session: live,
        stashedMessages: new Map(),
        transformTurnPrompt: async ({ combinedPrompt }) => {
          expect(live.pendingMessages).toHaveLength(kind === "ordinary" ? 1 : 2);
          applyWorkControl(SESSION_KEY, "owner", "pause", "!pause");
          return combinedPrompt;
        },
      });
      try {
        expect((await input.next()).done).toBeTrue();
        // As in the host finalizer, transfer the remaining successors after the prepared turn stops.
        scheduleWorkSuccessors(SESSION_KEY, live.pendingMessages);
        const rows = getDb()
          .query("SELECT json_extract(queue_binding,'$.pendingId') AS id FROM work_pause_inputs ORDER BY rowid")
          .all();
        expect(rows).toEqual([{ id: first.pendingId }, { id: second.pendingId }]);
      } finally {
        await input.return(undefined);
      }
    });
  }

  for (const scenario of [
    "reuse",
    "movable",
    "stable",
    "stale",
    "foreign",
    "conflict",
    "frozen part",
    "provider_event_only",
    "host_write_ahead",
  ] as const) {
    it(`SEG-N7 restores a split input only to its original session — ${scenario}`, async () => {
      const { recordReassignedInputs } = await import("./work-pause.js");
      const types = await import("./message-types.js");
      const { mergeRuntimeSteeringCohort } = await import("./delivery-queue.js");
      const target = { sessionKey: SESSION_KEY, createdAt: getSession(SESSION_KEY)!.createdAt };
      const owner = { ...target, agentId: "main", executorId: "main" };
      const pending = (text: string, frozen: boolean): RuntimeUserMessage => ({
        ...createQueuedRuntimeUserMessage({
          ...steeringPrompt(text),
          [types.recoveryTarget]: target,
          ...(frozen && { _decisionDeliveryId: "fixed" }),
        }),
        queueOwner: owner,
      });
      const owed = pending("surviving request", scenario === "frozen part");
      const retained = pending("terminal request", scenario === "reuse");
      if (scenario === "conflict") owed.restartTarget = target;
      // Construct the saved shape directly. Only the top-level target is normally
      // persisted, and the newest envelope determines whether the wake can move.
      const fence = scenario === "host_write_ahead" || scenario === "provider_event_only" ? scenario : undefined;
      // In the traced case the surviving part shares the prepared carrier's ID.
      const group = fence
        ? mergeRuntimeSteeringCohort([retained, owed], owed)
        : mergeRuntimeSteeringCohort([owed, retained], retained);
      group.restartTarget = {
        sessionKey: scenario === "foreign" ? "agent:main:other" : SESSION_KEY,
        createdAt: target.createdAt + (scenario === "stale" || scenario === "conflict" ? 1 : 0),
      };
      const restartEpoch = "split-" + scenario;
      const now = Date.now();
      dbUpsertDaemonRestartEpoch({ restartEpoch, reason: "test", createdAt: now });
      dbRecordDaemonRestartSessionSnapshot({
        restartEpoch,
        sessionName: "main",
        sessionKey: SESSION_KEY,
        agentId: "main",
        activity: "running",
        nonIdle: true,
        stoppedAt: now,
        lastActivityAt: now,
        metadata: { queueOwner: owner },
        pendingMessages: [group],
      });
      const retain = () => expect(recordReassignedInputs(SESSION_KEY, target.createdAt, "main", [retained])).toBe(1);
      if (!fence) retain();
      const rename = !!fence || ["reuse", "movable", "frozen part"].includes(scenario);
      if (rename) changeOwner("reuse");
      closeSessionStore();
      closeRouterDb();
      let preparing = !!fence;
      const host = snapshotHost(
        () => {
          if (preparing) retain();
          preparing = false;
        },
        0,
        fence,
      );
      try {
        const wake = buildDaemonRestartResumePrompt({
          restartEpoch,
          sessionKey: SESSION_KEY,
          reason: "test",
          mode: "pending_only",
        });
        await host.send("main", wake);
        if (rename) expect(host.inputs.has("main")).toBeFalse();
        if (fence) {
          const first = host.inputs.get("moved")!;
          const live = host.dispatcher.streamingSessions.get("moved")!;
          expect((await first.next()).done).toBeTrue();
          expect(live.currentCrashRecoveryAttemptId).toBeTruthy();
          expect(live.currentTurnHandedOff).toBeFalse();
          expect(live.pendingMessages.map((m) => m.pendingId)).toEqual([owed.pendingId]);
          expect(live.pendingMessages[0]?.launchPrompt?.[types.recoveryTarget]).toEqual(target);
          await host.endFirst();
          expect(host.inputs.get("moved") !== first).toBeTrue();
          expect(host.inputs.has("main")).toBeFalse();
        }
        if (fence || scenario === "movable" || scenario === "stable") {
          const name = rename ? "moved" : "main";
          expect(host.inputs.size).toBe(1);
          const next = await host.inputs.get(name)!.next();
          expect(next.value?.message.content).toContain("surviving request");
          expect(next.value?.message.content).not.toContain("terminal request");
          const live = host.dispatcher.streamingSessions.get(name)!;
          expect(live.sessionKey).toBe(SESSION_KEY);
          expect(live.currentTurnPendingIds).toEqual([owed.pendingId!]);
          expect(live.pendingMessages[0]?.launchPrompt?.[types.recoveryTarget]).toEqual(target);
          if (fence) {
            acknowledgeRestartHandoffs(live);
            const delivered = (pendingId: string) =>
              restartLedgerDelivered({ sessionKey: SESSION_KEY, restartEpoch, pendingId });
            expect(delivered(retained.pendingId!)).toBeFalse();
            expect(delivered(owed.pendingId!)).toBeTrue();
            expect(host.dispatcher.stashedMessages.has(name)).toBeFalse();
          }
          live.onTurnComplete!();
        } else expect(host.inputs.size).toBe(0);
        expect(listLocalInboxItems().filter((item) => item.sourceType === "runtime_agent_changed")).toHaveLength(1);
      } finally {
        await host.close();
      }
    });
  }

  it("COR-N1 separates mixed executors without pause receipts", async () => {
    const { mergeRuntimeSteeringCohort } = await import("./delivery-queue.js");
    const types = await import("./message-types.js");
    const target = { sessionKey: SESSION_KEY, createdAt: getSession(SESSION_KEY)!.createdAt };
    const owner = { ...target, agentId: "main", executorId: "main" };
    const old = {
      ...createQueuedRuntimeUserMessage({ prompt: "old" }),
      queueOwner: { ...owner, executorId: "previous" },
    };
    const due = { ...createQueuedRuntimeUserMessage({ prompt: "due" }), queueOwner: owner };
    const group = mergeRuntimeSteeringCohort([old, due], due);
    group.restartEpoch = "mixed";
    group.restartTarget = target;
    group.launchPrompt = { ...group.launchPrompt!, [types.recoveryTarget]: target };
    const session = existingConsumer([group]);
    const input = createRuntimeMessageGenerator({ sessionName: "main", session, stashedMessages: new Map() });
    try {
      expect((await input.next()).value?.message.content).toBe("due");
      expect(session.pendingMessages[0]?.restartEpoch).toBe("mixed");
      expect(session.pendingMessages[0]?.launchPrompt?.[types.recoveryTarget]).toEqual(target);
      expect(session.currentTurnPendingIds).toEqual([due.pendingId!]);
      expect(getDb().query("SELECT retained_pending_id AS id FROM work_pause_inputs").all()).toEqual([
        { id: old.pendingId },
      ]);
      expect(listLocalInboxItems().filter((item) => item.sourceType === "runtime_agent_changed")).toHaveLength(1);
      session.onTurnComplete!();
    } finally {
      await input.return(undefined);
    }
  });

  for (const route of ["direct", "paused", "boot"]) {
    it(`REV-B2 prelaunch snapshot keeps late retention terminal — ${route}`, async () => {
      const { reconcilePausedSnapshot } = await import("./work-pause.js");
      const config = configStore.getConfig();
      const configured = spyOn(configStore, "getConfig").mockReturnValue(config);
      const target = { sessionKey: SESSION_KEY, createdAt: getSession(SESSION_KEY)!.createdAt };
      const restartEpoch = "cold-" + route;
      const before = snapshotHost(undefined, 100);
      const read = () => dbGetDaemonRestartPendingMessages(restartEpoch, SESSION_KEY) as RuntimeUserMessage[];
      const rows = () =>
        getDb()
          .query(
            "SELECT state,admitted,receipt,payload,queue_binding,retained_pending_id FROM work_pause_inputs ORDER BY rowid",
          )
          .all() as {
          state: string;
          admitted: number;
          receipt: string;
          payload: string;
          queue_binding: string | null;
          retained_pending_id: string | null;
        }[];
      const resume = async (host: ReturnType<typeof snapshotHost>, id: string) => {
        expect(applyWorkControl(SESSION_KEY, "owner", "resume-" + id, "!resume " + id).resumed).toBeTrue();
        await host.sub["drainReleased"]();
        await host.sub["drainReleased"]();
      };
      try {
        const first = applyWorkControl(SESSION_KEY, "owner", "first", "!pause");
        for (const text of ["withheld request", "independent sibling"]) {
          // Separate turns. Neither input has been assigned to a host.
          const prompt = steeringPrompt(text);
          delete prompt._agentId;
          await before.send("main", { ...prompt, deliveryBarrier: "after_task" });
        }
        expect(rows().map((row) => [row.state, row.queue_binding])).toEqual([
          ["waiting", null],
          ["waiting", null],
        ]);
        const assignment = { sessionName: "main", agentId: "main", assignedBy: "test" };
        const blocker = dbCreateTask({ title: "Blocker", instructions: "Finish" }).task;
        dbDispatchTask(blocker.id, assignment);
        await resume(before, first.id!);
        expect(before.inputs.size).toBe(0);
        expect(before.dispatcher.deferredAfterTaskStarts.get("main")).toHaveLength(2);
        dbUpsertDaemonRestartEpoch({ restartEpoch, reason: "test", createdAt: Date.now() });
        before.dispatcher.recordDaemonRestartSnapshot({ restartEpoch, reason: "test" });
        expect(rows().map((row) => row.state)).toEqual(["accepted", "accepted"]);
        dbCompleteTask(blocker.id, { ...assignment, message: "done" });
      } finally {
        await before.close();
      }
      const originals = rows();
      const saved = read();
      expect(saved).toHaveLength(2);
      for (const atom of saved) {
        expect(atom.restartTarget).toEqual(target);
        expect(atom.queueOwner).toBeUndefined();
        expect(atom.pauseReceipt).toBeUndefined();
        expect(atom.pendingId).toBeTruthy();
      }
      const [p, q] = saved.map((m) => m.pendingId!) as [string, string];
      expect(p).not.toBe(q);
      const siblingPrompt = saved[1]!.launchPrompt!.prompt;
      expect(restoredInputText(siblingPrompt)).toBe("independent sibling");
      const sent: RuntimeLaunchPrompt[] = [];
      await deliverDaemonRestartSessionEvent(
        {
          sessionName: "main",
          sessionKey: SESSION_KEY,
          kind: "active",
          restartEpoch,
          reason: "test",
          snapshot: dbGetDaemonRestartSessionSnapshot(restartEpoch, SESSION_KEY)!,
        },
        {
          hasDelivery: dbHasDaemonRestartResumeDelivery,
          markDelivered: dbMarkDaemonRestartResumeDelivered,
          isTerminalTaskSession: () => false,
          resolveSource: () => undefined,
          publish: async (_name, payload) => {
            sent.push(payload);
          },
        },
      );
      expect(sent).toHaveLength(1);
      const wake = sent[0]!;
      const first = snapshotHost(
        () =>
          configured.mockReturnValue({
            ...config,
            agents: { ...config.agents, main: { ...config.agents.main!, id: "other" } },
          }),
        200,
      );
      try {
        await first.send("main", structuredClone(wake));
        const live = first.dispatcher.streamingSessions.get("main")!;
        expect((await first.inputs.get("main")!.next()).done).toBeTrue();
        expect(live.pendingMessages.some((m) => m.pendingId === q)).toBeTrue();
        expect(
          rows()
            .filter((row) => row.retained_pending_id)
            .map((row) => row.retained_pending_id),
        ).toEqual([p]);
        expect(read()[0]!.queueOwner).toBeUndefined();
      } finally {
        configured.mockReturnValue(config);
        await first.close();
      }
      closeSessionStore();
      closeRouterDb();
      const replay = snapshotHost(undefined, 200);
      try {
        if (route === "direct") {
          await replay.send("main", structuredClone(wake));
        } else {
          const pause = applyWorkControl(SESSION_KEY, "owner", "again", "!pause");
          if (route === "boot") {
            expect(reconcilePausedSnapshot(restartEpoch, SESSION_KEY, read, undefined, undefined)).toBeTrue();
          } else {
            await replay.send("main", structuredClone(wake));
            expect(claimed(restartEpoch)).toEqual([q]);
          }
          const waiting = rows().filter((row) => row.state === "waiting");
          expect(waiting.map((row) => JSON.parse(row.payload).prompt)).toEqual([siblingPrompt]);
          expect(waiting[0]!.queue_binding).toBeNull();
          await resume(replay, pause.id!);
        }
        const live = replay.dispatcher.streamingSessions.get("main")!;
        // A cold restart stages the saved atoms until the first pull. A pause
        // release can start directly. Count both sources before either is filtered.
        const staged = [...(replay.dispatcher.stashedMessages.get("main") ?? []), ...live.pendingMessages];
        expect(staged.map((m) => restoredInputText(m.launchPrompt?.prompt))).toEqual(["independent sibling"]);
        if (route === "direct") expect(staged[0]!.pendingId).toBe(q);
        const next = await replay.inputs.get("main")!.next();
        expect(next.value?.message.content).toContain("independent sibling");
        expect(next.value?.message.content).not.toContain("withheld request");
        expect(live.currentTurnPendingIds).toHaveLength(1);
        acknowledgeRestartHandoffs(live);
        live.onTurnComplete!();
        expect(restartLedgerDelivered({ sessionKey: SESSION_KEY, restartEpoch, pendingId: p })).toBeFalse();
        const all = rows();
        expect(all.slice(0, 2)).toEqual(originals);
        expect(
          all.filter((row) => row.retained_pending_id).map((row) => [row.retained_pending_id, row.state, row.admitted]),
        ).toEqual([[p, "recorded", 0]]);
        expect(
          all
            .slice(2)
            .filter((row) => row.admitted || ["waiting", "claimed", "accepted"].includes(row.state))
            .map((row) => JSON.parse(row.payload).prompt),
        ).toEqual(route === "direct" ? [] : [siblingPrompt]);
        const notices = listLocalInboxItems().filter((item) => item.sourceType === "runtime_agent_changed");
        expect(notices).toHaveLength(1);
        expect(JSON.stringify(notices)).not.toContain("withheld request");
      } finally {
        await replay.close();
      }
    }, 20000);
  }

  it("REV-B2 checks the prelaunch generation and ID per folded part", async () => {
    const { remainingQueueParts, recordReassignedInputs, holdPausedAtom } = await import("./work-pause.js");
    const { mergeRuntimeSteeringCohort } = await import("./delivery-queue.js");
    const target = { sessionKey: SESSION_KEY, createdAt: getSession(SESSION_KEY)!.createdAt };
    const p = createQueuedRuntimeUserMessage({ prompt: "same request" });
    const q = createQueuedRuntimeUserMessage({ prompt: "same request" });
    expect(recordReassignedInputs(SESSION_KEY, target.createdAt, "main", [p])).toBe(1);
    expect(
      remainingQueueParts({ ...p, restartTarget: { ...target, createdAt: target.createdAt + 1 } }),
    ).toBeUndefined();
    expect(remainingQueueParts({ ...q, restartTarget: target })).toBeUndefined();
    const group = { ...mergeRuntimeSteeringCohort([p, q], q), restartTarget: target };
    expect(remainingQueueParts(group)?.map((m) => m.pendingId)).toEqual([q.pendingId]);
    applyWorkControl(SESSION_KEY, "owner", "folded", "!pause");
    expect(holdPausedAtom(SESSION_KEY, group)).toBeTrue();
    expect(getDb().query("SELECT count(*) AS n FROM work_pause_inputs WHERE state='waiting'").get()).toEqual({ n: 1 });
    expect(
      getDb()
        .query("SELECT json_extract(payload,'$.prompt') AS text FROM work_pause_inputs WHERE state='waiting'")
        .get(),
    ).toEqual({ text: "same request" });
  });

  it("SEG-N8 ignores terminal-looking fields on an ordinary recorded envelope", async () => {
    const { holdPausedInput, remainingQueueParts, recordReassignedInputs } = await import("./work-pause.js");
    const owner = {
      sessionKey: SESSION_KEY,
      createdAt: getSession(SESSION_KEY)!.createdAt,
      agentId: "main",
      executorId: "main",
    };
    const atom = { ...createQueuedRuntimeUserMessage({ prompt: "independent request" }), queueOwner: owner };
    const notice = { prompt: "synthetic", reason: "agent_changed", pendingId: atom.pendingId };
    applyWorkControl(SESSION_KEY, "owner", "hold", "!pause");
    expect(holdPausedInput(SESSION_KEY, notice, { attempted: true })).toBeTrue();
    closeSessionStore();
    closeRouterDb();
    const records = () =>
      getDb()
        .query(
          "SELECT retained_pending_id AS id FROM work_pause_inputs WHERE state='recorded' AND admitted=0 ORDER BY rowid",
        )
        .all();
    expect(records()).toEqual([{ id: null }]);
    expect(remainingQueueParts(atom)).toBeUndefined();
    expect(recordReassignedInputs(SESSION_KEY, owner.createdAt, "main", [atom])).toBe(1);
    closeSessionStore();
    closeRouterDb();
    expect(records()).toEqual([{ id: null }, { id: atom.pendingId }]);
    expect(remainingQueueParts(atom)).toEqual([]);
    expect(remainingQueueParts({ ...atom, queueOwner: { ...owner, createdAt: owner.createdAt + 1 } })).toBeUndefined();
    expect(listLocalInboxItems().filter((item) => item.sourceType === "runtime_agent_changed")).toHaveLength(1);
  });

  for (const mode of ["paused", "ordinary", "stable", "siblings paused", "siblings ordinary"]) {
    it(`REV-B2 a late retention survives transport redelivery — ${mode}`, async () => {
      const { drainReleasedWork, scheduleWorkSuccessors } = await import("./work-pause.js");
      const { acknowledgeRestartHandoffs } = await import("./restart-handoff.js");
      const config = configStore.getConfig();
      const configured = spyOn(configStore, "getConfig").mockReturnValue(config);
      const owner = {
        sessionKey: SESSION_KEY,
        createdAt: getSession(SESSION_KEY)!.createdAt,
        agentId: "main",
        executorId: "main",
      };
      const restartEpoch = "redeliver-" + mode;
      // Give each request a separate turn so only P is preparing when the owner changes.
      const sibling = mode.startsWith("siblings")
        ? {
            ...createQueuedRuntimeUserMessage({ ...steeringPrompt("independent"), deliveryBarrier: "after_response" }),
            queueOwner: owner,
          }
        : undefined;
      const original = {
        ...createQueuedRuntimeUserMessage({
          ...(sibling ? steeringPrompt("due once") : { prompt: "due once" }),
          deliveryBarrier: "after_response",
        }),
        queueOwner: owner,
      };
      let due: RuntimeUserMessage = original;
      if (!mode.endsWith("ordinary")) {
        scheduleWorkSuccessors(SESSION_KEY, [original]);
        await drainReleasedWork(async (_name, prompt) => {
          due = createQueuedRuntimeUserMessage(prompt);
        });
        expect(due.pauseReceipt).toBeTruthy();
        expect(due.pendingId).toBe(original.pendingId);
      }
      const now = Date.now();
      dbUpsertDaemonRestartEpoch({ restartEpoch, reason: "test", createdAt: now });
      dbRecordDaemonRestartSessionSnapshot({
        restartEpoch,
        sessionName: "main",
        sessionKey: SESSION_KEY,
        agentId: "main",
        activity: "running",
        nonIdle: true,
        stoppedAt: now,
        lastActivityAt: now,
        metadata: { queueOwner: owner },
        pendingMessages: sibling ? [due, sibling] : [due],
      });
      const wake = buildDaemonRestartResumePrompt({
        restartEpoch,
        sessionKey: SESSION_KEY,
        reason: "test",
        mode: "pending_only",
      });
      const host = snapshotHost(() => {
        if (mode !== "stable")
          configured.mockReturnValue({
            ...config,
            agents: { ...config.agents, main: { ...config.agents.main!, id: "other" } },
          });
      });
      const delivered: string[] = [];
      try {
        await host.send("main", structuredClone(wake));
        const live = host.dispatcher.streamingSessions.get("main")!;
        const input = host.inputs.get("main")!;
        const next = await input.next();
        if (!next.done) {
          delivered.push(next.value.message.content);
          acknowledgeRestartHandoffs(live);
          live.onTurnComplete!();
        }
        expect(next.done).toBe(mode !== "stable");
        if (sibling) expect(live.pendingMessages.map((m) => m.pendingId)).toEqual([sibling.pendingId]);
      } finally {
        configured.mockReturnValue(config);
        await host.close();
      }
      closeSessionStore();
      closeRouterDb();
      const replay = snapshotHost();
      try {
        await replay.send("main", structuredClone(wake));
        if (sibling) {
          const live = replay.dispatcher.streamingSessions.get("main")!;
          const next = await replay.inputs.get("main")!.next();
          expect(next.value?.message.content).toContain("independent");
          expect(next.value?.message.content).not.toContain("due once");
          expect(live.currentTurnPendingIds).toEqual([sibling.pendingId!]);
          acknowledgeRestartHandoffs(live);
          live.onTurnComplete!();
          expect(
            restartLedgerDelivered({ sessionKey: SESSION_KEY, restartEpoch, pendingId: sibling.pendingId! }),
          ).toBeTrue();
        } else expect(replay.inputs.size).toBe(0);
        expect(delivered).toHaveLength(mode === "stable" ? 1 : 0);
        const rows = getDb()
          .query("SELECT receipt,state,admitted,json_extract(payload,'$.pendingId') AS id FROM work_pause_inputs")
          .all();
        if (mode === "stable")
          expect(rows).toEqual([{ receipt: due.pauseReceipt, state: "accepted", admitted: 1, id: null }]);
        else
          expect(rows).toEqual([
            {
              receipt:
                due.pauseReceipt ?? "reassigned:" + JSON.stringify([SESSION_KEY, owner.createdAt, due.pendingId]),
              state: "recorded",
              admitted: 0,
              id: due.pendingId,
            },
          ]);
        const notices = listLocalInboxItems().filter((item) => item.sourceType === "runtime_agent_changed");
        expect(notices).toHaveLength(mode === "stable" ? 0 : 1);
        expect(JSON.stringify(notices)).not.toContain("due once");
        expect(restartLedgerDelivered({ sessionKey: SESSION_KEY, restartEpoch, pendingId: due.pendingId! })).toBe(
          mode === "stable",
        );
      } finally {
        await replay.close();
      }
      if (sibling) {
        closeSessionStore();
        closeRouterDb();
        const duplicate = snapshotHost();
        try {
          await duplicate.send("main", structuredClone(wake));
          expect(duplicate.inputs.size).toBe(0);
          expect(getDb().query("SELECT count(*) AS n FROM work_pause_inputs").get()).toEqual({ n: 1 });
          expect(listLocalInboxItems().filter((item) => item.sourceType === "runtime_agent_changed")).toHaveLength(1);
        } finally {
          await duplicate.close();
        }
      }
    });
  }

  for (const phase of ["restore", "prepare"]) {
    it(`REV-B2 keeps the sibling of a terminal folded part — ${phase}`, async () => {
      const { recordReassignedInputs } = await import("./work-pause.js");
      const { mergeRuntimeSteeringCohort } = await import("./delivery-queue.js");
      const owner = {
        sessionKey: SESSION_KEY,
        createdAt: getSession(SESSION_KEY)!.createdAt,
        agentId: "main",
        executorId: "main",
      };
      const [left, right] = ["retained", "owed"].map((prompt) => ({
        ...createQueuedRuntimeUserMessage({ prompt }),
        queueOwner: owner,
      })) as [RuntimeUserMessage, RuntimeUserMessage];
      const group = mergeRuntimeSteeringCohort([left, right], right);
      const retain = () => recordReassignedInputs(SESSION_KEY, owner.createdAt, "main", [left]);
      if (phase === "restore") retain();
      const live = existingConsumer([group]);
      const input = createRuntimeMessageGenerator({
        sessionName: "main",
        session: live,
        stashedMessages: new Map(),
        transformTurnPrompt: async ({ combinedPrompt }) => {
          if (phase === "prepare") retain();
          return combinedPrompt;
        },
      });
      try {
        const result = await input.next();
        expect(result.value?.message.content).toBe("owed");
        expect(live.currentTurnPendingIds).toEqual([right.pendingId!]);
        live.onTurnComplete!();
        expect(listLocalInboxItems().filter((item) => item.sourceType === "runtime_agent_changed")).toHaveLength(1);
      } finally {
        await input.return(undefined);
      }
    });
  }

  it("REV-B2 converts the original receipts of both folded parts after preparation", async () => {
    const { drainReleasedWork, scheduleWorkSuccessors } = await import("./work-pause.js");
    const { mergeRuntimeSteeringCohort } = await import("./delivery-queue.js");
    const { appendUniqueRuntimeMessages } = await import("./session-dispatcher.js");
    const { createdAt } = getOrCreateSession(SESSION_KEY, "removed", stateDir!);
    const owner = { sessionKey: SESSION_KEY, createdAt, agentId: "removed", executorId: "main" };
    const parts = ["left", "right"].map((prompt) => ({
      ...createQueuedRuntimeUserMessage({ prompt, _workReceipt: prompt }),
      queueOwner: owner,
    }));
    scheduleWorkSuccessors(SESSION_KEY, parts);
    const released: RuntimeUserMessage[] = [];
    await drainReleasedWork(async (_name, prompt) => {
      released.push(createQueuedRuntimeUserMessage(prompt));
    });
    const live = existingConsumer();
    const folded = mergeRuntimeSteeringCohort(released, released[1]!);
    appendUniqueRuntimeMessages(live.pendingMessages, [JSON.parse(JSON.stringify(folded))]);
    const config = configStore.getConfig();
    const input = createRuntimeMessageGenerator({
      sessionName: "main",
      session: live,
      stashedMessages: new Map(),
      transformTurnPrompt: async ({ combinedPrompt }) => {
        spyOn(configStore, "getConfig").mockReturnValue({
          ...config,
          agents: { ...config.agents, removed: { ...config.agents.main!, id: "removed" } },
        });
        return combinedPrompt;
      },
    });
    try {
      expect((await input.next()).done).toBeTrue();
      expect(
        getDb()
          .query(`SELECT receipt,state,admitted,json_extract(payload,'$.pendingId') AS id,
        json_extract(payload,'$.request') AS request FROM work_pause_inputs ORDER BY rowid`)
          .all(),
      ).toEqual(
        parts.map((part) => ({
          receipt: part.launchPrompt!.prompt,
          state: "recorded",
          admitted: 0,
          id: part.pendingId,
          request: part.launchPrompt!.prompt,
        })),
      );
      expect(listLocalInboxItems().filter((item) => item.sourceType === "runtime_agent_changed")).toHaveLength(2);
    } finally {
      await input.return(undefined);
    }
  });

  it("REV-B2 claim fences changed owners and never notifies for recovery context", async () => {
    const { drainReleasedWork, scheduleWorkSuccessors } = await import("./work-pause.js");
    const { createdAt } = getOrCreateSession(SESSION_KEY, "removed", stateDir!);
    const owner = { sessionKey: SESSION_KEY, createdAt, agentId: "removed", executorId: "main" };
    const atoms = ["notice", "user"].map((prompt) => ({
      ...createQueuedRuntimeUserMessage({ prompt }),
      queueOwner: owner,
      ...(prompt === "notice" && { recoveryNotice: true as const }),
    }));
    scheduleWorkSuccessors(SESSION_KEY, atoms);
    const config = configStore.getConfig();
    spyOn(configStore, "getConfig").mockReturnValue({
      ...config,
      agents: { ...config.agents, removed: { ...config.agents.main!, id: "removed" } },
    });
    const run = mock(async () => {});
    await drainReleasedWork(run);
    await drainReleasedWork(run);
    expect(run).not.toHaveBeenCalled();
    expect(getDb().query("SELECT state,admitted FROM work_pause_inputs ORDER BY rowid").all()).toEqual([
      { state: "recorded", admitted: 0 },
      { state: "recorded", admitted: 0 },
    ]);
    expect(listLocalInboxItems().filter((item) => item.sourceType === "runtime_agent_changed")).toHaveLength(1);
    expect(
      getDb()
        .query(
          "SELECT json_extract(payload,'$.prompt') AS prompt, json_extract(payload,'$.recoveryNotice') AS notice FROM work_pause_inputs ORDER BY rowid LIMIT 1",
        )
        .get(),
    ).toEqual({ prompt: null, notice: 1 });
  });

  it("REV-N1 snapshots a fallback executor while the persisted agent is unchanged", async () => {
    getOrCreateSession(SESSION_KEY, "removed", stateDir!);
    const { dispatcher, enter, close } = snapshotHost();
    const restartEpoch = "fallback";
    dbUpsertDaemonRestartEpoch({ restartEpoch, reason: "test", createdAt: Date.now() });
    try {
      await enter("main", "fallback", "prepared", { prompt: "fallback", deliveryBarrier: "after_response" });
      const live = dispatcher.streamingSessions.get("main")!;
      expect(live.agentId).toBe("main");
      expect(getSession(SESSION_KEY)?.agentId).toBe("removed");
      dispatcher.recordDaemonRestartSnapshot({ restartEpoch, reason: "test" });
      expect(dbGetDaemonRestartSessionSnapshot(restartEpoch, SESSION_KEY)?.metadata?.live).toBeTrue();
      expect(dbGetDaemonRestartPendingMessages(restartEpoch, SESSION_KEY)).toMatchObject([
        { pendingId: live.pendingMessages[0]!.pendingId },
      ]);
    } finally {
      await close();
    }
  });

  for (const returning of [true, false]) {
    const scenario = returning
      ? "the old fallback when its configured agent returns"
      : "the old executor when its agent disappears";
    it(`REV-N1 fences ${scenario}`, async () => {
      const config = configStore.getConfig();
      const removed = { ...config.agents.main!, id: "removed" };
      const withAgent = { ...config, agents: { ...config.agents, removed } };
      const configured = spyOn(configStore, "getConfig").mockReturnValue(returning ? config : withAgent);
      getOrCreateSession(SESSION_KEY, "removed", stateDir!);
      const { dispatcher, enter, close } = snapshotHost();
      const restartEpoch = "executor-changed";
      dbUpsertDaemonRestartEpoch({ restartEpoch, reason: "test", createdAt: Date.now() });
      try {
        await enter("main", "prepared", "prepared", { prompt: "prepared", deliveryBarrier: "after_response" });
        const live = dispatcher.streamingSessions.get("main")!;
        expect(live.agentId).toBe(returning ? "main" : "removed");
        configured.mockReturnValue(returning ? withAgent : config);
        dispatcher.recordDaemonRestartSnapshot({ restartEpoch, reason: "test" });
        expect(dbGetDaemonRestartSessionSnapshot(restartEpoch, SESSION_KEY)).toBeNull();
        expect(
          getDb().query("SELECT json_extract(payload, '$.pendingId') AS id,state FROM work_pause_inputs").all(),
        ).toEqual([{ id: live.pendingMessages[0]!.pendingId, state: "recorded" }]);
      } finally {
        await close();
      }
    });
  }

  function expectOnlyRetained(id: string, publishedEpoch?: string) {
    // The published path also journals the wake itself. Count all rows and
    // distinguish that non-runnable transport receipt from the user's input.
    expect(
      getDb()
        .query(`SELECT state,admitted,json_extract(payload,'$.pendingId') AS id,
      json_extract(payload,'$._daemonRestartResume.restartEpoch') AS wake
      FROM work_pause_inputs ORDER BY rowid`)
        .all(),
    ).toEqual([
      { state: "recorded", admitted: 0, id, wake: null },
      ...(publishedEpoch ? [{ state: "recorded", admitted: 1, id: null, wake: publishedEpoch }] : []),
    ]);
    const notices = listLocalInboxItems().filter((item) => item.sourceType === "runtime_agent_changed");
    expect(notices.map((item) => item.assignedToAgentId)).toEqual(["removed"]);
  }

  for (const path of ["restart", "stop", "stable"]) {
    it(`REV-B1 terminal successor keeps the launch owner — ${path}`, async () => {
      getOrCreateSession(SESSION_KEY, "removed", stateDir!);
      const config = configStore.getConfig();
      const configured = spyOn(configStore, "getConfig").mockReturnValue(config);
      const { dispatcher, enter, send, close } = snapshotHost();
      const epoch = "terminal-stop";
      dbUpsertDaemonRestartEpoch({ restartEpoch: epoch, reason: "test", createdAt: Date.now() });
      try {
        await enter("main", "first", "sent", { prompt: "first", deliveryBarrier: "after_response" });
        await send("main", { prompt: "terminal-successor", deliveryBarrier: "after_response" });
        const live = dispatcher.streamingSessions.get("main")!;
        const next = live.pendingMessages[1]!;
        const id = next.pendingId!;
        expect(live.agentId).toBe("main");
        if (path !== "stable")
          configured.mockReturnValue({
            ...config,
            agents: { ...config.agents, removed: { ...config.agents.main!, id: "removed" } },
          });
        // Also exercise a successor synthesized by the host with no previous binding.
        const copies = hostLoop.copyTerminalQueue(live, [{ ...next, queueOwner: undefined }]);
        expect(copies[0]?.queueOwner).toEqual({
          sessionKey: SESSION_KEY,
          createdAt: getSession(SESSION_KEY)!.createdAt,
          agentId: "removed",
          executorId: "main",
        });
        dispatcher.stashedMessages.set("main", copies);
        live.done = true;
        dispatcher.streamingSessions.delete("main");
        const delivered: string[] = [];
        const start = spyOn(launcher, "startRuntimeSession").mockImplementation(async (opts) => {
          delivered.push(await deliveredText(opts));
        });
        start.mockClear();
        if (path === "stop") {
          dispatcher.recordDaemonRestartSnapshot({ restartEpoch: epoch, reason: "test" });
          expect(dbGetDaemonRestartSessionSnapshot(epoch, SESSION_KEY)).toBeNull();
        } else {
          await dispatcher["restartStashedSession"]("main", "provider_change");
        }
        if (path === "stable") {
          expect(delivered).toEqual([expect.stringContaining("terminal-successor")]);
          expect(getDb().query("SELECT receipt FROM work_pause_inputs").all()).toEqual([]);
        } else {
          expect(start).not.toHaveBeenCalled();
          expectOnlyRetained(id);
        }
      } finally {
        await close();
      }
    });
  }

  it("REV-N12 preserves earlier owners when binding a folded queue", async () => {
    const { bindQueueOwner } = await import("./host-session.js");
    const { dispatcher, enter, close } = snapshotHost();
    try {
      await enter("main", "first", "sent");
      const live = dispatcher.streamingSessions.get("main")!;
      const launch = {
        sessionKey: SESSION_KEY,
        createdAt: getSession(SESSION_KEY)!.createdAt,
        agentId: "main",
        executorId: "main",
      };
      const prior = { ...launch, executorId: "earlier" };
      const separate = { ...launch, executorId: "other" };
      const left = createQueuedRuntimeUserMessage({ prompt: "left" });
      const right = { ...createQueuedRuntimeUserMessage({ prompt: "right" }), queueOwner: separate };
      const queue = bindQueueOwner(live, [{ ...left, queueOwner: prior, foldedFrom: [left, right] }]);
      expect(queue[0]?.queueOwner).toEqual(prior);
      expect(queue[0]?.foldedFrom?.map((part) => part.queueOwner)).toEqual([prior, separate]);
      expect(left.queueOwner).toBeUndefined();
    } finally {
      await close();
    }
  });

  for (const wait of ["capacity", "credential"]) {
    it(`REV-N12 rechecks the terminal owner after waiting for ${wait}`, async () => {
      const { createdAt } = getOrCreateSession(SESSION_KEY, "removed", stateDir!);
      const config = configStore.getConfig();
      const configured = spyOn(configStore, "getConfig").mockReturnValue(config);
      let available = false;
      const dispatcher = dispatcherForRecovery({
        maxConcurrentSessions: 1,
        interactiveReservedSessions: 0,
        isRuntimeCredentialAvailable: async () => available,
        runtimeCredentialRecheckMs: 3_600_000,
      });
      const live = {
        sessionKey: SESSION_KEY,
        sessionCreatedAt: createdAt,
        sessionAgentId: "removed",
        agentId: "main",
      } as RuntimeHostStreamingSession;
      const atom = createQueuedRuntimeUserMessage({ prompt: "waiting successor", deliveryBarrier: "after_response" });
      const queue = hostLoop.copyTerminalQueue(live, [atom]);
      dispatcher.stashedMessages.set("main", queue);
      try {
        if (wait === "capacity") {
          dispatcher.startReservations.add("busy");
          await dispatcher["restartStashedSession"]("main", "provider_change");
          expect(dispatcher["capacityBlockedRestarts"].has("main")).toBeTrue();
        } else {
          dispatcher.credentialWaiter.arm("main", { runtimeProvider: "claude" });
          expect(await dispatcher.credentialWaiter.check("main")).toBe("waiting");
        }
        expect(dispatcher.stashedMessages.get("main")?.[0]?.queueOwner).toEqual({
          sessionKey: SESSION_KEY,
          createdAt,
          agentId: "removed",
          executorId: "main",
        });
        const start = spyOn(dispatcher, "startStreamingSession").mockResolvedValue();
        configured.mockReturnValue({
          ...config,
          agents: { ...config.agents, removed: { ...config.agents.main!, id: "removed" } },
        });
        dispatcher.startReservations.delete("busy");
        available = true;
        for (let pass = 0; pass < 2; pass++) {
          dispatcher.drainPendingStarts();
          await dispatcher.credentialWaiter.check("main");
        }
        expect(start).not.toHaveBeenCalled();
        expect(dispatcher.stashedMessages.has("main")).toBeFalse();
        expect(dispatcher["capacityBlockedRestarts"].has("main")).toBeFalse();
        expect(dispatcher.credentialWaiter.has("main")).toBeFalse();
        expectOnlyRetained(atom.pendingId!);
      } finally {
        dispatcher.startReservations.clear();
        dispatcher.shutdownAll();
      }
    });
  }

  it("REV-N3 a free former name cannot retire a renamed handle", async () => {
    const { dispatcher, enter, send, close } = snapshotHost();
    try {
      await enter("main", "first", "sent");
      await send("main", { prompt: "successor", deliveryBarrier: "after_response" });
      const live = dispatcher.streamingSessions.get("main")!;
      const ids = live.pendingMessages.map((m) => m.pendingId);
      const { recoveryTarget } = await import("./message-types.js");
      const { RecoveryTargetChanged } = await import("./start-admission.js");
      const before = { sessionKey: SESSION_KEY, createdAt: getSession(SESSION_KEY)!.createdAt };
      renameSessionName(SESSION_KEY, "moved");
      await expect(
        dispatcher.handlePromptImmediate("main", { prompt: "in transit", [recoveryTarget]: before }),
      ).rejects.toBeInstanceOf(RecoveryTargetChanged);
      await expect(dispatcher.handlePromptImmediate("main", { prompt: "late" })).rejects.toBeInstanceOf(
        RecoveryTargetChanged,
      );
      expect(dispatcher.streamingSessions.get("main")).toBe(live);
      expect(live.done).toBeFalse();
      expect(live.pendingMessages.map((m) => m.pendingId)).toEqual(ids);
      expect(getDb().query("SELECT receipt FROM work_pause_inputs").all()).toEqual([]);
    } finally {
      await close();
    }
  });

  it("REV-B2 a late executor change converts each claimed part just once", async () => {
    const { drainReleasedWork, retainReleasedInput, scheduleWorkSuccessors } = await import("./work-pause.js");
    const config = configStore.getConfig();
    const configured = spyOn(configStore, "getConfig").mockReturnValue(config);
    const { createdAt } = getOrCreateSession(SESSION_KEY, "removed", stateDir!);
    const owner = { sessionKey: SESSION_KEY, createdAt, agentId: "removed", executorId: "main" };
    const parts = ["left", "right"].map((pendingId) => ({
      ...createQueuedRuntimeUserMessage({ prompt: pendingId }),
      pendingId,
    }));
    scheduleWorkSuccessors(SESSION_KEY, [{ ...parts[1]!, queueOwner: owner, foldedFrom: parts }], new Set(), createdAt);
    const seen: string[] = [];
    const drain = () =>
      drainReleasedWork(async (_name, prompt) => {
        configured.mockReturnValue({
          ...config,
          agents: { ...config.agents, removed: { ...config.agents.main!, id: "removed" } },
        });
        if (!retainReleasedInput(prompt)) seen.push(prompt.prompt);
        configured.mockReturnValue(config);
      });
    await drain();
    await drain();
    expect(seen).toEqual([]);
    expect(
      getDb()
        .query(
          "SELECT json_extract(payload,'$.pendingId') AS id FROM work_pause_inputs WHERE state='recorded' AND admitted=0 ORDER BY rowid",
        )
        .all(),
    ).toEqual([{ id: "left" }, { id: "right" }]);
    expect(listLocalInboxItems().filter((item) => item.sourceType === "runtime_agent_changed")).toHaveLength(2);
  });

  for (const ingress of ["boot", "published"])
    for (const change of ["return", "stable"]) {
      it(`REV-B2 rechecks a transferred pause — ${ingress} — ${change}`, async () => {
        getOrCreateSession(SESSION_KEY, "removed", stateDir!);
        const config = configStore.getConfig();
        const configured = spyOn(configStore, "getConfig").mockReturnValue(config);
        const restoreAgent = () =>
          configured.mockReturnValue({
            ...config,
            agents: { ...config.agents, removed: { ...config.agents.main!, id: "removed" } },
          });
        const { dispatcher, enter, close } = snapshotHost();
        const restartEpoch = "fallback-stop";
        dbUpsertDaemonRestartEpoch({ restartEpoch, reason: "test", createdAt: Date.now() });
        let id: string;
        try {
          await enter("main", "held", "prepared", { prompt: "held", deliveryBarrier: "after_response" });
          const live = dispatcher.streamingSessions.get("main")!;
          expect(live.agentId).toBe("main");
          expect(live.sessionAgentId).toBe("removed");
          id = live.pendingMessages[0]!.pendingId!;
          dispatcher.recordDaemonRestartSnapshot({ restartEpoch, reason: "test" });
        } finally {
          await close();
        }
        closeSessionStore();
        closeRouterDb();
        const snapshot = dbGetDaemonRestartSessionSnapshot(restartEpoch, SESSION_KEY)!;
        const published: RuntimeLaunchPrompt[] = [];
        const pause = () => applyWorkControl(SESSION_KEY, "owner", "hold", "!pause");
        let held = ingress === "boot" ? pause() : undefined;
        await deliverDaemonRestartSessionEvent(
          { restartEpoch, reason: "test", sessionName: "main", sessionKey: SESSION_KEY, kind: "active", snapshot },
          {
            hasDelivery: dbHasDaemonRestartResumeDelivery,
            markDelivered: dbMarkDaemonRestartResumeDelivered,
            isTerminalTaskSession: () => false,
            resolveSource: () => undefined,
            publish: async (_name, wake) => {
              published.push(wake);
            },
          },
        );
        expect(published).toHaveLength(ingress === "boot" ? 0 : 1);
        held ??= pause();
        const receiver = dispatcherForRecovery();
        try {
          for (const wake of published) await receiver.handlePromptImmediate("main", structuredClone(wake));
        } finally {
          receiver.shutdownAll();
        }
        expect(
          getDb()
            .query(
              "SELECT state,admitted,json_extract(queue_binding,'$.pendingId') AS id FROM work_pause_inputs WHERE state='waiting'",
            )
            .all(),
        ).toEqual([{ state: "waiting", admitted: 1, id }]);
        closeSessionStore();
        closeRouterDb();
        if (change === "return") restoreAgent();
        expect(applyWorkControl(SESSION_KEY, "owner", "release", "!resume " + held.id).resumed).toBeTrue();
        const next = dispatcherForRecovery({ getConfigModel: () => "sonnet" });
        const { sub } = liveIntake(next);
        const seen: string[] = [];
        const start = spyOn(launcher, "startRuntimeSession").mockImplementation(async (opts) => {
          if (change === "return") return;
          expect(createQueuedRuntimeUserMessage(opts.prompt).pendingId).toBe(id);
          seen.push(await deliveredText(opts));
        });
        start.mockClear();
        try {
          await sub["drainReleased"]();
          await sub["drainReleased"]();
          configured.mockReturnValue(config);
          closeSessionStore();
          closeRouterDb();
          await sub["drainReleased"]();
          if (change === "return") {
            expect(start).not.toHaveBeenCalled();
            expectOnlyRetained(id, ingress === "published" ? restartEpoch : undefined);
          } else {
            expect(seen).toEqual([expect.stringContaining("held")]);
            expect(listLocalInboxItems().filter((item) => item.sourceType === "runtime_agent_changed")).toHaveLength(0);
          }
        } finally {
          next.shutdownAll();
        }
      });
    }

  for (const phase of ["before publication", "after publication", "paused after publication"]) {
    it(`REV-B2 fences the prepared fallback when its configured executor returns — ${phase}`, async () => {
      getOrCreateSession(SESSION_KEY, "removed", stateDir!);
      const config = configStore.getConfig();
      const configured = spyOn(configStore, "getConfig").mockReturnValue(config);
      const restoreAgent = () =>
        configured.mockReturnValue({
          ...config,
          agents: { ...config.agents, removed: { ...config.agents.main!, id: "removed" } },
        });
      const { dispatcher, enter, close } = snapshotHost();
      const restartEpoch = "fallback-stop";
      dbUpsertDaemonRestartEpoch({ restartEpoch, reason: "test", createdAt: Date.now() });
      let id: string;
      try {
        await enter("main", "held", "prepared", { prompt: "held", deliveryBarrier: "after_response" });
        const live = dispatcher.streamingSessions.get("main")!;
        expect(live.agentId).toBe("main");
        expect(live.sessionAgentId).toBe("removed");
        id = live.pendingMessages[0]!.pendingId!;
        dispatcher.recordDaemonRestartSnapshot({ restartEpoch, reason: "test" });
      } finally {
        await close();
      }
      closeSessionStore();
      closeRouterDb();
      const next = dispatcherForRecovery({ getConfigModel: () => "sonnet" });
      const { sub } = liveIntake(next);
      const start = spyOn(launcher, "startRuntimeSession").mockResolvedValue();
      start.mockClear();
      try {
        const snapshot = dbGetDaemonRestartSessionSnapshot(restartEpoch, SESSION_KEY)!;
        expect(snapshot.metadata?.live).toBeTrue();
        const published: RuntimeLaunchPrompt[] = [];
        if (phase === "before publication") restoreAgent();
        await deliverDaemonRestartSessionEvent(
          { restartEpoch, reason: "test", sessionName: "main", sessionKey: SESSION_KEY, kind: "active", snapshot },
          {
            hasDelivery: dbHasDaemonRestartResumeDelivery,
            markDelivered: dbMarkDaemonRestartResumeDelivered,
            isTerminalTaskSession: () => false,
            resolveSource: () => undefined,
            publish: async (_name, wake) => {
              published.push(wake);
            },
          },
        );
        expect(published).toHaveLength(phase === "before publication" ? 0 : 1);
        restoreAgent();
        const pause =
          phase === "paused after publication" ? applyWorkControl(SESSION_KEY, "owner", "hold", "!pause") : undefined;
        for (const wake of published) await next.handlePromptImmediate("main", structuredClone(wake));
        if (pause) expect(applyWorkControl(SESSION_KEY, "owner", "release", "!resume " + pause.id).resumed).toBeTrue();
        // Even reverting configuration cannot resurrect a retained epoch.
        configured.mockReturnValue(config);
        for (const wake of published) await next.handlePromptImmediate("main", structuredClone(wake));
        await sub["drainReleased"]();
        expect(start).not.toHaveBeenCalled();
        expect(
          getDb().query("SELECT state,admitted,json_extract(payload,'$.pendingId') AS id FROM work_pause_inputs").all(),
        ).toEqual([{ state: "recorded", admitted: 0, id }]);
        const notices = listLocalInboxItems().filter((item) => item.sourceType === "runtime_agent_changed");
        expect(notices.map((item) => item.assignedToAgentId)).toEqual(["removed"]);
      } finally {
        next.shutdownAll();
      }
    });
  }

  it("REV-B2 rolls back all stash records if the second write fails", () => {
    const dispatcher = dispatcherForRecovery();
    const { createdAt } = getSession(SESSION_KEY)!;
    const owner = { sessionKey: SESSION_KEY, createdAt, agentId: "main", executorId: "old" };
    const queue = ["left", "right"].map((prompt) => ({
      ...createQueuedRuntimeUserMessage({ prompt }),
      queueOwner: owner,
    }));
    dispatcher.stashedMessages.set("main", queue);
    const records = () => getDb().query("SELECT state FROM work_pause_inputs").all();
    const notices = () => listLocalInboxItems().filter((item) => item.sourceType === "runtime_agent_changed");
    getDb().exec(`CREATE TEMP TRIGGER refuse_second_stash BEFORE INSERT ON work_pause_inputs
      WHEN json_extract(NEW.payload,'$.request')='right' BEGIN SELECT RAISE(ABORT,'second stash write'); END`);
    try {
      expect(() => dispatcher["retainReassignedStash"]("main")).toThrow("second stash write");
      expect(dispatcher.stashedMessages.get("main")).toBe(queue);
      expect(records()).toEqual([]);
      expect(notices()).toHaveLength(0);
      getDb().exec("DROP TRIGGER refuse_second_stash");
      expect(dispatcher["retainReassignedStash"]("main")).toBeTrue();
      expect(dispatcher.stashedMessages.has("main")).toBeFalse();
      expect(records()).toEqual([{ state: "recorded" }, { state: "recorded" }]);
      expect(notices()).toHaveLength(2);
    } finally {
      getDb().exec("DROP TRIGGER IF EXISTS refuse_second_stash");
      dispatcher.shutdownAll();
    }
  });

  for (const shape of ["single", "folded"]) {
    it(`REV-B2 fences an ordinary executor change at handoff — ${shape}`, async () => {
      const { mergeRuntimeSteeringCohort } = await import("./delivery-queue.js");
      getOrCreateSession(SESSION_KEY, "removed", stateDir!);
      const config = configStore.getConfig();
      const parts = (shape === "single" ? ["left"] : ["left", "right"]).map((prompt) =>
        createQueuedRuntimeUserMessage({ prompt }),
      );
      const live = existingConsumer([mergeRuntimeSteeringCohort(parts, parts.at(-1)!)]);
      const input = createRuntimeMessageGenerator({
        sessionName: "main",
        session: live,
        stashedMessages: new Map(),
        transformTurnPrompt: async ({ combinedPrompt }) => {
          spyOn(configStore, "getConfig").mockReturnValue({
            ...config,
            agents: { ...config.agents, removed: { ...config.agents.main!, id: "removed" } },
          });
          return combinedPrompt;
        },
      });
      try {
        expect((await input.next()).done).toBeTrue();
        expect(
          getDb()
            .query(`SELECT json_extract(payload,'$.pendingId') AS id FROM work_pause_inputs
        WHERE state='recorded' AND admitted=0 ORDER BY rowid`)
            .all(),
        ).toEqual(parts.map(({ pendingId: id }) => ({ id })));
        expect(listLocalInboxItems().filter((item) => item.sourceType === "runtime_agent_changed")).toHaveLength(
          parts.length,
        );
      } finally {
        await input.return(undefined);
      }
    });
  }

  it("REV-N2 finishes unrelated snapshots before reporting a retention write failure", async () => {
    const { dispatcher, enter, send, close } = snapshotHost();
    const restartEpoch = "retention-failure";
    dbUpsertDaemonRestartEpoch({ restartEpoch, reason: "test", createdAt: Date.now() });
    try {
      await enter("main", "old", "sent");
      await send("main", { ...steeringPrompt("waiting"), deliveryBarrier: "after_response" });
      getOrCreateSession(SESSION_KEY, "other", stateDir!);
      const healthy = getOrCreateSession("agent:main:healthy", "main", stateDir!, { name: "healthy" });
      dispatcher.stashedMessages.set("healthy", [createQueuedRuntimeUserMessage({ prompt: "healthy" })]);
      getDb().exec(`CREATE TEMP TRIGGER refuse_record BEFORE INSERT ON work_pause_inputs
        BEGIN SELECT RAISE(ABORT,'refused record'); END`);
      expect(() => dispatcher.recordDaemonRestartSnapshot({ restartEpoch, reason: "test" })).toThrow();
      expect(dbGetDaemonRestartPendingMessages(restartEpoch, healthy.sessionKey)).toHaveLength(1);
      expect(dbGetDaemonRestartSessionSnapshot(restartEpoch, SESSION_KEY)).toBeNull();
    } finally {
      getDb().exec("DROP TRIGGER IF EXISTS refuse_record");
      await close();
    }
  });

  for (const field of ["sessionCreatedAt", "sessionAgentId"] as const) {
    it(`REV-N1 skips an incomplete launch binding — ${field}`, async () => {
      const { dispatcher, enter, close } = snapshotHost();
      const restartEpoch = "unbound";
      dbUpsertDaemonRestartEpoch({ restartEpoch, reason: "test", createdAt: Date.now() });
      try {
        await enter("main", "unbound", "prepared");
        const live = dispatcher.streamingSessions.get("main")!;
        dispatcher.streamingSessions.set("main", { ...live, [field]: undefined });
        try {
          expect(dispatcher.recordDaemonRestartSnapshot({ restartEpoch, reason: "test" })).toBe(0);
          expect(dbGetDaemonRestartSessionSnapshot(restartEpoch, SESSION_KEY)).toBeNull();
          expect(getDb().query("SELECT state FROM work_pause_inputs").all()).toEqual([]);
        } finally {
          dispatcher.streamingSessions.set("main", live);
        }
      } finally {
        await close();
      }
    });
  }

  for (const path of ["live", "snapshot"]) {
    it(`REV-N2 preserves an unattempted successor across agent reassignment — ${path}`, async () => {
      const config = configStore.getConfig();
      const other = { ...config.agents.main!, id: "other" };
      spyOn(configStore, "getConfig").mockReturnValue({ ...config, agents: { ...config.agents, other } });
      const { dispatcher, enter, send, close } = snapshotHost();
      const restartEpoch = "reassigned";
      dbUpsertDaemonRestartEpoch({ restartEpoch, reason: "test", createdAt: Date.now() });
      try {
        await enter("main", "old", "sent");
        await send("main", { ...steeringPrompt("queued"), deliveryBarrier: "after_response" });
        const live = dispatcher.streamingSessions.get("main")!;
        expect(live.pendingMessages).toHaveLength(2);
        const queued = live.pendingMessages[1]!;
        expect(queued.launchPrompt?.source?.sourceMessageId).toBe("message-queued");
        expect(live.currentTurnPendingIds).not.toContain(queued.pendingId!);
        const types = await import("./message-types.js");
        const { createdAt } = getSession(SESSION_KEY)!;
        expect(live.sessionCreatedAt).toBe(createdAt);
        expect(queued.launchPrompt?.[types.recoveryTarget]).toEqual({ sessionKey: SESSION_KEY, createdAt });
        expect(queued.clientMessageId).toBeUndefined();
        const id = queued.pendingId!;
        expect(id).toBeTruthy();
        getOrCreateSession(SESSION_KEY, "other", stateDir!);
        if (path === "live") {
          const start = spyOn(launcher, "startRuntimeSession").mockResolvedValue();
          // A later owner check could drain a wrongly published stash before we inspect it.
          const stashed = spyOn(dispatcher.stashedMessages, "set");
          await dispatcher.handlePromptImmediate("main", { prompt: "new route", _agentId: "other" });
          expect(stashed.mock.calls.flatMap(([, messages]) => messages.map((m) => m.pendingId))).not.toContain(id);
          expect(start).toHaveBeenCalledTimes(1);
          expect(dispatcher.stashedMessages.get("main") ?? []).toEqual([]);
          expect(start.mock.calls[0]![0].prompt.context).toBeUndefined();
          expect(start.mock.calls[0]![0].prompt._approvalSource).toBeUndefined();
        }
        const { drainReleasedWork } = await import("./work-pause.js");
        for (let pass = 0; pass < 2; pass++) {
          dispatcher.recordDaemonRestartSnapshot({ restartEpoch, reason: "test" });
          expect(dbGetDaemonRestartSessionSnapshot(restartEpoch, SESSION_KEY)).toBeNull();
          expect(dbGetDaemonRestartPendingMessages(restartEpoch, SESSION_KEY)).toEqual([]);
        }
        const released = mock(async () => {});
        await drainReleasedWork(released);
        expect(released).not.toHaveBeenCalled();
        const notices = listLocalInboxItems().filter((item) => item.sourceType === "runtime_agent_changed");
        expect(notices).toHaveLength(1);
        expect(notices[0]?.assignedToAgentId).toBe("main");
        expect(notices[0]?.metadata).toEqual({ reason: "agent_changed" });
        expect(JSON.stringify(notices)).not.toContain("message-queued");
        const rows = getDb()
          .query(`SELECT session_key, session_created_at, state, admitted, payload
          FROM work_pause_inputs`)
          .all() as {
          session_key: string;
          session_created_at: number;
          state: string;
          admitted: number;
          payload: string;
        }[];
        expect(rows.map((row) => ({ ...row, payload: JSON.parse(row.payload) }))).toEqual([
          {
            session_key: SESSION_KEY,
            session_created_at: createdAt,
            state: "recorded",
            admitted: 0,
            payload: { reason: "agent_changed", originalAgentId: "main", pendingId: id, request: "queued" },
          },
        ]);
      } finally {
        await close();
      }
    });
  }

  it("REV-N2 only the fresh admission reaches the new live executor and its next snapshot", async () => {
    const config = configStore.getConfig();
    const other = { ...config.agents.main!, id: "other" };
    spyOn(configStore, "getConfig").mockReturnValue({ ...config, agents: { ...config.agents, other } });
    const { dispatcher, enter, send, close } = snapshotHost();
    const restartEpoch = "after-retirement";
    dbUpsertDaemonRestartEpoch({ restartEpoch, reason: "test", createdAt: Date.now() });
    try {
      await enter("main", "old", "sent");
      await send("main", {
        ...steeringPrompt("queued"),
        deliveryBarrier: "after_response",
        _approvalSource: steeringPrompt("previous").source,
      });
      const old = dispatcher.streamingSessions.get("main")!;
      const queuedId = old.pendingMessages[1]!.pendingId;
      dispatcher.heldSkipTurnMessages.set("main", ["previous note"]);
      getOrCreateSession(SESSION_KEY, "other", stateDir!);
      await enter("main", "fresh", "prepared", {
        prompt: "fresh",
        _agentId: "other",
        deliveryBarrier: "after_response",
      });
      const next = dispatcher.streamingSessions.get("main")!;
      expect(next.agentId).toBe("other");
      expect(next.pendingMessages).toHaveLength(1);
      const fresh = next.pendingMessages[0]!;
      expect(fresh.pendingId).not.toBe(queuedId);
      expect(fresh.launchPrompt?.prompt).toContain("fresh");
      expect(fresh.launchPrompt?.prompt).not.toContain("queued");
      expect(fresh.launchPrompt?.context).toBeUndefined();
      expect(fresh.launchPrompt?._approvalSource).toBeUndefined();
      expect(fresh.message.content).not.toContain("previous note");
      dispatcher.recordDaemonRestartSnapshot({ restartEpoch, reason: "test" });
      const saved = dbGetDaemonRestartPendingMessages(restartEpoch, SESSION_KEY) as RuntimeUserMessage[];
      expect(saved.map((m) => m.pendingId)).toEqual([fresh.pendingId!]);
      expect(
        getDb().query("SELECT json_extract(payload,'$.pendingId') AS id,state FROM work_pause_inputs").all(),
      ).toEqual([{ id: queuedId, state: "recorded" }]);
    } finally {
      await close();
    }
  });

  for (const path of [
    "live",
    "snapshot",
    "stash capture",
    "stash restore",
    "after stop",
    "live write failure",
    "snapshot write failure",
  ]) {
    it(`REV-N2 keeps one private input through two cold restarts — ${path}`, async () => {
      const config = configStore.getConfig();
      const other = { ...config.agents.main!, id: "other" };
      spyOn(configStore, "getConfig").mockReturnValue({ ...config, agents: { ...config.agents, other } });
      const { dispatcher, enter, send, close } = snapshotHost();
      const epoch = "first-stop";
      dbUpsertDaemonRestartEpoch({ restartEpoch: epoch, reason: "test", createdAt: Date.now() });
      let id: string;
      try {
        await enter("main", "first", "sent");
        await send("main", {
          ...steeringPrompt("retained"),
          deliveryBarrier: "after_response",
          _approvalSource: steeringPrompt("approval").source,
        });
        const live = dispatcher.streamingSessions.get("main")!;
        const original = live.pendingMessages[1]!;
        id = original.pendingId!;
        expect(id).toBeTruthy();
        expect(original.launchPrompt?.context?.messageId).toBe("message-retained");
        if (path.startsWith("stash") || path === "after stop") {
          expect(dispatcher.abortSession("main")).toBeTrue();
          expect(dispatcher.stashedMessages.get("main")?.some((m) => m.pendingId === id)).toBeTrue();
          expect(dispatcher.streamingSessions.has("main")).toBeFalse();
        }
        if (path !== "after stop") getOrCreateSession(SESSION_KEY, "other", stateDir!);
        if (path.endsWith("write failure")) {
          getDb().exec(`CREATE TEMP TRIGGER refuse_record BEFORE INSERT ON work_pause_inputs
            BEGIN SELECT RAISE(ABORT,'refused record'); END`);
        }
        const launch = spyOn(launcher, "startRuntimeSession").mockResolvedValue();
        if (path === "live write failure") {
          await expect(
            dispatcher.handlePromptImmediate("main", { prompt: "new", _agentId: "other" }),
          ).rejects.toThrow();
          expect(launch).not.toHaveBeenCalled();
          expect(dispatcher.streamingSessions.get("main")).toBe(live);
          expect(live.pendingMessages).toContain(original);
          getDb().exec("DROP TRIGGER refuse_record");
        }
        if (path.startsWith("live")) {
          await dispatcher.handlePromptImmediate("main", { prompt: "new", _agentId: "other" });
          expect(launch).toHaveBeenCalledTimes(1);
          expect(launch.mock.calls[0]![0].prompt.context).toBeUndefined();
          expect(launch.mock.calls[0]![0].prompt._approvalSource).toBeUndefined();
        }
        if (path === "stash restore") {
          await dispatcher["restartStashedSession"]("main", "runtime_credential_available");
          expect(launch).not.toHaveBeenCalled();
        }
        const stop = () => dispatcher.recordDaemonRestartSnapshot({ restartEpoch: epoch, reason: "test" });
        if (path === "snapshot write failure") expect(stop).toThrow();
        else stop();
        if (path !== "after stop") expect(dbGetDaemonRestartSessionSnapshot(epoch, SESSION_KEY)).toBeNull();
        else
          expect(dbGetDaemonRestartPendingMessages(epoch, SESSION_KEY)).toContainEqual(
            expect.objectContaining({ pendingId: id }),
          );
      } finally {
        await close();
      }

      const records = () =>
        getDb()
          .query("SELECT state,admitted,payload FROM work_pause_inputs")
          .all()
          .map((row) => {
            const { state, admitted, payload } = row as { state: string; admitted: number; payload: string };
            return { state, admitted, payload: JSON.parse(payload) };
          });
      const expected = [
        {
          state: "recorded",
          admitted: 0,
          payload: { reason: "agent_changed", originalAgentId: "main", pendingId: id, request: "retained" },
        },
      ];
      for (const previous of [epoch, "second-stop"]) {
        closeSessionStore();
        closeRouterDb();
        if (path === "after stop" && previous === epoch) getOrCreateSession(SESSION_KEY, "other", stateDir!);
        const next = dispatcherForRecovery({ getConfigModel: () => "sonnet" });
        const intake = liveIntake(next);
        const start = spyOn(launcher, "startRuntimeSession").mockResolvedValue();
        start.mockClear();
        try {
          if (path === "snapshot write failure" && previous === epoch) {
            const fs = await import("node:fs");
            const dir = stateDir! + "/pending-agent-change-records";
            const files = fs.existsSync(dir) ? fs.readdirSync(dir) : [];
            expect(files.length).toEqual(1);
            const file = dir + "/" + files[0]!;
            expect(fs.statSync(file).mode & 0o077).toBe(0);
            const copy = JSON.parse(fs.readFileSync(file, "utf8"));
            expect(Object.keys(copy).sort()).toEqual([
              "createdAt",
              "key",
              "originalAgentId",
              "pendingId",
              "receipt",
              "request",
            ]);
            expect(copy.pendingId).toBe(id);
            ensureLocalInboxSchema();
            getDb().exec(`CREATE TEMP TRIGGER refuse_notice BEFORE INSERT ON inbox_items
              BEGIN SELECT RAISE(ABORT,'refused notice'); END`);
            expect(() => intake.sub.recoverPendingRestarts()).toThrow();
            expect(records()).toEqual([]);
            expect(fs.existsSync(file)).toBeTrue();
            getDb().exec("DROP TRIGGER refuse_notice");
            intake.sub.recoverPendingRestarts();
            expect(fs.existsSync(file)).toBeFalse();
          }
          intake.sub.recoverPendingRestarts();
          const snapshot = dbGetDaemonRestartSessionSnapshot(previous, SESSION_KEY);
          if (snapshot) {
            const publish = mock(async () => {});
            await deliverDaemonRestartSessionEvent(
              {
                restartEpoch: previous,
                reason: "test",
                sessionName: "main",
                sessionKey: SESSION_KEY,
                kind: "active",
                snapshot,
              },
              {
                hasDelivery: dbHasDaemonRestartResumeDelivery,
                markDelivered: dbMarkDaemonRestartResumeDelivered,
                isTerminalTaskSession: () => false,
                resolveSource: () => undefined,
                publish,
              },
            );
            expect(publish).not.toHaveBeenCalled();
            const wake = buildDaemonRestartResumePrompt({
              restartEpoch: previous,
              sessionKey: SESSION_KEY,
              reason: "test",
              mode: "pending_only",
            });
            await next.handlePromptImmediate("main", wake);
          }
          await intake.sub["drainReleased"]();
          expect(start).not.toHaveBeenCalled();
          expect(records()).toEqual(expected);
          const notices = listLocalInboxItems().filter((item) => item.sourceType === "runtime_agent_changed");
          expect(notices).toHaveLength(1);
          expect(notices[0]?.assignedToAgentId).toBe("main");
          expect(JSON.stringify(notices)).not.toContain("retained");
          if (previous === epoch) {
            dbUpsertDaemonRestartEpoch({ restartEpoch: "second-stop", reason: "test", createdAt: Date.now() });
            next.recordDaemonRestartSnapshot({ restartEpoch: "second-stop", reason: "test" });
            expect(dbGetDaemonRestartSessionSnapshot("second-stop", SESSION_KEY)).toBeNull();
          } else {
            // Equal text is not the same admission. Only the new envelope may launch.
            await intake.send({ prompt: "retained", _agentId: "other", deliveryBarrier: "after_response" });
            expect(intake.msg.ack).toHaveBeenCalledTimes(1);
            await intake.sub["drainReleased"]();
            expect(start).toHaveBeenCalledTimes(1);
            const fresh = start.mock.calls[0]![0];
            expect(fresh.prompt._agentId).toBe("other");
            expect(fresh.prompt.context).toBeUndefined();
            expect(fresh.prompt._approvalSource).toBeUndefined();
            expect(fresh.prompt.source).toBeUndefined();
            expect(fresh.stashedMessages.size).toBe(0);
            expect(records()).toEqual(expected);
          }
        } finally {
          next.shutdownAll();
        }
      }
    });
  }

  // Even a real admission for the destination must not make an old copy executable.
  for (const mode of ["allowed", "denied", "absent", "attempted", "revoked", "changed text", "missing executor"]) {
    it(`REV-N2 never releases retained task input — ${mode}`, async () => {
      const { prepareTaskDispatch, admitTaskDispatch } = await import("../tasks/dispatch-admission.js");
      const types = await import("./message-types.js");
      const config = configStore.getConfig();
      const other = { ...config.agents.main!, id: "other" };
      const configured = spyOn(configStore, "getConfig").mockReturnValue({
        ...config,
        agents: { ...config.agents, other },
      });
      const { task } = dbCreateTask({ title: "Reassignment", instructions: "compute" });
      const key = "agent:other:thread:" + task.threadId;
      const name = "assignment";
      const { createdAt } = getOrCreateSession(key, "main", stateDir!, { name });
      const dispatcher = dispatcherForRecovery();
      const live = { ...existingConsumer(), sessionKey: key, sessionCreatedAt: createdAt };
      live.queryHandle.interrupt = async () => {};
      dispatcher.streamingSessions.set(name, live);
      getOrCreateSession(key, "other", stateDir!);
      const dispatched = dbDispatchTask(task.id, { agentId: "other", sessionName: name });
      const frozen = prepareTaskDispatch(dispatched.task, dispatched.assignment, "compute");
      const target = { sessionKey: key, createdAt };
      if (mode !== "absent") await admitTaskDispatch(name, frozen, async () => {});
      const queued = createQueuedRuntimeUserMessage({
        ...frozen,
        [types.recoveryTarget]: target,
        context: steeringPrompt("previous").context,
        _approvalSource: steeringPrompt("previous").source,
        ...(mode === "changed text" ? { prompt: "changed" } : {}),
      });
      if (mode === "attempted") queued.clientMessageId = "sent";
      if (mode === "denied") dbCompleteTask(task.id, { message: "terminal" });
      live.pendingMessages.push(queued);
      const seen: RuntimeLaunchPrompt[] = [];
      const sub = new RuntimePromptSubscription({
        isRunning: () => true,
        canAcceptPrompt: () => true,
        getStreamingSessionCount: () => 0,
        markConsumerReady: () => {},
        handlePrompt: async (_name, accepted) => {
          seen.push(accepted);
        },
      });
      try {
        for (const restartEpoch of ["one", "two"]) {
          dbUpsertDaemonRestartEpoch({ restartEpoch, reason: "test", createdAt: Date.now() });
          dispatcher.recordDaemonRestartSnapshot({ restartEpoch, reason: "test" });
          expect(dbGetDaemonRestartSessionSnapshot(restartEpoch, key)).toBeNull();
        }
        if (mode === "revoked") dbCompleteTask(task.id, { message: "terminal" });
        if (mode === "missing executor") configured.mockReturnValue(config);
        await sub["drainReleased"]();
        await sub["drainReleased"]();
        expect(seen).toEqual([]);
        const rows = getDb().query("SELECT state FROM work_pause_inputs").all();
        expect(rows).toEqual(mode === "attempted" ? [] : [{ state: "recorded" }]);
        const notices = listLocalInboxItems().filter((item) => item.sourceType === "runtime_agent_changed");
        expect(notices).toHaveLength(mode === "attempted" ? 0 : 1);
      } finally {
        dispatcher.shutdownAll();
      }
    });
  }

  for (const phase of ["prepared", "handed off"]) {
    it(`REV-N2 keeps the standalone input during interruption and records folded parts once — ${phase}`, async () => {
      const types = await import("./message-types.js");
      const target = { sessionKey: SESSION_KEY, createdAt: getSession(SESSION_KEY)!.createdAt };
      const queued = (text: string) =>
        createQueuedRuntimeUserMessage({ ...steeringPrompt(text), [types.recoveryTarget]: target });
      const first = queued("first");
      const later = queued("later");
      const live = existingConsumer([first]);
      live.queryHandle.interrupt = async () => {};
      const dispatcher = dispatcherForRecovery();
      dispatcher.streamingSessions.set("main", live);
      const preparing = Promise.withResolvers<void>();
      const finish = Promise.withResolvers<void>();
      const input = createRuntimeMessageGenerator({
        sessionName: "main",
        session: live,
        stashedMessages: dispatcher.stashedMessages,
        transformTurnPrompt: async ({ combinedPrompt }) => {
          if (phase === "prepared") {
            preparing.resolve();
            await finish.promise;
          }
          return combinedPrompt;
        },
      });
      const pull = input.next();
      try {
        if (phase === "prepared") await Promise.race([preparing.promise, pull]);
        else await pull;
        expect(live.currentTurnHandedOff).toBe(phase === "handed off");
        expect(first.clientMessageId).toBeTruthy();
        live.pendingMessages.push(later);
        const folded = prepareRuntimeInterruptSuccessor("main", live)!.message;
        expect(folded.foldedFrom?.map((atom) => atom.pendingId)).toEqual([first.pendingId, later.pendingId]);
        expect(folded.foldedFrom?.[0]?.clientMessageId).toBe(first.clientMessageId);
        expect(folded.foldedFrom?.[0]?.unhandedAfterFailure === true).toBe(phase === "prepared");
        expect(live.pendingMessages[0]).toBe(first);
        live.currentTurnSuperseded = true;
        getOrCreateSession(SESSION_KEY, "other", stateDir!);
        for (const restartEpoch of ["one", "two"]) {
          dbUpsertDaemonRestartEpoch({ restartEpoch, reason: "test", createdAt: Date.now() });
          dispatcher.recordDaemonRestartSnapshot({ restartEpoch, reason: "test" });
          expect(dbGetDaemonRestartSessionSnapshot(restartEpoch, SESSION_KEY)).toBeNull();
        }
        const rows = getDb()
          .query(
            "SELECT json_extract(payload,'$.pendingId') AS id FROM work_pause_inputs WHERE state='recorded' AND admitted=0 ORDER BY rowid",
          )
          .all();
        expect(rows).toEqual(
          phase === "prepared" ? [{ id: first.pendingId }, { id: later.pendingId }] : [{ id: later.pendingId }],
        );
      } finally {
        dispatcher.shutdownAll();
        finish.resolve();
        await pull;
        await input.return(undefined);
      }
    });
  }

  it("REV-N2 records only unattempted inputs of the same generation in a folded queue", async () => {
    const { recordReassignedInputs } = await import("./work-pause.js");
    const types = await import("./message-types.js");
    const createdAt = getSession(SESSION_KEY)!.createdAt;
    const bound = (prompt: string, sessionKey = SESSION_KEY, generation = createdAt) =>
      createQueuedRuntimeUserMessage({ prompt, [types.recoveryTarget]: { sessionKey, createdAt: generation } });
    const carrier = bound("composed");
    carrier.foldedFrom = [
      bound("owned"),
      bound("foreign", "another"),
      bound("stale", SESSION_KEY, createdAt - 1),
      createQueuedRuntimeUserMessage({ prompt: "unbound" }),
      { ...bound("sent"), clientMessageId: "sent" },
      { ...bound("replay"), replay: true },
      { ...bound("committed"), restartReceipt: { epoch: "before", key: SESSION_KEY, id: "spent", committed: true } },
      bound("last"),
    ];
    expect(recordReassignedInputs(SESSION_KEY, createdAt, "main", [{ ...carrier, clientMessageId: "sent" }])).toBe(0);
    expect(recordReassignedInputs(SESSION_KEY, createdAt, "main", [carrier])).toBe(3);
    expect(recordReassignedInputs(SESSION_KEY, createdAt, "main", [carrier])).toBe(0);
    expect(
      getDb().query("SELECT json_extract(payload, '$.request') AS request FROM work_pause_inputs ORDER BY rowid").all(),
    ).toEqual([{ request: "owned" }, { request: "unbound" }, { request: "last" }]);
  });

  for (const peer of ["foreign", "idle"]) {
    it(`REV-N3 only the retry owner gets the saved flag — ${peer}`, async () => {
      const { dispatcher, enter, close } = snapshotHost();
      const restartEpoch = "capacity-rename";
      const now = Date.now();
      dbUpsertDaemonRestartEpoch({ restartEpoch, reason: "test", createdAt: now });
      try {
        await enter("main", "retry", "prepared");
        const original = dispatcher.streamingSessions.get("main")!;
        const retry = original.pendingMessages[0]!;
        retry.providerCapacityRetry = { startedAt: now, retries: 1, notBefore: now + 5000 };
        renameSessionName(SESSION_KEY, "moved");
        if (peer === "idle") await enter("moved", "other", "idle");
        else {
          // A retired, unrelated generation still occupies the new name in memory.
          const stale = { ...existingConsumer(), sessionKey: "agent:main:gone" };
          stale.queryHandle.interrupt = async () => {};
          dispatcher.streamingSessions.set("moved", stale);
        }
        const other = dispatcher.streamingSessions.get("moved")!;
        dispatcher.recordDaemonRestartSnapshot({ restartEpoch, reason: "test" });
        expect(dbGetDaemonRestartPendingMessages(restartEpoch, SESSION_KEY)).toMatchObject([
          { pendingId: retry.pendingId, providerCapacityRetry: retry.providerCapacityRetry },
        ]);
        expect(other.capacityRetrySnapshotSaved).not.toBeTrue();
        expect(original.capacityRetrySnapshotSaved).toBeTrue();
      } finally {
        await close();
      }
    });
  }

  it("REV-N3 leaves a partially captured retry unacknowledged", async () => {
    const { dispatcher, enter, close } = snapshotHost();
    const restartEpoch = "partial-retry";
    const now = Date.now();
    dbUpsertDaemonRestartEpoch({ restartEpoch, reason: "test", createdAt: now });
    try {
      await enter("main", "bound", "prepared");
      const original = dispatcher.streamingSessions.get("main")!;
      const retry = original.pendingMessages[0]!;
      retry.providerCapacityRetry = { startedAt: now, retries: 1, notBefore: now + 5000 };
      const unbound = createQueuedRuntimeUserMessage({ prompt: "unbound" });
      unbound.providerCapacityRetry = { ...retry.providerCapacityRetry };
      original.pendingMessages.push(unbound);
      original.currentTurnPendingIds = [retry.pendingId!, unbound.pendingId!];
      renameSessionName(SESSION_KEY, "moved");
      dispatcher.recordDaemonRestartSnapshot({ restartEpoch, reason: "test" });
      expect(dbGetDaemonRestartPendingMessages(restartEpoch, SESSION_KEY)).toMatchObject([
        { pendingId: retry.pendingId },
      ]);
      expect(original.capacityRetrySnapshotSaved).not.toBeTrue();
    } finally {
      await close();
    }
  });

  it("REV-N5 restores an ordinary renamed preparation without pause", async () => {
    const { dispatcher, enter, close } = snapshotHost();
    const restartEpoch = "ordinary-rename";
    dbUpsertDaemonRestartEpoch({ restartEpoch, reason: "test", createdAt: Date.now() });
    try {
      await enter("main", "ordinary", "prepared");
      renameSessionName(SESSION_KEY, "moved");
      dispatcher.recordDaemonRestartSnapshot({ restartEpoch, reason: "test" });
    } finally {
      await close();
    }
    const next = dispatcherForRecovery({ getConfigModel: () => "sonnet" });
    try {
      const seen = releasedTexts();
      const snapshot = dbGetDaemonRestartSessionSnapshot(restartEpoch, SESSION_KEY)!;
      const result = await deliverDaemonRestartSessionEvent(
        { restartEpoch, reason: "test", sessionName: "moved", sessionKey: SESSION_KEY, kind: "active", snapshot },
        {
          hasDelivery: dbHasDaemonRestartResumeDelivery,
          markDelivered: dbMarkDaemonRestartResumeDelivered,
          isTerminalTaskSession: () => false,
          resolveSource: () => undefined,
          publish: async (name, wake) => {
            expect(wake._daemonRestartResume?.pendingOnly).toBeTrue();
            await next.handlePromptImmediate(name, wake);
          },
        },
      );
      expect(result.status).toBe("delivered");
      expect(seen).toEqual(["moved/ordinary"]);
    } finally {
      next.shutdownAll();
    }
  });

  for (const change of ["replacement", "recreate", "retired", "late abort", "agent"]) {
    it(`SEC-N25 replacement excludes the old live snapshot — ${change}`, async () => {
      const { dispatcher, enter, close } = snapshotHost();
      const restartEpoch = "deleted-owner";
      dbUpsertDaemonRestartEpoch({ restartEpoch, reason: "test", createdAt: Date.now() });
      try {
        await enter("main", "old", "prepared");
        const key = change === "recreate" || change === "agent" ? SESSION_KEY : "agent:main:replacement";
        if (change === "agent") {
          getOrCreateSession(SESSION_KEY, "other", stateDir!);
        } else {
          const { SessionCommands } = await import("../cli/commands/sessions.js");
          const { runWithContext } = await import("../cli/context.js");
          // The transport can accept an abort without its consumer having run yet.
          let aborts = 0;
          spyOn(nats, "emit").mockImplementation(async (topic: string, data: Record<string, unknown>) => {
            if (topic !== "ravi.session.abort" || data.sessionKey !== SESSION_KEY) return;
            aborts++;
            if (change === "retired") dispatcher.abortSession("main");
          });
          await runWithContext({}, () => new SessionCommands().delete("main", true, true));
          expect(aborts).toBe(1);
          expect(getSession(SESSION_KEY)).toBeNull();
          if (change === "late abort") expect(dispatcher.abortSession("main")).toBeTrue();
          getOrCreateSession(key, "main", stateDir!, { name: "main" });
          if (change === "recreate") {
            getDb().query("UPDATE sessions SET created_at=created_at+1000 WHERE session_key=?").run(SESSION_KEY);
          }
        }
        expect(dispatcher.streamingSessions.has("main")).toBe(change !== "retired" && change !== "late abort");
        dispatcher.recordDaemonRestartSnapshot({ restartEpoch, reason: "test" });
        expect(dbGetDaemonRestartSessionSnapshot(restartEpoch, key)).toBeNull();
        expect(dbGetDaemonRestartSessionSnapshot(restartEpoch, SESSION_KEY)).toBeNull();
      } finally {
        await close();
      }
    });
  }

  for (const second of ["absent", "idle", "prepared", "sent", "reverse", "sent first"]) {
    it(`SEC-N26 live rename retains each prepared input exactly once — ${second}`, async () => {
      const { reconcilePausedSnapshot, drainReleasedWork } = await import("./work-pause.js");
      const { createdAt } = getOrCreateSession(SESSION_KEY, "main", stateDir!, { name: "main" });
      const { dispatcher, enter, close } = snapshotHost();
      const restartEpoch = "paired";
      dbUpsertDaemonRestartEpoch({ restartEpoch, reason: "test", createdAt: Date.now() });
      const name = second === "reverse" ? "main" : "moved";
      try {
        await enter("main", "first", second === "sent first" ? "sent" : "prepared");
        renameSessionName(SESSION_KEY, "moved");
        if (second !== "absent")
          await enter("moved", "second", second === "reverse" ? "sent" : second === "sent first" ? "prepared" : second);
        // Put the canonical handle first in iteration, without seeding or sorting the map.
        if (second === "reverse") renameSessionName(SESSION_KEY, "main");
        expect([...dispatcher.streamingSessions.keys()]).toEqual(second === "absent" ? ["main"] : ["main", "moved"]);
        dispatcher.recordDaemonRestartSnapshot({ restartEpoch, reason: "test" });
      } finally {
        await close();
      }
      const saved = dbGetDaemonRestartSessionSnapshot(restartEpoch, SESSION_KEY)!;
      expect(saved.sessionName).toBe(name);
      const read = () => dbGetDaemonRestartPendingMessages(restartEpoch, SESSION_KEY) as RuntimeUserMessage[];
      const canonical = name === "main" ? read()[0] : read()[1];
      expect(saved.metadata?.currentTurnPendingIds ?? []).toEqual(canonical ? [canonical.pendingId!] : []);
      expect(read().map((m) => m.restartTarget)).toEqual(
        Array(second === "absent" || second === "idle" ? 1 : 2).fill({ sessionKey: SESSION_KEY, createdAt }),
      );
      const pause = applyWorkControl(SESSION_KEY, "owner", "pause-pair", "!pause");
      for (let i = 0; i < 2; i++) {
        expect(
          reconcilePausedSnapshot(
            restartEpoch,
            SESSION_KEY,
            read,
            saved.metadata?.currentTurnPendingIds,
            saved.metadata?.currentTurnHandedOff,
          ),
        ).toBeTrue();
      }
      expect(applyWorkControl(SESSION_KEY, "owner", "release-pair", "!resume " + pause.id).resumed).toBeTrue();
      const seen: (string | undefined)[] = [];
      const drain = () =>
        drainReleasedWork(async (destination, prompt, admitted, key, generation) => {
          expect([destination, key, generation, admitted]).toEqual([name, SESSION_KEY, createdAt, true]);
          seen.push(
            restoredInputText(
              await deliveredText({ sessionName: destination, prompt, stashedMessages: new Map() }, key),
            ),
          );
        });
      await drain();
      await drain();
      expect(seen).toEqual(
        second === "prepared" ? ["first", "second"] : second === "sent first" ? ["second"] : ["first"],
      );
    });
  }

  function existingConsumer(messages: RuntimeUserMessage[] = []) {
    return {
      sessionCreatedAt: getSession(SESSION_KEY)!.createdAt,
      sessionAgentId: getSession(SESSION_KEY)!.agentId,
      sessionKey: SESSION_KEY,
      agentId: "main",
      queryHandle: { provider: "claude" },
      abortController: new AbortController(),
      pendingMessages: messages,
      starting: false,
      done: false,
      turnActive: false,
      lastActivity: Date.now(),
    } as unknown as RuntimeHostStreamingSession;
  }

  for (const path of ["pause", "successor", "rollback"]) {
    it(`SEC-N9 divergent restart copies through final ACK — ${path}`, async () => {
      const { scheduleWorkSuccessors } = await import("./work-pause.js");
      const { wake, epoch, id } = await publishedHold();
      const dispatcher = dispatcherForRecovery({ getConfigModel: () => "sonnet" });
      const { send, msg, sub } = liveIntake(dispatcher);
      const live = existingConsumer();
      dispatcher.streamingSessions.set("moved", live);
      const seen = releasedTexts();
      spyOn(modelBrokerPlanning, "planRuntimeModelBrokerRoute").mockResolvedValue(undefined);
      try {
        await send(wake);
        expect(msg.ack).toHaveBeenCalledTimes(1);
        expect(live.pendingMessages.map((m) => m.pendingId)).toEqual([id]);
        const copy = live.pendingMessages[0]!;
        expect(copy.restartReceipt).toMatchObject({ epoch, key: SESSION_KEY, id });
        // Refresh both the persisted text and the prepared provider text, keeping host headers.
        const launch = copy.launchPrompt!;
        const refreshed = (launch._runtimePrompt ?? launch.prompt).replace("held-original", "held-original refreshed");
        copy.launchPrompt = { ...launch, prompt: "held-original refreshed", _runtimePrompt: refreshed };
        copy.message = { ...copy.message, content: refreshed };
        let pauseId: string | undefined;
        if (path === "pause") {
          pauseId = applyWorkControl(SESSION_KEY, "owner", "hold", "!pause").id;
          dispatcher.stopPausedWork([SESSION_KEY]);
          expect(live.pendingMessages).toHaveLength(0);
        } else {
          live.pendingMessages = [];
          if (path === "rollback") {
            refuseClaim();
            expect(() => scheduleWorkSuccessors(SESSION_KEY, [copy])).toThrow();
            expect(getDb().query("SELECT 1 FROM work_pause_inputs").all()).toEqual([]);
            const createdAt = copy.restartTarget!.createdAt;
            dispatcher["failedSuccessorTransfers"].add({ key: SESSION_KEY, createdAt, messages: [copy] });
            await send(wake);
            expect(live.pendingMessages).toHaveLength(0);
            getDb().exec("DROP TRIGGER refuse_claim");
            dispatcher.reclaimNonServingRuntimeSessions();
            expect(dispatcher["failedSuccessorTransfers"].size).toBe(0);
          } else scheduleWorkSuccessors(SESSION_KEY, [copy]);
        }
        dispatcher.streamingSessions.clear();
        expect(claimed(epoch)).toEqual([id]);
        msg.info.streamSequence++;
        await send(wake);
        expect(seen).toEqual([]);
        if (pauseId) expect(applyWorkControl(SESSION_KEY, "owner", "release", "!resume " + pauseId).resumed).toBeTrue();
        await sub["drainReleased"]();
        await sub["drainReleased"]();
        msg.info.streamSequence++;
        await send(wake);
        expect(msg.ack).toHaveBeenCalledTimes(path === "rollback" ? 4 : 3);
        expect(msg.nak).not.toHaveBeenCalled();
        expect(seen).toEqual(["moved/held-original refreshed"]);
        expect(getDb().query("SELECT state FROM work_pause_inputs WHERE state!='recorded'").all()).toEqual([
          { state: "accepted" },
        ]);
      } finally {
        getDb().exec("DROP TRIGGER IF EXISTS refuse_claim");
        dispatcher.streamingSessions.clear();
        dispatcher.shutdownAll();
      }
    });
  }

  it("SEC-N9 replays the same wake after a second rename during real launch preparation", async () => {
    const types = await import("./message-types.js");
    const { RecoveryTargetChanged } = await import("./start-admission.js");
    const { wake, epoch, id } = await publishedHold();
    const [saved] = dbGetDaemonRestartPendingMessages(epoch, SESSION_KEY) as RuntimeUserMessage[];
    const target = saved!.restartTarget!;
    const dispatcher = dispatcherForRecovery({ getConfigModel: () => "sonnet" });
    const { send, msg, sub } = liveIntake(dispatcher);
    const started = mock((): never => {
      throw new Error("unexpected provider start");
    });
    const drain = mock(() => {});
    const rows = () =>
      getDb().query("SELECT session_key,session_created_at,state FROM work_pause_inputs WHERE admitted=1").all();
    spyOn(modelBrokerPlanning, "planRuntimeModelBrokerRoute").mockResolvedValue(undefined);
    const build = spyOn(runtimeRequestBuilder, "buildRuntimeStartRequest").mockImplementation(async (options) => {
      spyOn(options.runtimeProvider, "startSession").mockImplementation(started);
      // Deliver the wake addressed to the saved name while the original generation is starting under its new name.
      await send(wake);
      expect(msg.ack).toHaveBeenCalledTimes(1);
      const pending = options.streamingSession.pendingMessages;
      expect(pending).toHaveLength(2);
      const copy = pending[1]!;
      expect(copy.restartReceipt).toMatchObject({ epoch, key: SESSION_KEY, id });
      expect((copy.launchPrompt as RuntimeLaunchPrompt)[types.recoveryTarget]).toEqual(target);
      expect(claimed(epoch)).toEqual([]);
      copy.launchPrompt = {
        ...copy.launchPrompt!,
        prompt: "refreshed successor",
        _runtimePrompt: "refreshed successor",
      };
      copy.message = { ...copy.message, content: "refreshed successor" };
      renameSessionName(SESSION_KEY, "moved-again");
      getOrCreateSession("agent:main:third", "main", stateDir!, { name: "moved" });
      return { runtimeRequest: {} } as never;
    });
    try {
      await expect(
        startRuntimeSession({
          sessionName: "moved",
          prompt: { prompt: "launch receipt", [types.recoveryTarget]: target },
          configModel: "sonnet",
          instanceId: "test",
          streamingSessions: dispatcher.streamingSessions,
          stashedMessages: dispatcher.stashedMessages,
          safeEmit: async () => {},
          drainPendingStarts: drain,
          crashRecovery: crashRecoveryStub,
        }),
      ).rejects.toBeInstanceOf(RecoveryTargetChanged);
      expect(build).toHaveBeenCalledTimes(1);
      expect(started).not.toHaveBeenCalled();
      expect(dispatcher.streamingSessions.size).toBe(0);
      expect(drain).toHaveBeenCalledTimes(1);
      const owner = { session_key: SESSION_KEY, session_created_at: target.createdAt };
      expect(rows()).toEqual([{ ...owner, state: "waiting" }]);
      expect(claimed(epoch)).toEqual([id]);
      const seen = releasedTexts();
      msg.info.streamSequence++;
      await send(wake);
      expect(seen).toEqual([]);
      await sub["drainReleased"]();
      await sub["drainReleased"]();
      msg.info.streamSequence++;
      await send(wake);
      expect(msg.ack).toHaveBeenCalledTimes(3);
      expect(msg.nak).not.toHaveBeenCalled();
      expect(claimed(epoch)).toEqual([id]);
      expect(rows()).toEqual([{ ...owner, state: "accepted" }]);
      expect(seen).toEqual(["moved-again/refreshed successor"]);
    } finally {
      dispatcher.shutdownAll();
    }
  });

  it("COR-N4 isolates a persistently failing expiry after batch rollback", async () => {
    const { wake, epoch, id, deadline } = await publishedHold();
    const [saved] = dbGetDaemonRestartPendingMessages(epoch, SESSION_KEY) as RuntimeUserMessage[];
    const badId = "persistently-failing";
    const second = {
      ...saved!,
      pendingId: badId,
      launchPrompt: { ...saved!.launchPrompt!, source: { ...SOURCE, chatId: "another-chat" } },
    };
    getDb()
      .query(`UPDATE daemon_restart_session_snapshots SET pending_messages_json=?, pending_message_count=2
      WHERE restart_epoch=? AND session_key=?`)
      .run(JSON.stringify([saved, second]), epoch, SESSION_KEY);
    let now = deadline - 1;
    const dispatcher = dispatcherForRecovery({ now: () => now });
    try {
      // Mirror the subscription's pending-only redirect. A continuation
      // would be a third, unrelated input with no credential deadline.
      const redirected: RuntimeLaunchPrompt = {
        ...wake,
        _daemonRestartResume: { ...wake._daemonRestartResume!, pendingOnly: true },
      };
      const expired = dispatcher["prepareDaemonRestartResumePrompt"]("moved", redirected, null)!.messages;
      expect(expired.map((m) => m.pendingId)).toEqual([id, badId]);
      const valid = createQueuedRuntimeUserMessage({ prompt: "valid sibling" });
      now = deadline;
      responses.length = 0;
      getDb().exec(`CREATE TEMP TRIGGER refuse_second_claim BEFORE UPDATE OF metadata_json ON daemon_restart_session_snapshots
        WHEN json_extract(NEW.metadata_json,'$.claimedHeldInputs[#-1]')='persistently-failing'
        BEGIN SELECT RAISE(ABORT,'isolated claim failure'); END`);
      const ready = dispatcher["readyForTransfer"]("moved", [...expired, valid]);
      expect(ready).toEqual([valid]);
      expect(claimed(epoch)).toEqual([]);
      expect(responses).toHaveLength(0);
      const session = existingConsumer(ready);
      const generator = createRuntimeMessageGenerator({
        sessionName: "moved",
        session,
        stashedMessages: dispatcher.stashedMessages,
      });
      expect((await generator.next()).value?.message.content).toBe("valid sibling");
      session.onTurnComplete?.();
      await generator.return(undefined);
      for (let i = 0; i < 3; i++) dispatcher.reclaimNonServingRuntimeSessions();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(claimed(epoch)).toEqual([id]);
      expect(responses.map((m) => m._emitId)).toEqual(["credential-expired:" + id]);
      expect([...dispatcher["unsettledExpiries"]].map((b) => b.expired.map((m) => m.pendingId))).toEqual([[badId]]);
      getDb().exec("DROP TRIGGER refuse_second_claim");
      dispatcher.reclaimNonServingRuntimeSessions();
      dispatcher.reclaimNonServingRuntimeSessions();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(claimed(epoch)).toEqual([id, badId]);
      expect(responses.map((m) => m._emitId)).toEqual(["credential-expired:" + id, "credential-expired:" + badId]);
      expect(dispatcher["unsettledExpiries"].size).toBe(0);
    } finally {
      getDb().exec("DROP TRIGGER IF EXISTS refuse_second_claim");
      dispatcher.shutdownAll();
    }
  });

  it("COR-N2 refuses a mismatched restart receipt or missing snapshot", async () => {
    const { scheduleWorkSuccessors } = await import("./work-pause.js");
    const { RecoveryTargetChanged } = await import("./start-admission.js");
    const { wake, epoch } = await publishedHold();
    const dispatcher = dispatcherForRecovery();
    try {
      const atom = dispatcher["prepareDaemonRestartResumePrompt"]("moved", wake, null)!.messages[0]!;
      const transfer = (changes: Partial<NonNullable<RuntimeUserMessage["restartReceipt"]>>) =>
        scheduleWorkSuccessors(SESSION_KEY, [{ ...atom, restartReceipt: { ...atom.restartReceipt!, ...changes } }]);
      expect(() => transfer({ key: "another-key" })).toThrow(RecoveryTargetChanged);
      expect(() => transfer({ id: "another-id" })).toThrow(RecoveryTargetChanged);
      expect(() => transfer({ epoch: "absent" })).toThrow("Restart input no longer available");
      expect(claimed(epoch)).toEqual([]);
      expect(getDb().query("SELECT state FROM work_pause_inputs").all()).toEqual([]);
    } finally {
      dispatcher.shutdownAll();
    }
  });

  for (const phase of ["duplicate", "inherited", "spent", "handoff"]) {
    it(`COR-N2 checks restart ownership — ${phase}`, async () => {
      const { dbClaimRestartHeldInputs } = await import("../router/router-db.js");
      const { wake, epoch, id } = await publishedHold();
      const dispatcher = dispatcherForRecovery();
      const atom = dispatcher["prepareDaemonRestartResumePrompt"]("moved", wake, null)!.messages[0]!;
      // A provider event can only settle ordinary registrations. A held
      // input must still use its original claim, never the ordinary ledger.
      if (phase === "inherited") {
        settleRestartHandoffs(SESSION_KEY, [id]);
        expect(restartLedgerDelivered({ sessionKey: SESSION_KEY, restartEpoch: epoch, pendingId: id })).toBeFalse();
      }
      const receipt = atom.restartReceipt!;
      const sibling = createQueuedRuntimeUserMessage({ prompt: "unspent sibling" });
      const duplicate = phase === "duplicate" || phase === "inherited";
      const copy = { ...atom, restartReceipt: { ...receipt } };
      // Distinct restore epochs normally keep both copies. A credential receipt
      // inherited across epochs still represents only one pending claim.
      if (phase === "inherited") copy.restartEpoch = "later";
      const session = existingConsumer(duplicate ? [atom, copy] : [atom, sibling]);
      const commit = mock(() => {});
      const release = mock(() => {});
      const prepared: (string | undefined)[][] = [];
      const generator = createRuntimeMessageGenerator({
        sessionName: "moved",
        session,
        stashedMessages: dispatcher.stashedMessages,
        transformTurnPrompt: ({ combinedPrompt }) => {
          prepared.push(session.pendingMessages.map((m) => m.pendingId));
          if (phase === "handoff") dbClaimRestartHeldInputs([receipt]);
          return { prompt: combinedPrompt, commit, release };
        },
      });
      try {
        if (phase === "spent") dbClaimRestartHeldInputs([receipt]);
        const result = await generator.next().catch((error: unknown) => ({ error }));
        const ids = duplicate ? [id] : phase === "spent" ? [sibling.pendingId] : [id, sibling.pendingId];
        expect(prepared).toEqual([ids]);
        expect("error" in result).toEqual(false);
        if ("error" in result) throw result.error;
        expect(restartLedgerDelivered({ sessionKey: SESSION_KEY, restartEpoch: epoch, pendingId: id })).toBeFalse();
        expect(claimed(epoch)).toEqual([id]);
        if (phase === "handoff") {
          expect(result.done).toBeTrue();
          expect(commit).not.toHaveBeenCalled();
          expect(release).toHaveBeenCalledTimes(1);
          expect(session.pendingMessages.map((m) => m.pendingId)).toEqual([sibling.pendingId]);
          const next = existingConsumer(session.pendingMessages);
          const after = createRuntimeMessageGenerator({
            sessionName: "moved",
            session: next,
            stashedMessages: dispatcher.stashedMessages,
          });
          expect((await after.next()).value?.message.content).toBe("unspent sibling");
          next.onTurnComplete?.();
          next.done = true;
          expect((await after.next()).done).toBeTrue();
          expect(next.pendingMessages).toHaveLength(0);
        } else {
          expect(restoredInputText(result.value?.message.content)).toBe(
            duplicate ? "held-original" : "unspent sibling",
          );
          expect(commit).toHaveBeenCalledTimes(1);
          expect(release).not.toHaveBeenCalled();
          session.onTurnComplete?.();
        }
      } finally {
        await generator.return(undefined);
        dispatcher.shutdownAll();
      }
    });
  }

  it("COR-N3 retries a failed expiry claim without losing a valid sibling", async () => {
    const { wake, epoch, id, deadline } = await publishedHold();
    let now = deadline - 1;
    const dispatcher = dispatcherForRecovery({ now: () => now });
    try {
      const expired = dispatcher["prepareDaemonRestartResumePrompt"]("moved", wake, null)!.messages[0]!;
      const sibling = createQueuedRuntimeUserMessage({ prompt: "valid sibling" });
      now = deadline;
      responses.length = 0;
      refuseClaim();
      expect(dispatcher["readyForTransfer"]("moved", [expired, sibling])).toEqual([sibling]);
      expect(claimed(epoch)).toEqual([]);
      expect(responses).toHaveLength(0);
      getDb().exec("DROP TRIGGER refuse_claim");
      dispatcher.reclaimNonServingRuntimeSessions();
      dispatcher.reclaimNonServingRuntimeSessions();
      expect(claimed(epoch)).toEqual([id]);
      expect(dispatcher["readyForTransfer"]("moved", [expired, sibling])).toEqual([sibling]);
      // The runtime event is awaited before the sender's response is emitted.
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(responses.map((m) => m._emitId)).toEqual(["credential-expired:" + id]);
    } finally {
      getDb().exec("DROP TRIGGER IF EXISTS refuse_claim");
      dispatcher.shutdownAll();
    }
  });

  it("COR-N3 retains the cohort on failed generator claim and prunes spent copies", async () => {
    const { stashPendingRuntimeMessages } = await import("./host-session.js");
    const { wake, epoch, id } = await publishedHold();
    const dispatcher = dispatcherForRecovery();
    const atom = dispatcher["prepareDaemonRestartResumePrompt"]("moved", wake, null)!.messages[0]!;
    const stale = { ...atom, restartReceipt: { ...atom.restartReceipt! } };
    const live = existingConsumer([atom]);
    const stashedMessages = dispatcher.stashedMessages;
    const commit = mock(() => {});
    const release = mock(() => {});
    const run = (session: RuntimeHostStreamingSession) =>
      createRuntimeMessageGenerator({
        sessionName: "moved",
        session,
        stashedMessages,
        transformTurnPrompt: ({ combinedPrompt }) => ({ prompt: combinedPrompt, commit, release }),
      });
    try {
      refuseClaim();
      await expect(run(live).next()).rejects.toThrow("database or disk is full");
      expect(live.durableTurnPreparationFailed).toBeTrue();
      expect(release).toHaveBeenCalledTimes(1);
      expect(commit).not.toHaveBeenCalled();
      expect(claimed(epoch)).toEqual([]);
      expect(stashPendingRuntimeMessages("moved", live, stashedMessages)).toBe(1);
      getDb().exec("DROP TRIGGER refuse_claim");
      const next = existingConsumer();
      const retry = run(next);
      expect(restoredInputText((await retry.next()).value?.message.content)).toBe("held-original");
      next.onTurnComplete?.();
      await retry.return(undefined);
      expect(claimed(epoch)).toEqual([id]);
      const last = existingConsumer([stale, createQueuedRuntimeUserMessage({ prompt: "valid sibling" })]);
      const final = run(last);
      expect((await final.next()).value?.message.content).toBe("valid sibling");
      last.onTurnComplete?.();
      await final.return(undefined);
      expect(claimed(epoch)).toEqual([id]);
    } finally {
      getDb().exec("DROP TRIGGER IF EXISTS refuse_claim");
      dispatcher.shutdownAll();
    }
  });

  for (const phase of ["intake", "planning", "recreated"]) {
    for (const offset of [-1, 1]) {
      it(`B11 pause after publication — ${phase} — offset ${offset} ms`, async () => {
        const { wake, epoch, id, deadline } = await publishedHold();
        let now = deadline - 2;
        const dispatcher = dispatcherForRecovery({ now: () => now });
        const { send, msg, sub } = liveIntake(dispatcher);
        const seen: string[] = [];
        let pauseId: string | undefined;
        const pause = () => {
          pauseId = applyWorkControl(SESSION_KEY, "owner", "hold", "!pause").id;
          now = deadline + offset;
        };
        if (phase === "recreated")
          getDb().query("UPDATE sessions SET created_at=created_at+1000 WHERE session_key=?").run(SESSION_KEY);
        if (phase !== "planning") pause();
        spyOn(modelBrokerPlanning, "planRuntimeModelBrokerRoute").mockImplementation(async () => {
          if (!pauseId) pause();
          return undefined;
        });
        spyOn(launcher, "startRuntimeSession").mockImplementation(async (options) => {
          seen.push(options.sessionName + "/" + restoredInputText(await deliveredText(options)));
        });
        try {
          await send(wake);
          await send(wake);
          expect(msg.ack).toHaveBeenCalledTimes(2);
          expect(msg.nak).not.toHaveBeenCalled();
          expect(seen).toEqual([]);
          expect(pauseId).toBeDefined();
          const waiting = getDb().query("SELECT session_key FROM work_pause_inputs WHERE state='waiting'").all();
          expect(waiting).toEqual(phase === "recreated" ? [] : [{ session_key: SESSION_KEY }]);
          if (phase !== "recreated")
            expect(dbGetDaemonRestartSessionSnapshot(epoch, SESSION_KEY)?.metadata?.claimedHeldInputs).toEqual([id]);
          expect(applyWorkControl(SESSION_KEY, "owner", "release", "!resume " + pauseId).resumed).toBeTrue();
          await sub["drainReleased"]();
          await sub["drainReleased"]();
          await send(wake);
          expect(seen).toEqual(phase === "recreated" ? [] : ["moved/held-original"]);
        } finally {
          dispatcher.shutdownAll();
        }
      });
    }
  }

  for (const path of ["planned", "deferred"]) {
    for (const offset of [-1, 0, 1]) {
      it(`live restore at planning deadline — ${path} — offset ${offset} ms`, async () => {
        const { wake, epoch, id, deadline } = await publishedHold();
        let now = deadline - 1;
        const dispatcher = dispatcherForRecovery({ now: () => now, getConfigModel: () => "sonnet" });
        const live = {
          sessionKey: SESSION_KEY,
          agentId: "main",
          queryHandle: { provider: "claude" },
          abortController: new AbortController(),
          pendingMessages: [createQueuedRuntimeUserMessage({ prompt: "already-running" })],
          starting: false,
          done: false,
          turnActive: false,
          lastActivity: Date.now(),
        } as unknown as RuntimeHostStreamingSession;
        const generator = createRuntimeMessageGenerator({
          sessionName: "moved",
          session: live,
          stashedMessages: dispatcher.stashedMessages,
        });
        try {
          expect((await generator.next()).value?.message.content).toBe("already-running");
          live.onTurnComplete?.();
          let waiting = generator.next();
          await new Promise<void>((resolve) => setImmediate(resolve));
          expect(typeof live.pushMessage).toBe("function");
          dispatcher.streamingSessions.set("moved", live);
          const intake = liveIntake(dispatcher);
          const cold = spyOn(launcher, "startRuntimeSession").mockResolvedValue();
          const plan = spyOn(modelBrokerPlanning, "planRuntimeModelBrokerRoute").mockImplementation(async () => {
            now = deadline + offset;
            if (path === "deferred") {
              // A provider change saved during planning defers the switch to the next turn.
              Object.assign(live.queryHandle, { provider: "codex" });
              live.runtimeProviderConfigRevision = 99;
              live.turnActive = true;
            }
            return undefined;
          });
          responses.length = 0;
          await intake.send(wake);
          expect(plan).toHaveBeenCalledTimes(1);
          expect(cold).not.toHaveBeenCalled();
          expect(intake.msg.ack).toHaveBeenCalledTimes(1);
          expect(live.pendingMessages.map((m) => m.pendingId)).toEqual(offset < 0 ? [id] : []);
          live.turnActive = false;
          dispatcher.wakeStreamingSessionIfDeliverable("moved");
          if (offset < 0) {
            expect(restoredInputText((await waiting).value?.message.content)).toBe("held-original");
            live.onTurnComplete?.();
            // The generator only removes the yielded input when the consumer resumes it.
            waiting = generator.next();
          }
          await new Promise<void>((resolve) => setImmediate(resolve));
          expect(live.pendingMessages).toHaveLength(0);
          expect(dbGetDaemonRestartSessionSnapshot(epoch, SESSION_KEY)?.metadata?.claimedHeldInputs).toEqual([id]);
          await intake.send(wake);
          expect(intake.msg.ack).toHaveBeenCalledTimes(2);
          expect(responses.map((m) => m._emitId)).toEqual(offset < 0 ? [] : ["credential-expired:" + id]);
          expect(live.pendingMessages).toHaveLength(0);
          live.done = true;
          live.pushMessage?.(null);
          expect((await waiting).done).toBeTrue();
        } finally {
          live.done = true;
          live.onTurnComplete?.();
          live.pushMessage?.(null);
          await generator.return(undefined);
          dispatcher.streamingSessions.clear();
          dispatcher.shutdownAll();
        }
      });
    }
  }

  for (const phase of ["saved", "published"]) {
    for (const change of ["vacant", "reuse"]) {
      for (const mode of ["continue", "pending_only"]) {
        it(`B11 routes a saved input after rename — ${phase} — ${change} — ${mode}`, async () => {
          const credential = exhaustedClaudeCredential();
          const first = dispatcherForRecovery({ getConfigModel: () => "sonnet" });
          const next = dispatcherForRecovery();
          const epoch = "stale-name";
          try {
            await liveIntake(first).send({ prompt: "held-original", source: SOURCE });
            dbUpsertDaemonRestartEpoch({ restartEpoch: epoch, reason: "test", createdAt: Date.now() });
            first.stopPoolReclaimer();
            first.recordDaemonRestartSnapshot({ restartEpoch: epoch, reason: "test" });
            first.shutdownAll();
            resetRuntimeCredentialHealth(credential);
            closeSessionStore();
            closeRouterDb();
            // SEC-N5: add two older siblings to a real persisted batch.
            // Only the ordinary, bound input can follow a renamed session.
            const mixed = phase === "published" && change === "reuse" && mode === "pending_only";
            if (mixed) {
              const [ordinary] = dbGetDaemonRestartPendingMessages(epoch, SESSION_KEY) as RuntimeUserMessage[];
              const frozen = createQueuedRuntimeUserMessage({
                prompt: "frozen sibling",
                _decisionDeliveryId: "frozen",
              });
              frozen.restartTarget = ordinary!.restartTarget;
              const unknown = createQueuedRuntimeUserMessage({ prompt: "unbound sibling" });
              getDb()
                .query(`UPDATE daemon_restart_session_snapshots SET pending_messages_json=?, pending_message_count=3
                WHERE restart_epoch=? AND session_key=?`)
                .run(JSON.stringify([ordinary, frozen, unknown]), epoch, SESSION_KEY);
            }
            if (phase === "saved") changeOwner(change);
            const snapshot = dbListEligibleDaemonRestartSessionSnapshots({ restartEpoch: epoch })[0]!;
            // A normal held snapshot includes readable authority and emits a
            // continuation. Also exercise a publisher restricted to pending work.
            if (mode === "pending_only")
              snapshot.metadata = { ...snapshot.metadata, crashRecoveryRestartResumeMode: mode };
            const sent: RuntimeLaunchPrompt[] = [];
            const result = await deliverDaemonRestartSessionEvent(
              {
                sessionName: snapshot.sessionName,
                sessionKey: SESSION_KEY,
                kind: "active",
                restartEpoch: epoch,
                reason: "test",
                snapshot,
              },
              {
                hasDelivery: dbHasDaemonRestartResumeDelivery,
                markDelivered: dbMarkDaemonRestartResumeDelivered,
                isTerminalTaskSession: () => false,
                resolveSource: () => undefined,
                publish: async (name, payload) => {
                  expect(name).toBe("main");
                  sent.push(payload);
                },
              },
            );
            expect(result.status).toBe("delivered");
            expect(sent[0]?._daemonRestartResume?.sessionKey).toBe(SESSION_KEY);
            expect(sent[0]?._daemonRestartResume?.pendingOnly === true).toBe(mode === "pending_only");
            expect(dbListEligibleDaemonRestartSessionSnapshots({ restartEpoch: epoch })).toHaveLength(0);
            if (phase === "published") changeOwner(change);
            if (mixed) {
              const prepared = next["prepareDaemonRestartResumePrompt"]("moved", sent[0]!, null);
              expect(prepared?.messages.map((m) => restoredInputText(m.launchPrompt?.prompt))).toEqual([
                "held-original",
              ]);
            }
            const seen: string[] = [];
            spyOn(launcher, "startRuntimeSession").mockImplementation(async (options) => {
              const text = await deliveredText(
                options,
                options.sessionName === "moved" ? SESSION_KEY : "agent:main:other",
              );
              seen.push(options.sessionName + "/" + text);
            });
            const intake = liveIntake(next);
            await intake.send(sent[0]!);
            await intake.send(sent[0]!);
            expect(intake.msg.ack).toHaveBeenCalledTimes(2);
            expect(intake.msg.nak).not.toHaveBeenCalled();
            expect(seen.map((s) => s.split("/")[0])).toEqual(["moved"]);
            expect(seen.join("").match(/held-original/g)).toEqual(["held-original"]);
            expect(seen.join("")).not.toContain("sibling");
            expect(seen.join("")).not.toContain("Daemon reiniciou");
            expect(next.stashedMessages.size).toBe(0);
          } finally {
            first.shutdownAll();
            next.shutdownAll();
          }
        });
      }
    }
  }
  for (const paused of [false, true]) {
    it(`COR-B2 restart beyond deadline with owner pause — ${paused}`, async () => {
      const credential = exhaustedClaudeCredential();
      const first = dispatcherForRecovery({ getConfigModel: () => "sonnet" });
      let now = Date.now();
      const next = dispatcherForRecovery({ now: () => now });
      const epoch = "paused-expiry";
      try {
        await liveIntake(first).send({ prompt: "held-original", source: SOURCE });
        const atom = first.stashedMessages.get("main")![0]!;
        const pause = paused ? applyWorkControl(SESSION_KEY, "owner", "hold", "!pause") : undefined;
        dbUpsertDaemonRestartEpoch({ restartEpoch: epoch, reason: "test", createdAt: now });
        first.stopPoolReclaimer();
        first.recordDaemonRestartSnapshot({ restartEpoch: epoch, reason: "test" });
        first.shutdownAll();
        resetRuntimeCredentialHealth(credential);
        now = atom.queuedAt! + RETAINED_REQUEST_TTL_MS + 1;
        const wake = buildDaemonRestartResumePrompt({
          restartEpoch: epoch,
          sessionKey: SESSION_KEY,
          reason: "test",
          mode: "pending_only",
        });
        // Isolate the restore predicate as well as the normal pause transfer,
        // which happens at publication before any wake reaches this predicate.
        const prepared = next["prepareDaemonRestartResumePrompt"]("main", wake, null);
        expect(prepared?.messages.map((m) => m.pendingId) ?? []).toEqual(paused ? [atom.pendingId] : []);
        const seen: string[] = [];
        spyOn(launcher, "startRuntimeSession").mockImplementation(async (options) => {
          seen.push(...((await deliveredText(options)).match(/held-original/g) ?? []));
        });
        const event = await deliverDaemonRestartSessionEvent(
          {
            sessionName: "main",
            sessionKey: SESSION_KEY,
            kind: "active",
            restartEpoch: epoch,
            reason: "test",
            snapshot: dbGetDaemonRestartSessionSnapshot(epoch, SESSION_KEY)!,
          },
          {
            hasDelivery: dbHasDaemonRestartResumeDelivery,
            markDelivered: dbMarkDaemonRestartResumeDelivered,
            isTerminalTaskSession: () => false,
            resolveSource: () => undefined,
            publish: async (name, payload) => next.handlePrompt(name, payload),
          },
        );
        expect(event.status).toBe(paused ? "paused" : "delivered");
        expect(seen).toEqual([]);
        if (pause) expect(applyWorkControl(SESSION_KEY, "owner", "release", "!resume " + pause.id).resumed).toBeTrue();
        const { drainReleasedWork } = await import("./work-pause.js");
        for (let i = 0; i < 2; i++) await drainReleasedWork((name, prompt) => next.handlePrompt(name, prompt));
        expect(seen).toEqual(paused ? ["held-original"] : []);
      } finally {
        first.shutdownAll();
        next.shutdownAll();
      }
    });
  }

  for (const paused of ["original", "replacement"]) {
    it(`SEC-N6 rechecks the pause at first pull after name reuse — ${paused}`, async () => {
      const credential = exhaustedClaudeCredential();
      let now = Date.now();
      const dispatcher = dispatcherForRecovery({ getConfigModel: () => "sonnet", now: () => now });
      const intake = liveIntake(dispatcher);
      try {
        await intake.send({ prompt: "first-held", source: SOURCE });
        const held = dispatcher.stashedMessages.get("main")![0]!;
        resetRuntimeCredentialHealth(credential);
        responses.length = 0;
        const before: unknown[] = [];
        const after: unknown[] = [];
        spyOn(launcher, "startRuntimeSession").mockImplementation(async (options) => {
          // Arrival and admission have already reconciled the old name.
          before.push(...(options.stashedMessages.get("main") ?? []).map((m) => m.pendingId));
          changeOwner("reuse");
          applyWorkControl(paused === "original" ? SESSION_KEY : "agent:main:other", "owner", "hold", "!pause");
          now = held.queuedAt! + RETAINED_REQUEST_TTL_MS;
          options.beforeStashPull!();
          after.push(...(options.stashedMessages.get("main") ?? []).map((m) => m.pendingId));
        });
        intake.msg.info.streamSequence++;
        await intake.send({ prompt: "second-new", source: SOURCE });
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(before).toEqual([held.pendingId]);
        expect(after).toEqual(paused === "original" ? [held.pendingId] : []);
        expect(responses.map((m) => m._emitId)).toEqual(
          paused === "original" ? [] : ["credential-expired:" + held.pendingId],
        );
      } finally {
        dispatcher.shutdownAll();
      }
    });
  }

  for (const offset of [-1, 0, 1]) {
    it(`arrival beats credential timer — offset ${offset} ms`, async () => {
      const credential = exhaustedClaudeCredential();
      let now = Date.now();
      const dispatcher = dispatcherForRecovery({ getConfigModel: () => "sonnet", now: () => now });
      const intake = liveIntake(dispatcher);
      try {
        await intake.send({ prompt: "first-held", source: SOURCE });
        const held = dispatcher.stashedMessages.get("main")![0]!;
        changeOwner("vacant");
        resetRuntimeCredentialHealth(credential);
        const seen: string[] = [];
        spyOn(launcher, "startRuntimeSession").mockImplementation(async (options) => {
          seen.push(...((await deliveredText(options)).match(/first-held|second-new/g) ?? []));
        });
        now = held.queuedAt! + RETAINED_REQUEST_TTL_MS + offset;
        responses.length = 0;
        intake.msg.info.streamSequence++;
        await intake.send({ prompt: "second-new", source: SOURCE }, "moved");
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(seen).toEqual(offset < 0 ? ["first-held", "second-new"] : ["second-new"]);
        expect(responses).toHaveLength(offset < 0 ? 0 : 1);
        if (offset >= 0) expect(responses[0]?._emitId).toBe("credential-expired:" + held.pendingId);
        expect(dispatcher.stashedMessages.size).toBe(0);
      } finally {
        dispatcher.shutdownAll();
      }
    });
  }

  it("expires before the busy transfer if the first prune crosses the deadline", async () => {
    exhaustedClaudeCredential();
    let now = Date.now();
    const dispatcher = dispatcherForRecovery({ getConfigModel: () => "sonnet", now: () => now });
    try {
      await liveIntake(dispatcher).send({ prompt: "first-held", source: SOURCE });
      const held = dispatcher.stashedMessages.get("main")![0]!;
      const deadline = held.queuedAt! + RETAINED_REQUEST_TTL_MS;
      const earlier = { ...held, queuedAt: held.queuedAt! - 1, credentialDeadline: deadline - 1, pendingId: "earlier" };
      dispatcher.stashedMessages.get("main")!.unshift(earlier);
      now = deadline - 1;
      const expired: unknown[] = [];
      responses.length = 0;
      (nats.emit as unknown as { mockImplementation(fn: unknown): void }).mockImplementation(
        async (topic: string, data: Record<string, unknown>) => {
          if (data.type === "dispatch.resume_expired") expired.push(data.receipt);
          if (topic.endsWith(".response")) {
            responses.push(data);
            await Promise.resolve();
            now = deadline;
          }
        },
      );
      const live = {
        sessionKey: SESSION_KEY,
        pendingMessages: [],
        done: false,
        starting: false,
      } as unknown as RuntimeHostStreamingSession;
      dispatcher.streamingSessions.set("main", live);
      await dispatcher.credentialWaiter.check("main");
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(live.pendingMessages).toHaveLength(0);
      expect(expired).toEqual([earlier.pendingId, held.pendingId]);
      expect(responses).toHaveLength(1);
      expect(dispatcher.stashedMessages.size).toBe(0);
    } finally {
      dispatcher.streamingSessions.clear();
      dispatcher.shutdownAll();
    }
  });

  it("counts retained target lookups for an arrival without a wait", async () => {
    const sessions = await import("../router/sessions.js");
    const { recoveryTarget } = await import("./message-types.js");
    const dispatcher = dispatcherForRecovery();
    try {
      for (let i = 0; i < 8; i++) {
        const name = "held-" + i;
        const sessionKey = "agent:main:" + name;
        const { createdAt } = getOrCreateSession(sessionKey, "main", stateDir!, { name });
        dispatcher.stashedMessages.set(
          name,
          [0, 1].map((index) =>
            createQueuedRuntimeUserMessage({ prompt: String(index), [recoveryTarget]: { sessionKey, createdAt } }),
          ),
        );
        dispatcher.credentialWaiter.arm(name, { runtimeProvider: "codex" });
      }
      const lookup = spyOn(sessions, "getSession");
      spyOn(launcher, "startRuntimeSession").mockResolvedValue();
      await dispatcher.handlePrompt("main", { prompt: "fresh" });
      const held = lookup.mock.calls.filter(([key]) => key.startsWith("agent:main:held-"));
      if (process.env.CI === "true") console.log("Held generation lookups for 8 waits and 16 inputs", held.length);
      expect(held.length).toBeGreaterThan(0);
      expect(held.length).toBeLessThanOrEqual(32);
    } finally {
      dispatcher.shutdownAll();
    }
  });

  for (const change of ["stable", "reuse", "cold replacement"]) {
    it(`SEC-N3 transport backoff keeps each accepted input with its generation — ${change}`, async () => {
      const types = await import("./message-types.js");
      const dispatcher = dispatcherForRecovery();
      const { send, msg } = liveIntake(dispatcher);
      const original = getOrCreateSession(SESSION_KEY, "main", stateDir!, { name: "main" });
      const owner = { sessionKey: SESSION_KEY, createdAt: original.createdAt };
      const liveKey = change === "stable" ? SESSION_KEY : "agent:main:other";
      const live = {
        sessionKey: liveKey,
        agentId: "main",
        queryHandle: { provider: "codex" },
        abortController: new AbortController(),
        pendingMessages: [],
        starting: false,
        done: false,
        turnActive: false,
      } as unknown as RuntimeHostStreamingSession;
      const recovery = dispatcher as unknown as {
        waitForTransportRestartBackoff(ms: number): Promise<void>;
        restartStashedSession(name: string, reason: string): Promise<void>;
      };
      spyOn(modelBrokerPlanning, "planRuntimeModelBrokerRoute").mockResolvedValue(undefined);
      const start = spyOn(launcher, "startRuntimeSession").mockResolvedValue();
      const backoff = spyOn(recovery, "waitForTransportRestartBackoff").mockImplementation(async (ms) => {
        expect(ms).toBe(1000);
        expect(dispatcher.pendingStartSessions.has("main")).toBeTrue();
        changeOwner(change);
        msg.info.streamSequence++;
        await send({ prompt: "later-input" });
        expect(msg.ack).toHaveBeenCalledTimes(2);
        expect(
          dispatcher.stashedMessages.get("main")?.map((m) => m.launchPrompt?.[types.recoveryTarget]?.sessionKey),
        ).toEqual([SESSION_KEY, liveKey]);
        // Ordinary traffic only queues during backoff. Independently exercise the
        // defensive branch where a competing recovery has already registered.
        if (change !== "cold replacement") dispatcher.streamingSessions.set("main", live);
      });
      try {
        dispatcher.pendingStartSessions.add("main");
        await send({ prompt: "original-input" });
        dispatcher.pendingStartSessions.delete("main");
        expect(msg.ack).toHaveBeenCalledTimes(1);
        expect(dispatcher.stashedMessages.get("main")?.[0]?.launchPrompt?.[types.recoveryTarget]).toEqual(owner);
        expect(dispatcher.credentialWaiter.has("main")).toBeFalse();
        const observed: string[] = [];
        if (change === "cold replacement")
          start.mockImplementation(async (options) => {
            const key = options.sessionName === "main" ? liveKey : SESSION_KEY;
            const text = await deliveredText(options, key);
            for (const word of text.match(/original-input|later-input/g) ?? [])
              observed.push(options.sessionName + "/" + word);
          });
        await recovery.restartStashedSession("main", "provider_transport_failure");
        expect(backoff).toHaveBeenCalledTimes(1);
        if (change === "cold replacement") {
          for (let sweep = 0; sweep < 2; sweep++) {
            dispatcher.drainPendingStarts();
            await new Promise((resolve) => setTimeout(resolve, 0));
          }
          expect(observed.sort()).toEqual(["main/later-input", "moved/original-input"]);
          expect(dispatcher.stashedMessages.size).toBe(0);
          return;
        }
        expect(start).not.toHaveBeenCalled();
        expect(msg.nak).not.toHaveBeenCalled();
        expect(dispatcher.pendingStartSessions.has("main")).toBeFalse();

        const generator = createRuntimeMessageGenerator({
          sessionName: "main",
          session: live,
          stashedMessages: dispatcher.stashedMessages,
        });
        const delivered: string[] = [];
        try {
          const remaining = new Set(live.pendingMessages.map((m) => m.pendingId));
          while (remaining.size) {
            const turn = await generator.next();
            if (turn.done) throw new Error("missing transport delivery");
            delivered.push(...(turn.value.message.content.match(/original-input|later-input/g) ?? []));
            const before = remaining.size;
            for (const id of live.currentTurnPendingIds ?? []) remaining.delete(id);
            expect(remaining.size).toBeLessThan(before);
            live.onTurnComplete?.();
          }
        } finally {
          live.done = true;
          await generator.return(undefined);
        }
        expect([...dispatcher.stashedMessages.keys()]).toEqual(change === "stable" ? [] : ["moved"]);
        const held = [...dispatcher.stashedMessages.values()].flat().map((m) => ({
          text: m.message.content.match(/original-input|later-input/g),
          target: m.launchPrompt?.[types.recoveryTarget],
        }));
        expect({ delivered, held }).toEqual(
          change === "stable"
            ? { delivered: ["original-input", "later-input"], held: [] }
            : { delivered: ["later-input"], held: [{ text: ["original-input"], target: owner }] },
        );
      } finally {
        dispatcher.streamingSessions.clear();
        dispatcher.shutdownAll();
      }
    });
  }

  async function failReservedAbandonment() {
    const { reserveRuntimeCredentialAttempt } = await import("./credential-store.js");
    const credentialId = exhaustedClaudeCredential();
    resetRuntimeCredentialHealth(credentialId);
    const attemptId = reserveRuntimeCredentialAttempt({
      credentialId,
      sessionKey: SESSION_KEY,
      runtimeProvider: "claude",
    });
    getDb().exec(`CREATE TEMP TRIGGER refuse_abandon BEFORE UPDATE OF status ON runtime_credential_attempts
      WHEN NEW.status='abandoned' AND OLD.status='reserved'
      BEGIN SELECT RAISE(ABORT,'isolated abandonment failure'); END`);
    return attemptId;
  }

  for (const timing of ["persistent", "transient"]) {
    it(
      timing === "persistent"
        ? "COR-N5 reconciles abandonment after a pause without a false failure"
        : "COR-N5 recovers a single failed abandonment at the first maintenance",
      async () => {
        const dispatcher = dispatcherForRecovery({
          getConfigModel: () => "sonnet",
          safeEmit: async (_topic, data) => {
            runtimeEvents.push(data);
          },
        });
        const { send, msg, sub } = liveIntake(dispatcher);
        const { createdAt } = getOrCreateSession(SESSION_KEY, "main", stateDir!, { name: "main" });
        const started = mock((): never => {
          throw new Error("unexpected provider start");
        });
        let attemptId: string | undefined;
        let pauseId: string | undefined;
        const attempt = () =>
          getDb()
            .query(
              "SELECT status, json_extract(metadata_json, '$.error') AS reason FROM runtime_credential_attempts WHERE id=?",
            )
            .get(attemptId!);
        const rows = () => {
          const inputs = getDb()
            .query("SELECT state,session_created_at,payload FROM work_pause_inputs WHERE admitted=1")
            .all() as { state: string; session_created_at: number; payload: string }[];
          return inputs.map(({ payload, ...row }) => ({ ...row, text: restoredInputText(JSON.parse(payload).prompt) }));
        };
        spyOn(modelBrokerPlanning, "planRuntimeModelBrokerRoute").mockResolvedValue(undefined);
        spyOn(runtimeRequestBuilder, "buildRuntimeStartRequest").mockImplementation(async (options) => {
          spyOn(options.runtimeProvider, "startSession").mockImplementation(started);
          attemptId = await failReservedAbandonment();
          pauseId = applyWorkControl(SESSION_KEY, "owner", "hold", "!pause").id;
          return {
            runtimeRequest: {},
            runtimeCredentialAttempt: { attemptId, credentialId: "rcred_wait_claude", authMethod: "oauth" },
          } as never;
        });
        try {
          await send({ prompt: "paused original", source: SOURCE });
          expect(runtimeEvents.filter((e) => e.type === "turn.failed")).toEqual([]);
          expect(started).not.toHaveBeenCalled();
          expect(msg.ack).toHaveBeenCalledTimes(1);
          expect(msg.nak).not.toHaveBeenCalled();
          expect(dispatcher.streamingSessions.size).toBe(0);
          expect(dispatcher.startReservations.size).toBe(0);
          expect(dispatcher.stashedMessages.size).toBe(0);
          expect(rows()).toEqual([{ state: "waiting", session_created_at: createdAt, text: "paused original" }]);
          if (timing === "persistent") dispatcher.reclaimNonServingRuntimeSessions();
          expect(attempt()).toMatchObject({ status: "reserved" });
          getDb().exec("DROP TRIGGER refuse_abandon");
          dispatcher.reclaimNonServingRuntimeSessions();
          dispatcher.reclaimNonServingRuntimeSessions();
          expect(attempt()).toEqual({ status: "abandoned", reason: "work paused before start" });
          const seen = releasedTexts();
          expect(applyWorkControl(SESSION_KEY, "owner", "release", "!resume " + pauseId).resumed).toBeTrue();
          await sub["drainReleased"]();
          await sub["drainReleased"]();
          expect(seen).toEqual(["main/paused original"]);
          expect(rows()).toEqual([{ state: "accepted", session_created_at: createdAt, text: "paused original" }]);
          expect(runtimeEvents.filter((e) => e.type === "turn.failed")).toEqual([]);
        } finally {
          getDb().exec("DROP TRIGGER IF EXISTS refuse_abandon");
          dispatcher.shutdownAll();
        }
      },
    );
  }
  for (const recovery of ["maintenance", "shutdown", "recreated", "abandon", "both", "immediate"]) {
    const immediate = recovery === "immediate";
    const title = immediate
      ? "COR-N1 keeps the original generation on immediate successor transfer"
      : `COR-N10 rolls back a failed successor transfer — ${recovery}`;
    it(title, async () => {
      const { recoveryTarget } = await import("./message-types.js");
      const { RecoveryTargetChanged } = await import("./start-admission.js");
      const { drainReleasedWork } = await import("./work-pause.js");
      const dispatcher = dispatcherForRecovery({ getConfigModel: () => "sonnet" });
      const { send, msg, sub } = liveIntake(dispatcher);
      const { createdAt } = getOrCreateSession(SESSION_KEY, "main", stateDir!, { name: "main" });
      const target = { sessionKey: SESSION_KEY, createdAt };
      const rows = () =>
        getDb()
          .query(`SELECT session_key, session_created_at, state,
        json_extract(payload, '$.prompt') AS text FROM work_pause_inputs ORDER BY rowid`)
          .all();
      const started = mock((): never => {
        throw new Error("unexpected provider start");
      });
      const handle = dispatcher.handlePrompt.bind(dispatcher);
      const badAttempt = recovery === "abandon" || recovery === "both";
      const badInsert = !immediate && recovery !== "abandon";
      let attemptId: string | undefined;
      const attemptStatus = () =>
        getDb().query("SELECT status FROM runtime_credential_attempts WHERE id=?").get(attemptId!);
      let refusal: unknown;
      spyOn(dispatcher, "handlePrompt").mockImplementation(async (...args) => {
        try {
          await handle(...args);
        } catch (error) {
          refusal = error;
          throw error;
        }
      });
      const drain = spyOn(dispatcher, "drainPendingStarts");
      spyOn(modelBrokerPlanning, "planRuntimeModelBrokerRoute").mockResolvedValue(undefined);
      spyOn(runtimeRequestBuilder, "buildRuntimeStartRequest").mockImplementation(async (options) => {
        spyOn(options.runtimeProvider, "startSession").mockImplementation(started);
        options.streamingSession.pendingMessages.push(
          createQueuedRuntimeUserMessage({ prompt: "first successor", [recoveryTarget]: target }),
          createQueuedRuntimeUserMessage({ prompt: "second successor" }),
        );
        changeOwner("reuse");
        if (immediate) {
          getDb().query("UPDATE sessions SET created_at=created_at+1000 WHERE session_key=?").run(SESSION_KEY);
        }
        if (badAttempt) attemptId = await failReservedAbandonment();
        if (badInsert)
          getDb().exec(`CREATE TEMP TRIGGER refuse_second BEFORE INSERT ON work_pause_inputs
          WHEN json_extract(NEW.payload, '$.prompt')='second successor'
          BEGIN SELECT RAISE(ABORT, 'isolated successor write failure'); END`);
        return {
          runtimeRequest: {},
          runtimeCredentialAttempt: attemptId
            ? { attemptId, credentialId: "rcred_wait_claude", authMethod: "oauth" }
            : undefined,
        } as never;
      });
      const input = { prompt: "original receipt" };
      try {
        await send(input);
        expect(refusal).toBeInstanceOf(RecoveryTargetChanged);
        expect(started).not.toHaveBeenCalled();
        expect(drain).toHaveBeenCalledTimes(2); // provisional handle, then reservation
        expect(dispatcher.streamingSessions.size).toBe(0);
        expect(dispatcher.startReservations.size).toBe(0);
        expect(dispatcher.startingSessions.size).toBe(0);
        expect(dispatcher.pendingStartSessions.size).toBe(0);
        expect(dispatcher.inFlightStartPrompts.size).toBe(0);
        expect(rows()).toHaveLength(badInsert ? 0 : 2);
        if (badAttempt) expect(attemptStatus()).toEqual({ status: "reserved" });
        const receipts = () => listLocalInboxItems().filter((item) => item.sourceType === "runtime_start_rejected");
        expect(receipts()).toHaveLength(1);
        expect(receipts()[0]?.metadata.sessionKey).toBe(SESSION_KEY);
        expect(msg.ack).toHaveBeenCalledTimes(1);
        expect(msg.nak).not.toHaveBeenCalled();
        dispatcher.reclaimNonServingRuntimeSessions();
        expect(rows()).toHaveLength(badInsert ? 0 : 2);
        expect(dispatcher["failedSuccessorTransfers"].size).toBe(badInsert ? 1 : 0);
        if (recovery === "recreated") {
          getDb().query("UPDATE sessions SET created_at=created_at+1000 WHERE session_key=?").run(SESSION_KEY);
        }
        getDb().exec("DROP TRIGGER IF EXISTS refuse_second; DROP TRIGGER IF EXISTS refuse_abandon");
        if (recovery === "shutdown") dispatcher.stopPoolReclaimer();
        else dispatcher.reclaimNonServingRuntimeSessions();
        expect(dispatcher["failedSuccessorTransfers"].size).toBe(0);
        if (badAttempt) expect(attemptStatus()).toEqual({ status: "abandoned" });
        dispatcher.reclaimNonServingRuntimeSessions();
        closeSessionStore();
        closeRouterDb();
        const successors = ["first successor", "second successor"];
        expect(rows()).toEqual(
          successors.map((text) => ({
            session_key: SESSION_KEY,
            session_created_at: createdAt,
            text,
            state: "waiting",
          })),
        );
        const delivered: string[] = [];
        spyOn(launcher, "startRuntimeSession").mockImplementation(async (options) => {
          delivered.push(options.sessionName + "/" + options.prompt.prompt);
        });
        await sub.resumeRetainedStarts();
        await sub.resumeRetainedStarts();
        await send(input);
        expect(msg.ack).toHaveBeenCalledTimes(2);
        expect(msg.nak).not.toHaveBeenCalled();
        const release = async (name: string, prompt: RuntimeLaunchPrompt) => {
          delivered.push(name + "/" + prompt.prompt);
        };
        await drainReleasedWork(release);
        await drainReleasedWork(release);
        expect(delivered).toEqual(
          immediate || recovery === "recreated"
            ? []
            : ["moved/original receipt", "moved/first successor", "moved/second successor"],
        );
      } finally {
        getDb().exec("DROP TRIGGER IF EXISTS refuse_second; DROP TRIGGER IF EXISTS refuse_abandon");
        dispatcher.shutdownAll();
      }
    });
  }

  it("SEC-N2 returns a prepared launch refusal to the task claim owner", async () => {
    const { prepareTaskDispatch } = await import("../tasks/dispatch-admission.js");
    const dispatcher = dispatcherForRecovery({ getConfigModel: () => "sonnet" });
    const { send, msg } = liveIntake(dispatcher);
    const { task } = dbCreateTask({ title: "Owner", instructions: "Compute a result" });
    const key = "agent:main:thread:" + task.threadId;
    getOrCreateSession(key, "main", stateDir!, { name: "offline-work" });
    const dispatched = dbDispatchTask(task.id, { agentId: "main", sessionName: "offline-work" });
    const prompt = prepareTaskDispatch(dispatched.task, dispatched.assignment, "Compute a result");
    const status = () =>
      getDb().query("SELECT execution_status FROM task_assignments WHERE id=?").get(dispatched.assignment.id);
    const started = mock((): never => {
      throw new Error("unexpected provider start");
    });
    const seen: unknown[] = [];
    spyOn(modelBrokerPlanning, "planRuntimeModelBrokerRoute").mockResolvedValue(undefined);
    spyOn(runtimeRequestBuilder, "buildRuntimeStartRequest").mockImplementation(async (options) => {
      spyOn(options.runtimeProvider, "startSession").mockImplementation(started);
      dispatcher.drainPendingStarts();
      seen.push(status());
      getDb().query("UPDATE sessions SET created_at=created_at+1000 WHERE session_key=?").run(key);
      return { runtimeRequest: {} } as never;
    });
    try {
      await send(prompt, "offline-work");
      expect(seen).toEqual([{ execution_status: "accepting" }]);
      expect(status()).toEqual({ execution_status: "refused" });
      expect(dispatcher.streamingSessions.size).toBe(0);
      expect(dispatcher.startReservations.size).toBe(0);
      expect(started).not.toHaveBeenCalled();
      expect(msg.ack).toHaveBeenCalledTimes(1);
      await send(prompt, "offline-work");
      expect(seen).toHaveLength(1);
    } finally {
      dispatcher.shutdownAll();
    }
  });

  for (const change of ["rename", "planning failure", "recreate"]) {
    it(`recovers a released carrier and its notes after ${change}`, async () => {
      const dispatcher = dispatcherForRecovery();
      const launch = spyOn(dispatcher, "startStreamingSession").mockResolvedValue();
      const plan = spyOn(modelBrokerPlanning, "planRuntimeModelBrokerRoute").mockResolvedValue(undefined);
      const sub = new RuntimePromptSubscription({
        isRunning: () => true,
        canAcceptPrompt: () => true,
        getStreamingSessionCount: () => 0,
        markConsumerReady: () => {},
        handlePrompt: (name, prompt) => dispatcher.handlePrompt(name, prompt),
      });
      try {
        const key = "carrier-retry";
        stageDebounce(SESSION_KEY, key, { prompt: "carrier" });
        releaseDebounce();
        dispatcher.heldSkipTurnMessages.set("main", ["private-note", "second-note"]);
        plan.mockImplementationOnce(async () => {
          if (change === "planning failure") throw new Error("broker offline");
          if (change === "recreate") deleteSession(SESSION_KEY);
          else renameSessionName(SESSION_KEY, "moved");
          getOrCreateSession(change === "recreate" ? SESSION_KEY : "agent:main:other", "main", stateDir!, {
            name: "main",
          });
          return undefined;
        });
        await sub["drainReleased"]();
        expect(launch).not.toHaveBeenCalled();
        expect(getDb().query("SELECT state FROM work_pause_inputs").all()).toEqual([{ state: "waiting" }]);
        if (change !== "planning failure") {
          await dispatcher.handlePrompt("main", { prompt: "other" });
          expect(launch).toHaveBeenCalledTimes(1);
          expect(JSON.stringify(launch.mock.calls[0]![1])).not.toContain("private-note");
          launch.mockClear();
        }
        await sub["drainReleased"]();
        await sub["drainReleased"]();
        expect(launch.mock.calls.map(([name]) => name)).toEqual(
          change === "recreate" ? [] : [change === "rename" ? "moved" : "main"],
        );
        if (change !== "recreate") {
          const text = launch.mock.calls[0]![1]._runtimePrompt!;
          expect(text.match(/private-note|second-note|carrier/g)).toEqual(["private-note", "second-note", "carrier"]);
        }
      } finally {
        dispatcher.shutdownAll();
      }
    });
  }

  for (const owner of ["timer", "release", "inbox", "manual", "preset", "ordinary inbox", "ordinary manual"]) {
    it(`keeps the recovered target through broker planning — ${owner}`, async () => {
      const dispatcher = dispatcherForRecovery();
      const launch = spyOn(dispatcher, "startStreamingSession").mockResolvedValue();
      const plan = spyOn(modelBrokerPlanning, "planRuntimeModelBrokerRoute").mockResolvedValue(undefined);
      const input: RuntimeLaunchPrompt = {
        prompt: "only for A",
        source: { ...SOURCE, actorType: "contact", contactId: "p" },
        deliveryBarrier: "after_tool",
      };
      const msg = { info: { streamSequence: 9 }, ack: mock(() => {}), nak: mock(() => {}), working: mock(() => {}) };
      const sub = new RuntimePromptSubscription({
        isRunning: () => true,
        canAcceptPrompt: () => true,
        getStreamingSessionCount: () => dispatcher.streamingSessions.size,
        markConsumerReady: () => {},
        handlePrompt: (name, prompt, receipt, supplement, defer) =>
          dispatcher.handlePrompt(name, receipt ? { ...prompt, _workReceipt: receipt } : prompt, supplement, defer),
      });
      try {
        const inbox = owner.endsWith("inbox");
        const manual = owner.endsWith("manual");
        if (inbox || manual) {
          const { transferDebounceToInbox } = await import("./debounce-store.js");
          const refusal = { key: "test-receipt", sessionName: "main", prompt: input };
          const fromTimer = () => {
            stageDebounce(SESSION_KEY, refusal.key, input);
            return transferDebounceToInbox(refusal.key, refusal.sessionName, (debounceTarget) =>
              preserveRejectedRuntimeStart({ ...refusal, debounceTarget }),
            );
          };
          const saved = owner.startsWith("ordinary") ? preserveRejectedRuntimeStart(refusal) : fromTimer();
          expect(saved?.created).toBe(true);
          if (manual) {
            const { SessionRetainedCommands } = await import("../cli/commands/sessions-retained.js");
            const publishSessionPrompt = mock(async () => {});
            await new SessionRetainedCommands({ publishSessionPrompt }).resume(saved!.item.id, false, true, true);
            expect(publishSessionPrompt).not.toHaveBeenCalled();
          }
        } else if (owner === "release") {
          stageDebounce(SESSION_KEY, "test-receipt", input);
          releaseDebounce();
        } else {
          configStore.getConfig().agents.main!.debounceMs = 90_000;
          dispatcher.streamingSessions.set("main", {
            sessionKey: SESSION_KEY,
            agentId: "main",
            currentModel: "sonnet",
            turnActive: true,
            done: false,
            lastActivity: Date.now(),
            currentSource: input.source,
            currentCrashRecoveryAttemptId: "active",
            queryHandle: { provider: "claude", concurrentInputStrategy: "native_steer", control: mock(() => {}) },
            pendingMessages: [],
          } as unknown as RuntimeHostStreamingSession);
          sub["schedulePromptDispatch"]("main", input, msg as never);
          await sub["sessionDispatchTails"].get("main");
          expect(dispatcher.debounceStates.has("main")).toBe(true);
        }
        if (owner === "preset") {
          const task = await import("./task-runtime-context.js");
          const { UnusableAgentModelPresetError } = await import("./runtime-selection.js");
          spyOn(task, "resolveRuntimeForPrompt").mockImplementationOnce(() => {
            throw new UnusableAgentModelPresetError("preset unavailable");
          });
        } else {
          plan.mockImplementationOnce(async () => {
            await Promise.resolve();
            dispatcher.streamingSessions.clear();
            renameSessionName(SESSION_KEY, "moved");
            getOrCreateSession("agent:main:other", "main", stateDir!, { name: "main" });
            return undefined;
          });
        }
        const retry = async () => {
          if (inbox) await sub.resumeRetainedStarts();
          else await sub["drainReleased"]();
        };
        if (owner === "timer" || owner === "preset") await dispatcher.flushDebounce("main");
        else await retry();
        expect(plan).toHaveBeenCalledTimes(1);
        expect(launch).not.toHaveBeenCalled();
        dispatcher.streamingSessions.clear();
        await retry();
        await retry();
        expect(launch.mock.calls.map(([name]) => name)).toEqual([owner === "preset" ? "main" : "moved"]);
        expect(launch.mock.calls[0]![1].prompt).toContain(input.prompt);
      } finally {
        dispatcher.streamingSessions.clear();
        dispatcher.shutdownAll();
      }
    });
  }

  for (const order of ["inbox first", "release first"]) {
    for (const change of ["boot", "rename", "recreate", "after notice", "boot at notice", "rename in lane"]) {
      it(`settles each refused debounce receipt once — ${change} — ${order}`, async () => {
        const dispatcher = dispatcherForRecovery();
        configStore.getConfig().agents.main!.debounceMs = 90_000;
        dispatcher.streamingSessions.set("main", { sessionKey: SESSION_KEY } as RuntimeHostStreamingSession);
        const source = { ...SOURCE, contactId: "same", actorType: "contact" as const };
        const prompts = ["first", "second"].map((prompt) => ({ prompt, source }));
        const deliveries: string[] = [];
        const sent = Date.now();
        const receipts = prompts.map((_, i) => ({
          ack: mock(() => {}),
          nak: mock(() => {}),
          working: mock(() => {}),
          info: { streamSequence: i + 1, timestampNanos: sent * 1_000_000 },
        }));
        const refuse = spyOn(dispatcher, "handlePromptImmediate").mockImplementation(async () => {
          throw new RuntimeStartCapacityError({
            lane: "interactive",
            reason: "concurrency_limit",
            active: 2,
            max: 2,
            reserved: 0,
            backgroundLimit: 1,
            queuePosition: null,
            occupants: [],
            largestConsumer: null,
          });
        });
        const subscription = (recovered: boolean) =>
          new RuntimePromptSubscription({
            isRunning: () => true,
            canAcceptPrompt: () => true,
            getStreamingSessionCount: () => 1,
            markConsumerReady: () => {},
            startCapacityRetryDelaysMs: [1, 1],
            handlePrompt: async (name, prompt, receipt, supplement, defer) => {
              if (recovered) deliveries.push(name + "/" + prompt.prompt);
              else await dispatcher.handlePrompt(name, { ...prompt, _workReceipt: receipt }, supplement, defer);
            },
          });
        const send = async (sub: RuntimePromptSubscription) => {
          for (const [i, prompt] of prompts.entries())
            sub["schedulePromptDispatch"]("main", prompt, receipts[i] as never);
          await sub["sessionDispatchTails"].get("main");
        };
        const rename = () => {
          renameSessionName(SESSION_KEY, "moved");
          getOrCreateSession("agent:main:other", "main", stateDir!, { name: "main" });
        };
        const inbox = () => listLocalInboxItems().filter((i) => i.sourceType === "runtime_start_rejected");
        let unblock!: () => void;
        const notice = new Promise<void>((resolve) => {
          unblock = resolve;
        });
        let arrive!: () => void;
        const reached = new Promise<void>((resolve) => {
          arrive = resolve;
        });
        let notifying = false;
        spyOn(nats, "emit").mockImplementation(async (_topic, data) => {
          if (!notifying && (data as { type?: string }).type === "dispatch.start_rejected") {
            notifying = true;
            arrive();
            await notice;
          }
        });
        try {
          const live = subscription(false);
          await send(live);
          // A second writer can run between commits even without an await.
          receipts[0]!.ack.mockImplementationOnce(() => {
            if (change === "boot") releaseDebounce();
            if (change === "rename") rename();
          });
          const flush = dispatcher.flushDebounce("main");
          await Promise.race([reached, flush]);
          expect(notifying).toBe(true);
          const released = change === "boot" || change === "rename";
          const committedBeforeNotice = inbox().length;
          expect(committedBeforeNotice).toBe(released ? 1 : 2);
          if (change === "after notice") rename();
          if (change === "recreate") {
            expect(deleteSession(SESSION_KEY)).toBeTrue();
            getOrCreateSession(SESSION_KEY, "main", stateDir!, { name: "main" });
          }
          if (change !== "after notice") releaseDebounce();
          unblock();
          await flush;
          releaseDebounce();
          expect(refuse).toHaveBeenCalledTimes(3);
          expect(receipts.map((r) => r.ack.mock.calls.length)).toEqual([1, 1]);
          const owners = inbox().map((i) => i.metadata.sessionKey);
          const releases = getDb().query("SELECT count(*) AS n FROM work_pause_inputs").get();
          const next = subscription(true);
          if (change === "rename in lane") {
            let unlock!: () => void;
            const wait = new Promise<void>((resolve) => {
              unlock = resolve;
            });
            const busy = next["runInSessionLane"]("main", () => wait);
            const resume = next.resumeRetainedStarts();
            rename();
            unlock();
            await Promise.all([busy, resume]);
          }
          const drain = async () => {
            if (order === "inbox first") await next.resumeRetainedStarts();
            await next["drainReleased"]();
            if (order === "release first") await next.resumeRetainedStarts();
          };
          await drain();
          await send(next);
          await drain();
          const target = change === "boot" || change === "boot at notice" ? "main" : "moved";
          expect(deliveries.sort()).toEqual(change === "recreate" ? [] : [target + "/first", target + "/second"]);
          expect(owners).toEqual(released ? [SESSION_KEY] : [SESSION_KEY, SESSION_KEY]);
          expect(releases).toEqual({ n: released ? 1 : 0 });
        } finally {
          unblock();
          dispatcher.streamingSessions.clear();
          dispatcher.shutdownAll();
        }
      });
    }
  }

  for (const mode of [
    "restart",
    "lost host",
    "planning failure",
    "uncertain",
    "inbox failure",
    "transfer timer",
    "boot before sweep",
    "released note",
    "overlapping boot",
    "timer before boot",
    "renamed before flush",
    "reused name",
    "missing session",
    "capacity",
    "pause",
    "retry pause",
    "lane",
  ] as const) {
    it(`keeps the original and its appended note exactly once across debounce — ${mode}`, async () => {
      const failTransfer = mode === "inbox failure" || mode === "transfer timer" || mode === "boot before sweep";
      const name = "main";
      const source = { ...SOURCE, contactId: "same", actorType: "contact" as const };
      const dispatcher = dispatcherForRecovery();
      configStore.getConfig().agents.main!.debounceMs = 90_000;
      dispatcher.streamingSessions.set(name, { sessionKey: SESSION_KEY } as RuntimeHostStreamingSession);
      const inputs: RuntimeLaunchPrompt[] = [
        { prompt: "carrier", source },
        { prompt: "note", source, _skipTurn: true },
        { prompt: "later", source },
      ];
      const sent = Date.now();
      const receipts = inputs.map((_, i) => ({
        ack: mock(() => {}),
        nak: mock(() => {}),
        working: mock(() => {}),
        info: { streamSequence: i + 1, timestampNanos: sent * 1_000_000 },
      }));
      const delivered: string[] = [];
      const recoveredNames: string[] = [];
      let pause: string | undefined;
      let attempts = 0;
      const immediate = spyOn(dispatcher, "handlePromptImmediate").mockImplementation(async (_, prompt) => {
        attempts++;
        if (mode === "planning failure") throw new RuntimePlanningFailure(new Error("planning before registration"));
        if (mode === "uncertain") throw new Error("unknown handoff");
        if (mode === "capacity" || mode === "retry pause" || failTransfer) {
          if (mode === "retry pause" && attempts === 1)
            setTimeout(() => {
              pause = applyWorkControl(SESSION_KEY, "owner", "pause", "!pause").id;
            }, 0);
          throw new RuntimeStartCapacityError({
            lane: "interactive",
            reason: "concurrency_limit",
            active: 1,
            max: 1,
            reserved: 0,
            backgroundLimit: 0,
            queuePosition: null,
            occupants: [],
            largestConsumer: null,
          });
        }
        delivered.push(prompt.prompt);
      });
      const subscription = (restarted: boolean) =>
        new RuntimePromptSubscription({
          isRunning: () => true,
          canAcceptPrompt: () => true,
          getStreamingSessionCount: () => 1,
          markConsumerReady: () => {},
          retainedStartResumeIntervalMs: 5,
          startCapacityRetryDelaysMs: mode === "retry pause" ? [15, 15] : [1, 1],
          handlePrompt: async (session, prompt, receipt, supplement, defer) => {
            if (restarted) {
              recoveredNames.push(session);
              delivered.push(prompt.prompt);
              return;
            }
            await dispatcher.handlePrompt(session, { ...prompt, _workReceipt: receipt }, supplement, defer);
          },
        });
      const live = subscription(false);
      const send = async (sub: RuntimePromptSubscription, i: number) => {
        sub["schedulePromptDispatch"](name, inputs[i]!, receipts[i] as never);
        await sub["sessionDispatchTails"].get(name);
      };
      try {
        if (mode === "missing session") {
          expect(deleteSession(SESSION_KEY)).toBeTrue();
          await send(live, 0);
          expect(receipts[0]!.nak).toHaveBeenCalledTimes(1);
          expect(receipts[0]!.ack).not.toHaveBeenCalled();
          expect(dispatcher.debounceStates.size).toBe(0);
          expect(immediate).not.toHaveBeenCalled();
          return;
        }
        if (mode === "reused name") {
          await send(live, 0);
          renameSessionName(SESSION_KEY, "original");
          const replacement = "agent:main:replacement";
          getOrCreateSession(replacement, "main", stateDir!, { name });
          dispatcher.streamingSessions.set(name, { sessionKey: replacement } as RuntimeHostStreamingSession);
          await send(live, 2);
          await dispatcher.flushDebounce(name);
          expect(delivered).toEqual(["later"]);
          const next = subscription(true);
          await next["drainReleased"]();
          expect(delivered).toEqual(["later", "carrier"]);
          expect(recoveredNames).toEqual(["original"]);
          expect(getDb().query("SELECT session_key,state FROM work_pause_inputs").all()).toEqual([
            { session_key: SESSION_KEY, state: "accepted" },
          ]);
          return;
        }
        if (mode === "released note") {
          const held = applyWorkControl(SESSION_KEY, "owner", "pause-note", "!pause");
          await send(live, 1);
          applyWorkControl(SESSION_KEY, "owner", "resume-note", `!resume ${held.id}`);
          await send(live, 0);
          await live["drainReleased"]();
        } else {
          await send(live, 0);
          if (mode === "lost host") {
            // The original must already survive loss before a note can rewrite it.
            expect(getDb().query("SELECT session_key,state FROM runtime_debounce_inputs").all()).toEqual([
              { session_key: SESSION_KEY, state: "waiting" },
            ]);
          }
          await send(live, 1);
        }
        expect(receipts[0]!.ack).not.toHaveBeenCalled();
        expect(receipts[1]!.ack).toHaveBeenCalledTimes(1);
        const rows = () =>
          getDb().query("SELECT payload FROM runtime_debounce_inputs WHERE state='waiting' ORDER BY rowid").all() as {
            payload: string;
          }[];
        expect(rows().map((r) => JSON.parse(r.payload).prompt)).toEqual(["carrier\n\nnote"]);
        if (mode === "renamed before flush") {
          renameSessionName(SESSION_KEY, "moved");
          getOrCreateSession("agent:main:other", "main", stateDir!, { name });
          await dispatcher.flushDebounce(name);
          expect(immediate).not.toHaveBeenCalled();
          const next = subscription(true);
          await next["drainReleased"]();
          expect(delivered).toEqual(["carrier\n\nnote"]);
          expect(recoveredNames).toEqual(["moved"]);
          return;
        }
        if (mode === "timer before boot") {
          immediate.mockImplementationOnce(async (_, prompt) => {
            releaseDebounce();
            delivered.push(prompt.prompt);
          });
          await dispatcher.flushDebounce(name);
          expect(getDb().query("SELECT state FROM work_pause_inputs").all()).toEqual([]);
          await subscription(true)["drainReleased"]();
          expect(delivered).toEqual(["carrier\n\nnote"]);
          expect(receipts[0]!.ack).toHaveBeenCalledTimes(1);
          return;
        }
        if (mode === "released note" || mode === "overlapping boot") {
          // A second host takes the waiting row before the original timer fires.
          const next = subscription(true);
          releaseDebounce();
          await dispatcher.flushDebounce(name);
          expect(immediate).not.toHaveBeenCalled();
          await next["drainReleased"]();
          await send(next, 0);
          await send(next, 1);
          await next["drainReleased"]();
          expect(delivered).toEqual(["carrier\n\nnote"]);
          return;
        }
        if (mode === "lane") {
          let unblock!: () => void;
          const wait = new Promise<void>((resolve) => {
            unblock = resolve;
          });
          const hold = live["runInSessionLane"](name, () => wait);
          const later = send(live, 2);
          const stale = dispatcher.flushDebounce(name);
          await Promise.resolve();
          expect(immediate).not.toHaveBeenCalled();
          unblock();
          await Promise.all([hold, later, stale]);
          expect(immediate).not.toHaveBeenCalled();
          await dispatcher.flushDebounce(name);
          expect(delivered).toEqual(["carrier\n\nnote\n\nlater"]);
          expect(rows()).toHaveLength(0);
          return;
        }
        if (mode === "retry pause" || mode === "lost host") await send(live, 2);
        if (mode === "restart" || mode === "lost host") {
          // No transport copy on recovery. The first publication is beyond
          // stream max_age even though the reset timer has not fired.
          const clock = spyOn(Date, "now").mockReturnValue(sent + 65_000);
          try {
            if (mode === "restart") {
              dispatcher.streamingSessions.clear();
              dispatcher.shutdownAll();
              await new Promise((resolve) => setTimeout(resolve, 0));
              expect(receipts[0]!.nak).toHaveBeenCalledTimes(1);
            } else {
              for (const state of dispatcher.debounceStates.values()) clearTimeout(state.timer);
            }
            closeSessionStore();
            closeRouterDb();
            releaseDebounce();
            // Discard old host timers only after recovery has won the durable receipts.
            if (mode === "lost host") {
              dispatcher.streamingSessions.clear();
              dispatcher.shutdownAll();
              await new Promise((resolve) => setTimeout(resolve, 0));
            }
          } finally {
            clock.mockRestore();
          }
        } else if (mode === "pause") {
          pause = applyWorkControl(SESSION_KEY, "owner", "pause", "!pause").id;
          dispatcher.streamingSessions.clear();
          dispatcher.stopPausedWork([SESSION_KEY]);
          expect(dispatcher.debounceStates.has(name)).toBe(false);
          expect(receipts[0]!.ack).toHaveBeenCalledTimes(1);
        } else {
          if (failTransfer)
            getDb().exec(
              "CREATE TRIGGER refuse_inbox BEFORE INSERT ON inbox_items BEGIN SELECT RAISE(ABORT,'synthetic refusal'); END",
            );
          await dispatcher.flushDebounce(name);
          if (failTransfer) {
            expect(receipts[0]!.nak).toHaveBeenCalledTimes(1);
            getDb().exec("DROP TRIGGER refuse_inbox");
            if (mode === "transfer timer" || mode === "boot before sweep") {
              expect(rows()).toHaveLength(1);
              if (mode === "boot before sweep") releaseDebounce();
              // Observe the real timer before it drains the release queue. No transport redelivery.
              live.active = true;
              const resumed = spyOn(live, "resumeRetainedStarts").mockResolvedValue([]);
              const drain = spyOn(
                live as unknown as { drainReleased(): Promise<void> },
                "drainReleased",
              ).mockResolvedValue();
              try {
                live.startHealthCheck();
                for (let i = 0; i < 100 && !drain.mock.calls.length; i++) {
                  await new Promise((resolve) => setTimeout(resolve, 5));
                }
                expect(drain).toHaveBeenCalled();
                expect(rows()).toHaveLength(0);
                releaseDebounce();
                expect(getDb().query("SELECT state FROM work_pause_inputs").all()).toEqual([{ state: "waiting" }]);
              } finally {
                live.stopHealthCheck();
                live.active = false;
                drain.mockRestore();
                resumed.mockRestore();
              }
            } else await send(live, 0);
            expect(rows()).toHaveLength(0);
          }
          if (mode === "uncertain") {
            releaseDebounce();
            const next = subscription(true);
            await send(next, 0);
            await next["drainReleased"]();
            expect(delivered).toEqual([]);
            expect(
              getDb().query("SELECT COUNT(*) AS n FROM runtime_debounce_inputs WHERE state='attempting'").get(),
            ).toEqual({ n: 1 });
            return;
          }
          if (mode === "capacity") {
            expect(attempts).toBe(3);
            const saved = listLocalInboxItems().filter((i) => i.sourceType === "runtime_start_rejected");
            expect(saved).toHaveLength(1);
            expect(saved[0]?.metadata.prompt).toMatchObject({ prompt: "carrier\n\nnote" });
          }
          if (mode === "planning failure") expect(receipts[0]!.nak).toHaveBeenCalledTimes(1);
        }
        const next = subscription(true);
        if (mode === "pause" || mode === "retry pause") {
          await next["drainReleased"]();
          expect(delivered).toEqual([]);
          expect(pause).toBeDefined();
          if (mode === "retry pause") expect(attempts).toBe(1);
          applyWorkControl(SESSION_KEY, "owner", "resume", `!resume ${pause}`);
        }
        await next["drainReleased"]();
        if (mode === "capacity") await next.resumeRetainedStarts();
        const expected =
          mode === "lost host" || mode === "retry pause" ? ["carrier\n\nnote", "later"] : ["carrier\n\nnote"];
        expect(delivered.join("\n\n")).toBe(expected.join("\n\n"));
        expect(delivered).not.toContain("note");
        await send(next, 0);
        await send(next, 1);
        await next["drainReleased"]();
        await next.resumeRetainedStarts();
        expect(delivered.join("\n\n")).toBe(expected.join("\n\n"));
      } finally {
        dispatcher.streamingSessions.clear();
        dispatcher.shutdownAll();
        immediate.mockRestore();
      }
    });
  }

  function dispatcherForRecovery(extra: Partial<ConstructorParameters<typeof RuntimeSessionDispatcher>[0]> = {}) {
    return new RuntimeSessionDispatcher({
      instanceId: "test",
      maxConcurrentSessions: 2,
      interactiveReservedSessions: 1,
      safeEmit: async () => {},
      notifyRuntimeRecoveryExhausted: async () => {},
      getConfigModel: () => "test-model",
      crashRecovery: crashRecoveryStub,
      ...extra,
    });
  }

  for (const scenario of [
    "reserve",
    "full",
    "task",
    "accepted",
    "accepted history failure",
    "accepted buffered history failure",
    "accepted trace failure",
    "accepted live state failure",
    "identity",
    "idle neighbor",
    "notes direct",
    "notes once",
    "notes twice",
    "notes reentry",
    "debounce release",
    "debounce exhausted",
  ]) {
    it(`preserves input ownership and order across native steering — ${scenario}`, async () => {
      const name = scenario === "task" ? "task-example-work" : "main";
      if (name !== "main") getOrCreateSession("agent:main:test:task", "main", stateDir!, { name });
      const debounce = scenario.startsWith("debounce ");
      const notes = debounce || scenario.startsWith("notes ") ? ["note-alpha", "note-beta", "note-alpha"] : [];
      const reentry = scenario === "notes reentry";
      const full =
        debounce || scenario === "full" || scenario === "notes once" || scenario === "notes twice" || reentry;
      const expectedRefusals = scenario === "notes twice" ? 2 : full || scenario === "task" ? 1 : 0;
      const history = () => getRecentHistory(name).filter((item) => item.role === "user");
      const historyAtControlEvent: number[] = [];
      const dispatcher = dispatcherForRecovery({
        reviewResume: {
          threadStart: slackReviewThreadStart,
          readThread: () => null,
          requestIdForKey: slackThreadRequestIdForKey,
        },
        safeEmit: async (_topic, data) => {
          if ((data as { type?: string }).type === "runtime.control") historyAtControlEvent.push(history().length);
        },
        getConfigModel: () => "sonnet",
        crashRecovery: {
          acceptingDeliveries: true,
          markTurnAttemptSafety: () => ({}),
        } as unknown as RuntimeCrashRecoveryCoordinator,
        runtimeCredentialRecheckMs: 3_600_000,
      });
      const source = { ...SOURCE, actorType: "contact" as const, contactId: "person" };
      const busy = () =>
        ({
          agentId: "main",
          currentModel: "sonnet",
          currentSource: source,
          turnActive: true,
          done: false,
          pendingMessages: [],
          lastActivity: Date.now(),
          currentCrashRecoveryAttemptId: "active",
          abortController: new AbortController(),
          queryHandle: { provider: "claude", interrupt: async () => {} },
        }) as unknown as RuntimeHostStreamingSession;
      const target = { ...busy(), sessionKey: name === "main" ? SESSION_KEY : "agent:main:test:task" };
      const earlier = createQueuedRuntimeUserMessage({ prompt: "earlier", source });
      if (notes.length) dispatcher.heldSkipTurnMessages.set(name, [...notes]);
      const fillVacancy = () => {
        dispatcher.streamingSessions.delete(name);
        dispatcher.streamingSessions.set("competitor", busy());
      };
      if (reentry) {
        target.currentModel = "previous";
        spyOn(dispatcher, "applySessionModelChange").mockImplementation(async () => {
          dispatcher.stashedMessages.set(name, [earlier]);
          fillVacancy();
          return "applied";
        });
      }
      const control = mock(async () => {
        if (scenario.startsWith("accepted")) {
          return {
            ok: true as const,
            operation: "turn.steer" as const,
            state: { provider: "claude" as const, activeTurn: true },
          };
        }
        if (scenario === "identity" || scenario === "idle neighbor") {
          // The old turn ended and provider selection changed while control was in flight.
          target.turnActive = false;
          target.currentCrashRecoveryAttemptId = undefined;
          updateSessionRuntimeProviderOverride(SESSION_KEY, "codex");
        } else {
          target.done = true;
        }
        dispatcher.stashedMessages.set(name, [earlier]);
        if (full) fillVacancy();
        return {
          ok: false as const,
          operation: "turn.steer" as const,
          error: "turn ended",
          state: { provider: "claude" as const, activeTurn: false },
        };
      });
      target.queryHandle = { ...target.queryHandle, concurrentInputStrategy: "native_steer", control };
      const neighbor = busy();
      if (scenario === "idle neighbor") neighbor.turnActive = false;
      dispatcher.streamingSessions.set("busy", neighbor);
      dispatcher.streamingSessions.set(name, target);
      const build = spyOn(runtimeRequestBuilder, "buildRuntimeStartRequest").mockImplementation(async () => {
        // Stop after real admission and launch, keeping both queues for inspection.
        throw new RuntimeCredentialUnavailableError({
          message: "synthetic hold",
          selection: { runtimeProvider: "claude", model: "sonnet", agentId: "main" },
          outage: { kind: "usage_limit" },
          now: Date.now(),
        });
      });
      const incoming: RuntimeLaunchPrompt = {
        prompt: "fresh",
        source,
        _agentId: "main",
        deliveryBarrier: "after_tool",
      };
      const dispatch = () => dispatcher.handlePromptImmediate(name, incoming);
      try {
        if (scenario.startsWith("accepted ") && scenario.endsWith("failure")) {
          const fail = mock((): never => {
            throw new Error("synthetic post-acceptance error");
          });
          const historyFailure = scenario.endsWith("history failure");
          if (historyFailure) spyOn(historyStore, "saveMessage").mockImplementation(fail);
          else if (scenario === "accepted trace failure") {
            const record = traceEvents.recordRuntimeTraceEvent;
            spyOn(traceEvents, "recordRuntimeTraceEvent").mockImplementation((event) => {
              if (event.eventType === "dispatch.native_steer" && event.status === "accepted") return fail();
              return record(event);
            });
          } else {
            const update = liveState.updateRuntimeLiveState;
            spyOn(liveState, "updateRuntimeLiveState").mockImplementation((session, patch) => {
              if (patch.summary === "runtime control accepted") return fail();
              return update(session, patch);
            });
          }
          const buffered = scenario.includes("buffered");
          configStore.getConfig().agents.main!.debounceMs = buffered ? 60000 : 0;
          const subscription = new RuntimePromptSubscription({
            isRunning: () => true,
            canAcceptPrompt: () => true,
            getStreamingSessionCount: () => 2,
            markConsumerReady: () => {},
            handlePrompt: (session, prompt, receipt, supplement, defer) =>
              dispatcher.handlePrompt(session, { ...prompt, _workReceipt: receipt }, supplement, defer),
          });
          const receipt = {
            ack: mock(() => {}),
            nak: mock(() => {}),
            working: mock(() => {}),
            info: { streamSequence: 1 },
          };
          subscription["schedulePromptDispatch"](name, incoming, receipt as never);
          await subscription["sessionDispatchTails"].get(name);
          if (buffered) await dispatcher.flushDebounce(name);
          expect(fail).toHaveBeenCalledTimes(1);
          expect(receipt.ack).toHaveBeenCalledTimes(1);
          expect(receipt.nak).not.toHaveBeenCalled();
          releaseDebounce();
          await subscription["drainReleased"]();
          expect(control).toHaveBeenCalledTimes(1);
          expect(build).not.toHaveBeenCalled();
          expect(historyAtControlEvent).toEqual([historyFailure ? 0 : 1]);
          return;
        }
        if (scenario === "accepted") {
          await dispatch();
          expect(control).toHaveBeenCalledTimes(1);
          expect(build).not.toHaveBeenCalled();
          expect(historyAtControlEvent).toEqual([1]);
          expect(history()).toHaveLength(1);
          expect(target.pendingMessages).toHaveLength(0);
          expect(dispatcher.stashedMessages.has(name)).toBe(false);
          return;
        }
        if (debounce) {
          configStore.getConfig().agents.main!.debounceMs = 60000;
          const persistent = scenario === "debounce exhausted";
          const inputs = [{ ...incoming, prompt: "within-batch" }, incoming];
          if (persistent) inputs.push({ ...incoming, prompt: "next-batch", source: { ...source, contactId: "other" } });
          const receipts = inputs.map((_, i) => ({
            ack: mock(() => {}),
            nak: mock(() => {}),
            working: mock(() => {}),
            info: { streamSequence: i + 1 },
          }));
          const refused: number[] = [];
          const immediate = dispatcher.handlePromptImmediate.bind(dispatcher);
          spyOn(dispatcher, "handlePromptImmediate").mockImplementation(async (...args) => {
            try {
              await immediate(...args);
            } catch (error) {
              if (error instanceof RuntimeStartCapacityError) {
                refused.push(receipts.filter((r) => r.ack.mock.calls.length).length);
                if (!persistent) dispatcher.streamingSessions.delete("competitor");
              }
              throw error;
            }
          });
          const subscription = new RuntimePromptSubscription({
            isRunning: () => true,
            canAcceptPrompt: () => true,
            getStreamingSessionCount: () => dispatcher.streamingSessions.size,
            markConsumerReady: () => {},
            startCapacityRetryDelaysMs: [1, 1],
            handlePrompt: (session, prompt, receipt, supplement, defer) =>
              dispatcher.handlePrompt(session, { ...prompt, _workReceipt: receipt }, supplement, defer),
          });
          const send = async () => {
            for (const [i, input] of inputs.entries()) {
              subscription["schedulePromptDispatch"](name, input, receipts[i] as never);
            }
            await subscription["sessionDispatchTails"].get(name);
          };
          await send();
          expect(dispatcher.debounceStates.get(name)?.messages).toHaveLength(inputs.length);
          expect(receipts.map((r) => r.ack.mock.calls.length)).toEqual(inputs.map(() => 0));
          await dispatcher.flushDebounce(name);
          expect(receipts.every((r) => r.ack.mock.calls.length === 1 && !r.nak.mock.calls.length)).toBe(true);
          expect(refused).toEqual(persistent ? [0, 0, 0, 2, 2, 2] : [0]);
          expect(dispatcher.streamingSessions.get("busy")).toBe(neighbor);
          expect(control).toHaveBeenCalledTimes(1);
          const saved = listLocalInboxItems().filter((i) => i.sourceType === "runtime_start_rejected");
          if (persistent) {
            expect(saved.map((i) => i.metadata.prompt)).toEqual(expect.arrayContaining(inputs));
            expect(saved).toHaveLength(inputs.length);
            expect(dispatcher.heldSkipTurnMessages.get(name)).toEqual(notes);
            expect(dispatcher.stashedMessages.get(name)).toEqual([earlier]);
            expect(history()).toHaveLength(0);
            expect(build).not.toHaveBeenCalled();
            await send();
            expect(receipts.every((r) => r.ack.mock.calls.length === 2)).toBe(true);
            expect(dispatcher.debounceStates.has(name)).toBe(false);
            expect(build).not.toHaveBeenCalled();
            return;
          }
          expect(saved).toHaveLength(0);
        } else if (expectedRefusals) {
          let refusals = 0;
          const subscription = new RuntimePromptSubscription({
            startCapacityRetryDelaysMs: Array(expectedRefusals).fill(1),
            isRunning: () => true,
            canAcceptPrompt: () => true,
            getStreamingSessionCount: () => dispatcher.streamingSessions.size,
            markConsumerReady: () => {},
            handlePrompt: async (sessionName, prompt) => {
              try {
                await dispatcher.handlePromptImmediate(sessionName, prompt);
              } catch (error) {
                if (!(error instanceof RuntimeStartCapacityError)) throw error;
                refusals++;
                expect(error.capacity).toMatchObject(
                  full
                    ? { lane: "interactive", reason: "concurrency_limit" }
                    : { lane: "background", reason: "interactive_reserved_capacity" },
                );
                expect(build).not.toHaveBeenCalled();
                expect(dispatcher.stashedMessages.get(name)).toEqual([earlier]);
                expect(dispatcher.pendingStarts).toHaveLength(0);
                expect(history()).toHaveLength(0);
                expect(dispatcher.heldSkipTurnMessages.get(name) ?? []).toEqual(notes);
                if (refusals === expectedRefusals) dispatcher.streamingSessions.delete(full ? "competitor" : "busy");
                throw error;
              }
            },
          });
          await subscription["handlePromptWithCapacityRetry"](name, incoming);
          expect(refusals).toBe(expectedRefusals);
        } else {
          await dispatch();
        }
        if (scenario === "identity" || scenario === "idle neighbor") {
          expect(target.internalAbortReason).toBe("provider_change");
          expect(target.abortController.signal.aborted).toBe(true);
        }
        if (scenario !== "task") expect(dispatcher.streamingSessions.get("busy")).toBe(neighbor);
        expect(neighbor.abortController.signal.aborted).toBe(false);
        expect(control).toHaveBeenCalledTimes(reentry ? 0 : 1);
        expect(dispatcher.heldSkipTurnMessages.has(name)).toBe(false);
        expect(build).toHaveBeenCalledTimes(1);
        expect(history()).toHaveLength(1);
        const held = dispatcher.stashedMessages.get(name);
        expect(held?.map((m) => String(m.message.content).split("\n").at(-1))).toEqual(["earlier", "fresh"]);
        expect(held?.[0]?.pendingId).toBe(earlier.pendingId);
        expect(held?.[1]?.pendingId).not.toBe(earlier.pendingId);
        dispatcher.credentialWaiter.cancel(name);
        const text = await deliveredText({
          sessionName: name,
          prompt: { prompt: "resume", _resumeStashedMessages: true },
          stashedMessages: dispatcher.stashedMessages,
        });
        expect(text.match(/earlier|note-alpha|note-beta|within-batch|fresh/g)).toEqual([
          "earlier",
          ...notes,
          ...(debounce ? ["within-batch"] : []),
          "fresh",
        ]);
        expect(dispatcher.stashedMessages.has(name)).toBe(false);
      } finally {
        dispatcher.credentialWaiter.cancel(name);
        dispatcher.stopPoolReclaimer();
      }
    });
  }

  for (const reason of ["capacity", "cancelled", "credential"]) {
    it(`keeps deadlines scoped to the holding owner for a mixed queue after four hours — ${reason}`, async () => {
      let now = Date.now();
      let cancelled = false;
      const binding = {
        requestId: "ordinary",
        parentSessionKey: "parent",
        childSessionKey: SESSION_KEY,
        eventType: "thread.created",
      };
      const readThread = mock(() => ({
        ...binding,
        status: "open" as const,
        createdAt: now,
        initialPrompt: "ordinary thread",
      }));
      const dispatcher = dispatcherForRecovery({
        now: () => now,
        reviewResume: { threadStart: slackReviewThreadStart, readThread, requestIdForKey: slackThreadRequestIdForKey },
        bootstrapState: () => (cancelled ? "cancelled" : "active"),
        runtimeCredentialRecheckMs: 3600000,
      });
      const root: RuntimeLaunchPrompt = {
        prompt: "fixture-root",
        source: SOURCE,
        _slackThreadLifecycle: binding,
        _turnOrigin: buildChannelTurnOrigin("session.bootstrap", { type: "agent", id: "main" }, "fixture-context"),
      };
      const first = createQueuedRuntimeUserMessage(dispatcher["bindBootstrapInput"]("main", root, { original: root }));
      const next = createQueuedRuntimeUserMessage({ prompt: "fixture-next", source: SOURCE });
      const launch = spyOn(launcher, "startRuntimeSession").mockResolvedValue();
      const expired: string[] = [];
      (nats.emit as unknown as { mockImplementation: (fn: unknown) => void }).mockImplementation(
        async (_topic: string, data: Record<string, unknown>) => {
          if (data.type === "dispatch.resume_expired") expired.push(String(data.receipt));
        },
      );
      dispatcher.stashedMessages.set("main", [first, next]);
      try {
        if (reason === "credential") {
          dispatcher.credentialWaiter.arm("main", { runtimeProvider: "claude" });
          now = Math.max(first.queuedAt!, next.queuedAt!) + RETAINED_REQUEST_TTL_MS + 1;
          expect(await dispatcher.credentialWaiter.check("main")).toBe("released");
          expect(expired).toEqual([first.pendingId!, next.pendingId!]);
          expect(launch).not.toHaveBeenCalled();
          return;
        }
        dispatcher.startReservations.add("busy");
        await dispatcher["restartStashedSession"]("main", "runtime_credential_quota_exhausted");
        expect(launch).not.toHaveBeenCalled();
        now = Math.max(first.queuedAt!, next.queuedAt!) + RETAINED_REQUEST_TTL_MS + 1;
        cancelled = reason === "cancelled";
        dispatcher.startReservations.delete("busy");
        dispatcher.drainPendingStarts();
        await new Promise((resolve) => setTimeout(resolve, 0));
        dispatcher.drainPendingStarts();
        expect(launch).toHaveBeenCalledTimes(1);
        if (!cancelled) expect(readThread).toHaveBeenCalled();
        const text = await deliveredText(launch.mock.calls[0]![0]);
        expect(text.match(/fixture-root|fixture-next/g)).toEqual(
          cancelled ? ["fixture-next"] : ["fixture-root", "fixture-next"],
        );
        expect(expired).toEqual([]);
      } finally {
        dispatcher.stopPoolReclaimer();
      }
    });
  }

  for (const paused of [false, true]) {
    it(`drains deferred restarts in insertion order with one background slot, paused=${paused}`, () => {
      const dispatcher = dispatcherForRecovery();
      getOrCreateSession("agent:main:second", "main", stateDir!, { name: "second" });
      for (const name of ["main", "second"]) {
        dispatcher.stashedMessages.set(name, [createQueuedRuntimeUserMessage({ prompt: name, source: SOURCE })]);
        dispatcher["capacityBlockedRestarts"].set(name, undefined);
      }
      const pause = paused ? applyWorkControl(SESSION_KEY, "owner", "stop-first", "!pause") : undefined;
      const start = spyOn(dispatcher, "startStreamingSession").mockImplementation(async (name) => {
        dispatcher.startReservations.add(name);
      });
      try {
        dispatcher.drainPendingStarts();
        const first = paused ? "second" : "main";
        const second = paused ? "main" : "second";
        expect(start.mock.calls.map(([name]) => name)).toEqual([first]);
        expect([...dispatcher["capacityBlockedRestarts"].keys()]).toEqual([second]);
        dispatcher.startReservations.delete(first);
        if (pause) applyWorkControl(SESSION_KEY, "owner", "resume-first", `!resume ${pause.id}`);
        dispatcher.drainPendingStarts();
        expect(start.mock.calls.map(([name]) => name)).toEqual([first, second]);
      } finally {
        dispatcher.startReservations.clear();
        dispatcher.stopPoolReclaimer();
      }
    });
  }

  for (const owner of ["live", "waiter", "pendingStartSessions", "startingSessions", "startReservations"] as const) {
    it(`does not schedule a deferred restart retry after ownership passes to ${owner}`, async () => {
      const dispatcher = dispatcherForRecovery();
      const input = createQueuedRuntimeUserMessage({ prompt: "held", source: SOURCE });
      dispatcher.stashedMessages.set("main", [input]);
      try {
        dispatcher.startReservations.add("busy");
        await dispatcher["restartStashedSession"]("main", "runtime_credential_quota_exhausted");
        dispatcher.startReservations.delete("busy");
        // Intercept after the failed attempt has given up its own reservation.
        const start = spyOn(dispatcher, "startStreamingSession").mockImplementation(async () => {
          if (owner === "live")
            dispatcher.streamingSessions.set("main", { done: false } as RuntimeHostStreamingSession);
          else if (owner === "waiter") dispatcher.credentialWaiter.arm("main", { runtimeProvider: "codex" });
          else dispatcher[owner].add("main");
          throw new Error("another owner took over");
        });
        dispatcher.drainPendingStarts();
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(start).toHaveBeenCalledTimes(1);
        // Remove the competing owner so the next drain cannot mask an incorrect retry.
        if (owner === "live") dispatcher.streamingSessions.delete("main");
        else if (owner === "waiter") dispatcher.credentialWaiter.cancel("main");
        else dispatcher[owner].delete("main");
        dispatcher.drainPendingStarts();
        expect(start).toHaveBeenCalledTimes(1);
        expect(dispatcher.stashedMessages.get("main")).toEqual([input]);
      } finally {
        dispatcher.credentialWaiter.cancel("main");
        dispatcher.stopPoolReclaimer();
      }
    });
  }

  for (const failure of ["transient", "persistent", "registered", "replaced", "invalidated after retry scheduled"]) {
    it(`retries an unclaimed deferred restart only before registration — ${failure}`, async () => {
      const dispatcher = dispatcherForRecovery();
      const input = createQueuedRuntimeUserMessage({ prompt: "held", source: SOURCE });
      const replacement = createQueuedRuntimeUserMessage({ prompt: "other", source: SOURCE });
      dispatcher.stashedMessages.set("main", [input]);
      const attempts: RuntimeUserMessage[] = [];
      const delivered: RuntimeUserMessage[] = [];
      const launch = spyOn(launcher, "startRuntimeSession").mockImplementation(async (options) => {
        const first = options.stashedMessages.get("main")![0]!;
        attempts.push(first);
        if (failure === "registered") options.onRuntimeRegistered?.();
        if (failure === "replaced") options.stashedMessages.set("main", [replacement]);
        if (failure !== "transient" || attempts.length === 1) throw new Error("synthetic failure");
        delivered.push(first);
        options.stashedMessages.delete("main");
      });
      try {
        dispatcher.startReservations.add("busy");
        await dispatcher["restartStashedSession"]("main", "runtime_credential_quota_exhausted");
        expect(launch).not.toHaveBeenCalled();
        dispatcher.startReservations.delete("busy");
        for (let i = 0; i < 3; i++) {
          dispatcher.drainPendingStarts();
          await new Promise((resolve) => setTimeout(resolve, 0));
          if (i === 0) {
            expect(attempts.length).toBe(1);
            expect(attempts).toEqual([input]);
            if (failure === "invalidated after retry scheduled") {
              input.launchPrompt![bootstrapBinding] = {
                original: { prompt: "held" },
                validate: () => {
                  throw new CancelledBootstrapInput("cancelled");
                },
              };
              dispatcher.stashedMessages.get("main")!.push(replacement);
            }
          }
        }
        if (failure === "invalidated after retry scheduled") {
          expect(attempts.length).toBe(1);
          expect(attempts).toEqual([input]);
          expect(dispatcher.stashedMessages.get("main")).toEqual([replacement]);
          return;
        }
        expect(attempts.length).toBe(failure === "registered" || failure === "replaced" ? 1 : 2);
        expect(attempts).toEqual(failure === "registered" || failure === "replaced" ? [input] : [input, input]);
        expect(delivered).toEqual(failure === "transient" ? [input] : []);
        if (failure === "replaced") expect(dispatcher.stashedMessages.get("main")).toEqual([replacement]);
      } finally {
        dispatcher.stopPoolReclaimer();
      }
    });
  }

  for (const observer of [false, true]) {
    it(`reclaims only enough idle capacity for an accepted stash, observer = ${observer}`, async () => {
      const dispatcher = dispatcherForRecovery({ idleSessionTtlMs: 0 });
      const name = observer ? "obs:abc123:proactive-followup" : "main";
      const busy = () =>
        ({
          queryHandle: { provider: "codex", interrupt: async () => {} },
          abortController: new AbortController(),
          agentId: "main",
          turnActive: true,
          done: false,
          pendingMessages: [],
          lastActivity: Date.now(),
        }) as unknown as RuntimeHostStreamingSession;
      const a = busy();
      dispatcher.streamingSessions.set("A", a);
      const input = createQueuedRuntimeUserMessage({ prompt: "held" });
      const delivered: RuntimeUserMessage[] = [];
      const launch = spyOn(launcher, "startRuntimeSession").mockImplementation(
        async ({ sessionName, stashedMessages, streamingSessions }) => {
          delivered.push(...(stashedMessages.get(sessionName) ?? []));
          stashedMessages.delete(sessionName);
          streamingSessions.set(sessionName, busy());
        },
      );
      try {
        if (observer) await dispatcher.startStreamingSession("obs:dropped:fresh", { prompt: "fresh" });
        dispatcher.stashedMessages.set(name, [input]);
        const recovery = dispatcher as unknown as {
          restartStashedSession(name: string, reason: string): Promise<void>;
        };
        await recovery.restartStashedSession(name, "runtime_credential_quota_exhausted");
        expect(launch).not.toHaveBeenCalled();
        // One idle session cannot free a background slot while C is serving.
        dispatcher.streamingSessions.set("C", busy());
        a.turnActive = false;
        dispatcher.drainPendingStarts();
        expect(a.abortController.signal.aborted).toBe(false);
        expect(launch).not.toHaveBeenCalled();
        dispatcher.streamingSessions.delete("C");
        dispatcher.drainPendingStarts();
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(delivered).toEqual([input]);
        expect(a.abortController.signal.aborted).toBe(true);
        dispatcher.streamingSessions.clear();
        dispatcher.drainPendingStarts();
        await Promise.resolve();
        expect(launch).toHaveBeenCalledTimes(1);
        expect(launch.mock.calls[0]?.[0].sessionName).toBe(name);
      } finally {
        dispatcher.stopPoolReclaimer();
      }
    });
  }

  for (const flag of ["_daemonRestartResume", "_resumeStashedMessages"] as const) {
    it(`refuses inherited slot for ${flag} while preserving the interactive reserve`, async () => {
      const dispatcher = dispatcherForRecovery();
      const launch = spyOn(launcher, "startRuntimeSession").mockResolvedValue(undefined);
      dispatcher.startReservations.add("busy");
      try {
        const refusal = await dispatcher
          .startStreamingSession(
            "main",
            {
              prompt: "held",
              source: SOURCE,
              ...(flag === "_daemonRestartResume"
                ? { _daemonRestartResume: { restartEpoch: "original" } }
                : { _resumeStashedMessages: true }),
            },
            { retainReleasedSlot: true },
          )
          .catch((error) => error);
        expect(refusal instanceof RuntimeStartCapacityError).toBe(true);
        expect(launch).not.toHaveBeenCalled();
        expect([...dispatcher.startReservations]).toEqual(["busy"]);
        await dispatcher.startStreamingSession("main", { prompt: "fresh", source: SOURCE });
        expect(launch).toHaveBeenCalledTimes(1);
      } finally {
        dispatcher.stopPoolReclaimer();
      }
    });
  }

  for (const scenario of ["reserve", "arrival during backoff", "immediate credential rotation"]) {
    it(`readmits a released stash once without taking interactive capacity — ${scenario}`, async () => {
      const dispatcher = dispatcherForRecovery();
      const busy = () =>
        ({
          queryHandle: { provider: "codex" },
          agentId: "main",
          turnActive: true,
          done: false,
          pendingMessages: [],
          lastActivity: Date.now(),
        }) as unknown as RuntimeHostStreamingSession;
      dispatcher.streamingSessions.set("A", busy());
      const inputs = ["held", "next"].map((prompt) => createQueuedRuntimeUserMessage({ prompt, source: SOURCE }));
      dispatcher.stashedMessages.set("main", [...inputs]);
      const recovery = dispatcher as unknown as {
        restartStashedSession(name: string, reason: string): Promise<void>;
        waitForTransportRestartBackoff(ms: number): Promise<void>;
      };
      const backoff = spyOn(recovery, "waitForTransportRestartBackoff").mockImplementation(async (ms) => {
        expect(ms).toBe(1000);
        if (scenario === "arrival during backoff")
          await dispatcher.startStreamingSession("C", { prompt: "new", source: SOURCE });
      });
      const delivered: RuntimeUserMessage[] = [];
      const launches: string[] = [];
      const used: number[] = [];
      spyOn(launcher, "startRuntimeSession").mockImplementation(
        async ({ sessionName, stashedMessages, streamingSessions }) => {
          launches.push(sessionName);
          delivered.push(...(stashedMessages.get(sessionName) ?? []));
          stashedMessages.delete(sessionName);
          streamingSessions.set(sessionName, busy());
          used.push(streamingSessions.size);
        },
      );
      const immediate = scenario === "immediate credential rotation";
      await recovery.restartStashedSession(
        "main",
        immediate ? "runtime_credential_quota_exhausted" : "provider_transport_failure",
      );
      const prior = scenario === "arrival during backoff" ? ["C"] : [];
      expect(used.every((count) => count <= 2)).toBe(true);
      expect(launches).toEqual(prior);
      expect(dispatcher.stashedMessages.get("main")).toEqual(inputs);
      expect(dispatcher.pendingStarts).toHaveLength(0);
      dispatcher.streamingSessions.delete("C");
      dispatcher.drainPendingStarts();
      await Promise.resolve();
      expect(launches).toEqual(prior);
      dispatcher.streamingSessions.delete("A");
      dispatcher.drainPendingStarts();
      dispatcher.drainPendingStarts();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(launches).toEqual([...prior, "main"]);
      expect(delivered).toEqual(inputs);
      expect(backoff).toHaveBeenCalledTimes(immediate ? 0 : 1);
      expect(dispatcher.stashedMessages.has("main")).toBe(false);
      dispatcher.stopPoolReclaimer();
    });
  }

  for (const scenario of ["same thread", "first notice fails", "other thread", "other chat", "automation"]) {
    it(`deduplicates expiry notices across an asynchronous recheck — ${scenario}`, async () => {
      let clock = Date.now();
      const dispatcher = dispatcherForRecovery({
        now: () => clock,
        isRuntimeCredentialAvailable: async () => {
          clock += 10;
          return true;
        },
      });
      const expired: string[] = [];
      let attempts = 0;
      (nats.emit as unknown as { mockImplementation: (fn: unknown) => void }).mockImplementation(
        async (topic: string, data: Record<string, unknown>) => {
          if (data.type === "dispatch.resume_expired") expired.push(String(data.receipt));
          if (!topic.endsWith(".response")) return;
          clock += 10;
          if (++attempts === 1 && scenario === "first notice fails") throw new Error("synthetic delivery failure");
          responses.push(data);
        },
      );
      const source = { ...SOURCE, threadId: "t" };
      const other = {
        ...source,
        ...(scenario === "other thread"
          ? { threadId: "u" }
          : scenario === "other chat"
            ? { chatId: "other" }
            : scenario === "automation"
              ? { actorType: "automation" as const }
              : {}),
      };
      const held = [source, other, other].map((target, i) => ({
        ...createQueuedRuntimeUserMessage({ prompt: "held", source: target }),
        queuedAt: clock - RETAINED_REQUEST_TTL_MS + (i === 0 ? 10 : 20),
        pendingId: "input-" + i,
      }));
      dispatcher.stashedMessages.set("main", held);
      dispatcher.credentialWaiter.arm("main", { runtimeProvider: "codex" });
      try {
        expect(await dispatcher.credentialWaiter.check("main")).toBe("released");
        expect(responses.map((r) => r.target)).toEqual(
          scenario === "other chat" || scenario === "other thread" ? [source, other] : [source],
        );
        expect(expired).toEqual(["input-0", "input-1", "input-2"]);
        if (scenario === "first notice fails") expect(attempts).toBe(2);
      } finally {
        dispatcher.stopPoolReclaimer();
      }
    });
  }
});

// Disposable CI copies exercise the production guards. This parent must not
// acquire the state lock needed by the child suite's own fixture.
if (process.env.GITHUB_ACTIONS === "true" && import.meta.path.endsWith("/credential-wait-dispatcher.test.ts")) {
  it("checks planning and recovery mutants in isolated processes", async () => {
    const { writeFileSync, mkdtempSync, rmSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { hasReviewContext } = await import("../test/review-context.js");
    expect(hasReviewContext(process.env)).toBe(false);
    const Bun = await import("bun");
    const failures: unknown[] = [];
    function check(...args: Parameters<typeof verifyControl>) {
      try {
        verifyControl(...args);
      } catch (error) {
        // Preserve the evidence for independent controls even if one comparison fails.
        console.error("Failed recovery control", args[2], error);
        failures.push(error);
      }
    }
    function verifyControl(
      dir: string,
      testFile: string,
      label: string,
      filter: string,
      evidence: string,
      restored: boolean,
    ) {
      const run = Bun.spawnSync(
        [process.execPath, "--no-env-file", "test", "--timeout", "20000", testFile, "-t", filter],
        { env: { PATH: process.env.PATH, HOME: dir, CI: "true" } },
      );
      const output = run.stderr.toString() + run.stdout.toString();
      const summary = output
        .split("\n")
        .filter((line) =>
          /case\.test\.ts:\d+:\d+|\(pass\)|\(fail\)|error: expect|Expected:|Received:|\d+ (pass|fail)$/.test(line),
        );
      console.log("Recovery control", label, restored ? "restored" : "mutant", summary.join("\n"));
      if (run.exitCode !== (restored ? 0 : 1) || !output.includes(filter) || (!restored && !output.includes(evidence)))
        throw new Error(`Unexpected result in ${label} (${filter}): ${output.slice(-2000)}`);
      expect(output).not.toContain("timed out");
      expect(output).not.toContain("REVIEW_CONTEXT_REFUSED");
      expect(output).toContain(restored ? "1 pass" : "1 fail");
      expect(output).toContain(restored ? "0 fail" : "0 pass");
      if (!restored) expect(output).toContain("error: expect(");
    }
    const guard =
      "if (recoverable && !(error instanceof RuntimeStartCapacityError)) throw new RuntimePlanningFailure(error);";
    const note = "delivery?.attachNote(prompt._workReceipt, joined);";
    const sweep = "for (const receipt of this.failedTransfers) {";
    const generation =
      'if (starting && !ownsWaitingDebounce(receipt, name)) throw new Error("Debounce target changed");';
    const cases = [
      [
        "stash-atomic",
        "session-dispatcher",
        "queue.length > 1 ? getDb().transaction(filter).immediate() : filter()",
        "filter()",
        "REV-B2 rolls back all stash records if the second write fails",
        "toEqual",
      ],
      [
        "ordinary-handoff",
        "delivery-queue",
        "if (retainChangedOwner(copy)) return true;",
        "",
        "REV-B2 fences an ordinary executor change at handoff — single",
        "toBeTrue",
      ],
      [
        "folded-prepared",
        "delivery-queue",
        "if (merged.foldedFrom)",
        "if (false)",
        "REV-N2 keeps the standalone input during interruption and records folded parts once — prepared",
        "toBe",
      ],
      [
        "live-parts",
        "delivery-queue",
        "if (parts?.length && (mixedOwners || parts.some((part) => part.pauseReceipt)))",
        "if (false)",
        "REV-B2 converts the original receipts of both folded parts after preparation",
        "toEqual",
      ],
      [
        "live-append",
        "session-dispatcher",
        "appendUniqueRuntimeMessages(live.pendingMessages, bindQueueOwner(live, messages));",
        "appendUniqueRuntimeMessages(live.pendingMessages, messages);",
        "REV-B2 live pause keeps its receipt — direct",
        "toEqual",
      ],
      [
        "live-receipt",
        "delivery-queue",
        "pauseReceipt: prompt[releasedInput].receipt,",
        "",
        "REV-B2 live pause keeps its receipt — occupied",
        "toBe",
      ],
      [
        "live-clone",
        "session-dispatcher",
        "if (cloned.pauseReceipt && cloned.queueOwner && cloned.pendingId)",
        "if (false)",
        "REV-B2 live pause keeps its receipt — handoff",
        "toBeTrue",
      ],
      [
        "reassigned-rehold-miss",
        "work-pause",
        "updated.changes !== 1 &&",
        "false &&",
        "SEG-N4 refuses a missing or unrelated receipt",
        "toThrow",
      ],
      [
        "protected-steering",
        "delivery-queue",
        "message.bootstrapInput ||",
        "",
        "SEG-N6 keeps independent steering envelopes through a pause — bootstrap",
        "toHaveLength",
      ],
      [
        "cold-restore",
        "work-pause",
        "part.queueOwner ?? carrier.queueOwner ?? part.restartTarget ?? carrier.restartTarget",
        "part.queueOwner ?? carrier.queueOwner",
        "REV-B2 prelaunch snapshot keeps late retention terminal — direct",
        "toEqual",
      ],
      [
        "cold-pause",
        "work-pause",
        "if (generation !== undefined && isRetainedInput(key, generation, id)) continue;",
        "",
        "REV-B2 prelaunch snapshot keeps late retention terminal — paused",
        "toEqual",
      ],
      [
        "cold-boot",
        "work-pause",
        "isRetainedInput(key, generation, atom.pendingId)",
        "false",
        "REV-B2 prelaunch snapshot keeps late retention terminal — boot",
        "toEqual",
      ],
      [
        "traced-split",
        "delivery-queue",
        "session.durableTurnPreparationFailed = true;\n        }\n        return;",
        "}\n        return;",
        "SEG-N7 restores a split input only to its original session — provider_event_only",
        "toBeTrue",
      ],
      [
        "split-live-target",
        "work-pause",
        "const target = carrier.launchPrompt?.[recoveryTarget];",
        "const target = undefined;",
        "SEG-N7 restores a split input only to its original session — host_write_ahead",
        "toEqual",
      ],
      [
        "mixed-executors",
        "delivery-queue",
        "mixedOwners || parts.some((part) => part.pauseReceipt)",
        "parts.some((part) => part.pauseReceipt)",
        "COR-N1 separates mixed executors without pause receipts",
        "toBe",
      ],
      [
        "mixed-inherit",
        "delivery-queue",
        "owed.map((part) => restoreQueuePart(message, part))",
        "owed",
        "COR-N1 separates mixed executors without pause receipts",
        "toBe",
      ],
      [
        "split-target",
        "work-pause",
        "restartTarget: part.restartTarget ?? carrier.restartTarget,",
        "restartTarget: part.restartTarget,",
        "SEG-N7 restores a split input only to its original session — movable",
        "toBe",
      ],
      [
        "split-conflict",
        "session-dispatcher",
        "if (target && (own?.sessionKey !== target.sessionKey || own.createdAt !== target.createdAt)) return false;",
        "",
        "SEG-N7 restores a split input only to its original session — conflict",
        "toBe",
      ],
      [
        "retention-source",
        "work-pause",
        "AND retained_pending_id=?",
        "AND json_extract(payload,'$.reason')='agent_changed' AND json_extract(payload,'$.pendingId')=?",
        "SEG-N8 ignores terminal-looking fields on an ordinary recorded envelope",
        "toBeUndefined",
      ],
      [
        "late-restore",
        "session-dispatcher",
        "const remaining = remainingQueueParts(carrier);",
        "const remaining = undefined;",
        "REV-B2 a late retention survives transport redelivery — ordinary",
        "toBe",
      ],
      [
        "late-prepare",
        "delivery-queue",
        "const remaining = remainingQueueParts(message);",
        "const remaining = undefined;",
        "REV-B2 keeps the sibling of a terminal folded part — prepare",
        "toBe",
      ],
      [
        "reassigned-rehold",
        "work-pause",
        "if (previous && binding) {",
        "if (false) {",
        "REV-B2 live pause keeps its receipt — repause",
        "toEqual",
      ],
      [
        "reassigned-claim",
        "work-pause",
        "if (changed && retainReleasedInput(prompt)) return false;",
        "",
        "REV-B2 claim fences changed owners and never notifies for recovery context",
        "toHaveBeenCalled",
      ],
      [
        "live-handoff",
        "delivery-queue",
        "else if (retainReleasedInput(message.launchPrompt)) return true;",
        "",
        "REV-B2 live pause keeps its receipt — handoff",
        "toBeTrue",
      ],
      [
        "reassigned-notice",
        "work-pause",
        "if (binding.recoveryNotice) {",
        "if (false) {",
        "REV-B2 claim fences changed owners and never notifies for recovery context",
        "toHaveLength",
      ],
      [
        "terminal-prior",
        "host-session",
        "message.queueOwner ??= { sessionKey,",
        "message.queueOwner = { sessionKey,",
        "REV-N12 preserves earlier owners when binding a folded queue",
        "toEqual",
      ],
      [
        "terminal-part",
        "host-session",
        "queueOwner: part.queueOwner ?? message.queueOwner,",
        "queueOwner: message.queueOwner,",
        "REV-N12 preserves earlier owners when binding a folded queue",
        "toEqual",
      ],
      [
        "writer-provider_change",
        "host-event-loop",
        "copyTerminalQueue(streaming, pending)",
        "pending",
        "REV-N11 binds successors before restart — provider_change",
        "toEqual",
      ],
      [
        "writer-runtime_event_loop_closed",
        "host-event-loop",
        "copyTerminalQueue(streaming, successors)",
        "successors",
        "REV-N11 binds successors before restart — runtime_event_loop_closed",
        "toEqual",
      ],
      [
        "writer-runtime_context_window_exhausted",
        "host-event-loop",
        "copyTerminalQueue(streaming, [recoveredMessage, ...queuedSuccessors])",
        "[recoveredMessage, ...queuedSuccessors]",
        "REV-N11 binds successors before restart — runtime_context_window_exhausted",
        "toMatchObject",
      ],
      [
        "terminal-capacity",
        "session-dispatcher",
        "this.retainReassignedStash(name);\n      const stash = this.stashedMessages.get(name)?.filter(isCurrentBootstrapInput) ?? [];",
        "const stash = this.stashedMessages.get(name)?.filter(isCurrentBootstrapInput) ?? [];",
        "REV-N12 rechecks the terminal owner after waiting for capacity",
        "toHaveBeenCalled",
      ],
      [
        "terminal-credential",
        "session-dispatcher",
        "this.retainReassignedStash(sessionName);\n    const stashed = this.stashedMessages.get(sessionName)?.filter(isCurrentBootstrapInput);",
        "const stashed = this.stashedMessages.get(sessionName)?.filter(isCurrentBootstrapInput);",
        "REV-N12 rechecks the terminal owner after waiting for credential",
        "toHaveBeenCalled",
      ],
      [
        "credential-owner",
        "session-launcher",
        "bindQueueOwner(streamingSession, streamingSession.pendingMessages);",
        "",
        "keeps the message, tells the chat once with the outage",
        "toEqual",
      ],
      [
        "reassigned-fold",
        "work-pause",
        "part.queueOwner || !carrier.queueOwner ? part : { ...part, queueOwner: carrier.queueOwner }",
        "part",
        "REV-B2 a late executor change converts each claimed part just once",
        "toEqual",
      ],
      [
        "terminal-owner",
        "host-event-loop",
        "return bindQueueOwner(streaming, copies);",
        "return copies;",
        "REV-B1 terminal successor keeps the launch owner — restart",
        "toEqual",
      ],
      [
        "reassigned-pause-storage",
        "work-pause",
        "const binding = opts.binding ?? prompt[releasedInput];",
        "const binding = undefined;",
        "REV-B2 rechecks a transferred pause — published — return",
        "toEqual",
      ],
      [
        "reassigned-pause-executor",
        "work-pause",
        "executor?.id === owner.executorId",
        "true",
        "REV-B2 rechecks a transferred pause — boot — return",
        "toHaveBeenCalled",
      ],
      [
        "reassigned-record",
        "work-pause",
        "VALUES (?,?,?,?,?,'recorded',0)",
        "VALUES (?,?,?,?,?,'waiting',1)",
        "REV-N2 never releases retained task input — allowed",
        "toEqual",
      ],
      [
        "reassigned-fallback",
        "work-pause",
        "if (stopping) {",
        "if (false) {",
        "REV-N2 keeps one private input through two cold restarts — snapshot write failure",
        "toEqual",
      ],
      [
        "reassigned-stash",
        "session-dispatcher",
        "if (retainChangedOwner(message, true)) return;",
        "",
        "REV-N2 keeps one private input through two cold restarts — stash capture",
        "toBeNull",
      ],
      [
        "reassigned-publication",
        "daemon-restart-resume",
        "retainReassignedSnapshot(restartEpoch, sessionKey, snapshot.metadata)",
        "false",
        "REV-B2 fences the prepared fallback when its configured executor returns — before publication",
        "toHaveLength",
      ],
      [
        "live-agent-stash",
        "session-dispatcher",
        "this.retainReassignedQueue(live);",
        "stashPendingRuntimeMessages(sessionName, live, this.stashedMessages);",
        "REV-N2 preserves an unattempted successor across agent reassignment — live",
        "toContain",
      ],
      [
        "snapshot-reassigned-input",
        "session-dispatcher",
        "owedRestartAtoms(sessionKey, unattempted),",
        "[],",
        "REV-N2 preserves an unattempted successor across agent reassignment — snapshot",
        "toHaveLength",
      ],
      [
        "snapshot-returned-agent",
        "session-dispatcher",
        "executor?.id !== session.agentId",
        "false",
        "REV-N1 fences the old fallback when its configured agent returns",
        "toBeNull",
      ],
      [
        "snapshot-persisted-agent",
        "session-launcher",
        "sessionAgentId: session.agentId,",
        "sessionAgentId: agent.id,",
        "REV-N1 snapshots a fallback executor while the persisted agent is unchanged",
        "toBeTrue",
      ],
      [
        "snapshot-binding",
        "session-launcher",
        "sessionCreatedAt: session.createdAt,",
        "",
        "REV-N1 snapshots a fallback executor while the persisted agent is unchanged",
        "toBeTrue",
      ],
      [
        "snapshot-reassigned-agent",
        "session-dispatcher",
        "liveOwner.agentId !== session.sessionAgentId ||",
        "",
        "SEC-N25 replacement excludes the old live snapshot — agent",
        "toBeNull",
      ],
      [
        "snapshot-deleted-owner",
        "session-dispatcher",
        "const liveOwner = getSession(session.sessionKey);",
        "const liveOwner = getSession(session.sessionKey) ?? { ...getSessionByName(sessionName), createdAt: session.sessionCreatedAt };",
        "SEC-N25 replacement excludes the old live snapshot — replacement",
        "toBeNull",
      ],
      [
        "snapshot-retry-owner",
        "session-dispatcher",
        "for (const owner of snapshot.retryOwners) owner.capacityRetrySnapshotSaved = true;",
        "const other = this.streamingSessions.get(snapshot.sessionName); if (other) other.capacityRetrySnapshotSaved = true;",
        "REV-N3 only the retry owner gets the saved flag — foreign",
        "toBeTrue",
      ],
      [
        "snapshot-retry-idle",
        "session-dispatcher",
        "snapshot.retryOwners.push(session);",
        "snapshot.retryOwners.push(this.streamingSessions.get(snapshot.sessionName) ?? session);",
        "REV-N3 only the retry owner gets the saved flag — idle",
        "toBeTrue",
      ],
      [
        "snapshot-renamed-metadata",
        "session-dispatcher",
        'const snapshot = queuedOwner(sessionName, message, "renamedLive");',
        'const snapshot = queuedOwner(sessionName, message, "renamedLive"); if (snapshot) snapshot.metadata.currentTurnPendingIds = session.currentTurnPendingIds;',
        "SEC-N26 live rename retains each prepared input exactly once — reverse",
        "toEqual",
      ],
      [
        "snapshot-launch-generation",
        "session-dispatcher",
        "liveOwner.createdAt !== session.sessionCreatedAt ||",
        "",
        "SEC-N25 replacement excludes the old live snapshot — recreate",
        "toBeNull",
      ],
      [
        "snapshot-prepared-copy",
        "session-dispatcher",
        "pendingMessages.filter((atom) => atom.clientMessageId)",
        "[]",
        "SEC-N26 live rename retains each prepared input exactly once — idle",
        "toEqual",
      ],
      [
        "confirmed-replan",
        "session-dispatcher",
        "wasRestartEpochConfirmed(sessionKey, pendingId, restartResume.restartEpoch) ||",
        "",
        "SEC-N24 snapshot without an attempt after terminal confirmation — refused",
        "toBeNull",
      ],
      [
        "part-target",
        "work-pause",
        "target.sessionKey !== key || (createdAt !== undefined && target.createdAt !== createdAt)",
        "false",
        "SEC-N27 a renamed paused group",
        "toEqual",
      ],
      [
        "part-bound",
        "work-pause",
        "renamed && isBoundToSessionName(prompt)",
        "false",
        "SEC-N27 a renamed paused group",
        "toEqual",
      ],
      ["part-supplement", "work-pause", "part.retainedSupplement ||", "", "SEC-N27 a renamed paused group", "toEqual"],
      [
        "confirmed-snapshot",
        "work-pause",
        "wasRestartEpochConfirmed(key, id, epoch) ||",
        "",
        "SEC-N24 snapshot without an attempt after terminal confirmation — refused",
        "toEqual",
      ],
      [
        "credential-fold",
        "session-dispatcher",
        "restoredInputs.has(message) && !message.restartReceipt &&",
        "restoredInputs.has(message) &&",
        "SEC-N23 an already folded credential carrier",
        "toEqual",
      ],
      [
        "published-rename",
        "prompt-subscription",
        "(atom.credentialDeadline !== undefined || (!atom.bootstrapInput && !atom.retainedSupplement))",
        "atom.credentialDeadline !== undefined",
        "CONC-B2 pause after publication — published reused repair",
        "toHaveBeenCalled",
      ],
      [
        "published-ordinary",
        "work-pause",
        "if (atom.credentialDeadline === undefined && !atom.restartReceipt) {",
        "if (atom.credentialDeadline === undefined && !atom.restartReceipt) { continue;",
        "CONC-B1 pause after publication — published repair",
        "toHaveBeenCalled",
      ],
      [
        "published-consumed",
        "work-pause",
        "restartLedgerDelivered({ sessionKey: key, restartEpoch: epoch, pendingId: id })",
        "false",
        "CONC-B1 transfers only the owed part",
        "toEqual",
      ],
      [
        "published-redelivery",
        "session-dispatcher",
        "transferred.has(pendingId) ||",
        "",
        "CONC-B1 pause after publication — published repair",
        "toBeNull",
      ],
      [
        "published-queued",
        "delivery-queue",
        "dbRestartHeldInputClaimed({ epoch: message.restartEpoch, key, id })",
        "false",
        "CONC-B1 transfers only the owed part",
        "toBe",
      ],
      [
        "owned-stash",
        "session-dispatcher",
        "owedRestartAtoms(snapshot.sessionKey, owned)",
        'owedRestartAtoms("agent:main:other", owned)',
        "COR-N13 filters the renamed stash",
        "toEqual",
      ],
      [
        "owned-before-dedup",
        "delivery-queue",
        "withoutRepeatedRestartInputs(owned)",
        "withoutRepeatedRestartInputs(stashed)",
        "COR-N13 partitions a foreign duplicate",
        'Received: "foreign"',
      ],
      [
        "credential-not-ledger",
        "session-dispatcher",
        "if (!binding?.dependency && !message.restartReceipt) {",
        "if (!binding?.dependency) {",
        "COR-N2 checks restart ownership — inherited",
        "toBeFalse",
      ],
      [
        "renamed-live",
        "session-dispatcher",
        "const liveOwner = getSession(session.sessionKey);",
        "const liveOwner = undefined;",
        "SEC-N22 paused restart follows a still valid owner after live ACK — reuse",
        'Received: "missing owner"',
      ],
      [
        "host-mark",
        "host-event-loop",
        "markUnhandedAfterFailure(streaming, stash);",
        "",
        "SEC-N18 occupied recovery slot — boot queued",
        'Received: "host unmarked"',
      ],
      [
        "host-generation",
        "host-event-loop",
        "if (!prompt || !atom.unhandedAfterFailure) continue;",
        "if (!prompt || atom.unhandedAfterFailure) continue;",
        "SEC-N18 occupied recovery slot — boot missing target",
        'Received: "host unbound"',
      ],
      [
        "snapshot-generation",
        "work-pause",
        "atom.restartTarget?.createdAt,",
        "undefined,",
        "SEC-N18 paused boot keeps the saved generation",
        "toEqual",
      ],
      [
        "snapshot-key",
        "work-pause",
        "if (atom.restartTarget && atom.restartTarget.sessionKey !== key) {",
        "if (false) {",
        "SEC-N18 paused boot keeps the saved generation",
        "toEqual",
      ],
      [
        "before-clear",
        "delivery-queue",
        "markUnhandedAfterFailure(session, deliverable);",
        "",
        "SEC-N18 occupied recovery slot — trace blocked",
        'Received: "B=recorded->recorded bodies=held-original"',
      ],
      [
        "snapshot-stash",
        "work-pause",
        "current ? handedOff !== false : stashedAttempted(atom)",
        "current ? handedOff !== false : !!atom.clientMessageId",
        "SEC-N18 occupied recovery slot — boot prepared",
        'Received: "B=recorded->recorded bodies=held-original"',
      ],
      [
        "clear-on-pull",
        "delivery-queue",
        "delete message.unhandedAfterFailure;",
        "",
        "SEC-N18 failed group evidence",
        "toBeUndefined",
      ],
      [
        "only-current",
        "host-session",
        " && atom.pendingId && current.has(atom.pendingId)",
        "",
        "SEC-N18 failed group evidence",
        'Received: "marked=prior,prepared"',
      ],
      [
        "explicit-handoff",
        "host-session",
        "session.currentTurnHandedOff === false && atom.pendingId",
        "atom.pendingId",
        "SEC-N18 failed group evidence",
        'Received: "marked=prepared"',
      ],
      [
        "attempt-fences",
        "host-session",
        " || atom.replay || atom.yieldedRequest || atom.restartReceipt?.committed",
        "",
        "SEC-N18 failed group evidence",
        'Received: "marked=replay,yielded,committed"',
      ],
      [
        "prepared-attempt",
        "work-pause",
        " && !message.unhandedAfterFailure",
        "",
        "SEC-N13 separates failed preparation from an unrelated client ID — control",
        'Received: "attempts=recorded,recorded"',
      ],
      [
        "attempted-sibling",
        "session-dispatcher",
        "batch.messages, batch.attempted, batch.createdAt",
        "batch.messages, undefined, batch.createdAt",
        "SEC-N13 separates failed preparation from an unrelated client ID — retry",
        'Received: "attempts=waiting,waiting"',
      ],
      [
        "unhanded-successor",
        "session-dispatcher",
        "m.unhandedAfterFailure || ",
        "",
        "SEC-N13 compatible inputs after ACK — restored first — second preparation",
        'Received: "successor pulls=1 bodies=held-original waiting=0"',
      ],
      [
        "interrupt-preparing",
        "delivery-queue",
        " || hasPendingRestartReceipt(message)",
        "",
        "CONC-N1 failed claim keeps the preparing input ahead of a fresh interrupt",
        'Received: "claim failure: interrupt, kept=1"',
      ],
      [
        "interrupt-unacknowledged",
        "delivery-queue",
        "if (!session.currentTurnProviderAcknowledged && hasPendingRestartReceipt(firstEligible)) return null;",
        "",
        "CONC-N1 interrupt across restart receipts — unacknowledged",
        'Received: "interrupt selection=next"',
      ],
      [
        "steering-receipt",
        "delivery-queue",
        "hasPendingRestartReceipt(message) ||",
        "",
        "SEC-N13 compatible inputs after ACK — restored first — paused",
        "toEqual",
      ],
      [
        "queue-atomic",
        "session-dispatcher",
        "getDb().transaction(transferQueues).immediate()",
        "transferQueues()",
        "B11 second paused input rolls back the whole batch — queue — claim",
        "toEqual",
      ],
      [
        "deferred-atomic",
        "session-dispatcher",
        "getDb().transaction(transferQueues).immediate()",
        "transferQueues()",
        "B11 second paused input rolls back the whole batch — deferred — claim",
        "toEqual",
      ],
      [
        "generator-atomic",
        "delivery-queue",
        "getDb().transaction(filter).deferred()",
        "filter()",
        "B11 mixed queue preserves ordinary inputs on rollback — handoff",
        "toEqual",
      ],
      [
        "host-stash",
        "session-dispatcher",
        "this.holdPausedRecovery(sessionName, prompt, key) || ",
        "",
        "SEC-N13 host recovers through an active pause after ACK — claim",
        "toEqual",
      ],
      [
        "host-retry",
        "session-dispatcher",
        "this.failedSuccessorTransfers.add({ key, messages, createdAt, attempted });",
        "",
        "SEC-N13 host recovers through an active pause after ACK — insert",
        "toEqual",
      ],
      [
        "release-retry",
        "prompt-subscription",
        "this.options.retryPausedSuccessors?.();",
        "",
        "SEC-N13 host recovers through an active pause after ACK — claim",
        "toEqual",
      ],
      [
        "epoch-pending",
        "session-dispatcher",
        "message.restartReceipt = prior ?? {",
        "message.restartReceipt = {",
        "SEC-N16 claims the original pending receipt across epochs — generator",
        "toEqual",
      ],
      [
        "epoch-spent",
        "session-dispatcher",
        " || dbRestartHeldInputClaimed(prior)",
        "",
        "SEC-N16 keeps one owner across epochs — preparation — before — refreshed",
        "toEqual",
      ],
      [
        "epoch-pause",
        "work-pause",
        "if (!atom.restartReceipt || atom.restartReceipt.committed) atom.restartReceipt = { epoch, key, id };",
        "atom.restartReceipt = { epoch, key, id };",
        "SEC-N16 claims the original pending receipt across epochs — pause",
        "toEqual",
      ],
      [
        "epoch-committed",
        "session-dispatcher",
        "message.restartReceipt?.committed ? undefined : message.restartReceipt",
        "message.restartReceipt",
        "SEC-N16 claims the original pending receipt across epochs — committed",
        "toEqual",
      ],
      [
        "pause-precheck",
        "work-pause",
        "if (!blockingPause(key, atom.launchPrompt ?? { prompt: atom.message.content })) return false;",
        "",
        "SEC-N15 skips a write transaction",
        "toHaveBeenCalledTimes",
      ],
      [
        "broker-abandon",
        "session-launcher",
        'if (runtimeCredentialAttempt?.authMethod === "model-broker") {',
        "if (false) {",
        "SEC-N15 keeps failed broker reporting",
        "toBe",
      ],
      [
        "restart-prepare-attempt",
        "work-pause",
        "attempted = receipt.attempted ?? attempted;",
        "",
        "B11 owner pauses while launch prepares a restart — prepared",
        "toEqual",
      ],
      [
        "restart-prepare-retry",
        "session-launcher",
        "|| err instanceof PendingRestartTransfer",
        "",
        "B11 owner pauses while launch prepares a restart — claim",
        "toHaveBeenCalledTimes",
      ],
      [
        "restart-stop",
        "bot",
        "this.promptSubscription.retryPendingRestarts(true);",
        "",
        "SEC-N14 recovers a paused restart without transport replay — stop — claim",
        "toHaveBeenCalledTimes",
      ],
      [
        "restart-boot",
        "bot",
        "this.promptSubscription.recoverPendingRestarts();",
        "",
        "SEC-N14 recovers a paused restart without transport replay — boot — insert",
        "toEqual",
      ],
      [
        "restart-group",
        "prompt-subscription",
        "const group = this.pendingRestarts.get(identity);",
        "const group = undefined;",
        "SEC-N12 groups failed deliveries",
        "toHaveBeenCalledTimes",
      ],
      [
        "restart-progress",
        "prompt-subscription",
        "msg.working();\n          } catch (progressError)",
        "void msg;\n          } catch (progressError)",
        "SEC-N12 groups failed deliveries",
        "toHaveBeenCalledTimes",
      ],
      [
        "paused-atomic",
        "work-pause",
        'return getDb()\n    .transaction(() => transferAtom(key, atom, attempted, "blocked"))\n    .immediate();',
        'return transferAtom(key, atom, attempted, "blocked");',
        "SEC-N13 paused generator rollback — intake — insert",
        "toEqual",
      ],
      [
        "restart-replay",
        "delivery-queue",
        'session.durableTurnPreparationFailed = true;\n      settlePromptTransform(sessionName, transform, "release", "restart ownership check failed");',
        'settlePromptTransform(sessionName, transform, "release", "restart ownership check failed");',
        "SEC-N13 paused generator rollback — intake — claim",
        "toBeTrue",
      ],
      [
        "restart-release",
        "delivery-queue",
        'settlePromptTransform(sessionName, transform, "release", "restart ownership check failed");',
        "",
        "SEC-N13 paused generator rollback — handoff — insert",
        "toHaveBeenCalledTimes",
      ],
      [
        "paused-retry",
        "prompt-subscription",
        "pending.retry();",
        "",
        "B11 durable pause retry — insert — stable",
        "toHaveBeenCalledTimes",
      ],
      [
        "paused-prepared",
        "work-pause",
        "current ? handedOff !== false : stashedAttempted(atom)",
        "!!atom.clientMessageId",
        "B11 client id after publication — prepared",
        "toEqual",
      ],
      [
        "paused-frozen",
        "work-pause",
        "snapshot.sessionName !== session.name && isBoundToSessionName(atom.launchPrompt)",
        "false",
        "B11 client id after publication — prepared",
        "toEqual",
      ],
      [
        "paused-key",
        "work-pause",
        "atom.restartTarget?.sessionKey !== key ||",
        "!atom.restartTarget ||",
        "B11 client id after publication — prepared",
        "toEqual",
      ],
      [
        "paused-generation",
        "work-pause",
        "atom.restartTarget.createdAt !== session.created_at ||",
        "",
        "B11 client id after publication — prepared",
        "toEqual",
      ],
      [
        "paused-claim",
        "work-pause",
        "if (!atom.restartReceipt || atom.restartReceipt.committed) atom.restartReceipt = { epoch, key, id };",
        "",
        "B11 client id after publication — prepared",
        "toEqual",
      ],
      [
        "expiry-claim",
        "session-dispatcher",
        "dbTryClaimRestartHeldInput(m.restartReceipt)",
        "false",
        "COR-N3 retries a failed expiry claim",
        "toEqual",
      ],
      [
        "immediate-generation",
        "session-launcher",
        "scheduleWorkSuccessors(dbSessionKey, successors, undefined, session.createdAt);",
        "scheduleWorkSuccessors(dbSessionKey, successors);",
        "COR-N1 keeps the original generation on immediate successor transfer",
        "toEqual",
      ],
      [
        "successor-claim",
        "work-pause",
        "if (!dbTryClaimRestartHeldInput(receipt)) return true;",
        "",
        "SEC-N9 divergent restart copies through final ACK — successor",
        "toEqual",
      ],
      [
        "restart-receipt-key",
        "work-pause",
        "receipt.key !== key || receipt.id !== atom.pendingId",
        "receipt.id !== atom.pendingId",
        "COR-N2 refuses a mismatched restart receipt",
        "toThrow",
      ],
      [
        "restart-receipt-id",
        "work-pause",
        "receipt.key !== key || receipt.id !== atom.pendingId",
        "receipt.key !== key",
        "COR-N2 refuses a mismatched restart receipt",
        "toThrow",
      ],
      [
        "restart-forget",
        "prompt-subscription",
        "this.pendingRestarts.delete(identity);",
        "",
        "SEC-N12 groups failed deliveries",
        "toBe",
      ],
      [
        "restart-ack",
        "prompt-subscription",
        'msg.ack();\n        } catch (error) {\n          log.warn("Failed to acknowledge committed restart transfer"',
        'msg.working();\n        } catch (error) {\n          log.warn("Failed to acknowledge committed restart transfer"',
        "SEC-N12 groups failed deliveries",
        "toHaveBeenCalledTimes",
      ],
      [
        "paused-abandonment",
        "session-launcher",
        "await abandonOrDefer(staleTask",
        "await abandonRuntimeStartAttempt(runtimeCredentialAttempt, staleTask",
        "COR-N5 reconciles abandonment",
        "toEqual",
      ],
      [
        "abandon-reason",
        "session-dispatcher",
        'metadata: { phase: "runtime.start", error: reason }',
        'metadata: { phase: "runtime.start" }',
        "COR-N5 reconciles abandonment",
        "toEqual",
      ],
      [
        "expiry-atomic",
        "session-dispatcher",
        "getDb()\n          .transaction(() => expired.filter(claim))\n          .immediate()",
        "expired.filter(claim)",
        "COR-N4 isolates a persistently failing expiry",
        "toEqual",
      ],
      [
        "expiry-isolate",
        "session-dispatcher",
        "this.unsettledExpiries.has(batch) && expired.length > 1",
        "false",
        "COR-N4 isolates a persistently failing expiry",
        "toEqual",
      ],
      [
        "restart-identity",
        "delivery-queue",
        "if (seen.has(identity)) return false;",
        "",
        "COR-N2 checks restart ownership — inherited",
        "toEqual",
      ],
      [
        "restart-spent",
        "delivery-queue",
        "|| heldOrSettled(message))",
        "|| holdPausedAtom(session.sessionKey, message))",
        "COR-N2 checks restart ownership — spent",
        "toEqual",
      ],
      [
        "restart-spent-late",
        "delivery-queue",
        "|| heldOrSettled(message),",
        "|| holdPausedAtom(session.sessionKey, message),",
        "COR-N2 checks restart ownership — handoff",
        "toEqual",
      ],
      [
        "restart-claim-release",
        "delivery-queue",
        'settlePromptTransform(sessionName, promptTransform, "release", "restart claim failed");',
        "",
        "COR-N3 retains the cohort",
        "toHaveBeenCalledTimes",
      ],
      [
        "held-successor",
        "session-dispatcher",
        "Array.from(this.failedSuccessorTransfers).some(",
        "false && Array.from(this.failedSuccessorTransfers).some(",
        "SEC-N9 divergent restart copies through final ACK — rollback",
        "toHaveLength",
      ],
      [
        "attempt-cleanup",
        "session-launcher",
        "options.deferAbandonment?.(attemptId, errorMessage);",
        "throw error;",
        "COR-N10 rolls back a failed successor transfer — abandon",
        "toBeInstanceOf",
      ],
      [
        "attempt-retry",
        "session-dispatcher",
        "this.pendingAbandonments.set(id, reason)",
        "undefined",
        "COR-N10 rolls back a failed successor transfer — both",
        "toEqual",
      ],
      [
        "expiry-retry",
        "session-dispatcher",
        "this.unsettledExpiries.add(batch);",
        "",
        "COR-N3 retries a failed expiry claim",
        "toEqual",
      ],
      [
        "paused-wake",
        "work-pause",
        "if (transferPausedRestartInputs(wake.restartEpoch, key)) return true;",
        "",
        "B11 pause after publication — intake — offset -1 ms",
        "toEqual",
      ],
      [
        "live-expiry-planned",
        "session-dispatcher",
        "\n          ? this.readyForTransfer(sessionName, daemonRestartMessages)",
        " ? daemonRestartMessages",
        "live restore at planning deadline — planned — offset 0 ms",
        "toEqual",
      ],
      [
        "live-expiry-deferred",
        "session-dispatcher",
        "\n      ? this.readyForTransfer(sessionName, daemonRestartMessages)",
        " ? daemonRestartMessages",
        "live restore at planning deadline — deferred — offset 0 ms",
        "toEqual",
      ],
      [
        "sibling-guard",
        "session-dispatcher",
        "if (savedName && savedName !== sessionName)",
        "if (false)",
        "B11 routes a saved input after rename — published — reuse — pending_only",
        "toEqual",
      ],
      [
        "expiry-pause",
        "session-dispatcher",
        "return !pauses.get(key);",
        "return true;",
        "SEC-N6 rechecks the pause at first pull after name reuse — original",
        "toEqual",
      ],
      [
        "redirect-unbound",
        "session-dispatcher",
        "if (savedName && savedName !== sessionName)",
        "if (target && savedName && savedName !== sessionName)",
        "B11 routes a saved input after rename — published — reuse — pending_only",
        "toEqual",
      ],
      [
        "redirect-frozen",
        "session-dispatcher",
        '          "invalid" in\n            resolveRetainedStartTarget({\n              sessionName: savedName,\n              sessionKey,\n              sessionCreatedAt: target.createdAt,\n              prompt: message.launchPrompt,\n            })',
        "          false",
        "B11 routes a saved input after rename — published — reuse — pending_only",
        "toEqual",
      ],
      [
        "expiry-pause-owner",
        "session-dispatcher",
        "const key = owner?.sessionKey ?? sessionKeyForWork(name);",
        "const key = sessionKeyForWork(name);",
        "SEC-N6 rechecks the pause at first pull after name reuse — original",
        "toEqual",
      ],
      [
        "busy-reschedule",
        "credential-wait",
        'this.schedule(sessionName, state);\n          return "waiting" as const;',
        'return "waiting" as const;',
        "COR-B1 schedules another timer",
        "toHaveLength",
      ],
      [
        "pause-deadline",
        "session-dispatcher",
        "message.credentialDeadline <= (this.options.now?.() ?? Date.now()) &&\n            !isWorkPaused(sessionKey)",
        "message.credentialDeadline <= (this.options.now?.() ?? Date.now())",
        "COR-B2 restart beyond deadline with owner pause — true",
        "toEqual",
      ],
      [
        "restore-generation",
        "session-dispatcher",
        "current?.createdAt !== target.createdAt ||",
        "!current ||",
        "B11 rejects a stale input target inside a current snapshot",
        "toBeNull",
      ],
      [
        "arrival-expiry",
        "session-dispatcher",
        "beforeStashPull: () => this.expireBeforeTransfer(sessionName),",
        "",
        "arrival beats credential timer — offset 0 ms",
        "toEqual",
      ],
      [
        "busy-expiry",
        "session-dispatcher",
        "this.expireBeforeTransfer(name, notifiedChats);",
        "",
        "expires before the busy transfer if the first prune crosses the deadline",
        "toHaveLength",
      ],
      [
        "wake-route",
        "prompt-subscription",
        "if (wake?.sessionKey && !wake.noticeOnly)",
        "if (false)",
        "B11 routes a saved input after rename — published — reuse — continue",
        "toEqual",
      ],

      [
        "move-since",
        "session-dispatcher",
        "this.credentialWaiter.arm(to, selection, since);",
        "this.credentialWaiter.arm(to, selection);",
        "original deadline after a move — empty",
        "toEqual",
      ],
      [
        "earliest-since",
        "credential-wait",
        "Math.min(existing.since, since)",
        "existing.since",
        "original deadline after a move — occupied",
        "toEqual",
      ],
      [
        "restart-owner",
        "prompt-subscription",
        "!prompt._daemonRestartResume && !isSqliteCapacityError(error)",
        "!isSqliteCapacityError(error)",
        "planning refusal has one owner — restart",
        "toHaveLength",
      ],
      [
        "storage-owner",
        "prompt-subscription",
        "!prompt._daemonRestartResume && !isSqliteCapacityError(error)",
        "!prompt._daemonRestartResume",
        "planning refusal has one owner — storage",
        "toHaveLength",
      ],
      [
        "normal-owner",
        "prompt-subscription",
        "error instanceof RuntimePlanningFailure &&",
        "error instanceof RecoveryTargetChanged &&",
        "planning refusal has one owner — ordinary",
        "toHaveLength",
      ],
      [
        "transport-generation",
        "session-dispatcher",
        "this.reconcileTransportStash(sessionName);",
        "",
        "transport backoff keeps each accepted input with its generation — reuse",
        "toEqual",
      ],
      [
        "busy-transfer",
        "session-dispatcher",
        "this.transferToLive(name, live, notifiedChats);",
        "return;",
        "moved input keeps a consumer — live",
        "toHaveLength",
      ],
      [
        "busy-wake",
        "session-dispatcher",
        "this.wakeStreamingSessionIfDeliverable(name);",
        "",
        "moved input keeps a consumer — live",
        "toBeNull",
      ],
      [
        "snapshot-target",
        "session-dispatcher",
        "const resolved = this.resolveStashedName(name, message);",
        "const resolved = name;",
        "stopped waiter restores only the saved generation — reuse",
        "toEqual",
      ],
      ["bot-boot", "bot", "releaseDebounce();", "", "stages live bot input before ACK", "toEqual"],
      [
        "bot-defer",
        "bot",
        ": prompt, supplement, defer),",
        ": prompt, supplement),",
        "stages live bot input before ACK",
        "toHaveBeenCalled",
      ],
      [
        "accept",
        "prompt-subscription",
        "            this.acceptPrompt(sessionName, msg);",
        "",
        "debounce — timer before boot",
        "toHaveBeenCalledTimes",
      ],
      [
        "reject",
        "prompt-subscription",
        "await this.rejectPrompt(sessionName, saved, msg, key, error, presence, true);",
        "",
        "debounce — capacity",
        "toHaveLength",
      ],
      ["page-wrap", "work-pause", "return drainReleasedWork(run, lane);", "return;", "reaches release 101", "toEqual"],
      ["page-busy", "work-pause", "if (lane?.busy(name)) continue;", "", "reaches release 101", "toEqual"],
      [
        "restart-order",
        "session-dispatcher",
        "of this.capacityBlockedRestarts) {",
        "of [...this.capacityBlockedRestarts].reverse()) {",
        "one background slot, paused=false",
        "toEqual",
      ],
      [
        "restart-pause",
        "session-dispatcher",
        "if (isWorkPaused(sessionKeyForWork(name))) continue;",
        "if (isWorkPaused(sessionKeyForWork(name))) break;",
        "one background slot, paused=true",
        "toEqual",
      ],
      [
        "stage",
        "prompt-subscription",
        "const target = stageDebounce(sessionKeyForWork(sessionName), key, bound);",
        "const target = {sessionKey: sessionKeyForWork(sessionName), createdAt: Date.now()};",
        "debounce — lost host",
        "toEqual",
      ],
      [
        "leader-obsolete",
        "session-dispatcher",
        "retryLeader,\n        onRuntimeRegistered:",
        "onRuntimeRegistered:",
        "successor after the PR read — obsolete",
        "toHaveBeenCalledTimes",
      ],
      [
        "ordinary-auto",
        "start-admission-inbox",
        "...(target ? { sessionCreatedAt: target.createdAt } : {}),",
        "...(target ? { coldStart: true } : {}),",
        "through broker planning — ordinary inbox",
        "toHaveBeenCalled",
      ],
      [
        "ordinary-manual",
        "start-admission-inbox",
        "...(target ? { sessionCreatedAt: target.createdAt } : {}),",
        "...(target ? { coldStart: true } : {}),",
        "through broker planning — ordinary manual",
        "toHaveBeenCalled",
      ],
      [
        "broker-timer",
        "prompt-subscription",
        "batch[recoveryTarget] = target;",
        // The batch may already carry the binding captured at intake.
        "delete batch[recoveryTarget];",
        "through broker planning — timer",
        "toHaveBeenCalled",
      ],
      [
        "broker-inbox",
        "prompt-subscription",
        'if (typeof item.metadata.sessionCreatedAt === "number")',
        "if (false)",
        "through broker planning — inbox",
        "toHaveBeenCalled",
      ],
      [
        "broker-release",
        "prompt-subscription",
        "[recoveryTarget]: { sessionKey, createdAt },",
        "",
        "through broker planning — release",
        "toHaveBeenCalled",
      ],
      [
        "preset",
        "session-dispatcher",
        "error instanceof UnusableAgentModelPresetError",
        "false",
        "through broker planning — preset",
        "toEqual",
      ],
      [
        "defer",
        "prompt-subscription",
        "deferred = true;",
        "deferred = false;",
        "debounce — overlapping boot",
        "toHaveBeenCalled",
      ],
      [
        "admit",
        "prompt-subscription",
        "markDebounceAttempt(receipts, true, sessionName);",
        "",
        "debounce — overlapping boot",
        "toHaveBeenCalled",
      ],
      [
        "boot",
        "debounce-store",
        `: "state='waiting'";`,
        `: "state IN ('waiting','attempting')";`,
        "debounce — timer before boot",
        "waiting",
      ],
      [
        "transfer-owner",
        "prompt-subscription",
        "const saved = deferred",
        "const saved = false",
        "once — boot — inbox first",
        "Received: 2",
      ],
      [
        "transfer-name",
        "debounce-store",
        "if (!ownsWaitingDebounce(receipt, name))",
        "if (false)",
        "once — rename — release first",
        "Received: 2",
      ],
      [
        "recreated",
        "start-admission-resume",
        "session?.createdAt !== envelope.sessionCreatedAt",
        "false",
        "once — recreate — inbox first",
        "main/",
      ],
      [
        "claim-name",
        "start-admission-resume",
        "current.sessionName === (payload?.sessionName ?? envelope.sessionName)",
        "true",
        "once — rename in lane — inbox first",
        "main/",
      ],
      [
        "successor-transfer",
        "session-launcher",
        "scheduleWorkSuccessors(dbSessionKey, successors, undefined, session.createdAt);",
        "",
        "abandons a prepared request if the original name moves",
        "toEqual",
      ],
      [
        "successor-drain",
        "session-launcher",
        "drainPendingStarts(failedTransfer);",
        "",
        "abandons a prepared request if the original name moves",
        "toHaveBeenCalledTimes",
      ],
      [
        "successor-hold",
        "session-launcher",
        "drainPendingStarts(failedTransfer);",
        "drainPendingStarts();",
        "COR-N10 rolls back a failed successor transfer — maintenance",
        "toBe",
      ],
      [
        "successor-retry",
        "session-dispatcher",
        "this.retrySuccessorTransfers();\n    const idleEvicted",
        "const idleEvicted",
        "COR-N10 rolls back a failed successor transfer — maintenance",
        "toBe",
      ],
      [
        "successor-stop",
        "session-dispatcher",
        "this.retrySuccessorTransfers();\n    this.captureCredentialDeadlines();",
        "this.captureCredentialDeadlines();",
        "COR-N10 rolls back a failed successor transfer — shutdown",
        "toBe",
      ],
      [
        "successor-generation",
        "session-dispatcher",
        "batch.messages, batch.attempted, batch.createdAt",
        "batch.messages, batch.attempted",
        "COR-N10 rolls back a failed successor transfer — recreated",
        "toEqual",
      ],
      [
        "order",
        "session-launcher",
        "held.push(message);",
        "held.unshift(message);",
        "native steering — reserve",
        "earlier",
      ],
      [
        "steer",
        "session-dispatcher",
        "await startForPrompt(false);",
        "await startForPrompt(true);",
        "native steering — full",
        "toBe",
      ],
      [
        "reserve",
        "session-dispatcher",
        " && !prompt._daemonRestartResume && !prompt._resumeStashedMessages)",
        ")",
        "refuses inherited slot for _daemonRestartResume",
        "toBe",
      ],
      [
        "background",
        "session-dispatcher",
        "return used < this.getBackgroundStartLimit();",
        "return true;",
        "interactive capacity — arrival during backoff",
        "toEqual",
      ],
      [
        "capacity",
        "session-dispatcher",
        "if (options.deferStashOnCapacity)",
        "if (true)",
        "refuses inherited slot for _resumeStashedMessages",
        "toBe",
      ],
      [
        "blocked",
        "session-dispatcher",
        "this.capacityBlockedRestarts.set(sessionName, options.retryLeader);",
        "",
        "interactive capacity — immediate credential rotation",
        "main",
      ],
      [
        "leader",
        "session-dispatcher",
        "retryLeader,\n        onRuntimeRegistered:",
        "onRuntimeRegistered:",
        "successor after the PR read — expired",
        "toHaveBeenCalledTimes",
      ],
      ["registered", "session-dispatcher", "!registered &&", "", "before registration — registered", "toBe"],
      [
        "retry-once",
        "session-dispatcher",
        "!this.retriedRestartInputs.has(first) &&",
        "",
        "before registration — persistent",
        "toBe",
      ],
      [
        "status-pages",
        "codex-mcp-isolation",
        "retried = true;",
        "retried = false;",
        "single status retry across different pages",
        "page2",
      ],
      [
        "symlink",
        "codex-profile-recovery",
        "import { lstatSync }",
        "import { statSync as lstatSync }",
        "before probing — symlink",
        "toBe",
      ],
      ["empty", "codex-profile-recovery", "file.size > 0 &&", "", "before probing — empty", "toBe"],
      [
        "equal",
        "codex-profile-recovery",
        "Math.floor(file.mtimeMs) > failedAt",
        "Math.floor(file.mtimeMs) >= failedAt",
        "before probing — equal timestamp",
        "toBe",
      ],
      ["unwrap", "session-dispatcher", guard, "", "recovers a real broker planning rejection", "waiting"],
      [
        "unconditional",
        "session-dispatcher",
        guard,
        guard.replace("recoverable && ", ""),
        "preserves the original broker error",
        "RuntimePlanningFailure",
      ],
      ["note", "session-dispatcher", note, "if (prompt._workReceipt) " + note, "debounce — released note", "carrier"],
      ["rename", "session-dispatcher", "this.detachStaleDebounce(sessionName);", "", "debounce — reused name", "later"],
      [
        "timer",
        "prompt-subscription",
        sweep,
        "for (const receipt of [] as string[]) {",
        "debounce — transfer timer",
        "toHaveLength",
      ],
      ["page", "prompt-subscription", "cursor: this.releaseCursor,", "", "reaches release 101", "100"],
      ["generation", "debounce-store", generation, "", "debounce — renamed before flush", "toHaveBeenCalled"],
    ] as const;
    for (const [label, source, before, after, filter, evidence] of cases) {
      const baseDir = (name: string) => (name === "bot" ? join(import.meta.dir, "..") : import.meta.dir);
      const read = (name: string) => Bun.file(join(baseDir(name), name + ".ts")).text();
      const original = await read(source);
      if (original.split(before).length !== 2)
        throw new Error(`Recovery control ${label} needs one match in ${source}.ts for ${JSON.stringify(before)}`);
      const suite = label.startsWith("writer-")
        ? "host-event-loop.reset-failure"
        : label === "busy-reschedule"
          ? "credential-wait"
          : label.startsWith("page")
            ? "prompt-subscription"
            : source.startsWith("codex-")
              ? source
              : "credential-wait-dispatcher";
      const bridge =
        label === "epoch-spent" || label === "renamed-live"
          ? "bot"
          : label === "snapshot-stash"
            ? "daemon-restart-resume"
            : label === "restart-prepare-attempt" || label === "prepared-attempt"
              ? "session-dispatcher"
              : label === "paused-atomic"
                ? "delivery-queue"
                : source === "session-launcher" || (source === "credential-wait" && suite !== "credential-wait")
                  ? "session-dispatcher"
                  : source === "debounce-store" || source === "start-admission-resume" || source === "work-pause"
                    ? "prompt-subscription"
                    : undefined;
      // A pause-store mutation must also reach the consumer under test.
      const bridges =
        label === "cold-restore" || label === "split-target"
          ? ["session-dispatcher"]
          : label === "split-live-target"
            ? ["delivery-queue"]
            : label === "live-receipt"
              ? ["session-dispatcher", "session-launcher"]
              : label.startsWith("reassigned-") && source === "work-pause"
                ? ["session-dispatcher", "prompt-subscription"]
                : source === "host-event-loop"
                  ? ["session-dispatcher", "session-launcher"]
                  : bridge
                    ? [bridge]
                    : [];
      // Mirror just the path under test outside src. All other imports point at the
      // same real modules so spies, error identities and fixture state stay shared.
      const dir = mkdtempSync(join(import.meta.dir, "../../recovery-probe-"));
      const copy = (name: string, text: string) => {
        const linked = text.replace(
          /(from |import\(|import |mock\.module\()"(\.\.?\/[^"]+)"/g,
          (_match, prefix, path) => {
            const absolute = join(baseDir(name), path);
            if (absolute === join(baseDir(source), source + ".js"))
              return prefix + JSON.stringify("./" + source + ".js");
            for (const link of bridges) {
              if (absolute === join(baseDir(link), link + ".js")) return prefix + JSON.stringify("./" + link + ".js");
            }
            return prefix + JSON.stringify(absolute);
          },
        );
        writeFileSync(join(dir, name + ".ts"), linked);
      };
      try {
        for (const link of bridges) copy(link, await read(link));
        copy("case.test", await read(suite + ".test"));
        for (const restored of [false, true]) {
          copy(source, restored ? original : original.replace(before, after));
          check(dir, join(dir, "case.test.ts"), label, filter, evidence, restored);
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
    if (failures.length) throw new AggregateError(failures, "Recovery controls failed");
  }, 600000);
}

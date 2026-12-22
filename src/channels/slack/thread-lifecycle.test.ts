import {
  claimCardEdit,
  deliverCardEdit,
  dueCardRetries,
  isCardEditPending,
  THREAD_CARD_COALESCE_MS,
} from "./thread-card-store.js";
import { THREAD_AUTOCLOSE_CARD_NOTE } from "../../threads/autoclose.js";
import { isThreadCardRefreshHint, refreshSlackThreadCards } from "./thread-lifecycle.js";
import { saveThreadTurnHealth } from "./thread-turn-health-store.js";
import type { SessionQueueLiveSnapshot } from "../../runtime/session-queue-state.js";
import { acceptSlackThreadRoot } from "./thread-root.js";
import { peekLocalInboxItem, recordLocalInboxSystemEvent } from "../../inbox/local-db.js";
import { RuntimePromptSubscription } from "../../runtime/prompt-subscription.js";
import { preserveRejectedRuntimeStart } from "../../runtime/start-admission-inbox.js";
import { nats as promptEvents } from "../../nats.js";
import { spyOn } from "bun:test";
import { threadBootstrapState } from "./thread-bootstrap-state.js";
import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { claimRetainedStart, isRetainedStartClaimed } from "../../runtime/start-admission-resume.js";
import type { SessionQueueLiveResult } from "../../runtime/session-queue-read.js";
import { createRuntimeContext } from "../../runtime/context-registry.js";
import { runWithContext } from "../../cli/context.js";
import { buildRuntimeRequestContext } from "../../runtime/runtime-request-context.js";
import { createContact } from "../../contacts.js";
import { accessActorFromTurn } from "../../access/actor.js";
import { resolveConnectorTurn } from "../../link/connector-turn.js";
import { recordSessionEvent, upsertSessionTurn } from "../../session-trace/session-trace-db.js";
import { heldQuotaNotice, markQuotaHeld } from "../../runtime/credential-episode.js";
import { ensureRuntimeCredentialTables } from "../../runtime/credential-store.js";
import { recordTerminalTurnTrace } from "../../session-trace/runtime-trace.js";
import { markThreadParentReturn } from "./thread-parent-return.js";
import { admitThreadAttention } from "./thread-attention-admission.js";
import { classifyRuntimeSessionStartLane } from "../../runtime/session-pool.js";
import { classifyTurnProvenance } from "../../runtime/turn-provenance.js";
import { createQueuedRuntimeUserMessage } from "../../runtime/delivery-queue.js";
import { buildChannelTurnOrigin, buildSessionRelayTurnOrigin } from "../../runtime/turn-origin.js";
import { bootstrapBinding, recoveryTarget, type RuntimeLaunchPrompt } from "../../runtime/message-types.js";
import type { PublishSessionPromptOptions } from "../../omni/session-stream.js";
import { channelOutboundRequestFingerprint, type ChannelOutboundJob } from "../outbound-stream.js";
import { deleteSession, getOrCreateSession, getSession, listSessionSubscriptions } from "../../router/index.js";
import { dbCreateTrigger, dbGetTrigger, dbListTriggers, dbUpdateTrigger } from "../../triggers/triggers-db.js";
import { dbDeleteTrigger } from "../../triggers/triggers-db.js";
import {
  markTriggersRefreshPending,
  readTriggersRefreshPending,
  triggersRefreshPending,
} from "../../triggers/refresh-intent.js";
import { runGhFollowMaintenance } from "../../hooks/gh-follow-sweep.js";
import { answerDecisionRecord, askDecisionRecord } from "../../decisions/store.js";
import { formatDecisionChoice } from "../../decisions/question.js";
import { dbCreateAgent } from "../../router/router-db.js";
import { dbGetChat, dbSetSetting, dbUpsertChat, getDb } from "../../router/router-db.js";
import { INBOX_THREAD_NOTICES_SETTING } from "../../session-inbox/policy.js";
import { listInboxItems } from "../../session-inbox/store.js";
import {
  CHANNEL_OUTBOUND_RECEIPT_RETENTION_MS,
  claimChannelOutboundReceipt,
  pruneExpiredChannelOutboundReceipts,
  recordChannelOutboundFinalFailure,
  recordChannelOutboundSent,
  releaseChannelOutboundReceiptClaimAsFinal,
} from "../outbound-receipts.js";
import {
  decideThreadCompletionDelivery,
  getThreadCompletionDelivery,
  markThreadCompletionHandedOff,
  prepareThreadCompletion,
  settleThreadCompletionDelivery,
  THREAD_COMPLETION_HELD_AFTER_MS,
} from "./thread-completion-delivery.js";
import {
  markChannelOutboundPublishJobPublished,
  prunePublishedChannelOutboundPublishJobs,
  saveChannelOutboundPublishJob,
} from "../outbound-publish-outbox.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../../test/ravi-state.js";
import {
  buildCompletionForAskingChat,
  closeSlackThread,
  closeSlackThreadRecord,
  COMPLETION_MAX_BYTES,
  deliverSlackThreadParentReturn,
  readSlackThreadCompletionDelivery,
  reconcileThreadCompletionDeliveries,
  finalizeSlackThreadCreation,
  listSlackThreadsForSession,
  registerSlackThreadInboundLifecycle,
  reportSlackThreadProgress,
  sendSlackThreadMessage,
  slackThreadTitle,
  summarizeSlackThreadRuntime,
  reconcileSlackThreadLifecycle,
  SLACK_THREAD_ERROR_CODES,
  slackThreadError,
  THREAD_SEND_DEFAULT_DELIVERY_BARRIER,
  updateReopenedSlackThreadCard,
  updateSlackThreadCard,
} from "./thread-lifecycle.js";
import { reopenThreadsForDeliveredInstructions } from "./thread-instruction-delivery.js";
import { THREAD_STALE_AFTER_MS } from "../../sessions/thread-reuse.js";
import type { DeliveryBarrier, DeliveryBarrierSource } from "../../delivery-barriers.js";
import {
  claimSlackThreadCreation,
  completeSlackThreadCreation,
  closeSlackThreadLifecycle,
  registerInboundSlackThread,
  reopenSlackThreadLifecycle,
  createSlackThreadLifecycle,
  findSlackThreadLifecycleByChildSession,
  findSlackThreadLifecycleByChildRef,
  getSlackThreadLifecycle,
  markSlackThreadRootDelivered,
  parseSlackThreadOrigin,
} from "./thread-lifecycle-store.js";
import { decodeLiteralLineBreaks } from "./thread-text.js";
import { reviewThreadKey } from "../../handoffs/review-dispatch.js";
import { slackReviewThreadStart, slackThreadRequestIdForKey } from "./thread-request-identity.js";
import { Gateway } from "../../gateway.js";

let stateDir: string | null = null;

beforeEach(async () => {
  stateDir = await createIsolatedRaviState("ravi-slack-thread-lifecycle-");
});

afterEach(async () => {
  await cleanupIsolatedRaviState(stateDir);
  stateDir = null;
});

describe("Slack thread lifecycle", () => {
  it("only considers a channel bootstrap for held review admission, even with copied lifecycle metadata", async () => {
    const fixture = seedPendingCreation({});
    const prompts: RuntimeLaunchPrompt[] = [];
    await finalizeSlackThreadCreation(fixture.requestId, {
      publishPrompt: mock(async (_session: string, payload: Record<string, unknown>) => {
        prompts.push(payload as unknown as RuntimeLaunchPrompt);
      }),
      publishEvent: mock(async () => {}),
    });
    expect(prompts).toHaveLength(1);
    const queued = createQueuedRuntimeUserMessage(prompts[0]!).launchPrompt!;
    expect(slackReviewThreadStart(queued)).toMatchObject({ requestId: fixture.requestId });
    for (const origin of [
      undefined,
      buildSessionRelayTurnOrigin("execute", { agentId: "main" }),
      buildChannelTurnOrigin("session.return", { type: "agent", id: "main" }),
    ]) {
      expect(slackReviewThreadStart({ ...queued, _turnOrigin: origin })).toBeUndefined();
    }
    expect(
      slackReviewThreadStart({
        ...queued,
        _slackThreadLifecycle: { ...queued._slackThreadLifecycle!, eventType: "thread.returned" },
      }),
    ).toBeUndefined();
  });

  it("preserves the verified human requester through durable thread bootstrap into Bases authority", async () => {
    const agent = { id: "ravi", cwd: "/tmp/ravi" };
    dbCreateAgent(agent);
    getOrCreateSession("ravi-parent", agent.id, agent.cwd, { name: "ravi-parent", chatType: "channel" });
    const contact = createContact({ phone: "5511900000099", name: "Human requester" });
    const rootChat = dbUpsertChat({
      channel: "slack",
      instanceId: "slack-instance-1",
      platformChatId: "C123",
      chatType: "channel",
    });
    const humanPrompt: RuntimeLaunchPrompt = {
      prompt: "List the project bases in a work thread",
      source: {
        channel: "slack",
        accountId: "ravi-slack",
        instanceId: "slack-instance-1",
        chatId: "C123",
        canonicalChatId: rootChat.id,
        sourceMessageId: "1712999999.000100",
        actorType: "contact",
        contactId: contact.id,
      },
      context: {
        channelId: "slack",
        channelName: "Slack",
        accountId: "ravi-slack",
        chatId: "C123",
        messageId: "1712999999.000100",
        senderId: "U_REQUESTER",
        actorType: "contact",
        contactId: contact.id,
        isGroup: true,
        timestamp: Date.now(),
      },
    };
    const runtimeResolution = {
      options: {},
      sources: { model: null, effort: null, thinking: null },
      hasTaskRuntimeContext: false,
    };
    const parent = buildRuntimeRequestContext({
      dbSessionKey: "ravi-parent",
      sessionName: "ravi-parent",
      sessionCwd: agent.cwd,
      agent,
      prompt: humanPrompt,
      resolvedSource: humanPrompt.source,
      runtimeProviderId: "codex",
      model: "test-model",
      runtimeResolution,
    }).runtimeContext;
    expect(parent.metadata).toMatchObject({
      actorPrincipal: `contact:${contact.id}`,
      actorResolution: "resolved",
      turnProvenance: { origin: "human" },
    });
    const fixture = seedPendingCreation({ initiatorContextId: parent.contextId });
    const prompts: RuntimeLaunchPrompt[] = [];
    const result = await finalizeSlackThreadCreation(fixture.requestId, {
      publishPrompt: mock(async (_session: string, payload: Record<string, unknown>) => {
        prompts.push(payload as unknown as RuntimeLaunchPrompt);
      }),
      publishEvent: mock(async () => {}),
    });
    expect(prompts).toHaveLength(1);
    const prompt = prompts[0]!;
    expect(prompt._turnOrigin).toMatchObject({
      producer: "channel",
      action: "session.bootstrap",
      principal: { type: "agent", id: agent.id },
      callerContextId: parent.contextId,
    });
    const child = buildRuntimeRequestContext({
      dbSessionKey: result.childSessionKey!,
      sessionName: result.childSessionName!,
      sessionCwd: agent.cwd,
      agent,
      prompt,
      resolvedSource: prompt.source,
      runtimeProviderId: "codex",
      model: "test-model",
      runtimeResolution,
    }).runtimeContext;
    expect(child.metadata).toMatchObject({
      actorPrincipal: `contact:${contact.id}`,
      actorResolution: "resolved",
      actor: { actorType: "contact", contactId: contact.id },
      turnOrigin: { producer: "channel", action: "session.bootstrap", principal: { type: "agent", id: agent.id } },
      turnProvenance: { origin: "agent", background: true },
    });
    const turn = resolveConnectorTurn({
      runtimeContext: { present: true, record: child },
      activeUserId: "operator-user",
      activeOrgId: "test-org",
      ownerName: "Operator",
    });
    expect(accessActorFromTurn(turn, { getAgentName: () => "Ravi" })).toMatchObject({
      kind: "contact",
      contactId: contact.id,
      agent: { id: agent.id },
    });
  });

  it.each(["silent", "quota", "prior no_signal"])(
    "reconciles a published but unadmitted %s attention until its consumer accepts the frozen occurrence",
    async (kind) => {
      dbCreateAgent({ id: "ravi", cwd: "/tmp/ravi" });
      const fixture = seedPendingCreation();
      const deps = { publishPrompt: mock(async () => {}), publishEvent: mock(async () => {}) };
      await finalizeSlackThreadCreation(fixture.requestId, deps);
      const record = getSlackThreadLifecycle(fixture.requestId)!;
      const child = getSession(record.childSessionKey!)!;
      let now = Date.now();
      const turnId = "pending-attention-turn";
      const startedAt = now - 20 * 60_000;
      const context = createRuntimeContext({
        kind: "turn-runtime",
        agentId: child.agentId,
        sessionKey: child.sessionKey,
        sessionName: child.name,
        capabilities: [],
      });
      upsertSessionTurn({
        turnId,
        sessionKey: record.childSessionKey!,
        startedAt,
        updatedAt: startedAt,
        status: "running",
      });
      recordSessionEvent({
        sessionKey: record.childSessionKey!,
        turnId,
        eventType: "adapter.request",
        eventGroup: "runtime",
        timestamp: startedAt,
        payloadJson: { context_id: context.contextId },
      });
      const sent: RuntimeLaunchPrompt[] = [];
      const publishPrompt = mock(async (_name: string, payload: Record<string, unknown>) => {
        sent.push(payload as unknown as RuntimeLaunchPrompt);
      });
      const tick = () => reconcileSlackThreadLifecycle({ ...deps, publishPrompt, now: () => now });
      if (kind === "prior no_signal") {
        expect((await tick()).failures).toBe(0);
        expect(sent).toHaveLength(1);
        expect(sent[0]?._slackThreadLifecycle?.reason).toBe("no_signal");
        now += 30_000;
      }
      if (kind !== "silent") {
        recordTerminalTurnTrace({
          sessionKey: child.sessionKey,
          sessionName: child.name,
          turnId,
          status: "failed",
          eventType: "turn.failed",
          completedAt: now - 100,
        });
        ensureRuntimeCredentialTables();
        getDb().run(
          `INSERT INTO runtime_credential_episodes
         (session_key,agent_id,provider,model,episode,turn_id,first_slot,expires_at,provider_reset,held)
         VALUES (?,?,'claude','opus','fixture',?,'slot',?,?,0)`,
          [child.sessionKey, child.agentId, turnId, now + 3600000, now + 600000],
        );
      }
      if (kind === "prior no_signal") {
        markQuotaHeld("fixture", now + 600000);
        expect((await tick()).failures).toBe(0);
        expect(sent).toHaveLength(2);
        expect(sent[1]).toEqual(sent[0]);
        expect(heldQuotaNotice(child.sessionKey, turnId, now)?.notified).toBe(false);
        const handle = mock(async () => {});
        await admitThreadAttention(record.parentSessionName, sent[1]!, handle);
        now += 30_000;
        await tick();
        expect(sent).toHaveLength(2);
        expect(handle).toHaveBeenCalledTimes(1);
        return;
      }
      if (kind === "quota") {
        expect((await tick()).failures).toBe(0);
        expect(sent).toHaveLength(0);
        markQuotaHeld("fixture", now + 600000);
      }
      expect((await tick()).failures).toBe(0);
      await tick();
      if (kind === "quota") {
        expect(heldQuotaNotice(child.sessionKey, turnId, now)?.notified).toBe(true);
        expect(sent[0]?.prompt).toContain("Pedido guardado.");
        expect(sent[0]?.prompt).toContain(new Date(now + 600000).toISOString().slice(0, 16).replace("T", " ") + " UTC");
      }
      expect(sent).toHaveLength(1);
      now += 30_000;
      await tick();
      expect(sent).toHaveLength(2);
      expect(sent[1]).toEqual(sent[0]);
      const handle = mock(async () => {});
      await admitThreadAttention(record.parentSessionName, sent[1]!, handle);
      now += 30_000;
      await tick();
      expect(sent).toHaveLength(2);
      expect(handle).toHaveBeenCalledTimes(1);
    },
  );

  it("a quota-held failed turn sends its single notice while the root card shows the credential wait (#1499 x #1479)", async () => {
    dbCreateAgent({ id: "ravi", cwd: "/tmp/ravi" });
    const fixture = seedPendingCreation();
    const jobs: ChannelOutboundJob[] = [];
    let now = Date.now();
    const deps = {
      publishPrompt: mock(async () => {}),
      publishEvent: mock(async () => {}),
      publishOutbound: mock(async (job: ChannelOutboundJob) => {
        jobs.push(job);
      }),
      now: () => now,
    };
    await finalizeSlackThreadCreation(fixture.requestId, deps);
    const record = getSlackThreadLifecycle(fixture.requestId)!;
    const child = getSession(record.childSessionKey!)!;
    const turnId = "quota-card-turn";
    const startedAt = now - 20 * 60_000;
    const context = createRuntimeContext({
      kind: "turn-runtime",
      agentId: child.agentId,
      sessionKey: child.sessionKey,
      sessionName: child.name,
      capabilities: [],
    });
    upsertSessionTurn({ turnId, sessionKey: child.sessionKey, startedAt, updatedAt: startedAt, status: "running" });
    recordSessionEvent({
      sessionKey: child.sessionKey,
      turnId,
      eventType: "adapter.request",
      eventGroup: "runtime",
      timestamp: startedAt,
      payloadJson: { context_id: context.contextId },
    });
    // The turn fails on the account quota and the episode holds the request (#1499).
    recordTerminalTurnTrace({
      sessionKey: child.sessionKey,
      sessionName: child.name,
      turnId,
      status: "failed",
      eventType: "turn.failed",
      completedAt: now - 100,
    });
    ensureRuntimeCredentialTables();
    getDb().run(
      `INSERT INTO runtime_credential_episodes
       (session_key,agent_id,provider,model,episode,turn_id,first_slot,expires_at,provider_reset,held)
       VALUES (?,?,'claude','opus','card-fixture',?,'slot',?,?,0)`,
      [child.sessionKey, child.agentId, turnId, now + 3_600_000, now + 600_000],
    );
    const sent: RuntimeLaunchPrompt[] = [];
    const publishPrompt = mock(async (_name: string, payload: Record<string, unknown>) => {
      sent.push(payload as unknown as RuntimeLaunchPrompt);
    });
    const tick = () => reconcileSlackThreadLifecycle({ ...deps, publishPrompt });
    expect((await tick()).failures).toBe(0);
    markQuotaHeld("card-fixture", now + 600_000);
    expect((await tick()).failures).toBe(0);
    await tick();
    // The single quota notice reached the parent and its consumer admitted it.
    expect(sent).toHaveLength(1);
    expect(sent[0]?.prompt).toContain("Pedido guardado.");
    const handle = mock(async () => {});
    await admitThreadAttention(record.parentSessionName, sent[0]!, handle);
    for (const job of jobs.filter((candidate) => isCardEdit(candidate))) {
      const revision = cardOf(job).threadCardRevision;
      if (revision) await deliverCardEdit(revision, async () => "ok");
    }
    jobs.length = 0;

    // The root card reads the live credential hold: "Aguardando credencial", ahead of the turn's attention.
    const held = async () => ({
      live: {
        ...emptyLive(),
        takenAt: now,
        credentialHolds: [{ sessionName: child.name!, since: now, provider: null, model: null }],
      },
      liveError: null,
    });
    const timedOut = async () => ({ live: null, liveError: "runtime host did not answer within 2000 ms" });
    const edits = () => jobs.filter((job) => isCardEdit(job));
    const refresh = async (snapshot: typeof held | typeof timedOut) => {
      const before = edits().length;
      await refreshSlackThreadCards([child.sessionKey], false, deps, snapshot, emptyRetained);
      if (edits().length > before) {
        const revision = cardOf(edits().at(-1)!).threadCardRevision;
        expect(revision).toBeTruthy();
        expect(await deliverCardEdit(revision!, async () => "ok")).toBe("ok");
      }
    };
    await refresh(held);
    expect(edits().map((job) => cardOf(job).threadCard?.activity?.kind)).toEqual(["credential"]);
    // Ticks and card refreshes interleave for 290 s with reads timing out every other time: the card makes no
    // further edit (no "attention" or failure without live data) and the parent gets no second notice.
    for (let step = 0; step < 29; step += 1) {
      now += 10_000;
      await refresh(step % 2 ? held : timedOut);
      if (step % 3 === 0) expect((await tick()).failures).toBe(0);
    }
    expect(edits().map((job) => cardOf(job).threadCard?.activity?.kind)).toEqual(["credential"]);
    expect(sent).toHaveLength(1);
    expect(handle).toHaveBeenCalledTimes(1);
  });

  it("a thread that reported and was then woken by a silent job notice closes by itself", async () => {
    dbCreateAgent({ id: "ravi", cwd: "/tmp/ravi" });
    const fixture = seedPendingCreation();
    const deps = { publishPrompt: mock(async () => {}), publishEvent: mock(async () => {}) };
    await finalizeSlackThreadCreation(fixture.requestId, deps);
    const record = getSlackThreadLifecycle(fixture.requestId)!;
    const child = getSession(record.childSessionKey!)!;
    const now = Date.now();
    const seedTurn = (turnId: string, startedAt: number, origin: string, silent: boolean) => {
      const context = createRuntimeContext({
        kind: "turn-runtime",
        agentId: child.agentId,
        sessionKey: child.sessionKey,
        sessionName: child.name,
        capabilities: [],
      });
      upsertSessionTurn({ turnId, sessionKey: child.sessionKey, startedAt, updatedAt: startedAt, status: "running" });
      recordSessionEvent({
        sessionKey: child.sessionKey,
        turnId,
        eventType: "adapter.request",
        eventGroup: "runtime",
        timestamp: startedAt,
        payloadJson: { context_id: context.contextId, turn_provenance: { origin } },
      });
      recordTerminalTurnTrace({
        sessionKey: child.sessionKey,
        sessionName: child.name,
        turnId,
        status: "complete",
        eventType: "turn.complete",
        outputState: silent ? "silent" : "final",
        completedAt: startedAt + 3_000,
      });
    };
    seedTurn("delivered-turn", now - 20 * 60_000, "agent", false);
    markThreadParentReturn(fixture.requestId, now - 20 * 60_000 + 2_000);
    seedTurn("job-wake-turn", now - 19 * 60_000, "background", true);

    const result = await reconcileSlackThreadLifecycle({ ...deps, now: () => now });
    expect(result.failures).toBe(0);
    expect(getSlackThreadLifecycle(fixture.requestId)?.status).toBe("closed");
  });

  it("reports a pre-turn credential hold once and ignores delivery of the error as reviewer work", async () => {
    dbCreateAgent({ id: "ravi", cwd: "/tmp/ravi" });
    const sha = "d".repeat(40);
    const target = { repo: "filipexyz/ravi", pr: 1484, sha };
    const fixture = seedPendingCreation({
      requestId: slackThreadRequestIdForKey("ravi-parent", reviewThreadKey(target)),
      initialPrompt: `Revisão independente: filipexyz/ravi #1484 @ ddddddd\nVOCÊ É A REVISORA desta PR\n- SHA a revisar: ${sha}`,
    });
    const deps = { publishPrompt: mock(async () => {}), publishEvent: mock(async () => {}) };
    await finalizeSlackThreadCreation(fixture.requestId, deps);
    const thread = getSlackThreadLifecycle(fixture.requestId)!;
    const sessionKey = thread.childSessionKey!;
    const timestamp = thread.createdAt + 100;
    recordSessionEvent({
      sessionKey,
      eventType: "runtime.start",
      eventGroup: "runtime",
      timestamp,
      status: "failed",
      error: "private-pool-detail",
      payloadJson: { credentialHold: true, credentialFailureKind: "usage_limit" },
    });
    recordSessionEvent({
      sessionKey,
      eventType: "delivery.delivered",
      eventGroup: "delivery",
      timestamp: timestamp + 500,
    });
    const sent: string[] = [];
    const publishPrompt = mock(async (_name: string, payload: Record<string, unknown>) => {
      sent.push(String(payload.prompt));
    });
    for (const minute of [1, 16, 32]) {
      await reconcileSlackThreadLifecycle({ ...deps, publishPrompt, now: () => timestamp + minute * 60_000 });
      expect(getSlackThreadLifecycle(fixture.requestId)?.status).toBe("open");
    }
    expect(sent.filter((text) => text.includes("runtime.start sem credencial"))).toHaveLength(1);
    expect(sent.join(" ")).not.toContain("private-pool-detail");
    expect(sent.join(" ")).not.toContain("revisão substituída");
  });

  for (const status of ["obsolete", "expired"]) {
    it(`keeps an ${status} review terminal across a new start in its session`, async () => {
      dbCreateAgent({ id: "ravi", cwd: "/tmp/ravi" });
      const sha = "a".repeat(40);
      const target = { repo: "filipexyz/ravi", pr: 1484, sha };
      const fixture = seedPendingCreation({
        requestId: slackThreadRequestIdForKey("ravi-parent", reviewThreadKey(target)),
        initialPrompt: `Revisão independente: filipexyz/ravi #1484 @ aaaaaaa\nVOCÊ É A REVISORA desta PR\n- SHA a revisar: ${sha}`,
      });
      const deps = { publishPrompt: mock(async () => {}), publishEvent: mock(async () => {}) };
      await finalizeSlackThreadCreation(fixture.requestId, deps);
      const thread = getSlackThreadLifecycle(fixture.requestId)!;
      const sessionKey = thread.childSessionKey!;
      const timestamp = thread.createdAt + 240 * 60_000;
      recordSessionEvent({
        sessionKey,
        eventGroup: "runtime",
        eventType: "runtime.start",
        status: "failed",
        timestamp: timestamp - 60 * 60_000,
        payloadJson: { credentialHold: true },
      });
      recordSessionEvent({
        sessionKey,
        eventGroup: "runtime",
        eventType: "review.start.ended",
        status,
        timestamp,
        payloadJson: { requestId: fixture.requestId },
      });
      if (status === "obsolete") {
        recordSessionEvent({
          sessionKey,
          eventGroup: "runtime",
          eventType: "runtime.start",
          status: "starting",
          timestamp: timestamp + 1,
        });
        upsertSessionTurn({
          sessionKey,
          turnId: "sibling",
          status: "failed",
          startedAt: timestamp + 1,
          updatedAt: timestamp + 2,
          completedAt: timestamp + 2,
        });
      }
      await reconcileSlackThreadLifecycle({ ...deps, now: () => timestamp + 60_000 });
      const ended = getSlackThreadLifecycle(fixture.requestId)!;
      expect(ended.status).toBe("closed");
      expect(ended.closeResult).toContain(status === "obsolete" ? "superado" : "expirou");
      expect(ended.closeResult).not.toContain("substituído");
    });
  }

  it.each(["pending", "retained", "claimed"])(
    "keeps a %s review waiting for capacity through two 8-minute windows",
    async (source) => {
      dbCreateAgent({ id: "ravi", cwd: "/tmp/ravi" });
      const sha = "b".repeat(40);
      const fixture = seedPendingCreation({
        requestId: slackThreadRequestIdForKey(
          "ravi-parent",
          reviewThreadKey({ repo: "filipexyz/ravi", pr: 1476, sha }),
        ),
        initialPrompt: `Revisão independente: filipexyz/ravi #1476 @ bbbbbbb\nVOCÊ É A REVISORA desta PR\n- SHA a revisar: ${sha}`,
      });
      const deps = { publishPrompt: mock(async () => {}), publishEvent: mock(async () => {}) };
      await finalizeSlackThreadCreation(fixture.requestId, deps);
      const created = getSlackThreadLifecycle(fixture.requestId)!;
      const sessionName = created.childSessionName!;
      const since = created.createdAt;
      let claim: string | undefined;
      if (source !== "pending") {
        const { item } = preserveRejectedRuntimeStart({
          key: fixture.requestId,
          sessionName,
          prompt: { prompt: created.initialPrompt! },
          capacity: {
            lane: "background",
            reason: "interactive_reserved_capacity",
            active: 8,
            reserved: 0,
            max: 12,
            backgroundLimit: 8,
            queuePosition: null,
            occupants: [],
            largestConsumer: null,
          },
        });
        if (source === "claimed") {
          expect(claimRetainedStart(item.id, ["open"], "resume_claimed")).toBe(true);
          claim = item.id;
        }
      }
      const readReviewQueueLive = async (): Promise<SessionQueueLiveResult> =>
        source !== "pending"
          ? { live: null, liveError: "host unavailable" }
          : {
              liveError: null,
              live: {
                takenAt: since,
                sessions: [],
                credentialHolds: [],
                pool: { active: 8, limit: 12, backgroundLimit: 8, interactiveReserved: 4, pendingStarts: 1 },
                pendingStarts: [{ sessionName, lane: "background", since }],
              },
            };
      const { readReviewHealth } = await import("../../handoffs/review-runtime.js");
      const health = readReviewHealth("codex");
      const sent: string[] = [];
      const publishPrompt = async (_name: string, payload: Record<string, unknown>) => {
        sent.push(String(payload.prompt));
      };
      for (const minute of [8, 16]) {
        const result = await reconcileSlackThreadLifecycle({
          ...deps,
          publishPrompt,
          readReviewQueueLive,
          now: () => since + minute * 60_000,
        });
        expect(result.failures).toBe(0);
        expect(getSlackThreadLifecycle(fixture.requestId)?.status).toBe("open");
        expect(readReviewHealth("codex")).toEqual(health);
        expect(sent.some((prompt) => prompt.includes("revisão substituída"))).toBe(false);
      }
      // The saved request expires after four hours. A vanished pending start also stops protecting a lost prompt.
      await reconcileSlackThreadLifecycle({ ...deps, publishPrompt, now: () => since + 241 * 60_000 });
      expect(getSlackThreadLifecycle(fixture.requestId)?.status).toBe("closed");
      expect(sent.filter((prompt) => prompt.includes("revisão substituída"))).toHaveLength(1);
      if (claim) expect(isRetainedStartClaimed(claim)).toBe(true);
    },
  );

  it("a review thread that never answers is retired, its parent told the real cause, and codex marked unhealthy", async () => {
    dbCreateAgent({ id: "ravi", cwd: "/tmp/ravi" });
    const sha = "a".repeat(40);
    // The runtime's own review: its request id is the one derived from the PR, SHA and lens in the brief.
    const fixture = seedPendingCreation({
      requestId: slackThreadRequestIdForKey("ravi-parent", reviewThreadKey({ repo: "filipexyz/ravi", pr: 1262, sha })),
      initialPrompt: `Revisão independente: filipexyz/ravi #1262 @ aaaaaaa\nVOCÊ É A REVISORA desta PR\n- SHA a revisar: ${sha}`,
    });
    const deps = { publishPrompt: mock(async () => {}), publishEvent: mock(async () => {}) };
    await finalizeSlackThreadCreation(fixture.requestId, deps);
    const sent: Array<Record<string, unknown>> = [];
    const publishPrompt = mock(async (_name: string, payload: Record<string, unknown>) => {
      sent.push(payload);
    });
    const created = getSlackThreadLifecycle(fixture.requestId)!;
    // Inside the limit nothing happens: the reviewer is only slow.
    const early = await reconcileSlackThreadLifecycle({
      ...deps,
      publishPrompt,
      now: () => created.createdAt + 3 * 60_000,
    });
    expect(early.failures).toBe(0);
    expect(getSlackThreadLifecycle(fixture.requestId)?.status).toBe("open");
    expect(sent.filter((p) => String(p.prompt).includes("revisão substituída"))).toHaveLength(0);

    const late = created.createdAt + 9 * 60_000;
    await reconcileSlackThreadLifecycle({ ...deps, publishPrompt, now: () => late });
    const retired = getSlackThreadLifecycle(fixture.requestId)!;
    expect(retired.status).toBe("closed");
    expect(retired.closeResult).toContain("revisor substituído");
    expect(retired.closeResult).toContain("no sign of work in 8 min");
    const notice = sent.find((p) => String(p.prompt).includes("revisão substituída"));
    expect(String(notice?.prompt)).toContain("[System] Inform");
    expect(String(notice?.prompt)).toContain("no sign of work in 8 min");
    // The author's model is unknown here, so the runtime says it chose nothing alone.
    expect(String(notice?.prompt)).toContain("modelo do autor");
    const { readReviewHealth } = await import("../../handoffs/review-runtime.js");
    expect(readReviewHealth("codex")).toMatchObject({ ok: false });

    // Once retired it is not judged again: no second notice on the next tick.
    const before = sent.length;
    await reconcileSlackThreadLifecycle({ ...deps, publishPrompt, now: () => late + 30_000 });
    expect(sent.filter((p) => String(p.prompt).includes("revisão substituída"))).toHaveLength(1);
    expect(sent.length).toBeGreaterThanOrEqual(before);
  });

  it("does not count delivery receipts or emitted responses as reviewer work", async () => {
    dbCreateAgent({ id: "ravi", cwd: "/tmp/ravi" });
    const sha = "e".repeat(40);
    const fixture = seedPendingCreation({
      requestId: slackThreadRequestIdForKey("ravi-parent", reviewThreadKey({ repo: "filipexyz/ravi", pr: 1487, sha })),
      initialPrompt: `Revisão independente: filipexyz/ravi #1487 @ eeeeeee\nVOCÊ É A REVISORA desta PR\n- SHA a revisar: ${sha}`,
    });
    const deps = { publishPrompt: mock(async () => {}), publishEvent: mock(async () => {}) };
    await finalizeSlackThreadCreation(fixture.requestId, deps);
    const created = getSlackThreadLifecycle(fixture.requestId)!;
    const sessionKey = created.childSessionKey!;
    // Recent enough that counting them as work would stretch the quiet limit to 15 min.
    const recent = created.createdAt + 8 * 60_000 + 30_000;
    recordSessionEvent({ sessionKey, eventType: "response.emitted", eventGroup: "response", timestamp: recent });
    recordSessionEvent({ sessionKey, eventType: "delivery.delivered", eventGroup: "delivery", timestamp: recent });
    await reconcileSlackThreadLifecycle({ ...deps, now: () => created.createdAt + 9 * 60_000 });
    const retired = getSlackThreadLifecycle(fixture.requestId)!;
    expect(retired.status).toBe("closed");
    expect(retired.closeResult).toContain("no sign of work in 8 min");
  });

  it("a thread a person titled like a review is not watched, replaced or closed by the liveness rule", async () => {
    dbCreateAgent({ id: "ravi", cwd: "/tmp/ravi" });
    const sha = "a".repeat(40);
    // The request id is random: nothing the runtime derived from the brief.
    const fixture = seedPendingCreation({
      initialPrompt: `Revisão independente: filipexyz/ravi #1262 @ aaaaaaa\nrevisão manual por lentes\n- SHA a revisar: ${sha}`,
    });
    const deps = { publishPrompt: mock(async () => {}), publishEvent: mock(async () => {}) };
    await finalizeSlackThreadCreation(fixture.requestId, deps);
    const sent: Array<Record<string, unknown>> = [];
    const publishPrompt = mock(async (_name: string, payload: Record<string, unknown>) => {
      sent.push(payload);
    });
    const created = getSlackThreadLifecycle(fixture.requestId)!;
    await reconcileSlackThreadLifecycle({ ...deps, publishPrompt, now: () => created.createdAt + 30 * 60_000 });
    expect(getSlackThreadLifecycle(fixture.requestId)?.status).toBe("open");
    expect(sent.filter((p) => String(p.prompt).includes("revisão substituída"))).toHaveLength(0);
  });

  it("a review thread whose reviewer keeps working through tool calls is not replaced", async () => {
    dbCreateAgent({ id: "ravi", cwd: "/tmp/ravi" });
    const sha = "a".repeat(40);
    const fixture = seedPendingCreation({
      requestId: slackThreadRequestIdForKey("ravi-parent", reviewThreadKey({ repo: "filipexyz/ravi", pr: 1262, sha })),
      initialPrompt: `Revisão independente: filipexyz/ravi #1262 @ aaaaaaa\nVOCÊ É A REVISORA desta PR\n- SHA a revisar: ${sha}`,
    });
    const deps = { publishPrompt: mock(async () => {}), publishEvent: mock(async () => {}) };
    await finalizeSlackThreadCreation(fixture.requestId, deps);
    const record = getSlackThreadLifecycle(fixture.requestId)!;
    const now = record.createdAt + 12 * 60_000;
    // No text at all, only a tool call and its result a minute ago: the reviewer is reading code.
    upsertSessionTurn({
      turnId: "review-turn",
      sessionKey: record.childSessionKey!,
      startedAt: record.createdAt + 60_000,
      updatedAt: now,
      status: "running",
    });
    for (const eventType of ["tool.start", "tool.end"]) {
      recordSessionEvent({
        sessionKey: record.childSessionKey!,
        turnId: "review-turn",
        eventType,
        eventGroup: "runtime",
        timestamp: now - 60_000,
        payloadJson: { toolId: "t1", toolName: "Read" },
      });
    }
    const sent: Array<Record<string, unknown>> = [];
    const publishPrompt = mock(async (_name: string, payload: Record<string, unknown>) => {
      sent.push(payload);
    });
    await reconcileSlackThreadLifecycle({ ...deps, publishPrompt, now: () => now });
    expect(getSlackThreadLifecycle(fixture.requestId)?.status).toBe("open");
    expect(sent.filter((p) => String(p.prompt).includes("revisão substituída"))).toHaveLength(0);
  });

  it.each(["name", "key", "pruned"])(
    "refuses close with active subscribers addressed by %s, then closes after handoff",
    async (address) => {
      const fixture = seedPendingCreation();
      const deps = {
        publishPrompt: mock(async () => {}),
        publishEvent: mock(async () => {}),
        publishOutbound: mock(async () => {}),
      };
      await finalizeSlackThreadCreation(fixture.requestId, deps);
      const record = getSlackThreadLifecycle(fixture.requestId)!;
      dbCreateAgent({ id: "ravi", cwd: "/tmp/ravi" });
      const trigger = dbCreateTrigger({
        name: "CI follow",
        topic: "ravi.watch.github.ci",
        message: "CI completed",
        agentId: "ravi",
        session: "main",
        replySession: address === "key" ? record.childSessionKey : record.childSessionName,
      });
      if (address === "pruned") deleteSession(record.childSessionKey!);
      deps.publishPrompt.mockClear();
      deps.publishEvent.mockClear();
      deps.publishOutbound.mockClear();
      await expect(closeSlackThreadRecord(record, "done", deps)).rejects.toMatchObject({
        op: "sessions close-thread",
        code: "THREAD_TRIGGERS_PENDING",
        message: `Thread still receives active triggers: ${trigger.id}.`,
        details: {
          cause: `Thread still receives active triggers: ${trigger.id}.`,
          context: { operation: "sessions close-thread" },
          triggerIds: [trigger.id],
          suggestedAction: expect.stringContaining("ravi triggers set"),
        },
      });
      expect(getSlackThreadLifecycle(record.requestId)).toMatchObject({
        status: "open",
        closeSequence: 0,
        parentReturnRequested: false,
      });
      expect(deps.publishPrompt).not.toHaveBeenCalled();
      expect(deps.publishEvent).not.toHaveBeenCalled();
      expect(deps.publishOutbound).not.toHaveBeenCalled();
      dbUpdateTrigger(trigger.id, { replySession: record.parentSessionName });
      expect((await closeSlackThreadRecord(record, undefined, deps)).record.status).toBe("closed");
    },
  );

  it.each(["disabled", "invalid_filter", "blocked_topic", "unbound_agent", "other_session"])(
    "does not block close for %s",
    async (state) => {
      const fixture = seedPendingCreation();
      const deps = { publishPrompt: mock(async () => {}), publishEvent: mock(async () => {}) };
      await finalizeSlackThreadCreation(fixture.requestId, deps);
      const record = getSlackThreadLifecycle(fixture.requestId)!;
      dbCreateTrigger({
        name: state,
        topic: state === "blocked_topic" ? "ravi.session.test.prompt" : "ravi.watch.github.ci",
        message: "CI",
        replySession: state === "other_session" ? "unrelated" : record.childSessionName,
        enabled: state !== "disabled",
        filter: state === "invalid_filter" ? "data.number == 7" : undefined,
        agentId: state === "unbound_agent" ? "missing-agent" : undefined,
      });
      expect((await closeSlackThreadRecord(record, undefined, deps)).record.status).toBe("closed");
    },
  );

  it("still refuses close for the thread's own trigger among many triggers that reply elsewhere", async () => {
    const fixture = seedPendingCreation();
    const deps = { publishPrompt: mock(async () => {}), publishEvent: mock(async () => {}) };
    await finalizeSlackThreadCreation(fixture.requestId, deps);
    const record = getSlackThreadLifecycle(fixture.requestId)!;
    dbCreateAgent({ id: "ravi", cwd: "/tmp/ravi" });
    for (let index = 0; index < 40; index += 1) {
      dbCreateTrigger({
        name: `page-comment:/p/${index}`,
        topic: "ravi.watch.github.ci",
        message: "comment",
        agentId: "ravi",
        session: "main",
        replySession: `other-thread-${index}`,
      });
    }
    const own = dbCreateTrigger({
      name: "CI follow",
      topic: "ravi.watch.github.ci",
      message: "CI completed",
      agentId: "ravi",
      session: "main",
      replySession: record.childSessionName,
    });
    await expect(closeSlackThreadRecord(record, "done", deps)).rejects.toMatchObject({
      code: "THREAD_TRIGGERS_PENDING",
      details: { triggerIds: [own.id] },
    });
  });

  it.each(["human", "cron", "agent", "observer", "unknown"])(
    "uses the initiating %s turn for bootstrap admission without changing actor provenance",
    async (origin) => {
      getOrCreateSession("ravi-parent", "ravi", "/tmp/ravi", { name: "ravi-parent" });
      const context = createRuntimeContext({
        kind: "turn-runtime",
        sessionKey: "ravi-parent",
        metadata: { turnProvenance: { origin, background: origin !== "human" } },
      });
      const fixture = seedPendingCreation({ initiatorContextId: context.contextId });
      const publishPrompt = mock(async () => {});
      await finalizeSlackThreadCreation(fixture.requestId, { publishPrompt, publishEvent: mock(async () => {}) });
      const [sessionName, payload] = publishPrompt.mock.calls[0] as unknown as [string, RuntimeLaunchPrompt];
      const childKey = getSlackThreadLifecycle(fixture.requestId)!.childSessionKey!;
      expect(threadBootstrapState(childKey, payload)).toBe("active");
      expect(threadBootstrapState(childKey, { ...payload, prompt: "changed" })).toBe("retired");
      expect(threadBootstrapState("different-child", payload)).toBe("retired");
      expect(threadBootstrapState(childKey, { ...payload, _turnOrigin: undefined })).toBe("retired");
      expect(threadBootstrapState(childKey, { prompt: "other" })).toBe("unrelated");
      expect(classifyRuntimeSessionStartLane(sessionName, payload)).toBe(
        origin === "human" ? "interactive" : "background",
      );
      expect(classifyTurnProvenance({ prompt: payload }).origin).toBe("agent");
      expect(payload.source?.actorType).toBe("agent");
      closeSlackThreadLifecycle({ childSessionKey: childKey });
      expect(threadBootstrapState(childKey, payload)).toBe("cancelled");
    },
  );

  it.each(["admitted", "admitted with supplement", "pending", "pending unlinked"])(
    "bootstrap admission lets a human reply after closure without reopening, root=%s",
    async (mode) => {
      const fixture = seedPendingCreation();
      const publishPrompt = mock(async () => {});
      await finalizeSlackThreadCreation(fixture.requestId, { publishPrompt, publishEvent: mock(async () => {}) });
      const [name, root] = publishPrompt.mock.calls[0] as unknown as [string, RuntimeLaunchPrompt];
      const key = getSlackThreadLifecycle(fixture.requestId)!.childSessionKey!;
      const ran: RuntimeLaunchPrompt[] = [];
      const subscription = new RuntimePromptSubscription({
        isRunning: () => true,
        canAcceptPrompt: () => true,
        getStreamingSessionCount: () => 0,
        markConsumerReady: () => {},
        bootstrapState: threadBootstrapState,
        bootstrapRunId: () => "first-run",
        handlePrompt: async (_, prompt) => {
          ran.push(prompt[bootstrapBinding]?.original ?? prompt);
        },
      });
      const events = spyOn(promptEvents, "emit").mockResolvedValue();
      try {
        const saved = preserveRejectedRuntimeStart({ key: "root", sessionName: name, prompt: root }).item;
        const old =
          mode !== "admitted"
            ? preserveRejectedRuntimeStart({
                key: "old",
                sessionName: name,
                prompt: { prompt: "old supplement" },
                waitingForBootstrap: saved.id,
              }).item
            : undefined;
        const pending = mode.startsWith("pending");
        const previous = pending ? [] : [root];
        if (!pending) {
          await subscription.resumeRetainedStarts();
          expect(ran).toEqual([root]);
          expect(peekLocalInboxItem(saved.id)?.status).toBe("done");
          const now = Date.now();
          getDb()
            .prepare(
              "INSERT INTO session_turns (turn_id,session_key,status,started_at,updated_at,run_id) VALUES ('first',?,'complete',?,?,'first-run')",
            )
            .run(key, now, now);
          recordLocalInboxSystemEvent(saved.id, "bootstrap_yielded", {
            sessionKey: key,
            runId: "first-run",
            pendingId: "first",
          });
        }
        closeSlackThreadLifecycle({ childSessionKey: key });
        expect(threadBootstrapState(key, root)).toBe("cancelled");
        const fresh: RuntimeLaunchPrompt = {
          prompt: "new human request",
          deliveryBarrier: "after_response",
          source: {
            channel: "slack",
            accountId: "a",
            chatId: "thread",
            actorType: mode === "pending unlinked" ? "unknown" : "contact",
          },
        };
        const ack = mock(() => {});
        await (subscription as any).dispatchPrompt(name, fresh, { ack, info: { streamSequence: 2 } });
        const delivered = { ...fresh, [recoveryTarget]: { sessionKey: key, createdAt: getSession(key)!.createdAt } };
        expect(ran).toEqual([...previous, delivered]);
        await subscription.resumeRetainedStarts();
        await (subscription as any).dispatchPrompt(name, root, { ack, info: { streamSequence: 3 } });
        await subscription.resumeRetainedStarts();
        expect(ack).toHaveBeenCalledTimes(2);
        if (old) expect(peekLocalInboxItem(old.id)?.status).toBe("archived");
        expect(ran).toEqual([...previous, delivered]);
        if (pending) expect(peekLocalInboxItem(saved.id)?.status).toBe("archived");
      } finally {
        events.mockRestore();
      }
    },
  );

  it("bootstrap admission after reopening accepts new work without reviving the cancelled dependency", async () => {
    const fixture = seedPendingCreation();
    const publishPrompt = mock(async () => {});
    await finalizeSlackThreadCreation(fixture.requestId, { publishPrompt, publishEvent: mock(async () => {}) });
    const [name, root] = publishPrompt.mock.calls[0] as unknown as [string, RuntimeLaunchPrompt];
    const childSessionKey = getSlackThreadLifecycle(fixture.requestId)!.childSessionKey!;
    const ran: RuntimeLaunchPrompt[] = [];
    const subscription = new RuntimePromptSubscription({
      isRunning: () => true,
      canAcceptPrompt: () => true,
      getStreamingSessionCount: () => 0,
      markConsumerReady: () => {},
      bootstrapState: threadBootstrapState,
      handlePrompt: async (_, prompt) => {
        ran.push(prompt);
      },
    });
    const events = spyOn(promptEvents, "emit").mockResolvedValue();
    try {
      const reject = mock(() => {});
      await (subscription as any).dispatchPrompt(
        name,
        { ...root, prompt: "changed" },
        { ack: reject, info: { streamSequence: 0 } },
      );
      expect(reject).toHaveBeenCalledTimes(1);
      expect(ran).toEqual([]);
      const saved = preserveRejectedRuntimeStart({ key: "root", sessionName: name, prompt: root }).item;
      preserveRejectedRuntimeStart({
        key: "dependent",
        sessionName: name,
        prompt: { prompt: "old" },
        waitingForBootstrap: saved.id,
      });
      closeSlackThreadLifecycle({ childSessionKey });
      reopenSlackThreadLifecycle(fixture.requestId);
      const fresh: RuntimeLaunchPrompt = { prompt: "new request", deliveryBarrier: "after_response" };
      const ack = mock(() => {});
      await (subscription as any).dispatchPrompt(name, fresh, { ack, info: { streamSequence: 1 } });
      await subscription.resumeRetainedStarts();
      await (subscription as any).dispatchPrompt(name, root, { ack, info: { streamSequence: 2 } });
      await subscription.resumeRetainedStarts();
      expect(ack).toHaveBeenCalledTimes(2);
      expect(ran).toEqual([
        {
          ...fresh,
          [recoveryTarget]: { sessionKey: childSessionKey, createdAt: getSession(childSessionKey)!.createdAt },
        },
      ]);
    } finally {
      events.mockRestore();
    }
  });

  it("closes the selected request when two records refer to the same child", async () => {
    const fixture = seedPendingCreation();
    const deps = {
      publishPrompt: mock(async () => {}),
      publishEvent: mock(async () => {}),
      publishOutbound: mock(async () => {}),
    };
    await finalizeSlackThreadCreation(fixture.requestId, deps);
    const first = getSlackThreadLifecycle(fixture.requestId)!;
    createSlackThreadLifecycle({
      requestId: "slack-thread:duplicate-child",
      parentSessionKey: first.parentSessionKey,
      parentSessionName: first.parentSessionName,
      initiatorSessionKey: first.parentSessionKey,
      initiatorSessionName: first.parentSessionName,
      accountId: first.accountId,
      instanceId: first.instanceId,
      platformChatId: first.platformChatId,
      rootCanonicalChatId: first.rootCanonicalChatId,
      initialPrompt: "Second request",
    });
    markSlackThreadRootDelivered({
      requestId: "slack-thread:duplicate-child",
      providerThreadId: "1713000000.000200",
      canonicalRootMessageId: "second",
    });
    claimSlackThreadCreation({ requestId: "slack-thread:duplicate-child", claimId: "claim-duplicate", leaseMs: 1000 });
    completeSlackThreadCreation({
      requestId: "slack-thread:duplicate-child",
      claimId: "claim-duplicate",
      childSessionKey: first.childSessionKey!,
      childSessionName: first.childSessionName!,
      threadCanonicalChatId: first.threadCanonicalChatId!,
      promptPublishedAt: Date.now(),
    });
    await closeSlackThreadRecord(first, undefined, deps);
    expect(getSlackThreadLifecycle(first.requestId)?.status).toBe("closed");
    expect(getSlackThreadLifecycle("slack-thread:duplicate-child")?.status).toBe("open");
  });
  it("closes a pruned child's durable card without recreating the session", async () => {
    const fixture = seedPendingCreation();
    const jobs: ChannelOutboundJob[] = [];
    const deps = {
      publishPrompt: mock(async () => {}),
      publishEvent: mock(async () => {}),
      publishOutbound: mock(async (job: ChannelOutboundJob) => {
        jobs.push(job);
      }),
    };
    await finalizeSlackThreadCreation(fixture.requestId, deps);
    const child = getSession(`ravi-parent:thread:${fixture.threadTs}`)!;
    deleteSession(child.sessionKey);
    const record = findSlackThreadLifecycleByChildRef(child.name!)!;
    expect(record.childSessionKey).toBe(child.sessionKey);
    const result = await closeSlackThreadRecord(record, undefined, deps);
    expect(result.record.status).toBe("closed");
    expect(getSession(child.sessionKey)).toBeNull();
    expect(
      jobs.some(
        (job) =>
          job.request.content.type === "chat_action" &&
          job.request.content.actionId === "message.edit" &&
          job.request.content.threadCard?.status === "closed",
      ),
    ).toBe(true);
    expect((await closeSlackThreadRecord(record, undefined, deps)).changed).toBe(false);
    expect(findSlackThreadLifecycleByChildRef("unknown")).toBeNull();
  });

  it("reconciles capacity, verified pickup and progress, then fences a late edit after close", async () => {
    const fixture = seedPendingCreation();
    let now = Date.now();
    const jobs: ChannelOutboundJob[] = [];
    const deps = {
      publishPrompt: mock(async () => {}),
      publishEvent: mock(async () => {}),
      publishOutbound: mock(async (job: ChannelOutboundJob) => {
        jobs.push(job);
      }),
      now: () => now,
    };
    await finalizeSlackThreadCreation(fixture.requestId, deps);
    const record = getSlackThreadLifecycle(fixture.requestId)!;
    const sessionName = record.childSessionName!;
    const sessionKey = record.childSessionKey!;
    const live: SessionQueueLiveSnapshot = {
      takenAt: now,
      pool: { active: 0, limit: 2, backgroundLimit: 1, interactiveReserved: 1, pendingStarts: 0 },
      sessions: [],
      pendingStarts: [],
      credentialHolds: [],
    };
    let truncated = false;
    const tick = () =>
      refreshSlackThreadCards(
        [sessionKey],
        false,
        deps,
        async () => ({ live: { ...live, takenAt: now }, liveError: null }),
        () => ({
          items: [
            {
              sessionName,
              sessionKey,
              itemId: "a",
              eligibility: "eligible",
              refusedAt: record.createdAt,
              lane: "background",
            },
          ],
          truncated,
          coverage: { status: "ok", error: null },
        }),
      );
    const last = () => {
      const content = jobs.at(-1)!.request.content;
      if (content.type !== "chat_action" || content.actionId !== "message.edit") throw new Error("Expected card edit");
      return content;
    };
    await tick();
    expect(last().threadCard?.activity).toEqual({ kind: "queued", position: 1 });
    await tick();
    expect(jobs).toHaveLength(1);
    truncated = true;
    // Losing the place stays in the queued phase (review B8): it shows once the window passes.
    now += THREAD_CARD_COALESCE_MS + 1_000;
    await tick();
    expect(last().threadCard?.activity).toEqual({ kind: "queued" });
    live.sessions.push({
      sessionName,
      busy: true,
      activity: "turn",
      toolName: null,
      toolSince: null,
      heldMessages: 2,
      heldSince: now,
      lastActivity: now,
    });
    await tick();
    expect(last().threadCard?.activity).toEqual({ kind: "starting" });
    const turnId = "turn-card";
    upsertSessionTurn({ turnId, sessionKey, startedAt: now, updatedAt: now, status: "running" });
    const event = (eventType: string) =>
      recordSessionEvent({
        turnId,
        sessionKey,
        eventType,
        eventGroup: "runtime",
        timestamp: now,
        status: "complete",
        payloadJson: { text: "private detail" },
      });
    event("adapter.request");
    await tick();
    expect(last().threadCard?.activity).toEqual({ kind: "running", behind: 2 });
    // Progress never rewrites the root: ten operations over five minutes make no edit.
    await deliverCardEdit(last().threadCardRevision!, async () => "ok");
    const edits = jobs.length;
    for (let step = 0; step < 10; step += 1) {
      event("tool.end");
      now += 30_000;
      await tick();
    }
    expect(jobs).toHaveLength(edits);
    expect(last().threadCard?.note).toBeUndefined();
    expect(JSON.stringify(jobs)).not.toContain("private detail");
    const late = last().threadCardRevision!;
    await closeSlackThreadRecord(record, "feito", deps);
    expect(last().threadCard?.status).toBe("closed");
    const send = mock(async () => "sent");
    expect(await deliverCardEdit(last().threadCardRevision!, send)).toBe("sent");
    expect(await deliverCardEdit(late, send)).toBeNull();
    await tick();
    expect(send).toHaveBeenCalledTimes(1);
    expect(last().threadCard?.status).toBe("closed");

    // After a reopen the retained item may be a follow-up, not the bootstrap: no place.
    now += 1_000;
    reopenSlackThreadLifecycle(record.requestId, now);
    live.sessions.length = 0;
    truncated = false;
    await tick();
    expect(last().threadCard?.status).toBe("open");
    expect(last().threadCard?.activity).toEqual({ kind: "queued" });
  });

  it("rewrites a running root at most once per window, whatever changes inside the phase", async () => {
    const fixture = seedPendingCreation();
    await finalizeSlackThreadCreation(fixture.requestId, {
      publishPrompt: mock(async () => {}),
      publishEvent: mock(async () => {}),
      publishOutbound: mock(async () => {}),
    });
    const start = Date.now();
    const run = async (shown: (step: number) => [key: string, phase: string]) => {
      let claims = 0;
      // A 60-minute turn sampled every 30 seconds.
      for (let step = 0; step <= 120; step += 1) {
        const [key, phase] = shown(step);
        const revision = claimCardEdit(getSlackThreadLifecycle(fixture.requestId)!, key, phase, start + step * 30_000);
        if (!revision) continue;
        claims += 1;
        await deliverCardEdit(revision, async () => "ok");
      }
      return claims;
    };
    expect(THREAD_CARD_COALESCE_MS).toBe(5 * 60_000);
    // Held-message count changing every sample: the entry into running plus one rewrite per 5 minutes.
    expect(await run((step) => [`running:${step % 3}`, "running"])).toBeLessThanOrEqual(1 + 12);
    getDb().exec("DELETE FROM slack_thread_card_updates");
    // A flapping live snapshot (running, unavailable, running) is not a stream of transitions.
    expect(await run((step) => (step % 2 ? ["unknown", "unknown"] : ["running", "running"]))).toBeLessThanOrEqual(
      1 + 12,
    );
  });

  it("keeps a running root to one rewrite per window when held messages change, through the refresh path", async () => {
    const fixture = seedPendingCreation();
    let now = Date.now();
    const jobs: ChannelOutboundJob[] = [];
    const deps = {
      publishPrompt: mock(async () => {}),
      publishEvent: mock(async () => {}),
      publishOutbound: mock(async (job: ChannelOutboundJob) => {
        jobs.push(job);
      }),
      now: () => now,
    };
    await finalizeSlackThreadCreation(fixture.requestId, deps);
    const record = getSlackThreadLifecycle(fixture.requestId)!;
    const sessionKey = record.childSessionKey!;
    const sessionName = record.childSessionName!;
    const turnId = "turn-window";
    upsertSessionTurn({ turnId, sessionKey, startedAt: now, updatedAt: now, status: "running" });
    recordSessionEvent({
      turnId,
      sessionKey,
      eventType: "adapter.request",
      eventGroup: "runtime",
      timestamp: now,
      status: "complete",
      payloadJson: {},
    });
    const edits = () => jobs.filter((job) => isCardEdit(job));
    const behind = new Set<number>();
    // A 60-minute running turn sampled every 30 seconds, its held-message count changing on every sample.
    for (let step = 0; step <= 120; step += 1) {
      const held = step % 3;
      await refreshSlackThreadCards(
        [sessionKey],
        false,
        deps,
        async () => ({
          live: {
            ...emptyLive(),
            takenAt: now,
            sessions: [
              {
                sessionName,
                busy: true,
                activity: "turn",
                toolName: null,
                toolSince: null,
                heldMessages: held,
                heldSince: held ? now : null,
                lastActivity: now,
              },
            ],
          },
          liveError: null,
        }),
        emptyRetained,
      );
      const last = edits().at(-1);
      if (last && cardOf(last).threadCardRevision) {
        await deliverCardEdit(cardOf(last).threadCardRevision!, async () => "ok");
        const activity = cardOf(last).threadCard?.activity;
        if (activity?.kind === "running") behind.add(activity.behind);
      }
      now += 30_000;
    }
    // Mutant (2026-12-14 review B1): phase `running:${behind}` makes every sample a transition (~80 edits).
    expect(edits().every((job) => cardOf(job).threadCard?.activity?.kind === "running")).toBe(true);
    expect(edits().length).toBeGreaterThanOrEqual(2);
    expect(edits().length).toBeLessThanOrEqual(1 + 12);
    expect(behind.size).toBeGreaterThan(1);
  });

  it("keeps a ranked root to one rewrite per window when its place moves, through the refresh path", async () => {
    const fixture = seedPendingCreation();
    let now = Date.now();
    const jobs: ChannelOutboundJob[] = [];
    const deps = {
      publishPrompt: mock(async () => {}),
      publishEvent: mock(async () => {}),
      publishOutbound: mock(async (job: ChannelOutboundJob) => {
        jobs.push(job);
      }),
      now: () => now,
    };
    await finalizeSlackThreadCreation(fixture.requestId, deps);
    const record = getSlackThreadLifecycle(fixture.requestId)!;
    const sessionKey = record.childSessionKey!;
    const sessionName = record.childSessionName!;
    const edits = () => jobs.filter((job) => isCardEdit(job));
    const places = new Set<number>();
    for (let step = 0; step <= 120; step += 1) {
      const ahead = step % 3;
      const items = [
        ...Array.from({ length: ahead }, (_, index) => ({
          sessionName: `other-${index}`,
          sessionKey: `other-key-${index}`,
          itemId: `other-${index}`,
          eligibility: "eligible" as const,
          refusedAt: record.createdAt - 1_000,
          lane: "background" as const,
        })),
        {
          sessionName,
          sessionKey,
          itemId: "own",
          eligibility: "eligible" as const,
          refusedAt: record.createdAt,
          lane: "background" as const,
        },
      ];
      await refreshSlackThreadCards(
        [sessionKey],
        false,
        deps,
        async () => ({ live: { ...emptyLive(), takenAt: now }, liveError: null }),
        () => ({ items, truncated: false, coverage: { status: "ok" as const, error: null } }),
      );
      const last = edits().at(-1);
      if (last && cardOf(last).threadCardRevision) {
        await deliverCardEdit(cardOf(last).threadCardRevision!, async () => "ok");
        const activity = cardOf(last).threadCard?.activity;
        if (activity?.kind === "queued" && activity.position) places.add(activity.position);
      }
      now += 30_000;
    }
    // Mutant: phase = card key for a ranked root makes every move of the place a transition.
    expect(edits().every((job) => cardOf(job).threadCard?.activity?.kind === "queued")).toBe(true);
    expect(edits().length).toBeGreaterThanOrEqual(2);
    expect(edits().length).toBeLessThanOrEqual(1 + 12);
    expect(places.size).toBeGreaterThan(1);
  });

  it("keeps a queued root to one rewrite per window when the order read flaps between complete and timed out", async () => {
    const fixture = seedPendingCreation();
    let now = Date.now();
    const jobs: ChannelOutboundJob[] = [];
    const deps = {
      publishPrompt: mock(async () => {}),
      publishEvent: mock(async () => {}),
      publishOutbound: mock(async (job: ChannelOutboundJob) => {
        jobs.push(job);
      }),
      now: () => now,
    };
    await finalizeSlackThreadCreation(fixture.requestId, deps);
    const record = getSlackThreadLifecycle(fixture.requestId)!;
    const items = [
      {
        sessionName: record.childSessionName!,
        sessionKey: record.childSessionKey!,
        itemId: "own",
        eligibility: "eligible" as const,
        refusedAt: record.createdAt,
        lane: "background" as const,
      },
    ];
    const edits = () => jobs.filter((job) => isCardEdit(job));
    const shown = new Set<string>();
    // A single eligible start, first in its lane, no turn and no wait, for an hour: only the read flaps.
    for (let step = 0; step <= 120; step += 1) {
      const complete = step % 2 === 0;
      await refreshSlackThreadCards(
        [record.childSessionKey!],
        false,
        deps,
        async () =>
          complete
            ? { live: { ...emptyLive(), takenAt: now }, liveError: null }
            : { live: null, liveError: "runtime host did not answer within 2000 ms" },
        () => ({ items, truncated: false, coverage: { status: "ok" as const, error: null } }),
      );
      const last = edits().at(-1);
      if (last && cardOf(last).threadCardRevision) {
        await deliverCardEdit(cardOf(last).threadCardRevision!, async () => "ok");
        shown.add(JSON.stringify(cardOf(last).threadCard?.activity));
      }
      now += 30_000;
    }
    // Mutant: a known place as its own phase ("ranked") makes every read a transition (121 edits). Since review
    // B12 a timed-out read is "unknown" (never "Na fila" from the local list alone), shown at most once per window.
    expect(edits().every((job) => ["queued", "unknown"].includes(cardOf(job).threadCard?.activity?.kind ?? ""))).toBe(
      true,
    );
    expect(edits().length).toBeLessThanOrEqual(1 + 12);
    expect([...shown].some((activity) => JSON.parse(activity).kind === "queued")).toBe(true);
    expect(shown.size).toBeLessThanOrEqual(2);
  });

  it("keeps a reopened root running when a message arrives during the turn (anchor is the reopen, not updated_at)", async () => {
    const fixture = seedPendingCreation();
    let now = Date.now();
    const jobs: ChannelOutboundJob[] = [];
    const deps = {
      publishPrompt: mock(async () => {}),
      publishEvent: mock(async () => {}),
      publishOutbound: mock(async (job: ChannelOutboundJob) => {
        jobs.push(job);
      }),
      now: () => now,
    };
    await finalizeSlackThreadCreation(fixture.requestId, deps);
    const record = getSlackThreadLifecycle(fixture.requestId)!;
    await closeSlackThreadRecord(record, "feito", deps);
    const inbound = (seenAt: number) =>
      registerInboundSlackThread({
        requestId: record.requestId,
        parentSessionKey: record.parentSessionKey,
        parentSessionName: record.parentSessionName,
        childSessionKey: record.childSessionKey!,
        childSessionName: record.childSessionName!,
        accountId: record.accountId,
        instanceId: record.instanceId,
        platformChatId: record.platformChatId,
        threadCanonicalChatId: record.threadCanonicalChatId!,
        providerThreadId: record.providerThreadId!,
        seenAt,
      });
    // An inbound message reopens the closed thread: that instant is the open generation.
    now += 1_000;
    const reopenedAt = now;
    expect(inbound(now).reopenedAt).toBe(reopenedAt);
    const sessionKey = record.childSessionKey!;
    const sessionName = record.childSessionName!;
    const busy = (heldMessages: number) => ({
      live: {
        ...emptyLive(),
        takenAt: now,
        sessions: [
          {
            sessionName,
            busy: true,
            activity: "turn" as const,
            toolName: null,
            toolSince: null,
            heldMessages,
            heldSince: now,
            lastActivity: now,
          },
        ],
      },
      liveError: null,
    });
    now += 1_000;
    upsertSessionTurn({ turnId: "turn-reopened", sessionKey, startedAt: now, updatedAt: now, status: "running" });
    recordSessionEvent({
      turnId: "turn-reopened",
      sessionKey,
      eventType: "adapter.request",
      eventGroup: "runtime",
      timestamp: now,
      status: "complete",
    });
    const last = () => cardOf(jobs.filter((job) => isCardEdit(job)).at(-1)!);
    await refreshSlackThreadCards([sessionKey], false, deps, async () => busy(1), emptyRetained);
    expect(last().threadCard?.activity).toEqual({ kind: "running", behind: 1 });
    await deliverCardEdit(last().threadCardRevision!, async () => "ok");
    // A second message during the running turn moves updated_at, never the open generation.
    now += 1_000;
    expect(inbound(now).reopenedAt).toBe(reopenedAt);
    now += THREAD_CARD_COALESCE_MS + 1_000;
    await refreshSlackThreadCards([sessionKey], false, deps, async () => busy(2), emptyRetained);
    // Mutant: anchoring on updated_at hides the running turn and shows "Aguardando início" (starting).
    expect(last().threadCard?.activity).toEqual({ kind: "running", behind: 2 });
  });

  it("reconciles a reopened root through a retained supplement, a credential hold and timed-out reads", async () => {
    const fixture = seedPendingCreation();
    let now = Date.now();
    const jobs: ChannelOutboundJob[] = [];
    const deps = {
      publishPrompt: mock(async () => {}),
      publishEvent: mock(async () => {}),
      publishOutbound: mock(async (job: ChannelOutboundJob) => {
        jobs.push(job);
      }),
      now: () => now,
    };
    await finalizeSlackThreadCreation(fixture.requestId, deps);
    const record = getSlackThreadLifecycle(fixture.requestId)!;
    const sessionKey = record.childSessionKey!;
    const sessionName = record.childSessionName!;
    await closeSlackThreadRecord(record, "feito", deps);
    now += 1_000;
    reopenSlackThreadLifecycle(record.requestId, now);
    const edits = () => jobs.filter((job) => isCardEdit(job));
    const last = () => cardOf(edits().at(-1)!);
    const confirm = async () => {
      const revision = last().threadCardRevision;
      if (revision) await deliverCardEdit(revision, async () => "ok");
    };
    // The bootstrap turn of the reopened generation ran and finished; a supplement was saved before it ended.
    const savedAt = now + 1_000;
    upsertSessionTurn({
      turnId: "turn-bootstrap",
      sessionKey,
      startedAt: now + 2_000,
      updatedAt: now + 10_000,
      status: "complete",
      completedAt: now + 10_000,
    });
    now += 20_000;
    let items: { eligibility: "eligible" | "claimed" | "closing" }[] = [{ eligibility: "eligible" }];
    const retained = () => ({
      items: items.map((item) => ({
        sessionName,
        sessionKey,
        itemId: "supplement",
        refusedAt: savedAt,
        lane: "background" as const,
        ...item,
      })),
      truncated: false,
      coverage: { status: "ok" as const, error: null },
    });
    const idle = async () => ({ live: { ...emptyLive(), takenAt: now }, liveError: null });
    const held = async () => ({
      live: {
        ...emptyLive(),
        takenAt: now,
        credentialHolds: [{ sessionName, since: now, provider: null, model: null }],
      },
      liveError: null,
    });
    const timedOut = async () => ({ live: null, liveError: "runtime host did not answer within 2000 ms" });
    const refresh = (snapshot: typeof idle | typeof held | typeof timedOut) =>
      refreshSlackThreadCards([sessionKey], false, deps, snapshot, retained);

    // B9: the supplement is still owed after the bootstrap turn finished. Queued, never "Turno concluído".
    await refresh(idle);
    expect(last().threadCard?.activity).toEqual({ kind: "queued" });
    await confirm();
    // Consumed by its own resume: it leaves the card at once (a real phase change).
    items = [{ eligibility: "claimed" }];
    now += 30_000;
    await refresh(idle);
    expect(last().threadCard?.activity).toEqual({ kind: "idle" });
    await confirm();
    // A new message waits for a credential: shown at once.
    items = [];
    now += 30_000;
    await refresh(held);
    expect(last().threadCard?.activity).toEqual({ kind: "credential" });
    await confirm();
    // B10: the same hold read every 30 s for an hour, every other read timing out.
    const shown: string[] = [];
    const before = edits().length;
    for (let step = 0; step < 120; step += 1) {
      now += 30_000;
      await refresh(step % 2 ? held : timedOut);
      if (edits().length > before + shown.length) {
        shown.push(last().threadCard?.activity?.kind ?? "none");
        await confirm();
      }
    }
    // Mutant: falling back to the finished turn on a timed-out read shows "idle" and edits every read.
    expect(shown).not.toContain("idle");
    expect(shown.length).toBeLessThanOrEqual(12);
    // A superseded supplement never shows as queued either.
    items = [{ eligibility: "closing" }];
    now += THREAD_CARD_COALESCE_MS + 1_000;
    await refresh(idle);
    expect(last().threadCard?.activity).toEqual({ kind: "idle" });
  });

  it("never sends a close card once its thread reopened (CodeRabbit 4919927119)", async () => {
    const fixture = seedPendingCreation();
    const jobs: ChannelOutboundJob[] = [];
    const deps = {
      publishPrompt: mock(async () => {}),
      publishEvent: mock(async () => {}),
      publishOutbound: mock(async (job: ChannelOutboundJob) => {
        jobs.push(job);
      }),
    };
    await finalizeSlackThreadCreation(fixture.requestId, deps);
    await closeSlackThreadRecord(getSlackThreadLifecycle(fixture.requestId)!, "feito", deps);
    const close = cardOf(jobs.filter((job) => isCardEdit(job)).at(-1)!);
    expect(close.threadCard?.status).toBe("closed");
    // The reopen commits before its own card is claimed: the queued close edit reaches the consumer in that gap.
    reopenSlackThreadLifecycle(fixture.requestId);
    const send = mock(async () => "sent");
    // Mutant: a delivery check that reads only the revision sends the closed card to an open thread.
    expect(await deliverCardEdit(close.threadCardRevision!, send)).toBeNull();
    expect(send).not.toHaveBeenCalled();
  });

  it("keeps a wait card out of the sweep and retries it past the 8-claim cap (CodeRabbit 4919927129, 4919927152)", async () => {
    const fixture = seedPendingCreation();
    await finalizeSlackThreadCreation(fixture.requestId, {
      publishPrompt: mock(async () => {}),
      publishEvent: mock(async () => {}),
      publishOutbound: mock(async () => {}),
    });
    const waitState = JSON.stringify({ status: "waiting", waitingOn: "CI", note: "filipexyz/ravi#9102" });
    let now = Date.now();
    let claims = 0;
    for (let attempt = 0; attempt < 12; attempt += 1) {
      const revision = claimCardEdit(getSlackThreadLifecycle(fixture.requestId)!, "wait", "wait", now, waitState, true);
      if (revision) claims += 1;
      // Never in the sweep's due list: the sweep can neither take nor postpone the wait rule's retry.
      expect(dueCardRetries(now + 7_200_000)).not.toContain(fixture.requestId);
      now += 3_600_000;
    }
    // Mutant: the cap applied to waits stops at 8 and reports the never-shown card as shown.
    expect(claims).toBe(12);
    expect(isCardEditPending(fixture.requestId, "wait")).toBe(true);
  });

  it("never postpones a wait revision the wait rule claims while the sweep awaits its snapshot (CodeRabbit 4920076913)", async () => {
    const fixture = seedPendingCreation();
    let now = Date.now();
    const deps = {
      publishPrompt: mock(async () => {}),
      publishEvent: mock(async () => {}),
      publishOutbound: mock(async () => {}),
      now: () => now,
    };
    await finalizeSlackThreadCreation(fixture.requestId, deps);
    const record = getSlackThreadLifecycle(fixture.requestId)!;
    // An activity revision is due: the sweep selects it.
    expect(claimCardEdit(record, "owed", "running", now)).not.toBeNull();
    now += 120_000;
    expect(dueCardRetries(now)).toContain(fixture.requestId);
    const waitState = JSON.stringify({ status: "waiting", waitingOn: "CI", note: "filipexyz/ravi#9103" });
    let waitClaimedAt = 0;
    await refreshSlackThreadCards(
      [],
      true,
      deps,
      async () => {
        // While the sweep awaits its snapshot, a wait starts and the wait rule claims its card.
        dbCreateTrigger({
          name: "gh-follow:filipexyz/ravi#9103",
          topic: "ravi.watch.github.>",
          message: "follow",
          replySession: record.childSessionName!,
        });
        waitClaimedAt = now;
        expect(
          claimCardEdit(getSlackThreadLifecycle(fixture.requestId)!, "wait", "wait", now, waitState, true),
        ).not.toBeNull();
        return { live: { ...emptyLive(), takenAt: now }, liveError: null };
      },
      emptyRetained,
    );
    const row = getDb()
      .query("SELECT retry_at FROM slack_thread_card_updates WHERE request_id=?")
      .get(fixture.requestId) as { retry_at: number };
    // Mutant: postponing by request id moves the wait rule's retry from 2 to 10 minutes.
    expect(row.retry_at).toBe(waitClaimedAt + 120_000);
    expect(isCardEditPending(fixture.requestId, "wait")).toBe(true);
  });

  it("retries a refused wait card shown through the wait rule past the 8-claim cap (round 9 N2a)", async () => {
    const fixture = seedPendingCreation();
    let now = Date.now();
    const jobs: ChannelOutboundJob[] = [];
    const deps = {
      publishPrompt: mock(async () => {}),
      publishEvent: mock(async () => {}),
      // Slack never confirms the edit: every attempt stays owed.
      publishOutbound: mock(async (job: ChannelOutboundJob) => {
        jobs.push(job);
      }),
      now: () => now,
    };
    await finalizeSlackThreadCreation(fixture.requestId, deps);
    jobs.length = 0;
    for (let attempt = 0; attempt < 12; attempt += 1) {
      // Each call is the wait rule's next retry: the enqueue is accepted, the edit is never confirmed.
      await updateSlackThreadCard(
        getSlackThreadLifecycle(fixture.requestId)!,
        { status: "waiting", waitingOn: "CI", note: "filipexyz/ravi#9104" },
        deps,
      );
      now += 3_600_000;
    }
    // Mutant: claiming the wait capped (uncapped=false in updateSlackThreadCard) stops at 8 edits.
    expect(jobs.filter((job) => isCardEdit(job))).toHaveLength(12);
  });

  it("reports a wait card whose claim throws as not shown, so the wait rule retries it (CodeRabbit 4920731055)", async () => {
    const fixture = seedPendingCreation();
    const jobs: ChannelOutboundJob[] = [];
    const deps = {
      publishPrompt: mock(async () => {}),
      publishEvent: mock(async () => {}),
      publishOutbound: mock(async (job: ChannelOutboundJob) => {
        jobs.push(job);
      }),
    };
    await finalizeSlackThreadCreation(fixture.requestId, deps);
    jobs.length = 0;
    const wait = { status: "waiting" as const, waitingOn: "CI", note: "filipexyz/ravi#9105" };
    // The claim's write fails before any revision or job exists.
    getDb().run(`CREATE TEMP TRIGGER refuse_card_claim BEFORE INSERT ON slack_thread_card_updates
      BEGIN SELECT RAISE(ABORT, 'card claim refused'); END`);
    try {
      // Mutant: a claim outside the guarded path rejects, and the wait rule keeps the wait recorded as shown.
      expect(await updateSlackThreadCard(getSlackThreadLifecycle(fixture.requestId)!, wait, deps)).toBe(false);
      expect(jobs).toHaveLength(0);
    } finally {
      getDb().run("DROP TRIGGER IF EXISTS refuse_card_claim");
    }
    // The database recovers: the unchanged wait is claimed and enqueued.
    expect(await updateSlackThreadCard(getSlackThreadLifecycle(fixture.requestId)!, wait, deps)).toBe(true);
    expect(jobs.filter((job) => isCardEdit(job))).toHaveLength(1);
  });

  it("projects due roots before ordinary candidates in a sweep (round 9 N2b)", async () => {
    const a = seedPendingCreation({ requestId: "slack-thread:card-a", threadTs: "1713000000.000101" });
    const b = seedPendingCreation({ requestId: "slack-thread:card-b", threadTs: "1713000000.000102" });
    let now = Date.now();
    const jobs: ChannelOutboundJob[] = [];
    const deps = {
      publishPrompt: mock(async () => {}),
      publishEvent: mock(async () => {}),
      publishOutbound: mock(async (job: ChannelOutboundJob) => {
        jobs.push(job);
      }),
      now: () => now,
    };
    await finalizeSlackThreadCreation(a.requestId, deps);
    await finalizeSlackThreadCreation(b.requestId, deps);
    // Only b owes an edit; a comes first in the ordinary candidate order (same checked_at, smaller id).
    expect(claimCardEdit(getSlackThreadLifecycle(b.requestId)!, "owed", "running", now)).not.toBeNull();
    now += 360_000;
    expect(dueCardRetries(now)).toEqual([b.requestId]);
    jobs.length = 0;
    const roots = [a, b].map((fixture) => getSlackThreadLifecycle(fixture.requestId)!);
    await refreshSlackThreadCards(
      [],
      true,
      deps,
      async () => ({ live: { ...emptyLive(), takenAt: now }, liveError: null }),
      () => ({
        items: roots.map((root, index) => ({
          sessionName: root.childSessionName!,
          sessionKey: root.childSessionKey!,
          itemId: `item-${index}`,
          eligibility: "eligible" as const,
          refusedAt: root.createdAt,
          lane: "background" as const,
        })),
        truncated: false,
        coverage: { status: "ok" as const, error: null },
      }),
    );
    const edited = jobs.filter((job) => isCardEdit(job)).map((job) => cardOf(job).providerMessageId);
    // Mutant: [...candidates, ...retries] publishes a before the owed b.
    expect(edited).toEqual(["1713000000.000102", "1713000000.000101"]);
  });

  it("schedules a card refresh on an interruption, a queued status and a held dispatch only (round 9 N2c)", () => {
    // Mutant: dropping turn.interrupted leaves an interrupted root showing its old phase.
    expect(isThreadCardRefreshHint("turn.interrupted", undefined)).toBe(true);
    expect(isThreadCardRefreshHint("status", "queued")).toBe(true);
    // The dispatcher holds a prompt behind a pending start (CodeRabbit 4920731067).
    expect(isThreadCardRefreshHint("dispatch.queued", undefined)).toBe(true);
    expect(isThreadCardRefreshHint("status", "running")).toBe(false);
    expect(isThreadCardRefreshHint("stream.chunk", undefined)).toBe(false);
    expect(isThreadCardRefreshHint(undefined, "queued")).toBe(false);
  });

  it("lets a due root skipped on a stale batch yield its slot for a minute (CodeRabbit 4919927142)", async () => {
    const fixture = seedPendingCreation();
    let now = Date.now();
    const deps = {
      publishPrompt: mock(async () => {}),
      publishEvent: mock(async () => {}),
      publishOutbound: mock(async () => {}),
      now: () => now,
    };
    await finalizeSlackThreadCreation(fixture.requestId, deps);
    expect(claimCardEdit(getSlackThreadLifecycle(fixture.requestId)!, "owed", "running", now)).not.toBeNull();
    now += 120_000;
    expect(dueCardRetries(now)).toContain(fixture.requestId);
    // The snapshot was taken 20 s ago: the root is not projected from it.
    await refreshSlackThreadCards(
      [],
      true,
      deps,
      async () => ({ live: { ...emptyLive(), takenAt: now - 20_000 }, liveError: null }),
      emptyRetained,
    );
    // Mutant: a skip without postponing leaves it at the head of the due list for every sweep.
    expect(dueCardRetries(now)).not.toContain(fixture.requestId);
    expect(dueCardRetries(now + 60_000)).toContain(fixture.requestId);
  });

  it("shows unavailable data once after five minutes without live reads, then the failure again (round 8 N1)", async () => {
    const fixture = seedPendingCreation();
    let now = Date.now();
    const jobs: ChannelOutboundJob[] = [];
    const deps = {
      publishPrompt: mock(async () => {}),
      publishEvent: mock(async () => {}),
      publishOutbound: mock(async (job: ChannelOutboundJob) => {
        jobs.push(job);
      }),
      now: () => now,
    };
    await finalizeSlackThreadCreation(fixture.requestId, deps);
    const record = getSlackThreadLifecycle(fixture.requestId)!;
    const sessionKey = record.childSessionKey!;
    upsertSessionTurn({
      turnId: "turn-failed",
      sessionKey,
      startedAt: now,
      updatedAt: now + 1_000,
      status: "failed",
      completedAt: now + 1_000,
    });
    now += 2_000;
    const edits = () => jobs.filter((job) => isCardEdit(job));
    const kinds = () => edits().map((job) => cardOf(job).threadCard?.activity?.kind);
    const refresh = async (live: boolean) => {
      await refreshSlackThreadCards(
        [sessionKey],
        false,
        deps,
        async () =>
          live
            ? { live: { ...emptyLive(), takenAt: now }, liveError: null }
            : { live: null, liveError: "runtime host did not answer within 2000 ms" },
        emptyRetained,
      );
      const revision = cardOf(edits().at(-1)!).threadCardRevision;
      if (revision) await deliverCardEdit(revision, async () => "ok");
    };
    await refresh(true);
    expect(kinds()).toEqual(["failed"]);
    // Six minutes of timed-out reads: one edit, once the window passes, never one per read.
    for (let step = 0; step < 12; step += 1) {
      now += 30_000;
      await refresh(false);
    }
    expect(kinds()).toEqual(["failed", "unknown"]);
    // Live data back after the window: the durable failure again, one edit.
    now += THREAD_CARD_COALESCE_MS;
    await refresh(true);
    await refresh(true);
    expect(kinds()).toEqual(["failed", "unknown", "failed"]);
  });

  it("queues a supplement the real resume classifier still owes after its sibling's turn ended (round 8 N2)", async () => {
    const fixture = seedPendingCreation();
    const t0 = Date.now();
    const now = t0 + 10_000;
    const jobs: ChannelOutboundJob[] = [];
    const deps = {
      publishPrompt: mock(async () => {}),
      publishEvent: mock(async () => {}),
      publishOutbound: mock(async (job: ChannelOutboundJob) => {
        jobs.push(job);
      }),
      now: () => now,
    };
    await finalizeSlackThreadCreation(fixture.requestId, deps);
    const record = getSlackThreadLifecycle(fixture.requestId)!;
    const sessionName = record.childSessionName!;
    const capacity = {
      lane: "background" as const,
      reason: "background_limit" as const,
      active: 8,
      reserved: 0,
      max: 12,
      backgroundLimit: 8,
      queuePosition: null,
      occupants: [],
      largestConsumer: null,
    };
    const save = (prompt: string, occurredAt: number) => {
      const { item } = preserveRejectedRuntimeStart({
        key: `runtime-start:${sessionName}:${prompt}`,
        sessionName,
        prompt: { prompt },
        capacity,
      });
      getDb().prepare("UPDATE inbox_items SET occurred_at = ? WHERE id = ?").run(occurredAt, item.id);
      return item;
    };
    // A and B were both refused for capacity; A's resume was claimed, its turn started after the claim and ended.
    const first = save("primeiro", t0 - 120_000);
    const second = save("segundo", t0 - 60_000);
    expect(claimRetainedStart(first.id, ["open"], "resume_claimed")).toBe(true);
    // A's resumed turn starts after the claim, so it does not supersede B (firstSiblingResumeClaimAfter).
    upsertSessionTurn({
      turnId: "turn-first",
      sessionKey: record.childSessionKey!,
      startedAt: t0 + 1_000,
      updatedAt: t0 + 5_000,
      status: "complete",
      completedAt: t0 + 5_000,
    });
    const last = () => cardOf(jobs.filter((job) => isCardEdit(job)).at(-1)!);
    const idle = async () => ({ live: { ...emptyLive(), takenAt: now }, liveError: null });
    // Default retained reader: eligibility comes from classifyRetainedStart, not from the test.
    await refreshSlackThreadCards([record.childSessionKey!], false, deps, idle);
    expect(last().threadCard?.activity).toEqual({ kind: "queued" });
    await deliverCardEdit(last().threadCardRevision!, async () => "ok");
    // Its own resume claims it: it leaves the card.
    expect(claimRetainedStart(second.id, ["open"], "resume_claimed")).toBe(true);
    await refreshSlackThreadCards([record.childSessionKey!], false, deps, idle);
    expect(last().threadCard?.activity).toEqual({ kind: "idle" });
  });

  it("keeps a running root steady through timed-out reads while the real classifier owes a supplement (review B11)", async () => {
    const fixture = seedPendingCreation();
    const t0 = Date.now();
    let now = t0 + 10_000;
    const jobs: ChannelOutboundJob[] = [];
    const deps = {
      publishPrompt: mock(async () => {}),
      publishEvent: mock(async () => {}),
      publishOutbound: mock(async (job: ChannelOutboundJob) => {
        jobs.push(job);
      }),
      now: () => now,
    };
    await finalizeSlackThreadCreation(fixture.requestId, deps);
    const record = getSlackThreadLifecycle(fixture.requestId)!;
    const sessionName = record.childSessionName!;
    const sessionKey = record.childSessionKey!;
    const capacity = {
      lane: "background" as const,
      reason: "background_limit",
      active: 8,
      reserved: 0,
      max: 12,
      backgroundLimit: 8,
      queuePosition: null,
      occupants: [],
      largestConsumer: null,
    };
    const save = (prompt: string, occurredAt: number) => {
      const { item } = preserveRejectedRuntimeStart({
        key: `runtime-start:${sessionName}:${prompt}`,
        sessionName,
        prompt: { prompt },
        capacity,
      });
      getDb().prepare("UPDATE inbox_items SET occurred_at = ? WHERE id = ?").run(occurredAt, item.id);
      return item;
    };
    // A's resume was claimed and its turn is running; B, saved before that claim, is still owed by the classifier.
    const first = save("primeiro", t0 - 120_000);
    const second = save("segundo", t0 - 60_000);
    expect(claimRetainedStart(first.id, ["open"], "resume_claimed")).toBe(true);
    upsertSessionTurn({
      turnId: "turn-a",
      sessionKey,
      startedAt: t0 + 1_000,
      updatedAt: t0 + 1_000,
      status: "running",
    });
    recordSessionEvent({
      turnId: "turn-a",
      sessionKey,
      eventType: "adapter.request",
      eventGroup: "runtime",
      timestamp: t0 + 1_000,
      status: "complete",
    });
    const running = async () => ({
      live: {
        ...emptyLive(),
        takenAt: now,
        sessions: [
          {
            sessionName,
            busy: true,
            activity: "turn" as const,
            toolName: null,
            toolSince: null,
            heldMessages: 0,
            heldSince: null,
            lastActivity: now,
          },
        ],
      },
      liveError: null,
    });
    const idle = async () => ({ live: { ...emptyLive(), takenAt: now }, liveError: null });
    const timedOut = async () => ({ live: null, liveError: "runtime host did not answer within 2000 ms" });
    const edits = () => jobs.filter((job) => isCardEdit(job));
    const last = () => cardOf(edits().at(-1)!);
    // Default retained reader: B's eligibility is classifyRetainedStart's.
    const refresh = async (snapshot: typeof running | typeof idle | typeof timedOut) => {
      await refreshSlackThreadCards([sessionKey], false, deps, snapshot);
      const revision = last().threadCardRevision;
      if (revision) await deliverCardEdit(revision, async () => "ok");
    };
    await refresh(running);
    expect(last().threadCard?.activity).toEqual({ kind: "running", behind: 0 });
    const steady = edits().length;
    // Timed-out and good reads alternate every 10 s up to just before the 5-minute window ends (290 s): a rewrite
    // that starts after two minutes is caught. The boundary itself has its own test (five minutes without live reads).
    for (let step = 0; step < 29; step += 1) {
      now += 10_000;
      await refresh(step % 2 ? running : timedOut);
    }
    // Mutant: an eligible supplement checked before the unknown open turn shows "Na fila" and back (2 edits per pair).
    expect(edits().length).toBe(steady);
    // A real change is never held by the window: A finishes and B, still owed, shows at once.
    upsertSessionTurn({
      turnId: "turn-a",
      sessionKey,
      startedAt: t0 + 1_000,
      updatedAt: now,
      status: "complete",
      completedAt: now,
    });
    now += 1_000;
    await refresh(idle);
    expect(last().threadCard?.activity).toEqual({ kind: "queued" });
    // A timed-out read after the turn ended keeps B queued (local retained list), no flap to the ending.
    now += 10_000;
    await refresh(timedOut);
    expect(last().threadCard?.activity).toEqual({ kind: "queued" });
    // Its own resume claims it: it leaves the card.
    expect(claimRetainedStart(second.id, ["open"], "resume_claimed")).toBe(true);
    now += 1_000;
    await refresh(idle);
    expect(last().threadCard?.activity).toEqual({ kind: "idle" });
  });

  /**
   * Review B12 at 26ca5c8, generalized: a timed-out live read never decides a concrete phase. For each steady
   * state (a stable queue, a credential wait before the first turn, an open turn), through refreshSlackThreadCards
   * with the real retained reader and every edit confirmed: good and timed-out reads alternating every 10 s stay
   * silent for the whole 5-minute window; a real change read live shows at once; and over the next hour the same
   * alternation rewrites at most 12 times, only between the live phase and "unknown".
   */
  describe("timed-out reads against each steady state (review B12)", () => {
    type Live = { live: SessionQueueLiveSnapshot | null; liveError: string | null };
    type Row = {
      name: string;
      kind: string;
      /** Saves the retained items and turns for this state; returns the live read of the steady state. */
      setup: (ctx: {
        requestId: string;
        sessionName: string;
        sessionKey: string;
        t0: number;
        now: () => number;
      }) => () => Live;
      /** A real change read live, and the phase it must show at once. */
      change: {
        apply: (ctx: { sessionName: string; sessionKey: string; t0: number; now: () => number }) => () => Live;
        kind: string;
      };
    };
    const capacity = {
      lane: "background" as const,
      reason: "background_limit",
      active: 8,
      reserved: 0,
      max: 12,
      backgroundLimit: 8,
      queuePosition: null,
      occupants: [],
      largestConsumer: null,
    };
    const save = (sessionName: string, prompt: string, occurredAt: number, waitingForBootstrap?: string) => {
      const { item } = preserveRejectedRuntimeStart({
        key: `runtime-start:${sessionName}:${prompt}`,
        sessionName,
        prompt: { prompt },
        capacity,
        ...(waitingForBootstrap ? { waitingForBootstrap } : {}),
      });
      getDb().prepare("UPDATE inbox_items SET occurred_at = ? WHERE id = ?").run(occurredAt, item.id);
      return item;
    };
    const idleRead = (now: () => number) => (): Live => ({ live: { ...emptyLive(), takenAt: now() }, liveError: null });
    const holdRead = (sessionName: string, now: () => number) => (): Live => ({
      live: {
        ...emptyLive(),
        takenAt: now(),
        credentialHolds: [{ sessionName, since: now(), provider: null, model: null }],
      },
      liveError: null,
    });
    const runningRead = (sessionName: string, now: () => number) => (): Live => ({
      live: {
        ...emptyLive(),
        takenAt: now(),
        sessions: [
          {
            sessionName,
            busy: true,
            activity: "turn" as const,
            toolName: null,
            toolSince: null,
            heldMessages: 0,
            heldSince: null,
            lastActivity: now(),
          },
        ],
      },
      liveError: null,
    });
    const timedOut = (): Live => ({ live: null, liveError: "runtime host did not answer within 2000 ms" });

    const rows: Row[] = [
      {
        name: "credential wait before the first turn: A held, B saved with waitingForBootstrap (the review case)",
        kind: "credential",
        setup: ({ sessionName, t0, now }) => {
          save(sessionName, "primeiro", t0 - 120_000);
          save(sessionName, "segundo", t0 - 60_000, "receipt-a");
          return holdRead(sessionName, now);
        },
        // The credential comes back: read live, A and B are still owed.
        change: { apply: ({ now }) => idleRead(now), kind: "queued" },
      },
      {
        name: "stable queue before the first turn",
        kind: "queued",
        setup: ({ sessionName, t0, now }) => {
          save(sessionName, "primeiro", t0 - 120_000);
          save(sessionName, "segundo", t0 - 60_000, "receipt-a");
          return idleRead(now);
        },
        change: {
          apply: ({ sessionName, now }) => holdRead(sessionName, now),
          kind: "credential",
        },
      },
      {
        name: "open turn with an owed supplement",
        kind: "running",
        setup: ({ sessionName, sessionKey, t0, now }) => {
          const first = save(sessionName, "primeiro", t0 - 120_000);
          save(sessionName, "segundo", t0 - 60_000);
          expect(claimRetainedStart(first.id, ["open"], "resume_claimed")).toBe(true);
          upsertSessionTurn({
            turnId: "turn-a",
            sessionKey,
            startedAt: t0 + 1_000,
            updatedAt: t0 + 1_000,
            status: "running",
          });
          recordSessionEvent({
            turnId: "turn-a",
            sessionKey,
            eventType: "adapter.request",
            eventGroup: "runtime",
            timestamp: t0 + 1_000,
            status: "complete",
          });
          return runningRead(sessionName, now);
        },
        // The turn ends and B, still owed, shows at once (B9).
        change: {
          apply: ({ sessionKey, t0, now }) => {
            upsertSessionTurn({
              turnId: "turn-a",
              sessionKey,
              startedAt: t0 + 1_000,
              updatedAt: now(),
              status: "complete",
              completedAt: now(),
            });
            return idleRead(now);
          },
          kind: "queued",
        },
      },
      {
        // Round 13 B1: a finished turn that needs attention and an owed supplement. Read live: "Na fila" (the
        // supplement comes first). Mutant: "attention" on a timed-out read edits on every read.
        name: "finished turn needing attention with an owed supplement (round 13 B1)",
        kind: "queued",
        setup: ({ requestId, sessionName, sessionKey, t0, now }) => {
          const first = save(sessionName, "primeiro", t0 - 120_000);
          supplement = save(sessionName, "segundo", t0 - 60_000).id;
          expect(claimRetainedStart(first.id, ["open"], "resume_claimed")).toBe(true);
          upsertSessionTurn({
            turnId: "turn-a",
            sessionKey,
            startedAt: t0 + 1_000,
            updatedAt: t0 + 5_000,
            status: "failed",
            completedAt: t0 + 5_000,
          });
          recordSessionEvent({
            turnId: "turn-a",
            sessionKey,
            eventType: "adapter.request",
            eventGroup: "runtime",
            timestamp: t0 + 1_000,
            status: "complete",
          });
          saveThreadTurnHealth(requestId, {
            turnId: "turn-a",
            state: "attention",
            reason: "failed",
            since: t0 + 5_000,
            lastSignalAt: null,
            checkedAt: t0 + 5_000,
          });
          return idleRead(now);
        },
        // Its own resume claims the supplement: read live, the failure of the finished turn shows at once.
        change: {
          apply: ({ now }) => {
            expect(claimRetainedStart(supplement, ["open"], "resume_claimed")).toBe(true);
            return idleRead(now);
          },
          kind: "failed",
        },
      },
    ];
    let supplement = "";

    it.each(rows.map((row) => [row.name, row] as const))("%s", async (_name, row) => {
      const fixture = seedPendingCreation();
      const t0 = Date.now();
      let at = t0 + 10_000;
      const now = () => at;
      const jobs: ChannelOutboundJob[] = [];
      const deps = {
        publishPrompt: mock(async () => {}),
        publishEvent: mock(async () => {}),
        publishOutbound: mock(async (job: ChannelOutboundJob) => {
          jobs.push(job);
        }),
        now,
      };
      await finalizeSlackThreadCreation(fixture.requestId, deps);
      const record = getSlackThreadLifecycle(fixture.requestId)!;
      const sessionName = record.childSessionName!;
      const sessionKey = record.childSessionKey!;
      const edits = () => jobs.filter((job) => isCardEdit(job));
      const kindOf = (job: ChannelOutboundJob): string => cardOf(job).threadCard?.activity?.kind ?? "none";
      // Default retained reader: eligibility is classifyRetainedStart's. Every edit is confirmed.
      const refresh = async (read: () => Live) => {
        const before = edits().length;
        await refreshSlackThreadCards([sessionKey], false, deps, async () => read() as never);
        if (edits().length > before) {
          // Every edit carries its revision and its delivery succeeds (Codex N5).
          const revision = cardOf(edits().at(-1)!).threadCardRevision;
          expect(revision).toBeTruthy();
          expect(await deliverCardEdit(revision!, async () => "ok")).toBe("ok");
        }
      };

      const steady = row.setup({ requestId: fixture.requestId, sessionName, sessionKey, t0, now });
      await refresh(steady);
      expect(edits().map(kindOf)).toEqual([row.kind]);
      // Inside the window: good and timed-out reads alternate every 10 s up to 290 s. Mutant: deriving "Na fila" from
      // the local retained list on a timed-out read edits on every read (B12), or over an open turn (B11).
      for (let step = 0; step < 29; step += 1) {
        at += 10_000;
        await refresh(step % 2 ? steady : timedOut);
      }
      expect(edits().map(kindOf)).toEqual([row.kind]);
      // A real change, read live, is never held by the window.
      at += 5_000;
      const changed = row.change.apply({ sessionName, sessionKey, t0, now });
      await refresh(changed);
      expect(edits().map(kindOf)).toEqual([row.kind, row.change.kind]);
      // Outside the window: the same alternation for an hour rewrites at most 12 times, only to "unknown" and back.
      const settled = edits().length;
      for (let step = 0; step < 120; step += 1) {
        at += 30_000;
        await refresh(step % 2 ? changed : timedOut);
      }
      const later = edits().slice(settled).map(kindOf);
      expect(later.length).toBeLessThanOrEqual(12);
      // Not vacuous: the hour of alternation does reach unknown and back, once per window at most.
      expect(later).toContain("unknown");
      expect(later.every((kind) => kind === row.change.kind || kind === "unknown")).toBe(true);
    });
  });

  /**
   * Codex B13 at 158510e (with Sonnet B1): a finished failed or timed-out turn whose attention the real health
   * reconciler persisted, with no retained item and with an owed one. Read live: the failure, or "Na fila" ahead of
   * it. A timed-out read projects unknown (never "attention"): no edit at 30 s and 60 s; after five minutes of
   * continuous loss exactly one edit to unknown; once reads are good again, exactly one edit back after the next
   * window. Every edit is confirmed. Mutant: restoring `attention ? "attention" : "unknown"` edits at 30 s.
   */
  describe("a finished turn whose attention the health reconciler persisted (Codex B13)", () => {
    const cases = (["failed", "timeout"] as const).flatMap((status) =>
      [false, true].map(
        (owed) => [`${status}, ${owed ? "owed supplement" : "no retained item"}`, status, owed] as const,
      ),
    );
    it.each(cases)("%s", async (_name, status, owed) => {
      const fixture = seedPendingCreation();
      const t0 = Date.now();
      let at = t0 + 10 * 60_000;
      const now = () => at;
      const jobs: ChannelOutboundJob[] = [];
      const deps = {
        publishPrompt: mock(async () => {}),
        publishEvent: mock(async () => {}),
        publishOutbound: mock(async (job: ChannelOutboundJob) => {
          jobs.push(job);
        }),
        now,
      };
      await finalizeSlackThreadCreation(fixture.requestId, deps);
      const record = getSlackThreadLifecycle(fixture.requestId)!;
      const sessionName = record.childSessionName!;
      const sessionKey = record.childSessionKey!;
      if (owed) {
        // As in B11: A's resume was claimed and ran the turn; B, saved before that claim, is still owed.
        const capacity = {
          lane: "background" as const,
          reason: "background_limit",
          active: 8,
          reserved: 0,
          max: 12,
          backgroundLimit: 8,
          queuePosition: null,
          occupants: [],
          largestConsumer: null,
        };
        const save = (prompt: string, occurredAt: number) => {
          const { item } = preserveRejectedRuntimeStart({
            key: `runtime-start:${sessionName}:${prompt}`,
            sessionName,
            prompt: { prompt },
            capacity,
          });
          getDb().prepare("UPDATE inbox_items SET occurred_at = ? WHERE id = ?").run(occurredAt, item.id);
          return item;
        };
        const first = save("primeiro", t0 - 120_000);
        save("segundo", t0 - 60_000);
        expect(claimRetainedStart(first.id, ["open"], "resume_claimed")).toBe(true);
      }
      // The turn ran (its adapter.request recorded) and ended failed or timed out a minute ago.
      upsertSessionTurn({
        turnId: "turn-a",
        sessionKey,
        sessionName,
        status,
        startedAt: t0 + 1_000,
        updatedAt: at - 61_000,
        completedAt: at - 61_000,
      });
      recordSessionEvent({
        turnId: "turn-a",
        sessionKey,
        eventType: "adapter.request",
        eventGroup: "runtime",
        timestamp: t0 + 1_000,
        status: "complete",
      });
      // The real reconciler (the gateway's 30 s tick) persists the health: attention for this very turn.
      await reconcileSlackThreadLifecycle(deps);
      // Whatever the reconciler itself showed on the root is confirmed, then only the refresh is observed.
      for (const job of jobs.filter((candidate) => isCardEdit(candidate))) {
        const revision = cardOf(job).threadCardRevision;
        if (revision) await deliverCardEdit(revision, async () => "ok");
      }
      jobs.length = 0;
      const { getThreadTurnHealth } = await import("./thread-turn-health-store.js");
      expect(getThreadTurnHealth(fixture.requestId)).toMatchObject({
        turnId: "turn-a",
        state: "attention",
        reason: "failed",
      });

      const live = (): { live: SessionQueueLiveSnapshot; liveError: null } => ({
        live: { ...emptyLive(), takenAt: at },
        liveError: null,
      });
      const timedOut = () => ({ live: null, liveError: "runtime host did not answer within 2000 ms" });
      const edits = () => jobs.filter((job) => isCardEdit(job));
      const kinds = () => edits().map((job): string => cardOf(job).threadCard?.activity?.kind ?? "none");
      const refresh = async (read: typeof live | typeof timedOut) => {
        const before = edits().length;
        await refreshSlackThreadCards([sessionKey], false, deps, async () => read() as never);
        if (edits().length > before) {
          // Every edit carries its revision and its delivery succeeds (N5).
          const revision = cardOf(edits().at(-1)!).threadCardRevision;
          expect(revision).toBeTruthy();
          expect(await deliverCardEdit(revision!, async () => "ok")).toBe("ok");
        }
      };
      const livePhase = owed ? "queued" : "failed";

      await refresh(live);
      expect(kinds()).toEqual([livePhase]);
      // 30 s: the read times out. 60 s: a good read again. Neither edits.
      at += 30_000;
      await refresh(timedOut);
      at += 30_000;
      await refresh(live);
      expect(kinds()).toEqual([livePhase]);
      // Continuous loss for five minutes: exactly one edit, to unknown, once the window has passed.
      for (let step = 0; step < 10; step += 1) {
        at += 30_000;
        await refresh(timedOut);
      }
      expect(kinds()).toEqual([livePhase, "unknown"]);
      // Good reads again: the card stays unknown inside the next window, then exactly one edit back.
      for (let step = 0; step < 11; step += 1) {
        at += 30_000;
        await refresh(live);
      }
      expect(kinds()).toEqual([livePhase, "unknown", livePhase]);
    });
  });

  it("stops retrying an edit Slack refused 8 times, and postpones a due root it cannot project", async () => {
    const fixture = seedPendingCreation();
    await finalizeSlackThreadCreation(fixture.requestId, {
      publishPrompt: mock(async () => {}),
      publishEvent: mock(async () => {}),
      publishOutbound: mock(async () => {}),
    });
    const record = getSlackThreadLifecycle(fixture.requestId)!;
    let now = Date.now();
    let claims = 0;
    for (let attempt = 0; attempt < 12; attempt += 1) {
      const revision = claimCardEdit(getSlackThreadLifecycle(fixture.requestId)!, "same", "running", now);
      // The consumer could not deliver it: the claim's backoff leaves it due later.
      if (revision) claims += 1;
      now += 3_600_000;
    }
    expect(claims).toBe(8);
    expect(dueCardRetries(now)).not.toContain(record.requestId);

    // A due root whose binding no longer projects leaves the due list for 10 minutes, not every sweep.
    getDb().exec("DELETE FROM slack_thread_card_updates");
    expect(claimCardEdit(getSlackThreadLifecycle(fixture.requestId)!, "due", "running", now)).not.toBeNull();
    const sweepAt = now + 120_000;
    expect(dueCardRetries(sweepAt)).toContain(record.requestId);
    // The child session is gone: the root no longer projects.
    deleteSession(record.childSessionKey!);
    await refreshSlackThreadCards(
      [],
      true,
      {
        publishPrompt: mock(async () => {}),
        publishEvent: mock(async () => {}),
        publishOutbound: mock(async () => {}),
        now: () => sweepAt,
      },
      async () => ({ live: emptyLive(), liveError: null }),
      emptyRetained,
    );
    expect(dueCardRetries(sweepAt)).not.toContain(record.requestId);
    expect(dueCardRetries(sweepAt + 600_000)).toContain(record.requestId);
  });

  it("never re-sends the posted neutral start, however long the start takes", async () => {
    const fixture = seedPendingCreation();
    const jobs: ChannelOutboundJob[] = [];
    const deps = {
      publishPrompt: mock(async () => {}),
      publishEvent: mock(async () => {}),
      publishOutbound: mock(async (job: ChannelOutboundJob) => {
        jobs.push(job);
      }),
      now: () => Date.now() + 10 * 60_000,
    };
    await finalizeSlackThreadCreation(fixture.requestId, deps);
    const record = getSlackThreadLifecycle(fixture.requestId)!;
    // Ten minutes after creation the runtime has reserved the slot but no turn exists yet: still "starting".
    await refreshSlackThreadCards(
      [record.childSessionKey!],
      false,
      deps,
      async () => ({
        live: {
          ...emptyLive(),
          takenAt: deps.now(),
          sessions: [
            {
              sessionName: record.childSessionName!,
              busy: true,
              activity: "turn",
              toolName: null,
              toolSince: null,
              heldMessages: 0,
              heldSince: null,
              lastActivity: deps.now(),
            },
          ],
        },
        liveError: null,
      }),
      emptyRetained,
    );
    expect(jobs.filter((job) => isCardEdit(job))).toHaveLength(0);
  });

  it("shows a wait at once even right after the card showed unavailable live data", async () => {
    const fixture = seedPendingCreation();
    const jobs: ChannelOutboundJob[] = [];
    let now = Date.now() + 120_000;
    const deps = {
      publishPrompt: mock(async () => {}),
      publishEvent: mock(async () => {}),
      publishOutbound: mock(async (job: ChannelOutboundJob) => {
        jobs.push(job);
      }),
      now: () => now,
    };
    await finalizeSlackThreadCreation(fixture.requestId, deps);
    const record = getSlackThreadLifecycle(fixture.requestId)!;
    await refreshSlackThreadCards(
      [record.childSessionKey!],
      false,
      deps,
      async () => ({ live: null, liveError: "timeout" }),
      emptyRetained,
    );
    const unknown = jobs.filter((job) => isCardEdit(job)).at(-1)!;
    expect(cardOf(unknown).threadCard?.activity).toEqual({ kind: "unknown" });
    await deliverCardEdit(cardOf(unknown).threadCardRevision!, async () => "ok");
    // A minute later a wait starts: a real transition is never swallowed by the window.
    now += 60_000;
    expect(
      await updateSlackThreadCard(
        getSlackThreadLifecycle(fixture.requestId)!,
        { status: "waiting", waitingOn: "revisão", note: "abc1234" },
        deps,
      ),
    ).toBe(true);
    const wait = jobs.filter((job) => isCardEdit(job)).at(-1)!;
    expect(wait).not.toBe(unknown);
    expect(cardOf(wait).threadCard).toMatchObject({ status: "waiting", waitingOn: "revisão" });
  });

  it.each([
    ["after a confirmed open revision", true],
    ["for a root with no revision yet", false],
  ])("shows the close %s when the process dies before the first card edit", async (_name, confirmedOpen) => {
    const fixture = seedPendingCreation();
    const jobs: ChannelOutboundJob[] = [];
    let now = Date.now() + 120_000;
    const deps = {
      publishPrompt: mock(async () => {}),
      publishEvent: mock(async () => {}),
      publishOutbound: mock(async (job: ChannelOutboundJob) => {
        jobs.push(job);
      }),
      now: () => now,
    };
    await finalizeSlackThreadCreation(fixture.requestId, deps);
    const record = getSlackThreadLifecycle(fixture.requestId)!;
    if (confirmedOpen) {
      const revision = claimCardEdit(record, "open", "open", now)!;
      expect(await deliverCardEdit(revision, async () => "ok")).toBe("ok");
    }
    // The close commits, then the process dies before any card job is enqueued.
    await closeSlackThreadRecord(record, "feito", { ...deps, publishOutbound: undefined });
    expect(jobs.filter((job) => isCardEdit(job))).toHaveLength(0);
    now += 1_000;
    await refreshSlackThreadCards([], true, deps, emptySnapshot, emptyRetained);
    const edit = jobs.filter((job) => isCardEdit(job)).at(-1);
    expect(edit && cardOf(edit).threadCard).toMatchObject({ status: "closed", note: "feito" });
  });

  it("retries a manual close without a result with the same card, never another flow's note", async () => {
    const fixture = seedPendingCreation();
    const jobs: ChannelOutboundJob[] = [];
    let now = Date.now() + 120_000;
    let refuse = true;
    const deps = {
      publishPrompt: mock(async () => {}),
      publishEvent: mock(async () => {}),
      publishOutbound: mock(async (job: ChannelOutboundJob) => {
        if (refuse && isCardEdit(job)) {
          jobs.push(job);
          throw new Error("outbound full");
        }
        jobs.push(job);
      }),
      now: () => now,
    };
    await finalizeSlackThreadCreation(fixture.requestId, deps);
    await closeSlackThreadRecord(getSlackThreadLifecycle(fixture.requestId)!, undefined, deps);
    const first = jobs.filter((job) => isCardEdit(job));
    expect(first).toHaveLength(1);
    refuse = false;
    // Review B7 (2026-12-14): a refused enqueue keeps the claim's backoff, it is not due at the next sweep.
    now += 1_000;
    await refreshSlackThreadCards([], true, deps, emptySnapshot, emptyRetained);
    expect(jobs.filter((job) => isCardEdit(job))).toHaveLength(1);
    now += 120_000;
    await refreshSlackThreadCards([], true, deps, emptySnapshot, emptyRetained);
    const edits = jobs.filter((job) => isCardEdit(job));
    expect(edits).toHaveLength(2);
    const { updatedAt: _a, ...before } = cardOf(edits[0]!).threadCard!;
    const { updatedAt: _b, ...after } = cardOf(edits[1]!).threadCard!;
    expect(after).toEqual(before);
    expect(JSON.stringify(after)).not.toContain(THREAD_AUTOCLOSE_CARD_NOTE);
  });

  it("spaces the claims of a close the outbound keeps refusing, then delivers it when the outbound recovers", async () => {
    const fixture = seedPendingCreation();
    const jobs: ChannelOutboundJob[] = [];
    let now = Date.now() + 120_000;
    let refuse = true;
    const deps = {
      publishPrompt: mock(async () => {}),
      publishEvent: mock(async () => {}),
      publishOutbound: mock(async (job: ChannelOutboundJob) => {
        jobs.push(job);
        if (refuse && isCardEdit(job)) throw new Error("outbound full");
      }),
      now: () => now,
    };
    await finalizeSlackThreadCreation(fixture.requestId, deps);
    await closeSlackThreadRecord(getSlackThreadLifecycle(fixture.requestId)!, undefined, deps);
    const start = now;
    // Every 30-second sweep for 15 minutes: claims at 0, 2, 6 and 14 minutes, never one per sweep.
    for (let sweep = 1; sweep <= 30; sweep += 1) {
      now = start + sweep * 30_000;
      await refreshSlackThreadCards([], true, deps, emptySnapshot, emptyRetained);
    }
    // Mutant: a refused enqueue made due at once spends the 8 claims in 3.5 minutes and drops the close.
    expect(jobs.filter((job) => isCardEdit(job))).toHaveLength(4);
    refuse = false;
    for (let sweep = 1; sweep <= 40 && dueCardRetries(now).length === 0; sweep += 1) now += 30_000;
    await refreshSlackThreadCards([], true, deps, emptySnapshot, emptyRetained);
    const edits = jobs.filter((job) => isCardEdit(job));
    expect(edits).toHaveLength(5);
    const last = cardOf(edits.at(-1)!);
    expect(last.threadCard?.status).toBe("closed");
    await deliverCardEdit(last.threadCardRevision!, async () => "ok");
    expect(dueCardRetries(now + 7_200_000)).not.toContain(fixture.requestId);
  });

  it("does not overwrite a wait that starts while the batch publishes another root", async () => {
    const { declareHandoff } = await import("../../handoffs/service.js");
    const a = seedPendingCreation({ requestId: "slack-thread:card-a", threadTs: "1713000000.000101" });
    const b = seedPendingCreation({ requestId: "slack-thread:card-b", threadTs: "1713000000.000102" });
    const jobs: ChannelOutboundJob[] = [];
    const now = Date.now() + 120_000;
    let declared = false;
    const deps = {
      publishPrompt: mock(async () => {}),
      publishEvent: mock(async () => {}),
      publishOutbound: mock(async (job: ChannelOutboundJob) => {
        jobs.push(job);
        if (!declared && isCardEdit(job)) {
          declared = true;
          // The second root's wait starts while the first edit is being published.
          await declareHandoff({
            childSessionKey: getSlackThreadLifecycle(b.requestId)!.childSessionKey!,
            parentSessionKey: getSession("ravi-parent")!.sessionKey,
            kind: "review",
            ref: "abc1234",
            now,
          });
        }
      }),
      now: () => now,
    };
    await finalizeSlackThreadCreation(a.requestId, deps);
    await finalizeSlackThreadCreation(b.requestId, deps);
    jobs.length = 0;
    const roots = [a, b].map((fixture) => getSlackThreadLifecycle(fixture.requestId)!);
    await refreshSlackThreadCards(
      roots.map((root) => root.childSessionKey!),
      false,
      deps,
      async () => ({ live: { ...emptyLive(), takenAt: now }, liveError: null }),
      () => ({
        items: roots.map((root, index) => ({
          sessionName: root.childSessionName!,
          sessionKey: root.childSessionKey!,
          itemId: `item-${index}`,
          eligibility: "eligible" as const,
          refusedAt: root.createdAt,
          lane: "background" as const,
        })),
        truncated: false,
        coverage: { status: "ok" as const, error: null },
      }),
    );
    const edited = jobs.filter((job) => isCardEdit(job)).map((job) => cardOf(job).providerMessageId);
    expect(edited).toEqual(["1713000000.000101"]);
  });

  it("rewrites the card only when its visible state changes", async () => {
    const fixture = seedPendingCreation();
    const jobs: ChannelOutboundJob[] = [];
    const deps = {
      publishPrompt: mock(async () => {}),
      publishEvent: mock(async () => {}),
      publishOutbound: mock(async (job: ChannelOutboundJob) => {
        jobs.push(job);
      }),
    };
    await finalizeSlackThreadCreation(fixture.requestId, deps);
    const record = getSlackThreadLifecycle(fixture.requestId)!;
    jobs.length = 0;
    await updateSlackThreadCard(record, { status: "open", note: "um" }, deps);
    await updateSlackThreadCard(record, { status: "open", note: "dois" }, deps);
    expect(jobs).toHaveLength(1);
    await updateSlackThreadCard(record, { status: "waiting", waitingOn: "CI", note: "o/r#1" }, deps);
    await updateSlackThreadCard(record, { status: "waiting", waitingOn: "CI", note: "o/r#1" }, deps);
    expect(jobs).toHaveLength(2);
    await updateSlackThreadCard(record, { status: "waiting", waitingOn: "CI", note: "o/r#2" }, deps);
    expect(jobs).toHaveLength(3);
  });

  it("the card of a thread waiting on a decision shows only the question's first line", async () => {
    const fixture = seedPendingCreation();
    const jobs: ChannelOutboundJob[] = [];
    const deps = {
      publishPrompt: mock(async () => {}),
      publishEvent: mock(async () => {}),
      publishOutbound: mock(async (job: ChannelOutboundJob) => {
        jobs.push(job);
      }),
    };
    await finalizeSlackThreadCreation(fixture.requestId, deps);
    const record = getSlackThreadLifecycle(fixture.requestId)!;
    askDecisionRecord(
      {
        type: "thread",
        id: fixture.requestId,
        chatId: record.threadCanonicalChatId!,
        sessionKey: record.childSessionKey!,
      },
      {
        key: "default",
        ask: "Qual modo é o padrão?\nOpções:\n- vinculado\n- conversa\nRecomendação: vinculado",
      },
    );
    jobs.length = 0;
    await updateSlackThreadCard(record, { status: "open" }, deps);
    const content = jobs.find((job) => job.request.content.type === "chat_action")?.request.content;
    const card =
      content?.type === "chat_action" && content.actionId === "message.edit" ? content.threadCard : undefined;
    expect(card).toMatchObject({
      status: "waiting",
      note: "Qual modo é o padrão?",
    });
  });

  it("a shared root carries only the wait, even on re-ask, and clears it on answer", async () => {
    const fixture = seedPendingCreation();
    const jobs: ChannelOutboundJob[] = [];
    const deps = {
      publishPrompt: mock(async () => {}),
      publishEvent: mock(async () => {}),
      publishOutbound: mock(async (job: ChannelOutboundJob) => {
        jobs.push(job);
      }),
    };
    await finalizeSlackThreadCreation(fixture.requestId, deps);
    const record = getSlackThreadLifecycle(fixture.requestId)!;
    const owner = createContact({ phone: "5511900000098", name: "Dona do cartão" });
    const origin = {
      type: "thread" as const,
      id: fixture.requestId,
      chatId: record.threadCanonicalChatId!,
      sessionKey: record.childSessionKey!,
    };
    const choice = {
      kind: "single" as const,
      question: "Qual modelo?",
      options: [
        { id: "sonnet", label: "Sonnet", fullText: "Sonnet", risk: "none" as const },
        { id: "opus", label: "Opus", fullText: "Opus", risk: "irreversible" as const },
      ],
      recommendation: { text: "Sonnet", optionId: "sonnet" },
    };
    const lastCard = () => {
      const content = jobs.at(-1)?.request.content;
      return content?.type === "chat_action" && content.actionId === "message.edit" ? content.threadCard : undefined;
    };
    const { decision } = askDecisionRecord(origin, {
      key: "modelo",
      ask: formatDecisionChoice(choice),
      choice,
      ownerType: "human",
      ownerId: owner.id,
    });
    jobs.length = 0;
    await updateSlackThreadCard(record, { status: "open" }, deps);
    expect(lastCard()?.status).toBe("waiting");
    expect(lastCard()?.decisions).toBeUndefined();
    expect(JSON.stringify(jobs)).not.toContain("Qual modelo?");
    expect(JSON.stringify(jobs)).not.toContain("Sonnet");
    const reasked = askDecisionRecord(origin, {
      key: "modelo",
      ask: formatDecisionChoice({ ...choice, question: "Qual modelo, de novo?" }),
      choice: { ...choice, question: "Qual modelo, de novo?" },
      ownerType: "human",
      ownerId: owner.id,
    }).decision;
    expect(reasked.revision).toBe(decision.revision + 1);
    await updateSlackThreadCard(record, { status: "open" }, deps);
    expect(lastCard()?.decisions).toBeUndefined();
    expect(JSON.stringify(jobs)).not.toContain("Qual modelo, de novo?");
    answerDecisionRecord(reasked.id, "Sonnet", `card:${owner.id} [answerer:owner_card]`, undefined, "sonnet");
    await updateSlackThreadCard(record, { status: "open" }, deps);
    expect(lastCard()?.decisions).toBeUndefined();
    // Nothing changed since: the card is not rewritten again.
    const count = jobs.length;
    await updateSlackThreadCard(record, { status: "open" }, deps);
    expect(jobs).toHaveLength(count);
  });

  it("materializes one child turn after durable root delivery and applies its model first", async () => {
    const fixture = seedPendingCreation();
    const prompts: Array<{
      sessionName: string;
      payload: Record<string, unknown>;
      options?: PublishSessionPromptOptions;
    }> = [];
    const events: Array<{ topic: string; payload: Record<string, unknown> }> = [];
    const dependencies = {
      publishPrompt: mock(
        async (sessionName: string, payload: Record<string, unknown>, options?: PublishSessionPromptOptions) => {
          prompts.push({ sessionName, payload, options });
        },
      ),
      publishEvent: mock(async (topic: string, payload: Record<string, unknown>) => {
        events.push({ topic, payload });
      }),
    };

    const first = await finalizeSlackThreadCreation(fixture.requestId, dependencies);
    const repeated = await finalizeSlackThreadCreation(fixture.requestId, dependencies);

    expect(first).toMatchObject({
      status: "opened",
      requestId: fixture.requestId,
      childSessionKey: `ravi-parent:thread:${fixture.threadTs}`,
      childSessionName: "ravi-parent-t-1713000000000100",
      providerThreadId: fixture.threadTs,
    });
    expect(repeated).toEqual({ status: "ignored", requestId: fixture.requestId });
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toMatchObject({
      sessionName: "ravi-parent-t-1713000000000100",
      payload: {
        prompt: "[System] Execute: [from: ravi-parent] Investigate the branch",
        source: {
          channel: "slack",
          chatId: "C123",
          threadId: fixture.threadTs,
          sourceMessageId: fixture.threadTs,
          actorType: "agent",
          actorAgentId: "ravi",
        },
        context: {
          isGroup: true,
          groupId: "C123",
          actorType: "agent",
          actorAgentId: "ravi",
        },
        _turnOrigin: {
          protocol: "ravi.runtime.turn-origin",
          schemaVersion: 1,
          producer: "channel",
          action: "session.bootstrap",
          principal: {
            type: "agent",
            id: "ravi",
          },
        },
      },
      options: {
        messageId: `slack-thread-start:${fixture.requestId}`,
      },
    });
    const child = getSession(`ravi-parent:thread:${fixture.threadTs}`);
    expect(child).toMatchObject({
      name: "ravi-parent-t-1713000000000100",
      modelOverride: "gpt-5.6",
      runtimeProviderOverride: "codex",
      effortOverride: "high",
      thinkingLevel: "verbose",
      lastChannel: "slack",
      lastTo: "C123",
      lastAccountId: "ravi-slack",
      lastThreadId: fixture.threadTs,
    });
    expect(JSON.parse(child!.lastContext!)).toEqual({
      channelId: "slack",
      channelName: "Slack",
      isGroup: true,
      groupName: "C123",
      groupId: "C123",
    });
    expect(listSessionSubscriptions(child!.sessionKey)).toEqual([
      expect.objectContaining({
        role: "primary",
        outputAttachedAt: expect.any(Number),
      }),
    ]);
    expect(getSlackThreadLifecycle(fixture.requestId)).toMatchObject({
      status: "open",
      childSessionKey: child!.sessionKey,
      childSessionName: child!.name,
      promptPublishedAt: expect.any(Number),
    });
    expect(events).toEqual([
      {
        topic: "ravi.inbound.thread.created",
        payload: expect.objectContaining({
          source: "ravi.chat_action",
          requestId: fixture.requestId,
          sessionKey: child!.sessionKey,
          threadTs: fixture.threadTs,
          agentId: "ravi",
          modelOverride: "gpt-5.6",
        }),
      },
    ]);
  });

  it("keeps the agent bootstrap pending when inbound reaches the thread first", async () => {
    const fixture = seedPendingCreation();
    const child = getOrCreateSession(`ravi-parent:thread:${fixture.threadTs}`, "ravi", "/tmp/ravi", {
      name: "ravi-parent-t-1713000000000100",
      lastThreadId: fixture.threadTs,
    });
    const threadChat = dbUpsertChat({
      channel: "slack",
      instanceId: "slack-instance-1",
      platformChatId: `C123#${fixture.threadTs}`,
      chatType: "thread",
      title: "C123",
    });

    const observed = registerSlackThreadInboundLifecycle({
      childSession: child,
      accountId: "ravi-slack",
      instanceId: "slack-instance-1",
      platformChatId: "C123",
      threadCanonicalChatId: threadChat.id,
      providerThreadId: fixture.threadTs,
    });
    expect(observed).toMatchObject({
      source: "action",
      status: "root_delivered",
      childSessionKey: child.sessionKey,
    });
    expect(observed.promptPublishedAt).toBeUndefined();

    const prompts: Array<{ sessionName: string; payload: Record<string, unknown> }> = [];
    const result = await finalizeSlackThreadCreation(fixture.requestId, {
      publishPrompt: mock(async (sessionName: string, payload: Record<string, unknown>) => {
        prompts.push({ sessionName, payload });
      }),
      publishEvent: mock(async () => {}),
    });

    expect(result.status).toBe("opened");
    expect(prompts).toEqual([
      {
        sessionName: child.name!,
        payload: expect.objectContaining({
          prompt: "[System] Execute: [from: ravi-parent] Investigate the branch",
        }),
      },
    ]);
    expect(getSlackThreadLifecycle(fixture.requestId)).toMatchObject({
      status: "open",
      childSessionKey: child.sessionKey,
      promptPublishedAt: expect.any(Number),
    });
  });

  it("filters paused creations before the page limit", async () => {
    const { listPendingSlackThreadCreations } = await import("./thread-lifecycle-store.js");
    const { applyWorkControl } = await import("../../runtime/work-pause.js");
    const first = seedPendingCreation({ requestId: "paused-one", channelId: "CPAUSE" });
    const pause = applyWorkControl("ravi-parent", "owner", "hold-creation", "!pause all", Date.now());
    await new Promise((resolve) => setTimeout(resolve, 5));
    const next = seedPendingCreation({ requestId: "awake-two", channelId: "CNEW" });
    expect(listPendingSlackThreadCreations({ limit: 1 }).map((r) => r.requestId)).toEqual([next.requestId]);
    applyWorkControl("ravi-parent", "owner", "release-creation", `!resume ${pause.id}`);
    expect(listPendingSlackThreadCreations({ limit: 1 }).map((r) => r.requestId)).toEqual([first.requestId]);
  });

  it.each(["agent:ops:whatsapp:dm", "ravi-parent:thread:author"])(
    "holds only the initiating tree on a shared surface (%s)",
    async (initiatorSessionKey) => {
      const { applyWorkControl, isWorkPaused } = await import("../../runtime/work-pause.js");
      const { listPendingSlackThreadCreations } = await import("./thread-lifecycle-store.js");
      const pending = seedPendingCreation({ initiatorSessionKey, requestId: "owned", channelId: "OWN" });
      const sibling = seedPendingCreation({
        initiatorSessionKey: "someone-else",
        requestId: "sibling",
        channelId: "OTHER",
      });
      const db = getDb();
      const { runThreadMutation } = await import("../../threads/schema-fence.js");
      runThreadMutation(
        db,
        "UPDATE slack_thread_lifecycle SET child_session_key='sibling-child' WHERE request_id=?",
        sibling.requestId,
      );
      const pause = applyWorkControl(initiatorSessionKey, "owner", "pause", "!pause all");
      expect(listPendingSlackThreadCreations().map((r) => r.requestId)).toEqual([sibling.requestId]);
      expect((await finalizeSlackThreadCreation(pending.requestId)).status).toBe("ignored");
      expect(isWorkPaused("sibling-child")).toBeFalse();
      applyWorkControl(initiatorSessionKey, "owner", "resume", `!resume ${pause.id}`);
      runThreadMutation(
        db,
        "UPDATE slack_thread_lifecycle SET child_session_key='owned-child' WHERE request_id=?",
        pending.requestId,
      );
      applyWorkControl(initiatorSessionKey, "owner", "another", "!pause all");
      expect(isWorkPaused("owned-child")).toBeTrue();
      expect(isWorkPaused("sibling-child")).toBeFalse();
    },
  );

  it("keeps return, health and review scans moving past full paused pages without marking delivery", async () => {
    const { runThreadMutation } = await import("../../threads/schema-fence.js");
    const { applyWorkControl } = await import("../../runtime/work-pause.js");
    const { listLiveReviewThreadLifecycles, listPendingSlackThreadParentReturns } = await import(
      "./thread-lifecycle-store.js"
    );
    const { listThreadTurnHealthCandidates } = await import("./thread-turn-health-store.js");
    seedPendingCreation({ requestId: "template" });
    const db = getDb();
    db.transaction(() => {
      for (let i = 0; i <= 200; i++) {
        const id = "batch-" + String(i).padStart(3, "0");
        const init = i < 200 ? "paused-author" : "awake";
        runThreadMutation(
          db,
          `INSERT INTO slack_thread_lifecycle
        (request_id,source,status,parent_session_key,parent_session_name,initiator_session_key,initiator_session_name,
        account_id,instance_id,platform_chat_id,root_canonical_chat_id,initial_prompt,created_at,updated_at,
        child_session_key,child_session_name,parent_return_requested)
        SELECT ?,source,'open',parent_session_key,parent_session_name,?,?,account_id,instance_id,platform_chat_id,
        root_canonical_chat_id,'Revisão independente: case',?,?,?,?,1 FROM slack_thread_lifecycle WHERE request_id='template'`,
          id,
          init,
          init,
          i + 1,
          i + 1,
          "child" + i,
          "child" + i,
        );
      }
    })();
    const returns = () => listPendingSlackThreadParentReturns().map((r) => r.requestId);
    const reviews = () => listLiveReviewThreadLifecycles().map((r) => r.requestId);
    expect(returns()).toHaveLength(100);
    expect(listThreadTurnHealthCandidates()).toHaveLength(100);
    expect(reviews()).toHaveLength(200);
    const pause = applyWorkControl("paused-author", "owner", "hold", "!pause all");
    for (const scan of [returns, listThreadTurnHealthCandidates, reviews]) {
      expect(scan()).toEqual(["batch-200"]);
      expect(scan()).toEqual(["batch-200"]);
    }
    applyWorkControl("paused-author", "owner", "release", `!resume ${pause.id}`);
    expect(returns()[0]).toBe("batch-000");
  });

  it("captures a materialized child when its initiator pauses inside bootstrap publication", async () => {
    const { applyWorkControl, holdPausedInput, drainReleasedWork, isWorkPaused } = await import(
      "../../runtime/work-pause.js"
    );
    const initiatorSessionKey = "external-initiator";
    const fixture = seedPendingCreation({ initiatorSessionKey });
    let pauseId: string | undefined;
    let target: string | undefined;
    const result = await finalizeSlackThreadCreation(fixture.requestId, {
      publishPrompt: async (_name, payload) => {
        const row = getSlackThreadLifecycle(fixture.requestId)!;
        target = row.childSessionKey;
        expect(target).toBeTruthy();
        expect(row.promptPublishedAt).toBeUndefined();
        pauseId = applyWorkControl(initiatorSessionKey, "owner", "stop", "!pause all").id;
        expect(isWorkPaused(target)).toBeTrue();
        expect(
          holdPausedInput(target!, payload as unknown as import("../../runtime/message-types.js").RuntimeLaunchPrompt),
        ).toBeTrue();
      },
      publishEvent: async () => {},
    });
    expect(result.status).toBe("opened");
    const delivered: string[] = [];
    const drain = () =>
      drainReleasedWork(async (_name, _payload, _admitted, key) => {
        delivered.push(key);
      });
    await drain();
    expect(delivered).toHaveLength(0);
    applyWorkControl(initiatorSessionKey, "owner", "release", `!resume ${pauseId}`);
    await Promise.all([drain(), drain()]);
    expect(delivered).toEqual([target!]);
  });

  it("rejects completion from an expired creation claim", () => {
    const fixture = seedPendingCreation();
    expect(
      claimSlackThreadCreation({
        requestId: fixture.requestId,
        claimId: "claim-a",
        leaseMs: 1_000,
        now: 1_000,
      }),
    ).not.toBeNull();
    expect(
      claimSlackThreadCreation({
        requestId: fixture.requestId,
        claimId: "claim-b",
        leaseMs: 1_000,
        now: 2_001,
      }),
    ).not.toBeNull();

    expect(() =>
      completeSlackThreadCreation({
        requestId: fixture.requestId,
        claimId: "claim-a",
        childSessionKey: `ravi-parent:thread:${fixture.threadTs}`,
        childSessionName: "ravi-parent-t-1713000000000100",
        threadCanonicalChatId: "chat-thread",
        promptPublishedAt: 2_002,
      }),
    ).toThrow("creation claim was lost");
    expect(getSlackThreadLifecycle(fixture.requestId)).toMatchObject({
      status: "starting",
      creationClaimId: "claim-b",
    });
  });

  it("keeps Slack DM forks out of group session state", async () => {
    const fixture = seedPendingCreation({ channelId: "D123", chatType: "dm" });
    const prompts: Array<{ payload: Record<string, unknown> }> = [];

    await finalizeSlackThreadCreation(fixture.requestId, {
      publishPrompt: mock(async (_sessionName: string, payload: Record<string, unknown>) => {
        prompts.push({ payload });
      }),
      publishEvent: mock(async () => {}),
    });

    const child = getSession(`ravi-parent:thread:${fixture.threadTs}`)!;
    expect(child.chatType).toBe("dm");
    expect(child.groupId).toBeUndefined();
    expect(prompts[0]?.payload).toMatchObject({
      source: {
        chatId: "D123",
        threadId: fixture.threadTs,
      },
      context: {
        isGroup: false,
      },
    });
    expect((prompts[0]?.payload.context as Record<string, unknown> | undefined)?.groupId).toBeUndefined();
  });

  it("closes silently or returns one structured completion to the parent, then reopens on inbound", async () => {
    const fixture = seedPendingCreation();
    const prompts: Array<{ sessionName: string; payload: Record<string, unknown> }> = [];
    const events: Array<{ topic: string; payload: Record<string, unknown> }> = [];
    const dependencies = {
      publishPrompt: mock(async (sessionName: string, payload: Record<string, unknown>) => {
        prompts.push({ sessionName, payload });
      }),
      publishEvent: mock(async (topic: string, payload: Record<string, unknown>) => {
        events.push({ topic, payload });
      }),
    };
    await finalizeSlackThreadCreation(fixture.requestId, dependencies);
    prompts.length = 0;
    events.length = 0;
    const child = getSession(`ravi-parent:thread:${fixture.threadTs}`)!;

    const silent = await closeSlackThread(child, undefined, dependencies);
    expect(silent).toMatchObject({
      changed: true,
      parentReturnDelivered: false,
      record: {
        status: "closed",
        parentReturnRequested: false,
      },
    });
    expect(prompts).toHaveLength(0);

    const threadChatId = findSlackThreadLifecycleByChildSession(child.sessionKey)!.threadCanonicalChatId!;
    registerSlackThreadInboundLifecycle({
      childSession: child,
      accountId: "ravi-slack",
      instanceId: "slack-instance-1",
      platformChatId: "C123",
      threadCanonicalChatId: threadChatId,
      providerThreadId: fixture.threadTs,
    });
    expect(findSlackThreadLifecycleByChildSession(child.sessionKey)?.status).toBe("open");

    const returned = await closeSlackThread(child, "The branch is fixed", dependencies);
    const repeated = await closeSlackThread(child, "The branch is fixed", dependencies);
    expect(returned).toMatchObject({
      changed: true,
      parentReturnDelivered: true,
      record: {
        status: "closed",
        closeSequence: 2,
        parentReturnRequested: true,
        closeResult: "The branch is fixed",
      },
    });
    expect(repeated.changed).toBe(false);
    expect(prompts).toEqual([
      {
        sessionName: "ravi-parent",
        payload: expect.objectContaining({
          prompt: expect.stringContaining("Resultado: The branch is fixed"),
          _slackThreadLifecycle: expect.objectContaining({
            eventType: "thread.closed",
            childSessionKey: child.sessionKey,
            closeSequence: 2,
          }),
          _turnOrigin: {
            protocol: "ravi.runtime.turn-origin",
            schemaVersion: 1,
            producer: "channel",
            action: "session.return",
            principal: {
              type: "agent",
              id: "ravi",
            },
          },
        }),
      },
    ]);
  });

  it("defers progress and results to the parent's inbox when the parent opted in; awaiting stays immediate", async () => {
    const fixture = seedPendingCreation();
    const prompts: Array<{ sessionName: string; payload: Record<string, unknown> }> = [];
    const dependencies = {
      publishPrompt: mock(async (sessionName: string, payload: Record<string, unknown>) => {
        prompts.push({ sessionName, payload });
      }),
      publishEvent: mock(async () => {}),
      // The owner reaches the parent in a DM (runtime/session-inbox).
      inboxPolicy: { isOwnerSession: () => true },
    };
    await finalizeSlackThreadCreation(fixture.requestId, dependencies);
    prompts.length = 0;
    const child = getSession(`ravi-parent:thread:${fixture.threadTs}`)!;
    dbSetSetting(INBOX_THREAD_NOTICES_SETTING, "ravi-parent");

    await reportSlackThreadProgress(child, "passo 1", dependencies);
    await reportSlackThreadProgress(child, "passo 2", dependencies);
    expect(prompts).toHaveLength(0);
    let pending = listInboxItems({ targetSessionName: "ravi-parent", states: ["pending"] });
    expect(pending.map((item) => item.body.split("\n")[0])).toEqual(["passo 2"]);

    await reportSlackThreadProgress(child, "preciso de revisão", dependencies, { awaiting: true });
    expect(prompts).toHaveLength(1);
    expect(prompts[0]?.payload.prompt).toContain("preciso de revisão");

    const closed = await closeSlackThread(child, "pronto", dependencies);
    expect(closed.parentReturnDelivered).toBe(true);
    expect(prompts).toHaveLength(1);
    pending = listInboxItems({ targetSessionName: "ravi-parent", states: ["pending"] });
    expect(pending).toHaveLength(1);
    expect(pending[0]?.title).toContain("concluída");
    expect(pending[0]?.body.split("\n")[0]).toBe("pronto");
  });

  it("keeps notices immediate for a listed parent the owner cannot reach in a DM", async () => {
    const fixture = seedPendingCreation();
    const prompts: Array<{ sessionName: string; payload: Record<string, unknown> }> = [];
    const dependencies = {
      publishPrompt: mock(async (sessionName: string, payload: Record<string, unknown>) => {
        prompts.push({ sessionName, payload });
      }),
      publishEvent: mock(async () => {}),
    };
    await finalizeSlackThreadCreation(fixture.requestId, dependencies);
    prompts.length = 0;
    const child = getSession(`ravi-parent:thread:${fixture.threadTs}`)!;
    dbSetSetting(INBOX_THREAD_NOTICES_SETTING, "ravi-parent");
    await reportSlackThreadProgress(child, "passo 1", dependencies);
    await closeSlackThread(child, "pronto", dependencies);
    expect(prompts).toHaveLength(2);
    expect(listInboxItems({ targetSessionName: "ravi-parent" })).toHaveLength(0);
  });

  it("keeps every notice immediate while the parent is not listed", async () => {
    const fixture = seedPendingCreation();
    const prompts: Array<{ sessionName: string; payload: Record<string, unknown> }> = [];
    const dependencies = {
      publishPrompt: mock(async (sessionName: string, payload: Record<string, unknown>) => {
        prompts.push({ sessionName, payload });
      }),
      publishEvent: mock(async () => {}),
    };
    await finalizeSlackThreadCreation(fixture.requestId, dependencies);
    prompts.length = 0;
    const child = getSession(`ravi-parent:thread:${fixture.threadTs}`)!;
    dbSetSetting(INBOX_THREAD_NOTICES_SETTING, "other-session");
    await reportSlackThreadProgress(child, "passo 1", dependencies);
    await closeSlackThread(child, "pronto", dependencies);
    expect(prompts).toHaveLength(2);
    expect(listInboxItems({ targetSessionName: "ravi-parent" })).toHaveLength(0);
  });

  it("preserves a pending parent completion when inbound reopens the thread", async () => {
    const fixture = seedPendingCreation();
    const childPrompts: Array<{ sessionName: string; payload: Record<string, unknown> }> = [];
    const creationDependencies = {
      publishPrompt: mock(async (sessionName: string, payload: Record<string, unknown>) => {
        childPrompts.push({ sessionName, payload });
      }),
      publishEvent: mock(async () => {}),
    };
    await finalizeSlackThreadCreation(fixture.requestId, creationDependencies);
    const child = getSession(`ravi-parent:thread:${fixture.threadTs}`)!;
    const failedReturnDependencies = {
      publishPrompt: mock(async (sessionName: string) => {
        if (sessionName === "ravi-parent") throw new Error("parent prompt unavailable");
      }),
      publishEvent: mock(async () => {}),
    };

    const closed = await closeSlackThread(child, "Pending result", failedReturnDependencies);
    expect(closed).toMatchObject({
      parentReturnDelivered: false,
      record: {
        status: "closed",
        parentReturnRequested: true,
      },
    });
    expect(closed.record.parentNotifiedAt).toBeUndefined();

    const threadChatId = findSlackThreadLifecycleByChildSession(child.sessionKey)!.threadCanonicalChatId!;
    const reopened = registerSlackThreadInboundLifecycle({
      childSession: child,
      accountId: "ravi-slack",
      instanceId: "slack-instance-1",
      platformChatId: "C123",
      threadCanonicalChatId: threadChatId,
      providerThreadId: fixture.threadTs,
    });
    expect(reopened).toMatchObject({
      status: "open",
      parentReturnRequested: true,
      closeResult: "Pending result",
    });
    expect(reopened.parentNotifiedAt).toBeUndefined();

    const failingDependencies = {
      publishPrompt: mock(async () => {
        throw new Error("nats down");
      }),
      publishEvent: mock(async () => {}),
    };
    await expect(closeSlackThread(child, "Second result", failingDependencies)).rejects.toMatchObject({
      code: "THREAD_PARENT_RETURN_PENDING",
    });

    const parentPrompts: Array<{ sessionName: string; payload: Record<string, unknown> }> = [];
    const recoveryDependencies = {
      publishPrompt: mock(async (sessionName: string, payload: Record<string, unknown>) => {
        parentPrompts.push({ sessionName, payload });
      }),
      publishEvent: mock(async () => {}),
    };
    expect(await deliverSlackThreadParentReturn(fixture.requestId, recoveryDependencies)).toBe(true);
    expect(await deliverSlackThreadParentReturn(fixture.requestId, recoveryDependencies)).toBe(false);
    expect(parentPrompts).toEqual([
      {
        sessionName: "ravi-parent",
        payload: expect.objectContaining({
          prompt: expect.stringContaining("Resultado: Pending result"),
        }),
      },
    ]);
  });
});

describe("Slack thread asked for from a WhatsApp DM", () => {
  const origin = {
    channel: "whatsapp",
    accountId: "main",
    instanceId: "wa-instance",
    chatId: "178035101794451@lid",
    canonicalChatId: "chat_wa",
    sourceMessageId: "wa-msg-1",
  };

  it("stores the origin and reads it back; a Slack or unreadable origin is none", () => {
    seedPendingCreation({ origin });
    expect(getSlackThreadLifecycle("slack-thread:req-1")?.origin).toEqual(origin);
    expect(parseSlackThreadOrigin('{"channel":"slack","chatId":"C1"}')).toBeUndefined();
    expect(parseSlackThreadOrigin("not json")).toBeUndefined();
    expect(parseSlackThreadOrigin(null)).toBeUndefined();
  });

  it("returns the completion to the WhatsApp DM while progress stays in Slack", async () => {
    const fixture = seedPendingCreation({ origin });
    await finalizeSlackThreadCreation(fixture.requestId, {
      publishPrompt: mock(async () => {}),
      publishEvent: mock(async () => {}),
    });
    const child = getSession(`ravi-parent:thread:${fixture.threadTs}`)!;
    const parentPrompts: Array<{ sessionName: string; payload: Record<string, any> }> = [];
    const dependencies = {
      publishPrompt: mock(async (sessionName: string, payload: Record<string, unknown>) => {
        if (sessionName === "ravi-parent") parentPrompts.push({ sessionName, payload: payload as Record<string, any> });
      }),
      publishEvent: mock(async () => {}),
    };

    await reportSlackThreadProgress(child, "metade pronta", dependencies);
    await closeSlackThread(child, "Trabalho pronto", dependencies);

    const report = parentPrompts.find((entry) => entry.payload._slackThreadLifecycle?.eventType === "thread.report");
    const closed = parentPrompts.find((entry) => entry.payload._slackThreadLifecycle?.eventType === "thread.closed");
    expect(report?.payload).toMatchObject({ _suppressFailureNotice: true });
    expect(closed?.payload).toMatchObject({ _suppressFailureNotice: true });
    expect(report?.payload.source).toMatchObject({ channel: "slack", chatId: "C123" });
    expect(closed?.payload.source).toEqual({
      channel: "whatsapp",
      accountId: "main",
      instanceId: "wa-instance",
      chatId: "178035101794451@lid",
      canonicalChatId: "chat_wa",
      sourceMessageId: "wa-msg-1",
      actorType: "system",
      suppressPresence: true,
    });
  });

  async function threadAskedByAnotherSession(rootTeamId?: string) {
    getOrCreateSession("luis-dm", "ravi", "/tmp/ravi", { name: "luis-dm", chatType: "dm" });
    const fixture = seedPendingCreation({
      origin,
      initiatorSessionKey: "luis-dm",
      ...(rootTeamId ? { teamId: rootTeamId } : {}),
    });
    await finalizeSlackThreadCreation(fixture.requestId, {
      publishPrompt: mock(async () => {}),
      publishEvent: mock(async () => {}),
    });
    const child = getSession(`ravi-parent:thread:${fixture.threadTs}`)!;
    const prompts: Array<{ sessionName: string; payload: Record<string, any> }> = [];
    const jobs: ChannelOutboundJob[] = [];
    const dependencies = {
      publishPrompt: mock(async (sessionName: string, payload: Record<string, unknown>) => {
        prompts.push({ sessionName, payload: payload as Record<string, any> });
      }),
      publishEvent: mock(async () => {}),
      publishOutbound: mock(async (job: ChannelOutboundJob) => {
        jobs.push(job);
        return { ok: true };
      }),
    };
    return { child, prompts, jobs, dependencies };
  }

  const textOf = (job: ChannelOutboundJob) => JSON.stringify((job as any).request ?? job);

  it("sends the completion as ONE outbound message to the asking WhatsApp chat (no prompt to any session); progress stays with the parent", async () => {
    const { child, prompts, jobs, dependencies } = await threadAskedByAnotherSession("T0WORKSPACE");

    await reportSlackThreadProgress(child, "metade pronta", dependencies);
    await closeSlackThread(child, "Trabalho pronto", dependencies);
    await closeSlackThread(child, "Trabalho pronto", dependencies).catch(() => undefined);

    expect(prompts.filter((entry) => entry.payload._slackThreadLifecycle?.eventType === "thread.report")).toHaveLength(
      1,
    );
    expect(prompts.filter((entry) => entry.payload._slackThreadLifecycle?.eventType === "thread.closed")).toHaveLength(
      0,
    );
    const completions = jobs.filter((job) => textOf(job).includes("slack-thread-completion:"));
    expect(new Set(completions.map((job) => (job as any).request?.idempotencyKey)).size).toBe(1);
    expect((completions[0] as any).request.target).toMatchObject({
      channel: "whatsapp",
      chatId: "178035101794451@lid",
    });
    expect(textOf(completions[0]!)).toContain("Trabalho pronto");
    expect(textOf(completions[0]!)).toContain("slack://channel?team=T0WORKSPACE");
  });

  it("says why there is no link when the Slack workspace of the thread is not recorded", async () => {
    const { child, jobs, dependencies } = await threadAskedByAnotherSession();

    await closeSlackThread(child, undefined, dependencies);

    const completion = jobs.find((job) => textOf(job).includes("slack-thread-completion:"));
    expect(completion).toBeDefined();
    expect(textOf(completion!)).toContain("A thread terminou");
    expect(textOf(completion!)).toContain("Link indisponível");
  });

  it("keeps the return pending (not delivered) when the completion cannot be handed off to the channel", async () => {
    const { child, dependencies } = await threadAskedByAnotherSession();
    const refusing = { ...dependencies, publishOutbound: mock(async () => ({ ok: false })) };

    const closed = await closeSlackThread(child, "Trabalho pronto", refusing);

    expect(closed.parentReturnDelivered).toBe(false);
    expect(getSlackThreadLifecycle("slack-thread:req-1")?.parentNotifiedAt).toBeUndefined();
  });

  /** The receipt the outbound consumer writes; a notice post asks to keep it (`retainReceipt`), as the consumer does. */
  function receiptSent(key: string, platformMessageId?: string): void {
    claimChannelOutboundReceipt({
      idempotencyKey: key,
      requestFingerprint: "fp",
      owner: "runner",
      jobId: key,
      requestId: key,
      sessionName: "luis-dm",
      provider: "whatsapp",
      ...(key.startsWith("slack-thread-completion-notice:") ? { retainIdentity: true } : {}),
    });
    recordChannelOutboundSent({
      idempotencyKey: key,
      requestFingerprint: "fp",
      owner: "runner",
      provider: "whatsapp",
      ...(platformMessageId ? { platformMessageId } : {}),
      sentAt: Date.now(),
    });
  }

  const completionOf = () => readSlackThreadCompletionDelivery(getSlackThreadLifecycle("slack-thread:req-1")!);
  const noticeKeyOf = () => `slack-thread-completion-notice:slack-thread:req-1:${completionOf()!.closeSequence}`;
  /** Notice posts and edits handed to the outbox, one per key (the outbox answers a repeated key with the first). */
  const noticesIn = (jobs: ChannelOutboundJob[]) => {
    const byKey = new Map<string, ChannelOutboundJob>();
    for (const job of jobs) {
      if (!textOf(job).includes("slack-thread-completion-notice:")) continue;
      if (!byKey.has(job.request.idempotencyKey)) byKey.set(job.request.idempotencyKey, job);
    }
    return [...byKey.values()];
  };
  const posts = (jobs: ChannelOutboundJob[]) => noticesIn(jobs).filter((job) => job.request.content.type === "text");
  const edits = (jobs: ChannelOutboundJob[]) => noticesIn(jobs).filter((job) => job.request.content.type !== "text");
  const contentText = (job: ChannelOutboundJob) => String((job.request.content as { text?: string }).text);
  const completionItems = () =>
    listInboxItems({ targetSessionName: "ravi-parent" }).filter((item) => item.title.includes(": conclusão"));
  const pendingCompletionTitles = () =>
    completionItems()
      .filter((item) => item.state === "pending")
      .map((item) => item.title.split(": ").at(-1));

  /** Dependencies whose outbox is the real one (what the reconciliation reads back), recording every hand-off. */
  function withRealOutbox<T extends object>(base: T, jobs: ChannelOutboundJob[]) {
    return {
      ...base,
      publishOutbound: mock(async (job: ChannelOutboundJob) => {
        saveChannelOutboundPublishJob(job);
        jobs.push(job);
        return { ok: true };
      }),
    };
  }

  /** The same, but the process dies right after the notice is handed off (before the inbox is written). */
  function dyingAfterNoticeHandOff<T extends object>(base: T, jobs: ChannelOutboundJob[]) {
    return {
      ...base,
      publishOutbound: mock(async (job: ChannelOutboundJob) => {
        saveChannelOutboundPublishJob(job);
        jobs.push(job);
        if (textOf(job).includes("slack-thread-completion-notice:")) throw new Error("process died");
        return { ok: true };
      }),
    };
  }

  /** The same, but the process dies right before the notice is handed off (after the state moved). */
  function dyingBeforeNoticeHandOff<T extends object>(base: T, jobs: ChannelOutboundJob[]) {
    return {
      ...base,
      publishOutbound: mock(async (job: ChannelOutboundJob) => {
        if (textOf(job).includes("slack-thread-completion-notice:")) throw new Error("process died");
        saveChannelOutboundPublishJob(job);
        jobs.push(job);
        return { ok: true };
      }),
    };
  }

  const later = <T extends object>(base: T) => ({
    ...base,
    now: () => Date.now() + THREAD_COMPLETION_HELD_AFTER_MS + 60_000,
  });

  it("counts a completion handed to the outbox as pending, and as delivered only once the channel sent it, telling nobody", async () => {
    const { child, jobs, dependencies } = await threadAskedByAnotherSession();
    const deps = withRealOutbox(dependencies, jobs);
    await closeSlackThread(child, "Trabalho pronto", deps);
    const pending = completionOf()!;
    expect(pending.state).toBe("pending");
    const completion = jobs.find((job) => textOf(job).includes("slack-thread-completion:"))!;
    expect(pending.idempotencyKey).toBe(completion.request.idempotencyKey);

    await reconcileThreadCompletionDeliveries(deps);
    expect(completionOf()!.state).toBe("pending");

    receiptSent(pending.idempotencyKey);
    await reconcileThreadCompletionDeliveries(deps);
    expect(completionOf()!.state).toBe("delivered");
    expect(noticesIn(jobs)).toHaveLength(0);
    expect(completionItems()).toHaveLength(0);
    // The outcome of one close never stands for the next close of a reopened thread.
    const record = getSlackThreadLifecycle("slack-thread:req-1")!;
    expect(readSlackThreadCompletionDelivery({ ...record, closeSequence: (record.closeSequence ?? 0) + 1 })).toBeNull();
  });

  // Every crash point of the notice, for every state that needs one: the next pass ends with exactly one Slack notice
  // showing the current state and exactly one current inbox item, whatever was written before the crash.
  for (const crash of ["none", "before the notice", "after the Slack notice"] as const) {
    it(`a refusal (crash: ${crash}) is refused with its cause, one Slack notice and one inbox item`, async () => {
      const { child, jobs, dependencies } = await threadAskedByAnotherSession();
      const ok = withRealOutbox(dependencies, jobs);
      await closeSlackThread(child, "Trabalho pronto", ok);
      recordChannelOutboundFinalFailure({ idempotencyKey: completionOf()!.idempotencyKey, error: "not_paired" });

      const first =
        crash === "before the notice"
          ? dyingBeforeNoticeHandOff(dependencies, jobs)
          : crash === "after the Slack notice"
            ? dyingAfterNoticeHandOff(dependencies, jobs)
            : ok;
      await reconcileThreadCompletionDeliveries(first);
      expect(completionOf()).toMatchObject({ state: "refused", cause: "not_paired" });
      await reconcileThreadCompletionDeliveries(ok);
      await reconcileThreadCompletionDeliveries(ok);

      expect(posts(jobs)).toHaveLength(1);
      expect(contentText(posts(jobs)[0]!)).toContain("NÃO chegou");
      expect(contentText(posts(jobs)[0]!)).toContain("not_paired");
      expect(completionItems()).toHaveLength(1);
      expect(pendingCompletionTitles()).toEqual(["conclusão não entregue"]);
      // Terminal: a later pass, even past the hold time, never turns it into held.
      await reconcileThreadCompletionDeliveries(later(ok));
      expect(completionOf()!.state).toBe("refused");
      expect(completionItems()).toHaveLength(1);
    });

    it(`a completion not confirmed in time (crash: ${crash}) is held, with one Slack notice and one inbox item`, async () => {
      const { child, jobs, dependencies } = await threadAskedByAnotherSession();
      const ok = withRealOutbox(dependencies, jobs);
      await closeSlackThread(child, "Trabalho pronto", ok);

      const first =
        crash === "before the notice"
          ? dyingBeforeNoticeHandOff(dependencies, jobs)
          : crash === "after the Slack notice"
            ? dyingAfterNoticeHandOff(dependencies, jobs)
            : ok;
      await reconcileThreadCompletionDeliveries(later(first));
      expect(completionOf()!.state).toBe("held");
      await reconcileThreadCompletionDeliveries(later(ok));
      await reconcileThreadCompletionDeliveries(later(ok));

      expect(posts(jobs)).toHaveLength(1);
      expect(contentText(posts(jobs)[0]!)).toContain("ainda não chegou");
      expect(completionItems()).toHaveLength(1);
      expect(pendingCompletionTitles()).toEqual(["conclusão retida"]);
    });

    it(`a held completion delivered late (crash: ${crash}) withdraws the hold: the Slack notice is edited and the inbox item replaced`, async () => {
      const { child, jobs, dependencies } = await threadAskedByAnotherSession();
      const ok = withRealOutbox(dependencies, jobs);
      await closeSlackThread(child, "Trabalho pronto", ok);
      await reconcileThreadCompletionDeliveries(later(ok));
      expect(completionOf()!.state).toBe("held");
      // The hold notice went out: Slack says where it is.
      receiptSent(noticeKeyOf(), "1796500000.000900");

      receiptSent(completionOf()!.idempotencyKey);
      const first =
        crash === "before the notice"
          ? dyingBeforeNoticeHandOff(dependencies, jobs)
          : crash === "after the Slack notice"
            ? dyingAfterNoticeHandOff(dependencies, jobs)
            : ok;
      await reconcileThreadCompletionDeliveries(later(first));
      expect(completionOf()!.state).toBe("delivered");
      await reconcileThreadCompletionDeliveries(later(ok));
      await reconcileThreadCompletionDeliveries(later(ok));

      // One message in the thread, edited in place to the current state.
      expect(posts(jobs)).toHaveLength(1);
      expect(edits(jobs)).toHaveLength(1);
      expect(edits(jobs)[0]!.request.content).toMatchObject({
        actionId: "message.edit",
        providerMessageId: "1796500000.000900",
      });
      expect(contentText(edits(jobs)[0]!)).toContain("chegou");
      // The inbox shows the current state: the hold item is withdrawn.
      expect(pendingCompletionTitles()).toEqual(["conclusão entregue"]);
      expect(completionItems().filter((item) => item.title.endsWith("conclusão retida"))).toHaveLength(1);
    });
  }

  for (const days of [8, 30]) {
    it(`withdraws the hold however late the next pass runs (resumed ${days} days later)`, async () => {
      const { child, jobs, dependencies } = await threadAskedByAnotherSession();
      const ok = withRealOutbox(dependencies, jobs);
      await closeSlackThread(child, "Trabalho pronto", ok);
      await reconcileThreadCompletionDeliveries(later(ok));
      receiptSent(noticeKeyOf(), "1796500000.000902");
      receiptSent(completionOf()!.idempotencyKey);
      // The pass that records the delivery dies before it edits the hold notice or touches the inbox.
      await reconcileThreadCompletionDeliveries(later(dyingBeforeNoticeHandOff(dependencies, jobs)));
      expect(completionOf()!.state).toBe("delivered");
      expect(edits(jobs)).toHaveLength(0);
      expect(pendingCompletionTitles()).toEqual(["conclusão retida"]);

      const resumed = { ...ok, now: () => Date.now() + days * 24 * 60 * 60_000 };
      await reconcileThreadCompletionDeliveries(resumed);
      await reconcileThreadCompletionDeliveries(resumed);

      expect(edits(jobs)).toHaveLength(1);
      expect(contentText(edits(jobs)[0]!)).toContain("chegou");
      expect(pendingCompletionTitles()).toEqual(["conclusão entregue"]);
    });
  }

  /** Runs the runner's real 14-day pruning of the outbox and the receipts, as seen from `days` later. */
  function pruneOutboxAndReceipts(days: number): void {
    for (const job of getDb().prepare("SELECT idempotency_key FROM channel_outbound_publish_jobs").all() as Array<{
      idempotency_key: string;
    }>) {
      markChannelOutboundPublishJobPublished(job.idempotency_key, Date.now());
    }
    const later = Date.now() + days * 24 * 60 * 60_000;
    const cutoff = later - CHANNEL_OUTBOUND_RECEIPT_RETENTION_MS;
    expect(prunePublishedChannelOutboundPublishJobs(cutoff, later)).toBeGreaterThan(0);
    pruneExpiredChannelOutboundReceipts(cutoff, later);
  }
  const rawPostsOf = (jobs: ChannelOutboundJob[], key: string) =>
    jobs.filter((job) => job.request.idempotencyKey === key && job.request.content.type === "text");

  for (const days of [8, 30]) {
    it(`tells a refusal whose notice was lost, however late the next pass runs (resumed ${days} days later)`, async () => {
      const { child, jobs, dependencies } = await threadAskedByAnotherSession();
      const ok = withRealOutbox(dependencies, jobs);
      await closeSlackThread(child, "Trabalho pronto", ok);
      recordChannelOutboundFinalFailure({ idempotencyKey: completionOf()!.idempotencyKey, error: "not_paired" });
      await reconcileThreadCompletionDeliveries(dyingBeforeNoticeHandOff(dependencies, jobs));
      expect(completionOf()!.state).toBe("refused");
      expect(posts(jobs)).toHaveLength(0);

      const resumed = { ...ok, now: () => Date.now() + days * 24 * 60 * 60_000 };
      await reconcileThreadCompletionDeliveries(resumed);
      await reconcileThreadCompletionDeliveries(resumed);

      expect(rawPostsOf(jobs, noticeKeyOf())).toHaveLength(1);
      expect(pendingCompletionTitles()).toEqual(["conclusão não entregue"]);
    });
  }

  it("never posts a refusal notice twice, even after the runner prunes the outbox and the receipts (day 30)", async () => {
    const { child, jobs, dependencies } = await threadAskedByAnotherSession();
    const ok = withRealOutbox(dependencies, jobs);
    await closeSlackThread(child, "Trabalho pronto", ok);
    recordChannelOutboundFinalFailure({ idempotencyKey: completionOf()!.idempotencyKey, error: "not_paired" });
    await reconcileThreadCompletionDeliveries(ok);
    receiptSent(noticeKeyOf(), "1796500000.000904");
    await reconcileThreadCompletionDeliveries(ok);
    expect(completionOf()).toMatchObject({ slackShown: "refused", slackMessageId: "1796500000.000904" });

    pruneOutboxAndReceipts(15);
    const resumed = { ...ok, now: () => Date.now() + 30 * 24 * 60 * 60_000 };
    await reconcileThreadCompletionDeliveries(resumed);
    await reconcileThreadCompletionDeliveries(resumed);

    expect(rawPostsOf(jobs, noticeKeyOf())).toHaveLength(1);
    expect(edits(jobs)).toHaveLength(0);
    expect(completionItems()).toHaveLength(1);
  });

  it("asks the channel to keep the notice post's receipt (it proves the post and says where it is)", async () => {
    const { child, jobs, dependencies } = await threadAskedByAnotherSession();
    const ok = withRealOutbox(dependencies, jobs);
    await closeSlackThread(child, "Trabalho pronto", ok);
    recordChannelOutboundFinalFailure({ idempotencyKey: completionOf()!.idempotencyKey, error: "not_paired" });
    await reconcileThreadCompletionDeliveries(ok);
    expect(posts(jobs)[0]!.request.retainReceipt).toBe(true);
  });

  it("edits the original hold notice after the pruning even when no pass copied its id before (day 30)", async () => {
    const { child, jobs, dependencies } = await threadAskedByAnotherSession();
    const ok = withRealOutbox(dependencies, jobs);
    await closeSlackThread(child, "Trabalho pronto", ok);
    await reconcileThreadCompletionDeliveries(later(ok));
    // The post went out; no pass ran since, so the row has not copied its id yet.
    receiptSent(noticeKeyOf(), "1796500000.000906");
    expect(completionOf()!.slackMessageId).toBeNull();

    pruneOutboxAndReceipts(15);
    receiptSent(completionOf()!.idempotencyKey);
    const resumed = { ...ok, now: () => Date.now() + 30 * 24 * 60 * 60_000 };
    await reconcileThreadCompletionDeliveries(resumed);
    await reconcileThreadCompletionDeliveries(resumed);

    expect(completionOf()).toMatchObject({
      state: "delivered",
      slackShown: "delivered",
      slackMessageId: "1796500000.000906",
    });
    expect(rawPostsOf(jobs, noticeKeyOf())).toHaveLength(1);
    expect(edits(jobs)).toHaveLength(1);
    expect(edits(jobs)[0]!.request.content).toMatchObject({ providerMessageId: "1796500000.000906" });
  });

  it("never posts a second notice when a pass died between handing off the post and recording it, after the pruning (day 30)", async () => {
    const { child, jobs, dependencies } = await threadAskedByAnotherSession();
    const ok = withRealOutbox(dependencies, jobs);
    await closeSlackThread(child, "Trabalho pronto", ok);
    recordChannelOutboundFinalFailure({ idempotencyKey: completionOf()!.idempotencyKey, error: "not_paired" });
    // The post is handed off, then the pass dies before recording it on the row.
    await reconcileThreadCompletionDeliveries(dyingAfterNoticeHandOff(dependencies, jobs));
    expect(completionOf()!.slackShown).toBeNull();
    receiptSent(noticeKeyOf(), "1796500000.000907");

    pruneOutboxAndReceipts(15);
    const resumed = { ...ok, now: () => Date.now() + 30 * 24 * 60 * 60_000 };
    await reconcileThreadCompletionDeliveries(resumed);
    await reconcileThreadCompletionDeliveries(resumed);

    expect(rawPostsOf(jobs, noticeKeyOf())).toHaveLength(1);
    expect(completionOf()).toMatchObject({ slackShown: "refused", slackMessageId: "1796500000.000907" });
    expect(pendingCompletionTitles()).toEqual(["conclusão não entregue"]);
  });

  it("withdraws a hold by editing the message it recorded, after the runner pruned its receipt (day 30)", async () => {
    const { child, jobs, dependencies } = await threadAskedByAnotherSession();
    const ok = withRealOutbox(dependencies, jobs);
    await closeSlackThread(child, "Trabalho pronto", ok);
    await reconcileThreadCompletionDeliveries(later(ok));
    receiptSent(noticeKeyOf(), "1796500000.000905");
    await reconcileThreadCompletionDeliveries(later(ok));
    expect(completionOf()!.slackMessageId).toBe("1796500000.000905");

    pruneOutboxAndReceipts(15);
    receiptSent(completionOf()!.idempotencyKey);
    const resumed = { ...ok, now: () => Date.now() + 30 * 24 * 60 * 60_000 };
    await reconcileThreadCompletionDeliveries(resumed);
    await reconcileThreadCompletionDeliveries(resumed);

    expect(completionOf()!.state).toBe("delivered");
    expect(rawPostsOf(jobs, noticeKeyOf())).toHaveLength(1);
    expect(edits(jobs)).toHaveLength(1);
    expect(edits(jobs)[0]!.request.content).toMatchObject({ providerMessageId: "1796500000.000905" });
    expect(pendingCompletionTitles()).toEqual(["conclusão entregue"]);
  });

  it("converges to refused when a refusal whose record was lost is refused again on the next attempt", async () => {
    const { child, jobs, dependencies } = await threadAskedByAnotherSession();
    const ok = withRealOutbox(dependencies, jobs);
    await closeSlackThread(child, "Trabalho pronto", ok);
    // The first refusal was not recorded (the runner that got it could not write it): after the hold time it is held.
    await reconcileThreadCompletionDeliveries(later(ok));
    expect(completionOf()!.state).toBe("held");
    receiptSent(noticeKeyOf(), "1796500000.000903");
    // Another runner sends again and the channel refuses again: this time the refusal is recorded.
    recordChannelOutboundFinalFailure({ idempotencyKey: completionOf()!.idempotencyKey, error: "not_paired" });

    await reconcileThreadCompletionDeliveries(later(ok));
    await reconcileThreadCompletionDeliveries(later(ok));

    expect(completionOf()).toMatchObject({ state: "refused", cause: "not_paired" });
    expect(posts(jobs)).toHaveLength(1);
    expect(edits(jobs)).toHaveLength(1);
    expect(contentText(edits(jobs)[0]!)).toContain("NÃO chegou");
    expect(pendingCompletionTitles()).toEqual(["conclusão não entregue"]);
  });

  it("never edits the hold notice before Slack says where it is; posts nothing new meanwhile", async () => {
    const { child, jobs, dependencies } = await threadAskedByAnotherSession();
    const ok = withRealOutbox(dependencies, jobs);
    await closeSlackThread(child, "Trabalho pronto", ok);
    await reconcileThreadCompletionDeliveries(later(ok));
    receiptSent(completionOf()!.idempotencyKey);

    await reconcileThreadCompletionDeliveries(later(ok));
    expect(completionOf()!.state).toBe("delivered");
    expect(posts(jobs)).toHaveLength(1);
    expect(edits(jobs)).toHaveLength(0);
    expect(pendingCompletionTitles()).toEqual(["conclusão entregue"]);

    receiptSent(noticeKeyOf(), "1796500000.000901");
    await reconcileThreadCompletionDeliveries(later(ok));
    expect(edits(jobs)).toHaveLength(1);
  });

  it("keeps one inbox item per close and state, even after the first was delivered to a turn", async () => {
    const { child, jobs, dependencies } = await threadAskedByAnotherSession();
    const ok = withRealOutbox(dependencies, jobs);
    await closeSlackThread(child, "Trabalho pronto", ok);
    recordChannelOutboundFinalFailure({ idempotencyKey: completionOf()!.idempotencyKey, error: "not_paired" });
    await reconcileThreadCompletionDeliveries(ok);
    const [item] = completionItems();
    getDb().prepare("UPDATE session_inbox SET state = 'delivered' WHERE id = ?").run(item!.id);

    // A repeat is a clean no-op, not a write that fails on the item's identity.
    expect(await reconcileThreadCompletionDeliveries(ok)).toBe(0);
    expect(await reconcileThreadCompletionDeliveries(ok)).toBe(0);

    expect(completionItems()).toHaveLength(1);
    expect(completionItems()[0]!.state).toBe("delivered");
  });

  it("does not claim a direct completion to a paused external chat, even on a repeat close", async () => {
    const { applyWorkControl } = await import("../../runtime/work-pause.js");
    const { child, jobs, dependencies } = await threadAskedByAnotherSession();
    const pause = applyWorkControl("luis-dm", "owner", "stop", "!pause");
    const id = "slack-thread:req-1";
    await closeSlackThread(child, "done", dependencies);
    const pending = getSlackThreadLifecycle(id)!;
    expect(pending.parentReturnRequested).toBeTrue();
    expect(pending.parentEventId).toBeTruthy();
    await expect(closeSlackThread(child, "done", dependencies)).rejects.toMatchObject({
      code: "THREAD_PARENT_RETURN_PENDING",
    });
    expect(getSlackThreadLifecycle(id)?.parentEventId).toBe(pending.parentEventId);
    expect(await deliverSlackThreadParentReturn(id, dependencies)).toBeFalse();
    const completions = () => jobs.filter((job) => textOf(job).includes("slack-thread-completion:"));
    expect(completions()).toHaveLength(0);
    expect(getSlackThreadLifecycle(id)?.parentNotifiedAt).toBeUndefined();
    applyWorkControl("luis-dm", "owner", "release", `!resume ${pause.id}`);
    expect(await deliverSlackThreadParentReturn(id, dependencies)).toBeTrue();
    expect(await deliverSlackThreadParentReturn(id, dependencies)).toBeFalse();
    expect(completions()).toHaveLength(1);
  });

  it("retries a completion with the text it first prepared, even after the Slack link got recorded", async () => {
    const { child, jobs, dependencies } = await threadAskedByAnotherSession();
    // The first hand-off is published, then lost before the return is recorded (a crash).
    const lost = {
      ...dependencies,
      publishOutbound: mock(async (job: ChannelOutboundJob) => {
        jobs.push(job);
        return { ok: false };
      }),
    };
    await closeSlackThread(child, "Trabalho pronto", lost);
    const record = getSlackThreadLifecycle("slack-thread:req-1")!;
    expect(record.parentNotifiedAt).toBeUndefined();
    const root = dbGetChat(record.rootCanonicalChatId!)!;
    dbUpsertChat({
      channel: root.channel,
      instanceId: root.instanceId,
      platformChatId: root.platformChatId,
      chatType: root.chatType,
      title: "root",
      rawProvenance: { source: "slack.socket_mode", teamId: "T0LATER" },
    });
    expect(buildCompletionForAskingChat(getSlackThreadLifecycle("slack-thread:req-1")!)).toContain("T0LATER");

    expect(await deliverSlackThreadParentReturn("slack-thread:req-1", dependencies)).toBe(true);

    const completions = jobs.filter((job) => textOf(job).includes("slack-thread-completion:"));
    expect(completions).toHaveLength(2);
    expect(contentText(completions[1]!)).toBe(contentText(completions[0]!));
    expect(contentText(completions[1]!)).toContain("Link indisponível");
    expect(getSlackThreadLifecycle("slack-thread:req-1")?.parentNotifiedAt).toBeDefined();
    expect(completionOf()?.handedOffAt).not.toBeNull();
  });

  it("keeps the refusal of an earlier close and tells it, after the thread was reopened and closed again", async () => {
    const { child, jobs, dependencies } = await threadAskedByAnotherSession();
    const ok = withRealOutbox(dependencies, jobs);
    await closeSlackThread(child, "Primeiro resultado", ok);
    const first = completionOf()!;
    recordChannelOutboundFinalFailure({ idempotencyKey: first.idempotencyKey, error: "invalid_args" });

    const parent = getSession("ravi-parent")!;
    const sent = await sendSlackThreadMessage(
      { parentSession: parent, ref: child.name!, message: "Continua", continueRequested: true },
      ok,
    );
    expect(sent.reopened).toBe(true);
    await closeSlackThread(getSession(child.sessionKey)!, "Segundo resultado", ok);
    const second = completionOf()!;
    expect(second.closeSequence).toBe(first.closeSequence + 1);
    receiptSent(second.idempotencyKey);

    await reconcileThreadCompletionDeliveries(ok);

    expect(getThreadCompletionDelivery(first.requestId, first.closeSequence)).toMatchObject({
      state: "refused",
      cause: "invalid_args",
      text: expect.stringContaining("Primeiro resultado"),
    });
    expect(completionOf()).toMatchObject({ state: "delivered", text: expect.stringContaining("Segundo resultado") });
    expect(posts(jobs)).toHaveLength(1);
    expect(contentText(posts(jobs)[0]!)).toContain("invalid_args");
  });

  it("never sends the completion to Slack when the asking chat has no connection, and keeps the return pending", async () => {
    getOrCreateSession("luis-dm", "ravi", "/tmp/ravi", { name: "luis-dm", chatType: "dm" });
    const { accountId: _account, instanceId: _instance, ...bareOrigin } = origin;
    const fixture = seedPendingCreation({ origin: bareOrigin, initiatorSessionKey: "luis-dm" });
    await finalizeSlackThreadCreation(fixture.requestId, {
      publishPrompt: mock(async () => {}),
      publishEvent: mock(async () => {}),
    });
    const child = getSession(`ravi-parent:thread:${fixture.threadTs}`)!;
    const jobs: ChannelOutboundJob[] = [];
    const dependencies = {
      publishPrompt: mock(async () => {}),
      publishEvent: mock(async () => {}),
      publishOutbound: mock(async (job: ChannelOutboundJob) => {
        jobs.push(job);
        return { ok: true };
      }),
    };

    const closed = await closeSlackThread(child, "Trabalho pronto", dependencies);

    expect(jobs.filter((job) => textOf(job).includes("slack-thread-completion:"))).toHaveLength(0);
    expect(closed.parentReturnDelivered).toBe(false);
    expect(getSlackThreadLifecycle(fixture.requestId)?.parentNotifiedAt).toBeUndefined();
  });

  it("moves a completion forward only: a refusal or a delivery is final", () => {
    seedPendingCreation({ origin });
    const base = { requestId: "slack-thread:req-1", closeSequence: 1 };
    prepareThreadCompletion({ ...base, idempotencyKey: "k:1", text: "t", now: 1 });
    markThreadCompletionHandedOff({ ...base, now: 1 });
    expect(settleThreadCompletionDelivery({ ...base, state: "held", cause: "late", now: 2 })).toBe(true);
    expect(settleThreadCompletionDelivery({ ...base, state: "held", cause: "late", now: 3 })).toBe(false);
    expect(settleThreadCompletionDelivery({ ...base, state: "refused", cause: "no", now: 4 })).toBe(true);
    expect(settleThreadCompletionDelivery({ ...base, state: "held", cause: "late", now: 5 })).toBe(false);
    expect(settleThreadCompletionDelivery({ ...base, state: "delivered", cause: null, now: 6 })).toBe(false);
    expect(getThreadCompletionDelivery(base.requestId, 1)).toMatchObject({ state: "refused", heldAt: 2 });
  });

  it("fits the complete UTF-8 envelope and keeps the longest whole result prefix", () => {
    seedPendingCreation({ origin });
    const base = getSlackThreadLifecycle("slack-thread:req-1")!;
    const note = "\n… (resultado cortado aqui; a íntegra está na thread do Slack)";
    expect(COMPLETION_MAX_BYTES).toBe(64_000);
    for (const [title, teamId, platformChatId] of [
      ["Pesquisa em background", "T0WORKSPACE", "D0OPERATOR05"],
      ["Ação 🐝", "T01", "D123"],
    ] as const) {
      const root = dbUpsertChat({
        channel: "slack",
        instanceId: "slack-home",
        platformChatId,
        chatType: "dm",
        rawProvenance: { source: "slack.socket_mode", teamId },
      });
      const providerThreadId = "1796500000.000005";
      const record = { ...base, initialPrompt: title, rootCanonicalChatId: root.id, platformChatId, providerThreadId };
      const head = `Thread "${title}" concluída.\n`;
      const tail = `\nLink: slack://channel?team=${teamId}&id=${platformChatId}&thread_ts=${providerThreadId}`;
      const room = 64_000 - Buffer.byteLength(head + tail);
      const cut = room - Buffer.byteLength(note);
      const check = (closeResult: string, expectedBody: string) => {
        const text = buildCompletionForAskingChat({ ...record, closeResult });
        const expected = head + expectedBody + tail;
        expect(Buffer.byteLength(text)).toBeLessThanOrEqual(64_000);
        expect(Buffer.byteLength(text)).toBe(Buffer.byteLength(expected));
        expect(text).toBe(expected);
        expect(text).not.toContain("\uFFFD");
        expect(Buffer.from(text).toString("utf8")).toBe(text);
      };
      for (const bytes of [0, 1, room - 1, room, room + 1, 63_999, 64_000, 64_001]) {
        const result = "a".repeat(bytes);
        check(result, bytes <= room ? result : "a".repeat(cut) + note);
      }
      for (const symbol of ["a", "ç", "漢", "🐝"]) {
        const width = Buffer.byteLength(symbol);
        const exact = "a".repeat(room - width) + symbol;
        check(exact, exact);
        // The cut falls before, inside or immediately after this symbol.
        for (let available = 0; available <= width; available++) {
          const prefix = "a".repeat(cut - available);
          check(prefix + symbol + "x".repeat(80), prefix + (available === width ? symbol : "") + note);
        }
      }
    }
  });

  it("keeps a four-byte character whole at the title abbreviation boundary", () => {
    seedPendingCreation({ origin });
    const base = getSlackThreadLifecycle("slack-thread:req-1")!;
    for (const count of [77, 78]) {
      const prefix = "x".repeat(count);
      const title = prefix + "🐝" + "ab";
      const text = buildCompletionForAskingChat({ ...base, initialPrompt: title, closeResult: "ok" });
      expect(Buffer.byteLength(text)).toBeLessThanOrEqual(64_000);
      expect(Buffer.from(text).toString("utf8")).toBe(text);
      expect(text.startsWith(`Thread "${prefix}${count === 77 ? "🐝" : ""}…" concluída.\nok\n`)).toBe(true);
    }
  });

  it("keeps the whole completion under the transport limit, cutting only the result and never a character", () => {
    seedPendingCreation({ origin });
    const record = { ...getSlackThreadLifecycle("slack-thread:req-1")!, closeResult: "çã".repeat(16_370) };
    const text = buildCompletionForAskingChat(record as any);
    expect(new TextEncoder().encode(text).length).toBeLessThanOrEqual(COMPLETION_MAX_BYTES);
    expect(text).toContain("resultado cortado aqui");
    expect(text).toContain("Link indisponível");
    expect(text).not.toContain("\uFFFD");
    const small = buildCompletionForAskingChat({ ...record, closeResult: "pronto" } as any);
    expect(small).not.toContain("cortado");
  });

  it("reads a complete receipt whose send failed as a refusal, a suppressed one as a refusal, and a sent one as delivered", () => {
    const base = { now: 0, handedOffAt: 0, finalFailure: null };
    const receipt = (fields: Record<string, unknown>) => ({ idempotencyKey: "k", ...fields }) as any;
    expect(
      decideThreadCompletionDelivery({
        ...base,
        receipt: receipt({ state: "complete", lastErrorPhase: "send", lastErrorMessage: "boom" }),
      }),
    ).toEqual({ state: "refused", cause: "boom" });
    expect(
      decideThreadCompletionDelivery({
        ...base,
        receipt: receipt({ state: "suppressed", suppressionReason: "cooldown" }),
      })?.state,
    ).toBe("refused");
    expect(
      decideThreadCompletionDelivery({
        ...base,
        receipt: receipt({ state: "complete", lastErrorPhase: "canonical_persist" }),
      })?.state,
    ).toBe("delivered");
    expect(
      decideThreadCompletionDelivery({
        ...base,
        receipt: receipt({ state: "sent" }),
        finalFailure: { idempotencyKey: "k", error: "x", failedAt: 0 },
      })?.state,
    ).toBe("delivered");
    expect(decideThreadCompletionDelivery({ ...base, receipt: null })).toBeNull();
  });

  it("closes a thread asked by its own parent without a result exactly as before (no return)", async () => {
    const fixture = seedPendingCreation({ origin });
    await finalizeSlackThreadCreation(fixture.requestId, {
      publishPrompt: mock(async () => {}),
      publishEvent: mock(async () => {}),
    });
    const child = getSession(`ravi-parent:thread:${fixture.threadTs}`)!;
    const prompts: Array<Record<string, any>> = [];
    await closeSlackThread(child, undefined, {
      publishPrompt: mock(async (_sessionName: string, payload: Record<string, unknown>) => {
        prompts.push(payload as Record<string, any>);
      }),
      publishEvent: mock(async () => {}),
    });
    expect(prompts.filter((payload) => payload._slackThreadLifecycle?.eventType === "thread.closed")).toHaveLength(0);
  });

  it("keeps the completion in Slack when the thread has no origin", async () => {
    const fixture = seedPendingCreation();
    await finalizeSlackThreadCreation(fixture.requestId, {
      publishPrompt: mock(async () => {}),
      publishEvent: mock(async () => {}),
    });
    const child = getSession(`ravi-parent:thread:${fixture.threadTs}`)!;
    const parentPrompts: Array<Record<string, any>> = [];
    await closeSlackThread(child, "Pronto", {
      publishPrompt: mock(async (sessionName: string, payload: Record<string, unknown>) => {
        if (sessionName === "ravi-parent") parentPrompts.push(payload as Record<string, any>);
      }),
      publishEvent: mock(async () => {}),
    });
    expect(parentPrompts[0]?.source).toMatchObject({ channel: "slack", chatId: "C123" });
  });
});

describe("Slack thread orchestration", () => {
  function capture() {
    const prompts: Array<{
      sessionName: string;
      payload: Record<string, unknown>;
      options?: PublishSessionPromptOptions;
    }> = [];
    return {
      prompts,
      dependencies: {
        publishPrompt: mock(
          async (sessionName: string, payload: Record<string, unknown>, options?: PublishSessionPromptOptions) => {
            prompts.push({ sessionName, payload, options });
          },
        ),
        publishEvent: mock(async () => {}),
      },
    };
  }

  it.each(["", " \t\n ", "\\n", "\\r\\n"])(
    "rejects decoded-empty message %j as USAGE_ERROR without lifecycle effects",
    async (input) => {
      const fixture = seedPendingCreation();
      const dependencies = { ...capture().dependencies, publishOutbound: mock(async () => {}) };
      await finalizeSlackThreadCreation(fixture.requestId, dependencies);
      const parent = getSession("ravi-parent")!;
      const child = getSession(`ravi-parent:thread:${fixture.threadTs}`)!;
      await closeSlackThread(child, undefined, dependencies);
      const before = getSlackThreadLifecycle(fixture.requestId);
      dependencies.publishPrompt.mockClear();
      dependencies.publishEvent.mockClear();
      dependencies.publishOutbound.mockClear();

      const message = decodeLiteralLineBreaks(input);
      await expect(reportSlackThreadProgress(child, message, dependencies)).rejects.toMatchObject({
        name: "CliExpectedError",
        code: "USAGE_ERROR",
        exitCode: 2,
        message: "Report message is required",
      });
      await expect(
        sendSlackThreadMessage({ parentSession: parent, ref: fixture.requestId, message }, dependencies),
      ).rejects.toMatchObject({
        name: "CliExpectedError",
        code: "USAGE_ERROR",
        exitCode: 2,
        message: "Thread message is required",
      });
      expect(getSlackThreadLifecycle(fixture.requestId)).toEqual(before);
      expect(dependencies.publishPrompt).not.toHaveBeenCalled();
      expect(dependencies.publishEvent).not.toHaveBeenCalled();
      expect(dependencies.publishOutbound).not.toHaveBeenCalled();
    },
  );

  it("reminds the parent of every open handoff through the thread's parent notice", async () => {
    const { createSlackThreadHandoffParentNotifier } = await import("./thread-lifecycle.js");
    const { declareHandoff } = await import("../../handoffs/service.js");
    const fixture = seedPendingCreation({ teamId: "T0123" });
    const { prompts, dependencies } = capture();
    await finalizeSlackThreadCreation(fixture.requestId, dependencies);
    prompts.length = 0;
    const child = getSession(`ravi-parent:thread:${fixture.threadTs}`)!;
    const parent = getSession("ravi-parent")!;
    const now = Date.now();
    const handoff = await declareHandoff({
      childSessionKey: child.sessionKey,
      parentSessionKey: parent.sessionKey,
      kind: "review",
      ref: "abc1234",
      now: now - 16 * 60_000,
    });
    const notify = createSlackThreadHandoffParentNotifier(dependencies);
    expect(await notify({ parentSessionKey: parent.sessionKey, due: [handoff], open: [handoff], now })).toBe(true);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]!.sessionName).toBe("ravi-parent");
    expect(prompts[0]!.payload).toMatchObject({
      deliveryBarrier: "after_response",
      _slackThreadLifecycle: { eventType: "thread.handoff_reminder", eventId: `handoff-reminder:${handoff.id}` },
      _turnOrigin: { producer: "channel", action: "session.return" },
    });
    expect(prompts[0]!.payload.prompt).toContain("espera por você há mais de 15 min.");
    expect(prompts[0]!.payload.prompt).toContain(`espera revisão (abc1234) há 16 min`);
    expect(prompts[0]!.payload.prompt).toContain(handoff.id);

    // A child that is not a Slack thread is not this adapter's to remind.
    const stranger = { ...handoff, childSessionKey: "agent:main:not-a-thread" };
    expect(await notify({ parentSessionKey: parent.sessionKey, due: [stranger], open: [stranger], now })).toBe(false);
    expect(prompts).toHaveLength(1);

    // The next reminder names what is new to the parent; the waits it was already reminded of, unchanged, are only
    // counted (11/12: a list of ~60 waits came back with every reminder).
    const told = { ...handoff, id: "hof_told-1", parentNudgedAt: now - 60_000 };
    const toldToo = { ...handoff, id: "hof_told-2", parentNudgedAt: now - 120_000 };
    const neverTold = { ...handoff, id: "hof_new-1", parentNudgedAt: null };
    prompts.length = 0;
    expect(
      await notify({
        parentSessionKey: parent.sessionKey,
        due: [handoff],
        open: [handoff, told, toldToo, neverTold],
        now,
      }),
    ).toBe(true);
    const text = prompts[0]!.payload.prompt as string;
    expect(text).toContain(handoff.id);
    expect(text).toContain("hof_new-1");
    expect(text).not.toContain("hof_told-1");
    expect(text).not.toContain("hof_told-2");
    expect(text).toContain("(+2 esperas abertas já lembradas, sem mudança: ravi sessions handoffs)");
  });

  it("a reminder publish that timed out after it went out is of unknown outcome, not a failure to retry", async () => {
    const { createSlackThreadHandoffParentNotifier } = await import("./thread-lifecycle.js");
    const { declareHandoff } = await import("../../handoffs/service.js");
    const { HandoffDeliveryUncertain } = await import("../../handoffs/reconcile.js");
    const { SessionPromptPublishTimeoutError } = await import("../../omni/session-stream.js");
    const fixture = seedPendingCreation({ teamId: "T0123" });
    const { dependencies } = capture();
    await finalizeSlackThreadCreation(fixture.requestId, dependencies);
    const child = getSession(`ravi-parent:thread:${fixture.threadTs}`)!;
    const parent = getSession("ravi-parent")!;
    const now = Date.now();
    const handoff = await declareHandoff({
      childSessionKey: child.sessionKey,
      parentSessionKey: parent.sessionKey,
      kind: "review",
      now: now - 16 * 60_000,
    });
    const timeout = (phase: "publish" | "connect") =>
      new SessionPromptPublishTimeoutError({ phase, attempts: 3, messageId: "m", waitedMs: 45_000, cause: null });
    // The request went out (phase "publish"): the parent may have it.
    const sent = createSlackThreadHandoffParentNotifier({
      ...dependencies,
      publishPrompt: async () => {
        throw timeout("publish");
      },
    });
    await expect(
      sent({ parentSessionKey: parent.sessionKey, due: [handoff], open: [handoff], now }),
    ).rejects.toBeInstanceOf(HandoffDeliveryUncertain);
    // Nothing was sent (phase "connect"): a plain failure, retried on the next tick.
    const unsent = createSlackThreadHandoffParentNotifier({
      ...dependencies,
      publishPrompt: async () => {
        throw timeout("connect");
      },
    });
    const error = await unsent({ parentSessionKey: parent.sessionKey, due: [handoff], open: [handoff], now }).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(SessionPromptPublishTimeoutError);
    expect(error).not.toBeInstanceOf(HandoffDeliveryUncertain);
    // Any other failure (untyped) may have reached the parent.
    const untyped = createSlackThreadHandoffParentNotifier({
      ...dependencies,
      publishPrompt: async () => {
        throw Object.assign(new Error("CONNECTION_CLOSED"), { code: "CONNECTION_CLOSED" });
      },
    });
    await expect(
      untyped({ parentSessionKey: parent.sessionKey, due: [handoff], open: [handoff], now }),
    ).rejects.toBeInstanceOf(HandoffDeliveryUncertain);
  });

  it("an ack lost, then a connection closed on the retry, may have reached the parent: no owner notice, no resend", async () => {
    const { createSlackThreadHandoffParentNotifier } = await import("./thread-lifecycle.js");
    const { declareHandoff } = await import("../../handoffs/service.js");
    const { reconcileHandoffs, resetUncertainParentRemindersForTest, HANDOFF_OWNER_ESCALATION_MS } = await import(
      "../../handoffs/reconcile.js"
    );
    const { publishSessionPromptWithRetry } = await import("../../omni/session-stream.js");
    resetUncertainParentRemindersForTest();
    const fixture = seedPendingCreation({ teamId: "T0123" });
    const { dependencies } = capture();
    await finalizeSlackThreadCreation(fixture.requestId, dependencies);
    const child = getSession(`ravi-parent:thread:${fixture.threadTs}`)!;
    const parent = getSession("ravi-parent")!;
    const t0 = Date.now() - HANDOFF_OWNER_ESCALATION_MS - 5 * 60_000;
    await declareHandoff({
      childSessionKey: child.sessionKey,
      parentSessionKey: parent.sessionKey,
      kind: "merge",
      now: t0,
    });
    // The production retry over an in-memory stream: the first publish is stored but its ack is lost (TIMEOUT),
    // the retry finds the connection closed (#1448 review B4).
    let publishes = 0;
    const stream = async () => {
      publishes++;
      if (publishes === 1) throw Object.assign(new Error("TIMEOUT"), { code: "TIMEOUT" });
      throw Object.assign(new Error("CONNECTION_CLOSED"), { code: "CONNECTION_CLOSED" });
    };
    const notify = createSlackThreadHandoffParentNotifier({
      ...dependencies,
      publishPrompt: async (_session, _payload, options) =>
        publishSessionPromptWithRetry(stream, options ?? {}, { delay: async () => {} }),
    });
    let ownerCalls = 0;
    const ports = {
      notifyParent: notify,
      notifyOwner: async () => {
        ownerCalls++;
        return true;
      },
    };
    const now = Date.now();
    await reconcileHandoffs({ now, ports });
    const afterFirstTick = publishes;
    await reconcileHandoffs({ now: now + 30_000, ports });
    expect(afterFirstTick).toBeGreaterThanOrEqual(2);
    expect(publishes).toBe(afterFirstTick);
    expect(ownerCalls).toBe(0);
    resetUncertainParentRemindersForTest();
  });

  it("closing a waiting thread through the shared close path ends its handoff", async () => {
    const { declareHandoff, listOpenHandoffs } = await import("../../handoffs/service.js");
    const fixture = seedPendingCreation({ teamId: "T0123" });
    const { dependencies } = capture();
    await finalizeSlackThreadCreation(fixture.requestId, dependencies);
    const child = getSession(`ravi-parent:thread:${fixture.threadTs}`)!;
    const parent = getSession("ravi-parent")!;
    const handoff = await declareHandoff({
      childSessionKey: child.sessionKey,
      parentSessionKey: parent.sessionKey,
      kind: "review",
    });
    expect(listOpenHandoffs(parent.sessionKey).map((h) => h.id)).toContain(handoff.id);
    // closeSlackThreadRecord is what both the CLI and the Slack close command call.
    const record = findSlackThreadLifecycleByChildSession(child.sessionKey)!;
    await closeSlackThreadRecord(record, undefined, dependencies);
    expect(listOpenHandoffs(parent.sessionKey).map((h) => h.id)).not.toContain(handoff.id);
  });

  it("names the thread by title, session and link when it returns or reports to the parent", async () => {
    const fixture = seedPendingCreation({ teamId: "T0123" });
    const { prompts, dependencies } = capture();
    await finalizeSlackThreadCreation(fixture.requestId, dependencies);
    prompts.length = 0;
    const child = getSession(`ravi-parent:thread:${fixture.threadTs}`)!;

    const report = await reportSlackThreadProgress(child, "Found the failing commit", dependencies);
    await closeSlackThread(child, "The branch is fixed", dependencies);

    const link = `slack://channel?team=T0123&id=C123&thread_ts=${fixture.threadTs}`;
    expect(prompts.map((entry) => entry.sessionName)).toEqual(["ravi-parent", "ravi-parent"]);
    expect(prompts[0]!.payload).toMatchObject({
      prompt: [
        `[System] Inform: Slack thread "Investigate the branch" (${child.name}) reporta progresso.`,
        `Link: ${link}`,
        "Progresso: Found the failing commit",
      ].join("\n"),
      source: { chatId: "C123", actorType: "system" },
      deliveryBarrier: "after_response",
      _slackThreadLifecycle: { eventType: "thread.report", eventId: report.messageId },
      _turnOrigin: { producer: "channel", action: "session.return" },
    });
    expect((prompts[0]!.payload.source as Record<string, unknown>).threadId).toBeUndefined();
    expect(prompts[0]!.options).toEqual({ messageId: report.messageId });
    expect(prompts[1]!.payload.prompt).toBe(
      [
        `[System] Inform: Slack thread "Investigate the branch" (${child.name}) concluída.`,
        `Link: ${link}`,
        "Resultado: The branch is fixed",
      ].join("\n"),
    );
    expect(findSlackThreadLifecycleByChildSession(child.sessionKey)?.status).toBe("closed");
  });

  it("settles a refused root once and shows the parent a safe reason without a child", async () => {
    getOrCreateSession("ravi-parent", "ravi", "/tmp/ravi", { name: "ravi-parent", chatType: "channel" });
    const parent = getSession("ravi-parent")!;
    const { idempotencyKey, lifecycle, job } = acceptSlackThreadRoot({
      parentSessionKey: parent.sessionKey,
      parentSessionName: "ravi-parent",
      accountId: "ravi-slack",
      instanceId: "slack-instance-1",
      platformChatId: "C123",
      initialPrompt: "Check the branch",
    });
    expect(listSlackThreadsForSession(parent).openTotal).toBe(1);
    // The runner that holds the claim records the refusal, as the consumer does.
    const claim = {
      idempotencyKey,
      requestFingerprint: channelOutboundRequestFingerprint(job!),
      owner: "runner",
      jobId: job!.jobId,
      requestId: lifecycle.requestId,
      provider: "slack",
      sessionName: "ravi-parent",
    };
    expect(claimChannelOutboundReceipt(claim).status).toBe("acquired");
    releaseChannelOutboundReceiptClaimAsFinal({ ...claim, error: "private diagnostic" });
    const deps = { publishPrompt: mock(async () => {}), publishEvent: mock(async () => {}) };
    for (let tick = 0; tick < 2; tick++) {
      expect((await reconcileSlackThreadLifecycle(deps)).creations).toBe(0);
      const page = listSlackThreadsForSession(parent, { state: "all" });
      expect(page.openTotal).toBe(0);
      expect(page.threads).toHaveLength(1);
      expect(page.threads[0]).toMatchObject({
        requestId: lifecycle.requestId,
        status: "failed",
        rootIssue: "refused",
        childSessionKey: null,
        slackThreadTs: null,
      });
      expect(JSON.stringify(page)).not.toContain("private diagnostic");
    }
    expect(deps.publishPrompt).not.toHaveBeenCalled();
  });

  it("lists a parent's threads from the parent or a child, open by default", async () => {
    const fixture = seedPendingCreation();
    const { dependencies } = capture();
    await finalizeSlackThreadCreation(fixture.requestId, dependencies);
    const parent = getSession("ravi-parent")!;
    const child = getSession(`ravi-parent:thread:${fixture.threadTs}`)!;

    const fromParent = listSlackThreadsForSession(parent);
    expect(fromParent).toMatchObject({
      parentSessionKey: "ravi-parent",
      parentSessionName: "ravi-parent",
      threads: [
        {
          requestId: fixture.requestId,
          title: "Investigate the branch",
          status: "open",
          source: "action",
          childSessionName: child.name,
          openDecisionCount: 0,
          pendingAnswerCount: 0,
          uncertainAnswerCount: 0,
          slackThreadTs: fixture.threadTs,
          link: null,
          parentReturn: { requested: false, pending: false },
        },
      ],
    });
    expect(listSlackThreadsForSession(child).threads.map((thread) => thread.requestId)).toEqual([fixture.requestId]);

    await closeSlackThread(child, undefined, dependencies);
    expect(listSlackThreadsForSession(parent).threads).toEqual([]);
    expect(listSlackThreadsForSession(parent, { includeClosed: true }).threads[0]?.status).toBe("closed");
  });

  it("hands the PR follows that the thread armed to its parent when the thread closes", async () => {
    const fixture = seedPendingCreation();
    dbCreateAgent({ id: "ravi", cwd: "/tmp/ravi" });
    const { dependencies } = capture();
    await finalizeSlackThreadCreation(fixture.requestId, dependencies);
    const child = getSession(`ravi-parent:thread:${fixture.threadTs}`)!;
    const follow = dbCreateTrigger({
      name: "gh-follow:o/r#7",
      topic: "ravi.watch.github.>",
      message: "follow",
      agentId: "ravi",
      session: "main",
      replySession: child.name!,
      replySource: { channel: "slack", accountId: "ravi-slack", chatId: "C123", threadId: fixture.threadTs },
    });
    // The follow addresses the open thread: the store alone refuses the close.
    expect(() => closeSlackThreadLifecycle({ childSessionKey: child.sessionKey })).toThrow("active triggers");

    const closed = await closeSlackThread(child, "done", dependencies);

    expect(closed.changed).toBe(true);
    expect(dbGetTrigger(follow.id)).toMatchObject({
      replySession: "ravi-parent",
      replySource: { channel: "slack", accountId: "ravi-slack", chatId: "C123" },
    });
    expect(dbGetTrigger(follow.id)!.replySource?.threadId).toBeUndefined();
    // The running trigger runner reloads its subscriptions, so the CI event reaches the parent.
    expect(dependencies.publishEvent).toHaveBeenCalledWith("ravi.triggers.refresh", {});
  });

  it("shows on the card that a Ravi thread waits on CI once it arms a follow, without telling the parent", async () => {
    const fixture = seedPendingCreation();
    const { dependencies, prompts } = capture();
    const jobs: ChannelOutboundJob[] = [];
    const withCards = {
      ...dependencies,
      publishOutbound: mock(async (job: ChannelOutboundJob) => {
        jobs.push(job);
      }),
    };
    await finalizeSlackThreadCreation(fixture.requestId, withCards);
    const child = getSession(`ravi-parent:thread:${fixture.threadTs}`)!;
    const cards = () =>
      jobs
        .map(
          (job) =>
            (job.request.content as { threadCard?: { status?: string; waitingOn?: string; note?: string } }).threadCard,
        )
        .filter(Boolean);
    jobs.length = 0;
    const promptsBefore = prompts.length;

    const follow = dbCreateTrigger({
      name: "gh-follow:filipexyz/ravi#9100",
      topic: "ravi.watch.github.>",
      message: "follow",
      replySession: child.name!,
    });
    await reconcileSlackThreadLifecycle(withCards);
    expect(cards()).toEqual([
      expect.objectContaining({ status: "waiting", waitingOn: "CI", note: "filipexyz/ravi#9100" }),
    ]);
    expect(prompts.slice(promptsBefore).filter((prompt) => prompt.sessionName === "ravi-parent")).toEqual([]);

    // Same wait: the card is not rewritten on every tick.
    await reconcileSlackThreadLifecycle(withCards);
    expect(cards()).toHaveLength(1);

    // The follow ends: the card goes back to in progress.
    dbDeleteTrigger(follow.id);
    await reconcileSlackThreadLifecycle(withCards);
    expect(cards()).toHaveLength(2);
    expect(cards()[1]).toMatchObject({ status: "open" });
    expect(cards()[1]).not.toHaveProperty("waitingOn");
  });

  it("edits the waiting card again once the backoff passes when the edit failed; a report does not rewrite it", async () => {
    const fixture = seedPendingCreation();
    const { dependencies } = capture();
    let fail = false;
    let now = Date.now();
    const jobs: ChannelOutboundJob[] = [];
    const withCards = {
      ...dependencies,
      now: () => now,
      publishOutbound: mock(async (job: ChannelOutboundJob) => {
        if (fail) throw new Error("slack down");
        jobs.push(job);
      }),
    };
    await finalizeSlackThreadCreation(fixture.requestId, withCards);
    const child = getSession(`ravi-parent:thread:${fixture.threadTs}`)!;
    const waitingCards = () =>
      jobs.filter(
        (job) => (job.request.content as { threadCard?: { waitingOn?: string } }).threadCard?.waitingOn === "CI",
      );
    dbCreateTrigger({
      name: "gh-follow:filipexyz/ravi#9101",
      topic: "ravi.watch.github.>",
      message: "follow",
      replySession: child.name!,
    });
    fail = true;
    await reconcileSlackThreadLifecycle(withCards);
    expect(waitingCards()).toHaveLength(0);
    fail = false;
    // Review B7: the refused edit keeps its backoff; the wait rule does not record it as shown meanwhile.
    now += 1_000;
    await reconcileSlackThreadLifecycle(withCards);
    expect(waitingCards()).toHaveLength(0);
    now += 120_000;
    await reconcileSlackThreadLifecycle(withCards);
    expect(waitingCards()).toHaveLength(1);

    // A progress report does not rewrite the card: it keeps showing the wait, with no extra edit.
    const editsBefore = jobs.length;
    await reportSlackThreadProgress(child, "Rodando o CI", withCards);
    await reportSlackThreadProgress(child, "Ainda rodando o CI", withCards);
    await reportSlackThreadProgress(child, "Quase lá", withCards);
    await reconcileSlackThreadLifecycle(withCards);
    await reconcileSlackThreadLifecycle(withCards);
    expect(jobs.length).toBe(editsBefore);
    expect(waitingCards()).toHaveLength(1);

    // A change of state is one edit: the wait ends, the card shows the thread open again.
    dbDeleteTrigger(dbListTriggers().find((trigger) => trigger.name === "gh-follow:filipexyz/ravi#9101")!.id);
    await reconcileSlackThreadLifecycle(withCards);
    await reconcileSlackThreadLifecycle(withCards);
    expect(jobs.length).toBe(editsBefore + 1);
    expect((jobs.at(-1)!.request.content as { threadCard?: { status?: string } }).threadCard?.status).toBe("open");
  });

  describe("PR follows a closing thread hands to its parent", () => {
    async function threadWithFollow(publishEvent = mock(async (_topic: string, _data: unknown) => {})) {
      const fixture = seedPendingCreation();
      dbCreateAgent({ id: "ravi", cwd: "/tmp/ravi" });
      const dependencies = { ...capture().dependencies, publishEvent };
      await finalizeSlackThreadCreation(fixture.requestId, dependencies);
      const child = getSession(`ravi-parent:thread:${fixture.threadTs}`)!;
      const addressedToChild = {
        topic: "ravi.watch.github.>",
        agentId: "ravi",
        session: "main",
        replySession: child.name!,
        replySource: { channel: "slack", accountId: "ravi-slack", chatId: "C123", threadId: fixture.threadTs },
      };
      const follow = dbCreateTrigger({ ...addressedToChild, name: "gh-follow:o/r#7", message: "follow" });
      return { fixture, child, dependencies, publishEvent, addressedToChild, follow };
    }

    it("leaves the follows with the thread while another active trigger refuses the close, and moves them when it goes through", async () => {
      const { fixture, child, dependencies, publishEvent, addressedToChild, follow } = await threadWithFollow();
      const other = dbCreateTrigger({ ...addressedToChild, name: "custom-review", message: "other" });
      const refreshes = () => publishEvent.mock.calls.filter(([topic]) => topic === "ravi.triggers.refresh").length;

      // Another active trigger refuses the close. Only that one is named: the PR follow would have moved.
      await expect(closeSlackThread(child, "done", dependencies)).rejects.toMatchObject({
        code: "THREAD_TRIGGERS_PENDING",
        details: { triggerIds: [other.id] },
      });
      expect(dbGetTrigger(follow.id)!.replySession).toBe(child.name);
      expect(dbGetTrigger(follow.id)!.replySource?.threadId).toBe(fixture.threadTs);
      expect(refreshes()).toBe(0);
      expect(triggersRefreshPending()).toBe(false);
      expect(getSlackThreadLifecycle(fixture.requestId)?.status).toBe("open");

      // Once nothing refuses, the close moves the follow in the same transaction and tells the runner.
      dbDeleteTrigger(other.id);
      const closed = await closeSlackThread(child, "done", dependencies);
      expect(closed.changed).toBe(true);
      expect(dbGetTrigger(follow.id)).toMatchObject({
        replySession: "ravi-parent",
        replySource: { channel: "slack", accountId: "ravi-slack", chatId: "C123" },
      });
      expect(dbGetTrigger(follow.id)!.replySource?.threadId).toBeUndefined();
      expect(refreshes()).toBe(1);
      expect(triggersRefreshPending()).toBe(false);
    });

    it("leaves the follows with the thread while a pending decision refuses the close", async () => {
      const { fixture, child, dependencies, publishEvent, follow } = await threadWithFollow();
      askDecisionRecord(
        {
          type: "thread",
          id: fixture.requestId,
          chatId: getSlackThreadLifecycle(fixture.requestId)!.threadCanonicalChatId!,
          sessionKey: child.sessionKey,
        },
        { key: "which-branch", ask: "Which branch?" },
      );

      await expect(closeSlackThread(child, "done", dependencies)).rejects.toMatchObject({
        code: "THREAD_DECISIONS_PENDING",
      });

      // The thread is still open and still the one that must react to its CI.
      expect(dbGetTrigger(follow.id)!.replySession).toBe(child.name);
      expect(dbGetTrigger(follow.id)!.replySource?.threadId).toBe(fixture.threadTs);
      expect(publishEvent.mock.calls.filter(([topic]) => topic === "ravi.triggers.refresh")).toHaveLength(0);
      expect(triggersRefreshPending()).toBe(false);
      expect(getSlackThreadLifecycle(fixture.requestId)?.status).toBe("open");
    });

    it("publishes a lost refresh again from follow maintenance until the runner has been told", async () => {
      let brokerUp = false;
      const publishEvent = mock(async (topic: string) => {
        if (topic === "ravi.triggers.refresh" && !brokerUp) throw new Error("broker disconnected");
      });
      const { child, dependencies, follow } = await threadWithFollow(publishEvent);

      // The close completes, the follow is on the parent, and the refresh event is lost.
      expect((await closeSlackThread(child, "done", dependencies)).changed).toBe(true);
      expect(dbGetTrigger(follow.id)!.replySession).toBe("ravi-parent");
      expect(triggersRefreshPending()).toBe(true);

      let refreshes = 0;
      const maintain = (emitTriggersRefresh: () => Promise<void>) =>
        runGhFollowMaintenance({
          readPending: () => [],
          listPrStates: () => new Map([[7, "OPEN"]]),
          listWatches: () => [],
          ensureWatches: async () => {},
          emitTriggersRefresh,
        });

      // The broker is still down: the intent stays, and the sweep reports the error without losing it.
      const down = await maintain(async () => {
        throw new Error("still down");
      });
      expect(down.errors).toBeGreaterThan(0);
      expect(down.refreshRepublished).toBeUndefined();
      expect(triggersRefreshPending()).toBe(true);

      // Once it is back, the next sweep publishes it, clears the intent, and later sweeps stay quiet.
      brokerUp = true;
      const back = await maintain(async () => {
        refreshes++;
      });
      expect(back.refreshRepublished).toBe(true);
      expect(refreshes).toBe(1);
      expect(triggersRefreshPending()).toBe(false);
      await maintain(async () => {
        refreshes++;
      });
      expect(refreshes).toBe(1);
    });

    it("keeps the intent another close saved while this close's refresh event was in flight", async () => {
      let newerIntent: string | undefined;
      const publishEvent = mock(async (topic: string) => {
        // Another close commits its own handoff, and so its own intent, while this publish is awaited.
        if (topic === "ravi.triggers.refresh") newerIntent = markTriggersRefreshPending(Date.now() + 1);
      });
      const { child, dependencies, follow } = await threadWithFollow(publishEvent);

      expect((await closeSlackThread(child, "done", dependencies)).changed).toBe(true);
      expect(dbGetTrigger(follow.id)!.replySession).toBe("ravi-parent");

      // This close cleared the intent it saved, not the newer one: that close's own publish may still fail.
      expect(newerIntent).toBeDefined();
      expect(readTriggersRefreshPending()).toBe(newerIntent!);

      // So follow maintenance still publishes it, once, and then the intent is gone.
      let refreshes = 0;
      const swept = await runGhFollowMaintenance({
        readPending: () => [],
        listPrStates: () => new Map([[7, "OPEN"]]),
        listWatches: () => [],
        ensureWatches: async () => {},
        emitTriggersRefresh: async () => {
          refreshes++;
        },
      });
      expect(swept.refreshRepublished).toBe(true);
      // (The sweep also publishes when it repairs a row, so only that it published is asserted.)
      expect(refreshes).toBeGreaterThan(0);
      expect(triggersRefreshPending()).toBe(false);
    });

    it("does not clear an intent saved while the sweep's own refresh event was in flight", async () => {
      const lost = mock(async (topic: string) => {
        if (topic === "ravi.triggers.refresh") throw new Error("broker disconnected");
      });
      const { child, dependencies } = await threadWithFollow(lost);
      expect((await closeSlackThread(child, "done", dependencies)).changed).toBe(true);
      expect(triggersRefreshPending()).toBe(true);
      const publishedIntent = readTriggersRefreshPending();

      let newerIntent: string | undefined;
      const maintain = (emitTriggersRefresh: () => Promise<void>) =>
        runGhFollowMaintenance({
          readPending: () => [],
          listPrStates: () => new Map([[7, "OPEN"]]),
          listWatches: () => [],
          ensureWatches: async () => {},
          emitTriggersRefresh,
        });

      // A close commits a new intent while the sweep's event is being published.
      const first = await maintain(async () => {
        newerIntent ??= markTriggersRefreshPending(Date.now() + 1);
      });
      expect(first.refreshRepublished).toBe(true);
      expect(newerIntent).toBeDefined();
      expect(newerIntent).not.toBe(publishedIntent);
      // The sweep published what it had read, so it clears that; the newer one stays for the next sweep.
      expect(readTriggersRefreshPending()).toBe(newerIntent!);

      const second = await maintain(async () => {});
      expect(second.refreshRepublished).toBe(true);
      expect(triggersRefreshPending()).toBe(false);
    });
  });

  it("sends parent instructions into the thread, reopening a closed one only to continue it, and only from the parent", async () => {
    const fixture = seedPendingCreation();
    const { prompts, dependencies } = capture();
    await finalizeSlackThreadCreation(fixture.requestId, dependencies);
    const parent = getSession("ravi-parent")!;
    const child = getSession(`ravi-parent:thread:${fixture.threadTs}`)!;
    await closeSlackThread(child, undefined, dependencies);
    prompts.length = 0;

    // New work goes to a new thread: a closed thread refuses a plain message, publishes nothing
    // and stays closed, and the refusal hands over the `--from` command.
    const refused = sendSlackThreadMessage(
      { parentSession: parent, ref: child.name!, message: "Now ship the console" },
      dependencies,
    );
    await expect(refused).rejects.toMatchObject({ code: "THREAD_CLOSED" });
    await expect(refused).rejects.toThrow("is closed: it finished its work");
    await refused.catch((error: { suggestedAction?: string }) =>
      expect(error.suggestedAction).toContain(`--from ${child.name!}`),
    );
    expect(prompts).toHaveLength(0);
    expect(getSlackThreadLifecycle(fixture.requestId)?.status).toBe("closed");

    const sent = await sendSlackThreadMessage(
      { parentSession: parent, ref: child.name!, message: "Also check the release branch", continueRequested: true },
      dependencies,
    );

    expect(sent.reopened).toBe(true);
    expect(sent.continued).toBe(true);
    expect(sent.record.status).toBe("open");
    expect(prompts).toHaveLength(1);
    expect(prompts[0]!.sessionName).toBe(child.name!);
    expect(prompts[0]!.payload).toMatchObject({
      prompt: "[System] Execute: [from: ravi-parent] Also check the release branch",
      source: { chatId: "C123", threadId: fixture.threadTs, actorType: "agent", actorAgentId: "ravi" },
      deliveryBarrier: "after_response",
      deliveryBarrierSource: "default",
      _slackThreadLifecycle: { eventType: "thread.message", reopened: true },
      _turnOrigin: {
        producer: "session-relay",
        action: "execute",
        principal: { type: "agent", id: "ravi" },
        session: { key: "ravi-parent", name: "ravi-parent" },
      },
    });

    const byRequest = await sendSlackThreadMessage(
      { parentSession: parent, ref: fixture.requestId, message: "Status?" },
      dependencies,
    );
    expect(byRequest.reopened).toBe(false);
    expect(byRequest.continued).toBe(false);
    await expect(
      sendSlackThreadMessage({ parentSession: child, ref: fixture.requestId, message: "Hi" }, dependencies),
    ).rejects.toThrow("this session is a thread");
    await expect(
      sendSlackThreadMessage({ parentSession: parent, ref: "unknown-thread", message: "Hi" }, dependencies),
    ).rejects.toThrow("Slack thread not found for this session: unknown-thread");
  });

  it("hands the publish its deadline and reports a send confirmed only after a timed-out attempt", async () => {
    const fixture = seedPendingCreation();
    const { prompts, dependencies } = capture();
    await finalizeSlackThreadCreation(fixture.requestId, dependencies);
    const parent = getSession("ravi-parent")!;
    const child = getSession(`ravi-parent:thread:${fixture.threadTs}`)!;
    prompts.length = 0;
    const seen: Array<PublishSessionPromptOptions | undefined> = [];
    const lostAckDependencies = {
      ...dependencies,
      publishPrompt: mock(
        async (_sessionName: string, _payload: Record<string, unknown>, options?: PublishSessionPromptOptions) => {
          seen.push(options);
          // What the stream retry reports when its own first attempt timed out and the retry found the copy.
          options?.onAck?.({ duplicate: false, confirmedAfterTimeout: true });
        },
      ),
    };
    const sent = await sendSlackThreadMessage(
      { parentSession: parent, ref: child.name!, message: "Rebase the stack", deadlineAt: 123_456 },
      lostAckDependencies,
    );
    expect(seen[0]?.deadlineAt).toBe(123_456);
    // The id is derived from the content: a timeout may tell the caller that repeating the command is safe.
    expect(seen[0]?.repeatable).toBe(true);
    expect(sent).toMatchObject({ duplicate: false, confirmedAfterTimeout: true });

    // Without a deadline the publish keeps its fixed attempts.
    await sendSlackThreadMessage({ parentSession: parent, ref: child.name!, message: "Another" }, lostAckDependencies);
    expect(seen[1]?.deadlineAt).toBeUndefined();
  });

  it("retains a public thread-send once, even when its transport redelivers", async () => {
    const fixture = seedPendingCreation();
    const { prompts, dependencies } = capture();
    await finalizeSlackThreadCreation(fixture.requestId, dependencies);
    const parent = getSession("ravi-parent")!;
    const child = getSession(`ravi-parent:thread:${fixture.threadTs}`)!;
    const { applyWorkControl, holdPausedInput, drainReleasedWork } = await import("../../runtime/work-pause.js");
    const pause = applyWorkControl(child.sessionKey, "owner", "stop", "!pause");
    prompts.length = 0;
    await sendSlackThreadMessage(
      { parentSession: parent, ref: child.name!, message: "Finish the queued work" },
      dependencies,
    );
    const payload = prompts[0]!.payload as unknown as import("../../runtime/message-types.js").RuntimeLaunchPrompt;
    for (let n = 0; n < 2; n++)
      expect(holdPausedInput(child.sessionKey, payload, { receipt: "runtime-start:send" })).toBeTrue();
    const calls: string[] = [];
    const drain = () =>
      drainReleasedWork(async (_name, prompt) => {
        calls.push(prompt.prompt);
      });
    await drain();
    expect(calls).toHaveLength(0);
    const senderHold = applyWorkControl(parent.sessionKey, "owner", "sender-stop", "!pause");
    applyWorkControl(child.sessionKey, "owner", "resume", `!resume ${pause.id}`);
    await Promise.all([drain(), drain()]);
    expect(calls).toHaveLength(0);
    applyWorkControl(parent.sessionKey, "owner", "sender-release", `!resume ${senderHold.id}`);
    await Promise.all([drain(), drain()]);
    expect(calls).toEqual([payload.prompt]);
  });

  it("makes a repeated thread-send safe: the same key or the same content collapses to one queued instruction", async () => {
    const fixture = seedPendingCreation();
    const { prompts, dependencies } = capture();
    await finalizeSlackThreadCreation(fixture.requestId, dependencies);
    const parent = getSession("ravi-parent")!;
    const child = getSession(`ravi-parent:thread:${fixture.threadTs}`)!;
    prompts.length = 0;
    // Stand in for the stream: a message id it already holds acks as a duplicate, like JetStream inside its window.
    const held = new Set<string>();
    const dedupingDependencies = {
      ...dependencies,
      publishPrompt: mock(
        async (sessionName: string, payload: Record<string, unknown>, options?: PublishSessionPromptOptions) => {
          prompts.push({ sessionName, payload, options });
          const id = options?.messageId ?? "";
          options?.onAck?.({ duplicate: held.has(id) });
          held.add(id);
        },
      ),
    };
    const send = (message: string, extra: { idempotencyKey?: string } = {}) =>
      sendSlackThreadMessage({ parentSession: parent, ref: child.name!, message, ...extra }, dedupingDependencies);

    // No key: the content is the key, so retrying the identical command after a TIMEOUT cannot double it.
    const first = await send("Rebase the stack on dev");
    const retry = await send("Rebase the stack on dev");
    expect(first).toMatchObject({ duplicate: false, deduplicatedBy: "content" });
    expect(retry).toMatchObject({ duplicate: true, deduplicatedBy: "content" });
    expect(retry.messageId).toBe(first.messageId);

    // Another text is another instruction.
    const other = await send("Rebase the stack on main");
    expect(other.duplicate).toBe(false);
    expect(other.messageId).not.toBe(first.messageId);

    // An explicit key outlives a reworded message: the same key queues once, a new key queues again.
    const keyed = await send("Run the gate", { idempotencyKey: "gate-1" });
    const keyedRetry = await send("Run the gate again, reworded", { idempotencyKey: "gate-1" });
    const keyedNew = await send("Run the gate", { idempotencyKey: "gate-2" });
    expect(keyed).toMatchObject({ duplicate: false, deduplicatedBy: "key" });
    expect(keyedRetry).toMatchObject({ duplicate: true, deduplicatedBy: "key", messageId: keyed.messageId });
    expect(keyedNew).toMatchObject({ duplicate: false, deduplicatedBy: "key" });
    expect(keyedNew.messageId).not.toBe(keyed.messageId);
    // A blank key is no key: it falls back to the content.
    expect((await send("Plain", { idempotencyKey: "  " })).deduplicatedBy).toBe("content");
  });

  it("refuses a message to an open thread idle for 72 h unless the parent continues it", async () => {
    const fixture = seedPendingCreation();
    const { prompts, dependencies } = capture();
    await finalizeSlackThreadCreation(fixture.requestId, dependencies);
    const parent = getSession("ravi-parent")!;
    const child = getSession(`ravi-parent:thread:${fixture.threadTs}`)!;
    prompts.length = 0;
    const later = { ...dependencies, now: () => Date.now() + THREAD_STALE_AFTER_MS + 60_000 };
    const almost = { ...dependencies, now: () => Date.now() + THREAD_STALE_AFTER_MS - 60 * 60_000 };

    await expect(
      sendSlackThreadMessage({ parentSession: parent, ref: child.name!, message: "New work" }, later),
    ).rejects.toMatchObject({ code: "THREAD_STALE" });
    expect(prompts).toHaveLength(0);

    await sendSlackThreadMessage({ parentSession: parent, ref: child.name!, message: "Same work" }, almost);
    const continued = await sendSlackThreadMessage(
      { parentSession: parent, ref: child.name!, message: "Same work, days later", continueRequested: true },
      later,
    );
    expect(continued).toMatchObject({ reopened: false, continued: true });
    expect(prompts).toHaveLength(2);
  });

  it("queues a thread-send behind the thread's turn unless the parent asks to steer or interrupt it", async () => {
    const fixture = seedPendingCreation();
    const { prompts, dependencies } = capture();
    await finalizeSlackThreadCreation(fixture.requestId, dependencies);
    const parent = getSession("ravi-parent")!;
    const child = getSession(`ravi-parent:thread:${fixture.threadTs}`)!;
    prompts.length = 0;

    const send = (
      message: string,
      choice: { deliveryBarrier?: DeliveryBarrier; deliveryBarrierSource?: DeliveryBarrierSource } = {},
    ) => sendSlackThreadMessage({ parentSession: parent, ref: child.name!, message, ...choice }, dependencies);
    await send("no choice");
    await send("the CLI default", { deliveryBarrier: "after_response", deliveryBarrierSource: "default" });
    await send("steer", { deliveryBarrier: "after_tool" });
    await send("interrupt", { deliveryBarrier: "immediate_interrupt", deliveryBarrierSource: "explicit" });

    expect(THREAD_SEND_DEFAULT_DELIVERY_BARRIER).toBe("after_response");
    expect(prompts.map((prompt) => [prompt.payload.deliveryBarrier, prompt.payload.deliveryBarrierSource])).toEqual([
      ["after_response", "default"],
      ["after_response", "default"],
      ["after_tool", "explicit"],
      ["immediate_interrupt", "explicit"],
    ]);
  });

  it("marks the root card reopened when the delivery of a queued instruction reopens the thread", async () => {
    const fixture = seedPendingCreation({ requestedBy: "Ana Souza" });
    const { dependencies } = capture();
    const jobs: ChannelOutboundJob[] = [];
    const withCards = {
      ...dependencies,
      publishOutbound: mock(async (job: ChannelOutboundJob) => {
        jobs.push(job);
      }),
    };
    await finalizeSlackThreadCreation(fixture.requestId, withCards);
    const child = getSession(`ravi-parent:thread:${fixture.threadTs}`)!;
    const instruction = (eventType: string, childSessionKey = child.sessionKey) => ({
      _slackThreadLifecycle: {
        eventType,
        requestId: fixture.requestId,
        parentSessionKey: "ravi-parent",
        childSessionKey,
      },
    });
    const refreshCard = (record: Parameters<typeof updateReopenedSlackThreadCard>[0]) =>
      updateReopenedSlackThreadCard(record, withCards);

    // The thread closes itself from a turn of its own session; the parent from one of its own.
    const turnOf = (sessionKey: string, sessionName: string) =>
      createRuntimeContext({ kind: "turn-runtime", sessionKey, sessionName, capabilities: [] });
    const threadTurn = turnOf(child.sessionKey, child.name!);
    const parentTurn = turnOf("ravi-parent", "ravi-parent");
    const closeIn = (context: { contextId: string; sessionKey?: string }, result: string) =>
      runWithContext({ contextId: context.contextId, sessionKey: context.sessionKey }, () =>
        closeSlackThread(child, result, withCards),
      );

    // An open thread has nothing to reopen.
    expect(reopenThreadsForDeliveredInstructions([instruction("thread.message")], { refreshCard })).toEqual([]);
    await closeIn(threadTurn, "R1");
    jobs.length = 0;

    // Only a parent's instruction for this child reopens it; a report, another child and an unknown thread do not.
    expect(
      reopenThreadsForDeliveredInstructions(
        [
          instruction("thread.report"),
          instruction("thread.message", "ravi-parent:thread:9.9"),
          { _slackThreadLifecycle: { ...instruction("thread.message")._slackThreadLifecycle, requestId: "missing" } },
          undefined,
          null,
        ],
        { refreshCard },
      ),
    ).toEqual([]);
    expect(getSlackThreadLifecycle(fixture.requestId)?.status).toBe("closed");
    expect(jobs).toHaveLength(0);

    // Two instructions delivered in one turn reopen the thread once.
    expect(
      reopenThreadsForDeliveredInstructions([instruction("thread.message"), instruction("thread.message")], {
        refreshCard,
      }),
    ).toEqual([fixture.requestId]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(getSlackThreadLifecycle(fixture.requestId)?.status).toBe("open");
    expect(jobs.map((job) => (job.request.content as { threadCard?: { status?: string } }).threadCard?.status)).toEqual(
      ["reopened"],
    );

    // A failing card update never stops the delivery that reopened the thread.
    await closeIn(threadTurn, "R2");
    expect(
      reopenThreadsForDeliveredInstructions([instruction("thread.message")], {
        refreshCard: async () => {
          throw new Error("outbound is down");
        },
      }),
    ).toEqual([fixture.requestId]);
    expect(getSlackThreadLifecycle(fixture.requestId)?.status).toBe("open");

    // A close the parent made stands, whatever is queued: delivering the instruction does not undo it.
    await closeIn(parentTurn, "closed by the parent");
    expect(getSlackThreadLifecycle(fixture.requestId)?.status).toBe("closed");
    jobs.length = 0;
    expect(reopenThreadsForDeliveredInstructions([instruction("thread.message")], { refreshCard })).toEqual([]);
    expect(getSlackThreadLifecycle(fixture.requestId)?.status).toBe("closed");
    expect(jobs).toHaveLength(0);
  });

  it("updates the thread's root card on close and reopen, not on a report", async () => {
    const fixture = seedPendingCreation({ requestedBy: "Ana Souza" });
    const { dependencies } = capture();
    const jobs: ChannelOutboundJob[] = [];
    const withCards = {
      ...dependencies,
      publishOutbound: mock(async (job: ChannelOutboundJob) => {
        jobs.push(job);
      }),
    };
    await finalizeSlackThreadCreation(fixture.requestId, withCards);
    const parent = getSession("ravi-parent")!;
    const child = getSession(`ravi-parent:thread:${fixture.threadTs}`)!;
    expect(jobs).toHaveLength(0);

    await reportSlackThreadProgress(child, "Found the failing commit", withCards);
    await closeSlackThread(child, "The branch is fixed", withCards);
    await closeSlackThread(child, "The branch is fixed", withCards);
    await sendSlackThreadMessage(
      { parentSession: parent, ref: child.name!, message: "Check again", continueRequested: true },
      withCards,
    );
    await sendSlackThreadMessage({ parentSession: parent, ref: child.name!, message: "Status?" }, withCards);

    // A report, a repeated close and a send to an open thread leave the card as it is.
    expect(jobs.map((job) => (job.request.content as { threadCard?: unknown }).threadCard)).toEqual([
      {
        status: "closed",
        note: "The branch is fixed",
        updatedAt: expect.any(Number),
        requestedBy: "Ana Souza",
        runtime: "codex · gpt-5.6 · high · verbose",
      },
      {
        status: "reopened",
        updatedAt: expect.any(Number),
        requestedBy: "Ana Souza",
        runtime: "codex · gpt-5.6 · high · verbose",
      },
    ]);
    expect(jobs[0]!.request).toMatchObject({
      origin: { sessionName: "ravi-parent", responsePhase: "chat_action" },
      target: { channel: "slack", accountId: "ravi-slack", instanceId: "slack-instance-1", chatId: "C123" },
      content: {
        type: "chat_action",
        actionId: "message.edit",
        providerMessageId: fixture.threadTs,
        text: "Investigate the branch",
      },
    });
    expect(new Set(jobs.map((job) => job.request.idempotencyKey)).size).toBe(2);
  });

  it("leaves the root of a thread a person started alone", async () => {
    const { dependencies } = capture();
    const publishOutbound = mock(async () => {});
    getOrCreateSession("ravi-parent", "ravi", "/tmp/ravi", { name: "ravi-parent", chatType: "channel" });
    const child = getOrCreateSession("ravi-parent:thread:1713000000.000900", "ravi", "/tmp/ravi", {
      name: "ravi-parent-thread",
      chatType: "channel",
    });
    const threadChat = dbUpsertChat({
      channel: "slack",
      instanceId: "slack-instance-1",
      platformChatId: "C123#1713000000.000900",
      chatType: "thread",
      title: "C123",
    });
    registerSlackThreadInboundLifecycle({
      childSession: child,
      accountId: "ravi-slack",
      instanceId: "slack-instance-1",
      platformChatId: "C123",
      threadCanonicalChatId: threadChat.id,
      providerThreadId: "1713000000.000900",
    });

    await reportSlackThreadProgress(child, "Halfway", { ...dependencies, publishOutbound });
    await closeSlackThread(child, "Done", { ...dependencies, publishOutbound });

    expect(publishOutbound).not.toHaveBeenCalled();
  });

  it("refuses to send to a thread whose first turn has not started", async () => {
    const fixture = seedPendingCreation();
    const { dependencies } = capture();
    const parent = getSession("ravi-parent")!;

    await expect(
      sendSlackThreadMessage({ parentSession: parent, ref: fixture.requestId, message: "Hi" }, dependencies),
    ).rejects.toThrow(`Slack thread has not started yet: ${fixture.requestId}`);
    await expect(
      sendSlackThreadMessage({ parentSession: parent, ref: fixture.requestId, message: "Hi" }, dependencies),
    ).rejects.toMatchObject({ code: "THREAD_NOT_STARTED" });
  });

  it("marks an open thread whose session is gone as missing, not unstarted, and refuses to send to it", async () => {
    const fixture = seedPendingCreation();
    const { dependencies } = capture();
    await finalizeSlackThreadCreation(fixture.requestId, dependencies);
    const parent = getSession("ravi-parent")!;
    const childKey = `ravi-parent:thread:${fixture.threadTs}`;
    expect(listSlackThreadsForSession(parent).threads[0]?.childSessionMissing).toBe(false);

    deleteSession(childKey);

    const [thread] = listSlackThreadsForSession(parent).threads;
    expect(thread).toMatchObject({
      status: "open",
      childSessionKey: childKey,
      childSessionMissing: true,
    });
    const record = getSlackThreadLifecycle(fixture.requestId)!;
    expect(
      summarizeSlackThreadRuntime({ ...record, providerOverride: undefined, effortOverride: undefined }),
    ).toMatchObject({ providerSource: "child_missing", effortSource: "child_missing" });
    await expect(
      sendSlackThreadMessage({ parentSession: parent, ref: fixture.requestId, message: "Hi" }, dependencies),
    ).rejects.toMatchObject({ code: "THREAD_SESSION_MISSING" });
    await expect(
      sendSlackThreadMessage({ parentSession: parent, ref: "unknown-thread", message: "Hi" }, dependencies),
    ).rejects.toMatchObject({ code: "THREAD_NOT_FOUND" });
    await expect(
      sendSlackThreadMessage(
        { parentSession: { ...parent, name: "team's channel" }, ref: "unknown-thread", message: "Hi" },
        dependencies,
      ),
    ).rejects.toMatchObject({
      code: "THREAD_NOT_FOUND",
      suggestedAction: "List this session's threads with: ravi sessions threads --all --session 'team'\\''s channel'",
    });
  });

  it("titles a thread with the first line of its initial message, trimmed", () => {
    expect(slackThreadTitle({ initialPrompt: "\n  Fix the deploy  \nDetails follow" })).toBe("Fix the deploy");
    expect(slackThreadTitle({ initialPrompt: `${"x".repeat(100)}` })).toBe(`${"x".repeat(79)}…`);
    expect(slackThreadTitle({})).toBeUndefined();
  });
});

function isCardEdit(job: ChannelOutboundJob): boolean {
  const content = job.request.content;
  return content.type === "chat_action" && content.actionId === "message.edit" && !!content.threadCard;
}

function cardOf(job: ChannelOutboundJob) {
  const content = job.request.content;
  if (content.type !== "chat_action" || content.actionId !== "message.edit") throw new Error("Expected card edit");
  return content;
}

function emptyLive(): SessionQueueLiveSnapshot {
  return {
    takenAt: Date.now(),
    pool: { active: 0, limit: 2, backgroundLimit: 1, interactiveReserved: 1, pendingStarts: 0 },
    sessions: [],
    pendingStarts: [],
    credentialHolds: [],
  };
}

const emptySnapshot = async () => ({ live: emptyLive(), liveError: null });
const emptyRetained = () => ({ items: [], truncated: false, coverage: { status: "ok" as const, error: null } });

function seedPendingCreation(
  input: {
    channelId?: string;
    chatType?: "channel" | "dm";
    teamId?: string;
    requestedBy?: string;
    initiatorContextId?: string;
    initialPrompt?: string;
    requestId?: string;
    threadTs?: string;
    origin?: Parameters<typeof createSlackThreadLifecycle>[0]["origin"];
    /** The session that asked, when it is not the parent (a WhatsApp DM session whose thread opened in Slack). */
    initiatorSessionKey?: string;
  } = {},
): {
  requestId: string;
  threadTs: string;
} {
  const channelId = input.channelId ?? "C123";
  const chatType = input.chatType ?? "channel";
  getOrCreateSession("ravi-parent", "ravi", "/tmp/ravi", {
    name: "ravi-parent",
    chatType,
  });
  const rootChat = dbUpsertChat({
    channel: "slack",
    instanceId: "slack-instance-1",
    platformChatId: channelId,
    chatType,
    title: channelId,
    ...(input.teamId ? { rawProvenance: { source: "slack.socket_mode", teamId: input.teamId } } : {}),
  });
  const requestId = input.requestId ?? "slack-thread:req-1";
  const threadTs = input.threadTs ?? "1713000000.000100";
  createSlackThreadLifecycle({
    requestId,
    parentSessionKey: "ravi-parent",
    parentSessionName: "ravi-parent",
    initiatorSessionKey: input.initiatorSessionKey ?? "ravi-parent",
    initiatorSessionName: input.initiatorSessionKey ?? "ravi-parent",
    accountId: "ravi-slack",
    instanceId: "slack-instance-1",
    platformChatId: channelId,
    rootCanonicalChatId: rootChat.id,
    initialPrompt: input.initialPrompt ?? "Investigate the branch",
    initiatorContextId: input.initiatorContextId,
    ...(input.origin ? { origin: input.origin } : {}),
    ...(input.requestedBy ? { requestedBy: input.requestedBy } : {}),
    modelOverride: "gpt-5.6",
    providerOverride: "codex",
    effortOverride: "high",
    thinkingLevel: "verbose",
  });
  markSlackThreadRootDelivered({
    requestId,
    providerThreadId: threadTs,
    canonicalRootMessageId: "cm_root",
  });
  return { requestId, threadTs };
}

/**
 * Review B1 at 76bdbb0: the gateway is the only caller of refreshSlackThreadCards. These tests drive the real
 * Gateway (runtime topic events, the thread.create delivery, the reconciliation tick, the work drain) and observe
 * the root card edit the refresh publishes. Removing any scheduleCardRefresh call, or the refresh hint, fails them.
 */
describe("gateway wiring of the Slack root card refresh (review B1)", () => {
  type GatewayInternals = {
    running: boolean;
    cardRefreshDelayMs: number;
    handleRuntimeTopicEvent(event: { topic: string; data: unknown }): Promise<void>;
    handleDeliveryObservationEvent(sessionName: string, data: Record<string, unknown>): Promise<void>;
    runSlackThreadReconciliation(): Promise<void>;
    cardBusy: boolean;
    cardRefresh?: ReturnType<typeof setTimeout>;
  };

  const until = async (condition: () => boolean, ms = 3_000) => {
    const deadline = Date.now() + ms;
    while (!condition()) {
      if (Date.now() > deadline) throw new Error("condition not reached");
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  };

  function harness(input: { snapshot?: () => Promise<{ live: SessionQueueLiveSnapshot; liveError: null }> } = {}) {
    const jobs: ChannelOutboundJob[] = [];
    const children: Array<{ name: string; key: string; createdAt: number }> = [];
    let reads = 0;
    const deps = {
      publishPrompt: mock(async () => {}),
      publishEvent: mock(async () => {}),
      publishOutbound: mock(async (job: ChannelOutboundJob) => {
        jobs.push(job);
      }),
    };
    const snapshot =
      input.snapshot ??
      (async () => {
        reads += 1;
        return { live: { ...emptyLive(), takenAt: Date.now() }, liveError: null };
      });
    // Every child has a retained start in line: a refreshed root shows "Na fila" instead of the neutral start.
    const retained = () => ({
      items: children.map((child, index) => ({
        sessionName: child.name,
        sessionKey: child.key,
        itemId: `item-${index}`,
        eligibility: "eligible" as const,
        refusedAt: child.createdAt,
        lane: "background" as const,
      })),
      truncated: false,
      coverage: { status: "ok" as const, error: null },
    });
    const gateway = new Gateway({
      omniSender: { send: mock(async () => ({})), sendTyping: mock(async () => {}) } as never,
      omniConsumer: {
        getActiveTarget: () => undefined,
        clearActiveTarget: () => {},
        renewActiveTarget: async () => false,
      } as never,
      emitEvent: async () => {},
      slackThreads: { dependencies: deps, snapshot, retained },
    });
    const g = gateway as unknown as GatewayInternals;
    g.running = true;
    g.cardRefreshDelayMs = 5;
    const track = (requestId: string) => {
      const record = getSlackThreadLifecycle(requestId)!;
      children.push({ name: record.childSessionName!, key: record.childSessionKey!, createdAt: record.createdAt });
      return record;
    };
    const edited = () => jobs.filter((job) => isCardEdit(job)).map((job) => cardOf(job));
    return { gateway, g, deps, jobs, track, edited, reads: () => reads };
  }

  it("refreshes the root of a session on a start, a terminal, an interruption and both queue hints only", async () => {
    const { g, deps, track, edited } = harness();
    const events = [
      ["prompt.received", undefined],
      ["turn.complete", undefined],
      ["turn.interrupted", undefined],
      ["status", "queued"],
      ["dispatch.queued", undefined],
      ["tool.started", undefined],
    ] as const;
    const roots = [];
    for (const [index] of events.entries()) {
      const fixture = seedPendingCreation({
        requestId: `slack-thread:hint-${index}`,
        threadTs: `1713000000.00020${index}`,
      });
      await finalizeSlackThreadCreation(fixture.requestId, deps);
      roots.push(track(fixture.requestId));
    }
    for (const [index, [type, status]] of events.entries()) {
      await g.handleRuntimeTopicEvent({
        topic: `ravi.session.${roots[index]!.childSessionName}.runtime`,
        data: { type, ...(status ? { status } : {}) },
      });
    }
    // Mutant: removing the refresh from the runtime handler (or the hint for interrupted/queued) leaves roots neutral.
    await until(() => edited().length >= 5);
    // Deterministic, not a sleep: every scheduled refresh has run and none is pending (round 12 N9).
    await until(() => !g.cardBusy && g.cardRefresh === undefined);
    expect(
      edited()
        .map((card) => card.providerMessageId)
        .sort(),
    ).toEqual([
      "1713000000.000200",
      "1713000000.000201",
      "1713000000.000202",
      "1713000000.000203",
      "1713000000.000204",
    ]);
    expect(edited().every((card) => card.threadCard?.activity?.kind === "queued")).toBe(true);
  });

  it("refreshes a root after its thread.create delivery and every root on the reconciliation tick", async () => {
    const { g, deps, track, edited } = harness();
    const created = seedPendingCreation({ requestId: "slack-thread:created", threadTs: "1713000000.000301" });
    await g.handleDeliveryObservationEvent("ravi-parent", {
      status: "delivered",
      actionId: "thread.create",
      requestId: created.requestId,
    });
    // The delivery finalized the thread through the gateway's own dependencies, then scheduled its refresh.
    expect(getSlackThreadLifecycle(created.requestId)?.status).toBe("open");
    track(created.requestId);
    // Mutant: no scheduleCardRefresh after thread.create keeps the new root neutral.
    await until(() => edited().some((card) => card.providerMessageId === "1713000000.000301"));
    const quiet = seedPendingCreation({ requestId: "slack-thread:quiet", threadTs: "1713000000.000302" });
    await finalizeSlackThreadCreation(quiet.requestId, deps);
    track(quiet.requestId);
    await g.runSlackThreadReconciliation();
    // Mutant: no sweep on the reconciliation tick leaves a root with no runtime event neutral.
    await until(() => edited().some((card) => card.providerMessageId === "1713000000.000302"));
  });

  it("runs the refresh inside the work drain and a drain cancels a refresh still pending", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reads = 0;
    const blocking = harness({
      snapshot: async () => {
        reads += 1;
        await held;
        return { live: { ...emptyLive(), takenAt: Date.now() }, liveError: null };
      },
    });
    const fixture = seedPendingCreation({ requestId: "slack-thread:drain", threadTs: "1713000000.000401" });
    await finalizeSlackThreadCreation(fixture.requestId, blocking.deps);
    const root = blocking.track(fixture.requestId);
    await blocking.g.handleRuntimeTopicEvent({
      topic: `ravi.session.${root.childSessionName}.runtime`,
      data: { type: "turn.complete" },
    });
    await until(() => reads === 1);
    let drained = false;
    const drain = blocking.gateway.requestDrain(2_000).then(() => {
      drained = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    // Mutant: a refresh outside workDrain lets the drain finish while it still reads and publishes.
    expect(drained).toBe(false);
    release();
    await drain;
    expect(drained).toBe(true);

    const pending = harness();
    const other = seedPendingCreation({ requestId: "slack-thread:pending", threadTs: "1713000000.000402" });
    await finalizeSlackThreadCreation(other.requestId, pending.deps);
    const otherRoot = pending.track(other.requestId);
    (pending.g as GatewayInternals).cardRefreshDelayMs = 40;
    await pending.g.handleRuntimeTopicEvent({
      topic: `ravi.session.${otherRoot.childSessionName}.runtime`,
      data: { type: "turn.complete" },
    });
    await pending.gateway.requestDrain(2_000);
    await new Promise((resolve) => setTimeout(resolve, 80));
    // The observable result: nothing is read or edited after the drain. Two guards give it (the drain clears the
    // pending timer and the timer callback returns once the gateway stopped running); removing only one of them
    // keeps this green, so this checks the result, not which guard produces it (round 12 N8).
    expect(pending.reads()).toBe(0);
    expect(pending.edited()).toHaveLength(0);
  });
});

describe("create-thread refusals for a chat outside Slack", () => {
  it("exposes the two typed codes and carries the next step, exit 1 (a refusal, not a usage error)", () => {
    expect(SLACK_THREAD_ERROR_CODES).toContain("THREAD_NO_SLACK_SURFACE");
    expect(SLACK_THREAD_ERROR_CODES).toContain("THREAD_HOME_NOT_OPERATOR");
    const refusal = slackThreadError("THREAD_HOME_NOT_OPERATOR", "only the operator", "ask from your own DM");
    expect(refusal).toMatchObject({
      code: "THREAD_HOME_NOT_OPERATOR",
      exitCode: 1,
      suggestedAction: "ask from your own DM",
    });
  });
});

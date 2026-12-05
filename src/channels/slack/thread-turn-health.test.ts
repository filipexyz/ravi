import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { closeSessionStore, getOrCreateSession } from "../../router/sessions.js";
import { closeRouterDb, dbCreateAgent, dbRevokeContext, getDb } from "../../router/router-db.js";
import { createRuntimeContext } from "../../runtime/context-registry.js";
import { buildRuntimeRequestContext } from "../../runtime/runtime-request-context.js";
import { canWithCapabilities } from "../../permissions/provider-runtime.js";
import type { RuntimeLaunchPrompt } from "../../runtime/message-types.js";
import {
  createRuntimeBootEpoch,
  createRuntimeTurnAttempt,
  createRuntimeRecoveryRun,
  recordRuntimeRecoveryCandidate,
  acquireRuntimeRecoveryClaim,
  completeRuntimeRecoveryClaim,
  buildRuntimeRecoveryCandidateKey,
  listRuntimeTurnAttempts,
  markRuntimeBootEpochGracefulStopped,
} from "../../runtime/crash-recovery-store.js";
import { clearRuntimeLiveState, noteRuntimeTurnSignal } from "../../runtime/live-state.js";
import { recordRuntimeTurnProgress, RUNTIME_TURN_PROGRESS_INTERVAL_MS } from "../../runtime/turn-progress.js";
import { getSessionTurn, recordSessionEvent, upsertSessionTurn } from "../../session-trace/session-trace-db.js";
import { recordTerminalTurnTrace } from "../../session-trace/runtime-trace.js";
import { recordDeliveryTrace } from "../../session-trace/channel-trace.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../../test/ravi-state.js";
import {
  listSlackThreadsForSession,
  observedTurnCallerContextId,
  reconcileSlackThreadLifecycle,
  ThreadAttentionAuthorityUnavailableError,
} from "./thread-lifecycle.js";
import { closeSlackThreadLifecycle, registerInboundSlackThread } from "./thread-lifecycle-store.js";
import { getThreadTurnHealth } from "./thread-turn-health-store.js";
import {
  THREAD_NO_SIGNAL_MS,
  THREAD_NOTICE_CAUSE_DEDUPE_MS,
  THREAD_UNRECOVERED_ABORT_GRACE_MS,
  THREAD_OWNER_LOST_GRACE_MS,
} from "./thread-turn-health.js";
import { admitThreadAttention } from "./thread-attention-admission.js";

let stateDir: string | null = null;
const parentKey = "health-parent";
const childKey = "health-parent:thread:1713000000.000100";
const childName = "health-child";
const requestId = "health-thread";
let now: number;
let startedAt: number;
let turnId: string;
let publishPrompt: ReturnType<typeof mock>;

beforeEach(async () => {
  stateDir = await createIsolatedRaviState("ravi-thread-turn-health-");
  now = Date.now();
  startedAt = now - 20 * 60_000;
  turnId = "health-turn-1";
  getOrCreateSession(parentKey, "main", "/tmp/ravi", { name: parentKey });
  getOrCreateSession(childKey, "main", "/tmp/ravi", { name: childName });
  registerInboundSlackThread({
    requestId,
    parentSessionKey: parentKey,
    parentSessionName: parentKey,
    childSessionKey: childKey,
    childSessionName: childName,
    accountId: "test-slack",
    instanceId: "test-slack",
    platformChatId: "C_TEST",
    threadCanonicalChatId: "chat-thread-test",
    providerThreadId: "1713000000.000100",
    seenAt: startedAt,
  });
  seedTurn();
  publishPrompt = mock(async () => {});
});
afterEach(async () => {
  clearRuntimeLiveState(childName);
  await cleanupIsolatedRaviState(stateDir);
  stateDir = null;
});

function seedTurn() {
  upsertSessionTurn({
    turnId,
    sessionKey: childKey,
    sessionName: childName,
    runId: "health-run",
    status: "running",
    startedAt,
    updatedAt: startedAt,
  });
  const context = createRuntimeContext({
    kind: "turn-runtime",
    agentId: "main",
    sessionKey: childKey,
    sessionName: childName,
    capabilities: [],
    metadata: { actorAuthorizationMode: "invoke-only" },
  });
  event("adapter.request", startedAt, { context_id: context.contextId });
}
function event(eventType: string, timestamp: number, payloadJson: Record<string, unknown> = {}) {
  recordSessionEvent({
    sessionKey: childKey,
    sessionName: childName,
    turnId,
    eventType,
    eventGroup: "runtime",
    timestamp,
    payloadJson,
  });
}
function terminal(
  status: "complete" | "interrupted" | "failed",
  outputState?: "final" | "incomplete" | "silent",
  abortReason?: string,
) {
  recordTerminalTurnTrace({
    sessionKey: childKey,
    sessionName: childName,
    turnId,
    status,
    eventType: status === "complete" ? "turn.complete" : status === "failed" ? "turn.failed" : "turn.interrupted",
    outputState,
    completedAt: now - 61_000,
    abortReason: status === "interrupted" ? (abortReason ?? "user_interrupt") : null,
  });
}
async function tick() {
  const result = await reconcileSlackThreadLifecycle({
    publishPrompt,
    publishEvent: mock(async () => {}),
    now: () => now,
  });
  expect(result.failures).toBe(0);
  return getThreadTurnHealth(requestId);
}
function lease(expiresAt: number) {
  const boot = createRuntimeBootEpoch({
    instanceId: "health-test",
    pid: process.pid,
    startedAt,
    lastHeartbeatAt: startedAt,
    leaseExpiresAt: expiresAt,
  });
  createRuntimeTurnAttempt({
    turnId,
    runId: "health-run",
    sessionKey: childKey,
    sessionName: childName,
    agentId: "main",
    provider: "codex",
    model: "test",
    bootEpoch: boot.bootEpoch,
    startedAt,
    lastHeartbeatAt: startedAt,
    leaseExpiresAt: expiresAt,
    checkpoint: {},
    originKind: "human",
    deliveryBarrier: "after_tool",
  });
  return boot;
}

describe("thread turn health reconciliation", () => {
  it("keeps the observed restricted turn authority in its parent attention notice", async () => {
    const caller = createRuntimeContext({
      kind: "turn-runtime",
      agentId: "main",
      sessionKey: childKey,
      sessionName: childName,
      capabilities: [{ permission: "use", objectType: "tool", objectId: "Bash", source: "test" }],
      metadata: { actorAuthorizationMode: "user-overlay", actorPrincipal: "contact:restricted-caller" },
    });
    getDb()
      .prepare("UPDATE session_events SET payload_json = ? WHERE turn_id = ? AND event_type = 'adapter.request'")
      .run(JSON.stringify({ context_id: caller.contextId }), turnId);
    // Normal completion revokes the key; the persisted caller snapshot still narrows a queued relay.
    dbRevokeContext(caller.contextId);
    terminal("complete", "incomplete");
    await tick();
    const payload = publishPrompt.mock.calls[0]?.[1];
    expect(payload).toMatchObject({ _turnOrigin: { callerContextId: caller.contextId } });
    const parentContext = buildRuntimeRequestContext({
      dbSessionKey: parentKey,
      sessionName: parentKey,
      sessionCwd: "/tmp/ravi",
      agent: { id: "main", cwd: "/tmp/ravi" },
      prompt: payload as unknown as RuntimeLaunchPrompt,
      runtimeProviderId: "codex",
      model: "test-model",
      runtimeResolution: {
        options: {},
        sources: { model: null, effort: null, thinking: null },
        hasTaskRuntimeContext: false,
      },
    }).runtimeContext;
    expect(parentContext.metadata?.relayNarrowing).toBe(true);
    expect(parentContext.metadata?.relayCallerContactId).toBe("restricted-caller");
    expect(canWithCapabilities(parentContext.capabilities, "use", "tool", "Bash")).toBe(true);
    expect(canWithCapabilities(parentContext.capabilities, "use", "tool", "Read")).toBe(false);
  });

  for (const binding of [
    "missing",
    "unknown",
    "other-session",
    "wrong-agent",
    "wrong-kind",
    "ambiguous",
    "pruned",
  ] as const) {
    it(`does not publish attention without the observed turn authority, and settles it once: ${binding}`, async () => {
      if (binding === "wrong-agent") dbCreateAgent({ id: "other-agent", cwd: "/tmp/ravi" });
      const contextId =
        binding === "missing"
          ? null
          : binding === "unknown"
            ? "ctx_missing"
            : createRuntimeContext({
                kind: binding === "wrong-kind" ? "runtime" : "turn-runtime",
                agentId: binding === "wrong-agent" ? "other-agent" : "main",
                sessionKey: binding === "other-session" ? parentKey : childKey,
                capabilities: [],
              }).contextId;
      getDb()
        .prepare("UPDATE session_events SET payload_json = ? WHERE turn_id = ? AND event_type = 'adapter.request'")
        .run(JSON.stringify({ context_id: contextId }), turnId);
      if (binding === "ambiguous") event("adapter.request", startedAt + 1, { context_id: contextId });
      // session_events retention deletes old rows: the turn is still the thread's latest, its request is gone.
      if (binding === "pruned")
        getDb().prepare("DELETE FROM session_events WHERE turn_id = ? AND event_type = 'adapter.request'").run(turnId);
      const result = await reconcileSlackThreadLifecycle({
        publishPrompt,
        publishEvent: mock(async () => {}),
        now: () => now,
      });
      expect(result.failures).toBe(1);
      expect(publishPrompt).not.toHaveBeenCalled();
      expect(getThreadTurnHealth(requestId)).toMatchObject({ state: "attention", reason: "no_signal" });
      expect(
        getDb()
          .prepare(
            "SELECT notified_turn_id, notice_retry_after, claim_id FROM slack_thread_turn_health WHERE request_id = ?",
          )
          .get(requestId),
      ).toEqual({ notified_turn_id: turnId, notice_retry_after: null, claim_id: null });
      // Past the failure retry window: a permanent gap is not retried, so the pass neither fails nor publishes again.
      now += 6 * 60_000;
      await tick();
      now += 6 * 60_000;
      await tick();
      expect(publishPrompt).not.toHaveBeenCalled();
    });
  }

  const expectedGap = {
    missing: "caller_missing",
    unknown: "caller_missing",
    "other-session": "caller_mismatch",
    "wrong-agent": "caller_mismatch",
    "wrong-kind": "caller_mismatch",
    ambiguous: "request_ambiguous",
    pruned: "request_missing",
    "other-request-session": "request_other_session",
  } as const;
  for (const binding of Object.keys(expectedGap) as Array<keyof typeof expectedGap>) {
    it(`names the authority gap, its cause and the next step: ${binding}`, () => {
      if (binding === "wrong-agent") dbCreateAgent({ id: "other-agent", cwd: "/tmp/ravi" });
      const contextId =
        binding === "missing"
          ? null
          : binding === "unknown"
            ? "ctx_missing"
            : createRuntimeContext({
                kind: binding === "wrong-kind" ? "runtime" : "turn-runtime",
                agentId: binding === "wrong-agent" ? "other-agent" : "main",
                sessionKey: binding === "other-session" ? parentKey : childKey,
                capabilities: [],
              }).contextId;
      getDb()
        .prepare("UPDATE session_events SET payload_json = ? WHERE turn_id = ? AND event_type = 'adapter.request'")
        .run(JSON.stringify({ context_id: contextId }), turnId);
      if (binding === "ambiguous") event("adapter.request", startedAt + 1, { context_id: contextId });
      if (binding === "pruned")
        getDb().prepare("DELETE FROM session_events WHERE turn_id = ? AND event_type = 'adapter.request'").run(turnId);
      if (binding === "other-request-session")
        getDb()
          .prepare("UPDATE session_events SET session_key = ? WHERE turn_id = ? AND event_type = 'adapter.request'")
          .run(parentKey, turnId);
      let thrown: unknown;
      try {
        observedTurnCallerContextId(childKey, turnId);
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(ThreadAttentionAuthorityUnavailableError);
      const error = thrown as ThreadAttentionAuthorityUnavailableError;
      expect(error.code).toBe("THREAD_ATTENTION_AUTHORITY_UNAVAILABLE");
      expect(error.gap).toBe(expectedGap[binding]);
      expect(error.retryable).toBe(false);
      expect(error.turnId).toBe(turnId);
      expect(error.message).toContain(expectedGap[binding]);
      expect(error.nextStep).toContain(`ravi sessions close-thread --session ${childName}`);
      expect(error.nextStep.length).toBeGreaterThan(`ravi sessions close-thread --session ${childName}`.length + 20);
    });
  }

  it("names a vanished child session as its own gap", () => {
    let thrown: unknown;
    try {
      observedTurnCallerContextId("health-parent:thread:gone", turnId);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ThreadAttentionAuthorityUnavailableError);
    expect((thrown as ThreadAttentionAuthorityUnavailableError).gap).toBe("session_missing");
    expect((thrown as ThreadAttentionAuthorityUnavailableError).nextStep).toContain(
      "ravi sessions close-thread --session health-parent:thread:gone",
    );
  });

  it("republishes a frozen notice under its frozen authority after the turn's evidence was pruned", async () => {
    terminal("complete", "incomplete");
    publishPrompt.mockImplementationOnce(async () => {
      throw new Error("broker down");
    });
    const first = await reconcileSlackThreadLifecycle({
      publishPrompt,
      publishEvent: mock(async () => {}),
      now: () => now,
    });
    expect(first.failures).toBe(1);
    const frozen = publishPrompt.mock.calls[0]?.[1] as { _turnOrigin?: { callerContextId?: string } };
    expect(frozen._turnOrigin?.callerContextId).toBeTruthy();
    // Retention prunes the turn's request before the retry.
    getDb().prepare("DELETE FROM session_events WHERE turn_id = ? AND event_type = 'adapter.request'").run(turnId);
    now += 6 * 60_000;
    await tick();
    expect(publishPrompt).toHaveBeenCalledTimes(2);
    expect(publishPrompt.mock.calls[1]?.[1]).toEqual(publishPrompt.mock.calls[0]?.[1]);
    // The parent's runtime admits it: the next passes neither fail nor publish again.
    await admitThreadAttention(
      parentKey,
      publishPrompt.mock.calls[1]?.[1] as unknown as RuntimeLaunchPrompt,
      async () => {},
    );
    now += 60_000;
    await tick();
    now += 60_000;
    await tick();
    expect(publishPrompt).toHaveBeenCalledTimes(2);
  });

  it("still tells the parent about the thread's next turn after an earlier turn's notice was settled", async () => {
    getDb().prepare("DELETE FROM session_events WHERE turn_id = ? AND event_type = 'adapter.request'").run(turnId);
    const first = await reconcileSlackThreadLifecycle({
      publishPrompt,
      publishEvent: mock(async () => {}),
      now: () => now,
    });
    expect(first.failures).toBe(1);
    expect(publishPrompt).not.toHaveBeenCalled();
    now += 60_000;
    turnId = "health-turn-2";
    startedAt = now - 20 * 60_000;
    seedTurn();
    await tick();
    expect(publishPrompt).toHaveBeenCalledTimes(1);
    expect(getThreadTurnHealth(requestId)).toMatchObject({ turnId: "health-turn-2", state: "attention" });
  });

  describe("a turn the provider ended without one assistant message", () => {
    // The provider closes the stream; the runtime restarts it twice and then records that it gave up.
    function providerClosesStream(attempt: number) {
      const id = `${turnId}-close-${attempt}`;
      const closedAt = startedAt + attempt * 1_000;
      upsertSessionTurn({
        turnId: id,
        sessionKey: childKey,
        sessionName: childName,
        runId: `health-run-${attempt}`,
        status: "running",
        startedAt: closedAt,
        updatedAt: closedAt,
      });
      // Each restart is a turn of its own with the runtime context the notice is issued under.
      const context = createRuntimeContext({
        kind: "turn-runtime",
        agentId: "main",
        sessionKey: childKey,
        sessionName: childName,
        capabilities: [],
        metadata: { actorAuthorizationMode: "invoke-only" },
      });
      recordSessionEvent({
        sessionKey: childKey,
        sessionName: childName,
        turnId: id,
        eventType: "adapter.request",
        eventGroup: "runtime",
        timestamp: closedAt,
        payloadJson: { context_id: context.contextId },
      });
      recordTerminalTurnTrace({
        sessionKey: childKey,
        sessionName: childName,
        turnId: id,
        status: "interrupted",
        eventType: "turn.interrupted",
        completedAt: now - 61_000,
        abortReason: "runtime_event_loop_closed",
      });
      return id;
    }
    function runtimeGivesUp(reason = "runtime_event_loop_closed", at = startedAt + 4_000) {
      // Recorded as the dispatcher does: session-wide (no turn) and with an error, which stores it under `value`.
      recordSessionEvent({
        sessionKey: childKey,
        sessionName: childName,
        eventType: "dispatch.restart_suppressed",
        eventGroup: "dispatch",
        timestamp: at,
        error: "runtime recovery exhausted",
        payloadJson: { reason, restartAttempts: 2, stashedQueueSize: 1, userResponseSuppressed: true },
      });
    }

    it("tells the parent only after the third close, when the runtime gave up, once and with the cause", async () => {
      // Closes 1 and 2: the runtime still restarts, so nothing was lost yet and the parent hears nothing.
      providerClosesStream(1);
      expect(await tick()).toMatchObject({ state: "interrupted", reason: null });
      providerClosesStream(2);
      expect(await tick()).toMatchObject({ state: "interrupted", reason: null });
      expect(publishPrompt).not.toHaveBeenCalled();

      // Close 3: the limit is spent and the runtime records that it stopped.
      const third = providerClosesStream(3);
      runtimeGivesUp();
      expect(await tick()).toMatchObject({ state: "attention", reason: "failed", turnId: third });
      const prompt = publishPrompt.mock.calls[0]?.[1] as RuntimeLaunchPrompt;
      const handle = mock(async () => {});
      await admitThreadAttention(parentKey, prompt, handle);
      now += 30_000;
      expect(await tick()).toMatchObject({ state: "attention", reason: "failed" });
      expect(publishPrompt).toHaveBeenCalledTimes(1);
      await admitThreadAttention(parentKey, prompt, handle);
      expect(handle).toHaveBeenCalledTimes(1);
      expect(prompt).toMatchObject({
        _slackThreadLifecycle: { eventType: "thread.attention", turnId: third, reason: "failed" },
      });
      const text = String(prompt.prompt);
      expect(text).toContain("runtime_event_loop_closed");
      expect(text).toContain("reiniciou o runtime 2 vez(es) e desistiu");
      expect(text).toContain("sem produzir nenhuma resposta");
      expect(text).toContain(`ravi sessions trace ${childName} --explain`);
    });

    it("names the cause the runtime recorded, whatever the provider reason is", async () => {
      providerClosesStream(1);
      runtimeGivesUp("provider_transport_failure");
      expect(await tick()).toMatchObject({ state: "attention", reason: "failed" });
      const prompt = publishPrompt.mock.calls[0]?.[1] as RuntimeLaunchPrompt;
      expect(String(prompt.prompt)).toContain("provider_transport_failure");
    });

    it("tells the parent once per thread and cause, even when the provider fails turn after turn", async () => {
      providerClosesStream(1);
      runtimeGivesUp("runtime_event_loop_closed", startedAt + 2_000);
      expect(await tick()).toMatchObject({ state: "attention", reason: "failed" });
      expect(publishPrompt).toHaveBeenCalledTimes(1);

      // The next prompt fails the same way: a new turn, a new give-up, no second notice.
      now += 60_000;
      const second = providerClosesStream(5);
      runtimeGivesUp("runtime_event_loop_closed", startedAt + 6_000);
      expect(await tick()).toMatchObject({ state: "attention", reason: "failed", turnId: second });
      expect(publishPrompt).toHaveBeenCalledTimes(1);
      now += 30_000;
      await tick();
      expect(publishPrompt).toHaveBeenCalledTimes(1);

      // A different cause is news.
      now += 60_000;
      const third = providerClosesStream(8);
      runtimeGivesUp("provider_transport_failure", startedAt + 9_000);
      expect(await tick()).toMatchObject({ state: "attention", reason: "failed", turnId: third });
      expect(publishPrompt).toHaveBeenCalledTimes(2);

      // The same cause long after the window is news again.
      now += THREAD_NOTICE_CAUSE_DEDUPE_MS + 60_000;
      const fourth = providerClosesStream(11);
      runtimeGivesUp("provider_transport_failure", startedAt + 12_000);
      expect(await tick()).toMatchObject({ state: "attention", reason: "failed", turnId: fourth });
      expect(publishPrompt).toHaveBeenCalledTimes(3);
    });

    for (const status of ["interrupted", "aborted"] as const) {
      for (const reason of ["user_interrupt", "runtime_aborted", "explicit_abort", "shutdown_all", "provider_change"]) {
        it(`stays quiet for a ${status} turn stopped on purpose (${reason}), even with a give-up record`, async () => {
          runtimeGivesUp();
          recordTerminalTurnTrace({
            sessionKey: childKey,
            sessionName: childName,
            turnId,
            status,
            eventType: "turn.interrupted",
            completedAt: now - 61_000,
            abortReason: reason,
          });
          expect(await tick()).toMatchObject({ state: "interrupted", reason: null });
          expect(publishPrompt).not.toHaveBeenCalled();
        });
      }
    }

    // The runtime does not restart these reasons, so no `dispatch.restart_suppressed` will ever be recorded.
    describe("an abort the runtime does not restart", () => {
      function endsWithoutRestart(
        reason: string,
        completedAgoMs: number,
        status: "interrupted" | "aborted" = "interrupted",
      ) {
        recordTerminalTurnTrace({
          sessionKey: childKey,
          sessionName: childName,
          turnId,
          status,
          eventType: "turn.interrupted",
          completedAt: now - completedAgoMs,
          abortReason: reason,
        });
      }

      it("tells the parent once no newer turn replaced it, with cause, retryable, mayHaveRun and requestId", async () => {
        endsWithoutRestart("provider_interrupted", THREAD_UNRECOVERED_ABORT_GRACE_MS + 1_000);
        expect(await tick()).toMatchObject({ state: "attention", reason: "failed", turnId });
        const prompt = publishPrompt.mock.calls[0]?.[1] as RuntimeLaunchPrompt;
        const text = String(prompt.prompt);
        expect(text).toContain("provider_interrupted");
        expect(text).toContain("não tenta reiniciar");
        expect(text).toContain("retryable: sim");
        expect(text).toContain("mayHaveRun: não");
        expect(text).toContain(`requestId: ${requestId}`);
        expect(text).toContain(`ravi sessions trace ${childName} --explain`);
        expect(prompt).toMatchObject({ _slackThreadLifecycle: { cause: "provider_interrupted", turnId } });
      });

      it("says the work may have run when the turn had started a tool", async () => {
        event("tool.start", startedAt + 500, { toolName: "Bash", toolId: "t1", input: "{}" });
        endsWithoutRestart("provider_interrupted", THREAD_UNRECOVERED_ABORT_GRACE_MS + 1_000, "aborted");
        expect(await tick()).toMatchObject({ state: "attention", reason: "failed" });
        const prompt = publishPrompt.mock.calls[0]?.[1] as RuntimeLaunchPrompt;
        expect(String(prompt.prompt)).toContain("mayHaveRun: sim");
      });

      it("waits for a newer turn before telling the parent", async () => {
        endsWithoutRestart("provider_interrupted", THREAD_UNRECOVERED_ABORT_GRACE_MS - 30_000);
        expect(await tick()).toMatchObject({ state: "interrupted", reason: null });
        expect(publishPrompt).not.toHaveBeenCalled();
      });

      it("says it once per thread and cause", async () => {
        endsWithoutRestart("provider_interrupted", THREAD_UNRECOVERED_ABORT_GRACE_MS + 1_000);
        expect(await tick()).toMatchObject({ state: "attention", reason: "failed" });
        expect(publishPrompt).toHaveBeenCalledTimes(1);
        now += 120_000;
        const second = `${turnId}-again`;
        upsertSessionTurn({
          turnId: second,
          sessionKey: childKey,
          sessionName: childName,
          runId: "health-run-again",
          status: "running",
          startedAt: now - 200_000,
          updatedAt: now - 200_000,
        });
        recordTerminalTurnTrace({
          sessionKey: childKey,
          sessionName: childName,
          turnId: second,
          status: "interrupted",
          eventType: "turn.interrupted",
          completedAt: now - THREAD_UNRECOVERED_ABORT_GRACE_MS - 1_000,
          abortReason: "provider_interrupted",
        });
        expect(await tick()).toMatchObject({ state: "attention", reason: "failed", turnId: second });
        expect(publishPrompt).toHaveBeenCalledTimes(1);
      });

      // The #1264 guard: a reason the runtime restarts stays quiet, however long ago the stream closed.
      for (const reason of [
        "runtime_event_loop_closed",
        "provider_transport_failure",
        "provider_turn_inactive",
        "stuck_session_reclaim",
        "fatal_tool_failure",
      ]) {
        it(`stays quiet for ${reason}, which the runtime restarts, until it gives up`, async () => {
          endsWithoutRestart(reason, 10 * THREAD_UNRECOVERED_ABORT_GRACE_MS);
          expect(await tick()).toMatchObject({ state: "interrupted", reason: null });
          expect(publishPrompt).not.toHaveBeenCalled();
        });
      }

      for (const reason of [
        // The stops a person or the host really issue (each is set by a producer in src/): never a failure notice.
        "channel_runtime_interrupt",
        "cli_session_reset",
        "cli_session_delete",
        "cli_session_prune_inactive",
        "cli_agent_session_reset",
        "slash_reset",
        "voice_cancel_turn",
        "automation_child_run_closed",
        "ephemeral_session_expired",
        "task_terminal_no_serving_task",
        "turn_authority_reduced",
        "turn_actor_no_longer_eligible",
        "user_interrupt_deferred",
        "shutdown_all_deferred",
        "provider_change_deferred",
        "nats_abort_request",
        "task_terminal_release",
        "task_blocked_release",
        "goal_activation_reload",
        "model_change_restart",
        "crash_recovery_ownership_lost",
        "deferred_abort",
        "explicit_abort_by_parent",
      ]) {
        it(`stays quiet when the host stopped it on purpose (${reason}), however long ago`, async () => {
          endsWithoutRestart(reason, 10 * THREAD_UNRECOVERED_ABORT_GRACE_MS);
          expect(await tick()).toMatchObject({ state: "interrupted", reason: null });
          expect(publishPrompt).not.toHaveBeenCalled();
        });
      }

      it("stays quiet for a reason the table does not know, however long ago, instead of guessing a failure", async () => {
        endsWithoutRestart("some_new_reason_nobody_classified", 10 * THREAD_UNRECOVERED_ABORT_GRACE_MS);
        expect(await tick()).toMatchObject({ state: "interrupted", reason: null });
        expect(publishPrompt).not.toHaveBeenCalled();
      });

      it("stays quiet when the thread already said something before the abort", async () => {
        event("assistant.message", now - 400_000, { chars: 80 });
        endsWithoutRestart("provider_interrupted", 10 * THREAD_UNRECOVERED_ABORT_GRACE_MS);
        expect(await tick()).toMatchObject({ state: "interrupted", reason: null });
        expect(publishPrompt).not.toHaveBeenCalled();
      });
    });

    it("ignores a give-up record from before the turn started", async () => {
      runtimeGivesUp("runtime_event_loop_closed", startedAt - 60_000);
      providerClosesStream(1);
      expect(await tick()).toMatchObject({ state: "interrupted", reason: null });
      expect(publishPrompt).not.toHaveBeenCalled();
    });

    it("stays quiet when a person or the parent stopped the turn, even with a give-up record", async () => {
      runtimeGivesUp();
      terminal("interrupted", undefined, "user_interrupt");
      expect(await tick()).toMatchObject({ state: "interrupted", reason: null });
      terminal("interrupted", undefined, "runtime_aborted");
      expect(await tick()).toMatchObject({ state: "interrupted", reason: null });
      expect(publishPrompt).not.toHaveBeenCalled();
    });

    it("stays quiet when the thread already said something before the stream closed", async () => {
      event("assistant.message", now - 90_000, { chars: 80 });
      runtimeGivesUp();
      terminal("interrupted", undefined, "runtime_event_loop_closed");
      expect(await tick()).toMatchObject({ state: "interrupted", reason: null });
      expect(publishPrompt).not.toHaveBeenCalled();
    });
  });

  it("makes an unterminated turn visible and admits one notice across ticks and database reopen", async () => {
    expect(await tick()).toMatchObject({ state: "attention", reason: "no_signal", turnId });
    const prompt = publishPrompt.mock.calls[0]?.[1] as RuntimeLaunchPrompt;
    const handle = mock(async () => {});
    await admitThreadAttention(parentKey, prompt, handle);
    // Reopening the shared connection must discard every store's prepared statements.
    closeSessionStore();
    closeRouterDb();
    now += 30_000;
    expect(await tick()).toMatchObject({ state: "attention", reason: "no_signal" });
    expect(publishPrompt).toHaveBeenCalledTimes(1);
    await admitThreadAttention(parentKey, prompt, handle);
    expect(handle).toHaveBeenCalledTimes(1);
    expect(getSessionTurn(turnId)?.completedAt).toBeNull();
    expect(publishPrompt.mock.calls[0]?.[1]).toMatchObject({
      _slackThreadLifecycle: { eventType: "thread.attention", turnId, reason: "no_signal" },
      // A notice for the parent waits for its turn to end; it never cuts the parent's tool.
      deliveryBarrier: "after_response",
      source: { actorType: "system" },
    });
  });

  it("does not mistake partial output before a tool for a completed turn", async () => {
    event("assistant.message", startedAt + 1000, { chars: 80 });
    event("tool.end", startedAt + 2000, { toolId: "tool-1" });
    upsertSessionTurn({ turnId, sessionKey: childKey, status: "running", outputState: "final" });
    expect(await tick()).toMatchObject({ state: "attention", reason: "no_signal" });
    expect(getSessionTurn(turnId)?.completedAt).toBeNull();
  });

  it("uses real provider activity for a long turn, without treating host leases as progress", async () => {
    lease(now + THREAD_NO_SIGNAL_MS * 2);
    const attempt = listRuntimeTurnAttempts({ turnId, limit: 1 })[0]!;
    expect(recordRuntimeTurnProgress(attempt, now - 1000, () => now)).toBe(true);
    expect(await tick()).toMatchObject({ state: "running", reason: null });
    clearRuntimeLiveState(childName);
    expect(await tick()).toMatchObject({ state: "running", reason: null });
    now += THREAD_NO_SIGNAL_MS + RUNTIME_TURN_PROGRESS_INTERVAL_MS;
    expect(await tick()).toMatchObject({ state: "attention", reason: "no_signal" });
  });

  it("honors a long tool budget and never converts mere silence to failure", async () => {
    event("tool.start", startedAt, { toolId: "expensive", toolName: "bash", input: { timeout: 1800 } });
    expect(await tick()).toMatchObject({ state: "running" });
    expect(publishPrompt).not.toHaveBeenCalled();
    now += 40 * 60_000;
    expect(await tick()).toMatchObject({ state: "attention", reason: "no_signal" });
    expect(getSessionTurn(turnId)?.status).toBe("running");
  });

  it("classifies real owner loss from attempt/boot leases, even with recent output", async () => {
    lease(now - 1);
    event("assistant.message", now - 100);
    // Restart recovery gets its window before the loss is reported.
    expect(await tick()).toMatchObject({ state: "running", reason: null });
    now += THREAD_OWNER_LOST_GRACE_MS - 2;
    expect(await tick()).toMatchObject({ state: "running", reason: null });
    now += 1;
    expect(await tick()).toMatchObject({ state: "attention", reason: "owner_lost" });
  });

  it("detects a stopped owner before its attempt lease expires", async () => {
    const boot = lease(now + 120_000);
    markRuntimeBootEpochGracefulStopped({ bootEpoch: boot.bootEpoch, stoppedAt: now });
    noteRuntimeTurnSignal(childName, turnId, now);
    event("assistant.message", now - 100);
    expect(await tick()).toMatchObject({ state: "running", reason: null });
    now += THREAD_OWNER_LOST_GRACE_MS;
    expect(await tick()).toMatchObject({ state: "attention", reason: "owner_lost" });
  });

  function claimByRecovery(): string {
    lease(now - THREAD_OWNER_LOST_GRACE_MS * 2);
    const attempt = listRuntimeTurnAttempts({ turnId, limit: 1 })[0]!;
    // The boot that recovers it is a newer, live one.
    const boot = createRuntimeBootEpoch({
      instanceId: "health-test",
      pid: process.pid,
      startedAt: now - THREAD_OWNER_LOST_GRACE_MS,
      lastHeartbeatAt: now,
      leaseExpiresAt: now + THREAD_OWNER_LOST_GRACE_MS * 4,
    });
    const { recoveryRunId } = createRuntimeRecoveryRun({ mode: "apply", bootEpoch: boot.bootEpoch, startedAt: now });
    recordRuntimeRecoveryCandidate({
      recoveryRunId,
      candidateType: "turn_attempt",
      sessionKey: childKey,
      sessionName: childName,
      attemptId: attempt.attemptId,
      turnId,
      decision: "resume",
      reasonCode: "verify_continue",
      action: "publish_verify_continue",
      recordedAt: now,
    });
    const { claim } = acquireRuntimeRecoveryClaim({
      recoveryRunId,
      candidateKey: buildRuntimeRecoveryCandidateKey({
        candidateType: "turn_attempt",
        sessionKey: childKey,
        attemptId: attempt.attemptId,
      }),
      claimedByBootEpoch: boot.bootEpoch,
      claimedAt: now,
    });
    expect(listRuntimeTurnAttempts({ turnId, limit: 1 })[0]!.recoveryClaimId).not.toBeNull();
    return claim.claimId;
  }

  it("never reports owner loss for an attempt that restart recovery resumed", async () => {
    const claimId = claimByRecovery();
    completeRuntimeRecoveryClaim({ claimId, status: "applied", result: { delivered: true }, completedAt: now });
    event("assistant.message", now - 100);
    expect(await tick()).toMatchObject({ state: "interrupted", reason: null });
    now += THREAD_OWNER_LOST_GRACE_MS * 3;
    expect(await tick()).toMatchObject({ state: "interrupted", reason: null });
    expect(publishPrompt).not.toHaveBeenCalled();
  });

  it("reports owner loss once a recovery claim stays unfinished past the window", async () => {
    claimByRecovery();
    event("assistant.message", now - 100);
    expect(await tick()).toMatchObject({ state: "interrupted", reason: null });
    now += THREAD_OWNER_LOST_GRACE_MS;
    expect(await tick()).toMatchObject({ state: "attention", reason: "owner_lost" });
  });

  it("reports owner loss when the recovery action failed", async () => {
    const claimId = claimByRecovery();
    completeRuntimeRecoveryClaim({ claimId, status: "failed", result: { delivered: false }, completedAt: now });
    expect(listRuntimeTurnAttempts({ turnId, limit: 1 })[0]!.recoveryStatus).toBe("action_failed");
    expect(await tick()).toMatchObject({ state: "attention", reason: "owner_lost" });
  });

  it("gives a newer boot its recovery window before reporting an earlier boot's turn as lost", async () => {
    // The previous boot lost the turn long ago; this boot just started.
    lease(now - THREAD_OWNER_LOST_GRACE_MS * 2);
    createRuntimeBootEpoch({
      instanceId: "health-test",
      pid: process.pid,
      startedAt: now - 1000,
      lastHeartbeatAt: now - 1000,
      leaseExpiresAt: now + 120_000,
    });
    event("assistant.message", now - 100);
    expect(await tick()).toMatchObject({ state: "running", reason: null });
    expect(publishPrompt).not.toHaveBeenCalled();
    now += THREAD_OWNER_LOST_GRACE_MS - 1000;
    expect(await tick()).toMatchObject({ state: "attention", reason: "owner_lost" });
  });

  it("does not send another admitted notice when no_signal evolves into owner_lost", async () => {
    lease(now + 120_000);
    expect(await tick()).toMatchObject({ reason: "no_signal" });
    const handle = mock(async () => {});
    await admitThreadAttention(parentKey, publishPrompt.mock.calls[0]?.[1] as RuntimeLaunchPrompt, handle);
    now += 120_001 + THREAD_OWNER_LOST_GRACE_MS;
    expect(await tick()).toMatchObject({ reason: "owner_lost" });
    expect(publishPrompt).toHaveBeenCalledTimes(1);
    expect(handle).toHaveBeenCalledTimes(1);
  });

  it("keeps a human interruption separate from no_reply", async () => {
    terminal("interrupted");
    expect(await tick()).toMatchObject({ state: "interrupted", reason: null });
    expect(publishPrompt).not.toHaveBeenCalled();
  });

  it("does not alert for intentional silence with a terminal", async () => {
    terminal("complete", "silent");
    expect(await tick()).toMatchObject({ state: "idle", reason: null });
    expect(publishPrompt).not.toHaveBeenCalled();
  });

  it("reports a completed turn with only commentary as no_reply after its delivery grace", async () => {
    terminal("complete", "incomplete");
    event("response.emitted", now - 60_000, { textLen: 100, responsePhase: "commentary" });
    now -= 2000;
    expect(await tick()).toMatchObject({ state: "running" });
    now += 2000;
    expect(await tick()).toMatchObject({ state: "attention", reason: "no_reply" });
  });

  it("accepts a correlated final delivered only on the channel, and ignores other turns", async () => {
    terminal("complete");
    const delivery = { status: "delivered", responsePhase: "final_answer", textLen: 30 };
    recordDeliveryTrace({
      sessionName: childName,
      delivery: { ...delivery, traceTurnId: "other-turn" },
      timestamp: now,
    });
    expect(await tick()).toMatchObject({ reason: "no_reply" });
    recordDeliveryTrace({ sessionName: childName, delivery: { ...delivery, traceTurnId: turnId }, timestamp: now });
    expect(await tick()).toMatchObject({ state: "idle", reason: null });
  });

  it("preserves a confirmed failure as attention", async () => {
    terminal("failed");
    expect(await tick()).toMatchObject({ state: "attention", reason: "failed" });
  });

  it("accepts a correlated final media delivery after completion", async () => {
    terminal("complete");
    recordDeliveryTrace({
      sessionName: childName,
      response: { traceTurnId: turnId, response: "", metadata: { item: { phase: "final_answer" } } },
      delivery: { status: "delivered", contentType: "media" },
      timestamp: now,
    });
    expect(await tick()).toMatchObject({ state: "idle", reason: null });
    expect(publishPrompt).not.toHaveBeenCalled();
  });

  for (const { name, status, phase, mediaCount, hasError, expected } of [
    {
      name: "commentary",
      status: "complete",
      phase: "commentary",
      mediaCount: 1,
      hasError: false,
      expected: { state: "attention", reason: "no_reply" },
    },
    {
      name: "unclassified media",
      status: "complete",
      phase: undefined,
      mediaCount: 1,
      hasError: false,
      expected: { state: "attention", reason: "no_reply" },
    },
    {
      name: "errored media",
      status: "complete",
      phase: "final_answer",
      mediaCount: 1,
      hasError: true,
      expected: { state: "attention", reason: "no_reply" },
    },
    {
      name: "empty media",
      status: "complete",
      phase: "final_answer",
      mediaCount: 0,
      hasError: false,
      expected: { state: "attention", reason: "no_reply" },
    },
    {
      name: "unfinished turn",
      status: "running",
      phase: "final_answer",
      mediaCount: 1,
      hasError: false,
      expected: { state: "running", reason: null },
    },
    {
      name: "failed turn",
      status: "failed",
      phase: "final_answer",
      mediaCount: 1,
      hasError: false,
      expected: { state: "attention", reason: "failed" },
    },
    {
      name: "interrupted turn",
      status: "interrupted",
      phase: "final_answer",
      mediaCount: 1,
      hasError: false,
      expected: { state: "interrupted", reason: null },
    },
  ] as const) {
    it(`does not treat ${name} as an answered final media reply`, async () => {
      if (status !== "running") terminal(status);
      event("response.emitted", now - 1000, { textLen: 0, mediaCount, responsePhase: phase, hasError });
      expect(await tick()).toMatchObject(expected);
    });
  }

  it("lets close-thread during a tool take precedence over missing terminal", async () => {
    event("tool.start", now, { toolId: "open-tool" });
    expect(await tick()).toMatchObject({ state: "running" });
    closeSlackThreadLifecycle({ requestId, childSessionKey: childKey });
    now += THREAD_NO_SIGNAL_MS;
    expect(await tick()).toMatchObject({ state: "closed", reason: null });
    expect(publishPrompt).not.toHaveBeenCalled();
  });

  it("projects only the persisted observation in the list and clears it on new work", async () => {
    const parent = getOrCreateSession(parentKey, "main", "/tmp/ravi", { name: parentKey });
    expect(listSlackThreadsForSession(parent).threads[0]?.turnHealth).toBeNull();
    await tick();
    turnId = "health-turn-2";
    startedAt = now;
    seedTurn();
    expect(listSlackThreadsForSession(parent).threads[0]?.turnHealth?.reason).toBe("no_signal");
    await tick();
    expect(listSlackThreadsForSession(parent).threads[0]).toMatchObject({
      status: "open",
      turnHealth: { turnId, state: "running", reason: null },
    });
    now += THREAD_NO_SIGNAL_MS;
    await tick();
    expect(publishPrompt).toHaveBeenCalledTimes(2);
  });

  it("claims an occurrence once even when two ticks overlap", async () => {
    let release!: () => void;
    let entered!: () => void;
    const sending = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    publishPrompt = mock(async () => {
      entered();
      await blocked;
    });
    const first = tick();
    await sending;
    await tick();
    expect(publishPrompt).toHaveBeenCalledTimes(1);
    release();
    await first;
  });

  it("retries publication failures after five minutes across reopen with the same envelope", async () => {
    publishPrompt = mock(async () => {
      throw new Error("transport unavailable");
    });
    const failed = await reconcileSlackThreadLifecycle({
      publishPrompt,
      publishEvent: mock(async () => {}),
      now: () => now,
    });
    expect(failed.failures).toBe(1);
    const firstCall = publishPrompt.mock.calls[0];
    closeSessionStore();
    closeRouterDb();
    publishPrompt = mock(async () => {});
    now += 30_000;
    lease(now - THREAD_OWNER_LOST_GRACE_MS);
    expect(await tick()).toMatchObject({ state: "attention", reason: "owner_lost" });
    now += 269_999;
    await tick();
    expect(publishPrompt).not.toHaveBeenCalled();
    now += 1;
    await tick();
    expect(publishPrompt).toHaveBeenCalledTimes(1);
    expect(publishPrompt.mock.calls[0]).toEqual(firstCall);
    expect(
      getDb().prepare("SELECT notice_retry_after FROM slack_thread_turn_health WHERE request_id = ?").get(requestId),
    ).toEqual({ notice_retry_after: null });
    await tick();
    expect(publishPrompt).toHaveBeenCalledTimes(1);
    now += 30_000;
    await tick();
    expect(publishPrompt).toHaveBeenCalledTimes(2);
    const prompt = publishPrompt.mock.calls[0]?.[1] as RuntimeLaunchPrompt;
    await admitThreadAttention(
      parentKey,
      prompt,
      mock(async () => {}),
    );
    now += 30_000;
    await tick();
    expect(publishPrompt).toHaveBeenCalledTimes(2);
  });

  it("starts failure backoff at completion of a slow failed publication", async () => {
    publishPrompt = mock(async () => {
      now += 120_000;
      throw new Error("transport timeout");
    });
    expect(
      (await reconcileSlackThreadLifecycle({ publishPrompt, publishEvent: mock(async () => {}), now: () => now }))
        .failures,
    ).toBe(1);
    publishPrompt = mock(async () => {});
    now += 299_999;
    await tick();
    expect(publishPrompt).not.toHaveBeenCalled();
    now += 1;
    await tick();
    expect(publishPrompt).toHaveBeenCalledTimes(1);
  });

  it("clears a failed turn's retry delay when a new physical turn needs attention", async () => {
    getDb()
      .prepare("UPDATE session_events SET payload_json = '{}' WHERE turn_id = ? AND event_type = 'adapter.request'")
      .run(turnId);
    expect(
      (await reconcileSlackThreadLifecycle({ publishPrompt, publishEvent: mock(async () => {}), now: () => now }))
        .failures,
    ).toBe(1);
    now += 30_000;
    turnId = "health-turn-after-failure";
    startedAt += 1;
    seedTurn();
    await tick();
    expect(publishPrompt).toHaveBeenCalledTimes(1);
    expect(publishPrompt.mock.calls[0]?.[1]).toMatchObject({ _slackThreadLifecycle: { turnId } });
  });

  it.each(["same", "new"])("does not let a late failure delay a replacement claim on the %s turn", async (mode) => {
    let entered!: () => void;
    let reject!: (error: Error) => void;
    const sending = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const firstSend = new Promise<void>((_resolve, fail) => {
      reject = fail;
    });
    let sends = 0;
    publishPrompt = mock(async () => {
      if (++sends === 1) {
        entered();
        await firstSend;
      }
    });
    const first = reconcileSlackThreadLifecycle({ publishPrompt, publishEvent: mock(async () => {}), now: () => now });
    await sending;
    now += 60_001;
    if (mode === "new") {
      turnId = "health-turn-during-publication";
      startedAt += 1;
      seedTurn();
    }
    await tick();
    reject(new Error("old transport failed"));
    expect((await first).failures).toBe(1);
    expect(
      getDb()
        .prepare("SELECT notified_turn_id, notice_retry_after FROM slack_thread_turn_health WHERE request_id = ?")
        .get(requestId),
    ).toEqual({ notified_turn_id: turnId, notice_retry_after: null });
    await tick();
    expect(publishPrompt).toHaveBeenCalledTimes(2);
  });

  it("adds retry state to an existing database without changing health or receipts", async () => {
    await tick();
    const previous = getThreadTurnHealth(requestId);
    getDb().exec("ALTER TABLE slack_thread_turn_health DROP COLUMN notice_retry_after");
    closeSessionStore();
    closeRouterDb();
    expect(getThreadTurnHealth(requestId)).toEqual(previous);
    expect(
      getDb()
        .prepare("SELECT notified_turn_id, notice_retry_after FROM slack_thread_turn_health WHERE request_id = ?")
        .get(requestId),
    ).toEqual({ notified_turn_id: turnId, notice_retry_after: null });
    closeSessionStore();
    closeRouterDb();
    await tick();
    expect(publishPrompt).toHaveBeenCalledTimes(1);
  });
});

describe("thread turn health of an automation run's thread", () => {
  it("sends no attention notice for a run's thread: the core returns the run's outcome", async () => {
    const runRef = "automation-run:health-run-1";
    const runChildKey = "health-parent:thread:1713000000.000200";
    const runChildName = "health-run-child";
    const runTurnId = "health-run-turn-1";
    getOrCreateSession(runChildKey, "main", "/tmp/ravi", { name: runChildName });
    registerInboundSlackThread({
      requestId: runRef,
      parentSessionKey: parentKey,
      parentSessionName: parentKey,
      childSessionKey: runChildKey,
      childSessionName: runChildName,
      accountId: "test-slack",
      instanceId: "test-slack",
      platformChatId: "C_TEST",
      threadCanonicalChatId: "chat-thread-run",
      providerThreadId: "1713000000.000200",
      seenAt: startedAt,
    });
    upsertSessionTurn({
      turnId: runTurnId,
      sessionKey: runChildKey,
      sessionName: runChildName,
      runId: "health-run-run",
      status: "running",
      startedAt,
      updatedAt: startedAt,
    });
    const context = createRuntimeContext({
      kind: "turn-runtime",
      agentId: "main",
      sessionKey: runChildKey,
      sessionName: runChildName,
      capabilities: [],
      metadata: { actorAuthorizationMode: "invoke-only" },
    });
    recordSessionEvent({
      sessionKey: runChildKey,
      sessionName: runChildName,
      turnId: runTurnId,
      eventType: "adapter.request",
      eventGroup: "runtime",
      timestamp: startedAt,
      payloadJson: { context_id: context.contextId },
    });
    recordTerminalTurnTrace({
      sessionKey: runChildKey,
      sessionName: runChildName,
      turnId: runTurnId,
      status: "failed",
      eventType: "turn.failed",
      completedAt: now - 61_000,
      abortReason: null,
    });

    await tick();

    expect(getThreadTurnHealth(runRef)).toMatchObject({ state: "attention", reason: "failed", turnId: runTurnId });
    const notices = publishPrompt.mock.calls.map((call) => JSON.stringify(call[1]));
    expect(notices.filter((notice) => notice.includes(runTurnId))).toEqual([]);
    // The ordinary thread beside it still gets its notice.
    expect(notices.some((notice) => notice.includes(turnId))).toBe(true);
  });
});

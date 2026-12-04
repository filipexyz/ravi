import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { closeSessionStore, getOrCreateSession } from "../../router/sessions.js";
import { createRuntimeContext } from "../../runtime/context-registry.js";
import { clearRuntimeLiveState } from "../../runtime/live-state.js";
import { recordSessionEvent, upsertSessionTurn } from "../../session-trace/session-trace-db.js";
import { recordTerminalTurnTrace } from "../../session-trace/runtime-trace.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../../test/ravi-state.js";
import { processChannelOutboundJob } from "../outbound-consumer.js";
import { publishChannelOutboundJobDurably } from "../outbound-publish-outbox.js";
import type { ChannelOutboundJob } from "../outbound-stream.js";
import { reconcileSlackThreadLifecycle } from "./thread-lifecycle.js";
import { registerInboundSlackThread } from "./thread-lifecycle-store.js";
import { SlackTextDelivery } from "./socket-mode.js";

/**
 * When a thread turn fails, the people looking at the thread see it there, not only the parent session
 * (Luis, 04/12: "quando falhou, não apareceu a thread como falha"). The runtime closes the provider stream three
 * times, gives up, and the reconciler must hand one outbound job to the thread itself; the real outbound consumer
 * and the real Slack adapter deliver it into the thread, against a fake Slack Web API.
 */

void closeSessionStore;

let stateDir: string | null = null;
const parentKey = "outcome-parent";
const childKey = "outcome-parent:thread:1713000000.000100";
const childName = "outcome-child";
const requestId = "outcome-thread";
const providerThreadId = "1713000000.000100";
let now: number;
let startedAt: number;
let publishPrompt: ReturnType<typeof mock>;
let jobs: ChannelOutboundJob[];

beforeEach(async () => {
  stateDir = await createIsolatedRaviState("ravi-thread-outcome-");
  now = Date.now();
  startedAt = now - 20 * 60_000;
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
    providerThreadId,
    seenAt: startedAt,
  });
  publishPrompt = mock(async () => {});
  jobs = [];
});
afterEach(async () => {
  clearRuntimeLiveState(childName);
  await cleanupIsolatedRaviState(stateDir);
  stateDir = null;
});

function turn(id: string, at: number, status: "interrupted" | "complete", abortReason?: string, tool = false) {
  upsertSessionTurn({
    turnId: id,
    sessionKey: childKey,
    sessionName: childName,
    runId: `run-${id}`,
    status: "running",
    startedAt: at,
    updatedAt: at,
  });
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
    timestamp: at,
    payloadJson: { context_id: context.contextId },
  });
  if (tool)
    recordSessionEvent({
      sessionKey: childKey,
      sessionName: childName,
      turnId: id,
      eventType: "tool.start",
      eventGroup: "tool",
      timestamp: at + 10,
      payloadJson: { toolName: "Bash" },
    });
  recordTerminalTurnTrace({
    sessionKey: childKey,
    sessionName: childName,
    turnId: id,
    status,
    eventType: status === "complete" ? "turn.complete" : "turn.interrupted",
    outputState: status === "complete" ? "incomplete" : undefined,
    completedAt: now - 61_000,
    abortReason: status === "interrupted" ? (abortReason ?? "runtime_event_loop_closed") : null,
  });
  return id;
}

function runtimeGivesUp(reason: string, at: number) {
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

async function tick() {
  const result = await reconcileSlackThreadLifecycle({
    publishPrompt,
    publishEvent: mock(async () => {}),
    // The real durable outbox (SQLite of the isolated state); only the JetStream publish is captured.
    publishOutbound: (job) =>
      publishChannelOutboundJobDurably(job, {
        publisher: async (published) => {
          jobs.push(published);
        },
      }),
    now: () => now,
  });
  expect(result.failures).toBe(0);
}

/** The real Slack adapter behind the real outbound consumer; only the Web API is fake. */
async function deliverToFakeSlack(job: ChannelOutboundJob) {
  const posts: Array<Record<string, unknown>> = [];
  const delivery = new SlackTextDelivery(
    {
      postMessage: async (request: Record<string, unknown>) => {
        posts.push(request);
        return { ok: true, channel: request.channel, ts: "1713000999.000100", messageId: "m1", raw: { ok: true } };
      },
    } as never,
    { subscriptionScope: "thread", threadReplyMode: "same_thread", rootReplyMode: "channel_root" } as never,
  );
  const result = await processChannelOutboundJob(job, {
    deliveries: [delivery],
    emitEvent: async () => {},
    flushNats: async () => {},
    recordDeliveryTrace: () => null,
    persistDeliveredMessage: () => ({}),
    knowledgeGuard: () => null,
    now: () => now,
  });
  return { posts, result };
}

describe("a failed thread turn shows up in the thread itself", () => {
  it("posts one message in the thread when the runtime gives up, delivered by the Slack adapter", async () => {
    turn("t1", startedAt + 1_000, "interrupted");
    turn("t2", startedAt + 2_000, "interrupted");
    turn("t3", startedAt + 3_000, "interrupted");
    runtimeGivesUp("runtime_event_loop_closed", startedAt + 4_000);
    await tick();

    // The parent still hears it, once.
    expect(publishPrompt).toHaveBeenCalledTimes(1);
    // Until the parent admits the notice the reconciler offers it again under the same id; the thread message is
    // keyed by the same turn, so the outbox publishes it only once.
    now += 30_000;
    await tick();
    // And the thread gets one message, aimed at the thread.
    expect(jobs).toHaveLength(1);
    const job = jobs[0]!;
    expect(job.request).toMatchObject({
      channelId: "slack",
      accountId: "test-slack",
      targetChatId: "C_TEST",
      targetThreadId: providerThreadId,
      content: { type: "text" },
    });
    const text = (job.request.content as { text: string }).text;
    expect(text).toContain("Esta thread parou: o processo do modelo fechou antes de responder.");
    expect(text).toContain("tentou de novo 2 vez(es) e desistiu");
    expect(text).toContain("Nenhuma ferramenta chegou a iniciar.");
    expect(text).toContain("responda nesta thread");
    expect(text).toContain("(código: runtime_event_loop_closed)");
    // What stays with the parent: request ids, trace commands, internal wording.
    expect(text).not.toContain(requestId);
    expect(text).not.toContain("ravi sessions trace");
    expect(text).not.toContain("retryable");
    expect(text).not.toContain("mayHaveRun");

    const { posts, result } = await deliverToFakeSlack(job);
    expect(result).toMatchObject({ status: "delivered" });
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatchObject({ channel: "C_TEST", threadTs: providerThreadId });
  });

  it("posts once per turn: a later pass sends nothing new, every new dead turn is told even with the same cause", async () => {
    turn("t1", startedAt + 1_000, "interrupted");
    runtimeGivesUp("runtime_event_loop_closed", startedAt + 2_000);
    await tick();
    expect(jobs).toHaveLength(1);

    now += 30_000;
    await tick();
    expect(jobs).toHaveLength(1);

    // The same cause on the next turn: the parent is not told again (its dedupe), the thread is.
    now += 60_000;
    turn("t5", startedAt + 5_000, "interrupted");
    runtimeGivesUp("runtime_event_loop_closed", startedAt + 6_000);
    await tick();
    expect(jobs).toHaveLength(2);
    expect(jobs[1]!.request.idempotencyKey).toBe(`slack-thread-outcome:${requestId}:t5`);
    now += 30_000;
    await tick();
    expect(jobs).toHaveLength(2);
    const parentNotices = new Set(
      publishPrompt.mock.calls.map(
        (call) => (call[1] as { _slackThreadLifecycle?: { turnId?: string } })._slackThreadLifecycle?.turnId,
      ),
    );
    expect([...parentNotices]).toEqual(["t1"]);

    // A different cause: both hear it.
    now += 60_000;
    turn("t8", startedAt + 8_000, "interrupted", "provider_transport_failure");
    runtimeGivesUp("provider_transport_failure", startedAt + 9_000);
    await tick();
    expect(jobs).toHaveLength(3);
    expect((jobs[2]!.request.content as { text: string }).text).toContain("a conexão com o provedor do modelo caiu");
  });

  it("does not lose the thread message when its hand-off fails: the claim fails and a later pass sends it", async () => {
    turn("t1", startedAt + 1_000, "interrupted");
    runtimeGivesUp("runtime_event_loop_closed", startedAt + 2_000);
    let down = true;
    const failing = await reconcileSlackThreadLifecycle({
      publishPrompt,
      publishEvent: mock(async () => {}),
      publishOutbound: async (job) => {
        if (down) throw new Error("outbox unavailable");
        return publishChannelOutboundJobDurably(job, { publisher: async (p) => void jobs.push(p) });
      },
      now: () => now,
    });
    expect(failing.failures).toBe(1);
    expect(jobs).toHaveLength(0);
    // After the five-minute retry delay of a failed attention claim the next pass hands it off.
    down = false;
    now += 6 * 60_000;
    await reconcileSlackThreadLifecycle({
      publishPrompt,
      publishEvent: mock(async () => {}),
      publishOutbound: (job) => publishChannelOutboundJobDurably(job, { publisher: async (p) => void jobs.push(p) }),
      now: () => now,
    });
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.request.idempotencyKey).toBe(`slack-thread-outcome:${requestId}:t1`);
  });

  it("treats an outbox that answers not-ok like a failed hand-off: the claim fails and a later pass sends it", async () => {
    turn("t1", startedAt + 1_000, "interrupted");
    runtimeGivesUp("runtime_event_loop_closed", startedAt + 2_000);
    const pending = await reconcileSlackThreadLifecycle({
      publishPrompt,
      publishEvent: mock(async () => {}),
      publishOutbound: async () => ({ ok: false }),
      now: () => now,
    });
    expect(pending.failures).toBe(1);
    now += 6 * 60_000;
    await tick();
    expect(jobs).toHaveLength(1);
  });

  it("warns that part of the work may have run when the failed turn started a tool", async () => {
    turn("t1", startedAt + 1_000, "interrupted", "runtime_event_loop_closed", true);
    runtimeGivesUp("runtime_event_loop_closed", startedAt + 2_000);
    await tick();
    const text = (jobs[0]!.request.content as { text: string }).text;
    expect(text).toContain("Parte do trabalho pode ter rodado");
    expect(text).not.toContain("Nenhuma ferramenta chegou a iniciar.");
  });

  it("posts that a turn ended without an answer", async () => {
    turn("t1", startedAt + 1_000, "complete");
    await tick();
    expect(publishPrompt).toHaveBeenCalledTimes(1);
    expect(jobs).toHaveLength(1);
    expect((jobs[0]!.request.content as { text: string }).text).toContain("Este turno terminou sem resposta.");
  });

  it("posts nothing for a turn that only went quiet: no signal does not prove the turn died", async () => {
    upsertSessionTurn({
      turnId: "quiet",
      sessionKey: childKey,
      sessionName: childName,
      runId: "run-quiet",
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
    recordSessionEvent({
      sessionKey: childKey,
      sessionName: childName,
      turnId: "quiet",
      eventType: "adapter.request",
      eventGroup: "runtime",
      timestamp: startedAt,
      payloadJson: { context_id: context.contextId },
    });
    await tick();
    expect(publishPrompt).toHaveBeenCalledTimes(1);
    expect(jobs).toHaveLength(0);
  });
});

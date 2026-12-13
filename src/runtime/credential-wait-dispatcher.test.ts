import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import { Gateway } from "../gateway.js";
import {
  getChannelOutboundPublishJob,
  saveChannelOutboundPublishJob,
  sqliteChannelOutboundPublishOutboxStore,
} from "../channels/outbound-publish-outbox.js";
import type { ResponseMessage } from "./message-types.js";
import { writeCachedActorBinding } from "../cloud-auth/actor-bindings.js";
import { configStore } from "../config-store.js";
import { createContact } from "../contacts.js";
import { nats } from "../nats.js";
import { closeRouterDb, getDb } from "../router/router-db.js";
import {
  createFailureNotice,
  failureNoticeSource,
  observeFailureNoticeDelivery,
  publishFailureNotice as publish,
  trackFailureRecovery,
  settleFailureRecovery,
} from "./failure-notice.js";
import { getOrCreateSession } from "../router/sessions.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import type { RuntimeCrashRecoveryCoordinator } from "./crash-recovery.js";
import {
  createRuntimeCredential,
  recordRuntimeCredentialFailure,
  resetRuntimeCredentialHealth,
} from "./credential-store.js";
import { inspectRuntimeCredentialPools } from "./credential-pool.js";
import { RuntimeCredentialUnavailableError } from "./credential-unavailable.js";
import { createQueuedRuntimeUserMessage } from "./delivery-queue.js";
import { getRuntimeLiveState } from "./live-state.js";
import type { RuntimeUserMessage } from "./host-session.js";
import * as runtimeRequestBuilder from "./runtime-request-builder.js";
import { RuntimeSessionDispatcher } from "./session-dispatcher.js";
import { startRuntimeSession } from "./session-launcher.js";
import { RuntimeStartCapacityError } from "./start-admission.js";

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

  function heldDispatcher() {
    return new RuntimeSessionDispatcher({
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

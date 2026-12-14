import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import { listRecentSessionEventsByType } from "../session-trace/session-trace-db.js";
import { reviewStartFailure } from "../handoffs/review-liveness.js";
import { reviewThreadKey } from "../handoffs/review-dispatch.js";
import * as launcher from "./session-launcher.js";
import type { ReviewResumePorts } from "../handoffs/review-resume.js";
import { writeCachedActorBinding } from "../cloud-auth/actor-bindings.js";
import { getUserMessagesAfterMessageId } from "../db.js";
import { configStore } from "../config-store.js";
import { createContact } from "../contacts.js";
import { nats } from "../nats.js";
import { getOrCreateSession } from "../router/sessions.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import type { RuntimeCrashRecoveryCoordinator } from "./crash-recovery.js";
import {
  createRuntimeCredential,
  recordRuntimeCredentialFailure,
  resetRuntimeCredentialHealth,
} from "./credential-store.js";
import { dbCreateAgent } from "../router/router-db.js";
import { inspectRuntimeCredentialPools, selectRuntimeCredential } from "./credential-pool.js";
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
    expect(notice).toContain("Atingi o limite de uso do serviço de IA. Volto a responder em cerca de 3 dias.");
    expect(notice).toContain("Sua mensagem fica guardada por até 4 horas e roda sozinha assim que o acesso voltar.");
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

  function heldDispatcher(reviewResume?: ReviewResumePorts, now?: () => number) {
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
      const dispatcher = heldDispatcher({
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
    const dispatcher = heldDispatcher({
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
      const dispatcher = heldDispatcher(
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
            // The next admission sees two copies. Only the last read observes cancellation.
            if (reads === 3 && scenario === "redelivery with later closure") closed = true;
            if (reads === 3 && scenario === "redelivery with moved head")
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
          expect(reads).toBe(scenario === "redelivery" ? 1 : 3);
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
      const dispatcher = heldDispatcher({
        readThread: () => ({
          ...binding,
          status,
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
    expect(String(responses.at(-1)?.response)).toContain("Sua mensagem fica guardada por até 4 horas");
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
      const person =
        "⚠️ Atingi o limite de uso do serviço de IA. Tente de novo mais tarde. Sua mensagem fica guardada por até 4 horas e roda sozinha assim que o acesso voltar.";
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
    expect(personLine).toContain("Sua mensagem fica guardada por até 4 horas");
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

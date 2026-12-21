// Acceptance test for filipexyz/ravi#987 review B2 (adapted from the reviewer's probe,
// reviews/probe-ravi-987-b3da4d9-nonlive-snapshots.test.ts). Prompts that wait without a live
// runtime (stashed, debounced, starting, deferred after a task) are only durable through the
// restart snapshot: after a graceful restart they must still be redelivered, with their text.
import { spawnSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { dbListEligibleDaemonRestartSessionSnapshots, dbUpsertDaemonRestartEpoch } from "../router/router-db.js";
import { getOrCreateSession } from "../router/sessions.js";
import { settleRestartHandoffs } from "./restart-handoff.js";
import { restartLedgerDelivered } from "./start-admission-inbox.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import { deliverDaemonRestartSessionEvent, RESTART_TURN_AUTHORITY_METADATA_KEY } from "./daemon-restart-resume.js";
import { createQueuedRuntimeUserMessage } from "./delivery-queue.js";
import type { RuntimeUserMessage } from "./host-session.js";
import type { RuntimeLaunchPrompt } from "./message-types.js";
import { appendUniqueRuntimeMessages, RuntimeSessionDispatcher } from "./session-dispatcher.js";

let stateDir: string | null = null;

beforeEach(async () => {
  stateDir = await createIsolatedRaviState("ravi-restart-snapshot-redelivery-");
});

afterEach(async () => {
  await cleanupIsolatedRaviState(stateDir);
  stateDir = null;
});

type Kind = "stashed" | "debounce" | "inFlightStart" | "deferredAfterTask";

function queueWithoutRuntime(dispatcher: RuntimeSessionDispatcher, kind: Kind, sessionName: string, prompt: object) {
  const internals = dispatcher as unknown as {
    debounceStates: Map<string, unknown>;
    inFlightStartPrompts: Map<string, unknown>;
    deferredAfterTaskStarts: Map<string, unknown>;
  };
  if (kind === "stashed") {
    dispatcher.stashedMessages.set(sessionName, [createQueuedRuntimeUserMessage(prompt as never)]);
  } else if (kind === "debounce") {
    internals.debounceStates.set(sessionName, { messages: [prompt] });
  } else if (kind === "inFlightStart") {
    internals.inFlightStartPrompts.set(sessionName, prompt);
  } else {
    internals.deferredAfterTaskStarts.set(sessionName, [{ prompt }]);
  }
}

function hydrate(dispatcher: RuntimeSessionDispatcher, sessionName: string, payload: RuntimeLaunchPrompt) {
  return (
    dispatcher as unknown as {
      prepareDaemonRestartResumePrompt(
        requestedSessionName: string,
        prompt: RuntimeLaunchPrompt,
        sessionEntry: null,
      ): { prompt: RuntimeLaunchPrompt; messages: RuntimeUserMessage[] } | null;
    }
  ).prepareDaemonRestartResumePrompt(sessionName, payload, null);
}

// The first test pays the state-database bootstrap; under load it can pass bun's 5 s default.
describe("snapshots of sessions without a live runtime survive a graceful restart", () => {
  for (const kind of ["stashed", "debounce", "inFlightStart", "deferredAfterTask"] as const) {
    it(`${kind}: the queued message is redelivered`, async () => {
      const now = Date.now();
      const sessionKey = `agent:dev:test:nonlive-${kind}`;
      const sessionName = `nonlive-${kind}`;
      const restartEpoch = `epoch-${kind}`;
      getOrCreateSession(sessionKey, "dev", stateDir!, { name: sessionName });
      dbUpsertDaemonRestartEpoch({ restartEpoch, reason: "test", createdAt: now });
      const dispatcher = new RuntimeSessionDispatcher({
        instanceId: "test",
        maxConcurrentSessions: 10,
        interactiveReservedSessions: 0,
        safeEmit: async () => {},
        notifyRuntimeRecoveryExhausted: async () => {},
        getConfigModel: () => "test-model",
        crashRecovery: { acceptingDeliveries: true } as never,
      });
      const text = `user message waiting in ${kind}`;
      queueWithoutRuntime(dispatcher, kind, sessionName, {
        prompt: text,
        source: { channel: "whatsapp", accountId: "main", chatId: "1@g.us", actorType: "contact", contactId: "c1" },
      });

      dispatcher.recordDaemonRestartSnapshot({ restartEpoch, reason: "test", stoppedAt: now });
      const snapshot = dbListEligibleDaemonRestartSessionSnapshots({ restartEpoch, now: now + 1_000 }).find(
        (candidate) => candidate.sessionName === sessionName,
      );
      expect(snapshot?.metadata?.[RESTART_TURN_AUTHORITY_METADATA_KEY]).toEqual({ v: 1 });

      const published: RuntimeLaunchPrompt[] = [];
      const outcome = await deliverDaemonRestartSessionEvent(
        { restartEpoch, reason: "supervised_restart", sessionName, sessionKey, kind: "active", snapshot },
        {
          hasDelivery: () => false,
          markDelivered: () => undefined,
          isTerminalTaskSession: () => false,
          publish: async (_sessionName, payload) => {
            published.push(payload);
          },
          resolveSource: () => undefined,
        },
      );

      expect(outcome).toMatchObject({ status: "delivered", deliveryKind: "resume", decision: { mode: "continue" } });
      expect(published[0]?._daemonRestartResume?.noticeOnly).toBeUndefined();
      expect(String(published[0]?.prompt ?? "")).toContain("Continue de onde parou");
      const hydrated = hydrate(dispatcher, sessionName, published[0]!);
      expect(hydrated?.messages.map((message) => message.message.content)).toContain(text);
    }, 20_000);
  }

  it("redelivers the queued messages of a snapshot recorded without an envelope, without continuing", async () => {
    const now = Date.now();
    const sessionKey = "agent:dev:test:legacy-snapshot";
    const sessionName = "legacy-snapshot";
    const restartEpoch = "epoch-legacy";
    getOrCreateSession(sessionKey, "dev", stateDir!, { name: sessionName });
    dbUpsertDaemonRestartEpoch({ restartEpoch, reason: "test", createdAt: now });
    const dispatcher = new RuntimeSessionDispatcher({
      instanceId: "test",
      maxConcurrentSessions: 10,
      interactiveReservedSessions: 0,
      safeEmit: async () => {},
      notifyRuntimeRecoveryExhausted: async () => {},
      getConfigModel: () => "test-model",
      crashRecovery: { acceptingDeliveries: true } as never,
    });
    const text = "message queued before the upgrade";
    queueWithoutRuntime(dispatcher, "stashed", sessionName, { prompt: text });
    dispatcher.recordDaemonRestartSnapshot({ restartEpoch, reason: "test", stoppedAt: now });
    const recorded = dbListEligibleDaemonRestartSessionSnapshots({ restartEpoch, now: now + 1_000 }).find(
      (candidate) => candidate.sessionName === sessionName,
    )!;
    // What the daemon before this release recorded: no authority key at all.
    const { [RESTART_TURN_AUTHORITY_METADATA_KEY]: _dropped, ...legacyMetadata } = recorded.metadata ?? {};

    const published: RuntimeLaunchPrompt[] = [];
    const outcome = await deliverDaemonRestartSessionEvent(
      {
        restartEpoch,
        reason: "supervised_restart",
        sessionName,
        sessionKey,
        kind: "active",
        snapshot: { ...recorded, metadata: legacyMetadata },
      },
      {
        hasDelivery: () => false,
        markDelivered: () => undefined,
        isTerminalTaskSession: () => false,
        publish: async (_sessionName, payload) => {
          published.push(payload);
        },
        resolveSource: () => undefined,
      },
    );

    expect(outcome).toMatchObject({ deliveryKind: "resume", decision: { mode: "pending_only" } });
    expect(published[0]?._daemonRestartResume?.pendingOnly).toBe(true);
    const hydrated = hydrate(dispatcher, sessionName, published[0]!);
    expect(hydrated?.messages.map((message) => message.message.content)).toEqual([text]);
  }, 20_000);

  // Abrupt death at either side of the provider's acknowledgement, with a real child process killed by SIGKILL and
  // this process standing in for the reopened daemon, which receives the same wake again (a lost ACK keeps its epoch).
  // Before the acknowledgement nothing is recorded, so the input is restored again, as before the ledger existed.
  // After it the provider has the input, so a redelivered wake must not restore it a second time.
  for (const dies of ["before the provider acknowledges the turn", "right after the receipts are written"] as const) {
    it(`an abrupt death ${dies} ${dies.startsWith("before") ? "restores" : "does not restore"} the input from the same wake`, async () => {
      const now = Date.now();
      const sessionKey = "agent:dev:test:crash-window";
      const sessionName = "crash-window";
      const restartEpoch = "epoch-crash-window";
      getOrCreateSession(sessionKey, "dev", stateDir!, { name: sessionName });
      dbUpsertDaemonRestartEpoch({ restartEpoch, reason: "test", createdAt: now });
      const options = {
        instanceId: "test",
        maxConcurrentSessions: 10,
        interactiveReservedSessions: 0,
        safeEmit: async () => {},
        notifyRuntimeRecoveryExhausted: async () => {},
        getConfigModel: () => "test-model",
        crashRecovery: { acceptingDeliveries: true } as never,
      };
      const dispatcher = new RuntimeSessionDispatcher(options);
      const text = "ordinary message queued behind the interrupted turn";
      queueWithoutRuntime(dispatcher, "stashed", sessionName, { prompt: text });
      dispatcher.recordDaemonRestartSnapshot({ restartEpoch, reason: "test", stoppedAt: now });
      const snapshot = dbListEligibleDaemonRestartSessionSnapshots({ restartEpoch, now: now + 1_000 }).find(
        (candidate) => candidate.sessionName === sessionName,
      );
      const published: RuntimeLaunchPrompt[] = [];
      await deliverDaemonRestartSessionEvent(
        { restartEpoch, reason: "supervised_restart", sessionName, sessionKey, kind: "active", snapshot },
        {
          hasDelivery: () => false,
          markDelivered: () => undefined,
          isTerminalTaskSession: () => false,
          publish: async (_sessionName, payload) => {
            published.push(payload);
          },
          resolveSource: () => undefined,
        },
      );
      // First boot: the input is restored and registered for its handoff.
      const first = hydrate(dispatcher, sessionName, published[0]!);
      const pendingId = first!.messages.find((message) => message.message.content === text)!.pendingId!;
      expect(restartLedgerDelivered({ sessionKey, restartEpoch, pendingId })).toBe(false);

      const settles = dies === "right after the receipts are written";
      const child = spawnSync(
        "bun",
        [
          "-e",
          `const m = await import(process.env.FU9_MODULE);
           m.registerRestartHandoff(process.env.FU9_KEY, process.env.FU9_ID, process.env.FU9_EPOCH);
           if (process.env.FU9_SETTLE === "1") m.settleRestartHandoffs(process.env.FU9_KEY, [process.env.FU9_ID]);
           process.kill(process.pid, "SIGKILL");`,
        ],
        {
          env: {
            ...process.env,
            FU9_MODULE: new URL("./restart-handoff.ts", import.meta.url).pathname,
            FU9_KEY: sessionKey,
            FU9_ID: pendingId,
            FU9_EPOCH: restartEpoch,
            FU9_SETTLE: settles ? "1" : "0",
          },
          stdio: "ignore",
        },
      );
      expect(child.signal).toBe("SIGKILL");
      expect(restartLedgerDelivered({ sessionKey, restartEpoch, pendingId })).toBe(settles);

      const again = hydrate(new RuntimeSessionDispatcher(options), sessionName, published[0]!);
      const restored = again?.messages.map((message) => message.message.content) ?? [];
      expect(restored.includes(text)).toBe(!settles);
    }, 30_000);
  }

  it("N3: two restorations of the same epoch both restore a flagged input until the provider takes it, then none does", async () => {
    const now = Date.now();
    const sessionKey = "agent:dev:test:two-restorations";
    const sessionName = "two-restorations";
    const restartEpoch = "epoch-two-restorations";
    getOrCreateSession(sessionKey, "dev", stateDir!, { name: sessionName });
    dbUpsertDaemonRestartEpoch({ restartEpoch, reason: "test", createdAt: now });
    const options = {
      instanceId: "test",
      maxConcurrentSessions: 10,
      interactiveReservedSessions: 0,
      safeEmit: async () => {},
      notifyRuntimeRecoveryExhausted: async () => {},
      getConfigModel: () => "test-model",
      crashRecovery: { acceptingDeliveries: true } as never,
    };
    const dispatcher = new RuntimeSessionDispatcher(options);
    const text = "input the previous run was retrying";
    const stashed = { ...createQueuedRuntimeUserMessage({ prompt: text }), retainsInputCohort: true };
    (dispatcher as unknown as { stashedMessages: Map<string, unknown[]> }).stashedMessages.set(sessionName, [stashed]);
    dispatcher.recordDaemonRestartSnapshot({ restartEpoch, reason: "test", stoppedAt: now });
    const snapshot = dbListEligibleDaemonRestartSessionSnapshots({ restartEpoch, now: now + 1_000 }).find(
      (candidate) => candidate.sessionName === sessionName,
    );
    const published: RuntimeLaunchPrompt[] = [];
    await deliverDaemonRestartSessionEvent(
      { restartEpoch, reason: "supervised_restart", sessionName, sessionKey, kind: "active", snapshot },
      {
        hasDelivery: () => false,
        markDelivered: () => undefined,
        isTerminalTaskSession: () => false,
        publish: async (_sessionName, payload) => {
          published.push(payload);
        },
        resolveSource: () => undefined,
      },
    );
    const texts = (d: RuntimeSessionDispatcher) =>
      hydrate(d, sessionName, published[0]!)?.messages.map((message) => message.message.content) ?? [];
    // The flag survives the snapshot, and nothing is recorded before the provider's first event.
    expect(texts(dispatcher)).toContain(text);
    expect(texts(new RuntimeSessionDispatcher(options))).toContain(text);
    const pendingId = stashed.pendingId!;
    settleRestartHandoffs(sessionKey, [pendingId]);
    expect(restartLedgerDelivered({ sessionKey, restartEpoch, pendingId })).toBe(true);
    // After that, the flag does not bring it back.
    expect(texts(new RuntimeSessionDispatcher(options))).not.toContain(text);
  }, 30_000);

  it("B1: a composed atom saved in a snapshot stands for every input it folded", async () => {
    const now = Date.now();
    const sessionKey = "agent:dev:test:composed-snapshot";
    const sessionName = "composed-snapshot";
    const restartEpoch = "epoch-composed-snapshot";
    getOrCreateSession(sessionKey, "dev", stateDir!, { name: sessionName });
    dbUpsertDaemonRestartEpoch({ restartEpoch, reason: "test", createdAt: now });
    const options = {
      instanceId: "test",
      maxConcurrentSessions: 10,
      interactiveReservedSessions: 0,
      safeEmit: async () => {},
      notifyRuntimeRecoveryExhausted: async () => {},
      getConfigModel: () => "test-model",
      crashRecovery: { acceptingDeliveries: true } as never,
    };
    const dispatcher = new RuntimeSessionDispatcher(options);
    const folded = createQueuedRuntimeUserMessage({ prompt: "first of two" });
    const composed = {
      ...createQueuedRuntimeUserMessage({ prompt: "first of two\n\nsecond of two" }),
      foldedPendingIds: [folded.pendingId!],
    };
    (dispatcher as unknown as { stashedMessages: Map<string, unknown[]> }).stashedMessages.set(sessionName, [composed]);
    dispatcher.recordDaemonRestartSnapshot({ restartEpoch, reason: "test", stoppedAt: now });
    const snapshot = dbListEligibleDaemonRestartSessionSnapshots({ restartEpoch, now: now + 1_000 }).find(
      (candidate) => candidate.sessionName === sessionName,
    );
    const published: RuntimeLaunchPrompt[] = [];
    await deliverDaemonRestartSessionEvent(
      { restartEpoch, reason: "supervised_restart", sessionName, sessionKey, kind: "active", snapshot },
      {
        hasDelivery: () => false,
        markDelivered: () => undefined,
        isTerminalTaskSession: () => false,
        publish: async (_sessionName, payload) => {
          published.push(payload);
        },
        resolveSource: () => undefined,
      },
    );
    const restored = (d: RuntimeSessionDispatcher) =>
      hydrate(d, sessionName, published[0]!)?.messages.map((message) => message.pendingId) ?? [];
    // The folded input travels in the saved atom, so the atom is restored and both IDs are registered.
    expect(restored(dispatcher)).toContain(composed.pendingId);
    // Only the folded input was delivered, on its own: the atom still carries text that was not, so it is restored.
    settleRestartHandoffs(sessionKey, [folded.pendingId]);
    expect(restored(new RuntimeSessionDispatcher(options))).toContain(composed.pendingId);
    // Once the atom itself is delivered too, every ID it stands for has a receipt and a redelivery restores nothing.
    settleRestartHandoffs(sessionKey, [composed.pendingId]);
    expect(restartLedgerDelivered({ sessionKey, restartEpoch, pendingId: folded.pendingId! })).toBe(true);
    expect(restartLedgerDelivered({ sessionKey, restartEpoch, pendingId: composed.pendingId! })).toBe(true);
    expect(restored(new RuntimeSessionDispatcher(options))).not.toContain(composed.pendingId);
  }, 30_000);

  it("B1: a copy of an input that a queued composed atom folded is not queued again", () => {
    const folded = createQueuedRuntimeUserMessage({ prompt: "first of two" });
    const composed = {
      ...createQueuedRuntimeUserMessage({ prompt: "first of two\n\nsecond of two" }),
      foldedPendingIds: [folded.pendingId!],
    };
    const independent = createQueuedRuntimeUserMessage({ prompt: "independent" });
    const queue = appendUniqueRuntimeMessages([composed], [folded, independent, JSON.parse(JSON.stringify(composed))]);
    expect(queue.map((message) => message.message.content)).toEqual(["first of two\n\nsecond of two", "independent"]);
  });
});

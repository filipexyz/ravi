// Acceptance test for filipexyz/ravi#987 review B2 (adapted from the reviewer's probe,
// reviews/probe-ravi-987-b3da4d9-nonlive-snapshots.test.ts). Prompts that wait without a live
// runtime (stashed, debounced, starting, deferred after a task) are only durable through the
// restart snapshot: after a graceful restart they must still be redelivered, with their text.
import { spawnSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { configStore } from "../config-store.js";
import * as pricing from "../costs/pricing-catalog.js";
import { nats } from "../nats.js";
import {
  dbCreateAgent,
  dbGetAgent,
  dbListEligibleDaemonRestartSessionSnapshots,
  dbUpsertDaemonRestartEpoch,
  getDb,
} from "../router/router-db.js";
import { getOrCreateSession, resolveSession } from "../router/sessions.js";
import type { SessionEntry } from "../router/types.js";
import { acknowledgeRestartHandoffs, registerRestartHandoff, settleRestartHandoffs } from "./restart-handoff.js";
import { runRuntimeEventLoop } from "./host-event-loop.js";
import * as inbox from "./start-admission-inbox.js";
import type { RuntimeHostStreamingSession } from "./host-session.js";
import type { RuntimeSessionHandle } from "./types.js";
import { restartLedgerDelivered } from "./start-admission-inbox.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import { deliverDaemonRestartSessionEvent, RESTART_TURN_AUTHORITY_METADATA_KEY } from "./daemon-restart-resume.js";
import {
  createQueuedRuntimeUserMessage,
  createRuntimeMessageGenerator,
  prepareRuntimeInterruptSuccessor,
} from "./delivery-queue.js";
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

// The dispatcher passes the stored session, as in production: a restored input stamped for
// its owner only hydrates for that owner.
function hydrate(dispatcher: RuntimeSessionDispatcher, sessionName: string, payload: RuntimeLaunchPrompt) {
  return (
    dispatcher as unknown as {
      prepareDaemonRestartResumePrompt(
        requestedSessionName: string,
        prompt: RuntimeLaunchPrompt,
        sessionEntry: SessionEntry | null,
      ): { prompt: RuntimeLaunchPrompt; messages: RuntimeUserMessage[] } | null;
    }
  ).prepareDaemonRestartResumePrompt(sessionName, payload, resolveSession(sessionName));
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
    const second = createQueuedRuntimeUserMessage({ prompt: "second of two" });
    const composed = {
      ...createQueuedRuntimeUserMessage({ prompt: "first of two\n\nsecond of two" }),
      foldedPendingIds: [folded.pendingId!],
      foldedFrom: [folded, second],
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
    // Nothing delivered yet: the saved atom is restored whole and both IDs are registered.
    expect(restored(dispatcher)).toContain(composed.pendingId);
    // Only the folded input was delivered, on its own: the atom gives back the input still owed, as an input of its
    // own, and its text is not sent again. The receipt of the delivered one is not written a second time.
    settleRestartHandoffs(sessionKey, [folded.pendingId]);
    const partial = hydrate(new RuntimeSessionDispatcher(options), sessionName, published[0]!)?.messages ?? [];
    // The wake's own continue notice may ride along; the inputs are the ones with a pending ID of the saved group.
    expect(partial.some((message) => message.message.content === "first of two\n\nsecond of two")).toBe(false);
    expect(partial.some((message) => message.message.content === "first of two")).toBe(false);
    expect(partial.filter((message) => message.pendingId === second.pendingId).map((m) => m.message.content)).toEqual([
      "second of two",
    ]);
    expect(partial.some((message) => message.pendingId === composed.pendingId)).toBe(false);
    settleRestartHandoffs(sessionKey, [second.pendingId]);
    const written = (pendingId: string) =>
      getDb()
        .prepare(
          `SELECT COUNT(*) AS n FROM inbox_item_events e JOIN inbox_items i ON i.id = e.item_id
           WHERE i.dedupe_key = ? AND e.event_type = 'bootstrap_restart_yielded'
           AND json_extract(e.payload_json, '$.pendingId') = ?`,
        )
        .get(`restart-input-ledger:${JSON.stringify([sessionKey, restartEpoch])}`, pendingId) as { n: number };
    expect(written(folded.pendingId!).n).toBe(1);
    expect(written(second.pendingId!).n).toBe(1);
    // With every input it folded delivered, a redelivery restores nothing.
    expect(restored(new RuntimeSessionDispatcher(options))).not.toContain(composed.pendingId);
    expect(restored(new RuntimeSessionDispatcher(options))).not.toContain(second.pendingId);
  }, 30_000);

  it("B4 (review f2d1a135): a group saved under an earlier epoch is restored for this one, the parts included", async () => {
    const now = Date.now();
    const sessionKey = "agent:dev:test:composed-second-restore";
    const sessionName = "composed-second-restore";
    const restartEpoch = "epoch-composed-second-restore";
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
    // What the first restoration left in the saved group: every input stamped with the epoch it was restored for.
    const stamp = (message: RuntimeUserMessage): RuntimeUserMessage => ({ ...message, restartEpoch: "epoch-before" });
    const first = stamp(createQueuedRuntimeUserMessage({ prompt: "first of three" }));
    const second = stamp(createQueuedRuntimeUserMessage({ prompt: "second of three" }));
    const third = stamp(createQueuedRuntimeUserMessage({ prompt: "third of three" }));
    const composed = {
      ...third,
      message: { ...third.message, content: "first of three\n\nsecond of three\n\nthird of three" },
      foldedPendingIds: [first.pendingId!, second.pendingId!],
      foldedFrom: [first, second, third],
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
    const group = hydrate(dispatcher, sessionName, published[0]!)?.messages.find((message) => message.foldedFrom);
    expect(group?.restartEpoch).toBe(restartEpoch);
    expect(group?.foldedFrom?.map((part) => part.restartEpoch)).toEqual([restartEpoch, restartEpoch, restartEpoch]);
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

  const groupOf = (parts: RuntimeUserMessage[], epoch: string | undefined): RuntimeUserMessage => {
    const stamped = parts.map((part) => ({ ...part, restartEpoch: epoch }));
    const last = stamped[stamped.length - 1]!;
    return {
      ...last,
      message: { ...last.message, content: stamped.map((part) => part.message.content).join("\n\n") },
      foldedPendingIds: stamped.slice(0, -1).map((part) => part.pendingId!),
      foldedFrom: stamped,
    };
  };

  it("B7 (review 190e1c8): a group that overlaps a queued input brings only the inputs that are not queued", () => {
    const [a, b, c] = ["A text", "B text", "C text"].map((prompt) => createQueuedRuntimeUserMessage({ prompt }));
    const queued = { ...a!, restartEpoch: "e1" };
    // One part owed: it enters on its own, with its own epoch and identity.
    const two = appendUniqueRuntimeMessages([queued], [groupOf([a!, b!], "e1")]);
    expect(two.map((message) => message.message.content)).toEqual(["A text", "B text"]);
    expect(two[1]).toMatchObject({ pendingId: b!.pendingId, restartEpoch: "e1" });
    expect(two[1]!.foldedFrom).toBeUndefined();
    // Several owed: they are composed again, in order, and the queued one is not in the composition.
    const three = appendUniqueRuntimeMessages([queued], [groupOf([a!, b!, c!], "e1")]);
    expect(three.map((message) => message.message.content)).toEqual(["A text", "B text\n\nC text"]);
    expect(three[1]!.foldedFrom?.map((part) => part.pendingId)).toEqual([b!.pendingId, c!.pendingId]);
    expect(three[1]!.pendingId).toBe(c!.pendingId);
    // Another restart epoch is another delivery of the input: the group is not trimmed.
    const other = appendUniqueRuntimeMessages([queued], [groupOf([a!, b!], "e2")]);
    expect(other.map((message) => message.message.content)).toEqual(["A text", "A text\n\nB text"]);
    // The part left by a silent-turn replay (B alone) and the restored group of the same epoch that holds it.
    const replayed = { ...b!, restartEpoch: "e1", silentTurnReplays: 1 };
    const split = appendUniqueRuntimeMessages([replayed], [groupOf([a!, b!, c!], "e1")]);
    expect(split.map((message) => message.message.content)).toEqual(["B text", "A text\n\nC text"]);
    expect(split[0]).toMatchObject({ silentTurnReplays: 1 });
    expect(split[1]!.foldedFrom?.map((part) => part.pendingId)).toEqual([a!.pendingId, c!.pendingId]);
  });

  it("B7 (review 190e1c8): a snapshot of an input and the group that holds it restores each input once", async () => {
    const now = Date.now();
    const sessionKey = "agent:dev:test:part-and-group";
    const sessionName = "part-and-group";
    const restartEpoch = "epoch-part-and-group";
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
    // What a stopped session holds when its active input and the group it was interrupted into are both queued.
    const a = createQueuedRuntimeUserMessage({ prompt: "A text" });
    const b = createQueuedRuntimeUserMessage({ prompt: "B text" });
    (dispatcher as unknown as { stashedMessages: Map<string, unknown[]> }).stashedMessages.set(sessionName, [
      a,
      groupOf([a, b], undefined),
    ]);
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
    const restored = hydrate(dispatcher, sessionName, published[0]!)?.messages ?? [];
    const queue = appendUniqueRuntimeMessages([], restored);
    const text = queue.map((message) => message.message.content).join("|");
    expect(text.split("A text").length - 1).toBe(1);
    expect(text.split("B text").length - 1).toBe(1);
    const ids = queue.flatMap((message) => (message.foldedFrom ?? [message]).map((part) => part.pendingId));
    expect(ids.filter((id) => id === a.pendingId || id === b.pendingId).sort()).toEqual(
      [a.pendingId, b.pendingId].sort(),
    );
  }, 30_000);

  it("a group saved before this change carries no folded IDs: it is restored once, and not again after the provider took it", async () => {
    const now = Date.now();
    const sessionKey = "agent:dev:test:legacy-group";
    const sessionName = "legacy-group";
    const restartEpoch = "epoch-legacy-group";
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
    // The text holds two inputs, the record knows one ID: what an older run saved.
    const legacy = createQueuedRuntimeUserMessage({ prompt: "first old\n\nsecond old" });
    (dispatcher as unknown as { stashedMessages: Map<string, unknown[]> }).stashedMessages.set(sessionName, [legacy]);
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
    expect(texts(dispatcher)).toContain("first old\n\nsecond old");
    expect(texts(new RuntimeSessionDispatcher(options))).toContain("first old\n\nsecond old");
    settleRestartHandoffs(sessionKey, [legacy.pendingId]);
    expect(texts(new RuntimeSessionDispatcher(options))).not.toContain("first old\n\nsecond old");
  }, 30_000);

  it("a copy restored for another epoch is not the same copy as one already queued", () => {
    const x = createQueuedRuntimeUserMessage({ prompt: "restored" });
    const queued = [{ ...x, restartEpoch: "e1" }];
    appendUniqueRuntimeMessages(queued, [{ ...x, restartEpoch: "e1" }]);
    expect(queued).toHaveLength(1);
    appendUniqueRuntimeMessages(queued, [{ ...x, restartEpoch: "e2" }]);
    expect(queued.map((message) => message.restartEpoch)).toEqual(["e1", "e2"]);
  });
});

// B8 (review 428d1f3): the same stop is driven through the real event loop. Only the provider is simulated at the
// edge; the loop reads its events, the dispatcher records the snapshot and a fresh dispatcher restores it.
describe("B8: a restored input survives a start signal, an interruption and a second stop through the event loop", () => {
  const cleanups: Array<() => void> = [];
  const options = {
    instanceId: "test",
    maxConcurrentSessions: 10,
    interactiveReservedSessions: 0,
    safeEmit: async () => {},
    notifyRuntimeRecoveryExhausted: async () => {},
    getConfigModel: () => "test-model",
    crashRecovery: { acceptingDeliveries: true } as never,
  };

  beforeEach(() => {
    dbCreateAgent({ id: "agent-a", name: "Agent A", cwd: stateDir! });
    configStore.refresh();
    const emit = spyOn(nats, "emit").mockImplementation(async () => {});
    const prewarm = spyOn(pricing, "prewarmPricingCatalog").mockImplementation(() => {});
    cleanups.push(
      () => emit.mockRestore(),
      () => prewarm.mockRestore(),
    );
  });

  afterEach(() => {
    for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  });

  const prompt = (text: string, id: string, sender = "user-a") => ({
    prompt: text,
    deliveryBarrier: "after_tool" as const,
    source: {
      channel: "custom",
      accountId: "connection-a",
      instanceId: "channel-instance-a",
      chatId: "conversation-a",
      canonicalChatId: "chat-a",
      actorType: "contact" as const,
      contactId: sender,
      normalizedSenderId: sender,
      sourceMessageId: `message-${id}`,
    },
    context: {
      channelId: "custom",
      channelName: "Custom",
      accountId: "connection-a",
      instanceId: "channel-instance-a",
      chatId: "conversation-a",
      canonicalChatId: "chat-a",
      messageId: `message-${id}`,
      senderId: sender,
      isGroup: true,
      timestamp: 1,
      actorType: "contact" as const,
      contactId: sender,
      normalizedSenderId: sender,
    },
    _agentId: "agent-a",
    _channelBackend: {
      protocol: "ravi.channel.backend" as const,
      schemaVersion: 1 as const,
      ingressRequestId: `request-${id}`,
      correlationId: `correlation-${id}`,
      binding: {
        channelInstanceId: "channel-instance-a",
        agentId: "agent-a",
        chatId: "chat-a",
        messageId: `message-${id}`,
        sessionId: "session-a",
        turnId: id,
      },
      target: { channelKind: "custom", connectionId: "connection-a", conversationId: "conversation-a" },
    },
  });

  const streamingFor = (sessionKey: string, pendingMessages: RuntimeUserMessage[]): RuntimeHostStreamingSession => ({
    sessionKey,
    sessionCreatedAt: resolveSession(sessionKey)!.createdAt,
    sessionAgentId: resolveSession(sessionKey)!.agentId,
    agentId: "agent-a",
    queryHandle: { provider: "claude", events: (async function* () {})(), async interrupt() {} },
    starting: false,
    abortController: new AbortController(),
    pushMessage: null,
    pendingWake: false,
    pendingMessages,
    currentModel: "test-model",
    toolRunning: false,
    lastActivity: Date.now(),
    done: false,
    interrupted: false,
    turnActive: false,
    compacting: false,
    onTurnComplete: null,
    currentToolSafety: null,
    pendingAbort: false,
    agentMode: "active",
    toolEffectFence: "host_write_ahead",
  });

  const finish = (session: RuntimeHostStreamingSession) => {
    session.turnActive = false;
    session.onTurnComplete?.();
  };

  // `consumption`: when the provider emits an event that proves it took the turn (text), relative to the interruption.
  // `writeFails`: the ledger refuses the receipt write while the loop runs, so the consumption is only in memory.
  // `active`: the turn the provider holds when C arrives: A alone (B waits behind it) or the group of A and B.
  // `participant`: who sends C: the same contact, or another one of the conversation that cannot share the turn.
  type Consumption = "none" | "before" | "late";
  interface Scenario {
    order: "part then group" | "group then part";
    active: "grouped" | "isolated";
    participant: "same" | "other";
    consumption: Consumption;
    writeFails: boolean;
    // The snapshot is written before the terminal event of the interrupted turn or after it (and before the next handoff).
    snapshotAt: "before terminal" | "after terminal" | "after transfer";
    // The next start restores the snapshot in a new process (e2) or the recovery queue goes to a new session of the
    // same process (the daemon did not restart).
    resume: "restart" | "in process";
    // The inputs came from a snapshot (the ledger knows them) or are new (no entry in the ledger).
    restored: boolean;
    // N18 (review 6ce53d8): a provider that cannot prove a turn effect-free (Codex, Pi) loses the turn's queue entries
    // when the interruption ends it. The provider here answers the interrupt with `turn.interrupted` (default: a
    // recoverable failure).
    fence?: "provider_event_only";
    answers?: "interrupted";
  }
  const scenarios: Scenario[] = [];
  const combos: Array<[Consumption, boolean]> = [
    ["none", false],
    ["before", false],
    ["before", true],
    ["late", false],
    ["late", true],
  ];
  for (const [consumption, writeFails] of combos) {
    for (const order of ["part then group", "group then part"] as const) {
      scenarios.push({
        order,
        active: "grouped",
        participant: "same",
        consumption,
        writeFails,
        snapshotAt: "before terminal",
        resume: "restart",
        restored: true,
      });
    }
    scenarios.push({
      order: "part then group",
      active: "isolated",
      participant: "same",
      consumption,
      writeFails,
      snapshotAt: "before terminal",
      resume: "restart",
      restored: true,
    });
  }
  // Another participant of the conversation cannot share the turn: the interruption cannot carry the active input.
  for (const [consumption, writeFails] of [
    ["none", false],
    ["before", false],
    ["before", true],
    ["late", false],
  ] as Array<[Consumption, boolean]>) {
    scenarios.push({
      order: "part then group",
      active: "grouped",
      participant: "other",
      consumption,
      writeFails,
      snapshotAt: "before terminal",
      resume: "restart",
      restored: true,
    });
  }
  // B10: the snapshot is written after the terminal event of the interrupted turn and before the next handoff.
  for (const [consumption, writeFails] of combos) {
    for (const participant of ["same", "other"] as const) {
      for (const [order, active] of [
        ["part then group", "grouped"],
        ["group then part", "grouped"],
        ["part then group", "isolated"],
      ] as const) {
        if (participant === "other" && active === "isolated") continue;
        scenarios.push({
          order,
          active,
          participant,
          consumption,
          writeFails,
          snapshotAt: "after terminal",
          resume: "restart",
          restored: true,
        });
      }
    }
  }
  // After the recoverable failure moved the queue to the recovery stash and before the new session pulls anything:
  // the snapshot is written from the stash, and the same queue also goes to a new session without a restart.
  for (const [consumption, writeFails] of combos) {
    for (const resume of ["restart", "in process"] as const) {
      for (const [order, active] of [
        ["part then group", "grouped"],
        ["group then part", "grouped"],
        ["part then group", "isolated"],
      ] as const) {
        scenarios.push({
          order,
          active,
          participant: "same",
          consumption,
          writeFails,
          snapshotAt: "after transfer",
          resume,
          restored: true,
        });
      }
    }
  }
  // N19: the superseded turn's inputs never came from a snapshot (no ledger entry): they keep the assumption that the
  // provider has them and the snapshot holds only C.
  scenarios.push({
    order: "part then group",
    active: "grouped",
    participant: "other",
    consumption: "none",
    writeFails: false,
    snapshotAt: "before terminal",
    resume: "restart",
    restored: false,
  });

  // N18 (review 6ce53d8): the same inputs through a provider that cannot prove a turn effect-free, with another
  // participant interrupting after only a start signal (and, as a control, after the provider's text).
  for (const [consumption, writeFails] of [
    ["none", false],
    ["before", false],
    ["before", true],
  ] as Array<[Consumption, boolean]>) {
    for (const [order, active] of [
      ["part then group", "grouped"],
      ["part then group", "isolated"],
    ] as const) {
      for (const snapshotAt of ["before terminal", "after terminal"] as const) {
        scenarios.push({
          order,
          active,
          participant: "other",
          consumption,
          writeFails,
          snapshotAt,
          resume: "restart",
          restored: true,
          fence: "provider_event_only",
          answers: "interrupted",
        });
      }
    }
  }
  // The recoverable failure of the same provider moves the queue to the recovery stash (a turn that cannot be kept).
  for (const consumption of ["none", "before"] as const) {
    for (const resume of ["restart", "in process"] as const) {
      scenarios.push({
        order: "part then group",
        active: "grouped",
        participant: "other",
        consumption,
        writeFails: false,
        snapshotAt: "after transfer",
        resume,
        restored: true,
        fence: "provider_event_only",
      });
    }
  }

  /** What E2 must send and which durable receipts must exist afterwards, from what the provider took. */
  const expected = ({ active, consumption, writeFails, restored }: Scenario) => {
    if (!restored) return { sends: ["C text"], a: [] as Array<"e1" | "e2">, b: [] as Array<"e1" | "e2"> };
    const taken = consumption === "none" ? [] : active === "grouped" ? ["A", "B"] : ["A"];
    const sends = ["A", "B", "C"].filter((letter) => !taken.includes(letter)).map((letter) => `${letter} text`);
    const receiptsOf = (letter: string): Array<"e1" | "e2"> =>
      taken.includes(letter) ? (writeFails ? [] : ["e1"]) : ["e1", "e2"];
    return { sends, a: receiptsOf("A"), b: receiptsOf("B") };
  };

  it.each(scenarios)(
    "$active active ($order), C from $participant participant, consumption $consumption, ledger write fails: $writeFails, snapshot $snapshotAt, resume $resume, restored: $restored, fence: $fence, answers: $answers",
    async (scenario) => {
      const {
        order,
        active,
        participant,
        consumption,
        writeFails,
        snapshotAt,
        resume,
        restored: fromSnapshot,
        fence,
        answers,
      } = scenario;
      const { sends, a: receiptsA, b: receiptsB } = expected(scenario);
      const now = Date.now();
      const slug = `${order.replace(/ /g, "-")}-${active}-${participant}-${consumption}-${writeFails}-${snapshotAt.replace(/ /g, "-")}-${resume.replace(/ /g, "-")}-${fromSnapshot}-${fence ?? "wa"}-${answers ?? "failed"}`;
      const sessionKey = `agent:agent-a:custom:loop-b8-${slug}`;
      const sessionName = `loop-b8-${slug}`;
      getOrCreateSession(sessionKey, "agent-a", stateDir!, { name: sessionName });
      dbUpsertDaemonRestartEpoch({ restartEpoch: "e2", reason: "test", createdAt: now });
      const session = resolveSession(sessionKey)!;
      const agent = dbGetAgent("agent-a")!;
      const dispatcher = new RuntimeSessionDispatcher(options);
      const a = createQueuedRuntimeUserMessage(prompt("A text", "b8a"));
      const b = createQueuedRuntimeUserMessage(prompt("B text", "b8b"));
      const c = createQueuedRuntimeUserMessage(prompt("C text", "b8c", participant === "other" ? "user-b" : "user-a"));
      const copy = (message: RuntimeUserMessage): RuntimeUserMessage => JSON.parse(JSON.stringify(message));

      // The group G(A,B) is made by a real interruption of A by B, then restored for epoch e1 next to A.
      const scratch = streamingFor(sessionKey, [copy(a)]);
      const first = createRuntimeMessageGenerator({ sessionName, session: scratch, stashedMessages: new Map() });
      await first.next();
      scratch.currentTurnProviderAcknowledged = false;
      scratch.pushMessage = null;
      scratch.pendingMessages.push(copy(b));
      expect(prepareRuntimeInterruptSuccessor(sessionName, scratch)).not.toBeNull();
      const group = copy(scratch.pendingMessages.find((message) => message.foldedFrom?.length)!);
      scratch.done = true;
      const stamp = (message: RuntimeUserMessage): RuntimeUserMessage => ({
        ...message,
        restartEpoch: "e1",
        foldedFrom: message.foldedFrom?.map((part) => ({ ...part, restartEpoch: "e1" })),
      });
      // An isolated A is the retained input of a superseded turn: it goes alone and B waits behind it.
      const restoredA = (): RuntimeUserMessage =>
        active === "isolated" ? { ...stamp(copy(a)), retainsInputCohort: true } : stamp(copy(a));
      const queue = appendUniqueRuntimeMessages(
        [],
        order === "part then group" ? [restoredA(), stamp(group)] : [stamp(group), restoredA()],
      );
      const streaming = streamingFor(sessionKey, queue);
      if (fence) streaming.toolEffectFence = fence;
      dispatcher.streamingSessions.set(sessionName, streaming);
      if (fromSnapshot) for (const message of [a, b]) registerRestartHandoff(sessionKey, message.pendingId!, "e1");
      const generator = createRuntimeMessageGenerator({
        sessionName,
        session: streaming,
        stashedMessages: dispatcher.stashedMessages,
      });
      const firstSend = ((await generator.next()).value as { message: { content: string } }).message.content;
      expect(firstSend.includes("A text")).toBe(true);
      expect(firstSend.includes("B text")).toBe(active === "grouped");

      // The provider: a start signal, then (control) text, then C arrives like the dispatcher does it, the
      // process stops while the interruption is pending, and the provider answers the interrupt.
      const providerEvents = (async function* () {
        yield { type: "provider.raw", rawEvent: { type: "system", subtype: "init" } } as const;
        if (consumption === "before") {
          yield { type: "text.delta", text: "working" } as const;
          // A real provider's text is output: the turn can no longer be kept for a replay (the crash-recovery
          // coordinator records it in production; this harness has none, so the same flag is set here).
          streaming.currentTurnToolStarted = true;
        }
        streaming.pushMessage = null;
        streaming.pendingMessages.push(c);
        expect(prepareRuntimeInterruptSuccessor(sessionName, streaming)).not.toBeNull();
        streaming.currentTurnSuperseded = true;
        streaming.interrupted = true;
        if (consumption === "late") {
          yield { type: "text.delta", text: "late" } as const;
          streaming.currentTurnToolStarted = true;
        }
        if (snapshotAt === "after terminal") {
          // The provider answers the interrupt: the terminal latch is on, the generator has not moved to the next
          // handoff yet, and the process stops in this window.
          yield { type: "turn.interrupted" } as const;
          dispatcher.recordDaemonRestartSnapshot({ restartEpoch: "e2", reason: "test", stoppedAt: Date.now() });
          return;
        }
        if (snapshotAt === "before terminal") {
          dispatcher.recordDaemonRestartSnapshot({ restartEpoch: "e2", reason: "test", stoppedAt: Date.now() });
        }
        if (answers === "interrupted") {
          yield { type: "turn.interrupted" } as const;
          return;
        }
        yield {
          type: "turn.failed",
          error: "[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=null",
          recoverable: true,
          rawEvent: { type: "result", subtype: "error_during_execution" },
        } as const;
      })();
      const runtimeSession: RuntimeSessionHandle = {
        provider: "claude",
        events: providerEvents,
        async interrupt() {},
        async close() {},
      };
      streaming.queryHandle = runtimeSession;
      const refusing = writeFails
        ? spyOn(inbox, "commitRestartLedgerReceipts").mockImplementation(() => {
            throw new Error("ledger write refused");
          })
        : null;
      await runRuntimeEventLoop({
        runId: `run-b8-${sessionName}`,
        sessionName,
        session,
        agent,
        streaming,
        runtimeSession,
        runtimeCapabilities: {
          runtimeControl: { supported: false, operations: [] },
          dynamicTools: { mode: "none" },
          execution: { mode: "sdk" },
          sessionState: { mode: "provider-session-id" },
          usage: { semantics: "terminal-event" },
          tools: {
            permissionMode: "ravi-host",
            accessRequirement: "tool_and_executable",
            supportsParallelCalls: false,
          },
          systemPrompt: { mode: "append" },
          terminalEvents: { guarantee: "adapter" },
          skillVisibility: { availability: "none", loadedState: "none" },
          supportsSessionResume: false,
          supportsSessionFork: false,
          supportsPartialText: true,
          supportsToolHooks: false,
          supportsHostSessionHooks: false,
          supportsPlugins: false,
          supportsMcpServers: false,
          supportsRemoteSpawn: false,
        },
        model: "test-model",
        instanceId: "test",
        defaultRuntimeProviderId: "claude",
        streamingSessions: dispatcher.streamingSessions,
        stashedMessages: dispatcher.stashedMessages,
        safeEmit: async () => {},
        restartStashedSession: async () => {},
        drainPendingStarts() {},
      });
      refusing?.mockRestore();
      if (answers === "interrupted" && snapshotAt === "before terminal" && consumption === "none") {
        // The live queue: what the interrupted turn still owes goes next under its own contact, then C under its own.
        const senderOfTurn = () =>
          streaming.pendingMessages.find((message) => message.pendingId === streaming.currentTurnPendingIds?.at(-1))
            ?.launchPrompt?.source?.contactId;
        // The simulated provider ended its stream, which ends the session; the queue is what is under test.
        streaming.done = false;
        const owedTurn = ((await generator.next()).value as { message: { content: string } }).message.content;
        expect(owedTurn.includes("A text")).toBe(true);
        // B (same contact) folds into the successor that carries A when A was isolated; when A and B were already
        // one group they are the one owed turn.
        expect(owedTurn.includes("B text")).toBe(true);
        expect(owedTurn.includes("C text")).toBe(false);
        expect(senderOfTurn()).toBe("user-a");
        finish(streaming);
        const successorTurn = ((await generator.next()).value as { message: { content: string } }).message.content;
        expect(successorTurn.includes("C text")).toBe(true);
        expect(successorTurn.includes("A text")).toBe(false);
        expect(senderOfTurn()).toBe("user-b");
        streaming.done = true;
      }
      if (snapshotAt === "after transfer" && resume === "restart") {
        // The loop moved the queue to the recovery stash; the process stops before the new session pulls anything.
        expect((dispatcher.stashedMessages.get(sessionName) ?? []).length).toBeGreaterThan(0);
        dispatcher.recordDaemonRestartSnapshot({ restartEpoch: "e2", reason: "test", stoppedAt: Date.now() });
      }

      // E2 restores from the snapshot the dispatcher recorded during the interruption.
      const snapshot = dbListEligibleDaemonRestartSessionSnapshots({ restartEpoch: "e2", now: now + 1_000 }).find(
        (candidate) => candidate.sessionName === sessionName,
      );
      const published: RuntimeLaunchPrompt[] = [];
      await deliverDaemonRestartSessionEvent(
        { restartEpoch: "e2", reason: "supervised_restart", sessionName, sessionKey, kind: "active", snapshot },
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
      // The persisted snapshot, before anything hydrates it, holds exactly the inputs still owed: the ones the provider
      // took (in memory or with a receipt) are not in it, and none is listed twice.
      const letterOf = new Map([
        [a.pendingId!, "A text"],
        [b.pendingId!, "B text"],
        [c.pendingId!, "C text"],
      ]);
      const persisted = (JSON.parse(snapshot?.pendingMessagesJson ?? "[]") as RuntimeUserMessage[]).flatMap((message) =>
        (message.foldedFrom ?? [message]).map((part) => letterOf.get(part.pendingId!)),
      );
      // After the transfer the recovery stash holds the retained turn next to the successor that carries its inputs;
      // the restoration folds them (the queueing keeps each input once), so only the set of owed inputs is compared.
      if (resume === "restart") {
        const owedInputs = (list: Array<string | undefined>) => [...new Set(list)].sort();
        expect(owedInputs(persisted)).toEqual(owedInputs(sends));
        if (snapshotAt !== "after transfer") expect([...persisted].sort()).toEqual([...sends].sort());
      }
      const restore = () => {
        const restored = hydrate(new RuntimeSessionDispatcher(options), sessionName, published[0]!)?.messages ?? [];
        return restored.filter((message) =>
          (message.foldedFrom ?? [message]).some((part) =>
            [a.pendingId, b.pendingId, c.pendingId].includes(part.pendingId),
          ),
        );
      };
      // In process the recovery stash goes to the new session as it is: the generator takes it, with no
      // deduplication of the test's own. After a restart the dispatcher restores the persisted snapshot.
      const stashForNewSession = new Map<string, RuntimeUserMessage[]>();
      if (resume === "in process") {
        stashForNewSession.set(
          sessionName,
          (dispatcher.stashedMessages.get(sessionName) ?? []).map((message) => copy(message)),
        );
      }
      const restored =
        resume === "in process"
          ? (stashForNewSession.get(sessionName) ?? [])
          : appendUniqueRuntimeMessages([], restore());
      // No restored atom mixes participants: each one keeps the authority of its own sender.
      for (const message of restored) {
        const senders = new Set(
          [message, ...(message.foldedFrom ?? [])].map((part) => part.launchPrompt?.source?.contactId),
        );
        expect(senders.size).toBe(1);
      }
      const resumed = streamingFor(sessionKey, resume === "in process" ? [] : restored);
      const resumedGenerator = createRuntimeMessageGenerator({
        sessionName,
        session: resumed,
        stashedMessages: stashForNewSession,
      });
      const sent: string[] = [];
      const wanted = sends;
      for (let pulls = 0; pulls < 4 && !wanted.every((text) => sent.join("\n").includes(text)); pulls++) {
        const next = await Promise.race([
          resumedGenerator.next(),
          new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error("nothing left to send")), 3_000)),
        ]);
        sent.push((next.value as { message: { content: string } } | undefined)?.message.content ?? "");
        // The provider takes the turn: the receipts of this epoch are written, then the turn ends.
        acknowledgeRestartHandoffs(resumed);
        finish(resumed);
      }
      resumed.done = true;
      const text = sent.join("\n");
      const count = (needle: string) => text.split(needle).length - 1;
      expect(count("C text")).toBe(1);
      expect(count("A text")).toBe(sends.includes("A text") ? 1 : 0);
      expect(count("B text")).toBe(sends.includes("B text") ? 1 : 0);
      // Receipts are durable facts: a consumption seen only in memory (write refused) leaves none.
      const delivered = (message: RuntimeUserMessage, epoch: string) =>
        restartLedgerDelivered({ sessionKey, restartEpoch: epoch, pendingId: message.pendingId! });
      if (resume === "restart") {
        expect(delivered(c, "e2")).toBe(true);
        for (const [message, receipts] of [
          [a, receiptsA],
          [b, receiptsB],
        ] as const) {
          for (const each of ["e1", "e2"] as const) expect(delivered(message, each)).toBe(receipts.includes(each));
        }
        expect(delivered(c, "e1")).toBe(false);
        // The wake of e2 is redelivered after the drain: nothing of A, B or C is restored again.
        expect(restore()).toEqual([]);
      } else {
        // No restart: the only epoch of this process is e1. An input the provider took with a refused write has no
        // receipt (the consumption was only in memory) and was not sent again; one it did not take gets its e1 receipt
        // when the new session's turn is taken.
        for (const [message, letter] of [
          [a, "A text"],
          [b, "B text"],
        ] as const) {
          expect(delivered(message, "e1")).toBe(sends.includes(letter) || (consumption !== "none" && !writeFails));
          expect(delivered(message, "e2")).toBe(false);
        }
      }
    },
    60_000,
  );
});

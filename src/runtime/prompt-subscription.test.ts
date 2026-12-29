import { resolveRuntimePendingStartTimeoutMs } from "./session-pool.js";
import { dbRecordDaemonRestartSessionSnapshot, dbUpsertDaemonRestartEpoch } from "../router/router-db.js";
import { buildDaemonRestartResumePrompt } from "./daemon-restart-resume.js";
import { DecisionDispatchRejectedError } from "../decisions/model.js";
import { closeSessionStore, getOrCreateSession, renameSessionName } from "../router/sessions.js";
import { recordThreadWaitBlockedEmission } from "../threads/wait-blocked-admission.js";
import { closeRouterDb, getDb } from "../router/router-db.js";
import { runThreadMutation } from "../threads/schema-fence.js";
import { applyWorkControl, holdPausedInput } from "./work-pause.js";
import { createIsolatedRaviState, cleanupIsolatedRaviState } from "../test/ravi-state.js";
import { buildChannelTurnOrigin, buildSessionRelayTurnOrigin } from "./turn-origin.js";
import { bootstrapBinding, retainedSupplement, type RuntimeLaunchPrompt } from "./message-types.js";
import {
  recordLocalInboxSystemEvent,
  listLocalInboxItems,
  markLocalInboxItem,
  peekLocalInboxItem,
} from "../inbox/local-db.js";
import * as admissionInbox from "./start-admission-inbox.js";
import { manualRetainedReceipt, RecoveryTargetChanged, RuntimeStartCapacityError } from "./start-admission.js";
import { afterAll, afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import { RuntimeCrashRecoveryCoordinator } from "./crash-recovery.js";
import { getRuntimeBootEpoch, markRuntimeBootEpochGracefulStopped } from "./crash-recovery-store.js";

const consumeCalls: Array<Record<string, unknown>> = [];
const ensureInfrastructureMock = mock(async () => {});
const emitCalls: Array<{ topic: string; payload: Record<string, unknown> }> = [];

let receiptWait: Promise<void> | undefined;
let running = false;
let consumedMessages: FakePromptMessage[] = [];

interface FakePromptMessage {
  info?: { stream: string; streamSequence: number; redeliveryCount: number };
  data: Uint8Array;
  subject: string;
  ack: ReturnType<typeof mock>;
  nak: ReturnType<typeof mock>;
  working: ReturnType<typeof mock>;
}

const fakeConsumer = {
  consume: mock(async (options: Record<string, unknown>) => {
    consumeCalls.push(options);
    const messages = [...consumedMessages];
    return (async function* () {
      try {
        yield* messages;
      } finally {
        running = false;
      }
    })();
  }),
};

const fakeJetStream = {
  consumers: {
    get: mock(async () => fakeConsumer),
  },
};

mock.module("../nats.js", () => ({
  ensureConnected: mock(async () => ({
    jetstream: () => fakeJetStream,
  })),
  getNats: mock(() => ({
    flush: async () => {},
    jetstream: () => fakeJetStream,
  })),
  publish: mock(async (topic: string, payload: Record<string, unknown>) => {
    emitCalls.push({ topic, payload });
  }),
  subscribe: mock(async function* () {}),
  closeNats: mock(async () => {}),
  nats: {
    emit: mock(async (topic: string, payload: Record<string, unknown>) => {
      emitCalls.push({ topic, payload });
      if (payload.type === "prompt.received" && receiptWait) await receiptWait;
    }),
    subscribe: mock(async function* () {}),
    close: mock(async () => {}),
  },
}));

let decisionAdmission: (
  session: string,
  prompt: Record<string, unknown>,
  handle: (prompt: unknown) => Promise<void>,
) => Promise<boolean> = async () => false;
mock.module("../decisions/delivery.js", () => ({
  admitDecisionAnswer: (session: string, prompt: Record<string, unknown>, handle: (prompt: unknown) => Promise<void>) =>
    decisionAdmission(session, prompt, handle),
}));

let taskAdmission: typeof decisionAdmission = async () => false;
mock.module("../tasks/dispatch-admission.js", () => ({
  admitTaskDispatch: (session: string, prompt: Record<string, unknown>, handle: (prompt: unknown) => Promise<void>) =>
    taskAdmission(session, prompt, handle),
}));

// The transport test replaces task and decision admissions. Keep the channel projection and
// identity graph (which use the real task service) out of that partial module graph.
mock.module("../channels/runtime-events.js", () => ({ projectChannelRuntimeEvent: mock(async () => {}) }));
mock.module("./work-control.js", () => ({ consumeWorkControl: mock(() => null) }));

const { boundTaskPublisher, reconcileNativeWakes, readNativeWake } = await import("./background-task-target.js");
const { deliverBackgroundWake } = await import("./background-work.js");
const { RuntimePromptSubscription } = await import("./prompt-subscription.js");
const { SessionRetainedCommands } = await import("../cli/commands/sessions-retained.js");
const { createQueuedRuntimeUserMessage, createRuntimeMessageGenerator, prepareRuntimeInterruptSuccessor } =
  await import("./delivery-queue.js");
const { InboxCommands } = await import("../cli/commands/inbox.js");

afterAll(() => {
  mock.restore();
});

let stateDir: string;
afterEach(async () => {
  await cleanupIsolatedRaviState(stateDir);
});
beforeEach(async () => {
  stateDir = await createIsolatedRaviState("ravi-prompt-subscription-");
  decisionAdmission = async () => false;
  taskAdmission = async () => false;
  running = true;
  consumedMessages = [];
  receiptWait = undefined;
  consumeCalls.length = 0;
  emitCalls.length = 0;
  ensureInfrastructureMock.mockClear();
  fakeConsumer.consume.mockClear();
  fakeJetStream.consumers.get.mockClear();
});

describe("RuntimePromptSubscription", () => {
  for (const kind of ["native_task_finished", "native_task_lost"] as const) {
    it(`recovers an unacknowledged ${kind} once under the original generation's new name`, async () => {
      const owner = getOrCreateSession("owner-key", "main", stateDir, { name: "original" });
      const envelopes: FakePromptMessage[] = [];
      const ids = new Set<string | undefined>();
      let failures = 0;
      const result = await deliverBackgroundWake({
        sessionName: "original",
        prompt: "result",
        meta: { originTurnAuthority: "unrestricted", kind, taskIds: ["one"], instanceId: "run-one" },
        sleep: async () => {},
        publish: boundTaskPublisher(owner, "original", async (name, payload, options) => {
          ids.add(options?.messageId);
          // First delivery may have reached the broker, even though its ACK did not.
          if (!failures++) envelopes.push(makePromptMessage("ravi.session." + name + ".prompt", payload));
          throw new Error("offline");
        }),
      });
      expect(result.delivered).toBe(false);
      expect(failures).toBe(7);
      renameSessionName(owner.sessionKey, "renamed");
      getOrCreateSession("replacement-key", "main", stateDir, { name: "original" });
      const later = Date.now() + 20 * 60_000;
      const republish = mock(
        async (name: string, payload: Record<string, unknown>, options?: { messageId?: string }) => {
          ids.add(options?.messageId);
          envelopes.push(makePromptMessage("ravi.session." + name + ".prompt", payload));
        },
      );
      await reconcileNativeWakes(republish, later);
      expect(republish).toHaveBeenCalledTimes(1);
      expect(republish.mock.calls[0]![0]).toBe("renamed");
      expect(ids).toEqual(new Set([result.wakeId]));
      const first = envelopes[0]!;
      const wire = JSON.parse(new TextDecoder().decode(first.data));
      expect(wire.prompt).toBe("");
      const forged = makePromptMessage(first.subject, { ...wire, _nativeWakeId: "unknown", prompt: "modified" });
      first.data = new TextEncoder().encode(JSON.stringify({ ...wire, prompt: "ignored", _workControl: {} }));
      const replay = makePromptMessage(first.subject, wire);
      consumedMessages = [forged, first, ...envelopes.slice(1), replay];
      const handle = mock(async (_name: string, _prompt: RuntimeLaunchPrompt) => {});
      subscriptionForLease(() => true, handle).subscribe();
      await waitUntil(() => consumedMessages.every((m) => m.ack.mock.calls.length === 1));
      expect(handle).toHaveBeenCalledTimes(1);
      expect(handle.mock.calls[0]![0]).toBe("renamed");
      expect(handle.mock.calls[0]![1].prompt).toBe("result");
      expect(emitCalls.some((e) => e.topic === "ravi.session.original.runtime")).toBe(false);
      await reconcileNativeWakes(republish, later + 120_000);
      expect(republish).toHaveBeenCalledTimes(1);
    });
  }

  it("waits 18 minutes, limits each pass to 16 and excludes concurrent claims", async () => {
    const owner = getOrCreateSession("owner-key", "main", stateDir, { name: "owner" });
    const before = Date.now();
    for (let i = 0; i < 17; i++) {
      await boundTaskPublisher(owner, "owner", async () => {})("owner", {
        prompt: "result",
        _backgroundTask: {
          originTurnAuthority: "unrestricted",
          kind: "native_task_finished",
          taskIds: [String(i)],
          instanceId: String(i),
        },
      });
    }
    const publish = mock(async (_name: string, _wire: Record<string, unknown>) => {});
    await reconcileNativeWakes(publish, before + 18 * 60_000 - 1);
    expect(publish).not.toHaveBeenCalled();
    const due = Date.now() + 18 * 60_000;
    await reconcileNativeWakes(publish, due);
    expect(publish).toHaveBeenCalledTimes(16);
    await Promise.all([reconcileNativeWakes(publish, due), reconcileNativeWakes(publish, due)]);
    expect(publish).toHaveBeenCalledTimes(17);
    expect(new Set(publish.mock.calls.map(([, wire]) => wire._nativeWakeId)).size).toBe(17);
    // Both passes can select overlapping batches before awaiting a publish.
    publish.mockClear();
    await Promise.all([reconcileNativeWakes(publish, due + 60_000), reconcileNativeWakes(publish, due + 60_000)]);
    expect(publish).toHaveBeenCalledTimes(17);
    expect(new Set(publish.mock.calls.map(([, wire]) => wire._nativeWakeId)).size).toBe(17);
  });

  for (const duplicate of ["staged", "waiting", "claimed", "inbox", "note"] as const) {
    it(`preserves a native result on debounce redelivery while ${duplicate}`, async () => {
      const owner = getOrCreateSession("owner-key", "main", stateDir, { name: "original" });
      const send = mock(async (_name: string, _wire: Record<string, unknown>) => {});
      await boundTaskPublisher(
        owner,
        "original",
        send,
      )("original", {
        prompt: "result",
        _backgroundTask: {
          originTurnAuthority: "unrestricted",
          kind: "native_task_finished",
          taskIds: ["one"],
          instanceId: "run",
        },
      });
      const wire = send.mock.calls[0]![1];
      const id = String(wire._nativeWakeId);
      const later = Date.now() + 20 * 60_000;
      const publish = mock(async () => {});
      const refused = new RuntimeStartCapacityError({
        lane: "background",
        reason: "concurrency_limit",
        active: 1,
        reserved: 0,
        max: 1,
        backgroundLimit: 1,
        queuePosition: null,
        occupants: [],
        largestConsumer: null,
      });
      const delivered: string[] = [];
      let timer!: import("./prompt-subscription.js").DeferredPromptDelivery;
      let full = true;
      const replay = async () => {
        const wake = readNativeWake(id)!;
        const msg = makePromptMessage("ravi.session.original.prompt", wire);
        await (sub as any).dispatchPrompt(wake.name, wake.prompt, msg);
        expect(msg.ack).toHaveBeenCalledTimes(1);
        expect(readNativeWake(id)?.prompt.prompt).toBe("result");
      };
      const sub = new RuntimePromptSubscription({
        isRunning: () => true,
        canAcceptPrompt: () => true,
        getStreamingSessionCount: () => 0,
        markConsumerReady: () => {},
        retainedStartResumeIntervalMs: 0,
        startCapacityRetryDelaysMs: [],
        handlePrompt: async (name, prompt, _receipt, _supplement, defer) => {
          if (defer) {
            timer = defer();
            return;
          }
          if (full) {
            if (duplicate === "claimed") await replay();
            throw refused;
          }
          delivered.push(name + "/" + prompt.prompt);
        },
      });
      const first = makePromptMessage("ravi.session.original.prompt", wire);
      const original = readNativeWake(id)!.prompt;
      await (sub as any).dispatchPrompt("original", original, first);
      try {
        if (duplicate === "note" || duplicate === "inbox") {
          timer.attachNote("note-1", { ...original, prompt: "result\n\nfirst" });
          timer.attachNote("note-2", { ...original, prompt: "result\n\nfirst\n\nsecond" });
          expect(readNativeWake(id)?.prompt.prompt).toBe("result");
        }
        if (duplicate === "staged") {
          await reconcileNativeWakes(publish, later);
          await replay();
        }
        if (duplicate !== "inbox") renameSessionName(owner.sessionKey, "renamed");
      } finally {
        await timer.reject(refused, original);
      }
      expect(first.ack).toHaveBeenCalledTimes(1);
      if (duplicate !== "inbox") {
        await sub["drainReleased"]();
        expect(getDb().query("SELECT state FROM work_pause_inputs WHERE receipt=?").get(timer.receipt)).toEqual({
          state: "waiting",
        });
      }
      if (duplicate === "waiting" || duplicate === "inbox") await replay();
      await reconcileNativeWakes(publish, later + 60_000);
      expect(publish).not.toHaveBeenCalled();
      expect(delivered).toEqual([]);
      full = false;
      if (duplicate === "inbox") expect((await sub.resumeRetainedStarts()).map((d) => d.outcome)).toEqual(["resumed"]);
      await sub["drainReleased"]();
      await sub["drainReleased"]();
      await reconcileNativeWakes(publish, later + 120_000);
      const expected = duplicate === "inbox" ? "original/result" : "renamed/result";
      expect(delivered).toEqual([
        duplicate === "inbox" || duplicate === "note" ? expected + "\n\nfirst\n\nsecond" : expected,
      ]);
      expect(readNativeWake(id)).toBeUndefined();
      expect(publish).not.toHaveBeenCalled();
    });
  }

  async function retainParentWake() {
    const child = getOrCreateSession("child-key", "main", stateDir, { name: "child" });
    const parent = getOrCreateSession("parent-key", "main", stateDir, { name: "parent" });
    const db = getDb();
    const now = Date.now();
    runThreadMutation(
      db,
      `INSERT INTO slack_thread_lifecycle (request_id, source, status, parent_session_key, parent_session_name,
       account_id, instance_id, platform_chat_id, initial_prompt, child_session_key, child_session_name, created_at, updated_at)
       VALUES ('task-parent', 'action', 'open', ?, 'parent', 'test', 'test', 'D1', 'test', ?, 'child', ?, ?)`,
      parent.sessionKey,
      child.sessionKey,
      now,
      now,
    );
    const send = mock(async (_name: string, _wire: Record<string, unknown>) => {});
    await boundTaskPublisher(
      child,
      "child",
      send,
    )("parent", {
      prompt: "check this child",
      _backgroundTask: {
        originTurnAuthority: "unrestricted",
        kind: "native_task_overdue",
        taskIds: ["one"],
        instanceId: "watch",
      },
    });
    const wire = send.mock.calls[0]![1];
    const id = String(wire._nativeWakeId);
    const delivered: string[] = [];
    let full = true;
    const create = () =>
      new RuntimePromptSubscription({
        isRunning: () => true,
        canAcceptPrompt: () => true,
        getStreamingSessionCount: () => 0,
        markConsumerReady: () => {},
        startCapacityRetryDelaysMs: [],
        retainedStartResumeIntervalMs: 0,
        handlePrompt: async (name, prompt) => {
          if (full)
            throw new RuntimeStartCapacityError({
              lane: "background",
              reason: "concurrency_limit",
              active: 1,
              reserved: 0,
              max: 1,
              backgroundLimit: 1,
              queuePosition: null,
              occupants: [],
              largestConsumer: null,
            });
          delivered.push(name + "/" + prompt.prompt);
        },
      });
    let sub = create();
    const replay = async () => {
      const wake = readNativeWake(id)!;
      const msg = makePromptMessage("ravi.session.parent.prompt", wire);
      await (sub as any).dispatchPrompt(wake.name, wake.prompt, msg);
      expect(msg.ack).toHaveBeenCalledTimes(1);
    };
    await replay();
    const item = listLocalInboxItems({ sourceDomain: "system" })[0]!;
    expect(item.metadata.prompt).toMatchObject({ prompt: "", _nativeWakeId: id });
    const later = Date.now() + 20 * 60_000;
    const republish = mock(async () => {});
    const receipt = () => getDb().query("SELECT payload,retry_at FROM native_task_wakes WHERE id=?").get(id);
    const close = () =>
      runThreadMutation(db, "UPDATE slack_thread_lifecycle SET status='closed' WHERE request_id='task-parent'");
    const manual = async (force = false) => {
      const publishSessionPrompt = mock(async () => {});
      await new SessionRetainedCommands({ publishSessionPrompt }).resume(item.id, force, true, true);
      expect(publishSessionPrompt).not.toHaveBeenCalled();
      expect(peekLocalInboxItem(item.id)?.status).toBe("done");
    };
    return {
      id,
      parent,
      child,
      get sub() {
        return sub;
      },
      restart: () => {
        sub = create();
      },
      delivered,
      replay,
      item,
      later,
      republish,
      receipt,
      close,
      manual,
      free: () => {
        full = false;
      },
    };
  }

  for (const restart of [false, true]) {
    for (const change of ["valid", "expired", "superseded", "archived", "dismissed", "forced", "later"] as const) {
      it(`rechecks a refused manual wake after ${change} — restart=${restart}`, async () => {
        const h = await retainParentWake();
        const force = change === "forced" || change === "later";
        const turn = (id: string, at: number) => {
          getDb()
            .query(
              "INSERT INTO session_turns(turn_id,session_key,status,started_at,updated_at,run_id) VALUES(?,?,'complete',?,?,?)",
            )
            .run(id, h.parent.sessionKey, at, at, id);
        };
        if (force) {
          getDb()
            .query("UPDATE inbox_items SET occurred_at=? WHERE id=?")
            .run(Date.now() - 60_000, h.item.id);
          turn("prior", Date.now() - 30_000);
        }
        await h.manual(force);
        await h.sub["drainReleased"]();
        expect(readNativeWake(h.id)?.name).toBe("parent");
        if (restart) {
          closeSessionStore();
          closeRouterDb();
          h.restart();
        }
        if (change === "expired")
          getDb()
            .query("UPDATE inbox_items SET occurred_at=? WHERE id=?")
            .run(Date.now() - 5 * 60 * 60_000, h.item.id);
        if (change === "later" || change === "superseded") turn("later", Date.now() + 1);
        if (change === "archived" || change === "dismissed") markLocalInboxItem(h.item.id, change);
        await h.replay();
        await reconcileNativeWakes(h.republish, h.later);
        h.free();
        await h.sub["drainReleased"]();
        await h.sub["drainReleased"]();
        await reconcileNativeWakes(h.republish, h.later + 60_000);
        expect(h.delivered).toEqual(change === "valid" || change === "forced" ? ["parent/check this child"] : []);
        expect(h.receipt()).toEqual({ payload: null, retry_at: null });
        expect(h.republish).not.toHaveBeenCalled();
        expect(
          getDb().query("SELECT state FROM work_pause_inputs WHERE receipt=?").get(manualRetainedReceipt(h.item.id)),
        ).toEqual({ state: "accepted" });
      });
    }
  }

  it("preserves a manual native claim inspected before the CLI marks it done", async () => {
    const h = await retainParentWake();
    const { claimRetainedStart } = await import("./start-admission-resume.js");
    const { readLocalInboxItem } = await import("../inbox/local-db.js");
    expect(claimRetainedStart(h.item.id, ["open"], "resume_requeue_claimed", { sessionName: "parent" })).toBe(true);
    expect(readLocalInboxItem(h.item.id).item.status).toBe("seen");
    await h.replay();
    h.free();
    await h.sub["drainReleased"]();
    markLocalInboxItem(h.item.id, "done", { eventType: "resume_requeued" });
    await h.sub["drainReleased"]();
    expect(h.delivered).toEqual(["parent/check this child"]);
    expect(h.receipt()).toEqual({ payload: null, retry_at: null });
  });

  it("scrubs an uncertain native timer after one day without reopening delivery", async () => {
    const { stageDebounce, markDebounceAttempt, pruneDebounceReceipts } = await import("./debounce-store.js");
    const { runtimeStartReceiptKey } = await import("./start-admission.js");
    const owner = getOrCreateSession("owner-key", "main", stateDir, { name: "original" });
    const send = mock(async (_name: string, _wire: Record<string, unknown>) => {});
    await boundTaskPublisher(
      owner,
      "original",
      send,
    )("original", {
      prompt: "private",
      _backgroundTask: {
        originTurnAuthority: "unrestricted",
        kind: "native_task_finished",
        taskIds: ["one"],
        instanceId: "run",
      },
    });
    const id = String(send.mock.calls[0]![1]._nativeWakeId);
    const wake = readNativeWake(id)!;
    const key = runtimeStartReceiptKey(id, wake.prompt, id);
    stageDebounce(owner.sessionKey, key, wake.prompt);
    markDebounceAttempt([key], true, "original");
    const later = Date.now() + 20 * 60_000;
    const publish = mock(async () => {});
    await reconcileNativeWakes(publish, later);
    expect(readNativeWake(id)?.prompt.prompt).toBe("private");
    getDb()
      .query("UPDATE runtime_debounce_inputs SET updated_at=? WHERE receipt=?")
      .run(Date.now() - 86_400_001, key);
    pruneDebounceReceipts();
    await reconcileNativeWakes(publish, later + 60_000);
    expect(readNativeWake(id)).toBeUndefined();
    expect(getDb().query("SELECT state,payload FROM runtime_debounce_inputs WHERE receipt=?").get(key)).toEqual({
      state: "attempting",
      payload: null,
    });
    expect(publish).not.toHaveBeenCalled();
  });

  it("checks the native destination again when the parent link closes during admission", async () => {
    const h = await retainParentWake();
    await h.manual();
    h.free();
    taskAdmission = async () => {
      h.close();
      return false;
    };
    await h.sub["drainReleased"]();
    expect(h.receipt()).toEqual({ payload: null, retry_at: null });
    await h.sub["drainReleased"]();
    expect(h.delivered).toEqual([]);
  });

  it("rejects a stale lane before running any admission hook", async () => {
    const h = await retainParentWake();
    const saved = readNativeWake(h.id)!.prompt;
    renameSessionName(h.parent.sessionKey, "renamed");
    const admit = mock(async () => false);
    taskAdmission = admit;
    const run = mock(async () => {});
    await expect(h.sub["readmit"]("parent", saved, run)).rejects.toThrow(RecoveryTargetChanged);
    expect(admit).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
    expect(readNativeWake(h.id)?.name).toBe("renamed");
  });

  it("retires an archived native receipt on redelivery before reconciliation", async () => {
    const h = await retainParentWake();
    markLocalInboxItem(h.item.id, "archived");
    await h.replay();
    expect(h.receipt()).toEqual({ payload: null, retry_at: null });
    expect(h.delivered).toEqual([]);
  });

  it("acknowledges an unbound legacy native notice without dispatching its text", async () => {
    const msg = makePromptMessage("ravi.session.main.prompt", {
      prompt: "unbound notice",
      _backgroundTask: { originTurnAuthority: "unrestricted", kind: "native_task_finished", taskIds: ["old"] },
    });
    consumedMessages.push(msg);
    const handle = mock(async () => {});
    subscriptionForLease(() => true, handle).subscribe();
    await waitUntil(() => msg.ack.mock.calls.length === 1);
    expect(handle).not.toHaveBeenCalled();
  });

  it("discards a legacy saved native notice without a receipt", async () => {
    const h = await retainParentWake();
    const saved = readNativeWake(h.id)!.prompt;
    delete saved._nativeWakeId;
    const run = mock(async () => {});
    expect(await h.sub["readmit"]("parent", saved, run)).toBe("superseded");
    expect(run).not.toHaveBeenCalled();
  });

  for (const change of ["rename", "closed", "invalidated", "parent", "child", "relinked"] as const) {
    it(`revalidates a manual retained deadline at drain after ${change}`, async () => {
      const h = await retainParentWake();
      await h.manual();
      await reconcileNativeWakes(h.republish, h.later);
      expect(readNativeWake(h.id)?.name).toBe("parent");
      await h.replay();
      await h.sub["drainReleased"](); // capacity is still exhausted
      expect(readNativeWake(h.id)?.name).toBe("parent");
      h.free();
      if (change === "rename") renameSessionName(h.parent.sessionKey, "renamed");
      else if (change === "closed" || change === "invalidated") {
        h.close();
        if (change === "invalidated") await reconcileNativeWakes(h.republish, h.later + 60_000);
      } else if (change === "relinked") {
        runThreadMutation(
          getDb(),
          "UPDATE slack_thread_lifecycle SET request_id='other' WHERE request_id='task-parent'",
        );
      } else {
        getDb()
          .query("UPDATE sessions SET created_at=created_at+1 WHERE session_key=?")
          .run(change === "child" ? h.child.sessionKey : h.parent.sessionKey);
      }
      await h.sub["drainReleased"]();
      await h.sub["drainReleased"]();
      await reconcileNativeWakes(h.republish, h.later + 120_000);
      expect(h.delivered).toEqual(change === "rename" ? ["renamed/check this child"] : []);
      expect(h.receipt()).toEqual({ payload: null, retry_at: null });
      expect(h.republish).not.toHaveBeenCalled();
    });
  }

  for (const outcome of ["expired", "superseded", "archived", "resumed"] as const) {
    it(`keeps the inbox as sole retry owner and retires the receipt when ${outcome}`, async () => {
      const h = await retainParentWake();
      await reconcileNativeWakes(h.republish, h.later);
      await h.replay();
      expect(emitCalls.filter((c) => c.payload.type === "dispatch.start_rejected")).toHaveLength(1);
      expect(h.republish).not.toHaveBeenCalled();
      expect(readNativeWake(h.id)?.name).toBe("parent");
      h.free();
      if (outcome === "archived") markLocalInboxItem(h.item.id, "archived");
      else {
        if (outcome === "expired")
          getDb()
            .query("UPDATE inbox_items SET occurred_at=? WHERE id=?")
            .run(Date.now() - 5 * 60 * 60_000, h.item.id);
        if (outcome === "superseded")
          getDb()
            .query(
              "INSERT INTO session_turns(turn_id,session_key,status,started_at,updated_at,run_id) VALUES('new',?,'complete',?,?,'new')",
            )
            .run(h.parent.sessionKey, Date.now() + 1, Date.now() + 1);
        expect((await h.sub.resumeRetainedStarts()).map((d) => d.outcome)).toEqual([outcome]);
        expect(h.receipt()).toEqual({ payload: null, retry_at: null });
      }
      await reconcileNativeWakes(h.republish, h.later + 60_000);
      await reconcileNativeWakes(h.republish, h.later + 120_000);
      expect(h.republish).not.toHaveBeenCalled();
      expect(h.delivered).toEqual(outcome === "resumed" ? ["parent/check this child"] : []);
      expect(h.receipt()).toEqual({ payload: null, retry_at: null });
    });
  }

  it("rejects a recreated session on retry and on intake of an already queued wake", async () => {
    const owner = getOrCreateSession("original", "main", stateDir, { name: "original" });
    const send = boundTaskPublisher(owner, "original", async (name, payload) => {
      consumedMessages.push(makePromptMessage("ravi.session." + name + ".prompt", payload));
    });
    const payload = {
      prompt: "private",
      _backgroundTask: { originTurnAuthority: "unrestricted", kind: "native_task_finished", taskIds: ["one"] },
    };
    await send("original", payload);
    getDb().query("UPDATE sessions SET created_at=created_at+1 WHERE session_key=?").run(owner.sessionKey);
    await expect(send("original", payload)).rejects.toThrow("destination changed");
    const handle = mock(async () => {});
    subscriptionForLease(() => true, handle).subscribe();
    await waitUntil(() => consumedMessages[0]!.ack.mock.calls.length === 1);
    expect(handle).not.toHaveBeenCalled();
  });

  it.each([false, true])("retries capacity only before handoff, exhausted=%s", async (exhausted) => {
    const prompt = {
      prompt: "original",
      _correlationId: "vt_waiting",
      source: { channel: "slack", accountId: "slack", chatId: "C123", threadId: "123.456" },
    };
    const message = makePromptMessage("ravi.session.child.prompt", prompt);
    const capacity = {
      lane: "interactive" as const,
      reason: "concurrency_limit" as const,
      active: 1,
      reserved: 0,
      max: 1,
      backgroundLimit: 0,
      queuePosition: null,
      occupants: [],
      largestConsumer: null,
    };
    let attempts = 0;
    const handlePrompt = mock(async (_name: string, received: unknown) => {
      expect(received).toEqual(prompt);
      attempts++;
      if (exhausted || attempts < 3) throw new RuntimeStartCapacityError(capacity);
    });
    const subscription = new RuntimePromptSubscription({
      isRunning: () => true,
      canAcceptPrompt: () => true,
      getStreamingSessionCount: () => 1,
      markConsumerReady: () => {},
      handlePrompt,
      startCapacityRetryDelaysMs: [1, 5],
    });
    await (subscription as any).dispatchPrompt("child", prompt, message);
    expect(handlePrompt).toHaveBeenCalledTimes(3);
    expect(message.ack).toHaveBeenCalledTimes(1);
    const retries = emitCalls.filter((call) => call.payload.type === "dispatch.start_retry");
    expect(retries.map((call) => call.payload.retryDelayMs)).toEqual([1, 5]);
    expect(retries.every((call) => call.payload.providerHandoff === false)).toBe(true);
    // Whoever waits on this turn without a chat (a voice call) finds its own delay by the id it sent.
    expect(retries.every((call) => call.payload._correlationId === "vt_waiting")).toBe(true);
    const rejected = emitCalls.filter((call) => call.payload.type === "dispatch.start_rejected");
    expect(rejected).toHaveLength(exhausted ? 1 : 0);
    expect(rejected.every((call) => call.payload._correlationId === "vt_waiting")).toBe(true);
    expect(listLocalInboxItems()).toHaveLength(exhausted ? 1 : 0);
    const notice = emitCalls.find((call) => call.topic === "ravi.session.child.response");
    if (exhausted) expect(notice?.payload.response).toContain("pedido foi salvo");
    else expect(notice).toBeUndefined();
    if (exhausted) {
      await (subscription as any).dispatchPrompt("child", prompt, message);
      expect(handlePrompt).toHaveBeenCalledTimes(3);
    }
  });

  it("a prompt without a correlation id emits retry and rejection events without one", async () => {
    const prompt = { prompt: "chat message" };
    const message = makePromptMessage("ravi.session.child.prompt", prompt);
    const handlePrompt = mock(async () => {
      throw new RuntimeStartCapacityError({
        lane: "interactive",
        reason: "concurrency_limit",
        active: 1,
        reserved: 0,
        max: 1,
        backgroundLimit: 0,
        queuePosition: null,
        occupants: [],
        largestConsumer: null,
      });
    });
    const subscription = new RuntimePromptSubscription({
      isRunning: () => true,
      canAcceptPrompt: () => true,
      getStreamingSessionCount: () => 1,
      markConsumerReady: () => {},
      handlePrompt,
      startCapacityRetryDelaysMs: [1],
    });
    await (subscription as any).dispatchPrompt("child", prompt, message);
    const events = emitCalls.filter(
      (call) => call.payload.type === "dispatch.start_retry" || call.payload.type === "dispatch.start_rejected",
    );
    expect(events.length).toBeGreaterThan(1);
    expect(events.every((call) => !("_correlationId" in call.payload))).toBe(true);
  });

  it("stops retrying a capacity refusal when the owner pauses before the next attempt", async () => {
    const prompt = { prompt: "queued" };
    const message = makePromptMessage("ravi.session.child.prompt", prompt);
    const handlePrompt = mock(async () => {
      applyWorkControl("child", "owner", "pause-during-retry", "!pause");
      throw new RuntimeStartCapacityError({
        lane: "interactive",
        reason: "concurrency_limit",
        active: 1,
        reserved: 0,
        max: 1,
        backgroundLimit: 0,
        queuePosition: null,
        occupants: [],
        largestConsumer: null,
      });
    });
    const subscription = new RuntimePromptSubscription({
      isRunning: () => true,
      canAcceptPrompt: () => true,
      getStreamingSessionCount: () => 1,
      markConsumerReady: () => {},
      handlePrompt,
      startCapacityRetryDelaysMs: [1, 1],
    });
    await (subscription as any).dispatchPrompt("child", prompt, message);
    expect(handlePrompt).toHaveBeenCalledTimes(1);
    expect(message.ack).toHaveBeenCalledTimes(1);
    expect(listLocalInboxItems()).toHaveLength(0);
    expect(emitCalls.some((c) => c.payload.type === "dispatch.start_retry")).toBeFalse();
    const pause = applyWorkControl("child", "owner", "status", "!paused");
    applyWorkControl("child", "owner", "release", `!resume ${pause.id}`);
    await (subscription as any).dispatchPrompt("child", prompt, message);
    expect(handlePrompt).toHaveBeenCalledTimes(1);
    expect(message.ack).toHaveBeenCalledTimes(2);
  });

  it("a pause during dispatch keeps the transport receipt through a lost ACK", async () => {
    const prompt = { prompt: "prepared" };
    const message = makePromptMessage("ravi.session.child.prompt", prompt);
    const handlePrompt = mock(async (_name: string, accepted: typeof prompt, receipt?: string) => {
      expect(accepted).toEqual(prompt);
      expect(receipt).toMatch(/^runtime-start:/);
      await Promise.resolve();
      applyWorkControl("child", "owner", "async-pause", "!pause");
      expect(holdPausedInput("child", { ...accepted, _workReceipt: receipt }, { admitted: true })).toBeTrue();
    });
    const subscription = new RuntimePromptSubscription({
      isRunning: () => true,
      canAcceptPrompt: () => true,
      getStreamingSessionCount: () => 1,
      markConsumerReady: () => {},
      handlePrompt,
    });
    await (subscription as any).dispatchPrompt("child", prompt, message);
    const pause = applyWorkControl("child", "owner", "inspect", "!paused");
    applyWorkControl("child", "owner", "resume", `!resume ${pause.id}`);
    await (subscription as any).dispatchPrompt("child", prompt, message);
    expect(handlePrompt).toHaveBeenCalledTimes(1);
    expect(message.ack).toHaveBeenCalledTimes(2);
  });

  it("never locally retries an ambiguous provider failure after admission", async () => {
    const message = makePromptMessage("ravi.session.child.prompt", { prompt: "original" });
    const handlePrompt = mock(async () => {
      throw new Error("provider transport failed after handoff");
    });
    const subscription = new RuntimePromptSubscription({
      isRunning: () => true,
      canAcceptPrompt: () => true,
      getStreamingSessionCount: () => 1,
      markConsumerReady: () => {},
      handlePrompt,
      startCapacityRetryDelaysMs: [1, 5],
    });
    await (subscription as any).dispatchPrompt("child", { prompt: "original" }, message);
    expect(handlePrompt).toHaveBeenCalledTimes(1);
    expect(emitCalls.filter((call) => call.payload.type === "dispatch.start_retry")).toHaveLength(0);
    expect(listLocalInboxItems()).toHaveLength(0);
  });

  // COR-N5 (Sonnet 80a90e0): the agent and first queue time of a paused input are local-only. A prompt from the
  // transport that claims them reaches dispatch without them: it cannot pick its own agent or deadline.
  it("drops a transport-supplied paused-input origin before dispatch", async () => {
    const message = makePromptMessage("ravi.session.worker.prompt", {
      prompt: "from transport",
      _workOriginal: { agentId: "other-agent", queuedAt: 1 },
      _workReceipt: "forged-receipt",
    });
    consumedMessages = [message];
    const seen: Array<Record<string, unknown>> = [];
    const handlePrompt = mock(async (...args: unknown[]) => {
      seen.push(args[1] as Record<string, unknown>);
    });
    const subscription = new RuntimePromptSubscription({
      isRunning: () => running,
      canAcceptPrompt: () => true,
      getStreamingSessionCount: () => 0,
      ensurePromptInfrastructure: ensureInfrastructureMock,
      markConsumerReady: () => {},
      handlePrompt,
    });
    subscription.subscribe();
    await waitUntil(() => message.ack.mock.calls.length === 1);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.prompt).toBe("from transport");
    expect("_workOriginal" in seen[0]!).toBeFalse();
    expect("_workReceipt" in seen[0]!).toBeFalse();
  });

  it("consumes task dispatch through assignment admission before any channel or runtime work", async () => {
    const message = makePromptMessage("ravi.session.worker.prompt", {
      prompt: "task",
      _taskAssignmentId: "assignment",
      taskBarrierTaskId: "task",
    });
    consumedMessages = [message];
    taskAdmission = async (session, prompt, handle) => {
      expect(session).toBe("worker");
      expect(prompt._taskAssignmentId).toBe("assignment");
      await handle({ ...prompt, prompt: "frozen task" });
      return true;
    };
    const handlePrompt = mock(async () => {});
    const subscription = new RuntimePromptSubscription({
      isRunning: () => running,
      canAcceptPrompt: () => true,
      getStreamingSessionCount: () => 0,
      ensurePromptInfrastructure: ensureInfrastructureMock,
      markConsumerReady: () => {},
      handlePrompt,
    });
    subscription.subscribe();
    await waitUntil(() => message.ack.mock.calls.length === 1);
    expect(handlePrompt).toHaveBeenCalledTimes(1);
    expect(handlePrompt).toHaveBeenCalledWith(
      "worker",
      {
        prompt: "frozen task",
        _taskAssignmentId: "assignment",
        taskBarrierTaskId: "task",
      },
      expect.stringMatching(/^runtime-start:/),
      undefined,
      expect.any(Function),
    );
    expect(message.nak).not.toHaveBeenCalled();
  });

  it("ACKs a duplicate task dispatch without executing it again", async () => {
    const message = makePromptMessage("ravi.session.worker.prompt", {
      prompt: "task",
      _taskAssignmentId: "assignment",
    });
    consumedMessages = [message];
    taskAdmission = async () => true;
    const handlePrompt = mock(async () => {});
    const subscription = new RuntimePromptSubscription({
      isRunning: () => running,
      canAcceptPrompt: () => true,
      getStreamingSessionCount: () => 0,
      ensurePromptInfrastructure: ensureInfrastructureMock,
      markConsumerReady: () => {},
      handlePrompt,
    });
    subscription.subscribe();
    await waitUntil(() => message.ack.mock.calls.length === 1);
    expect(handlePrompt).not.toHaveBeenCalled();
  });

  it("routes decision envelopes through durable admission and ACKs an already accepted duplicate without another turn", async () => {
    const message = makePromptMessage("ravi.session.dev.prompt", {
      prompt: "duplicate",
      _decisionDeliveryId: "decision:fixture:answer:2",
    });
    consumedMessages = [message];
    decisionAdmission = async (_session, prompt) => {
      expect(prompt._decisionDeliveryId).toBe("decision:fixture:answer:2");
      return true;
    };
    const handlePrompt = mock(async () => {});
    const subscription = new RuntimePromptSubscription({
      isRunning: () => running,
      canAcceptPrompt: () => true,
      getStreamingSessionCount: () => 0,
      ensurePromptInfrastructure: ensureInfrastructureMock,
      startCapacityRetryDelaysMs: [],
      markConsumerReady: () => {},
      handlePrompt,
    });
    subscription.subscribe();
    await waitUntil(() => message.ack.mock.calls.length === 1);
    expect(handlePrompt).not.toHaveBeenCalled();
    expect(message.nak).not.toHaveBeenCalled();
  });

  it.each([false, true])("gives the boot heartbeat a turn during buffered intake, lost=%s", async (lost) => {
    // Model synchronous per-message work on a virtual clock. Only the timer queue
    // can run the heartbeat, just as it would for an already buffered pull.
    let now = 1_000;
    const onOwnershipLost = mock(() => {});
    const coordinator = new RuntimeCrashRecoveryCoordinator({
      instanceId: "buffered-test",
      now: () => now,
      setInterval: (tick) => setInterval(tick, 1),
      onOwnershipLost,
    });
    const boot = coordinator.start();
    const handled: string[] = [];
    consumedMessages = Array.from({ length: 34 }, (_, i) =>
      makePromptMessage(`ravi.session.resume-${i}.prompt`, { prompt: "resume" }),
    );
    const subscription = new RuntimePromptSubscription({
      isRunning: () => running && !coordinator.ownershipFailure,
      canAcceptPrompt: () => coordinator.admitDelivery(),
      getStreamingSessionCount: () => 0,
      ensurePromptInfrastructure: ensureInfrastructureMock,
      markConsumerReady: () => {},
      handlePrompt: async (name) => {
        handled.push(name);
        now += 4_000;
        if (lost && handled.length === 1) {
          markRuntimeBootEpochGracefulStopped({ bootEpoch: boot.bootEpoch, stoppedAt: now });
        }
      },
    });
    try {
      subscription.subscribe();
      await waitUntil(
        () => !subscription.active && (coordinator.ownershipFailure !== null || handled.length === 34),
        4000,
      );
      if (lost) {
        expect(onOwnershipLost).toHaveBeenCalledTimes(1);
        expect(coordinator.ownershipFailure?.message).toContain("Lost crash recovery boot ownership");
        expect(coordinator.acceptingDeliveries).toBeFalse();
        expect(getRuntimeBootEpoch(boot.bootEpoch)?.status).toBe("graceful_stopped");
        expect(handled.length).toBeLessThan(34);
        expect(consumedMessages[handled.length]?.nak).toHaveBeenCalledTimes(1);
        expect(consumedMessages.slice(handled.length).every((msg) => !msg.ack.mock.calls.length)).toBeTrue();
      } else {
        expect(coordinator.ownershipFailure).toBeNull();
        expect(coordinator.boot?.lastHeartbeatAt).toBeGreaterThan(boot.startedAt);
        expect(handled).toEqual(consumedMessages.map((msg) => msg.subject.split(".")[2]));
        expect(consumedMessages.every((msg) => msg.ack.mock.calls.length === 1)).toBeTrue();
      }
    } finally {
      if (!coordinator.ownershipFailure) coordinator.stopGracefully("test complete");
    }
  });

  it.each([7, 8])("yields before message nine across pulls starting with %i messages", async (first) => {
    const seen: boolean[] = [];
    let fired = false;
    const messages = Array.from({ length: 9 }, () => {
      const m = makePromptMessage("ravi.session.work.prompt", { _workControl: true });
      m.ack = mock(() => {
        seen.push(fired);
      });
      return m;
    });
    fakeConsumer.consume.mockImplementationOnce(async () =>
      (async function* () {
        setTimeout(() => {
          fired = true;
        }, 0);
        yield* messages.slice(0, first);
      })(),
    );
    consumedMessages = messages.slice(first);
    const sub = subscriptionForLease(
      () => true,
      async () => {},
    );
    await (sub as any).run();
    expect(seen).toEqual([...Array(8).fill(false), true]);
  });

  it.each(["expiry", "rollback"])("fences a receipt wait and redelivers two inputs in order after %s", async (loss) => {
    const clock = leaseClock();
    const gate = deferredReceipt();
    receiptWait = gate.promise;
    const stale = mock(async () => {});
    const owner = subscriptionForLease(() => clock.coordinator.admitDelivery(), stale);
    const retries: FakePromptMessage[] = [];
    const source = { channel: "slack", accountId: "test", chatId: "D1", actorType: "contact" };
    const original = ["A", "B"].map((prompt, index) => {
      const msg = makePromptMessage("ravi.session.work.prompt", { prompt, source });
      msg.info = { stream: "SESSION_PROMPTS", streamSequence: index + 1, redeliveryCount: 1 };
      msg.nak = mock(() => {
        // Restore the clock between the two lane checks, before any tick.
        if (loss === "rollback") clock.set(clock.boot.lastHeartbeatAt);
        retries.push({ ...msg, info: { ...msg.info!, redeliveryCount: 2 }, ack: mock(() => {}) });
      });
      return msg;
    });
    consumedMessages = original;
    await (owner as any).run();
    running = true; // Only the test iterator ended. The host is still checking its lease.
    expect(emitCalls).toHaveLength(2);
    expect(stale).not.toHaveBeenCalled();
    clock.set(loss === "expiry" ? clock.boot.leaseExpiresAt : clock.boot.lastHeartbeatAt - 1);
    gate.release();
    await (owner as any).sessionDispatchTails.get("work");
    expect(retries).toHaveLength(2);
    expect(clock.lost).toHaveBeenCalledTimes(1);
    expect(clock.coordinator.acceptingDeliveries).toBeFalse();
    expect(stale).not.toHaveBeenCalled();
    expect(emitCalls.map((c) => c.payload.type)).toEqual([
      "prompt.received",
      "prompt.received",
      "dispatch.start_rejected",
      "dispatch.start_rejected",
    ]);
    for (const call of emitCalls.slice(2))
      expect(call.payload).toMatchObject({ reason: "ownership_lost", _source: source });
    for (const msg of original) {
      expect(msg.ack).not.toHaveBeenCalled();
      expect(msg.nak).toHaveBeenCalledTimes(1);
      expect(msg.nak).toHaveBeenCalledWith(5_000);
    }
    const next = leaseClock();
    running = true;
    consumedMessages = retries;
    const accepted: string[] = [];
    subscriptionForLease(
      () => next.coordinator.admitDelivery(),
      async (_, p) => {
        accepted.push(p.prompt);
      },
    ).subscribe();
    await waitUntil(() => retries.every((m) => m.ack.mock.calls.length === 1), 4000);
    expect(accepted).toEqual(["A", "B"]);
    next.coordinator.stopGracefully("done");
  });

  it.each(["note", "cron", "sourceless", "human"])(
    "preserves receipt suppression on ownership loss for %s",
    async (kind) => {
      const gate = deferredReceipt();
      const source = { channel: "slack", accountId: "test", chatId: "D1", sourceMessageId: "100.001" };
      const msg = makePromptMessage("ravi.session.work.prompt", {
        prompt: "A",
        source: kind === "sourceless" ? undefined : source,
        ...(kind === "note" ? { _skipTurn: true } : {}),
        ...(kind === "cron" || kind === "sourceless" ? { _cron: true, _jobId: "job", _cronRunId: "run" } : {}),
      });
      let owned = true;
      const stale = mock(async () => {});
      const owner = subscriptionForLease(() => owned, stale);
      consumedMessages = [msg];
      // A note has no receipt to stall, so block the lane itself.
      const previous = (owner as any).runInSessionLane("work", () => gate.promise);
      await (owner as any).run();
      owned = false;
      gate.release();
      await previous;
      await (owner as any).sessionDispatchTails.get("work");
      expect(stale).not.toHaveBeenCalled();
      expect(msg.ack).not.toHaveBeenCalled();
      expect(msg.nak.mock.calls).toEqual([[5_000]]);
      if (kind === "cron" || kind === "sourceless") {
        const id = emitCalls[0].payload.noticeReceiptId;
        expect(typeof id).toBe("string");
        expect(emitCalls[1].payload.noticeReceiptId).toBe(id);
      }
      const expected = kind === "sourceless" ? undefined : { ...source, suppressPresence: kind === "cron" };
      expect(emitCalls.map(({ payload }) => [payload.type, payload._source])).toEqual(
        kind === "note"
          ? []
          : [
              ["prompt.received", expected],
              ["dispatch.start_rejected", expected],
            ],
      );
    },
  );

  it("orders an intake NAK behind the earlier receipt and clears presence once even if its NAK fails", async () => {
    const clock = leaseClock();
    const gate = deferredReceipt();
    receiptWait = gate.promise;
    const stale = mock(async () => {});
    const order: string[] = [];
    const a = makePromptMessage("ravi.session.work.prompt", { prompt: "A" });
    const b = makePromptMessage("ravi.session.work.prompt", { prompt: "B" });
    a.nak = mock(() => {
      order.push("A");
      throw new Error("transport closed");
    });
    b.nak = mock(() => {
      order.push("B");
    });
    fakeConsumer.consume.mockImplementationOnce(async () =>
      (async function* () {
        yield a;
        clock.set(clock.boot.leaseExpiresAt);
        yield b;
      })(),
    );
    const owner = subscriptionForLease(() => clock.coordinator.admitDelivery(), stale);
    const pull = (owner as any).run();
    await waitUntil(() => clock.lost.mock.calls.length === 1, 4000);
    expect(order).toEqual(["A", "B"]);
    gate.release();
    await pull;
    expect(order).toEqual(["A", "B"]);
    expect(emitCalls.map((c) => c.payload.type)).toEqual(["prompt.received", "dispatch.start_rejected"]);
    expect(stale).not.toHaveBeenCalled();
    expect(a.ack).not.toHaveBeenCalled();
    expect(b.ack).not.toHaveBeenCalled();
  });

  it("returns queued and refused deliveries in order without waiting for a started handler", async () => {
    const gate = deferredReceipt();
    const clock = leaseClock();
    const order: string[] = [];
    const handled: string[] = [];
    const inputs = ["A", "B", "C"].map((prompt) => {
      const msg = makePromptMessage("ravi.session.work.prompt", { prompt });
      msg.nak = mock(() => order.push(prompt));
      return msg;
    });
    fakeConsumer.consume.mockImplementationOnce(async () =>
      (async function* () {
        yield inputs[0];
        await waitUntil(() => handled.length === 1);
        yield inputs[1];
        clock.set(clock.boot.leaseExpiresAt);
        yield inputs[2];
      })(),
    );
    const owner = subscriptionForLease(
      () => clock.coordinator.admitDelivery(),
      async (_, p) => {
        handled.push(p.prompt);
        await gate.promise;
      },
    );
    const pull = (owner as any).run();
    try {
      await waitUntil(() => order.length === 2, 1500);
      expect(order).toEqual(["B", "C"]);
      expect(handled).toEqual(["A"]);
      expect(inputs[0].ack).not.toHaveBeenCalled();
      expect(inputs[0].nak).not.toHaveBeenCalled();
    } finally {
      gate.release();
      await pull;
      await (owner as any).sessionDispatchTails.get("work");
    }
    expect(inputs[0].ack).toHaveBeenCalledTimes(1);
    expect(order).toEqual(["B", "C"]);
    expect(emitCalls.map((c) => c.payload.type)).toEqual([
      "prompt.received",
      "prompt.received",
      "dispatch.start_rejected",
    ]);
  });

  it("returns the stopped pull behind an earlier receipt with a live lease", async () => {
    const gate = deferredReceipt();
    receiptWait = gate.promise;
    const clock = leaseClock();
    const order: string[] = [];
    const a = makePromptMessage("ravi.session.work.prompt", { prompt: "A" });
    const b = makePromptMessage("ravi.session.work.prompt", { prompt: "B" });
    a.nak = mock(() => order.push("A"));
    b.nak = mock(() => order.push("B"));
    fakeConsumer.consume.mockImplementationOnce(async () =>
      (async function* () {
        yield a;
        running = false;
        yield b;
      })(),
    );
    const stale = mock(async () => {});
    const owner = subscriptionForLease(() => running && clock.coordinator.admitDelivery(), stale);
    const pull = (owner as any).run();
    await waitUntil(() => !running);
    expect(order).toEqual(["A", "B"]);
    gate.release();
    await pull;
    expect(order).toEqual(["A", "B"]);
    for (const message of [a, b]) {
      expect(message.nak.mock.calls).toEqual([[5_000]]);
      expect(message.ack).not.toHaveBeenCalled();
    }
    expect(emitCalls.map(({ payload }) => payload.type)).toEqual(["prompt.received", "dispatch.start_rejected"]);
    expect(emitCalls[1].payload.reason).toBe("host_stopping");
    expect(stale).not.toHaveBeenCalled();
    expect(clock.coordinator.acceptingDeliveries).toBeTrue();
    clock.coordinator.stopGracefully("done");
  });

  it.each([5, 17])("renews the boot when one receipt releases %i lanes of seven together", async (count) => {
    const gate = deferredReceipt();
    receiptWait = gate.promise;
    let now = 100_000;
    const lost = mock(() => {});
    const coordinator = new RuntimeCrashRecoveryCoordinator({
      instanceId: "shared-receipt",
      now: () => now,
      setInterval: (tick) => setInterval(tick, 1),
      onOwnershipLost: lost,
    });
    const boot = coordinator.start();
    try {
      const lanes = Array.from({ length: count }, (_, n) => `lane-${n}`);
      const handled = new Map<string, string[]>();
      consumedMessages = lanes.flatMap((lane) =>
        Array.from({ length: 7 }, (_, i) => makePromptMessage(`ravi.session.${lane}.prompt`, { prompt: String(i) })),
      );
      const owner = subscriptionForLease(
        () => running && coordinator.admitDelivery(),
        async (name, prompt) => {
          handled.set(name, [...(handled.get(name) ?? []), prompt.prompt]);
          now += 4_000;
        },
      );
      await (owner as any).run();
      running = true; // The fake pull has ended, but the host remains live.
      expect(handled.size).toBe(0);
      gate.release();
      await Promise.all([...(owner as any).sessionDispatchTails.values()]);
      expect(lost).not.toHaveBeenCalled();
      expect(coordinator.boot?.lastHeartbeatAt).toBeGreaterThan(boot.lastHeartbeatAt);
      for (const lane of lanes) expect(handled.get(lane)).toEqual(["0", "1", "2", "3", "4", "5", "6"]);
      expect(consumedMessages.every((m) => m.ack.mock.calls.length === 1 && !m.nak.mock.calls.length)).toBeTrue();
    } finally {
      gate.release();
      if (!coordinator.ownershipFailure) coordinator.stopGracefully("done");
    }
  });

  it("yields during a blocked same-session backlog even after the pull is over", async () => {
    const gate = deferredReceipt();
    let fired = false;
    const seen: boolean[] = [];
    consumedMessages = Array.from({ length: 18 }, (_, i) =>
      makePromptMessage("ravi.session.work.prompt", { prompt: String(i) }),
    );
    const sub = subscriptionForLease(
      () => true,
      async (_, p) => {
        if (p.prompt === "0") await gate.promise;
        seen.push(fired);
      },
    );
    await (sub as any).run();
    setTimeout(() => {
      fired = true;
    }, 0);
    gate.release();
    await (sub as any).sessionDispatchTails.get("work");
    expect(seen).toHaveLength(18);
    expect(seen.indexOf(true)).toBe(8);
  });

  it.each(["small", "full", "later"])(
    "releases B while A is occupied without duplicating queued claims, %s",
    async (mode) => {
      const size = mode === "small" ? 10 : 100;
      const hold = (name: string) => {
        const key = "agent:main:" + name;
        getOrCreateSession(key, "main", "/tmp", { name });
        const pause = applyWorkControl(key, "owner", "pause-" + name, "!pause");
        for (let i = 0; i < (name === "a" ? size : 10); i++) {
          const prompt = name + i;
          expect(holdPausedInput(key, { prompt }, { admitted: true, receipt: prompt })).toBeTrue();
        }
        applyWorkControl(key, "owner", "resume-" + name, `!resume ${pause.id}`);
      };
      const gate = deferredReceipt();
      const clock = leaseClock();
      const handled: string[] = [];
      const owner = subscriptionForLease(
        () => running && clock.coordinator.admitDelivery(),
        async (_, p) => {
          handled.push(p.prompt);
        },
      );
      const sub = owner as any;
      const block = sub.runInSessionLane("a", () => gate.promise);
      const enqueue = spyOn(sub, "runInSessionLane");
      hold("a");
      if (mode !== "later") hold("b");
      const passes = [sub.drainReleased()];
      if (mode === "later") hold("b");
      passes.push(sub.drainReleased(), sub.drainReleased());
      try {
        await waitUntil(() => handled.length === 10, 1500);
        expect(handled).toEqual(Array.from({ length: 10 }, (_, i) => "b" + i));
        expect(enqueue.mock.calls.filter(([name]) => name === "a").length).toBe(1);
        expect(getDb().query("SELECT state FROM work_pause_inputs WHERE session_key='agent:main:a'").all()).toEqual(
          Array(size).fill({ state: "waiting" }),
        );
      } finally {
        gate.release();
        await block;
        await Promise.all(passes);
        await sub.drainReleased();
        clock.coordinator.stopGracefully("done");
      }
      expect(handled).toEqual(
        ["b", "a"].flatMap((name) => Array.from({ length: name === "a" ? size : 10 }, (_, i) => name + i)),
      );
    },
  );

  it("reaches release 101 behind a full page of capacity refusals", async () => {
    const key = "agent:main:backlog";
    getOrCreateSession(key, "main", "/tmp", { name: "backlog" });
    const pause = applyWorkControl(key, "owner", "stop-101", "!pause");
    for (let i = 0; i <= 100; i++) {
      expect(holdPausedInput(key, { prompt: String(i) }, { admitted: true })).toBeTrue();
    }
    applyWorkControl(key, "owner", "release-101", `!resume ${pause.id}`);
    const accepted: string[] = [];
    let full = true;
    const sub = subscriptionForLease(
      () => true,
      async (_, prompt) => {
        if (full && prompt.prompt !== "100")
          throw new RuntimeStartCapacityError({
            lane: "background",
            reason: "interactive_reserved_capacity",
            active: 1,
            reserved: 0,
            max: 2,
            backgroundLimit: 1,
            queuePosition: null,
            occupants: [],
            largestConsumer: null,
          });
        accepted.push(prompt.prompt);
      },
    );
    await sub["drainReleased"]();
    expect(accepted).toEqual([]);
    await sub["drainReleased"]();
    expect(accepted).toEqual(["100"]);
    // Refuse exactly the remaining page. With no item beyond the cursor,
    // the next pass must wrap around, still respecting a busy lane.
    await sub["drainReleased"]();
    expect(sub["releaseCursor"].position).toBeGreaterThan(0);
    full = false;
    // At the wrap, 51 ready rows compete with 100 busy rows. Without
    // skipping the busy lane during selection only 50 fit on the page.
    const ready = "agent:main:ready";
    getOrCreateSession(ready, "main", "/tmp", { name: "ready" });
    const paused = applyWorkControl(ready, "owner", "stop-ready", "!pause");
    const prompts = Array.from({ length: 51 }, (_, i) => "ready-" + i);
    for (const prompt of prompts) expect(holdPausedInput(ready, { prompt }, { admitted: true })).toBeTrue();
    applyWorkControl(ready, "owner", "release-ready", `!resume ${paused.id}`);
    sub["scheduledReleaseLanes"].add("backlog");
    await sub["drainReleased"]();
    expect(accepted).toEqual(["100", ...prompts]);
    expect(sub["releaseCursor"].position).toBe(0);
    sub["scheduledReleaseLanes"].delete("backlog");
    await sub["drainReleased"]();
    expect(accepted).toEqual(["100", ...prompts, ...Array.from({ length: 100 }, (_, i) => String(i))]);
  });

  it("rechecks ownership after the shared dispatch timer before claiming release nine", async () => {
    const clock = leaseClock();
    const accepted: string[] = [];
    const owner = subscriptionForLease(
      () => running && clock.coordinator.admitDelivery(),
      async (name) => {
        accepted.push(name);
      },
    );
    for (let i = 0; i < 12; i++) {
      const name = "held-" + i;
      const key = "agent:main:" + name;
      getOrCreateSession(key, "main", "/tmp", { name });
      const pause = applyWorkControl(key, "owner", "pause-" + name, "!pause");
      holdPausedInput(key, { prompt: name }, { admitted: true, receipt: name });
      applyWorkControl(key, "owner", "resume-" + name, `!resume ${pause.id}`);
    }
    const admission = spyOn(clock.coordinator, "admitDelivery");
    // Register before the lanes schedule their shared timer. The first eight
    // claims can run in microtasks, then the deadline wins the first yield.
    setTimeout(() => clock.set(clock.boot.leaseExpiresAt), 0);
    await (owner as any).drainReleased();
    expect(accepted).toHaveLength(8);
    expect(admission).toHaveBeenCalledTimes(17); // eight pre/post pairs, then a single refusal
    expect(clock.lost).toHaveBeenCalledTimes(1);
    expect(getDb().query("SELECT state FROM work_pause_inputs WHERE state!='accepted'").all()).toEqual(
      Array(4).fill({ state: "waiting" }),
    );
  });

  it.each(["admitted", "pending", "stopped"])(
    "claims released work only in a live lane, state=%s",
    async (stateAtWait) => {
      const admitted = stateAtWait === "admitted";
      const key = "agent:main:work";
      getOrCreateSession(key, "main", "/tmp", { name: "work" });
      const pause = applyWorkControl(key, "owner", "pause", "!pause");
      expect(holdPausedInput(key, { prompt: "held" }, { admitted, receipt: "held" })).toBeTrue();
      applyWorkControl(key, "owner", "resume", `!resume ${pause.id}`);
      const state = () => getDb().query("SELECT state FROM work_pause_inputs").all();
      const clock = leaseClock();
      const gate = deferredReceipt();
      const handled: string[] = [];
      const owner = subscriptionForLease(
        () => clock.coordinator.admitDelivery(),
        async (_, p) => {
          handled.push(p.prompt);
          if (p.prompt === "first") await gate.promise;
        },
      );
      consumedMessages = [makePromptMessage("ravi.session.work.prompt", { prompt: "first" })];
      owner.subscribe();
      await waitUntil(() => !owner.active && handled.length === 1, 4000);
      // The fake pull stops at end-of-window. Keep the host live for the drain.
      running = true;
      const drain = (owner as any).drainReleased();
      expect(state()).toEqual([{ state: "waiting" }]);
      if (stateAtWait === "stopped") running = false;
      else clock.set(clock.boot.leaseExpiresAt);
      gate.release();
      await drain;
      if (stateAtWait === "stopped") {
        expect(clock.coordinator.acceptingDeliveries).toBeTrue();
        clock.coordinator.stopGracefully("done");
        running = true;
      } else expect(clock.lost).toHaveBeenCalledTimes(1);
      expect(handled).toEqual(["first"]);
      expect(state()).toEqual([{ state: "waiting" }]);
      const next = leaseClock();
      const successor = subscriptionForLease(
        () => next.coordinator.admitDelivery(),
        async (_, p) => {
          handled.push(p.prompt);
        },
      );
      await Promise.all([(successor as any).drainReleased(), (successor as any).drainReleased()]);
      expect(handled).toEqual(["first", "held"]);
      expect(state()).toEqual([{ state: "accepted" }]);
      next.coordinator.stopGracefully("done");
    },
  );

  it("aborts the pull loop when SESSION_PROMPTS resources disappear", async () => {
    const subscription = new RuntimePromptSubscription({
      isRunning: () => running,
      canAcceptPrompt: () => true,
      getStreamingSessionCount: () => 0,
      ensurePromptInfrastructure: ensureInfrastructureMock,
      startCapacityRetryDelaysMs: [],
      markConsumerReady: mock(() => {}),
      handlePrompt: mock(async () => {}),
    });

    subscription.subscribe();

    await waitUntil(() => consumeCalls.length === 1 && !subscription.active);

    expect(ensureInfrastructureMock).toHaveBeenCalledWith({ force: true });
    expect(fakeJetStream.consumers.get).toHaveBeenCalledWith("SESSION_PROMPTS", "ravi-prompts");
    expect(consumeCalls[0]).toMatchObject({
      expires: 2000,
      abort_on_missing_resource: true,
    });
  });

  it("ACKs a prompt only after the intake fence and dispatch both accept it", async () => {
    const message = makePromptMessage("ravi.session.dev.prompt", { prompt: "continue" });
    consumedMessages = [message];
    const canAcceptPrompt = mock(() => true);
    const callOrder: string[] = [];
    message.ack = mock(() => callOrder.push("ack"));
    const handlePrompt = mock(async () => {
      callOrder.push("dispatch");
    });
    const subscription = new RuntimePromptSubscription({
      isRunning: () => running,
      canAcceptPrompt,
      getStreamingSessionCount: () => 0,
      ensurePromptInfrastructure: ensureInfrastructureMock,
      startCapacityRetryDelaysMs: [],
      markConsumerReady: mock(() => {}),
      handlePrompt,
    });

    subscription.subscribe();
    await waitUntil(() => message.ack.mock.calls.length === 1);

    expect(canAcceptPrompt).toHaveBeenCalledWith("dev");
    expect(message.ack).toHaveBeenCalledTimes(1);
    expect(message.nak).not.toHaveBeenCalled();
    expect(handlePrompt).toHaveBeenCalledWith(
      "dev",
      {
        prompt: "continue",
      },
      expect.stringMatching(/^runtime-start:/),
      undefined,
      expect.any(Function),
    );
    expect(callOrder).toEqual(["dispatch", "ack"]);
    expect(subscription.promptsReceived).toBe(1);
  });

  it("ACKs a skip-turn prompt without emitting presence-bearing prompt.received", async () => {
    const note = makePromptMessage("ravi.session.dev.prompt", { prompt: "anota", _skipTurn: true });
    const normal = makePromptMessage("ravi.session.dev.prompt", { prompt: "continua" });
    consumedMessages = [note, normal];
    const handlePrompt = mock(async () => {});
    const subscription = new RuntimePromptSubscription({
      isRunning: () => running,
      canAcceptPrompt: () => true,
      getStreamingSessionCount: () => 0,
      ensurePromptInfrastructure: ensureInfrastructureMock,
      startCapacityRetryDelaysMs: [],
      markConsumerReady: mock(() => {}),
      handlePrompt,
    });

    subscription.subscribe();
    await waitUntil(() => normal.ack.mock.calls.length === 1 && emitCalls.length > 0);

    expect(note.ack).toHaveBeenCalledTimes(1);
    expect(handlePrompt).toHaveBeenCalledWith(
      "dev",
      {
        prompt: "anota",
        _skipTurn: true,
      },
      expect.stringMatching(/^runtime-start:/),
      undefined,
      expect.any(Function),
    );
    expect(subscription.promptsReceived).toBe(2);
    expect(
      emitCalls.filter((call) => call.topic === "ravi.session.dev.runtime").map((call) => call.payload.prompt),
    ).toEqual(["continua"]);
  });

  it("delays redelivery without ACKing or counting a prompt when dispatch fails", async () => {
    const message = makePromptMessage("ravi.session.dev.prompt", { prompt: "retry me" });
    consumedMessages = [message];
    const handlePrompt = mock(async () => {
      throw new Error("dispatch failed");
    });
    const subscription = new RuntimePromptSubscription({
      isRunning: () => running,
      canAcceptPrompt: () => true,
      getStreamingSessionCount: () => 0,
      ensurePromptInfrastructure: ensureInfrastructureMock,
      startCapacityRetryDelaysMs: [],
      markConsumerReady: mock(() => {}),
      handlePrompt,
    });

    subscription.subscribe();
    await waitUntil(() => message.nak.mock.calls.length === 1);

    expect(handlePrompt).toHaveBeenCalledTimes(1);
    expect(message.nak).toHaveBeenCalledWith(5_000);
    expect(message.ack).not.toHaveBeenCalled();
    expect(subscription.promptsReceived).toBe(0);
  });

  it("does not let a blocked background session stall prompts for another session", async () => {
    const background = makePromptMessage("ravi.session.obs:blocked.prompt", { prompt: "background" });
    const interactive = makePromptMessage("ravi.session.main.prompt", { prompt: "interactive" });
    consumedMessages = [background, interactive];

    let releaseBackground!: () => void;
    const backgroundAccepted = new Promise<void>((resolve) => {
      releaseBackground = resolve;
    });
    const handlePrompt = mock(async (sessionName: string) => {
      if (sessionName === "obs:blocked") {
        await backgroundAccepted;
      }
    });
    const subscription = new RuntimePromptSubscription({
      isRunning: () => running,
      canAcceptPrompt: () => true,
      getStreamingSessionCount: () => 0,
      ensurePromptInfrastructure: ensureInfrastructureMock,
      startCapacityRetryDelaysMs: [],
      markConsumerReady: mock(() => {}),
      handlePrompt,
    });

    subscription.subscribe();
    const interactiveBypassedBlockedBackground = await waitUntil(() => interactive.ack.mock.calls.length === 1, 100)
      .then(() => true)
      .catch(() => false);

    releaseBackground();
    await waitUntil(() => background.ack.mock.calls.length === 1 && interactive.ack.mock.calls.length === 1);

    expect(interactiveBypassedBlockedBackground).toBe(true);
    expect(handlePrompt).toHaveBeenCalledWith(
      "main",
      {
        prompt: "interactive",
      },
      expect.stringMatching(/^runtime-start:/),
      undefined,
      expect.any(Function),
    );
    expect(background.nak).not.toHaveBeenCalled();
    expect(interactive.nak).not.toHaveBeenCalled();
  });

  it.each([false, true])("preserves order behind blocked dispatch and rechecks ownership, lost=%s", async (lost) => {
    let owned = true;
    const first = makePromptMessage("ravi.session.main.prompt", { prompt: "first" });
    const second = makePromptMessage("ravi.session.main.prompt", { prompt: "second" });
    consumedMessages = [first, second];

    let releaseFirst!: () => void;
    const firstAccepted = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const handledPrompts: string[] = [];
    const handlePrompt = mock(async (_sessionName: string, prompt: { prompt: string }) => {
      handledPrompts.push(prompt.prompt);
      if (prompt.prompt === "first") {
        await firstAccepted;
      }
    });
    const subscription = new RuntimePromptSubscription({
      isRunning: () => running,
      canAcceptPrompt: () => owned,
      getStreamingSessionCount: () => 0,
      ensurePromptInfrastructure: ensureInfrastructureMock,
      startCapacityRetryDelaysMs: [],
      markConsumerReady: mock(() => {}),
      handlePrompt,
    });

    subscription.subscribe();
    await waitUntil(() => handledPrompts.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(handledPrompts).toEqual(["first"]);
    expect(second.ack).not.toHaveBeenCalled();

    owned = !lost;
    releaseFirst();
    if (lost) {
      await waitUntil(() => first.ack.mock.calls.length === 1 && second.nak.mock.calls.length === 1);
      expect(second.ack).not.toHaveBeenCalled();
      expect(handledPrompts).toEqual(["first"]);
      return;
    }
    await waitUntil(() => first.ack.mock.calls.length === 1 && second.ack.mock.calls.length === 1);

    expect(handledPrompts).toEqual(["first", "second"]);
  });

  it("renews the JetStream ACK deadline while dispatcher admission is pending", async () => {
    const message = makePromptMessage("ravi.session.obs:blocked.prompt", { prompt: "background" });
    consumedMessages = [message];

    let acceptPrompt!: () => void;
    const accepted = new Promise<void>((resolve) => {
      acceptPrompt = resolve;
    });
    const subscription = new RuntimePromptSubscription({
      isRunning: () => running,
      canAcceptPrompt: () => true,
      getStreamingSessionCount: () => 0,
      ensurePromptInfrastructure: ensureInfrastructureMock,
      startCapacityRetryDelaysMs: [],
      promptAckProgressIntervalMs: 5,
      markConsumerReady: mock(() => {}),
      handlePrompt: async () => accepted,
    });

    subscription.subscribe();
    await waitUntil(() => message.working.mock.calls.length > 0);

    expect(message.ack).not.toHaveBeenCalled();
    acceptPrompt();
    await waitUntil(() => message.ack.mock.calls.length === 1);
    const renewalsAfterAck = message.working.mock.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 15));

    expect(message.working).toHaveBeenCalledTimes(renewalsAfterAck);
  });

  it("emits receipt immediately even behind a blocked dispatch in the same session", async () => {
    const first = makePromptMessage("ravi.session.main.prompt", { prompt: "first" });
    const second = makePromptMessage("ravi.session.main.prompt", {
      prompt: "second",
      source: { channel: "slack", accountId: "test", chatId: "C1", actorType: "contact" },
    });
    consumedMessages = [first, second];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const handled: string[] = [];
    const subscription = new RuntimePromptSubscription({
      isRunning: () => running,
      canAcceptPrompt: () => true,
      getStreamingSessionCount: () => 12,
      ensurePromptInfrastructure: ensureInfrastructureMock,
      startCapacityRetryDelaysMs: [],
      markConsumerReady: () => {},
      handlePrompt: async (_name, prompt) => {
        handled.push(prompt.prompt);
        if (prompt.prompt === "first") await gate;
      },
    });
    subscription.subscribe();
    try {
      await waitUntil(() => emitCalls.filter((c) => c.payload.type === "prompt.received").length === 2);
      expect(second.ack).not.toHaveBeenCalled();
      expect(handled).not.toContain("second");
      expect(emitCalls.find((c) => c.payload.prompt === "second")?.payload._source).toMatchObject({
        channel: "slack",
        chatId: "C1",
        suppressPresence: false,
      });
    } finally {
      release();
      await waitUntil(() => second.ack.mock.calls.length === 1);
    }
  });

  it("refuses immediately, clears presence, saves complete requests in inbox before ACK and deduplicates redelivery", async () => {
    const source = { channel: "slack", accountId: "test", chatId: "C1", actorType: "contact" };
    const first = makePromptMessage("ravi.session.main.prompt", { prompt: "first", source });
    const second = makePromptMessage("ravi.session.main.prompt", { prompt: "second", source });
    first.info = { stream: "SESSION_PROMPTS", streamSequence: 101, redeliveryCount: 1 };
    second.info = { stream: "SESSION_PROMPTS", streamSequence: 102, redeliveryCount: 1 };
    const other = makePromptMessage("ravi.session.other.prompt", { prompt: "other" });
    consumedMessages = [first, second, other];
    let saturated = true;
    const executed: string[] = [];
    const subscription = new RuntimePromptSubscription({
      isRunning: () => running,
      canAcceptPrompt: () => true,
      getStreamingSessionCount: () => 1,
      ensurePromptInfrastructure: ensureInfrastructureMock,
      startCapacityRetryDelaysMs: [],
      markConsumerReady: () => {},
      handlePrompt: async (name, prompt) => {
        if (saturated && name === "main")
          throw new RuntimeStartCapacityError({
            lane: "interactive",
            reason: "concurrency_limit",
            active: 1,
            reserved: 0,
            max: 1,
            backgroundLimit: 1,
            queuePosition: null,
            occupants: [{ sessionName: "private-session", agentId: "private-agent", state: "running", inactiveMs: 5 }],
            largestConsumer: { agentId: "private-agent", slots: 1 },
          });
        executed.push(prompt.prompt);
      },
    });
    subscription.subscribe();
    await waitUntil(
      () =>
        first.ack.mock.calls.length === 1 && second.ack.mock.calls.length === 1 && other.ack.mock.calls.length === 1,
    );
    expect(first.nak).not.toHaveBeenCalled();
    expect(second.nak).not.toHaveBeenCalled();
    const items = listLocalInboxItems({ sourceDomain: "system" });
    expect(items).toHaveLength(2);
    expect(items.map((item) => (item.metadata.prompt as { prompt: string }).prompt).sort()).toEqual([
      "first",
      "second",
    ]);
    expect(executed).toEqual(["other"]);
    const mainEvents = emitCalls.filter((c) => c.topic === "ravi.session.main.runtime");
    expect(mainEvents[0]?.payload.type).toBe("prompt.received");
    expect(mainEvents.find((c) => c.payload.type === "dispatch.start_rejected")?.payload).toMatchObject({
      receipt: expect.stringContaining("inbox_item"),
      retainedBy: "inbox",
      recovery: "auto_resume_saved_envelope",
    });
    const notice = emitCalls.find((c) => c.topic === "ravi.session.main.response");
    expect(notice?.payload.response).toContain("inbox_item");
    expect(notice?.payload.response).not.toContain("private-agent");
    expect(notice?.payload.response).not.toContain("private-session");

    // Reopen SQLite: the receipt cannot depend on process-local dedupe state.
    closeSessionStore();
    closeRouterDb();
    saturated = false;
    first.info.redeliveryCount = second.info.redeliveryCount = 2;
    consumedMessages = [second, first];
    running = true;
    subscription.subscribe();
    await waitUntil(() => first.ack.mock.calls.length === 2 && second.ack.mock.calls.length === 2);
    expect(executed).toEqual(["other"]);
    expect(listLocalInboxItems({ sourceDomain: "system" })).toHaveLength(2);
    expect(emitCalls.filter((c) => c.topic === "ravi.session.main.response")).toHaveLength(2);

    // An explicit replay publishes a new transport delivery; old redeliveries stay fenced.
    const resumed = makePromptMessage("ravi.session.main.prompt", { prompt: "first", source });
    resumed.info = { stream: "SESSION_PROMPTS", streamSequence: 103, redeliveryCount: 1 };
    consumedMessages = [resumed];
    running = true;
    subscription.subscribe();
    await waitUntil(() => resumed.ack.mock.calls.length === 1);
    expect(executed).toEqual(["other", "first"]);
  });

  it("resumes saved refusals once capacity frees up: one attempt per pass, in order, through live admission", async () => {
    const source = { channel: "slack", accountId: "test", chatId: "C1", actorType: "contact" };
    let saturated = true;
    let attempts = 0;
    const executed: string[] = [];
    const admitted: string[] = [];
    taskAdmission = async (_session, prompt, handle) => {
      if (prompt.prompt !== "task") return false;
      admitted.push(String(prompt.prompt));
      await handle(prompt);
      return true;
    };
    const subscription = new RuntimePromptSubscription({
      isRunning: () => true,
      canAcceptPrompt: () => true,
      getStreamingSessionCount: () => 1,
      markConsumerReady: () => {},
      startCapacityRetryDelaysMs: [1, 5],
      retainedStartResumeIntervalMs: 0,
      handlePrompt: async (_name, prompt) => {
        attempts++;
        if (saturated)
          throw new RuntimeStartCapacityError({
            lane: "interactive",
            reason: "concurrency_limit",
            active: 1,
            reserved: 0,
            max: 1,
            backgroundLimit: 1,
            queuePosition: null,
            occupants: [],
            largestConsumer: null,
          });
        executed.push(prompt.prompt);
      },
    });
    for (const [seq, text] of [
      [201, "first"],
      [202, "task"],
    ] as const) {
      const message = makePromptMessage("ravi.session.main.prompt", { prompt: text, source });
      message.info = { stream: "SESSION_PROMPTS", streamSequence: seq, redeliveryCount: 1 };
      await (subscription as any).dispatchPrompt("main", { prompt: text, source }, message);
    }
    expect(listLocalInboxItems({ sourceDomain: "system" })).toHaveLength(2);

    // Still full: a resume pass tries the oldest once, with no local retry loop, and keeps both saved.
    attempts = 0;
    const deferred = await subscription.resumeRetainedStarts();
    expect(deferred.map((d) => d.outcome)).toEqual(["deferred"]);
    expect(attempts).toBe(1);
    expect(listLocalInboxItems({ sourceDomain: "system" })).toHaveLength(2);

    saturated = false;
    const resumed = await subscription.resumeRetainedStarts();
    expect(resumed.map((d) => d.outcome)).toEqual(["resumed", "resumed"]);
    expect(executed).toEqual(["first", "task"]);
    // Admission ran at live intake (refused) and again on resume: the same owner gates both.
    expect(admitted).toEqual(["task", "task"]);
    expect(listLocalInboxItems({ sourceDomain: "system" })).toHaveLength(0);
    expect(await subscription.resumeRetainedStarts()).toEqual([]);
    expect(executed).toEqual(["first", "task"]);
  });

  it("admits a blocked-wait reminder once through the real chain: capacity refusal, resume, restart and replay", async () => {
    const requestId = "wb-thread";
    getOrCreateSession("main", "main", "/tmp/ravi", { name: "main" });
    getOrCreateSession("wb-child", "main", "/tmp/ravi", { name: "wb-child" });
    const episodeAt = 1700000000000;
    const reminder = (n: number) => ({
      prompt: `[System] Inform: lembrete ${n}`,
      source: { channel: "slack", accountId: "test", chatId: "C1", actorType: "contact" },
      _turnOrigin: buildChannelTurnOrigin("session.return", { type: "agent", id: "main" }, "ctx_observed_turn"),
      _threadWaitBlocked: {
        eventId: `thread-wait-blocked:${requestId}:t-failed:${episodeAt}:ci:filipexyz/ravi#1:${n}`,
        requestId,
        parentSessionKey: "main",
      },
    });
    // The producer records each emission before it publishes.
    const emit = (n: number) =>
      recordThreadWaitBlockedEmission({
        eventId: reminder(n)._threadWaitBlocked.eventId,
        requestId,
        parentSessionKey: "main",
      });
    emit(2);
    let saturated = true;
    const executed: string[] = [];
    const create = () =>
      new RuntimePromptSubscription({
        isRunning: () => true,
        canAcceptPrompt: () => true,
        getStreamingSessionCount: () => 1,
        markConsumerReady: () => {},
        startCapacityRetryDelaysMs: [],
        retainedStartResumeIntervalMs: 0,
        handlePrompt: async (_name, prompt) => {
          if (saturated)
            throw new RuntimeStartCapacityError({
              lane: "interactive",
              reason: "concurrency_limit",
              active: 1,
              reserved: 0,
              max: 1,
              backgroundLimit: 1,
              queuePosition: null,
              occupants: [],
              largestConsumer: null,
            });
          executed.push(prompt.prompt);
        },
      });
    const deliver = async (subscription: InstanceType<typeof RuntimePromptSubscription>, n: number, seq: number) => {
      const message = makePromptMessage("ravi.session.main.prompt", reminder(n));
      message.info = { stream: "SESSION_PROMPTS", streamSequence: seq, redeliveryCount: 1 };
      await (subscription as any).dispatchPrompt("main", reminder(n), message);
    };
    const receipts = () => getDb().prepare("SELECT status FROM thread_wait_blocked_emissions").all();

    // Capacity refuses: the reminder is saved and still not admitted; nothing ran.
    let subscription = create();
    await deliver(subscription, 2, 301);
    expect(executed).toEqual([]);
    expect(receipts()).toEqual([{ status: "emitted" }]);
    expect(listLocalInboxItems({ sourceDomain: "system" })).toHaveLength(1);

    // The daemon restarts with the reminder still saved: a new subscription resumes it once capacity returns.
    subscription = create();
    saturated = false;
    expect((await subscription.resumeRetainedStarts()).map((d) => d.outcome)).toEqual(["resumed"]);
    expect(executed).toEqual(["[System] Inform: lembrete 2"]);
    expect(receipts()).toEqual([{ status: "admitted" }]);

    // The publisher resumed it after its lease (a second publication, same id), and a new subscription replays it.
    await deliver(subscription, 2, 302);
    await deliver(create(), 2, 303);
    expect(executed).toEqual(["[System] Inform: lembrete 2"]);

    // The next reminder of the episode is its own delivery.
    emit(3);
    await deliver(subscription, 3, 304);
    expect(executed).toEqual(["[System] Inform: lembrete 2", "[System] Inform: lembrete 3"]);
    expect(receipts()).toEqual([{ status: "admitted" }, { status: "admitted" }]);
  });

  it("keeps a saturated bootstrap ahead of a live supplement across retries, restart and redelivery", async () => {
    const h = bootstrapHarness();
    await h.deliver(h.root, 1);
    expect(h.attempts).toEqual(["root", "root", "root"]);
    // A free slot before the next timer tick used to let the supplement start the child alone.
    h.full = false;
    await h.deliver(h.follow, 2);
    expect(h.executed).toEqual([]);
    expect(listLocalInboxItems()).toHaveLength(2);
    closeSessionStore();
    closeRouterDb();
    h.restart();
    h.full = true;
    await h.subscription.resumeRetainedStarts();
    expect(h.executed).toEqual([]);
    expect(h.attempts.at(-1)).toBe("root");
    h.full = false;
    await Promise.all([h.subscription.resumeRetainedStarts(), h.subscription.resumeRetainedStarts()]);
    await h.deliver(h.root, 1);
    await h.deliver(h.root, 3);
    await h.deliver(h.follow, 2);
    await h.subscription.resumeRetainedStarts();
    expect(h.executed).toEqual([h.root, h.follow]);
    expect(listLocalInboxItems()).toHaveLength(0);
  });

  it("rechecks cancellation between local capacity retries", async () => {
    const h = bootstrapHarness();
    const delivery = h.deliver(h.root, 1);
    h.cancelled = true;
    await delivery;
    expect(h.attempts).toEqual(["root"]);
    expect(h.executed).toEqual([]);
    expect(listLocalInboxItems()).toHaveLength(0);
  });

  it.each(["snoozed", "dismissed", "claimed", "cancelled", "uncertain", "unconfirmed", "expired", "fenced"])(
    "never admits a supplement behind a %s bootstrap",
    async (kind) => {
      const h = bootstrapHarness();
      await h.deliver(h.root, 1);
      const root = listLocalInboxItems()[0]!;
      if (kind === "dismissed" || kind === "expired") await h.deliver(h.follow, 2);
      if (kind === "snoozed" || kind === "dismissed") markLocalInboxItem(root.id, kind);
      if (kind === "claimed") markLocalInboxItem(root.id, "assigned", { eventType: "resume_claimed" });
      if (kind === "expired") getDb().prepare("UPDATE inbox_items SET occurred_at = 1 WHERE id = ?").run(root.id);
      h.cancelled = kind === "cancelled";
      h.uncertain = kind === "uncertain";
      h.confirmed = kind !== "unconfirmed";
      h.fenced = kind === "fenced";
      h.full = false;
      // Redelivery after expiry or dismissal still belongs to the old receipt.
      await h.deliver(h.follow, 2);
      await h.subscription.resumeRetainedStarts();
      h.restart();
      await h.subscription.resumeRetainedStarts();
      expect(h.executed).toEqual(h.uncertain || !h.confirmed ? [h.root] : []);
      if (kind === "snoozed" || kind === "fenced") {
        h.fenced = false;
        if (kind === "snoozed") markLocalInboxItem(root.id, "open");
        await h.subscription.resumeRetainedStarts();
        expect(h.executed).toEqual([h.root, h.follow]);
      }
    },
  );

  it("keeps a live first instruction durable until the producer opens", async () => {
    const h = bootstrapHarness();
    h.full = false;
    h.waiting = true;
    await h.deliver(h.root, 1);
    await h.deliver(h.follow, 2);
    await h.subscription.resumeRetainedStarts();
    expect(h.attempts).toEqual([]);
    h.waiting = false;
    await h.subscription.resumeRetainedStarts();
    await h.deliver(h.root, 1);
    expect(h.executed).toEqual([h.root, h.follow]);
  });

  it("confirms a run already gone from the pool by the exact adapter yield", async () => {
    const h = bootstrapHarness();
    await h.deliver(h.root, 1);
    await h.deliver(h.follow, 2);
    h.confirmed = false;
    h.full = false;
    h.onAccepted = (prompt) => {
      const id = prompt[bootstrapBinding]?.receipt;
      if (id)
        recordLocalInboxSystemEvent(id, "bootstrap_yielded", {
          sessionKey: "child",
          runId: "ended",
          pendingId: id,
          attemptId: "first",
        });
    };
    await h.subscription.resumeRetainedStarts();
    expect(h.executed).toEqual([h.root, h.follow]);
  });

  it("restores an older queued supplement ahead of the snoozed inbox head", async () => {
    const h = bootstrapHarness();
    await h.deliver(h.root, 1);
    await h.deliver(h.follow, 2);
    const root = admissionInbox.retainedBootstrap("child")!;
    const later = listLocalInboxItems().find((i) => i.metadata.waitingForBootstrap)!;
    markLocalInboxItem(later.id, "snoozed");
    h.full = false;
    await h.subscription.resumeRetainedStarts();
    const now = Date.now();
    const restartEpoch = "queued";
    dbUpsertDaemonRestartEpoch({ restartEpoch, reason: "test", createdAt: now });
    const original = { prompt: "older relay" };
    dbRecordDaemonRestartSessionSnapshot({
      restartEpoch,
      sessionName: "child",
      sessionKey: "child",
      activity: "queued",
      nonIdle: true,
      stoppedAt: now,
      lastActivityAt: now,
      pendingMessages: [
        {
          ...createQueuedRuntimeUserMessage(original),
          bootstrapInput: { original, dependency: root.receipt },
          retainedSupplement: true,
        },
      ],
    });
    const wake = buildDaemonRestartResumePrompt({
      restartEpoch,
      reason: "test",
      sessionKey: "child",
      mode: "continue",
    });
    await h.deliver(wake, 3);
    expect(h.executed.at(-1)).toEqual(wake);
    expect(listLocalInboxItems()).toHaveLength(1);
    expect(peekLocalInboxItem(later.id)?.status).toBe("snoozed");
  });

  it.each([false, true])("respects a forced transfer cutoff, later turn=%s", async (newer) => {
    const h = bootstrapHarness();
    await h.deliver(h.root, 1);
    const original = listLocalInboxItems()[0]!;
    const now = Date.now();
    getDb()
      .prepare("UPDATE inbox_items SET occurred_at=? WHERE id=?")
      .run(now - 2000, original.id);
    const turn = getDb().prepare(
      "INSERT INTO session_turns (turn_id,session_key,status,started_at,updated_at,run_id) VALUES (?,'child','complete',?,?,'prior')",
    );
    turn.run("prior", now - 1000, now);
    const cli = new SessionRetainedCommands({
      publishSessionPrompt: async (name, envelope) => h.deliver(envelope as unknown as RuntimeLaunchPrompt, 2, name),
    });
    await cli.resume(original.id, true, true, true);
    if (newer) turn.run("later", Date.now() + 1, Date.now() + 1);
    h.full = false;
    await h.subscription.resumeRetainedStarts();
    expect(h.executed).toEqual(newer ? [] : [h.root]);
  });

  it("waits for the actual bootstrap run even when a human could overtake a pending provider pull", async () => {
    const h = bootstrapHarness();
    await h.deliver(h.root, 1);
    h.full = false;
    h.delayTurn = true;
    await h.subscription.resumeRetainedStarts();
    const human = {
      prompt: "human",
      source: { channel: "test", accountId: "a", chatId: "c", actorType: "contact" as const },
    };
    await h.deliver(human, 2);
    const insert = getDb().prepare(
      "INSERT INTO session_turns (turn_id,session_key,status,started_at,updated_at,run_id) VALUES (?,'child', 'running',?,?,?)",
    );
    const now = Date.now() + 10;
    insert.run("other", now, now, "another-run");
    await h.subscription.resumeRetainedStarts();
    expect(h.executed).toEqual([h.root]);
    insert.run("first", now, now, "root-run");
    h.confirmYield("child", "another-run");
    await h.subscription.resumeRetainedStarts();
    expect(h.executed).toEqual([h.root]);
    h.confirmYield();
    await h.subscription.resumeRetainedStarts();
    expect(h.executed).toEqual([h.root, human]);
  });

  it("does not release a supplement on a failed trace before the first yield, even after restart", async () => {
    const h = bootstrapHarness();
    await h.deliver(h.root, 1);
    await h.deliver(h.follow, 2);
    const pendingMessages: import("./host-session.js").RuntimeUserMessage[] = [];
    h.delayTurn = true;
    h.full = false;
    h.onAccepted = (prompt) => pendingMessages.push(createQueuedRuntimeUserMessage(prompt));
    await h.subscription.resumeRetainedStarts();
    const session = {
      sessionKey: "child",
      agentId: "child",
      traceRunId: "root-run",
      queryHandle: { provider: "codex" },
      pendingMessages,
      starting: false,
      done: false,
      turnActive: false,
      abortController: new AbortController(),
    } as unknown as import("./host-session.js").RuntimeHostStreamingSession;
    const generator = createRuntimeMessageGenerator({
      sessionName: "child",
      session,
      stashedMessages: new Map(),
      traceTurnStart: () => {
        const now = Date.now();
        getDb()
          .prepare(
            "INSERT INTO session_turns (turn_id,session_key,status,started_at,updated_at,run_id) VALUES ('first','child','failed',?,?,'root-run')",
          )
          .run(now, now);
        throw new Error("attempt persistence failed");
      },
    });
    await expect(generator.next()).rejects.toThrow("attempt persistence failed");
    closeSessionStore();
    closeRouterDb();
    h.restart();
    await h.subscription.resumeRetainedStarts();
    expect(h.executed).toEqual([h.root]);
    expect(admissionInbox.retainedBootstrap("child")?.admitted).toBe(false);
  });

  it.each(["failed", "interrupted", "aborted"])("does not revoke admission after a %s first turn", async (status) => {
    const h = bootstrapHarness();
    await h.deliver(h.root, 1);
    h.full = false;
    await h.subscription.resumeRetainedStarts();
    getDb().prepare("UPDATE session_turns SET status=? WHERE run_id='root-run'").run(status);
    h.restart();
    await h.deliver(h.follow, 2);
    await h.deliver(h.root, 3);
    expect(h.executed).toEqual([h.root, h.follow]);
  });

  it.each(["expired", "uncertain", "unconfirmed", "archived", "superseded"])(
    "ends a %s dependency without replay or inheriting it on a fresh start",
    async (kind) => {
      const h = bootstrapHarness();
      await h.deliver(h.root, 1);
      const root = listLocalInboxItems()[0]!;
      h.full = false;
      await h.deliver(h.follow, 2);
      const dependent = listLocalInboxItems().find((item) => item.id !== root.id)!;
      h.uncertain = kind === "uncertain";
      h.confirmed = kind !== "unconfirmed";
      if (kind === "expired") getDb().prepare("UPDATE inbox_items SET occurred_at = 1 WHERE id = ?").run(root.id);
      if (kind === "archived") new InboxCommands().archive(root.id);
      if (kind === "superseded") markLocalInboxItem(root.id, "done", { eventType: "resume_superseded" });
      await h.subscription.resumeRetainedStarts();
      expect(peekLocalInboxItem(dependent.id)?.status).toBe("archived");
      h.uncertain = false;
      h.restart();
      await h.deliver(h.root, 3);
      await h.deliver(h.follow, 2);
      const fresh = { ...h.follow, prompt: "fresh instruction" };
      await h.deliver(fresh, 4);
      await h.subscription.resumeRetainedStarts();
      expect(h.executed).toEqual(kind === "uncertain" || kind === "unconfirmed" ? [h.root, fresh] : [fresh]);
    },
  );

  it("orders a live B behind retained A between the adapter pull and the next pass", async () => {
    const h = bootstrapHarness();
    await h.deliver(h.root, 1);
    h.full = false;
    h.delayTurn = true;
    await h.deliver(h.follow, 2);
    await h.subscription.resumeRetainedStarts();
    const now = Date.now();
    getDb()
      .prepare(
        "INSERT INTO session_turns (turn_id,session_key,status,started_at,updated_at,run_id) VALUES ('root','child','running',?,?,'root-run')",
      )
      .run(now, now);
    h.confirmYield();
    const b = { prompt: "second", deliveryBarrier: "after_tool" as const };
    await h.deliver(b, 3);
    expect(h.executed).toEqual([h.root]);
    await h.subscription.resumeRetainedStarts();
    await h.deliver(b, 3);
    expect(h.executed).toEqual([h.root, h.follow, b]);
  });

  it("bounds an orphan claim and a missing adapter pull without replaying either", async () => {
    for (const claimed of [true, false]) {
      const h = bootstrapHarness();
      const name = claimed ? "claimed" : "missing";
      await h.deliver(h.root, 1, name);
      const root = listLocalInboxItems().find((item) => item.metadata.sessionName === name)!;
      h.full = false;
      h.delayTurn = true;
      if (claimed) markLocalInboxItem(root.id, "assigned", { eventType: "resume_claimed" });
      await h.subscription.resumeRetainedStarts();
      await h.deliver(h.follow, 2, name);
      getDb().prepare("UPDATE inbox_items SET occurred_at = 1 WHERE id = ?").run(root.id);
      const fresh = { prompt: "fresh" };
      await h.deliver(fresh, 3, name);
      if (!claimed) {
        const now = Date.now();
        getDb()
          .prepare(
            "INSERT INTO session_turns (turn_id,session_key,status,started_at,updated_at,run_id) VALUES ('late',?,'running',?,?,'root-run')",
          )
          .run(name, now, now);
        h.confirmYield(name);
      }
      await h.subscription.resumeRetainedStarts();
      expect(h.executed).toEqual(claimed ? [fresh] : [h.root, fresh]);
    }
  });

  it("keeps a decision with its own retry owner and lets an unrelated session through", async () => {
    const h = bootstrapHarness();
    await h.deliver(h.root, 1);
    let refused = false;
    decisionAdmission = async (_session, prompt, run) => {
      try {
        await run(prompt);
      } catch (error) {
        refused = error instanceof DecisionDispatchRejectedError && error.reason === "DECISION_BOOTSTRAP_PENDING";
        throw error;
      }
      return true;
    };
    await h.deliver({ ...h.follow, _decisionDeliveryId: "answer" }, 2);
    expect(refused).toBe(true);
    const receipts = () =>
      emitCalls.filter(({ payload }) => payload.receipt === "answer" && payload.retryDelayMs === 30000);
    expect(receipts()).toHaveLength(1);
    decisionAdmission = async () => true;
    await h.deliver({ ...h.follow, _decisionDeliveryId: "answer" }, 4);
    expect(receipts()).toHaveLength(1);
    expect(listLocalInboxItems()).toHaveLength(1);
    expect(h.executed).toEqual([]);
    decisionAdmission = async () => false;
    await h.deliver(h.follow, 3, "other");
    expect(h.executed).toEqual([h.follow]);
  });

  it("lets the decision ledger retry once the original dependency ends", async () => {
    const h = bootstrapHarness();
    await h.deliver(h.root, 1);
    const receipt = listLocalInboxItems()[0]!;
    const answer = { ...h.follow, _decisionDeliveryId: "answer" };
    decisionAdmission = async (_name, prompt, run) => {
      await run(prompt);
      return true;
    };
    await h.deliver(answer, 2);
    expect(h.executed).toEqual([]);
    expect(listLocalInboxItems()).toHaveLength(1);
    h.full = false;
    markLocalInboxItem(receipt.id, "archived");
    await h.deliver(answer, 3);
    expect(h.executed).toEqual([answer]);
  });

  it.each(["assigned", "seen"])("allows fresh input after an orphaned %s supplement without replay", async (status) => {
    const h = bootstrapHarness();
    await h.deliver(h.root, 1);
    await h.deliver(h.follow, 2);
    const first = listLocalInboxItems().find((item) => item.metadata.waitingForBootstrap)!;
    h.full = false;
    h.delayTurn = true;
    await h.subscription.resumeRetainedStarts();
    expect(h.executed).toEqual([h.root]);
    const now = Date.now();
    getDb()
      .prepare(
        "INSERT INTO session_turns (turn_id,session_key,status,started_at,updated_at,run_id) VALUES ('first','child','running',?,?,'root-run')",
      )
      .run(now, now);
    h.confirmYield();
    markLocalInboxItem(first.id, "assigned", { eventType: "resume_claimed" });
    if (status === "seen") markLocalInboxItem(first.id, "seen");
    expect(admissionInbox.firstBootstrapDependent(String(first.metadata.waitingForBootstrap))?.id).toBe(first.id);
    const before = Date.now() - resolveRuntimePendingStartTimeoutMs() - 1;
    getDb()
      .prepare("UPDATE inbox_item_events SET created_at=? WHERE item_id=? AND event_type='resume_claimed'")
      .run(before, first.id);
    closeSessionStore();
    closeRouterDb();
    h.restart();
    const b = { prompt: "fresh after interrupted resume" };
    await h.deliver(b, 3);
    await h.subscription.resumeRetainedStarts();
    await h.deliver(h.follow, 2);
    expect(h.executed).toEqual([h.root, b]);
    expect(peekLocalInboxItem(first.id)?.status).toBe(status);
  });

  it("keeps an earlier paused supplement ahead of an interactive one until the operator archives it", async () => {
    const h = bootstrapHarness();
    await h.deliver(h.root, 1);
    await h.deliver(h.follow, 2);
    const first = listLocalInboxItems().find((item) => item.metadata.waitingForBootstrap)!;
    markLocalInboxItem(first.id, "snoozed");
    h.full = false;
    await h.subscription.resumeRetainedStarts();
    const b = { prompt: "next" };
    await h.deliver(b, 3);
    expect(
      emitCalls.some(({ payload }) => payload.blockedBy === first.id && payload.blockingStatus === "snoozed"),
    ).toBe(true);
    await h.subscription.resumeRetainedStarts();
    expect(h.executed).toEqual([h.root]);
    markLocalInboxItem(first.id, "archived");
    await h.subscription.resumeRetainedStarts();
    expect(h.executed).toEqual([h.root, b]);
  });

  it.each(["expiry", "archive", "archive during publish"])("manual transfer respects original %s", async (mode) => {
    const h = bootstrapHarness();
    await h.deliver(h.root, 1);
    const original = listLocalInboxItems()[0]!;
    const since = Date.now() - 230 * 60_000;
    getDb().prepare("UPDATE inbox_items SET occurred_at=? WHERE id=?").run(since, original.id);
    await h.deliver(h.follow, 2);
    const cmd = new SessionRetainedCommands({
      publishSessionPrompt: async (name, envelope) => {
        await h.deliver(envelope as unknown as RuntimeLaunchPrompt, 3, name);
        if (mode === "archive during publish") new InboxCommands().archive(original.id);
      },
    });
    await cmd.resume(original.id, false, true, true);
    const copy = listLocalInboxItems().find((x) => x.metadata.bootstrapReceipt === original.id)!;
    expect(copy).toBeDefined();
    if (mode === "expiry") {
      expect(copy.occurredAt).toBe(since);
      await h.subscription.resumeRetainedStarts();
      const clock = spyOn(Date, "now").mockReturnValue(since + 241 * 60_000);
      try {
        h.full = false;
        await h.subscription.resumeRetainedStarts();
        await h.deliver({ prompt: "new" }, 4);
      } finally {
        clock.mockRestore();
      }
    } else {
      if (mode === "archive") new InboxCommands().archive(original.id);
      expect(peekLocalInboxItem(original.id)?.status).toBe("archived");
      h.full = false;
      await h.subscription.resumeRetainedStarts();
      await h.deliver({ prompt: "new" }, 4);
    }
    await h.deliver(h.root, 3);
    expect(h.executed).toEqual([{ prompt: "new" }]);
    expect(peekLocalInboxItem(copy.id)?.status).toBe("archived");
  });

  it.each([false, true])("keeps operator archive during a claim, refused=%s", async (refused) => {
    const h = bootstrapHarness();
    await h.deliver(h.root, 1);
    const original = listLocalInboxItems()[0]!;
    await h.deliver(h.follow, 2);
    h.full = refused;
    h.onAttempt = () => new InboxCommands().archive(original.id);
    await h.subscription.resumeRetainedStarts();
    h.onAttempt = undefined;
    h.full = false;
    h.restart();
    await h.subscription.resumeRetainedStarts();
    await h.deliver(h.root, 3);
    const fresh = { prompt: "new" };
    await h.deliver(fresh, 4);
    expect(peekLocalInboxItem(original.id)?.status).toBe("archived");
    expect(h.executed).toEqual(refused ? [fresh] : [h.root, fresh]);
    expect(admissionInbox.retainedBootstrap("child")?.ended).toBe(true);
  });

  it.each([true, false])(
    "delivers retained relay before a human through the real adapter queue, both retained=%s",
    async (both) => {
      const h = bootstrapHarness();
      const session = {
        sessionKey: "child",
        agentId: "child",
        queryHandle: { provider: "codex" },
        pendingMessages: [],
        starting: false,
        toolRunning: false,
        turnActive: false,
        done: false,
        compacting: false,
        abortController: new AbortController(),
      } as unknown as import("./host-session.js").RuntimeHostStreamingSession;
      const surface = { channel: "test", accountId: "a", chatId: "c" };
      h.root.source = { ...surface, actorType: "agent" };
      h.follow.source = { ...surface, actorType: "agent" };
      h.onAccepted = (prompt) => session.pendingMessages.push(createQueuedRuntimeUserMessage(prompt));
      const generator = createRuntimeMessageGenerator({ sessionName: "child", session, stashedMessages: new Map() });
      await h.deliver(h.root, 1);
      await h.deliver(h.follow, 2);
      const human: RuntimeLaunchPrompt = {
        prompt: "human B",
        source: { channel: "test", accountId: "a", chatId: "c", actorType: "contact" },
        deliveryBarrier: "after_tool",
      };
      if (both) await h.deliver(human, 3);
      h.full = false;
      await h.subscription.resumeRetainedStarts();
      if (!both) await h.deliver(human, 3);
      expect(session.pendingMessages).toHaveLength(3);
      expect((await generator.next()).value?.message.content).toContain("root");
      expect(prepareRuntimeInterruptSuccessor("child", session)).toBeNull();
      const control = {
        ...session,
        pendingMessages: session.pendingMessages.map((m) => ({ ...m, retainedSupplement: undefined })),
      };
      expect(prepareRuntimeInterruptSuccessor("child", control)?.message.launchPrompt?.prompt).toBe("human B");
      for (const expected of [h.follow, human]) {
        session.turnActive = false;
        session.onTurnComplete?.();
        const input = await generator.next();
        expect(input.value?.message.content).toContain(expected.prompt);
        expect(session.pendingMessages[0]?.launchPrompt?._turnOrigin).toEqual(expected._turnOrigin);
        expect(session.pendingMessages[0]?.deliveryBarrier).toEqual(expected.deliveryBarrier);
      }
      session.done = true;
      session.turnActive = false;
      session.onTurnComplete?.();
      expect((await generator.next()).done).toBe(true);
      expect(session.pendingMessages).toHaveLength(0);
    },
  );

  it("keeps a manually requeued bootstrap fenced until its own admission", async () => {
    const h = bootstrapHarness();
    await h.deliver(h.root, 1);
    const receipt = listLocalInboxItems()[0]!;
    markLocalInboxItem(receipt.id, "assigned", { eventType: "resume_requeue_claimed" });
    markLocalInboxItem(receipt.id, "done", { eventType: "resume_requeued" });
    h.full = false;
    await h.deliver(h.follow, 2);
    await h.subscription.resumeRetainedStarts();
    expect(h.executed).toEqual([]);
    await h.deliver(h.root, 3);
    await h.deliver(h.root, 4);
    await h.subscription.resumeRetainedStarts();
    await h.subscription.resumeRetainedStarts();
    expect(h.executed).toEqual([h.root, h.follow]);
  });

  it("the daemon timer runs resume passes on its own and stops with the health check", async () => {
    const executed: string[] = [];
    const subscription = new RuntimePromptSubscription({
      isRunning: () => true,
      canAcceptPrompt: () => true,
      getStreamingSessionCount: () => 1,
      markConsumerReady: () => {},
      retainedStartResumeIntervalMs: 10,
      handlePrompt: async (_name, prompt) => {
        executed.push(prompt.prompt);
      },
    });
    (subscription as any).active = true;
    admissionInbox.preserveRejectedRuntimeStart({
      key: "runtime-start:timer-test",
      sessionName: "main",
      prompt: { prompt: "saved" },
      capacity: {
        lane: "interactive",
        reason: "concurrency_limit",
        active: 1,
        reserved: 0,
        max: 1,
        backgroundLimit: 1,
        queuePosition: null,
        occupants: [],
        largestConsumer: null,
      },
    });
    subscription.startHealthCheck();
    try {
      await waitUntil(() => executed.length === 1);
    } finally {
      subscription.stopHealthCheck();
    }
    expect(executed).toEqual(["saved"]);
    expect(listLocalInboxItems({ sourceDomain: "system" })).toHaveLength(0);
    expect((subscription as any).resumeTimer).toBeNull();
  });

  it("keeps the capacity receipt out of the chat for automation prompts, still saving and signalling them", async () => {
    // 2026-11-24: a 3-hourly cron whose reply surface is a WhatsApp group was refused for background capacity and
    // the runtime posted "Sem capacidade agora ... Recibo: inbox_item_..." into that group of outsiders.
    const group = { channel: "whatsapp-baileys", accountId: "main", chatId: "120363000000000000@g.us" };
    // Each automation prompt carries exactly one background signal, so the test does not stay green when one
    // recognition path breaks: `_cron` alone, and `source.suppressPresence` alone.
    const cron = makePromptMessage("ravi.session.main.prompt", {
      prompt: "[Cron: blog] check the blog",
      source: { ...group },
      _cron: true,
      _jobId: "job-1",
      _cronRunId: "run-1",
    });
    const silentSource = makePromptMessage("ravi.session.main.prompt", {
      prompt: "[Quiet] status poll",
      source: { ...group, suppressPresence: true },
    });
    const person = makePromptMessage("ravi.session.main.prompt", {
      prompt: "update do dia?",
      source: { ...group, actorType: "contact" },
    });
    consumedMessages = [cron, silentSource, person];
    const subscription = new RuntimePromptSubscription({
      isRunning: () => running,
      canAcceptPrompt: () => true,
      getStreamingSessionCount: () => 8,
      ensurePromptInfrastructure: ensureInfrastructureMock,
      startCapacityRetryDelaysMs: [],
      markConsumerReady: () => {},
      handlePrompt: async () => {
        throw new RuntimeStartCapacityError({
          lane: "background",
          reason: "interactive_reserved_capacity",
          active: 8,
          reserved: 0,
          max: 12,
          backgroundLimit: 8,
          queuePosition: null,
          occupants: [{ sessionName: "private-session", agentId: "private-agent", state: "tool", inactiveMs: 5 }],
          largestConsumer: { agentId: "private-agent", slots: 8 },
        });
      },
    });
    subscription.subscribe();
    await waitUntil(
      () =>
        cron.ack.mock.calls.length === 1 &&
        silentSource.ack.mock.calls.length === 1 &&
        person.ack.mock.calls.length === 1,
    );

    // All three stay retained for the operator, with the operator-facing event and the rejection telemetry.
    const items = listLocalInboxItems({ sourceDomain: "system" });
    expect(items.map((item) => (item.metadata.prompt as { prompt: string }).prompt).sort()).toEqual([
      "[Cron: blog] check the blog",
      "[Quiet] status poll",
      "update do dia?",
    ]);
    expect(emitCalls.filter((c) => c.topic === "ravi.inbox.system.runtime_start_rejected")).toHaveLength(3);
    expect(emitCalls.filter((c) => c.payload.type === "dispatch.start_rejected")).toHaveLength(3);

    // Only the person who is waiting gets the text. The chat never asked for an automation's.
    const notices = emitCalls.filter((c) => c.topic === "ravi.session.main.response");
    expect(notices).toHaveLength(1);
    expect(notices[0]?.payload.target).toMatchObject({ actorType: "contact" });
    expect(notices[0]?.payload.response).toContain("Sem capacidade agora");
  });

  it("leaves refused decision answers with their existing durable retry owner", async () => {
    const message = makePromptMessage("ravi.session.main.prompt", {
      prompt: "answer",
      _decisionDeliveryId: "answer-1",
    });
    consumedMessages = [message];
    decisionAdmission = async (_name, prompt, handle) => {
      await handle(prompt);
      return true;
    };
    const subscription = new RuntimePromptSubscription({
      isRunning: () => running,
      canAcceptPrompt: () => true,
      getStreamingSessionCount: () => 1,
      ensurePromptInfrastructure: ensureInfrastructureMock,
      startCapacityRetryDelaysMs: [],
      markConsumerReady: () => {},
      handlePrompt: async () => {
        throw new RuntimeStartCapacityError({
          lane: "background",
          reason: "concurrency_limit",
          active: 1,
          reserved: 0,
          max: 1,
          backgroundLimit: 1,
          queuePosition: null,
          occupants: [],
          largestConsumer: null,
        });
      },
    });
    subscription.subscribe();
    await waitUntil(() => message.ack.mock.calls.length === 1);
    expect(listLocalInboxItems()).toHaveLength(0);
    expect(emitCalls.find((c) => c.payload.type === "dispatch.start_rejected")?.payload).toMatchObject({
      retainedBy: "decision",
      receipt: "answer-1",
      retryDelayMs: 30_000,
    });
  });

  it("does not ACK or claim preservation when the durable inbox write fails", async () => {
    const message = makePromptMessage("ravi.session.main.prompt", { prompt: "must not disappear" });
    consumedMessages = [message];
    const persist = spyOn(admissionInbox, "preserveRejectedRuntimeStart").mockImplementation(() => {
      throw new Error("SQLiteError: out of memory");
    });
    const subscription = new RuntimePromptSubscription({
      isRunning: () => running,
      canAcceptPrompt: () => true,
      getStreamingSessionCount: () => 1,
      ensurePromptInfrastructure: ensureInfrastructureMock,
      startCapacityRetryDelaysMs: [],
      markConsumerReady: () => {},
      handlePrompt: async () => {
        throw new RuntimeStartCapacityError({
          lane: "interactive",
          reason: "concurrency_limit",
          active: 1,
          reserved: 0,
          max: 1,
          backgroundLimit: 1,
          queuePosition: null,
          occupants: [],
          largestConsumer: null,
        });
      },
    });
    try {
      subscription.subscribe();
      await waitUntil(() => message.nak.mock.calls.length === 1);
      expect(message.ack).not.toHaveBeenCalled();
      expect(emitCalls.some((c) => c.topic.endsWith(".response"))).toBe(false);
    } finally {
      persist.mockRestore();
    }
  });

  it("ACKs sqlite capacity errors and emits a runtime turn.failed without NAK", async () => {
    const message = makePromptMessage("ravi.session.dev.prompt", {
      prompt: "continue",
      _cron: true,
      _jobId: "job",
      _cronRunId: "run",
    });
    consumedMessages = [message];
    const handlePrompt = mock(async () => {
      throw new Error("SQLiteError: out of memory");
    });
    const subscription = new RuntimePromptSubscription({
      isRunning: () => running,
      canAcceptPrompt: () => true,
      getStreamingSessionCount: () => 0,
      ensurePromptInfrastructure: ensureInfrastructureMock,
      startCapacityRetryDelaysMs: [],
      markConsumerReady: mock(() => {}),
      handlePrompt,
    });

    subscription.subscribe();
    await waitUntil(() => message.ack.mock.calls.length === 1 && emitCalls.length > 0);

    expect(handlePrompt).toHaveBeenCalledTimes(1);
    expect(message.ack).toHaveBeenCalledTimes(1);
    expect(message.nak).not.toHaveBeenCalled();
    expect(subscription.promptsReceived).toBe(0);
    expect(emitCalls).toContainEqual(
      expect.objectContaining({
        topic: "ravi.session.dev.runtime",
        payload: expect.objectContaining({
          type: "turn.failed",
          recoverable: false,
          error: expect.stringContaining("Vacuum is an operator maintenance step"),
          _turnProvenance: expect.objectContaining({ automationId: "cron:job", cronRunId: "run" }),
        }),
      }),
    );
    expect(JSON.stringify(emitCalls)).not.toContain("ravi.db");
  });

  it("a sqlite capacity failure carries the turn's correlation id so its waiter finds the terminal", async () => {
    const message = makePromptMessage("ravi.session.dev.prompt", { prompt: "continue", _correlationId: "vt_sqlite" });
    consumedMessages = [message];
    const handlePrompt = mock(async () => {
      throw new Error("SQLiteError: out of memory");
    });
    const subscription = new RuntimePromptSubscription({
      isRunning: () => running,
      canAcceptPrompt: () => true,
      getStreamingSessionCount: () => 0,
      ensurePromptInfrastructure: ensureInfrastructureMock,
      startCapacityRetryDelaysMs: [],
      markConsumerReady: mock(() => {}),
      handlePrompt,
    });

    subscription.subscribe();
    await waitUntil(() => emitCalls.some((call) => (call.payload as any).type === "turn.failed"));

    const failed = emitCalls.find((call) => (call.payload as any).type === "turn.failed")!.payload as any;
    expect(failed._correlationIds).toEqual(["vt_sqlite"]);
    // A prompt with no id (the cron above) carries none.
  });

  it("NAKs and stops the pull before ACK or dispatch when intake is fenced", async () => {
    const message = makePromptMessage("ravi.session.dev.prompt", { prompt: "must remain durable" });
    consumedMessages = [message];
    const canAcceptPrompt = mock(() => false);
    const handlePrompt = mock(async () => {});
    const subscription = new RuntimePromptSubscription({
      isRunning: () => running,
      canAcceptPrompt,
      getStreamingSessionCount: () => 0,
      ensurePromptInfrastructure: ensureInfrastructureMock,
      startCapacityRetryDelaysMs: [],
      markConsumerReady: mock(() => {}),
      handlePrompt,
    });

    subscription.subscribe();
    await waitUntil(() => !subscription.active);

    expect(canAcceptPrompt).toHaveBeenCalledWith("dev");
    expect(message.nak).toHaveBeenCalledWith(5_000);
    expect(message.nak).toHaveBeenCalledTimes(1);
    expect(message.ack).not.toHaveBeenCalled();
    expect(handlePrompt).not.toHaveBeenCalled();
    expect(subscription.promptsReceived).toBe(0);
  });
});

function subscriptionForLease(
  canAcceptPrompt: () => boolean,
  handlePrompt: import("./prompt-subscription.js").RuntimePromptSubscriptionOptions["handlePrompt"],
) {
  return new RuntimePromptSubscription({
    isRunning: () => running,
    isHostStopping: () => !running,
    canAcceptPrompt,
    handlePrompt,
    getStreamingSessionCount: () => 0,
    markConsumerReady: () => {},
    ensurePromptInfrastructure: ensureInfrastructureMock,
  });
}

function deferredReceipt() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

function leaseClock() {
  let now = 100_000;
  const lost = mock(() => {});
  const coordinator = new RuntimeCrashRecoveryCoordinator({
    instanceId: "lease-test",
    now: () => now,
    onOwnershipLost: lost,
    setInterval: () => ({}),
    clearInterval: () => {},
  });
  const boot = coordinator.start();
  return {
    coordinator,
    boot,
    lost,
    set(time: number) {
      now = time;
    },
  };
}

function makePromptMessage(subject: string, prompt: Record<string, unknown>): FakePromptMessage {
  return {
    subject,
    data: new TextEncoder().encode(JSON.stringify(prompt)),
    ack: mock(() => {}),
    nak: mock(() => {}),
    working: mock(() => {}),
  };
}

async function waitUntil(predicate: () => boolean, timeoutMs = 1000): Promise<void> {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > timeoutMs) {
      throw new Error("Timed out waiting for condition");
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function bootstrapHarness() {
  const root: RuntimeLaunchPrompt = {
    prompt: "root",
    _turnOrigin: buildChannelTurnOrigin("session.bootstrap", { type: "agent", id: "owner" }, "root-authority"),
    deliveryBarrier: "after_tool",
  };
  const follow: RuntimeLaunchPrompt = {
    prompt: "supplement",
    _turnOrigin: buildSessionRelayTurnOrigin("execute", { agentId: "helper", contextId: "different-authority" }),
    deliveryBarrier: "after_response",
  };
  const executed: RuntimeLaunchPrompt[] = [];
  const attempts: string[] = [];
  function create(): InstanceType<typeof RuntimePromptSubscription> {
    return new RuntimePromptSubscription({
      isRunning: () => true,
      canAcceptPrompt: () => !h.fenced,
      bootstrapState: () => (h.cancelled ? "cancelled" : h.waiting ? "waiting" : "active"),
      bootstrapRunId: () => (h.confirmed ? "root-run" : undefined),
      getStreamingSessionCount: () => 12,
      markConsumerReady: () => {},
      startCapacityRetryDelaysMs: [1, 1],
      handlePrompt: async (sessionName, prompt, _receipt, supplement) => {
        attempts.push(prompt.prompt);
        h.onAttempt?.();
        if (h.full && prompt.prompt === "root")
          throw new RuntimeStartCapacityError({
            lane: "background",
            reason: "interactive_reserved_capacity",
            active: 12,
            reserved: 0,
            max: 16,
            backgroundLimit: 12,
            queuePosition: null,
            occupants: [],
            largestConsumer: null,
          });
        executed.push(prompt[bootstrapBinding]?.original ?? prompt);
        h.onAccepted?.(supplement ? { ...prompt, [retainedSupplement]: true } : prompt);
        if (h.uncertain) throw new Error("handoff uncertain");
        const now = Date.now();
        if (h.delayTurn) return;
        getDb()
          .prepare(
            "INSERT INTO session_turns (turn_id,session_key,status,started_at,updated_at,run_id) VALUES (?,?,'complete',?,?,'root-run')",
          )
          .run(String(executed.length), sessionName, now, now);
        if (prompt[bootstrapBinding]?.receipt) h.confirmYield(sessionName);
      },
    });
  }
  const h = {
    root,
    follow,
    executed,
    attempts,
    full: true,
    onAttempt: undefined as (() => void) | undefined,
    onAccepted: undefined as ((prompt: RuntimeLaunchPrompt) => void) | undefined,
    uncertain: false,
    cancelled: false,
    confirmed: true,
    waiting: false,
    delayTurn: false,
    fenced: false,
    subscription: create(),
    confirmYield(sessionKey = "child", runId = "root-run") {
      const item = admissionInbox.retainedBootstrap(sessionKey)!.item;
      recordLocalInboxSystemEvent(item.id, "bootstrap_yielded", { sessionKey, runId, pendingId: "first" });
    },
    restart() {
      h.subscription = create();
    },
    async deliver(prompt: RuntimeLaunchPrompt, seq: number, name = "child") {
      const message = makePromptMessage("ravi.session." + name + ".prompt", { ...prompt });
      message.info = { stream: "SESSION_PROMPTS", streamSequence: seq, redeliveryCount: 1 };
      await (h.subscription as any).dispatchPrompt(name, prompt, message);
      expect(message.ack).toHaveBeenCalledTimes(1);
    },
  };
  return h;
}

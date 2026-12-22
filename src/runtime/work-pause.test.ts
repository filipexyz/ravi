import { afterEach, beforeEach, expect, it } from "bun:test";
import { createIsolatedRaviState, cleanupIsolatedRaviState } from "../test/ravi-state.js";
import { closeRouterDb, getDb } from "../router/router-db.js";
import { closeSessionStore, getOrCreateSession } from "../router/sessions.js";
import { openHandoff, getHandoff } from "../handoffs/store.js";
import { reconcileHandoffs } from "../handoffs/reconcile.js";
import {
  seedApprovalContact,
  APPROVAL_TEST_SLACK_OWNER_PHONE,
  APPROVAL_TEST_SLACK_OWNER_USER,
} from "../approval/test-support.js";
import { deliverDaemonRestartSessionEvent } from "./daemon-restart-resume.js";
import {
  applyWorkControl,
  blockingPause,
  drainReleasedWork,
  holdPausedInput,
  isWorkPaused,
  workControl,
} from "./work-pause.js";
import { consumeWorkControl } from "./work-control.js";
import { buildSessionRelayTurnOrigin } from "./turn-origin.js";
import type { RuntimeLaunchPrompt } from "./message-types.js";

const root = "agent:main:desk";
const child = "agent:main:work";
let dir: string;
beforeEach(async () => {
  dir = await createIsolatedRaviState("ravi-work-pause-");
  getOrCreateSession(root, "main", "/tmp", { name: "desk" });
  getOrCreateSession(child, "main", "/tmp", { name: "work" });
});
afterEach(async () => {
  await cleanupIsolatedRaviState(dir);
});

function direct(command: string, contactId: string, messageId: string): RuntimeLaunchPrompt {
  const actor = { actorType: "contact" as const, contactId, accountId: "main", instanceId: "main", chatId: "D123" };
  return {
    prompt: command,
    ...workControl(command),
    source: { ...actor, channel: "slack", sourceMessageId: messageId },
    context: {
      ...actor,
      senderId: APPROVAL_TEST_SLACK_OWNER_USER,
      messageId,
      channelId: "slack",
      channelName: "Slack",
      isGroup: false,
      timestamp: 200,
    },
  };
}

it("requires the current verified owner, the same scope and the live pause id, never model text", () => {
  const owner = seedApprovalContact({
    name: "Owner",
    phone: APPROVAL_TEST_SLACK_OWNER_PHONE,
    tags: ["permission-owner"],
    slack: { userId: APPROVAL_TEST_SLACK_OWNER_USER },
  });
  const message = direct("!pause", owner.id, "one");
  expect(consumeWorkControl("work", { ...message, _workControl: undefined })).toBeNull();
  expect(workControl("quoted\n!pause")).toEqual({});
  const pause = consumeWorkControl("work", message);
  expect(pause?.stopped).toEqual([child]);
  const release = direct(`!resume ${pause?.id}`, owner.id, "two");
  expect(consumeWorkControl("work", { ...release, _trigger: true })).toBeNull();
  expect(consumeWorkControl("work", { ...release, _turnOrigin: buildSessionRelayTurnOrigin("answer") })).toBeNull();
  expect(
    consumeWorkControl("work", { ...release, context: { ...release.context!, senderId: "USTRANGER" } })?.resumed,
  ).not.toBe(true);
  expect(consumeWorkControl("desk", direct(release.prompt, owner.id, "wrong-chat"))?.resumed).not.toBe(true);
  expect(isWorkPaused(child)).toBe(true);
  const otherDm = direct(release.prompt, owner.id, "another-dm");
  otherDm.context!.chatId = "D987";
  otherDm.source!.chatId = "D987";
  expect(consumeWorkControl("work", otherDm)?.resumed).not.toBe(true);
  expect(isWorkPaused(child)).toBeTrue();
  expect(consumeWorkControl("work", release)?.resumed).toBe(true);
  expect(consumeWorkControl("work", release)?.resumed).toBeUndefined();
  consumeWorkControl("work", message);
  expect(isWorkPaused(child)).toBe(false);
  consumeWorkControl("work", direct("!pause", owner.id, "three"));
  consumeWorkControl("work", direct(release.prompt, owner.id, "stale"));
  expect(isWorkPaused(child)).toBe(true);
});

it("keeps the snapshot across reopen, new human requests outside it and narrower holds across release", async () => {
  openHandoff({ childSessionKey: child, parentSessionKey: root, kind: "instruction", now: 1 });
  const first = applyWorkControl(child, "owner", "child", "!pause", 90);
  const wider = applyWorkControl(root, "owner", "all", "!pause all", 100);
  closeSessionStore();
  closeRouterDb();
  expect(isWorkPaused(child)).toBeTrue();
  expect(isWorkPaused(root)).toBeTrue();
  expect(isWorkPaused("agent:main:new")).toBeFalse();
  expect(blockingPause(root, direct("new", "contact", "new"))).toBeNull();
  expect(blockingPause(root, { ...direct("new", "contact", "new"), _trigger: true })).toBeTruthy();
  const deliveries: string[] = [];
  const wake = async () => {
    deliveries.push("wake");
    return true;
  };
  for (const now of [16, 46, 60])
    await reconcileHandoffs({ now: now * 60_000, ports: { notifyParent: wake, notifyOwner: wake } });
  expect(deliveries).toEqual([]);
  const result = await deliverDaemonRestartSessionEvent(
    { sessionName: "work", sessionKey: child, reason: "update", kind: "active", restartEpoch: "boot2" },
    {
      hasDelivery: () => false,
      isTerminalTaskSession: () => false,
      resolveSource: () => undefined,
      markDelivered: () => {},
      publish: async () => {
        await wake();
      },
    },
  );
  expect(result.status).toBe("paused");
  expect(deliveries).toEqual([]);
  applyWorkControl(root, "owner", "resume", `!resume ${wider.id}`);
  expect(isWorkPaused(child)).toBeTrue();
  applyWorkControl(child, "owner", "child-resume", `!resume ${first.id}`);
  expect(isWorkPaused(child)).toBeFalse();
});

it("a paused child does not wake its live parent, claim a reminder or lose its result", async () => {
  const { handoff } = openHandoff({
    childSessionKey: child,
    parentSessionKey: root,
    kind: "instruction",
    ref: "pending",
    now: 1,
  });
  const pause = applyWorkControl(child, "owner", "one", "!pause");
  const notices: RuntimeLaunchPrompt[] = [
    {
      prompt: "result",
      _slackThreadLifecycle: {
        eventType: "thread.progress",
        requestId: "r",
        childSessionKey: child,
        parentSessionKey: root,
      },
    },
    { prompt: "answer", _turnOrigin: buildSessionRelayTurnOrigin("answer", { agentId: "main", sessionKey: child }) },
  ];
  for (const notice of notices) expect(holdPausedInput(root, notice)).toBeTrue();
  for (const signal of [
    { _trigger: true },
    { _sessionFollowup: true },
    { _daemonRestartResume: { restartEpoch: "v2" } },
    { _jobOutcome: { jobId: "id", status: "done" } },
  ]) {
    expect(holdPausedInput(child, { prompt: "event", ...signal })).toBeTrue();
  }
  let count = 0;
  const remind = async () => {
    count++;
    return true;
  };
  const tick = () => reconcileHandoffs({ now: 3_600_000, ports: { notifyParent: remind, notifyOwner: remind } });
  await tick();
  await tick();
  expect(count).toBe(0);
  expect(getHandoff(handoff.id)?.parentNudgedAt).toBeNull();
  expect(getDb().query("SELECT COUNT(*) AS n FROM work_pause_inputs WHERE state='recorded'").get()).toEqual({ n: 6 });
  applyWorkControl(child, "owner", "release", `!resume ${pause.id}`);
  await tick();
  await tick();
  await drainReleasedWork(async () => {
    count++;
  });
  expect(count).toBe(1);
});

it.each(["pause", "generation", "stop"])("revalidates %s before claiming a released input", async (change) => {
  const pause = applyWorkControl(child, "owner", "pause", "!pause");
  holdPausedInput(child, { prompt: "held" });
  applyWorkControl(child, "owner", "resume", `!resume ${pause.id}`);
  let dispatched = false;
  await drainReleasedWork(
    async () => {
      dispatched = true;
    },
    {
      busy: () => false,
      beforeNext: async () => {},
      inLane: async (name, work) => {
        expect(name).toBe("work");
        if (change === "pause") applyWorkControl(child, "owner", "pause-again", "!pause");
        if (change === "generation")
          getDb().query("UPDATE sessions SET created_at=created_at+1 WHERE session_key=?").run(child);
        await work();
      },
      canClaim: () => change !== "stop",
    },
  );
  expect(dispatched).toBeFalse();
  expect(getDb().query("SELECT state FROM work_pause_inputs").all()).toEqual([{ state: "waiting" }]);
});

it("drains waiting work once under competing passes and leaves uncertain attempts alone", async () => {
  const pause = applyWorkControl(child, "owner", "pause", "!pause");
  const calls: string[] = [];
  const run = async (_name: string, prompt: RuntimeLaunchPrompt) => {
    calls.push(prompt.prompt);
  };
  for (let n = 0; n < 2; n++) holdPausedInput(child, { prompt: "queued" }, { receipt: "same" });
  holdPausedInput(child, { prompt: "already started" }, { attempted: true });
  await drainReleasedWork(run);
  expect(calls).toEqual([]);
  applyWorkControl(child, "owner", "resume", `!resume ${pause.id}`);
  await Promise.all([drainReleasedWork(run), drainReleasedWork(run)]);
  await drainReleasedWork(run);
  expect(calls).toEqual(["queued"]);
});

it("retries an unfinished stop only for the active generation and advances the expanded boundary", async () => {
  const { completeWorkStop } = await import("./work-pause.js");
  const stop = () => applyWorkControl(root, "owner", "stop", "!pause", 100);
  expect(stop().stopped).toEqual([root]);
  expect(stop().stopped).toEqual([root]);
  completeWorkStop("stop");
  expect(stop().stopped).toBeUndefined();
  const expanded = applyWorkControl(root, "owner", "expand", "!pause all", 250);
  expect(blockingPause(root, direct("old", "contact", "id"))).toBeTruthy();
  const fresh = direct("new", "contact", "fresh");
  fresh.context!.timestamp = 251;
  expect(blockingPause(root, fresh)).toBeNull();
  applyWorkControl(root, "owner", "release", `!resume ${expanded.id}`);
  applyWorkControl(root, "owner", "later", "!pause");
  expect(applyWorkControl(root, "owner", "expand", "!pause all").stopped).toBeUndefined();
});

it("keeps a single durable owner through late hold, transport redelivery and concurrent release", async () => {
  const pause = applyWorkControl(child, "owner", "stop", "!pause");
  const receipt = "runtime-start:stable";
  holdPausedInput(child, { prompt: "queued", _workReceipt: receipt }, { receipt: "pending-id", admitted: true });
  holdPausedInput(child, { prompt: "queued" }, { receipt });
  holdPausedInput(child, { prompt: "outcome", _mcpCall: { id: "m", server: "s", tool: "t", status: "done" } });
  applyWorkControl(child, "owner", "release", `!resume ${pause.id}`);
  const delivered: string[] = [];
  const run = async (_name: string, prompt: RuntimeLaunchPrompt) => {
    delivered.push(prompt.prompt);
  };
  await Promise.all([drainReleasedWork(run), drainReleasedWork(run)]);
  expect(delivered).toEqual(["queued"]);
});

it("pages past 100 blocked senders and a capacity refusal to release an unrelated request", async () => {
  const { RuntimeStartCapacityError } = await import("./start-admission.js");
  const target = applyWorkControl(child, "owner", "target", "!pause");
  for (let i = 0; i < 100; i++)
    holdPausedInput(child, {
      prompt: "blocked" + i,
      _turnOrigin: buildSessionRelayTurnOrigin("execute", { agentId: "main", sessionKey: root }),
    });
  applyWorkControl(root, "owner", "source", "!pause");
  holdPausedInput(child, { prompt: "busy" });
  holdPausedInput(child, { prompt: "human" });
  applyWorkControl(child, "owner", "release", `!resume ${target.id}`);
  const attempts: string[] = [];
  await drainReleasedWork(async (_name, prompt) => {
    attempts.push(prompt.prompt);
    if (prompt.prompt === "busy")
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
  });
  expect(attempts).toEqual(["busy", "human"]);
});

it("boot partitions a mixed snapshot once across repeated restarts and releases", async () => {
  const { dbUpsertDaemonRestartEpoch, dbRecordDaemonRestartSessionSnapshot } = await import("../router/router-db.js");
  const { createQueuedRuntimeUserMessage } = await import("./delivery-queue.js");
  const pause = applyWorkControl(root, "owner", "pause", "!pause all", 100);
  const prior = direct("old", "contact", "old");
  prior.context!.timestamp = 90;
  const pendingMessages = [prior, direct("fresh", "contact", "fresh"), direct("started", "contact", "started")].map(
    (p) => createQueuedRuntimeUserMessage(p),
  );
  dbUpsertDaemonRestartEpoch({ restartEpoch: "mixed", reason: "update", createdAt: 390 });
  const snapshot = dbRecordDaemonRestartSessionSnapshot({
    sessionKey: root,
    sessionName: "desk",
    restartEpoch: "mixed",
    stoppedAt: 400,
    nonIdle: true,
    activity: "queued",
    lastActivityAt: 300,
    pendingMessages,
    metadata: { currentTurnPendingIds: [pendingMessages[2]!.pendingId] },
  });
  const boot = () =>
    deliverDaemonRestartSessionEvent(
      { sessionName: "desk", sessionKey: root, reason: "update", kind: "active", restartEpoch: "mixed", snapshot },
      {
        hasDelivery: () => false,
        isTerminalTaskSession: () => false,
        resolveSource: () => undefined,
        markDelivered: () => {},
        publish: async () => {
          throw new Error("must not publish a blanket wake");
        },
      },
    );
  const sent: string[] = [];
  const drain = () =>
    drainReleasedWork(async (_name, prompt) => {
      sent.push(prompt.prompt);
    });
  expect((await boot()).status).toBe("paused");
  closeSessionStore();
  closeRouterDb();
  await boot();
  await Promise.all([drain(), drain()]);
  expect(sent).toEqual(["fresh"]);
  applyWorkControl(root, "owner", "release", `!resume ${pause.id}`);
  expect((await boot()).status).toBe("paused");
  await drain();
  await drain();
  expect(sent).toEqual(["fresh", "old"]);
  expect(getDb().query("SELECT count(*) AS n FROM work_pause_inputs WHERE state='recorded'").get()).toEqual({ n: 1 });
});

it("distinguishes a prepared client id from a provider handoff on restart", async () => {
  const { reconcilePausedSnapshot } = await import("./work-pause.js");
  const { createQueuedRuntimeUserMessage } = await import("./delivery-queue.js");
  const pause = applyWorkControl(child, "owner", "pause", "!pause");
  for (const handedOff of [false, true]) {
    const atom = createQueuedRuntimeUserMessage({ prompt: handedOff ? "attempted" : "prepared" });
    atom.clientMessageId = "client-" + handedOff;
    expect(reconcilePausedSnapshot("boot-" + handedOff, child, () => [atom], [atom.pendingId], handedOff)).toBeTrue();
  }
  applyWorkControl(child, "owner", "resume", `!resume ${pause.id}`);
  const sent: string[] = [];
  await drainReleasedWork(async (_name, prompt) => {
    sent.push(prompt.prompt);
  });
  expect(sent).toEqual(["prepared"]);
});

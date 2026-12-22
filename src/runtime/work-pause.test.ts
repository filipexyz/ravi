import { afterEach, beforeEach, expect, it, spyOn } from "bun:test";
import { createIsolatedRaviState, cleanupIsolatedRaviState } from "../test/ravi-state.js";
import { configStore } from "../config-store.js";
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
  scheduleWorkSuccessors,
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

// COR-N2 (Sonnet 80a90e0): a full page of inputs held for an agent their sessions no longer run must not hide a
// released input of another session: it runs within the same pass, and the held inputs stay waiting.
for (const blocked of [100, 0]) {
  it(`reaches a released input behind ${blocked} inputs held for another agent`, async () => {
    for (let i = 0; i < blocked; i++) {
      const key = `agent:main:held-${i}`;
      getOrCreateSession(key, "main", "/tmp", { name: `held-${i}` });
      const pause = applyWorkControl(key, "owner", `hold-${i}`, "!pause");
      expect(holdPausedInput(key, { prompt: `held-${i}` })).toBeTrue();
      getDb().query("UPDATE sessions SET agent_id='other-agent' WHERE session_key=?").run(key);
      applyWorkControl(key, "owner", `release-${i}`, `!resume ${pause.id}`);
    }
    const pause = applyWorkControl(child, "owner", "hold-eligible", "!pause");
    expect(holdPausedInput(child, { prompt: "eligible" })).toBeTrue();
    applyWorkControl(child, "owner", "release-eligible", `!resume ${pause.id}`);
    const ran: string[] = [];
    const cursor = { position: 0, id: 0 };
    const lane = {
      cursor,
      busy: () => false,
      beforeNext: async () => {},
      canClaim: () => true,
      inLane: async (_name: string, work: () => Promise<void>) => work(),
    };
    await drainReleasedWork(async (_name, prompt) => {
      ran.push(prompt.prompt);
    }, lane);
    expect(ran).toEqual(["eligible"]);
    const states = getDb()
      .query("SELECT state, count(*) AS n FROM work_pause_inputs GROUP BY state ORDER BY state")
      .all();
    expect(states).toEqual(
      blocked
        ? [
            { state: "accepted", n: 1 },
            { state: "waiting", n: blocked },
          ]
        : [{ state: "accepted", n: 1 }],
    );
  });
}

// COR-N4 (Sonnet 80a90e0): the receipt of a held input without an explicit one comes from the input itself, never from
// the queue time recorded with it: the same envelope held twice, a millisecond apart, is one row and runs once.
it("holds the same envelope twice as one input when no receipt is given", async () => {
  const now = spyOn(Date, "now");
  try {
    applyWorkControl(child, "owner", "hold-twice", "!pause");
    const envelope = {
      prompt: "same",
      source: { channel: "slack", accountId: "a", chatId: "C1", sourceMessageId: "m1" },
    };
    now.mockReturnValue(1_000);
    holdPausedInput(child, structuredClone(envelope));
    now.mockReturnValue(1_001);
    holdPausedInput(child, structuredClone(envelope));
    expect(getDb().query("SELECT count(*) AS n FROM work_pause_inputs WHERE session_key=?").get(child)).toEqual({
      n: 1,
    });
    // The row keeps the first hold's queue time.
    const row = getDb().query("SELECT payload FROM work_pause_inputs WHERE session_key=?").get(child) as {
      payload: string;
    };
    expect((JSON.parse(row.payload) as RuntimeLaunchPrompt)._workOriginal?.queuedAt).toBe(1_000);
  } finally {
    now.mockRestore();
  }
});

// COR-N5 (Sonnet 80a90e0): a restored atom moved into a pause keeps the agent it was restored for and its own first
// queue time, not the session's current agent nor the time of the move.
it("keeps a transferred restored atom's agent and first queue time", async () => {
  const { createQueuedRuntimeUserMessage } = await import("./delivery-queue.js");
  const pause = applyWorkControl(child, "owner", "hold-transfer", "!pause");
  const atom = {
    ...createQueuedRuntimeUserMessage({ prompt: "restored" }),
    queuedAt: 1_234,
    restoredFor: { sessionKey: child, agentId: "main" },
  };
  getDb().query("UPDATE sessions SET agent_id='other-agent' WHERE session_key=?").run(child);
  scheduleWorkSuccessors(child, [atom]);
  const rows = getDb().query("SELECT payload FROM work_pause_inputs WHERE session_key=?").all(child) as Array<{
    payload: string;
  }>;
  expect(rows).toHaveLength(1);
  expect((JSON.parse(rows[0]!.payload) as RuntimeLaunchPrompt)._workOriginal).toEqual({
    agentId: "main",
    queuedAt: 1_234,
  });
  expect(pause.id).toBeDefined();
});

// B24 (Codex 80a90e0, second read): the agent changes while the claim runs its lane check, after the claim's first
// read. The read right after the claim puts the row back to waiting; nothing runs; it runs once when the agent returns.
for (const change of ["afterClaim", "stable"] as const) {
  it(`keeps a claimed input waiting when the agent changes during its claim — ${change}`, async () => {
    const pause = applyWorkControl(child, "owner", "hold-claim", "!pause");
    expect(holdPausedInput(child, { prompt: "ordinary" })).toBeTrue();
    applyWorkControl(child, "owner", "release-claim", `!resume ${pause.id}`);
    const assign = (agent: string) =>
      getDb().query("UPDATE sessions SET agent_id=? WHERE session_key=?").run(agent, child);
    let switched = false;
    const ran: string[] = [];
    const lane = {
      busy: () => false,
      beforeNext: async () => {},
      inLane: async (_name: string, work: () => Promise<void>) => work(),
      canClaim: () => {
        if (
          change === "afterClaim" &&
          !switched &&
          getDb().query("SELECT 1 FROM work_pause_inputs WHERE state='claimed'").get()
        ) {
          assign("other-agent");
          switched = true;
        }
        return true;
      },
    };
    const run = async (_name: string, prompt: RuntimeLaunchPrompt) => {
      ran.push(prompt.prompt);
    };
    await drainReleasedWork(run, lane);
    const states = () => getDb().query("SELECT state FROM work_pause_inputs WHERE session_key=?").all(child);
    if (change === "afterClaim") {
      expect(switched).toBeTrue();
      expect(ran).toEqual([]);
      expect(states()).toEqual([{ state: "waiting" }]);
      assign("main");
      await drainReleasedWork(run, lane);
    }
    expect(ran).toEqual(["ordinary"]);
    expect(states()).toEqual([{ state: "accepted" }]);
  });
}

// B24 (Codex 80a90e0, first read): the agent changes after the release selected the row and before its claim. The
// claim's own read refuses it: the row is never claimed, stays waiting and runs once when the agent returns.
it("never claims an input whose agent changed between its selection and its claim", async () => {
  const pause = applyWorkControl(child, "owner", "hold-select", "!pause");
  expect(holdPausedInput(child, { prompt: "ordinary" })).toBeTrue();
  applyWorkControl(child, "owner", "release-select", `!resume ${pause.id}`);
  const db = getDb();
  // The lane check runs once before the claim and once more only after a row was claimed.
  let laneChecks = 0;
  const assign = (agent: string) => db.query("UPDATE sessions SET agent_id=? WHERE session_key=?").run(agent, child);
  const ran: string[] = [];
  let switched = false;
  const lane = {
    busy: () => false,
    beforeNext: async () => {},
    inLane: async (_name: string, work: () => Promise<void>) => {
      // Selected, not yet claimed: the agent changes here.
      if (!switched) {
        assign("other-agent");
        switched = true;
      }
      return work();
    },
    canClaim: () => {
      laneChecks++;
      return true;
    },
  };
  const run = async (_name: string, prompt: RuntimeLaunchPrompt) => {
    ran.push(prompt.prompt);
  };
  await drainReleasedWork(run, lane);
  expect(ran).toEqual([]);
  expect(laneChecks).toBe(1);
  expect(db.query("SELECT state FROM work_pause_inputs WHERE session_key=?").all(child)).toEqual([
    { state: "waiting" },
  ]);
  assign("main");
  await drainReleasedWork(run, lane);
  expect(ran).toEqual(["ordinary"]);
});

// COR-N1 (Sonnet b3b94e5): a paused prompt that names its agent records that agent; its release runs it as that
// agent whatever the session's agent is now, instead of waiting for a change that never comes.
it("releases a paused input that names its agent as that agent", async () => {
  // The named agent exists; a removed one would keep the input waiting (B24 of b3b94e5).
  const config = configStore.getConfig();
  const configured = spyOn(configStore, "getConfig").mockReturnValue({
    ...config,
    agents: { ...config.agents, "other-agent": { id: "other-agent", cwd: "/tmp" } },
  });
  const pause = applyWorkControl(child, "owner", "hold-pinned", "!pause");
  expect(holdPausedInput(child, { prompt: "pinned", _agentId: "other-agent" })).toBeTrue();
  const row = getDb().query("SELECT payload FROM work_pause_inputs WHERE session_key=?").get(child) as {
    payload: string;
  };
  expect((JSON.parse(row.payload) as RuntimeLaunchPrompt)._workOriginal?.agentId).toBe("other-agent");
  applyWorkControl(child, "owner", "release-pinned", `!resume ${pause.id}`);
  getDb().query("UPDATE sessions SET agent_id='third-agent' WHERE session_key=?").run(child);
  const ran: Array<string | undefined> = [];
  try {
    await drainReleasedWork(async (_name, prompt) => {
      ran.push(prompt._agentId);
    });
  } finally {
    configured.mockRestore();
  }
  expect(ran).toEqual(["other-agent"]);
});

// SEG-N1 of 52cfd84: a thread child opened to run as its chosen agent runs as it whatever agent the prompt names, so a
// paused input there is recorded for the chosen agent, not the one the prompt names.
it("records a paused input of a thread child for the child's chosen agent", async () => {
  const { runThreadMutation } = await import("../threads/schema-fence.js");
  const threadChild = "agent:reviewer:slack:dm:D1:thread:222";
  getOrCreateSession(threadChild, "reviewer", "/tmp", { name: "reviewer-thread-222" });
  runThreadMutation(
    getDb(),
    `INSERT INTO slack_thread_lifecycle (request_id, source, status, parent_session_key, parent_session_name,
       account_id, instance_id, platform_chat_id, initial_prompt, child_session_key, child_agent_id, created_at,
       updated_at)
     VALUES ('req-seg-n1-pause', 'action', 'open', 'agent:main:main', 'main', 'ravi-slack', 'ravi-slack', 'D1',
       'review', ?, 'reviewer', ?, ?)`,
    threadChild,
    Date.now(),
    Date.now(),
  );
  const pause = applyWorkControl(threadChild, "owner", "hold-thread", "!pause");
  expect(holdPausedInput(threadChild, { prompt: "relayed", _agentId: "main" })).toBeTrue();
  const row = getDb().query("SELECT payload FROM work_pause_inputs WHERE session_key=?").get(threadChild) as {
    payload: string;
  };
  expect((JSON.parse(row.payload) as RuntimeLaunchPrompt)._workOriginal?.agentId).toBe("reviewer");
  // N2 of c4f0ee1: the release selects it by the same precedence, so it starts once, as the child's agent.
  applyWorkControl(threadChild, "owner", "release-thread", `!resume ${pause.id}`);
  const released: Array<string | undefined> = [];
  await drainReleasedWork(async (_name, prompt) => {
    released.push(prompt._workOriginal?.agentId);
  });
  expect(released).toEqual(["reviewer"]);
});

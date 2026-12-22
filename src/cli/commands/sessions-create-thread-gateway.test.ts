import { afterAll, afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";

// This file runs the real `create-thread` handler, so what it publishes must never reach a NATS server: on a
// machine that runs a daemon, 127.0.0.1:4222 is the real one and a `thread.create` job would open a real Slack
// thread. The URL points at a closed port before any module reads it, and the connection helper fails outright.
process.env.NATS_URL = "nats://127.0.0.1:1";
const realNats = await import("../../nats.js");
let natsConnectAttempts = 0;
mock.module("../../nats.js", () => ({
  ...realNats,
  ensureConnected: async () => {
    natsConnectAttempts++;
    throw new Error("NATS is not available in this test");
  },
}));
afterAll(() => mock.restore());

const { cleanupIsolatedRaviState, createIsolatedRaviState } = await import("../../test/ravi-state.js");
const { dbCreateAgent, dbUpdateAgent, dbUpsertChannel, dbUpsertChat, getDb } = await import(
  "../../router/router-db.js"
);
const { attachChatToSession, getOrCreateSession, getSession, renameSessionName, updateSessionRuntimeProviderOverride } =
  await import("../../router/sessions.js");
const { runWithContext } = await import("../context.js");
const { buildRegistry } = await import("../registry-snapshot.js");
const { dispatch } = await import("../../sdk/gateway/dispatcher.js");
const { returnContractViolationCount } = await import("../../sdk/gateway/return-contract.js");
const { finalizeSlackThreadCreation } = await import("../../channels/slack/thread-lifecycle.js");
const { markSlackThreadRootDelivered } = await import("../../channels/slack/thread-lifecycle-store.js");
const { configureSlackThreadRuntime } = await import("../../channels/slack/thread-runtime.js");
const { SessionCommands, sessionCreateThreadReturnSchema, sessionThreadConfigureReturnSchema } = await import(
  "./sessions.js"
);

const command = buildRegistry([SessionCommands]).commands.find((entry) => entry.fullName === "sessions.create-thread");
if (!command) throw new Error("sessions.create-thread is missing from the real command registry");

const context = {
  contextId: "ctx_create_thread_gateway",
  contextKey: "rctx_create_thread_gateway",
  kind: "test-runtime",
  agentId: "ravi",
  capabilities: [
    { permission: "mutate", objectType: "sessions", objectId: "create-thread", source: "test" },
    // The thread is asked for on behalf of this session, so the caller must be able to reach and change it.
    { permission: "access", objectType: "session", objectId: "main-slack", source: "test" },
    { permission: "modify", objectType: "session", objectId: "main-slack", source: "test" },
    { permission: "access", objectType: "session", objectId: "main-renamed", source: "test" },
    { permission: "modify", objectType: "session", objectId: "main-renamed", source: "test" },
    // `--agent` needs to see the agent: `reviewer` and `strong` are visible, `hidden` is not.
    { permission: "view", objectType: "agent", objectId: "reviewer", source: "test" },
    { permission: "view", objectType: "agent", objectId: "strong", source: "test" },
    // ...and to change it: the child takes the agent's connector mode, remote host and defaults, not only its
    // capabilities.
    { permission: "modify", objectType: "agent", objectId: "reviewer", source: "test" },
    { permission: "modify", objectType: "agent", objectId: "strong", source: "test" },
    // What the `reviewer` agent of these tests holds, so the caller covers it; `strong` holds more.
    { permission: "execute", objectType: "group", objectId: "sessions", source: "test" },
  ],
  metadata: { authorityMode: "delegated" },
  createdAt: Date.now(),
};

let stateDir: string | null = null;

beforeEach(async () => {
  stateDir = await createIsolatedRaviState("ravi-create-thread-gateway-");
  natsConnectAttempts = 0;
  // A Slack DM session of an agent with a pinned runtime, with the credentials the channel needs to open a thread.
  dbCreateAgent({ id: "ravi", cwd: "/tmp/ravi", provider: "codex", model: "gpt-6-astra" });
  dbUpsertChannel({ name: "ravi-slack", provider: "slack", credentialConnection: "test-installation" });
  const parent = getOrCreateSession("agent:ravi:slack:ravi-slack:D1", "ravi", "/tmp/ravi", {
    name: "main-slack",
    channel: "slack",
    chatType: "dm",
    lastChannel: "slack",
    lastTo: "D1",
    lastAccountId: "ravi-slack",
  });
  const chat = dbUpsertChat({ channel: "slack", instanceId: "ravi-slack", platformChatId: "D1", chatType: "dm" });
  attachChatToSession({ sessionKey: parent.sessionKey, chatId: chat.id, role: "primary", setOutputTarget: true });
});

afterEach(async () => {
  await cleanupIsolatedRaviState(stateDir);
  stateDir = null;
});

/** What the gateway answers to `ravi sessions create-thread` when the CLI runs inside an agent turn. */
async function createThread(body: Record<string, unknown>, contextRecord: Record<string, unknown> = context) {
  const result = await dispatch(
    command!,
    { session: "main-slack", ...body },
    {},
    {
      contextRecord: contextRecord as typeof context,
      emitAudit: () => {},
    },
  );
  return { status: result.response.status, body: (await result.response.json()) as Record<string, any> };
}

function count(table: string): number {
  return (getDb().prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
}

/** A repeat tries the pending publish again, which moves the retry time; everything else must be the same. */
function withoutRetryTime(body: Record<string, any>): Record<string, any> {
  const { nextAttemptAt: _nextAttemptAt, ...rest } = body;
  return rest;
}

describe("sessions create-thread through the gateway, with the real handler", () => {
  it("answers 200 with every field the handler returns, so nothing is removed from the declared shape", async () => {
    const violations = returnContractViolationCount();

    const { status, body } = await createThread({ message: "Investigate the branch" });

    expect(status).toBe(200);
    expect(body.error).toBeUndefined();
    // The schema is strict: a field the handler returns and the schema leaves out would not parse here.
    expect(sessionCreateThreadReturnSchema.safeParse(body).error?.issues ?? []).toEqual([]);
    expect(body).toMatchObject({ status: "queued", actionId: "thread.create", origin: null, replayed: false });
    // The gateway removes an undeclared field and counts it; no field was removed.
    expect(returnContractViolationCount()).toBe(violations);
    expect(count("slack_thread_lifecycle")).toBe(1);
    // Publishing is deferred when NATS is down; the thread request still exists and the answer says so.
    expect(natsConnectAttempts).toBeGreaterThan(0);
    expect(body).toMatchObject({ publishedNow: false, publishPending: true });
  });

  it("does not turn a thread that was created into an error when the handler returns a field the schema omits", async () => {
    const original = SessionCommands.prototype.createThread;
    const handler = spyOn(SessionCommands.prototype, "createThread").mockImplementation(async function (
      this: InstanceType<typeof SessionCommands>,
      ...args: Parameters<typeof original>
    ) {
      const created = (await original.apply(this, args)) as Record<string, unknown>;
      // Typed as what the handler is declared to return: the point is a field that type does not have.
      return { ...created, undeclaredByTheSchema: { channel: "whatsapp" } } as unknown as Awaited<
        ReturnType<typeof original>
      >;
    });
    try {
      const violations = returnContractViolationCount();

      const { status, body } = await createThread({ message: "Investigate the branch" });

      // This is the incident: the thread exists, and the caller used to get a 500 "Unrecognized key" for it.
      expect(count("slack_thread_lifecycle")).toBe(1);
      expect(status).toBe(200);
      expect(body.error).toBeUndefined();
      expect(body).not.toHaveProperty("undeclaredByTheSchema");
      expect(sessionCreateThreadReturnSchema.safeParse(body).success).toBe(true);
      expect(returnContractViolationCount()).toBe(violations + 1);
    } finally {
      handler.mockRestore();
    }
  });

  it("returns the request a repeated --idempotency-key created and creates nothing the second time", async () => {
    const violations = returnContractViolationCount();

    const first = await createThread({ message: "Investigate the branch", idempotencyKey: "fix-origin" });
    const again = await createThread({ message: "Investigate the branch", idempotencyKey: "fix-origin" });

    expect(first.status).toBe(200);
    expect(again.status).toBe(200);
    expect(first.body.replayed).toBe(false);
    expect(withoutRetryTime(again.body)).toEqual({ ...withoutRetryTime(first.body), replayed: true });
    expect(sessionCreateThreadReturnSchema.safeParse(again.body).success).toBe(true);
    expect(count("slack_thread_lifecycle")).toBe(1);
    // One outbox job, whatever the number of calls: the job is keyed by the request id.
    expect(count("channel_outbound_publish_jobs")).toBe(1);
    expect(returnContractViolationCount()).toBe(violations);
  });

  it("prints the receipt in text mode, with the caller's key and never the outbox key", async () => {
    const lines: string[] = [];
    const log = spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    });
    let keyed: Awaited<ReturnType<typeof createThread>>;
    let unkeyed: Awaited<ReturnType<typeof createThread>>;
    let keyedOutput: string;
    let unkeyedOutput: string;
    try {
      keyed = await createThread({ message: "Investigate the branch", idempotencyKey: "fix-origin" });
      keyedOutput = lines.join("\n");
      lines.length = 0;
      unkeyed = await createThread({ message: "Review the other branch" });
      unkeyedOutput = lines.join("\n");
    } finally {
      log.mockRestore();
    }

    expect(keyedOutput).toContain("Receipt: queued");
    expect(keyedOutput).toContain(keyed.body.requestId);
    expect(keyedOutput).toContain("--idempotency-key fix-origin");
    // The key of the outbox job is not what --idempotency-key takes: printing it would make a repeat create a thread.
    expect(keyedOutput).not.toContain(keyed.body.idempotencyKey);
    expect(unkeyedOutput).toContain("Receipt: queued");
    expect(unkeyedOutput).toContain(unkeyed.body.requestId);
    expect(unkeyedOutput).toContain("within 2 minutes");
    expect(unkeyedOutput).not.toContain(unkeyed.body.idempotencyKey);
  });

  it("refuses a key that already created another thread with the typed code, and creates nothing", async () => {
    await createThread({ message: "Investigate the branch", idempotencyKey: "fix-origin" });

    const reused = await createThread({ message: "Review the other branch", idempotencyKey: "fix-origin" });

    expect(reused.status).toBeGreaterThanOrEqual(400);
    expect(reused.status).toBeLessThan(500);
    expect(reused.body).toMatchObject({ success: false, error: { code: "THREAD_IDEMPOTENCY_KEY_REUSED" } });
    expect(count("slack_thread_lifecycle")).toBe(1);
    expect(count("channel_outbound_publish_jobs")).toBe(1);
  });

  it("treats the same request repeated without a key as a repeat, and another message as a new thread", async () => {
    const first = await createThread({ message: "Investigate the branch" });
    const repeat = await createThread({ message: "Investigate the branch" });
    const other = await createThread({ message: "Review the other branch" });

    expect(withoutRetryTime(repeat.body)).toEqual({ ...withoutRetryTime(first.body), replayed: true });
    expect(other.body.replayed).toBe(false);
    expect(other.body.requestId).not.toBe(first.body.requestId);
    expect(count("slack_thread_lifecycle")).toBe(2);
    expect(count("channel_outbound_publish_jobs")).toBe(2);
  });

  it("records --clean-context on the thread request, and a clean request is not a repeat of a normal one", async () => {
    const normal = await createThread({ message: "Review the branch" });
    const clean = await createThread({ message: "Review the branch", cleanContext: true });
    const cleanAgain = await createThread({ message: "Review the branch", cleanContext: true });

    expect(clean.status).toBe(200);
    expect(sessionCreateThreadReturnSchema.safeParse(clean.body).error?.issues ?? []).toEqual([]);
    expect(normal.body.child.cleanContext).toBe(false);
    expect(clean.body.child.cleanContext).toBe(true);
    expect(clean.body.replayed).toBe(false);
    expect(clean.body.requestId).not.toBe(normal.body.requestId);
    expect(cleanAgain.body).toMatchObject({ replayed: true, requestId: clean.body.requestId });
    const stored = (id: string) =>
      (
        getDb().prepare("SELECT workspace_instructions FROM slack_thread_lifecycle WHERE request_id = ?").get(id) as {
          workspace_instructions: string | null;
        }
      ).workspace_instructions;
    expect(stored(clean.body.requestId)).toBe("skip");
    expect(stored(normal.body.requestId)).toBeNull();
    expect(count("slack_thread_lifecycle")).toBe(2);
  });

  it("refuses a key that created a normal thread when the repeat asks for a clean one", async () => {
    await createThread({ message: "Review the branch", idempotencyKey: "rev-1" });
    const clean = await createThread({ message: "Review the branch", idempotencyKey: "rev-1", cleanContext: true });

    expect(clean.body).toMatchObject({ success: false, error: { code: "THREAD_IDEMPOTENCY_KEY_REUSED" } });
    expect(count("slack_thread_lifecycle")).toBe(1);
  });

  it("answers a repeat after the parent was renamed with the job the outbox saved, not a conflict with it", async () => {
    // The outbox fingerprints the whole request, including the name of the session that asked: a job rebuilt
    // under the new name would be refused as a different job for the same key.
    await createThread({ message: "Investigate the branch", idempotencyKey: "fix-origin" });
    renameSessionName("agent:ravi:slack:ravi-slack:D1", "main-renamed");

    const again = await createThread({
      message: "Investigate the branch",
      idempotencyKey: "fix-origin",
      session: "main-renamed",
    });

    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ replayed: true });
    expect(count("slack_thread_lifecycle")).toBe(1);
    expect(count("channel_outbound_publish_jobs")).toBe(1);
  });
});

describe("the thread commands that follow create-thread", () => {
  it("returns, for the thread it configures, only fields its command declares", async () => {
    // The result is checked by the gateway after the change is applied, so it is checked here the same way.
    const created = await createThread({ message: "Investigate the branch" });
    const requestId = created.body.requestId as string;
    markSlackThreadRootDelivered({
      requestId,
      providerThreadId: "1713000000.000100",
      canonicalRootMessageId: `root:${requestId}`,
    });
    await finalizeSlackThreadCreation(requestId, {
      publishPrompt: async () => {},
      publishEvent: async () => {},
      publishOutbound: async () => {},
    });

    const result = configureSlackThreadRuntime(
      { parentSession: getSession("agent:ravi:slack:ravi-slack:D1")!, ref: requestId, effort: "ultra" },
      () => {},
    );

    expect(sessionThreadConfigureReturnSchema.safeParse(result).error?.issues ?? []).toEqual([]);
    expect(result).toMatchObject({ status: "configured", changed: true, thread: { requestId, status: "open" } });
  });
});

/** An agent whose only capability is one the test caller holds, and one that holds one more. */
function createReviewerAgents(): void {
  dbCreateAgent({ id: "reviewer", cwd: "/tmp/reviewer-workspace", provider: "claude", model: "opus" });
  dbUpdateAgent("reviewer", {
    defaults: {
      runtimePermissions: {
        profile: "explicit-only",
        capabilities: [{ permission: "execute", objectType: "group", objectId: "sessions" }],
      },
    },
  });
  dbCreateAgent({ id: "strong", cwd: "/tmp/strong" });
  dbUpdateAgent("strong", {
    defaults: {
      runtimePermissions: {
        profile: "explicit-only",
        capabilities: [
          { permission: "execute", objectType: "group", objectId: "sessions" },
          { permission: "execute", objectType: "group", objectId: "agents" },
        ],
      },
    },
  });
}

describe("create-thread --agent", () => {
  it("runs the child as the chosen agent: its directory, its runtime defaults, not the parent's", async () => {
    createReviewerAgents();
    // The parent pinned its own runtime; a child that runs as another agent must not inherit it.
    updateSessionRuntimeProviderOverride("agent:ravi:slack:ravi-slack:D1", "codex");
    const created = await createThread({ message: "Review the PR", agent: "reviewer" });
    expect(created.status).toBe(200);
    expect(sessionCreateThreadReturnSchema.safeParse(created.body).error?.issues ?? []).toEqual([]);
    expect(created.body.child).toMatchObject({ agentId: "reviewer", cleanContext: false });
    // The parent's pinned runtime (codex) is the parent's: a child that runs as another agent takes that agent's.
    expect(created.body.child.providerOverride).toBeNull();
    const requestId = created.body.requestId as string;
    markSlackThreadRootDelivered({ requestId, providerThreadId: "1713000000.000200" });
    await finalizeSlackThreadCreation(requestId, {
      publishPrompt: async () => {},
      publishEvent: async () => {},
      publishOutbound: async () => {},
    });
    const child = getSession("agent:ravi:slack:ravi-slack:D1:thread:1713000000.000200");
    expect(child).toMatchObject({ agentId: "reviewer", agentCwd: "/tmp/reviewer-workspace" });
    expect(
      (
        getDb().prepare("SELECT child_agent_id FROM slack_thread_lifecycle WHERE request_id = ?").get(requestId) as {
          child_agent_id: string | null;
        }
      ).child_agent_id,
    ).toBe("reviewer");
    // A thread as another agent is another request, not a repeat of the same message.
    const plain = await createThread({ message: "Review the PR" });
    expect(plain.body.replayed).toBe(false);
    expect(plain.body.child.agentId).toBeNull();
  });

  it("refuses an unknown agent, one the caller cannot see, one with more power, and any agent from a limited turn", async () => {
    createReviewerAgents();
    dbCreateAgent({ id: "hidden", cwd: "/tmp/hidden" });
    const missing = await createThread({ message: "Review the PR", agent: "ghost" });
    const hidden = await createThread({ message: "Review the PR", agent: "hidden" });
    const stronger = await createThread({ message: "Review the PR", agent: "strong" });
    // A person held below the agent (deny_admin / deny_execute) cannot open a thread as another agent, even one
    // the caller covers: a contact must not steer a thread with another agent's instructions.
    const limited = await createThread(
      { message: "Review the PR", agent: "reviewer" },
      {
        ...context,
        capabilities: [
          ...context.capabilities,
          { permission: "deny_admin", objectType: "system", objectId: "*", source: "test" },
          { permission: "deny_execute", objectType: "executable", objectId: "*", source: "test" },
        ],
      },
    );
    expect(missing.body).toMatchObject({ success: false, error: { code: "THREAD_AGENT_NOT_FOUND" } });
    // An agent the caller cannot see answers like an absent one: the refusal does not tell it exists.
    expect(hidden.body).toMatchObject({ success: false, error: { code: "THREAD_AGENT_NOT_FOUND" } });
    expect(hidden.body.error.message).toBe(missing.body.error.message.replace("ghost", "hidden"));
    expect(stronger.body).toMatchObject({ success: false, error: { code: "THREAD_AGENT_EXCEEDS_CALLER" } });
    expect(stronger.body.error.message).toContain("never runs with more power than the one that opens it");
    expect(limited.body).toMatchObject({ success: false, error: { code: "THREAD_AGENT_NOT_ALLOWED" } });
    expect(limited.body.error.message).toContain("held below its agent");
    // A relay held below its agent, with every grant the agent needs, is refused the same way; one carried by an
    // unrestricted caller is not.
    const heldRelay = await createThread(
      { message: "Review the PR, relayed", agent: "reviewer" },
      { ...context, metadata: { ...context.metadata, relayNarrowing: true } },
    );
    expect(heldRelay.body).toMatchObject({ success: false, error: { code: "THREAD_AGENT_NOT_ALLOWED" } });
    expect(heldRelay.body.error.message).toContain("held below its agent");
    const freeRelay = await createThread(
      { message: "Review the PR, relayed by the operator", agent: "reviewer" },
      { ...context, metadata: { ...context.metadata, relayNarrowing: true, relayCallerUnrestricted: true } },
    );
    expect(freeRelay.status).toBe(200);
    expect(count("slack_thread_lifecycle")).toBe(1);
  });

  it("applies the ceiling to an admin caller: a narrow or wildcard-type deny refuses an agent without it", async () => {
    createReviewerAgents();
    dbCreateAgent({ id: "full", cwd: "/tmp/full" });
    dbUpdateAgent("full", {
      defaults: {
        runtimePermissions: {
          profile: "explicit-only",
          // A wildcard grant (not break-glass, so the test can write it) that a narrow deny reaches into.
          capabilities: [{ permission: "execute", objectType: "group", objectId: "*" }],
        },
      },
    });
    const admin = (deny: { permission: string; objectType: string; objectId: string }) => ({
      ...context,
      capabilities: [
        { permission: "admin", objectType: "system", objectId: "*", source: "test" },
        { ...deny, source: "test" },
      ],
    });
    const narrow = await createThread(
      { message: "Push it", agent: "full" },
      admin({ permission: "deny_execute", objectType: "group", objectId: "agents" }),
    );
    const anyType = await createThread(
      { message: "Push it again", agent: "full" },
      admin({ permission: "deny_execute", objectType: "*", objectId: "agents" }),
    );
    for (const refused of [narrow, anyType]) {
      expect(refused.body).toMatchObject({ success: false, error: { code: "THREAD_AGENT_EXCEEDS_CALLER" } });
      expect(refused.body.error.message).toContain("execute group:*");
    }
    expect(count("slack_thread_lifecycle")).toBe(0);
    // An admin without such a deny covers the agent and opens the thread.
    const plainAdmin = await createThread(
      { message: "Push it, plainly", agent: "full" },
      { ...context, capabilities: [{ permission: "admin", objectType: "system", objectId: "*", source: "test" }] },
    );
    expect(plainAdmin.status).toBe(200);
    expect(plainAdmin.body.child).toMatchObject({ agentId: "full" });
  });

  it("skips the ceiling only for the operator's terminal (no agent, no context); a context never skips it", async () => {
    createReviewerAgents();
    dbCreateAgent({ id: "full", cwd: "/tmp/full" });
    dbUpdateAgent("full", {
      defaults: {
        runtimePermissions: {
          profile: "explicit-only",
          capabilities: [{ permission: "execute", objectType: "group", objectId: "*" }],
        },
      },
    });
    const commands = new SessionCommands() as unknown as {
      queueThread(input: { message: string; sessionOverride: string; childAgent: string }): Promise<{
        payload: { requestId: string };
      } | null>;
    };
    // The operator's terminal: no agent and no context, operator authority. Nothing to compare: it opens the thread.
    // (A shell inside an agent turn carries RAVI_AGENT_ID and friends: clear them, as the operator's terminal is.)
    const saved = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.startsWith("RAVI_")));
    for (const key of Object.keys(saved)) {
      if (key !== "RAVI_STATE_DIR") delete process.env[key];
    }
    let operator: { payload: { requestId: string } } | null;
    try {
      operator = await commands.queueThread({
        message: "Push it from the terminal",
        sessionOverride: "main-slack",
        childAgent: "full",
      });
    } finally {
      Object.assign(process.env, saved);
    }
    expect(operator?.payload.requestId).toBeString();
    expect(count("slack_thread_lifecycle")).toBe(1);
    // Through the gateway there is always a context: an empty one covers nothing and is refused.
    const empty = await createThread(
      { message: "Push it, empty", agent: "full" },
      {
        ...context,
        capabilities: [
          { permission: "admin", objectType: "system", objectId: "*", source: "test" },
          { permission: "deny_execute", objectType: "group", objectId: "agents", source: "test" },
        ],
      },
    );
    expect(empty.body).toMatchObject({ success: false, error: { code: "THREAD_AGENT_EXCEEDS_CALLER" } });
  });

  it("refuses an agent the caller can see and covers but cannot change (view without modify agent:X)", async () => {
    createReviewerAgents();
    // Same capabilities, same visibility: only `modify agent:reviewer` is missing. The child would take the
    // reviewer's connector mode (a shared account), remote host and defaults, which the capability ceiling does
    // not express, so seeing the agent is not enough.
    const viewOnly = await createThread(
      { message: "Review the PR", agent: "reviewer" },
      {
        ...context,
        capabilities: context.capabilities.filter(
          (capability) => !(capability.permission === "modify" && capability.objectType === "agent"),
        ),
      },
    );
    expect(viewOnly.body).toMatchObject({ success: false, error: { code: "THREAD_AGENT_NOT_ALLOWED" } });
    expect(viewOnly.body.error.message).toContain("cannot change agent reviewer (modify agent:reviewer)");
    expect(count("slack_thread_lifecycle")).toBe(0);
    // With the grant back, the same call opens the thread.
    const allowed = await createThread({ message: "Review the PR", agent: "reviewer" });
    expect(allowed.status).toBe(200);
    expect(allowed.body.child).toMatchObject({ agentId: "reviewer" });
  });

  it("refuses to materialize a child whose agent gained a grant after the request was checked", async () => {
    createReviewerAgents();
    const created = await createThread({ message: "Review the PR", agent: "reviewer" });
    expect(created.status).toBe(200);
    const requestId = created.body.requestId as string;
    // The owner grants the reviewer more while the creation is still pending (a restart, a slow Slack root).
    dbUpdateAgent("reviewer", {
      defaults: {
        runtimePermissions: {
          profile: "explicit-only",
          capabilities: [
            { permission: "execute", objectType: "group", objectId: "sessions" },
            { permission: "execute", objectType: "group", objectId: "agents" },
          ],
        },
      },
    });
    markSlackThreadRootDelivered({ requestId, providerThreadId: "1713000000.000300" });
    const finalized = finalizeSlackThreadCreation(requestId, {
      publishPrompt: async () => {},
      publishEvent: async () => {},
      publishOutbound: async () => {},
    });
    await expect(finalized).rejects.toThrow("changed its grants after the request was checked (execute group:agents)");
    expect(getSession("agent:ravi:slack:ravi-slack:D1:thread:1713000000.000300")).toBeNull();
  });

  it("refuses to materialize a child whose agent lost a deny after the request was checked", async () => {
    createReviewerAgents();
    const reviewerWith = (capabilities: Array<{ permission: string; objectType: string; objectId: string }>) =>
      dbUpdateAgent("reviewer", {
        defaults: { runtimePermissions: { profile: "explicit-only", capabilities } },
      });
    reviewerWith([
      { permission: "execute", objectType: "group", objectId: "sessions" },
      { permission: "deny_execute", objectType: "executable", objectId: "git" },
    ]);
    const created = await createThread({ message: "Review the PR, no git", agent: "reviewer" });
    expect(created.status).toBe(200);
    const requestId = created.body.requestId as string;
    // The deny is removed while the creation is pending: the child would run what the request was checked without.
    reviewerWith([{ permission: "execute", objectType: "group", objectId: "sessions" }]);
    markSlackThreadRootDelivered({ requestId, providerThreadId: "1713000000.000500" });
    await expect(
      finalizeSlackThreadCreation(requestId, {
        publishPrompt: async () => {},
        publishEvent: async () => {},
        publishOutbound: async () => {},
      }),
    ).rejects.toThrow("changed its grants after the request was checked (deny_execute executable:git)");
    expect(getSession("agent:ravi:slack:ravi-slack:D1:thread:1713000000.000500")).toBeNull();
  });

  it("reopens a review fallback as the agent the replaced review ran as, never one chosen again", async () => {
    createReviewerAgents();
    const commands = new SessionCommands();
    // The daemon reopens it with its own (operator) scope, not the author's: the agent must come from the record.
    const daemon = {
      contextId: "ctx_daemon_fallback",
      agentId: "ravi",
      context: {
        ...context,
        contextId: "ctx_daemon_fallback",
        capabilities: [{ permission: "admin", objectType: "system", objectId: "*", source: "test" }],
      },
    } as unknown as Parameters<typeof runWithContext>[0];
    const base = {
      authorSessionKey: "agent:ravi:slack:ravi-slack:D1",
      provider: "claude",
      model: "opus",
      effort: "medium",
    };
    const asReviewer = await runWithContext(daemon, () =>
      commands.openReviewFallbackThread({
        ...base,
        message: "Review again",
        idempotencyKey: "fallback-reviewer",
        childAgent: "reviewer",
      }),
    );
    // The replaced review had no agent (the author could not use the reviewer): the fallback stays clean.
    const clean = await runWithContext(daemon, () =>
      commands.openReviewFallbackThread({
        ...base,
        message: "Review again, clean",
        idempotencyKey: "fallback-clean",
      }),
    );
    const row = (requestId: string) =>
      getDb()
        .prepare("SELECT child_agent_id, workspace_instructions FROM slack_thread_lifecycle WHERE request_id = ?")
        .get(requestId) as { child_agent_id: string | null; workspace_instructions: string | null };
    expect(row(asReviewer!.requestId)).toEqual({ child_agent_id: "reviewer", workspace_instructions: null });
    expect(row(clean!.requestId)).toEqual({ child_agent_id: null, workspace_instructions: "skip" });
  });

  it("keeps the replaced review's ceiling: a grant the reviewer gained since refuses the reopened review", async () => {
    createReviewerAgents();
    const original = await createThread({ message: "Review the PR", agent: "reviewer" });
    const originalCeiling = JSON.parse(
      (
        getDb()
          .prepare("SELECT child_agent_ceiling FROM slack_thread_lifecycle WHERE request_id = ?")
          .get(original.body.requestId) as { child_agent_ceiling: string }
      ).child_agent_ceiling,
    );
    // The reviewer gains a grant between the original review and the fallback.
    dbUpdateAgent("reviewer", {
      defaults: {
        runtimePermissions: {
          profile: "explicit-only",
          capabilities: [
            { permission: "execute", objectType: "group", objectId: "sessions" },
            { permission: "execute", objectType: "group", objectId: "agents" },
          ],
        },
      },
    });
    const daemon = {
      contextId: "ctx_daemon_fallback_ceiling",
      agentId: "ravi",
      context: {
        ...context,
        contextId: "ctx_daemon_fallback_ceiling",
        capabilities: [{ permission: "admin", objectType: "system", objectId: "*", source: "test" }],
      },
    } as unknown as Parameters<typeof runWithContext>[0];
    const reopened = await runWithContext(daemon, () =>
      new SessionCommands().openReviewFallbackThread({
        authorSessionKey: "agent:ravi:slack:ravi-slack:D1",
        provider: "claude",
        model: "opus",
        effort: "medium",
        message: "Review again",
        idempotencyKey: "fallback-ceiling",
        childAgent: "reviewer",
        childAgentCeiling: originalCeiling,
      }),
    );
    markSlackThreadRootDelivered({ requestId: reopened!.requestId, providerThreadId: "1713000000.000400" });
    await expect(
      finalizeSlackThreadCreation(reopened!.requestId, {
        publishPrompt: async () => {},
        publishEvent: async () => {},
        publishOutbound: async () => {},
      }),
    ).rejects.toThrow("changed its grants after the request was checked (execute group:agents)");
    expect(getSession("agent:ravi:slack:ravi-slack:D1:thread:1713000000.000400")).toBeNull();
  });

  it("refuses --clean-context together with --agent; each alone still works", async () => {
    createReviewerAgents();
    const both = await createThread({ message: "Review the PR", agent: "reviewer", cleanContext: true });
    // A usage error, not a failure: exit 2.
    expect(both.body).toMatchObject({
      success: false,
      error: { code: "THREAD_AGENT_OPTIONS_CONFLICT" },
      exitCode: 2,
      outcome: "usage_error",
    });
    expect(both.body.error.message).toContain("--clean-context and --agent cannot be used together");
    expect(count("slack_thread_lifecycle")).toBe(0);
    const clean = await createThread({ message: "Review the PR", cleanContext: true });
    expect(clean.status).toBe(200);
    expect(clean.body.child).toMatchObject({ cleanContext: true, agentId: null });
  });
});

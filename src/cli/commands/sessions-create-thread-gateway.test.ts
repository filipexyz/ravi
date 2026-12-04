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
const { dbCreateAgent, dbUpsertChannel, dbUpsertChat, getDb } = await import("../../router/router-db.js");
const { attachChatToSession, getOrCreateSession, getSession, renameSessionName } = await import(
  "../../router/sessions.js"
);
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
    // `--workspace-from` needs to use the agent: modify on `reviewer`; only view on `viewonly`.
    { permission: "modify", objectType: "agent", objectId: "reviewer", source: "test" },
    { permission: "view", objectType: "agent", objectId: "viewonly", source: "test" },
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

describe("create-thread --workspace-from", () => {
  it("reads the chosen agent's instructions, but the child stays the parent's agent in the parent's directory", async () => {
    dbCreateAgent({ id: "reviewer", cwd: "/tmp/reviewer-workspace" });
    const created = await createThread({ message: "Review the PR", workspaceFrom: "reviewer" });
    expect(created.status).toBe(200);
    expect(sessionCreateThreadReturnSchema.safeParse(created.body).error?.issues ?? []).toEqual([]);
    expect(created.body.child).toMatchObject({ workspaceAgentId: "reviewer", cleanContext: false });
    const requestId = created.body.requestId as string;
    markSlackThreadRootDelivered({ requestId, providerThreadId: "1713000000.000200" });
    await finalizeSlackThreadCreation(requestId, {
      publishPrompt: async () => {},
      publishEvent: async () => {},
      publishOutbound: async () => {},
    });
    const child = getSession("agent:ravi:slack:ravi-slack:D1:thread:1713000000.000200");
    // Agent, permissions and working directory (the file boundary of a limited person) stay the parent's;
    // the request carries the workspace whose instructions the runtime reads.
    expect(child).toMatchObject({ agentId: "ravi", agentCwd: "/tmp/ravi" });
    expect(
      (
        getDb()
          .prepare("SELECT workspace_agent_id FROM slack_thread_lifecycle WHERE request_id = ?")
          .get(requestId) as {
          workspace_agent_id: string | null;
        }
      ).workspace_agent_id,
    ).toBe("reviewer");
    // A thread in another workspace is another request, not a repeat of the same message.
    const plain = await createThread({ message: "Review the PR" });
    expect(plain.body.replayed).toBe(false);
    expect(plain.body.child.workspaceAgentId).toBeNull();
  });

  it("refuses an agent that does not exist, one the caller can only see, or any agent from a limited turn", async () => {
    dbCreateAgent({ id: "hidden", cwd: "/tmp/hidden" });
    dbCreateAgent({ id: "viewonly", cwd: "/tmp/viewonly" });
    dbCreateAgent({ id: "reviewer", cwd: "/tmp/reviewer-workspace" });
    const missing = await createThread({ message: "Review the PR", workspaceFrom: "ghost" });
    const hidden = await createThread({ message: "Review the PR", workspaceFrom: "hidden" });
    const viewOnly = await createThread({ message: "Review the PR", workspaceFrom: "viewonly" });
    // A person held below the agent (deny_admin / deny_execute) cannot choose another workspace, even one the
    // agent may use: a contact must not steer a thread with the instructions of an agent above it.
    const limited = await createThread(
      { message: "Review the PR", workspaceFrom: "reviewer" },
      {
        ...context,
        capabilities: [
          ...context.capabilities,
          { permission: "deny_admin", objectType: "system", objectId: "*", source: "test" },
          { permission: "deny_execute", objectType: "executable", objectId: "*", source: "test" },
        ],
      },
    );
    expect(missing.body).toMatchObject({ success: false, error: { code: "THREAD_WORKSPACE_AGENT_NOT_FOUND" } });
    for (const refused of [hidden, viewOnly, limited]) {
      expect(refused.body).toMatchObject({ success: false, error: { code: "THREAD_WORKSPACE_AGENT_NOT_ALLOWED" } });
    }
    expect(limited.body.error.message).toContain("held below its agent");
    expect(count("slack_thread_lifecycle")).toBe(0);
  });
  it("refuses --clean-context together with --workspace-from instead of silently loading the agent's instructions", async () => {
    dbCreateAgent({ id: "reviewer", cwd: "/tmp/reviewer-workspace" });
    const both = await createThread({ message: "Review the PR", workspaceFrom: "reviewer", cleanContext: true });
    expect(both.body).toMatchObject({ success: false, error: { code: "THREAD_WORKSPACE_OPTIONS_CONFLICT" } });
    expect(both.body.error.message).toContain("--clean-context and --workspace-from cannot be used together");
    expect(count("slack_thread_lifecycle")).toBe(0);
    // Each one alone still works.
    const clean = await createThread({ message: "Review the PR", cleanContext: true });
    expect(clean.status).toBe(200);
    expect(clean.body.child).toMatchObject({ cleanContext: true, workspaceAgentId: null });
  });
});

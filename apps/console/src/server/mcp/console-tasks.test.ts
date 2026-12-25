import { createHash, createHmac } from "node:crypto";
import { testRole } from "@/server/console/authorization/test-helpers";
import { describe, expect, test } from "bun:test";

import { ConsoleApiError } from "@/server/console/api-error";
import { listOperationDefinitions, type OperationDefinition, type OperationRunResult } from "@/server/console/operations";

import type { AgentBridge } from "./agent-bridges";
import { mintConfirmation, type ConsumeConfirmationInput } from "./confirmations";
import {
  BACKGROUND_LEASE_MS,
  BACKGROUND_POLL_INTERVAL_MS,
  cancelConsoleMcpTask,
  CLOUD_RUN_DETACHED_MESSAGE,
  CLOUD_RUN_POLL_INTERVAL_MS,
  CLOUD_RUN_TASK_TTL_MS,
  CLOUD_RUNS_GET_OPERATION_ID,
  cloudRunTaskStatus,
  readConsoleMcpTask,
  TASK_RESULT_MAX_BYTES,
  TASK_RETENTION_MS,
  taskIdHash,
  WAITING_FOR_PERSON_MESSAGE,
  type ConsoleMcpTaskView,
  type McpTaskBinding,
  type McpTaskRow,
  type McpTaskStore,
} from "./console-tasks";
import {
  callConsoleMcpTool,
  canonicalInputHash,
  CONSOLE_MCP_SCOPES,
  handleConsoleTasksCancelRequest,
  handleConsoleTasksGetRequest,
  handleConsoleTasksUpdateRequest,
  type ConsoleMcpCaller,
  type ConsoleMcpProtocol,
  type ConsoleMcpToolsDeps,
} from "./console-tools";

// Tasks of the Console MCP endpoint without a database: when a confirmed call becomes a task, the cloud run projection, the
// background lease and the binding of every lookup, with `mcp_tasks` in memory. The real table is exercised by
// `console-tasks.db.test.ts`. See `.ravi/specs/console/mcp-bridges/SPEC.md` (Tasks) and CHECKS.md (Tasks).

const ORG = "11111111-1111-4111-8111-111111111111";
const USER = "22222222-2222-4222-8222-222222222222";
const BRIDGE = "33333333-3333-4333-8333-333333333333";
const OTHER = "77777777-7777-4777-8777-777777777777";
const TOKEN = "aaaaaaaa-0000-4000-8000-000000000001";
const OTHER_TOKEN = "aaaaaaaa-0000-4000-8000-000000000002";
const CLIENT = "cccccccc-0000-4000-8000-00000000000a";
const OTHER_CLIENT = "cccccccc-0000-4000-8000-00000000000b";
const CLIENT_OF_TOKEN: Record<string, string> = { [TOKEN]: CLIENT, [OTHER_TOKEN]: OTHER_CLIENT };
const NOW = Date.parse("2026-11-25T12:00:00Z");
const JTI = "99999999-9999-4999-8999-999999999999";
const KEYS = { current: { id: "k2", key: "current-secret-key" } };
const READ_WRITE = ["read", "write"];
const RUN_ID = "run_0001";
const TASK_ID = `mct_${"B".repeat(43)}`;

const START_OP = definition("ravi.cloud_agents.runs.start", { mcpTask: "cloud_run" });
const PLAIN_START_OP = definition("ravi.cloud_agents.runs.start", {});
const BACKGROUND_OP = definition("ravi.pages.ship", { mcpTask: "background" });

const TASKS_PROTOCOL: ConsoleMcpProtocol = {
  era: "modern",
  version: "2026-07-28",
  client: { elicitationForm: false, elicitationUrl: false, tasks: true, filesUpload: false },
};
const FORM_TASKS_PROTOCOL: ConsoleMcpProtocol = { ...TASKS_PROTOCOL, client: { ...TASKS_PROTOCOL.client, elicitationForm: true } };
const NO_TASKS_PROTOCOL: ConsoleMcpProtocol = { ...TASKS_PROTOCOL, client: { ...TASKS_PROTOCOL.client, tasks: false } };

function definition(id: string, extra: Partial<OperationDefinition>): OperationDefinition {
  return {
    id,
    title: `Title ${id}`,
    description: `Does ${id}`,
    class: "write",
    needsConfirmation: true,
    surfaces: ["mcp"],
    guests: false,
    inputSchema: () => ({ type: "object", properties: { project: { type: "string" }, prompt: { type: "string" } } }),
    ...extra,
  };
}

function caller(overrides: Partial<ConsoleMcpCaller> = {}): ConsoleMcpCaller {
  return {
    organizationId: ORG,
    userId: USER,
    bridgeId: BRIDGE,
    scopes: [CONSOLE_MCP_SCOPES.read, CONSOLE_MCP_SCOPES.write],
    requestId: "req_1",
    tokenId: TOKEN,
    protocol: TASKS_PROTOCOL,
    ...overrides,
  };
}

/** `mcp_tasks` in memory, with the same rules as the table: a terminal row never changes, an expired row is never found. */
function memoryStore() {
  const rows: McpTaskRow[] = [];
  const cleared: string[] = [];
  let failInsert = false;
  const store: McpTaskStore = {
    async insert(row) {
      if (failInsert) throw new Error("insert failed");
      const full: McpTaskRow = {
        id: crypto.randomUUID(),
        refId: null,
        statusMessage: null,
        resultJson: null,
        errorJson: null,
        cancelRequestedAt: null,
        leaseExpiresAt: null,
        commitStartedAt: null,
        status: "working",
        createdAt: new Date(NOW),
        lastUpdatedAt: new Date(NOW),
        ...row,
      } as McpTaskRow;
      rows.push(full);
      return { ...full };
    },
    async findBound(binding, hash, now) {
      const row = rows.find(
        (candidate) =>
          candidate.taskIdHash === hash &&
          candidate.organizationId === binding.organizationId &&
          candidate.bridgeId === binding.bridgeId &&
          candidate.oauthClientId === binding.oauthClientId &&
          candidate.subjectUserId === binding.userId &&
          candidate.expiresAt.getTime() > now.getTime(),
      );
      return row ? { ...row } : null;
    },
    async findById(id) {
      const row = rows.find((candidate) => candidate.id === id);
      return row ? { ...row } : null;
    },
    async updateWorking(id, patch, condition = {}) {
      const row = rows.find((candidate) => candidate.id === id);
      if (!row || row.status !== "working") return null;
      if (condition.uncommitted && row.commitStartedAt) return null;
      if (condition.leaseExpiredBy && !(row.leaseExpiresAt && row.leaseExpiresAt.getTime() <= condition.leaseExpiredBy.getTime())) return null;
      Object.assign(row, patch);
      return { ...row };
    },
    async claimCommit(id, now, leaseExpiresAt) {
      const row = rows.find((candidate) => candidate.id === id);
      if (!row || row.status !== "working" || row.commitStartedAt || row.cancelRequestedAt) return null;
      if (row.leaseExpiresAt && row.leaseExpiresAt.getTime() <= now.getTime()) return null;
      Object.assign(row, { commitStartedAt: now, leaseExpiresAt });
      return { ...row };
    },
    async clearExpiredResults(organizationId) {
      cleared.push(organizationId);
    },
  };
  return {
    store,
    rows,
    cleared,
    failInserts() {
      failInsert = true;
    },
  };
}

function harness(
  input: {
    operations?: OperationDefinition[];
    runOutput?: (call: Parameters<NonNullable<ConsoleMcpToolsDeps["runOperation"]>>[0]) => unknown;
    clock?: { now: number };
    bridgeKind?: unknown;
    bridges?: () => ReadonlyMap<string, AgentBridge>;
    member?: boolean;
  } = {},
) {
  const memory = memoryStore();
  const runs: Array<Parameters<NonNullable<ConsoleMcpToolsDeps["runOperation"]>>[0]> = [];
  const consumed: ConsumeConfirmationInput[] = [];
  const scheduled: Array<() => Promise<void>> = [];
  const clock = input.clock ?? { now: NOW };
  const deps: ConsoleMcpToolsDeps = {
    loadMember: async () =>
      input.member === false ? null : { orgRole: testRole("developer"), email: "ana@example.com", capabilityClasses: READ_WRITE, bridgeKind: input.bridgeKind },
    listOperations: () => input.operations ?? [START_OP],
    runOperation: async (call): Promise<OperationRunResult> => {
      await call.beforeDispatch?.();
      runs.push(call);
      const output = input.runOutput ? input.runOutput(call) : { run: { id: RUN_ID, status: "starting" } };
      if (output instanceof Error) throw output;
      return { id: call.id, class: call.id === CLOUD_RUNS_GET_OPERATION_ID ? "read" : "write", output };
    },
    describeChange: () => [{ label: "prompt", value: "Do it" }],
    validateWriteInput: () => {},
    confirmationKeys: () => KEYS,
    oauthClientId: async (who) => (who.tokenId ? (CLIENT_OF_TOKEN[who.tokenId] ?? null) : null),
    consumeConfirmation: async (record) => {
      if (consumed.some((row) => row.jti === record.jti)) return false;
      consumed.push(record);
      return true;
    },
    now: () => clock.now,
    randomId: () => JTI,
    newTaskId: () => TASK_ID,
    taskStore: memory.store,
    scheduleBackground: (work) => {
      scheduled.push(work);
    },
    bridges: input.bridges,
  };
  return { deps, runs, consumed, scheduled, clock, ...memory };
}

const ARGS = { project: "demo", prompt: "Do it" };

function confirmToken(operationId = START_OP.id, oauthClientId: string | null = CLIENT) {
  return mintConfirmation(
    {
      userId: USER,
      organizationId: ORG,
      bridgeId: BRIDGE,
      oauthClientId,
      operationId,
      stage: "confirm",
      jti: JTI,
      inputHash: canonicalInputHash(ARGS),
      expiresAtMs: NOW + 300_000,
    },
    KEYS,
  );
}

/** A confirmed call with the token, the route of clients without forms. */
function confirmCall(h: ReturnType<typeof harness>, who: ConsoleMcpCaller = caller(), operationId = START_OP.id) {
  return callConsoleMcpTool(who, { operationId, arguments: { ...ARGS, confirmationToken: confirmToken(operationId, who.tokenId ? CLIENT_OF_TOKEN[who.tokenId] ?? null : null) } }, h.deps);
}

const BINDING: McpTaskBinding = { organizationId: ORG, bridgeId: BRIDGE, oauthClientId: CLIENT, userId: USER };
const ACTOR = {
  kind: "member" as const,
  organizationId: ORG,
  userId: USER,
  email: "ana@example.com",
  orgRole: testRole("developer"),
  surface: "mcp" as const,
  requestId: "req_1",
  site: null,
  pagesSessionId: null,
};

describe("When a confirmed call becomes a task", () => {
  test("a cloud run started by a client that declared tasks answers a task; its row is written first, by hash only", async () => {
    const h = harness();
    const result = await confirmCall(h);
    expect(result).toEqual({
      status: "task",
      operationId: START_OP.id,
      class: "write",
      task: {
        taskId: TASK_ID,
        status: "working",
        createdAt: new Date(NOW).toISOString(),
        lastUpdatedAt: new Date(NOW).toISOString(),
        ttlMs: CLOUD_RUN_TASK_TTL_MS,
        pollIntervalMs: CLOUD_RUN_POLL_INTERVAL_MS,
      },
    });
    expect(h.runs).toHaveLength(1);
    expect(h.consumed.map((row) => row.outcome)).toEqual(["used"]);
    expect(h.rows).toHaveLength(1);
    expect(h.rows[0]).toMatchObject({
      taskIdHash: taskIdHash(TASK_ID),
      organizationId: ORG,
      bridgeId: BRIDGE,
      oauthClientId: CLIENT,
      subjectUserId: USER,
      operationId: START_OP.id,
      inputHash: canonicalInputHash(ARGS),
      kind: "cloud_run",
      refId: RUN_ID,
      status: "working",
    });
    expect(JSON.stringify(h.rows)).not.toContain(TASK_ID);
    expect(h.cleared).toEqual([ORG]);
  });

  test("a run that waits for a person starts as working with that message", async () => {
    const h = harness({ runOutput: () => ({ run: { id: RUN_ID, status: "waiting_approval" } }) });
    const result = await confirmCall(h);
    expect(result).toMatchObject({ status: "task", task: { status: "working", statusMessage: WAITING_FOR_PERSON_MESSAGE } });
  });

  test("without the declaration, on the legacy generation, without an OAuth client or without mcpTask: the same synchronous answer", async () => {
    const plain = await confirmCall(harness({ operations: [PLAIN_START_OP] }));
    expect(plain).toEqual({ status: "ok", operationId: START_OP.id, class: "write", output: { run: { id: RUN_ID, status: "starting" } } });
    for (const who of [caller({ protocol: NO_TASKS_PROTOCOL }), caller({ protocol: null }), caller({ protocol: undefined }), caller({ tokenId: null })]) {
      const h = harness();
      expect(await confirmCall(h, who)).toEqual(plain);
      expect(h.rows).toHaveLength(0);
    }
  });

  test("before the confirmation nothing becomes a task: the preview, then the form, carry no task", async () => {
    const h = harness();
    const preview = await callConsoleMcpTool(caller(), { operationId: START_OP.id, arguments: ARGS }, h.deps);
    expect(preview.status).toBe("confirmation_required");
    const form = await callConsoleMcpTool(caller({ protocol: FORM_TASKS_PROTOCOL }), { operationId: START_OP.id, arguments: ARGS }, h.deps);
    expect(form.status).toBe("input_required");
    expect(h.rows).toHaveLength(0);
    expect(h.runs).toHaveLength(0);

    // The person's yes in the form runs it, and the run becomes a task.
    if (form.status !== "input_required") throw new Error("expected a form");
    const accepted = await callConsoleMcpTool(
      caller({ protocol: FORM_TASKS_PROTOCOL }),
      { operationId: START_OP.id, arguments: ARGS, requestState: form.requestState, inputResponses: { confirm: { action: "accept", content: { confirm: true } } } },
      h.deps,
    );
    expect(accepted).toMatchObject({ status: "task", task: { taskId: TASK_ID, status: "working" } });
    expect(h.runs).toHaveLength(1);
  });

  test("an agent run's bridge never gets a task, whatever its client declared", async () => {
    const KIND = "fake_agents";
    const bridge: AgentBridge = {
      kind: KIND,
      deniedOperations: [],
      alwaysAsk: () => false,
      resolve: async () => ({ bridgeId: BRIDGE, project: { id: "p1", slug: "demo" }, runs: [{ id: "r1", writes: "auto" }] }),
      consumeApproval: async () => null,
    };
    const h = harness({ bridgeKind: KIND, bridges: () => new Map([[KIND, bridge]]) });
    const result = await callConsoleMcpTool(caller(), { operationId: START_OP.id, arguments: ARGS }, h.deps);
    expect(result.status).toBe("ok");
    expect(h.rows).toHaveLength(0);
  });

  test("a run that already ended, or an output that names no run, answers the output as without tasks", async () => {
    for (const output of [{ run: { id: RUN_ID, status: "completed" } }, { run: { id: RUN_ID, status: "stopped" } }, { started: true }, null]) {
      const h = harness({ runOutput: () => output });
      expect(await confirmCall(h)).toEqual({ status: "ok", operationId: START_OP.id, class: "write", output });
      expect(h.rows).toHaveLength(0);
    }
  });

  test("a task that cannot be written still answers the run's output: the run started once", async () => {
    const h = harness();
    h.failInserts();
    const result = await confirmCall(h);
    expect(result).toEqual({ status: "ok", operationId: START_OP.id, class: "write", output: { run: { id: RUN_ID, status: "starting" } } });
    expect(h.runs).toHaveLength(1);
  });

  test("a replayed confirmation never starts a second run or a second task", async () => {
    const h = harness();
    await confirmCall(h);
    await expect(confirmCall(h)).rejects.toMatchObject({ status: 409, payload: { error: "confirmation_used" } });
    expect(h.runs).toHaveLength(1);
    expect(h.rows).toHaveLength(1);
  });

  test("only ravi.cloud_agents.runs.start (cloud_run) and ravi.pages.ship (background) may carry mcpTask", () => {
    const allowed: Record<string, string> = { "ravi.cloud_agents.runs.start": "cloud_run", "ravi.pages.ship": "background" };
    for (const operation of listOperationDefinitions()) {
      if (operation.mcpTask === undefined) continue;
      expect({ id: operation.id, mcpTask: operation.mcpTask }).toEqual({ id: operation.id, mcpTask: allowed[operation.id] as "cloud_run" });
    }
  });
});

describe("Cloud run tasks", () => {
  test("every run status maps to a task status", () => {
    expect(cloudRunTaskStatus("starting")).toEqual({ status: "working" });
    expect(cloudRunTaskStatus("running")).toEqual({ status: "working" });
    expect(cloudRunTaskStatus("waiting_approval")).toEqual({ status: "working", statusMessage: WAITING_FOR_PERSON_MESSAGE });
    expect(cloudRunTaskStatus("waiting_input")).toEqual({ status: "working", statusMessage: WAITING_FOR_PERSON_MESSAGE });
    expect(cloudRunTaskStatus("completed")).toEqual({ status: "completed", isError: false });
    expect(cloudRunTaskStatus("failed")).toEqual({ status: "completed", isError: true });
    expect(cloudRunTaskStatus("budget_exceeded")).toEqual({ status: "completed", isError: true });
    expect(cloudRunTaskStatus("stopped")).toEqual({ status: "cancelled", statusMessage: "The cloud run was stopped." });
    // A status a newer cloud agents module adds is never terminal.
    expect(cloudRunTaskStatus("paused")).toEqual({ status: "working" });
  });

  async function startedTask(runStatuses: string[]) {
    const statuses = [...runStatuses];
    const clock = { now: NOW };
    const h = harness({
      clock,
      runOutput: (call) =>
        call.id === CLOUD_RUNS_GET_OPERATION_ID ? { run: { id: RUN_ID, status: statuses.shift() ?? "running", result: "Done." } } : { run: { id: RUN_ID, status: "starting" } },
    });
    await confirmCall(h);
    return h;
  }

  test("each poll reads the run through ravi.cloud_agents.runs.get as the person, and stores the new status", async () => {
    const h = await startedTask(["running", "waiting_input", "completed"]);
    h.clock.now = NOW + 10_000;
    expect(await readConsoleMcpTask(BINDING, ACTOR, TASK_ID, h.deps)).toMatchObject({ status: "working" });
    const reads = h.runs.filter((call) => call.id === CLOUD_RUNS_GET_OPERATION_ID);
    expect(reads).toHaveLength(1);
    expect(reads[0]).toMatchObject({ actor: { userId: USER, surface: "mcp" }, input: { runId: RUN_ID } });
    expect(reads[0]!.confirmed).toBeUndefined();

    h.clock.now = NOW + 20_000;
    const waiting = await readConsoleMcpTask(BINDING, ACTOR, TASK_ID, h.deps);
    expect(waiting).toMatchObject({ status: "working", statusMessage: WAITING_FOR_PERSON_MESSAGE, lastUpdatedAt: new Date(NOW + 20_000).toISOString() });

    h.clock.now = NOW + 30_000;
    const done = await readConsoleMcpTask(BINDING, ACTOR, TASK_ID, h.deps);
    expect(done).toEqual({
      taskId: TASK_ID,
      status: "completed",
      createdAt: new Date(NOW).toISOString(),
      lastUpdatedAt: new Date(NOW + 30_000).toISOString(),
      ttlMs: CLOUD_RUN_TASK_TTL_MS,
      pollIntervalMs: CLOUD_RUN_POLL_INTERVAL_MS,
      outcome: { type: "output", output: { run: { id: RUN_ID, status: "completed", result: "Done." } }, isError: false },
    });
    expect(h.rows[0]!.status).toBe("completed");
    // The run's output is read again on each poll, never stored.
    expect(h.rows[0]!.resultJson).toBeNull();
  });

  test("a failed run or one past its budget completes with isError; a stopped run is cancelled", async () => {
    for (const [status, expected] of [
      ["failed", { status: "completed", outcome: { type: "output", isError: true } }],
      ["budget_exceeded", { status: "completed", outcome: { type: "output", isError: true } }],
      ["stopped", { status: "cancelled", statusMessage: "The cloud run was stopped." }],
    ] as const) {
      const h = await startedTask([status]);
      expect(await readConsoleMcpTask(BINDING, ACTOR, TASK_ID, h.deps)).toMatchObject(expected);
    }
  });

  test("a run the person can no longer read fails the task for good; any other error fails only that poll", async () => {
    for (const [status, code] of [[404, "not_found"], [403, "forbidden"]] as const) {
      const outputs: unknown[] = [new ConsoleApiError(429, { error: "operation_rate_limited" }), new ConsoleApiError(status, { error: code })];
      const h = harness({
        runOutput: (call) => (call.id === CLOUD_RUNS_GET_OPERATION_ID ? outputs.shift() : { run: { id: RUN_ID, status: "starting" } }),
      });
      await confirmCall(h);
      await expect(readConsoleMcpTask(BINDING, ACTOR, TASK_ID, h.deps)).rejects.toMatchObject({ status: 429 });
      expect(h.rows[0]!.status).toBe("working");
      expect(await readConsoleMcpTask(BINDING, ACTOR, TASK_ID, h.deps)).toMatchObject({ status: "failed", error: { code: -32603, message: code } });
      // Terminal: no further read of the run.
      const reads = h.runs.length;
      expect(await readConsoleMcpTask(BINDING, ACTOR, TASK_ID, h.deps)).toMatchObject({ status: "failed" });
      expect(h.runs).toHaveLength(reads);
    }
  });

  test("a completed task follows its run: a follow-up reopens it, the task stays completed and its result is the run as read now", async () => {
    // What the code does today (SPEC, cloud_run: a completed task follows its run). The run completes, a follow-up message
    // (ravi.cloud_agents.runs.message) reopens it, it fails, and then an administrator takes it over so the person can no
    // longer read it.
    const outputs: unknown[] = [
      { run: { id: RUN_ID, status: "completed", result: "Done." } },
      { run: { id: RUN_ID, status: "running", result: "Half way." } },
      { run: { id: RUN_ID, status: "failed", result: "Broke." } },
      new ConsoleApiError(403, { error: "forbidden" }),
    ];
    const clock = { now: NOW };
    const h = harness({ clock, runOutput: (call) => (call.id === CLOUD_RUNS_GET_OPERATION_ID ? outputs.shift() : { run: { id: RUN_ID, status: "starting" } }) });
    await confirmCall(h);

    h.clock.now = NOW + 10_000;
    expect(await readConsoleMcpTask(BINDING, ACTOR, TASK_ID, h.deps)).toMatchObject({
      status: "completed",
      outcome: { type: "output", output: { run: { status: "completed", result: "Done." } }, isError: false },
    });
    const completedAt = new Date(NOW + 10_000).toISOString();

    h.clock.now = NOW + 20_000;
    const reopened = await readConsoleMcpTask(BINDING, ACTOR, TASK_ID, h.deps);
    expect(reopened).toMatchObject({
      status: "completed",
      lastUpdatedAt: completedAt,
      outcome: { type: "output", output: { run: { status: "running", result: "Half way." } }, isError: false },
    });
    expect(reopened.statusMessage).toBeUndefined();

    h.clock.now = NOW + 30_000;
    expect(await readConsoleMcpTask(BINDING, ACTOR, TASK_ID, h.deps)).toMatchObject({
      status: "completed",
      lastUpdatedAt: completedAt,
      outcome: { type: "output", output: { run: { status: "failed", result: "Broke." } }, isError: true },
    });
    expect(h.rows[0]!).toMatchObject({ status: "completed", resultJson: null, errorJson: null });

    // The person can no longer read the run: tasks/get of the completed task answers that read error, and the task stays.
    await expect(readConsoleMcpTask(BINDING, ACTOR, TASK_ID, h.deps)).rejects.toMatchObject({ status: 403, payload: { error: "forbidden" } });
    expect(h.rows[0]!.status).toBe("completed");
  });

  test("tasks/cancel detaches: the task answers cancelled from then on, the run is not stopped or read again", async () => {
    const h = await startedTask(["running"]);
    await cancelConsoleMcpTask(BINDING, TASK_ID, h.deps);
    const runsAfterCancel = h.runs.length;
    const cancelled = await readConsoleMcpTask(BINDING, ACTOR, TASK_ID, h.deps);
    expect(cancelled).toMatchObject({ status: "cancelled", statusMessage: CLOUD_RUN_DETACHED_MESSAGE });
    expect(h.runs).toHaveLength(runsAfterCancel);
    expect(h.runs.map((call) => call.id)).not.toContain("ravi.cloud_agents.runs.stop");
    expect(h.rows[0]!.cancelRequestedAt).toEqual(new Date(NOW));
  });

  test("a finished task stays as it is when cancelled", async () => {
    const h = await startedTask(["completed", "completed"]);
    await readConsoleMcpTask(BINDING, ACTOR, TASK_ID, h.deps);
    await cancelConsoleMcpTask(BINDING, TASK_ID, h.deps);
    expect(h.rows[0]!.status).toBe("completed");
    expect(h.rows[0]!.cancelRequestedAt).toBeNull();
    expect(await readConsoleMcpTask(BINDING, ACTOR, TASK_ID, h.deps)).toMatchObject({ status: "completed" });
  });
});

describe("Background tasks", () => {
  async function started(output: (call: Parameters<NonNullable<ConsoleMcpToolsDeps["runOperation"]>>[0]) => unknown = () => ({ url: "https://p.servico.example.test/" })) {
    const clock = { now: NOW };
    const h = harness({ operations: [BACKGROUND_OP], clock, runOutput: output });
    const result = await confirmCall(h, caller(), BACKGROUND_OP.id);
    return { h, result };
  }

  test("the token is spent and the row written under a lease before the answer; the work runs after it", async () => {
    const { h, result } = await started();
    const expiresAt = NOW + BACKGROUND_LEASE_MS + TASK_RETENTION_MS;
    expect(result).toEqual({
      status: "task",
      operationId: BACKGROUND_OP.id,
      class: "write",
      task: {
        taskId: TASK_ID,
        status: "working",
        createdAt: new Date(NOW).toISOString(),
        lastUpdatedAt: new Date(NOW).toISOString(),
        ttlMs: expiresAt - NOW,
        pollIntervalMs: BACKGROUND_POLL_INTERVAL_MS,
      },
    });
    expect(h.consumed.map((row) => row.jti)).toEqual([JTI]);
    expect(h.runs).toHaveLength(0);
    expect(h.rows[0]).toMatchObject({ kind: "background", status: "working", leaseExpiresAt: new Date(NOW + BACKGROUND_LEASE_MS), expiresAt: new Date(expiresAt) });

    h.clock.now = NOW + 5_000;
    await h.scheduled[0]!();
    expect(h.runs).toHaveLength(1);
    expect(h.runs[0]).toMatchObject({ confirmed: true, idempotencySeed: JTI, input: ARGS });
    const done = await readConsoleMcpTask(BINDING, ACTOR, TASK_ID, h.deps);
    expect(done).toMatchObject({
      status: "completed",
      lastUpdatedAt: new Date(NOW + 5_000).toISOString(),
      ttlMs: NOW + 5_000 + TASK_RETENTION_MS - NOW,
      outcome: { type: "output", output: { url: "https://p.servico.example.test/" }, isError: false },
    });
    // Served for one hour after it finished, then the id is unknown.
    h.clock.now = NOW + 5_000 + TASK_RETENTION_MS;
    await expect(readConsoleMcpTask(BINDING, ACTOR, TASK_ID, h.deps)).rejects.toMatchObject({ status: 404, payload: { error: "task_not_found" } });
  });

  test("a registry error completes the task as a tool error; anything else, or an outcome too large, fails it", async () => {
    const forbidden = await started(() => new ConsoleApiError(403, { error: "operation_forbidden", reason: "No access." }));
    await forbidden.h.scheduled[0]!();
    expect(await readConsoleMcpTask(BINDING, ACTOR, TASK_ID, forbidden.h.deps)).toMatchObject({
      status: "completed",
      outcome: { type: "tool_error", status: 403, error: "operation_forbidden", reason: "No access." },
    });

    const crashed = await started(() => new TypeError("boom"));
    await crashed.h.scheduled[0]!();
    expect(await readConsoleMcpTask(BINDING, ACTOR, TASK_ID, crashed.h.deps)).toMatchObject({ status: "failed", error: { code: -32603, message: "internal_error" } });

    const huge = await started(() => ({ text: "x".repeat(TASK_RESULT_MAX_BYTES) }));
    await huge.h.scheduled[0]!();
    expect(await readConsoleMcpTask(BINDING, ACTOR, TASK_ID, huge.h.deps)).toMatchObject({ status: "failed", error: { code: -32603, message: "result_too_large" } });
    expect(huge.h.rows[0]!.resultJson).toBeNull();
  });

  test("a working task past its lease reads failed interrupted, and a late result does not overwrite it", async () => {
    const { h } = await started();
    h.clock.now = NOW + BACKGROUND_LEASE_MS;
    expect(await readConsoleMcpTask(BINDING, ACTOR, TASK_ID, h.deps)).toMatchObject({ status: "failed", error: { code: -32603, message: "interrupted" } });
    await h.scheduled[0]!();
    expect(h.rows[0]!.status).toBe("failed");
    expect(h.rows[0]!.resultJson).toBeNull();
  });

  test("a cancel before the work dispatches runs nothing; a result after a cancel does not overwrite it", async () => {
    const { h } = await started();
    await cancelConsoleMcpTask(BINDING, TASK_ID, h.deps);
    await h.scheduled[0]!();
    expect(h.runs).toHaveLength(0);
    expect(await readConsoleMcpTask(BINDING, ACTOR, TASK_ID, h.deps)).toMatchObject({ status: "cancelled" });

    const late = harness({ operations: [BACKGROUND_OP] });
    late.deps.runOperation = async (call) => {
      await call.beforeDispatch?.();
      await cancelConsoleMcpTask(BINDING, TASK_ID, late.deps);
      return { id: call.id, class: "write", output: { url: "https://p.servico.example.test/" } };
    };
    await confirmCall(late, caller(), BACKGROUND_OP.id);
    await late.scheduled[0]!();
    expect(late.rows[0]).toMatchObject({ status: "cancelled", resultJson: null });
  });

  test("the commit claim: refused after a cancel or past the lease; once claimed, a cancel or a late poll leaves the task to finish", async () => {
    // A cancel after the dispatch, before the claim: the claim refuses and the irreversible step never runs.
    const refused = harness({ operations: [BACKGROUND_OP] });
    const committed: string[] = [];
    refused.deps.runOperation = async (call) => {
      await call.beforeDispatch?.();
      await cancelConsoleMcpTask(BINDING, TASK_ID, refused.deps);
      await call.beforeCommit?.();
      committed.push(call.id);
      return { id: call.id, class: "write", output: { url: "https://p.servico.example.test/" } };
    };
    await confirmCall(refused, caller(), BACKGROUND_OP.id);
    await refused.scheduled[0]!();
    expect(committed).toHaveLength(0);
    expect(refused.rows[0]).toMatchObject({ status: "cancelled", commitStartedAt: null });

    // Past the lease the task started with: no claim, nothing committed.
    const expired = harness({ operations: [BACKGROUND_OP] });
    expired.deps.runOperation = async (call) => {
      await call.beforeDispatch?.();
      expired.clock.now = NOW + BACKGROUND_LEASE_MS;
      await call.beforeCommit?.();
      committed.push(call.id);
      return { id: call.id, class: "write", output: {} };
    };
    await confirmCall(expired, caller(), BACKGROUND_OP.id);
    await expired.scheduled[0]!();
    expect(committed).toHaveLength(0);
    expect(expired.rows[0]!.commitStartedAt).toBeNull();

    // Claimed: the lease is renewed from the claim, a cancel is acknowledged and changes nothing, a poll past the first lease
    // still reads working, and the task ends with the work's output.
    const claimed = harness({ operations: [BACKGROUND_OP] });
    const seen: unknown[] = [];
    claimed.deps.runOperation = async (call) => {
      await call.beforeDispatch?.();
      claimed.clock.now = NOW + 200_000;
      await call.beforeCommit?.();
      await cancelConsoleMcpTask(BINDING, TASK_ID, claimed.deps);
      claimed.clock.now = NOW + BACKGROUND_LEASE_MS + 1;
      seen.push((await readConsoleMcpTask(BINDING, ACTOR, TASK_ID, claimed.deps)).status);
      return { id: call.id, class: "write", output: { url: "https://p.servico.example.test/" } };
    };
    await confirmCall(claimed, caller(), BACKGROUND_OP.id);
    await claimed.scheduled[0]!();
    expect(seen).toEqual(["working"]);
    expect(claimed.rows[0]).toMatchObject({
      status: "completed",
      cancelRequestedAt: null,
      commitStartedAt: new Date(NOW + 200_000),
      leaseExpiresAt: new Date(NOW + 200_000 + BACKGROUND_LEASE_MS),
    });
    expect(await readConsoleMcpTask(BINDING, ACTOR, TASK_ID, claimed.deps)).toMatchObject({
      status: "completed",
      outcome: { type: "output", output: { url: "https://p.servico.example.test/" }, isError: false },
    });

    // A claimed task whose renewed lease also ran out (the process died mid-commit) reads failed interrupted.
    const died = harness({ operations: [BACKGROUND_OP] });
    died.deps.runOperation = async (call) => {
      await call.beforeDispatch?.();
      await call.beforeCommit?.();
      died.clock.now = NOW + 2 * BACKGROUND_LEASE_MS;
      seen.push(await readConsoleMcpTask(BINDING, ACTOR, TASK_ID, died.deps));
      return { id: call.id, class: "write", output: {} };
    };
    await confirmCall(died, caller(), BACKGROUND_OP.id);
    await died.scheduled[0]!();
    expect(seen[1]).toMatchObject({ status: "failed", error: { code: -32603, message: "interrupted" } });
    expect(died.rows[0]).toMatchObject({ status: "failed" });
  });
});

describe("Every task lookup is bound to its owner", () => {
  test("another bridge, person or OAuth client, an expired or malformed id: the same task_not_found", async () => {
    const h = harness();
    await confirmCall(h);
    const notFound = { status: 404, payload: { error: "task_not_found" } };
    for (const binding of [
      { ...BINDING, bridgeId: OTHER },
      { ...BINDING, userId: OTHER },
      { ...BINDING, organizationId: OTHER },
      { ...BINDING, oauthClientId: OTHER_CLIENT },
    ]) {
      await expect(readConsoleMcpTask(binding, ACTOR, TASK_ID, h.deps)).rejects.toMatchObject(notFound);
      await expect(cancelConsoleMcpTask(binding, TASK_ID, h.deps)).rejects.toMatchObject(notFound);
    }
    for (const id of [`mct_${"C".repeat(43)}`, "mct_short", TASK_ID.toLowerCase(), `${TASK_ID}x`]) {
      await expect(readConsoleMcpTask(BINDING, ACTOR, id, h.deps)).rejects.toMatchObject(notFound);
    }
    h.clock.now = NOW + CLOUD_RUN_TASK_TTL_MS;
    await expect(readConsoleMcpTask(BINDING, ACTOR, TASK_ID, h.deps)).rejects.toMatchObject(notFound);
    expect(h.rows[0]!.status).toBe("working");
  });
});

describe("Task routes", () => {
  const hmacConfig = { currentId: "worker-k1", currentKey: "worker-hmac-secret" };

  function signedRequest(path: string, body: unknown) {
    const bodyText = JSON.stringify(body);
    const timestamp = Math.floor(Date.now() / 1000).toString();
    const signingString = [timestamp, "POST", path, createHash("sha256").update(bodyText).digest("hex")].join("\n");
    return new Request(`https://console.plataforma.example.test${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-request-id": "req_route",
        "x-ravi-hmac-timestamp": timestamp,
        "x-ravi-hmac-key-id": hmacConfig.currentId,
        "x-ravi-hmac-signature": createHmac("sha256", hmacConfig.currentKey).update(signingString).digest("base64"),
      },
      body: bodyText,
    });
  }

  const body = (overrides: Record<string, unknown> = {}) => ({
    organizationId: ORG,
    userId: USER,
    bridgeId: BRIDGE,
    scopes: [CONSOLE_MCP_SCOPES.read],
    tokenId: TOKEN,
    protocol: TASKS_PROTOCOL,
    taskId: TASK_ID,
    ...overrides,
  });

  const routes = [
    ["get", handleConsoleTasksGetRequest],
    ["update", handleConsoleTasksUpdateRequest],
    ["cancel", handleConsoleTasksCancelRequest],
  ] as const;

  test("get answers {task}, update and cancel acknowledge, all with the read scope only", async () => {
    const h = harness();
    await confirmCall(h);
    const got = await handleConsoleTasksGetRequest(signedRequest("/api/internal/mcp/console/tasks/get", body()), { ...h.deps, hmacConfig });
    expect(got.status).toBe(200);
    const json = (await got.json()) as { task: ConsoleMcpTaskView };
    expect(json.task).toMatchObject({ taskId: TASK_ID, status: "working" });
    for (const [name, handler] of routes.slice(1)) {
      const response = await handler(signedRequest(`/api/internal/mcp/console/tasks/${name}`, body()), { ...h.deps, hmacConfig });
      expect(await response.json()).toEqual({ acknowledged: true });
    }
    expect(h.rows[0]!.status).toBe("cancelled");
  });

  test("a foreign OAuth client, no token id, an agent run's bridge: task_not_found; a revoked member: mcp_access_revoked", async () => {
    const h = harness();
    await confirmCall(h);
    for (const [name, handler] of routes) {
      const path = `/api/internal/mcp/console/tasks/${name}`;
      for (const overrides of [{ tokenId: OTHER_TOKEN }, { tokenId: undefined }]) {
        const response = await handler(signedRequest(path, body(overrides)), { ...h.deps, hmacConfig });
        expect({ name, status: response.status, body: await response.json() }).toEqual({ name, status: 404, body: { error: "task_not_found" } });
      }
      const revoked = await handler(signedRequest(path, body()), { ...h.deps, hmacConfig, loadMember: async () => null });
      expect({ name, status: revoked.status, body: await revoked.json() }).toEqual({ name, status: 403, body: { error: "mcp_access_revoked" } });
      const KIND = "fake_agents";
      const agentBridge = { kind: KIND, deniedOperations: [], alwaysAsk: () => false, resolve: async () => null, consumeApproval: async () => null } as AgentBridge;
      const agent = await handler(signedRequest(path, body()), {
        ...h.deps,
        hmacConfig,
        loadMember: async () => ({ orgRole: testRole("developer"), email: null, capabilityClasses: READ_WRITE, bridgeKind: KIND }),
        bridges: () => new Map([[KIND, agentBridge]]),
      });
      expect(agent.status).toBe(404);
      const unscoped = await handler(signedRequest(path, body({ scopes: ["mcp.bridge.connect"] })), { ...h.deps, hmacConfig });
      expect(await unscoped.json()).toEqual({ error: "scope_required", reason: CONSOLE_MCP_SCOPES.read });
    }
    expect(h.rows[0]!.status).toBe("working");
  });

  test("a body without a task id, or a bad signature, runs nothing", async () => {
    const h = harness();
    const missing = await handleConsoleTasksGetRequest(signedRequest("/api/internal/mcp/console/tasks/get", body({ taskId: undefined })), { ...h.deps, hmacConfig });
    expect(missing.status).toBe(400);
    const forged = signedRequest("/api/internal/mcp/console/tasks/get", body());
    const moved = new Request("https://console.plataforma.example.test/api/internal/mcp/console/tasks/cancel", { method: "POST", headers: forged.headers, body: await forged.text() });
    expect((await handleConsoleTasksCancelRequest(moved, { ...h.deps, hmacConfig })).status).toBe(401);
  });
});

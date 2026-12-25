import { testRole, withRoleIds } from "@/server/console/authorization/test-helpers";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, createHmac, randomUUID } from "node:crypto";

import { and, eq, inArray, sql } from "drizzle-orm";

import type { OperationDefinition, OperationRunResult } from "@/server/console/operations";
import { db, schema } from "@/server/db";

import { openMcpDb, purgeExpiredConsoleState } from "../../../workers/mcp/src/db";
import { mintConfirmation } from "./confirmations";
import { CLOUD_RUNS_GET_OPERATION_ID, defaultTaskStore, taskIdHash, TASK_RETENTION_MS, type ConsoleMcpTaskView } from "./console-tasks";
import {
  callConsoleMcpTool,
  canonicalInputHash,
  CONSOLE_MCP_SCOPES,
  handleConsoleTasksCancelRequest,
  handleConsoleTasksGetRequest,
  type ConsoleMcpCaller,
  type ConsoleMcpProtocol,
  type ConsoleMcpToolsDeps,
} from "./console-tools";
import { createBridge } from "./write";

// Tasks of the Console MCP endpoint against a migrated Console database: the `mcp_tasks` row is written before the creation
// answer and holds only the hash of the task id; every lookup is bound to organization, bridge, OAuth client and person, read
// through the real membership and token rows; a revoked member is refused; the lease, the cancel and the expiry are stored; and
// the Worker's daily purge deletes expired tasks and spent confirmations. The operations themselves are stand-ins (the open
// distribution has no cloud agents). Runs only with CORE_TEST_DATABASE_URL (and DATABASE_URL) pointing at that database.
// Creates its own organization, users, project, bridges, OAuth clients and tokens, and deletes them afterwards.
// See `.ravi/specs/console/mcp-bridges/CHECKS.md` (Tasks).
const url = process.env.CORE_TEST_DATABASE_URL;
const describeDb = url ? describe : describe.skip;

const suffix = randomUUID().slice(0, 8);
const orgId = randomUUID();
const project = { id: randomUUID(), slug: `tasks-p-${suffix}` };
const users = { dev: randomUUID(), other: randomUUID() };
const KEYS = { current: { id: "k1", key: "tasks-test-key" } };
const hmacConfig = { currentId: "worker-k1", currentKey: "worker-hmac-secret" };
const RUN_ID = "run_db_0001";
const ARGS = { project: "demo", prompt: "Do it" };

const START_OP: OperationDefinition = {
  id: "ravi.cloud_agents.runs.start",
  title: "Start a cloud agent run",
  description: "Starts a run",
  class: "write",
  needsConfirmation: true,
  surfaces: ["mcp"],
  guests: false,
  inputSchema: () => ({ type: "object", properties: { project: { type: "string" }, prompt: { type: "string" } } }),
  mcpTask: "cloud_run",
};
const BACKGROUND_OP: OperationDefinition = { ...START_OP, id: "ravi.pages.ship", mcpTask: "background" };

const PROTOCOL: ConsoleMcpProtocol = {
  era: "modern",
  version: "2026-07-28",
  client: { elicitationForm: false, elicitationUrl: false, tasks: true, filesUpload: false },
};

let bridgeId = "";
let otherBridgeId = "";
let clientId = "";
let otherClientId = "";
const tokens = { live: randomUUID(), sameClient: randomUUID(), otherClient: randomUUID(), otherBridge: randomUUID(), otherUser: randomUUID() };

async function insertClient(bridge: string) {
  const [row] = await db
    .insert(schema.mcpOAuthClients)
    .values({
      organizationId: orgId,
      projectId: project.id,
      bridgeId: bridge,
      clientId: `client-${randomUUID()}`,
      clientName: "Tasks test client",
      redirectUrisJson: ["http://127.0.0.1/callback"],
    })
    .returning({ id: schema.mcpOAuthClients.id });
  return row!.id;
}

async function insertToken(id: string, input: { bridge: string; client: string; user: string }) {
  const later = new Date(Date.now() + 3_600_000);
  await db.insert(schema.mcpOAuthTokens).values({
    id,
    organizationId: orgId,
    projectId: project.id,
    bridgeId: input.bridge,
    oauthClientId: input.client,
    subjectUserId: input.user,
    accessTokenHash: `access-${randomUUID()}`,
    refreshTokenHash: `refresh-${randomUUID()}`,
    accessTokenExpiresAt: later,
    refreshTokenExpiresAt: later,
    scopesJson: [CONSOLE_MCP_SCOPES.read, CONSOLE_MCP_SCOPES.write],
  });
}

function caller(overrides: Partial<ConsoleMcpCaller> = {}): ConsoleMcpCaller {
  return {
    organizationId: orgId,
    userId: users.dev,
    bridgeId,
    scopes: [CONSOLE_MCP_SCOPES.read, CONSOLE_MCP_SCOPES.write],
    requestId: `req-${randomUUID()}`,
    tokenId: tokens.live,
    protocol: PROTOCOL,
    ...overrides,
  };
}

/** The real membership, token, confirmation and task tables; stand-in operations and a captured background scheduler. */
function harness(runStatus: () => string = () => "starting") {
  const runs: string[] = [];
  const scheduled: Array<() => Promise<void>> = [];
  const deps: ConsoleMcpToolsDeps = {
    listOperations: () => [START_OP, BACKGROUND_OP],
    runOperation: async (call): Promise<OperationRunResult> => {
      await call.beforeDispatch?.();
      runs.push(call.id);
      const output = call.id === BACKGROUND_OP.id ? { url: "https://p.servico.example.test/" } : { run: { id: RUN_ID, status: runStatus() } };
      return { id: call.id, class: call.id === CLOUD_RUNS_GET_OPERATION_ID ? "read" : "write", output };
    },
    describeChange: () => [],
    validateWriteInput: () => {},
    confirmationKeys: () => KEYS,
    scheduleBackground: (work) => {
      scheduled.push(work);
    },
  };
  return { deps, runs, scheduled };
}

async function confirmed(h: ReturnType<typeof harness>, operationId = START_OP.id, who: ConsoleMcpCaller = caller()) {
  const token = mintConfirmation(
    {
      userId: who.userId,
      organizationId: orgId,
      bridgeId: who.bridgeId,
      oauthClientId: clientId,
      operationId,
      stage: "confirm",
      jti: randomUUID(),
      inputHash: canonicalInputHash(ARGS),
      expiresAtMs: Date.now() + 300_000,
    },
    KEYS,
  );
  return callConsoleMcpTool(who, { operationId, arguments: { ...ARGS, confirmationToken: token } }, h.deps);
}

function signedRequest(path: string, body: unknown) {
  const bodyText = JSON.stringify(body);
  const timestamp = Math.floor(Date.now() / 1000).toString();
  const signingString = [timestamp, "POST", path, createHash("sha256").update(bodyText).digest("hex")].join("\n");
  return new Request(`https://console.plataforma.example.test${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-request-id": `req-${randomUUID()}`,
      "x-ravi-hmac-timestamp": timestamp,
      "x-ravi-hmac-key-id": hmacConfig.currentId,
      "x-ravi-hmac-signature": createHmac("sha256", hmacConfig.currentKey).update(signingString).digest("base64"),
    },
    body: bodyText,
  });
}

function routeBody(taskId: string, overrides: Record<string, unknown> = {}) {
  return { organizationId: orgId, userId: users.dev, bridgeId, scopes: [CONSOLE_MCP_SCOPES.read], tokenId: tokens.live, protocol: PROTOCOL, taskId, ...overrides };
}

async function getTask(h: ReturnType<typeof harness>, taskId: string, overrides: Record<string, unknown> = {}) {
  const response = await handleConsoleTasksGetRequest(signedRequest("/api/internal/mcp/console/tasks/get", routeBody(taskId, overrides)), { ...h.deps, hmacConfig });
  return { status: response.status, body: (await response.json()) as { task?: ConsoleMcpTaskView; error?: string } };
}

async function rowOf(taskId: string) {
  const [row] = await db.select().from(schema.mcpTasks).where(eq(schema.mcpTasks.taskIdHash, taskIdHash(taskId)));
  return row;
}

function taskOf(result: Awaited<ReturnType<typeof callConsoleMcpTool>>) {
  if (result.status !== "task") throw new Error(`expected a task, got ${result.status}`);
  return result.task;
}

describeDb("MCP tasks (database)", () => {
  beforeAll(async () => {
    await db.insert(schema.users).values([
      { id: users.dev, primaryEmail: `tasks-${suffix}-dev@example.test`, displayName: "dev" },
      { id: users.other, primaryEmail: `tasks-${suffix}-other@example.test`, displayName: "other" },
    ]);
    await db.insert(schema.organizations).values({ id: orgId, slug: `tasks-${suffix}`, name: "Tasks test" });
    await db.insert(schema.organizationMemberships).values(await withRoleIds([
      { organizationId: orgId, userId: users.dev, role: "developer" },
      { organizationId: orgId, userId: users.other, role: "developer" },
    ]));
    await db.insert(schema.projects).values({ id: project.id, organizationId: orgId, slug: project.slug, name: "Tasks project" });
    for (const target of ["bridge", "other"] as const) {
      const created = await createBridge({
        organizationId: orgId,
        projectId: project.id,
        createdByUserId: users.dev,
        name: `Tasks ${target} ${suffix}`,
        allowedCapabilityClasses: ["read", "write"],
        baseUrl: "https://mcp.test.invalid",
      });
      if (target === "bridge") bridgeId = created.bridge.id;
      else otherBridgeId = created.bridge.id;
    }
    clientId = await insertClient(bridgeId);
    otherClientId = await insertClient(bridgeId);
    const otherBridgeClient = await insertClient(otherBridgeId);
    await insertToken(tokens.live, { bridge: bridgeId, client: clientId, user: users.dev });
    await insertToken(tokens.sameClient, { bridge: bridgeId, client: clientId, user: users.dev });
    await insertToken(tokens.otherClient, { bridge: bridgeId, client: otherClientId, user: users.dev });
    await insertToken(tokens.otherBridge, { bridge: otherBridgeId, client: otherBridgeClient, user: users.dev });
    await insertToken(tokens.otherUser, { bridge: bridgeId, client: clientId, user: users.other });
  });

  afterAll(async () => {
    await db.execute(sql`DELETE FROM audit_events WHERE organization_id = ${orgId}::uuid`);
    await db.execute(sql`DELETE FROM organizations WHERE id = ${orgId}::uuid`);
    await db.delete(schema.users).where(inArray(schema.users.id, Object.values(users)));
  });

  test("the row exists when the task answer is returned, bound to its owner, holding only the id's hash", async () => {
    const h = harness();
    const task = taskOf(await confirmed(h));
    expect(task.taskId).toMatch(/^mct_[A-Za-z0-9_-]{43}$/);
    const row = await rowOf(task.taskId);
    expect(row).toMatchObject({
      organizationId: orgId,
      bridgeId,
      oauthClientId: clientId,
      subjectUserId: users.dev,
      operationId: START_OP.id,
      inputHash: canonicalInputHash(ARGS),
      kind: "cloud_run",
      refId: RUN_ID,
      status: "working",
      pollIntervalMs: 10_000,
      ttlMs: 86_400_000,
    });
    expect(JSON.stringify(row)).not.toContain(task.taskId);
    expect(h.runs).toEqual([START_OP.id]);
  });

  test("without the declaration the call answers the run's output and writes no row", async () => {
    const h = harness();
    const before = await db.select({ id: schema.mcpTasks.id }).from(schema.mcpTasks).where(eq(schema.mcpTasks.organizationId, orgId));
    const result = await confirmed(h, START_OP.id, caller({ protocol: { ...PROTOCOL, client: { ...PROTOCOL.client, tasks: false } } }));
    expect(result).toEqual({ status: "ok", operationId: START_OP.id, class: "write", output: { run: { id: RUN_ID, status: "starting" } } });
    const after = await db.select({ id: schema.mcpTasks.id }).from(schema.mcpTasks).where(eq(schema.mcpTasks.organizationId, orgId));
    expect(after).toHaveLength(before.length);
  });

  test("tasks/get answers its owner through any of its tokens of that client; another bridge, person or client get task_not_found", async () => {
    const statuses = ["starting", "running", "running", "running", "running"];
    const h = harness(() => statuses.shift() ?? "running");
    const task = taskOf(await confirmed(h));

    expect(await getTask(h, task.taskId)).toMatchObject({ status: 200, body: { task: { taskId: task.taskId, status: "working" } } });
    // A refreshed token of the same OAuth client still owns it.
    expect((await getTask(h, task.taskId, { tokenId: tokens.sameClient })).status).toBe(200);
    for (const overrides of [
      { tokenId: tokens.otherClient },
      { tokenId: tokens.otherBridge, bridgeId: otherBridgeId },
      { tokenId: tokens.otherUser, userId: users.other },
    ]) {
      expect(await getTask(h, task.taskId, overrides)).toEqual({ status: 404, body: { error: "task_not_found" } });
    }
    expect(await getTask(h, `mct_${"Z".repeat(43)}`)).toEqual({ status: 404, body: { error: "task_not_found" } });
  });

  test("a suspended (revoked) member is refused before any lookup", async () => {
    const h = harness();
    const task = taskOf(await confirmed(h));
    await db
      .update(schema.organizationMemberships)
      .set({ status: "suspended" })
      .where(and(eq(schema.organizationMemberships.organizationId, orgId), eq(schema.organizationMemberships.userId, users.dev)));
    try {
      expect(await getTask(h, task.taskId)).toEqual({ status: 403, body: { error: "mcp_access_revoked" } });
    } finally {
      await db
        .update(schema.organizationMemberships)
        .set({ status: "active" })
        .where(and(eq(schema.organizationMemberships.organizationId, orgId), eq(schema.organizationMemberships.userId, users.dev)));
    }
  });

  test("cancel stores cancelled; an expired task is unknown", async () => {
    const h = harness(() => "running");
    const task = taskOf(await confirmed(h));
    const response = await handleConsoleTasksCancelRequest(signedRequest("/api/internal/mcp/console/tasks/cancel", routeBody(task.taskId)), { ...h.deps, hmacConfig });
    expect(await response.json()).toEqual({ acknowledged: true });
    const row = await rowOf(task.taskId);
    expect(row!.status).toBe("cancelled");
    expect(row!.cancelRequestedAt).toBeInstanceOf(Date);
    const reads = h.runs.length;
    expect(await getTask(h, task.taskId)).toMatchObject({ status: 200, body: { task: { status: "cancelled" } } });
    expect(h.runs).toHaveLength(reads);

    await db.update(schema.mcpTasks).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(schema.mcpTasks.id, row!.id));
    expect(await getTask(h, task.taskId)).toEqual({ status: 404, body: { error: "task_not_found" } });
  });

  test("a background task past its lease is stored failed interrupted; its late result is dropped", async () => {
    const h = harness();
    const task = taskOf(await confirmed(h, BACKGROUND_OP.id));
    const row = await rowOf(task.taskId);
    expect(row).toMatchObject({ kind: "background", status: "working" });
    expect(row!.leaseExpiresAt!.getTime() - row!.createdAt.getTime()).toBe(300_000);
    await db.update(schema.mcpTasks).set({ leaseExpiresAt: new Date(Date.now() - 1000) }).where(eq(schema.mcpTasks.id, row!.id));

    expect(await getTask(h, task.taskId)).toMatchObject({ status: 200, body: { task: { status: "failed", error: { code: -32603, message: "interrupted" } } } });
    await h.scheduled[0]!();
    const after = await rowOf(task.taskId);
    expect(after).toMatchObject({ status: "failed", resultJson: null, errorJson: { code: -32603, message: "interrupted" } });
  });

  test("a background publish that claimed its commit is never cancelled or interrupted by the old lease; a cancel first stops the claim", async () => {
    const cancel = (h: ReturnType<typeof harness>, taskId: string) =>
      handleConsoleTasksCancelRequest(signedRequest("/api/internal/mcp/console/tasks/cancel", routeBody(taskId)), { ...h.deps, hmacConfig });

    // Claimed: the cancel is acknowledged and changes nothing; a poll past the first lease still reads working; the task
    // ends with the publish's output.
    const h = harness();
    const holder: { taskId?: string } = {};
    const during: unknown[] = [];
    h.deps.runOperation = async (call) => {
      await call.beforeDispatch?.();
      await call.beforeCommit?.();
      const claimed = await rowOf(holder.taskId!);
      expect(claimed!.commitStartedAt).toBeInstanceOf(Date);
      expect(claimed!.leaseExpiresAt!.getTime()).toBeGreaterThan(claimed!.createdAt.getTime() + 300_000 - 1);
      expect(await (await cancel(h, holder.taskId!)).json()).toEqual({ acknowledged: true });
      // A poll that read the row before the claim, with the lease the task started with run out: the statement checks the
      // renewed lease and changes nothing.
      const stale = await defaultTaskStore.updateWorking(
        claimed!.id,
        { status: "failed", errorJson: { code: -32603, message: "interrupted" } },
        { leaseExpiredBy: new Date(claimed!.createdAt.getTime() + 300_000) },
      );
      expect(stale).toBeNull();
      during.push((await getTask(h, holder.taskId!)).body.task?.status);
      return { id: call.id, class: "write", output: { url: "https://p.servico.example.test/" } };
    };
    const task = taskOf(await confirmed(h, BACKGROUND_OP.id));
    holder.taskId = task.taskId;
    await h.scheduled[0]!();
    expect(during).toEqual(["working"]);
    expect(await rowOf(task.taskId)).toMatchObject({ status: "completed", cancelRequestedAt: null, resultJson: { type: "output", output: { url: "https://p.servico.example.test/" }, isError: false } });

    // Cancelled before the claim: the claim refuses and nothing commits.
    const early = harness();
    const committed: string[] = [];
    const earlyHolder: { taskId?: string } = {};
    early.deps.runOperation = async (call) => {
      await call.beforeDispatch?.();
      await cancel(early, earlyHolder.taskId!);
      await call.beforeCommit?.();
      committed.push(call.id);
      return { id: call.id, class: "write", output: {} };
    };
    const earlyTask = taskOf(await confirmed(early, BACKGROUND_OP.id));
    earlyHolder.taskId = earlyTask.taskId;
    await early.scheduled[0]!();
    expect(committed).toHaveLength(0);
    expect(await rowOf(earlyTask.taskId)).toMatchObject({ status: "cancelled", commitStartedAt: null });

    // Past its lease before the claim: no claim, and the poll stores failed interrupted.
    const late = harness();
    const lateHolder: { taskId?: string } = {};
    late.deps.runOperation = async (call) => {
      await call.beforeDispatch?.();
      await db.update(schema.mcpTasks).set({ leaseExpiresAt: new Date(Date.now() - 1000) }).where(eq(schema.mcpTasks.taskIdHash, taskIdHash(lateHolder.taskId!)));
      await call.beforeCommit?.();
      committed.push(call.id);
      return { id: call.id, class: "write", output: {} };
    };
    const lateTask = taskOf(await confirmed(late, BACKGROUND_OP.id));
    lateHolder.taskId = lateTask.taskId;
    await late.scheduled[0]!();
    expect(committed).toHaveLength(0);
    expect((await getTask(late, lateTask.taskId)).body.task).toMatchObject({ status: "failed", error: { message: "interrupted" } });
  });

  test("a finished background task stores its outcome for one hour; a new task clears expired outcomes of the organization", async () => {
    const h = harness();
    const task = taskOf(await confirmed(h, BACKGROUND_OP.id));
    await h.scheduled[0]!();
    const done = await rowOf(task.taskId);
    expect(done).toMatchObject({ status: "completed", resultJson: { type: "output", output: { url: "https://p.servico.example.test/" }, isError: false } });
    expect(Math.abs(done!.expiresAt.getTime() - (done!.lastUpdatedAt.getTime() + TASK_RETENTION_MS))).toBeLessThan(1000);

    await db.update(schema.mcpTasks).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(schema.mcpTasks.id, done!.id));
    taskOf(await confirmed(h));
    expect(await rowOf(task.taskId)).toMatchObject({ resultJson: null, errorJson: null });
  });

  test("the Worker's daily purge deletes expired tasks and confirmations a day past their expiry, nothing else", async () => {
    const h = harness();
    const live = taskOf(await confirmed(h));
    const expired = taskOf(await confirmed(h));
    await db.update(schema.mcpTasks).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(schema.mcpTasks.taskIdHash, taskIdHash(expired.taskId)));
    const confirmation = (hoursAgo: number) => ({
      jti: randomUUID(),
      organizationId: orgId,
      bridgeId,
      subjectUserId: users.dev,
      oauthClientId: clientId,
      operationId: START_OP.id,
      stage: "confirm" as const,
      outcome: "used" as const,
      expiresAt: new Date(Date.now() - hoursAgo * 3_600_000),
    });
    const old = confirmation(25);
    const recent = confirmation(1);
    await db.insert(schema.mcpConfirmations).values([old, recent]);

    const workerDb = openMcpDb({ connectionString: url! } as Parameters<typeof openMcpDb>[0]);
    try {
      const purged = await purgeExpiredConsoleState(workerDb);
      expect(purged.tasks).toBeGreaterThanOrEqual(1);
      expect(purged.confirmations).toBeGreaterThanOrEqual(1);
    } finally {
      await workerDb.close();
    }
    expect(await rowOf(expired.taskId)).toBeUndefined();
    expect(await rowOf(live.taskId)).toBeDefined();
    const left = await db
      .select({ jti: schema.mcpConfirmations.jti })
      .from(schema.mcpConfirmations)
      .where(inArray(schema.mcpConfirmations.jti, [old.jti, recent.jti]));
    expect(left.map((row) => row.jti)).toEqual([recent.jti]);
  });
});

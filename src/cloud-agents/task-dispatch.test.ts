import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";

import { getOrCreateSession, deleteSessionByName } from "../router/sessions.js";
import { nats } from "../nats.js";
import { taskDispatchReturnSchema } from "../cli/commands/operational-return-schemas.js";
import { dbListTaskEvents } from "../tasks/task-db.js";
import { runWithContext } from "../cli/context.js";
import { createRuntimeContext } from "../runtime/context-registry.js";
import { resolveRequesterContextIdFor } from "../runtime/delegated-requester.js";
import { createContact } from "../contacts.js";
import { AGENT_IDENTITY_AUTHORITY_MODE } from "../permissions/agent-identity-permissions-provider.js";
import { dbCreateAgent, getDb } from "../router/router-db.js";
import { runCloudTaskDispatch } from "../cli/cloud-task-dispatch.js";
import { dbSetLibraryAgentOrigin } from "../library/agents-db.js";
import {
  dispatchTask,
  completeTask,
  createTask,
  failTask,
  getTaskDetails,
  reportTaskProgress,
} from "../tasks/service.js";
import type { TaskRecord } from "../tasks/types.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import {
  buildCloudTaskPrompt,
  CLOUD_AGENT_NOT_PUBLISHED,
  CLOUD_TASK_RUN_ACTIVE,
  executeCloudTaskDispatch,
  prepareCloudTaskDispatch,
} from "./task-dispatch.js";
import {
  dbClaimCloudTaskDispatch,
  dbGetActiveCloudTaskRunForTask,
  dbGetCloudTaskDispatch,
  dbGetCloudTaskRun,
} from "./task-runs-db.js";
import { CloudTaskWatcher } from "./task-watcher.js";
import {
  fakeCloudApproval,
  createFakeCloudConsole,
  type FakeCloudConsole,
  fakeCloudSessionOpener,
} from "./test-fixtures.js";

let stateDir: string | null = null;

beforeEach(async () => {
  stateDir = await createIsolatedRaviState("ravi-cloud-task-dispatch-test-");
  dbCreateAgent({ id: "watcher-test", cwd: stateDir! });
  getOrCreateSession("agent:watcher-test:dev-main", "watcher-test", stateDir!, { name: "dev-main" });
});

afterEach(async () => {
  await cleanupIsolatedRaviState(stateDir);
  stateDir = null;
});

/** Captures console.log; returns the call's result or error and the printed lines. */
async function capture<T>(call: () => Promise<T>): Promise<{ result?: T; error?: unknown; lines: string[] }> {
  const lines: string[] = [];
  const original = console.log;
  console.log = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  };
  try {
    return { result: await call(), lines };
  } catch (error) {
    return { error, lines };
  } finally {
    console.log = original;
  }
}

function newTask(): TaskRecord {
  return createTask({ title: "Triage the inbox", instructions: "Label every open ticket.", priority: "normal" }).task;
}

function deps(fake: FakeCloudConsole, found: boolean | "installed" = true, newIdempotencyKey?: () => string) {
  return {
    openSession: fakeCloudSessionOpener(fake),
    findLibraryAgent: async () =>
      found === true ? { ref: "clinica/triage", slug: "triage", project: "clinica", source: "library" as const } : null,
    newIdempotencyKey: newIdempotencyKey ?? (() => "ravi-task:fixed-key"),
    // Task progress without emitting on NATS.
    markInProgress: async (input: { taskId: string; actor: string; message: string }) =>
      reportTaskProgress(input.taskId, { actor: input.actor, message: input.message }),
  };
}

function dispatch(
  fake: FakeCloudConsole,
  task: TaskRecord,
  execute: boolean,
  options: { budget?: string; found?: boolean; informSession?: string | null; newKey?: () => string } = {},
) {
  return capture(() =>
    runCloudTaskDispatch(
      {
        task,
        agentId: "triage",
        ...(options.budget !== undefined ? { budget: options.budget } : {}),
        informSession: options.informSession === undefined ? "dev-main" : options.informSession,
        actor: "dev-main",
        execute,
        asJson: true,
      },
      deps(fake, options.found ?? true, options.newKey),
    ),
  );
}

describe("tasks dispatch --cloud", () => {
  it("does not cache schema preparation across a refused admission", () => {
    const database = getDb();
    const deny = database.transaction(() => {
      expect(dbGetCloudTaskDispatch("not-started")).toBeNull();
      throw new Error("admission refused");
    });
    expect(() => deny.immediate()).toThrow("admission refused");
    expect(() => deny.immediate()).toThrow("admission refused");
    expect(dbGetActiveCloudTaskRunForTask("not-started")).toBeNull();
  });
  it("is braked: prints the plan and starts nothing", async () => {
    const fake = createFakeCloudConsole();
    const task = newTask();
    const outcome = await dispatch(fake, task, false, { budget: "3" });
    expect(outcome.error).toMatchObject({ code: "WRITE_REQUIRES_EXECUTE", exitCode: 3 });
    const envelope = JSON.parse(outcome.lines.join("\n"));
    expect(envelope.error.plan).toMatchObject({
      cloud: true,
      taskId: task.id,
      agentId: "triage",
      library: { ref: "clinica/triage", source: "library" },
      project: "clinica",
      budgetUsd: 3,
      informSession: "dev-main",
    });
    expect(fake.writes()).toHaveLength(0);
    expect(dbGetActiveCloudTaskRunForTask(task.id)).toBeNull();
    expect(getTaskDetails(task.id).task?.status).toBe("open");
  });

  it("starts the run with the task origin, records it and marks the task in progress", async () => {
    const fake = createFakeCloudConsole();
    const task = newTask();
    const outcome = await dispatch(fake, task, true, { budget: "3" });
    expect(outcome.error).toBeUndefined();
    const start = fake.writes()[0]!;
    expect(start.path).toBe("/runs");
    expect(start.body).toMatchObject({
      project: "clinica",
      agent: "triage",
      trigger: "task",
      budgetUsd: 3,
      idempotencyKey: "ravi-task:fixed-key",
      origin: { kind: "task", sessionName: "dev-main", taskId: task.id },
    });
    expect(start.body?.origin).not.toHaveProperty("installationId");
    expect(String(start.body?.prompt)).toBe(buildCloudTaskPrompt(task));
    expect(outcome.result).toMatchObject({ mode: "cloud", cloudRun: { id: "run_1" }, task: { status: "in_progress" } });
    expect(dbGetCloudTaskRun("run_1")).toMatchObject({ taskId: task.id, sessionName: "dev-main", state: "active" });

    // A second dispatch of the same task is refused while the run is open.
    const again = await dispatch(fake, task, true);
    expect(again.error).toMatchObject({ code: CLOUD_TASK_RUN_ACTIVE, exitCode: 1 });
  });

  it("refuses an agent that is not a Library agent", async () => {
    const fake = createFakeCloudConsole();
    const outcome = await dispatch(fake, newTask(), true, { found: false });
    expect(outcome.error).toMatchObject({ code: CLOUD_AGENT_NOT_PUBLISHED, exitCode: 1 });
    expect(JSON.parse(outcome.lines.join("\n")).error.suggestedAction).toContain("ravi agents publish triage");
    expect(fake.writes()).toHaveLength(0);
  });

  it("uses the Library item an agent was installed from", async () => {
    const fake = createFakeCloudConsole();
    dbSetLibraryAgentOrigin("triage", {
      ref: "org/support-triage",
      version: 2,
      contentHash: null,
      agentsMdSha256: null,
      heartbeatMdSha256: null,
      profile: null,
      skills: [],
      installedAt: null,
    });
    const outcome = await dispatch(fake, newTask(), false, { found: false });
    expect(JSON.parse(outcome.lines.join("\n")).error.plan.library).toEqual({
      ref: "org/support-triage",
      source: "installed",
    });
  });

  it("refuses a dispatch without a session for the result", async () => {
    const fake = createFakeCloudConsole();
    const outcome = await dispatch(fake, newTask(), false, { informSession: null });
    expect(outcome.error).toMatchObject({ code: "CLOUD_TASK_SESSION_REQUIRED", exitCode: 2 });
    expect(fake.requests).toHaveLength(0);
  });

  it("refuses a finished task", async () => {
    const fake = createFakeCloudConsole();
    const task = newTask();
    failTask(task.id, { actor: "op", message: "dropped" });
    const outcome = await dispatch(fake, getTaskDetails(task.id).task!, true);
    expect(outcome.error).toMatchObject({ code: "CLOUD_TASK_FINISHED" });
  });

  it("round trip: the watcher finishes the task with the run's result once", async () => {
    const fake = createFakeCloudConsole();
    const task = newTask();
    await dispatch(fake, task, true);
    const run = fake.runs.get("run_1")!;
    run.status = "completed";
    run.result = "12 tickets labeled.";

    const informs: string[] = [];
    const watcher = new CloudTaskWatcher({
      openSession: fakeCloudSessionOpener(fake),
      informSession: async (_session, prompt) => {
        informs.push(prompt);
      },
      finishTask: async (input) => {
        await completeTask(input.taskId, { actor: "cloud-agents", message: input.message });
      },
    });
    await watcher.tickOnce();
    await watcher.tickOnce();
    const finished = getTaskDetails(task.id).task!;
    expect(finished.status).toBe("done");
    expect(finished.summary).toContain("12 tickets labeled.");
    expect(informs).toHaveLength(1);
    expect(fake.runs.get("run_1")!.origin).toMatchObject({ deliveredAt: expect.any(String) });
  });
});

describe("tasks dispatch --cloud: one paid run per dispatch", () => {
  function keys() {
    let n = 0;
    return () => {
      n += 1;
      return `key-${n}`;
    };
  }
  const startKeys = (fake: FakeCloudConsole) =>
    fake
      .writes()
      .filter((request) => request.path === "/runs")
      .map((request) => request.body?.idempotencyKey);

  it("a retry after a lost response sends the same key and gets the same run", async () => {
    const fake = createFakeCloudConsole();
    fake.lostResponses.push({ method: "POST", path: "/runs", times: 1 });
    const task = newTask();
    const newKey = keys();
    const lost = await dispatch(fake, task, true, { newKey });
    expect(lost.error).toBeDefined();
    expect(dbGetCloudTaskDispatch(task.id)).toMatchObject({ state: "pending", idempotencyKey: "key-1" });

    const retry = await dispatch(fake, task, true, { newKey });
    expect(retry.error).toBeUndefined();
    expect(retry.result).toMatchObject({ cloudRun: { id: "run_1" } });
    expect(startKeys(fake)).toEqual(["key-1", "key-1"]);
    expect(fake.runs.size).toBe(1);
    expect(dbGetCloudTaskDispatch(task.id)).toMatchObject({ state: "started", runId: "run_1" });
  });

  it("two concurrent executes start one run", async () => {
    const fake = createFakeCloudConsole();
    const task = newTask();
    const d = deps(fake, true, keys());
    const input = { task, agentId: "triage", informSession: "dev-main" };
    const [a, b] = await Promise.all([prepareCloudTaskDispatch(input, d), prepareCloudTaskDispatch(input, d)]);
    const runs = await Promise.all([executeCloudTaskDispatch(a), executeCloudTaskDispatch(b)]);
    expect(runs.map((run) => run.id)).toEqual(["run_1", "run_1"]);
    expect(startKeys(fake)).toEqual(["key-1", "key-1"]);
    expect(fake.runs.size).toBe(1);
  });

  it("an ambiguous 503 keeps the key and blocks local materialization", async () => {
    const fake = createFakeCloudConsole();
    fake.failures.push({
      method: "POST",
      path: "/runs",
      status: 503,
      body: { error: { code: "provider_error" } },
      times: 1,
    });
    const task = newTask();
    const newKey = keys();
    expect((await dispatch(fake, task, true, { newKey })).error).toBeDefined();
    expect(dbGetCloudTaskDispatch(task.id)?.state).toBe("pending");
    await expect(dispatchTask(task.id, { agentId: "triage", sessionName: "local-copy" })).rejects.toThrow(
      "Remote start",
    );
    expect((await dispatch(fake, task, true, { newKey, budget: "10" })).error).toBeDefined();
    expect(fake.writes()).toHaveLength(1);
    expect((await dispatch(fake, task, true, { newKey })).error).toBeUndefined();
    expect(startKeys(fake)).toEqual(["key-1", "key-1"]);
  });

  it("the watcher adopts the run of a lost start, and a later dispatch is refused", async () => {
    const fake = createFakeCloudConsole();
    fake.lostResponses.push({ method: "POST", path: "/runs", times: 1 });
    const task = newTask();
    await dispatch(fake, task, true, { newKey: keys() });
    expect(dbGetCloudTaskRun("run_1")).toBeNull();

    const watcher = new CloudTaskWatcher({ openSession: fakeCloudSessionOpener(fake), informSession: async () => {} });
    // A matching task id (even at the same time) cannot establish attempt identity.
    expect(await watcher.tickOnce()).toMatchObject({ adopted: 0 });
    const original = fake.runs.get("run_1")!;
    fake.runs.clear();
    for (let i = 0; i < 100; i++)
      fake.runs.set("page_" + i, { ...original, id: "page_" + i, idempotencyKey: "different-" + i });
    fake.runs.set("run_1", { ...original, idempotencyKey: "key-1" });
    expect(await watcher.tickOnce()).toMatchObject({ adopted: 1 });
    const list = fake.requests.find((request) => request.method === "GET" && request.path === "/runs");
    expect(list?.query.get("origin")).toBe("installation");
    expect(dbGetCloudTaskRun("run_1")).toMatchObject({
      taskId: task.id,
      sessionName: "dev-main",
      installationId: "inst-1",
      organizationId: "org-1",
      state: "active",
    });
    expect(dbGetCloudTaskDispatch(task.id)).toMatchObject({ state: "started", runId: "run_1" });
    expect((await dispatch(fake, task, true)).error).toMatchObject({ code: CLOUD_TASK_RUN_ACTIVE });
    expect(fake.runs.size).toBe(101);
    expect(fake.requests.some((r) => r.query.get("cursor") === "c100")).toBe(true);
  });

  it("defers adoption across scans and rejects a conflicting origin on the last page", async () => {
    const fake = createFakeCloudConsole();
    fake.lostResponses.push({ method: "POST", path: "/runs", times: 1 });
    const task = newTask();
    await dispatch(fake, task, true, { newKey: keys() });
    const run = fake.runs.get("run_1")!;
    run.idempotencyKey = "key-1";
    for (let i = 1; i < 300; i++) fake.runs.set("p" + i, { ...run, id: "p" + i, idempotencyKey: "unused-" + i });
    fake.runs.set("conflict", {
      ...run,
      id: "conflict",
      origin: { kind: "task", taskId: "different", sessionName: "dev-main", installationId: "inst-1" },
    });
    const watcher = new CloudTaskWatcher({ openSession: fakeCloudSessionOpener(fake) });
    expect(await watcher.tickOnce()).toMatchObject({ adopted: 0, errors: 0 });
    expect(fake.requests.filter((r) => r.path === "/runs" && r.method === "GET")).toHaveLength(3);
    expect(await watcher.tickOnce()).toMatchObject({ adopted: 0, errors: 0 });
    expect(fake.requests.some((r) => r.query.get("cursor") === "c300")).toBe(true);
    expect(dbGetCloudTaskDispatch(task.id)?.state).toBe("pending");
    fake.runs.delete("conflict");
    expect(await watcher.tickOnce()).toMatchObject({ adopted: 1 });
  });

  it("a missing or truncated list never releases an uncertain claim", async () => {
    const fake = createFakeCloudConsole();
    const task = newTask();
    dbClaimCloudTaskDispatch(
      {
        taskId: task.id,
        agentId: "triage",
        sessionName: "dev-main",
        project: "clinica",
        installationId: "inst-1",
        organizationId: "org-1",
      },
      { newKey: () => "old-key", now: Date.now() - 20 * 60_000 },
    );
    const watcher = new CloudTaskWatcher({ openSession: fakeCloudSessionOpener(fake) });
    expect(await watcher.tickOnce()).toMatchObject({ adopted: 0, errors: 0 });
    expect(dbGetCloudTaskDispatch(task.id)?.state).toBe("pending");
    await dispatch(fake, task, true, { newKey: () => "new-key" });
    expect(startKeys(fake)).toEqual([]);
  });
});

for (const mode of ["paused", "concurrent", "not_ready"] as const) {
  it(`keeps the registered run identity through the default progress path (${mode})`, async () => {
    const fake = createFakeCloudConsole();
    const task = newTask();
    if (mode === "not_ready") {
      const prerequisite = newTask();
      dbGetCloudTaskDispatch(task.id);
      getDb().exec(`CREATE TEMP TRIGGER wait_after_record AFTER INSERT ON cloud_agent_task_runs BEGIN
        INSERT INTO task_dependencies(task_id,depends_on_task_id,created_at) VALUES(NEW.task_id,'${prerequisite.id}',123);
      END`);
    }
    if (mode === "paused") {
      dbGetCloudTaskDispatch(task.id);
      getDb().exec(`CREATE TEMP TRIGGER pause_after_record AFTER INSERT ON cloud_agent_task_runs BEGIN
        UPDATE tasks SET status='blocked',blocker_reason='hold' WHERE id=NEW.task_id;
      END`);
    }
    const emit = spyOn(nats, "emit").mockResolvedValue(undefined);
    try {
      const d = deps(fake);
      const start = () =>
        runCloudTaskDispatch(
          { task, agentId: "triage", informSession: "dev-main", actor: "tester", execute: true, asJson: true },
          { openSession: d.openSession, findLibraryAgent: d.findLibraryAgent },
        );
      const result = await capture(() => Promise.all(mode !== "concurrent" ? [start()] : [start(), start()]));
      expect(result.error).toBeUndefined();
      expect(result.result?.map((r) => r.localProgress).sort()).toEqual(
        mode !== "concurrent" ? [mode] : ["already_in_progress", "applied"],
      );
      expect(result.result?.every((r) => r.cloudRun.id === "run_1")).toBe(true);
      expect(taskDispatchReturnSchema.safeParse(result.result?.[0]).success).toBe(true);
      if (mode === "not_ready")
        expect(result.result?.[0]).toMatchObject({ event: null, localEmission: "not_attempted" });
      if (mode === "paused") expect(result.result?.[0]).toMatchObject({ task: { status: "blocked" }, event: null });
      expect(fake.runs.size).toBe(1);
      expect(dbListTaskEvents(task.id).filter((e) => e.type === "task.progress")).toHaveLength(
        mode !== "concurrent" ? 0 : 1,
      );
    } finally {
      emit.mockRestore();
    }
  });
}

it("checks each durable cloud claim field independently", () => {
  const claim = {
    taskId: newTask().id,
    binding: "stamp",
    agentId: "triage",
    project: "clinica",
    sessionName: "regular",
    installationId: "one",
    organizationId: "org",
  };
  const original = dbClaimCloudTaskDispatch(claim);
  for (const key of ["originKey", "binding", "agentId", "project", "sessionName", "installationId", "organizationId"]) {
    expect(() => dbClaimCloudTaskDispatch({ ...claim, [key]: "other" })).toThrow("binding");
    expect(dbGetCloudTaskDispatch(claim.taskId)?.idempotencyKey).toBe(original.idempotencyKey);
  }
});

it("returns the registered run when progress emission fails", async () => {
  const fake = createFakeCloudConsole();
  const task = newTask();
  const d = deps(fake);
  const emit = spyOn(nats, "emit").mockRejectedValue(new Error("disconnected"));
  try {
    const outcome = await capture(() =>
      runCloudTaskDispatch(
        { task, agentId: "triage", informSession: "dev-main", actor: "tester", execute: true, asJson: true },
        { openSession: d.openSession, findLibraryAgent: d.findLibraryAgent },
      ),
    );
    expect(outcome.error).toBeUndefined();
    expect(JSON.parse(outcome.lines.join("\n"))).toMatchObject({
      cloudRun: { id: "run_1" },
      localProgress: "applied",
      localEmission: "failed",
      task: { status: "in_progress" },
    });
    expect(fake.runs.size).toBe(1);
    expect(dbGetCloudTaskDispatch(task.id)?.runId).toBe("run_1");
    expect(dbListTaskEvents(task.id).filter((e) => e.type === "task.progress")).toHaveLength(1);
  } finally {
    emit.mockRestore();
  }
});

it("binds the paid start to the verified requester before retrying the fake Console", async () => {
  const agentId = "requester-test";
  dbCreateAgent({ id: agentId, cwd: stateDir! });
  const task = createTask({ title: "Check", instructions: "Inspect", createdByAgentId: agentId }).task;
  const fake = createFakeCloudConsole();
  fake.lostResponses.push({ method: "POST", path: "/runs", times: 1 });
  const contacts = ["5511900077881", "5511900077882"].map((phone) => createContact({ phone, name: "Example" }));
  const turns = [contacts[0]!, contacts[1]!, contacts[0]!].map((contact) => {
    const context = createRuntimeContext({
      kind: "turn-runtime",
      agentId,
      metadata: {
        actorPrincipal: `contact:${contact.id}`,
        actorResolution: "resolved",
        actor: { actorType: "contact", contactId: contact.id },
        authorityMode: AGENT_IDENTITY_AUTHORITY_MODE,
        turnProvenance: { origin: "human" },
      },
    });
    expect(resolveRequesterContextIdFor(context)).toBe(context.contextId);
    return { agentId, context };
  });
  const prepared = await prepareCloudTaskDispatch({ task, agentId: "triage", informSession: "dev-main" }, deps(fake));
  const start = (i: number) => runWithContext(turns[i]!, () => executeCloudTaskDispatch(prepared));
  await expect(start(0)).rejects.toThrow();
  expect(dbGetCloudTaskDispatch(task.id)?.state).toBe("pending");
  await expect(start(1)).rejects.toThrow("binding");
  expect(fake.writes()).toHaveLength(1);
  expect((await start(2)).id).toBe("run_1");
  expect(fake.runs.size).toBe(1);
});

it("refuses a changed recipient before claiming a paid start", async () => {
  const fake = createFakeCloudConsole();
  const task = newTask();
  const prepared = await prepareCloudTaskDispatch({ task, agentId: "triage", informSession: "dev-main" }, deps(fake));
  deleteSessionByName("dev-main");
  getOrCreateSession("agent:watcher-test:other", "watcher-test", stateDir!, { name: "dev-main" });
  await expect(executeCloudTaskDispatch(prepared)).rejects.toThrow("recipient");
  expect(dbGetCloudTaskDispatch(task.id)).toBeNull();
  expect(fake.writes()).toHaveLength(0);
});

for (const lost of [false, true]) {
  it(`pins the approval and result recipient before POST (lost=${lost})`, async () => {
    const fake = createFakeCloudConsole();
    const task = newTask();
    if (lost) fake.lostResponses.push({ method: "POST", path: "/runs", times: 1 });
    const prepared = await prepareCloudTaskDispatch({ task, agentId: "triage", informSession: "dev-main" }, deps(fake));
    const client = prepared.session.client;
    const start = client.startRun.bind(client);
    const key = "agent:watcher-test:dev-main";
    client.startRun = async (body) => {
      expect(dbGetCloudTaskDispatch(task.id)?.originKey).toBe(key);
      expect(deleteSessionByName("dev-main")).toBe(true);
      getOrCreateSession("agent:watcher-test:other", "watcher-test", stateDir!, { name: "dev-main" });
      return start(body);
    };
    if (lost) {
      await expect(executeCloudTaskDispatch(prepared)).rejects.toThrow();
      const retry = await prepareCloudTaskDispatch({ task, agentId: "triage", informSession: "dev-main" }, deps(fake));
      await expect(executeCloudTaskDispatch(retry)).rejects.toThrow("binding");
      expect(fake.writes()).toHaveLength(1);
    } else await executeCloudTaskDispatch(prepared);
    const run = fake.runs.get("run_1")!;
    Object.assign(run, {
      idempotencyKey: "ravi-task:fixed-key",
      status: "waiting_approval",
      approvals: [fakeCloudApproval()],
    });
    const sent: string[] = [];
    const tick = () =>
      new CloudTaskWatcher({
        openSession: fakeCloudSessionOpener(fake),
        informSession: async (name) => {
          sent.push(name);
        },
        finishTask: async () => {},
      }).tickOnce();
    if (lost) expect(await tick()).toMatchObject({ adopted: 1 });
    expect(await tick()).toMatchObject({ relayed: 0, errors: 1 });
    expect(dbGetCloudTaskRun("run_1")?.relayedApprovals).toEqual([]);
    expect(dbGetCloudTaskDispatch(task.id)?.state).toBe("started");
    run.status = "completed";
    expect(await tick()).toMatchObject({ acknowledged: 0 });
    expect(sent).toEqual([]);
    deleteSessionByName("dev-main");
    getOrCreateSession(key, "watcher-test", stateDir!, { name: "dev-main" });
    expect(await tick()).toMatchObject({ acknowledged: 1 });
    expect(sent).toEqual(["dev-main"]);
  });
}

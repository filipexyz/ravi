import { afterEach, beforeEach, expect, it } from "bun:test";
import { nats } from "../nats.js";
import { createContact } from "../contacts.js";
import { AGENT_IDENTITY_AUTHORITY_MODE } from "../permissions/agent-identity-permissions-provider.js";
import { runWithContext, type ToolContext } from "../cli/context.js";
import { dbCreateAgent, getDb } from "../router/router-db.js";
import { getSessionByName } from "../router/sessions.js";
import { createRuntimeContext, revokeRuntimeContext } from "../runtime/context-registry.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import { completeTask, createTask, dispatchTask, getDefaultTaskSessionName, queueTaskLaunch } from "./service.js";
import { executeCloudTaskDispatch, type PreparedCloudTaskDispatch } from "../cloud-agents/task-dispatch.js";
import { dbClaimCloudTaskDispatch, dbRecordCloudTaskRun } from "../cloud-agents/task-runs-db.js";
import { setTaskSessionPromptPublisherForTests } from "./session-publisher.js";
import {
  dbAddTaskDependency,
  dbArchiveTask,
  dbCompleteTask,
  dbDecideTask,
  dbDispatchTask,
  dbGetTaskLaunchPlan,
  dbListTaskEvents,
  dbSetTaskLaunchPlan,
  dbBlockTask,
  dbGetActiveAssignment,
  dbGetTask,
  dbSetTaskRequesterContext,
} from "./task-db.js";
import type { VmDispatch, VmEnvelope, VmReceipt } from "./vm-executor.js";

let dir: string | null = null;
let publications = 0;
beforeEach(async () => {
  dir = await createIsolatedRaviState("ravi-vm-test-");
  dbCreateAgent({ id: "tester", cwd: dir });
  publications = 0;
  setTaskSessionPromptPublisherForTests(async () => {
    publications++;
  });
});
afterEach(async () => {
  setTaskSessionPromptPublisherForTests();
  await cleanupIsolatedRaviState(dir);
  dir = null;
});

function fixture(options: { profileId?: string } = {}) {
  const contact = createContact({ phone: "5511900077999", name: "Example" });
  const makeTurn = () =>
    createRuntimeContext({
      kind: "turn-runtime",
      agentId: "tester",
      metadata: {
        actorPrincipal: `contact:${contact.id}`,
        actorResolution: "resolved",
        actor: { actorType: "contact", contactId: contact.id },
        authorityMode: AGENT_IDENTITY_AUTHORITY_MODE,
        turnProvenance: { origin: "human" },
      },
    });
  const turn = makeTurn();
  const task = createTask({
    title: "Private title",
    instructions: "Private content",
    priority: "normal",
    ...(options.profileId ? { profileId: options.profileId } : {}),
  }).task;
  dbSetTaskRequesterContext(task.id, turn.contextId);
  const sent: VmEnvelope[] = [];
  const observed: string[] = [];
  let receipt: VmReceipt | null = null;
  const vm: VmDispatch = {
    executor: "vm",
    input: { base: "a".repeat(40), head: "b".repeat(40), line: 8, before: "0.1.0", after: "0.1.1" },
    authorize: () => ({ requester: contact.id, authority: "one-grant", destination: "one-host" }),
    transport: {
      submit: async (e) => {
        sent.push(e);
        receipt = { key: e.key, digest: e.digest, runId: "run-1", outcome: "changed" };
        return receipt;
      },
      observe: async (key) => {
        observed.push(key);
        return receipt;
      },
    },
  };
  function checkNoWorker() {
    expect(dbGetActiveAssignment(task.id)).toBeFalsy();
    expect(getSessionByName(getDefaultTaskSessionName(task.id))).toBeFalsy();
    expect(publications).toBe(0);
  }
  return { task, vm, sent, observed, checkNoWorker, turn, makeTurn };
}

it("projects only public fields and never starts a local worker", async () => {
  const { task, vm, sent, checkNoWorker } = fixture();
  Object.assign(vm.input, { private: "must stay local" });
  expect(await dispatchTask(task.id, vm)).toMatchObject({ outcome: "changed" });
  expect(Object.keys(sent[0]!).sort()).toEqual(["digest", "input", "key"]);
  expect(Object.keys(sent[0]!.input).sort()).toEqual(["after", "base", "before", "head", "line"]);
  expect(dbGetTask(task.id)?.status).toBe("done");
  checkNoWorker();
});

it("observes a lost receipt by key, including while local dispatch races", async () => {
  const { task, vm, sent, observed, checkNoWorker } = fixture();
  const submit = vm.transport.submit;
  vm.transport.submit = async (e) => {
    await submit(e);
    throw new Error("lost reply");
  };
  // Attach both rejection handlers in this turn, regardless of which
  // executor's promise settles first.
  const first = dispatchTask(task.id, vm);
  const local = dispatchTask(task.id, { agentId: "tester", sessionName: "local-copy" });
  const outcomes = await Promise.allSettled([first, local]);
  expect(outcomes.map((item) => item.status)).toEqual(["rejected", "rejected"]);
  const errors = outcomes.map((item) => (item.status === "rejected" ? String(item.reason) : ""));
  expect(errors[0]).toContain("lost reply");
  expect(errors[1]).toContain("delegated");
  expect(getSessionByName("local-copy")).toBeFalsy();
  await expect(dispatchTask(task.id, { ...vm, input: { ...vm.input, line: 9 } })).rejects.toThrow("binding");
  expect(await dispatchTask(task.id, vm)).toMatchObject({ runId: "run-1" });
  expect(sent).toHaveLength(1);
  expect(observed).toEqual([sent[0]!.key]);
  checkNoWorker();
});

it("retains uncertainty after transport failure and refuses a different principal", async () => {
  const { task, vm, checkNoWorker } = fixture();
  let submits = 0;
  vm.transport.submit = async () => {
    submits++;
    throw new Error("timeout");
  };
  await expect(dispatchTask(task.id, vm)).rejects.toThrow("timeout");
  await expect(dispatchTask(task.id, vm)).rejects.toThrow("uncertain");
  vm.authorize = () => ({ requester: "other", authority: "a", destination: "b" });
  await expect(dispatchTask(task.id, vm)).rejects.toThrow("authorization");
  expect(submits).toBe(1);
  checkNoWorker();
});

it("does not resume a paused task", async () => {
  const { task, vm, sent, checkNoWorker } = fixture();
  dbBlockTask(task.id, { actor: "tester", message: "hold" });
  await expect(dispatchTask(task.id, vm)).rejects.toThrow("refuses a task in status blocked");
  expect(dbGetTask(task.id)?.status).toBe("blocked");
  expect(sent).toHaveLength(0);
  checkNoWorker();
});

it("revalidates revocation after submit and before accepting the receipt", async () => {
  const { task, vm, turn, checkNoWorker } = fixture();
  const submit = vm.transport.submit;
  vm.transport.submit = async (e) => {
    const result = await submit(e);
    revokeRuntimeContext(turn.contextId, { reason: "authority_revoked" });
    return result;
  };
  await expect(dispatchTask(task.id, vm)).rejects.toThrow("requester");
  expect(dbGetTask(task.id)?.status).toBe("open");
  checkNoWorker();
});

it("refuses a receipt for a different digest and never starts a fallback", async () => {
  const { task, vm, checkNoWorker } = fixture();
  vm.transport.submit = async (e) => ({ key: e.key, digest: "wrong", outcome: "changed", runId: "r1" });
  await expect(dispatchTask(task.id, vm)).rejects.toThrow("Invalid VM receipt");
  expect(dbGetTask(task.id)?.status).toBe("open");
  checkNoWorker();
});

it("records remote failure without a local retry", async () => {
  const { task, vm, checkNoWorker } = fixture();
  vm.transport.submit = async (e) => ({ key: e.key, digest: e.digest, outcome: "failed", runId: "r1" });
  expect((await dispatchTask(task.id, vm)).outcome).toBe("failed");
  expect(dbGetTask(task.id)?.status).toBe("failed");
  checkNoWorker();
});

for (const relation of ["child", "satisfied dependency"]) {
  it(`refuses a VM task with a ${relation}`, async () => {
    const { task, vm, sent, checkNoWorker } = fixture();
    const other = createTask({
      title: "related",
      instructions: "Check",
      ...(relation === "child" ? { parentTaskId: task.id } : {}),
    }).task;
    if (relation !== "child") {
      dbCompleteTask(other.id, { actor: "tester", message: "ok" });
      dbAddTaskDependency(task.id, other.id);
    }
    await expect(dispatchTask(task.id, vm)).rejects.toThrow(
      relation === "child" ? "refuses child tasks" : "refuses dependencies",
    );
    expect(sent).toHaveLength(0);
    checkNoWorker();
  });
}

for (const field of ["authority", "destination", "origin"] as const) {
  it(`rejects a changed ${field} before observation with the same contact`, async () => {
    const { task, vm, makeTurn, observed, checkNoWorker } = fixture();
    vm.transport.submit = async () => {
      throw new Error("lost");
    };
    await expect(dispatchTask(task.id, vm)).rejects.toThrow("lost");
    const authorize = vm.authorize;
    if (field === "origin") {
      getDb().query("UPDATE tasks SET requester_context_id=? WHERE id=?").run(makeTurn().contextId, task.id);
    } else vm.authorize = (t, d) => ({ ...authorize(t, d)!, [field]: "different" });
    await expect(dispatchTask(task.id, vm)).rejects.toThrow("binding");
    expect(observed).toHaveLength(0);
    checkNoWorker();
  });
}

for (const mode of ["missing", "expired", "revoked grant", "pause"] as const) {
  it(`rejects ${mode} at the VM admission or receipt boundary`, async () => {
    const { task, vm, turn, sent, checkNoWorker } = fixture();
    if (mode === "missing") getDb().query("UPDATE tasks SET requester_context_id=NULL WHERE id=?").run(task.id);
    if (mode === "expired") getDb().query("UPDATE contexts SET created_at=1 WHERE context_id=?").run(turn.contextId);
    const submit = vm.transport.submit;
    vm.transport.submit = async (envelope) => {
      const receipt = await submit(envelope);
      if (mode === "revoked grant") vm.authorize = () => null;
      if (mode === "pause") dbBlockTask(task.id, { actor: "tester", message: "hold" });
      return receipt;
    };
    await expect(dispatchTask(task.id, vm)).rejects.toThrow(
      mode === "pause" ? "status blocked" : mode === "revoked grant" ? "authorization" : "requester",
    );
    expect(sent).toHaveLength(mode === "missing" || mode === "expired" ? 0 : 1);
    expect(dbGetTask(task.id)?.status).toBe(mode === "pause" ? "blocked" : "open");
    checkNoWorker();
  });
}

for (const patch of [{ key: "other" }, { runId: "bad id" }, { outcome: "unchanged" as const }]) {
  it(`rejects an invalid receipt ${Object.keys(patch)[0]} independently`, async () => {
    const { task, vm, checkNoWorker } = fixture();
    const submit = vm.transport.submit;
    vm.transport.submit = async (e) => ({ ...(await submit(e)), ...patch });
    await expect(dispatchTask(task.id, vm)).rejects.toThrow("Invalid VM receipt");
    expect(dbGetTask(task.id)?.status).toBe("open");
    checkNoWorker();
  });
}

for (const missing of ["dispatch", "done", "fail"]) {
  it(`requires a distinct scoped ${missing} grant`, async () => {
    const { task, vm, sent, checkNoWorker } = fixture();
    const caller: ToolContext = {
      agentId: "tester",
      context: {
        agentId: "tester",
        contextId: "test",
        contextKey: "test",
        kind: "agent-runtime",
        createdAt: 0,
        capabilities: ["dispatch", "done", "fail"]
          .filter((a) => a !== missing)
          .map((objectId) => ({ permission: "mutate", objectType: "tasks", objectId })),
      },
    };
    const submit = vm.transport.submit;
    if (missing === "fail") vm.transport.submit = async (e) => ({ ...(await submit(e)), outcome: "failed" });
    await expect(runWithContext(caller, () => dispatchTask(task.id, vm))).rejects.toThrow();
    expect(sent).toHaveLength(missing === "dispatch" ? 0 : 1);
    expect(dbGetTask(task.id)?.status).toBe("open");
    checkNoWorker();
  });
}

it("rejects instruction edits even with the same millisecond timestamp", async () => {
  const { task, vm, checkNoWorker } = fixture();
  const send = vm.transport.submit;
  vm.transport.submit = async (e) => {
    const receipt = await send(e);
    getDb().query("UPDATE tasks SET instructions=? WHERE id=?").run("Different instructions", task.id);
    return receipt;
  };
  await expect(dispatchTask(task.id, vm)).rejects.toThrow("binding");
  checkNoWorker();
});

it("refuses a launch plan while a VM attempt is uncertain", async () => {
  const { task, vm, checkNoWorker } = fixture();
  vm.transport.submit = async () => {
    throw new Error("lost");
  };
  await expect(dispatchTask(task.id, vm)).rejects.toThrow("lost");
  const upstream = createTask({ title: "upstream", instructions: "Wait" }).task;
  dbAddTaskDependency(task.id, upstream.id);
  await expect(queueTaskLaunch(task.id, { agentId: "tester", sessionName: "planned" })).rejects.toThrow("delegated");
  checkNoWorker();
});

it("refuses a cloud start claim while a VM attempt is uncertain", async () => {
  const { task, vm, checkNoWorker } = fixture();
  vm.transport.submit = async () => {
    throw new Error("lost");
  };
  await expect(dispatchTask(task.id, vm)).rejects.toThrow("lost");
  let starts = 0;
  const prepared = {
    plan: { taskId: task.id, agentId: "tester", project: "p", informSession: "report" },
    body: {},
    session: {
      installationId: "inst",
      organizationId: null,
      client: {
        startRun: async () => {
          starts++;
          throw new Error("must not start");
        },
      },
    },
  } as unknown as PreparedCloudTaskDispatch;
  await expect(executeCloudTaskDispatch(prepared)).rejects.toThrow("delegated");
  expect(starts).toBe(0);
  checkNoWorker();
});

it("refuses VM and local dispatch while a cloud start is pending", async () => {
  const { task, vm, sent, checkNoWorker } = fixture();
  dbClaimCloudTaskDispatch({
    taskId: task.id,
    agentId: "tester",
    sessionName: "report",
    project: "p",
    installationId: "inst",
    organizationId: null,
  });
  await expect(dispatchTask(task.id, vm)).rejects.toThrow("refuses a pending or unacknowledged cloud start");
  await expect(dispatchTask(task.id, { agentId: "tester", sessionName: "local-copy" })).rejects.toThrow(
    "Remote start pending",
  );
  expect(sent).toHaveLength(0);
  expect(getSessionByName("local-copy")).toBeFalsy();
  checkNoWorker();
});

function recordCloudRun(taskId: string, state?: "delivered" | "acknowledged") {
  dbRecordCloudTaskRun({
    runId: `run-${taskId}`,
    taskId,
    agentId: "tester",
    sessionName: "report",
    project: "p",
    status: "running",
    installationId: "inst",
    organizationId: null,
  });
  if (state) getDb().query("UPDATE cloud_agent_task_runs SET state=? WHERE task_id=?").run(state, taskId);
}

// Each case violates exactly one admission predicate of the SPEC; the expected
// message names that predicate, so dropping it lets a later one answer instead.
const sql = (statement: string, ...args: string[]) =>
  getDb()
    .query(statement)
    .run(...args);
const admissionCases: Array<[string, (taskId: string) => void]> = [
  ["a task in status blocked", (id) => dbBlockTask(id, { actor: "tester", message: "hold" })],
  [
    "a local assignment",
    (id) => {
      dbDispatchTask(id, { agentId: "tester", sessionName: "worker" });
      sql("UPDATE tasks SET status='open' WHERE id=?", id);
    },
  ],
  ["a launch plan", (id) => dbSetTaskLaunchPlan(id, { agentId: "tester", sessionName: "planned" })],
  ["an open decision", (id) => dbDecideTask(id, { key: "k", ask: "Which?", blocks: false })],
  [
    "a parent task",
    (id) =>
      sql("UPDATE tasks SET parent_task_id=? WHERE id=?", createTask({ title: "p", instructions: "p" }).task.id, id),
  ],
  ["dependents", (id) => dbAddTaskDependency(createTask({ title: "d", instructions: "d" }).task.id, id)],
  ["a worktree", (id) => sql("UPDATE tasks SET worktree_mode='path', worktree_path='/tmp/w' WHERE id=?", id)],
  ["an assigned agent", (id) => sql("UPDATE tasks SET assignee_agent_id='tester' WHERE id=?", id)],
  ["an assigned session", (id) => sql("UPDATE tasks SET assignee_session_name='s' WHERE id=?", id)],
  ["a pending or unacknowledged cloud start", (id) => recordCloudRun(id)],
  ["a pending or unacknowledged cloud start", (id) => recordCloudRun(id, "delivered")],
];
for (const [index, [predicate, violate]] of admissionCases.entries()) {
  it(`admission case ${index}: VM dispatch refuses ${predicate} before any submit`, async () => {
    const { task, vm, sent, observed } = fixture();
    violate(task.id);
    await expect(dispatchTask(task.id, vm)).rejects.toThrow(`VM dispatch refuses ${predicate}`);
    expect(sent).toHaveLength(0);
    expect(observed).toHaveLength(0);
    expect(getDb().query("SELECT 1 FROM task_vm_attempts WHERE task_id=?").get(task.id)).toBeFalsy();
  });
}

it("admits a VM attempt when the only cloud run is acknowledged", async () => {
  const { task, vm, sent } = fixture();
  recordCloudRun(task.id, "acknowledged");
  expect(await dispatchTask(task.id, vm)).toMatchObject({ outcome: "changed" });
  expect(sent).toHaveLength(1);
});

const invalidDiffs: Array<[string, Record<string, unknown>]> = [
  ["uppercase base", { base: "A".repeat(40) }],
  ["short base", { base: "a".repeat(39) }],
  ["non-hex head", { head: "g".repeat(40) }],
  ["long head", { head: "b".repeat(41) }],
  ["line zero", { line: 0 }],
  ["line above the limit", { line: 1_000_001 }],
  ["fractional line", { line: 1.5 }],
  ["string line", { line: "8" }],
  ["two-part before", { before: "0.1" }],
  ["free text after", { after: "0.1.1 see private notes" }],
  ["seven-digit part", { before: "1234567.0.0" }],
  ["missing after", { after: undefined }],
];
for (const [label, patch] of invalidDiffs) {
  it(`refuses a public diff with ${label} before claiming an attempt`, async () => {
    const { task, vm, sent } = fixture();
    await expect(
      dispatchTask(task.id, { ...vm, input: { ...vm.input, ...patch } as VmDispatch["input"] }),
    ).rejects.toThrow("Invalid public version diff");
    expect(sent).toHaveLength(0);
    expect(dbGetTask(task.id)?.status).toBe("open");
  });
}

for (const line of [1, 1_000_000]) {
  it(`accepts the boundary line ${line}`, async () => {
    const { task, vm, sent } = fixture();
    vm.input = { ...vm.input, line };
    expect(await dispatchTask(task.id, vm)).toMatchObject({ outcome: "changed" });
    expect(sent[0]!.input.line).toBe(line);
  });
}

it("VM dispatch refuses a non-default profile before any submit", async () => {
  const { task, vm, sent } = fixture({ profileId: "observed-task" });
  await expect(dispatchTask(task.id, vm)).rejects.toThrow("VM dispatch refuses a non-default profile");
  expect(sent).toHaveLength(0);
});

for (const [field, value] of [
  ["authority", ""],
  ["authority", "   "],
  ["destination", ""],
  ["destination", " "],
] as const) {
  it(`refuses an empty ${field} ${JSON.stringify(value)} before submit`, async () => {
    const { task, vm, sent } = fixture();
    const authorize = vm.authorize;
    vm.authorize = (t, d) => ({ ...authorize(t, d)!, [field]: value });
    await expect(dispatchTask(task.id, vm)).rejects.toThrow("authorization");
    expect(sent).toHaveLength(0);
  });
}

it("rechecks the VM attempt inside the local assignment transaction", async () => {
  const { task } = fixture();
  // Another process claims the VM attempt after the first check, while the local
  // path materializes the worker session.
  getDb().exec(`CREATE TABLE IF NOT EXISTS task_vm_attempts (
    task_id TEXT PRIMARY KEY, attempt_key TEXT UNIQUE NOT NULL, binding TEXT NOT NULL,
    digest TEXT NOT NULL, receipt TEXT
  )`);
  getDb().exec(`CREATE TRIGGER claim_vm_on_session AFTER INSERT ON sessions BEGIN
    INSERT OR IGNORE INTO task_vm_attempts(task_id, attempt_key, binding, digest) VALUES ('${task.id}', 'k', 'b', 'd');
  END`);
  await expect(dispatchTask(task.id, { agentId: "tester", sessionName: "racing-worker" })).rejects.toThrow("delegated");
  expect(dbGetActiveAssignment(task.id)).toBeFalsy();
  expect(dbGetTask(task.id)?.status).toBe("open");
});

it("leaves a cloud-owned dependent planned when its upstream completes", async () => {
  const upstream = createTask({ title: "upstream", instructions: "First" }).task;
  const dependent = createTask({ title: "dependent", instructions: "Second" }).task;
  dbAddTaskDependency(dependent.id, upstream.id);
  await queueTaskLaunch(dependent.id, { agentId: "tester", sessionName: "dependent-worker" });
  recordCloudRun(dependent.id);
  const done = await completeTask(upstream.id, { actor: "tester", message: "ok" });
  expect(done.task.status).toBe("done");
  expect(dbGetTask(upstream.id)?.status).toBe("done");
  expect(dbGetActiveAssignment(dependent.id)).toBeFalsy();
  expect(dbGetTaskLaunchPlan(dependent.id)).toBeTruthy();
  expect(getSessionByName("dependent-worker")).toBeFalsy();
});

it("keeps an uncertain attempt observable after a bookkeeping touch of the task", async () => {
  const { task, vm, sent, observed } = fixture();
  const submit = vm.transport.submit;
  vm.transport.submit = async (e) => {
    await submit(e);
    throw new Error("lost reply");
  };
  await expect(dispatchTask(task.id, vm)).rejects.toThrow("lost reply");
  getDb().query("UPDATE tasks SET updated_at=updated_at+1000 WHERE id=?").run(task.id);
  expect(await dispatchTask(task.id, vm)).toMatchObject({ runId: "run-1" });
  expect(sent).toHaveLength(1);
  expect(observed).toEqual([sent[0]!.key]);
});

for (const [label, input] of [
  ["data without host functions", { executor: "vm", input: { line: 8 } }],
  ["an authorize without a transport", { executor: "vm", input: {}, authorize: () => null }],
  [
    "a transport without an authorize",
    { executor: "vm", input: {}, transport: { submit: async () => null, observe: async () => null } },
  ],
  [
    "a transport without a submit",
    { executor: "vm", input: {}, authorize: () => null, transport: { observe: async () => null } },
  ],
  [
    "a transport without an observe",
    { executor: "vm", input: {}, authorize: () => null, transport: { submit: async () => null } },
  ],
] as const) {
  it(`refuses VM ${label} with a clear error and no attempt`, async () => {
    const { task } = fixture();
    await expect(dispatchTask(task.id, input as unknown as VmDispatch)).rejects.toThrow(
      "host-supplied authorize and transport",
    );
    expect(getDb().query("SELECT name FROM sqlite_master WHERE name='task_vm_attempts'").get()).toBeFalsy();
    expect(dbGetTask(task.id)?.status).toBe("open");
  });
}

it("refuses an unknown executor by name", async () => {
  const { task } = fixture();
  await expect(dispatchTask(task.id, { executor: "cloud" } as unknown as VmDispatch)).rejects.toThrow(
    "Unknown task executor: cloud",
  );
});

function blockedWithPreviousWorker(reason: string) {
  const { task } = fixture();
  dbDispatchTask(task.id, { agentId: "tester", sessionName: "old-worker" });
  dbBlockTask(task.id, { actor: "tester", message: reason });
  return task;
}

it("keeps a blocked task blocked when a cloud claim lands while the new worker session materializes", async () => {
  const task = blockedWithPreviousWorker("waiting on the vendor");
  const before = dbGetActiveAssignment(task.id);
  expect(dbGetTask(task.id)?.status).toBe("blocked");
  // Another process claims the cloud start after the first local check.
  dbClaimCloudTaskDispatch({
    taskId: "ensure-schema",
    agentId: "tester",
    sessionName: "report",
    project: "p",
    installationId: "inst",
    organizationId: null,
  });
  getDb().exec(`CREATE TRIGGER claim_cloud_on_session AFTER INSERT ON sessions BEGIN
    INSERT OR IGNORE INTO cloud_agent_task_dispatches
      (task_id, attempt, idempotency_key, state, agent_id, session_name, project, installation_id, organization_id, created_at, updated_at)
      VALUES ('${task.id}', 1, 'race-key', 'pending', 'tester', 'report', 'p', 'inst', NULL, 0, 0);
  END`);
  await expect(dispatchTask(task.id, { agentId: "tester", sessionName: "new-worker" })).rejects.toThrow(
    "Remote start pending",
  );
  const after = dbGetTask(task.id);
  expect(after?.status).toBe("blocked");
  expect(after?.blockerReason).toBe("waiting on the vendor");
  expect(dbGetActiveAssignment(task.id)).toEqual(before);
  expect(dbGetActiveAssignment(task.id)?.status).toBe("blocked");
  expect(dbListTaskEvents(task.id).filter((e) => e.type === "task.resumed")).toHaveLength(0);
  expect(publications).toBe(0);
});

it("resumes a blocked task exactly once when nothing competes for it", async () => {
  const task = blockedWithPreviousWorker("waiting on the vendor");
  const emitted: string[] = [];
  // Swap the emitter by hand and restore the exact original descriptor: other
  // test files in the same process share this module object.
  const original = Object.getOwnPropertyDescriptor(nats, "emit")!;
  Object.defineProperty(nats, "emit", {
    ...original,
    value: async (subject: string) => {
      emitted.push(subject);
    },
  });
  try {
    const dispatched = await dispatchTask(task.id, { agentId: "tester", sessionName: "new-worker" });
    expect(dispatched.assignment.sessionName).toBe("new-worker");
    expect(dbGetTask(task.id)?.status).not.toBe("blocked");
    expect(dbGetTask(task.id)?.blockerReason).toBeUndefined();
    expect(dbListTaskEvents(task.id).filter((e) => e.type === "task.resumed")).toHaveLength(1);
    expect(dbGetActiveAssignment(task.id)?.sessionName).toBe("new-worker");
    expect(emitted.filter((subject) => subject === `ravi.task.${task.id}.event`).length).toBeGreaterThan(0);
  } finally {
    Object.defineProperty(nats, "emit", original);
  }
});

const storedReceipt = (taskId: string) =>
  (
    getDb().query("SELECT receipt FROM task_vm_attempts WHERE task_id=?").get(taskId) as {
      receipt: string | null;
    } | null
  )?.receipt ?? null;

for (const outcome of ["changed", "unchanged", "failed"] as const) {
  it(`persists the ${outcome} receipt with the terminal transition`, async () => {
    const { task, vm } = fixture();
    if (outcome === "unchanged") vm.input = { ...vm.input, after: vm.input.before };
    if (outcome !== "changed") {
      const submit = vm.transport.submit;
      vm.transport.submit = async (e) => ({ ...(await submit(e)), outcome });
    }
    const receipt = await dispatchTask(task.id, vm);
    expect(JSON.parse(storedReceipt(task.id)!)).toEqual(receipt);
    expect(dbGetTask(task.id)?.status).toBe(outcome === "failed" ? "failed" : "done");
  });
}

it("leaves no receipt when the terminal acceptance is refused", async () => {
  const { task, vm } = fixture();
  const submit = vm.transport.submit;
  vm.transport.submit = async (e) => {
    const receipt = await submit(e);
    dbBlockTask(task.id, { actor: "tester", message: "hold" });
    return receipt;
  };
  await expect(dispatchTask(task.id, vm)).rejects.toThrow("status blocked");
  expect(storedReceipt(task.id)).toBeNull();
  expect(dbListTaskEvents(task.id).filter((e) => e.type === "task.done")).toHaveLength(0);
});

it("rejects a title edit after the claim with the same timestamp", async () => {
  const { task, vm, checkNoWorker } = fixture();
  const send = vm.transport.submit;
  vm.transport.submit = async (e) => {
    const receipt = await send(e);
    getDb().query("UPDATE tasks SET title=? WHERE id=?").run("Different title", task.id);
    return receipt;
  };
  await expect(dispatchTask(task.id, vm)).rejects.toThrow("binding");
  expect(storedReceipt(task.id)).toBeNull();
  checkNoWorker();
});

it("refuses an archived task before any submit", async () => {
  const { task, vm, sent } = fixture();
  dbArchiveTask(task.id, { actor: "tester", reason: "parked" });
  await expect(dispatchTask(task.id, vm)).rejects.toThrow("archived");
  expect(sent).toHaveLength(0);
});

it("truncates an unknown executor name in the error", async () => {
  const { task } = fixture();
  await expect(dispatchTask(task.id, { executor: "x".repeat(500) } as unknown as VmDispatch)).rejects.toThrow(
    `Unknown task executor: ${"x".repeat(40)}`,
  );
  await dispatchTask(task.id, { executor: "x".repeat(500) } as unknown as VmDispatch).catch((error: Error) =>
    expect(error.message.length).toBeLessThan(80),
  );
});

it("does not finish the task when the attempt row disappeared before the receipt", async () => {
  const { task, vm } = fixture();
  const submit = vm.transport.submit;
  vm.transport.submit = async (e) => {
    const receipt = await submit(e);
    // A manual reconciliation removed the attempt while the transport answered.
    getDb().query("DELETE FROM task_vm_attempts WHERE task_id=?").run(task.id);
    return receipt;
  };
  await expect(dispatchTask(task.id, vm)).rejects.toThrow("VM receipt was not recorded");
  expect(dbGetTask(task.id)?.status).toBe("open");
});

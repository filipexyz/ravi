import { afterEach, beforeEach, expect, it } from "bun:test";
import { createContact } from "../contacts.js";
import { AGENT_IDENTITY_AUTHORITY_MODE } from "../permissions/agent-identity-permissions-provider.js";
import { runWithContext, type ToolContext } from "../cli/context.js";
import { dbCreateAgent, getDb } from "../router/router-db.js";
import { getSessionByName } from "../router/sessions.js";
import { createRuntimeContext, revokeRuntimeContext } from "../runtime/context-registry.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import { createTask, dispatchTask, getDefaultTaskSessionName, queueTaskLaunch } from "./service.js";
import { executeCloudTaskDispatch, type PreparedCloudTaskDispatch } from "../cloud-agents/task-dispatch.js";
import { dbClaimCloudTaskDispatch } from "../cloud-agents/task-runs-db.js";
import { setTaskSessionPromptPublisherForTests } from "./session-publisher.js";
import {
  dbAddTaskDependency,
  dbCompleteTask,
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

function fixture() {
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
  const task = createTask({ title: "Private title", instructions: "Private content", priority: "normal" }).task;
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
  await expect(dispatchTask(task.id, vm)).rejects.toThrow("ready");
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
    await expect(dispatchTask(task.id, vm)).rejects.toThrow("independent");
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
      mode === "pause" ? "ready" : mode === "revoked grant" ? "authorization" : "requester",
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
  await expect(dispatchTask(task.id, vm)).rejects.toThrow("Cloud dispatch already pending");
  await expect(dispatchTask(task.id, { agentId: "tester", sessionName: "local-copy" })).rejects.toThrow(
    "Remote start pending",
  );
  expect(sent).toHaveLength(0);
  expect(getSessionByName("local-copy")).toBeFalsy();
  checkNoWorker();
});

import { afterEach, beforeEach, expect, it } from "bun:test";
import { createContact } from "../contacts.js";
import { AGENT_IDENTITY_AUTHORITY_MODE } from "../permissions/agent-identity-permissions-provider.js";
import { dbCreateAgent } from "../router/router-db.js";
import { getSessionByName } from "../router/sessions.js";
import { createRuntimeContext, revokeRuntimeContext } from "../runtime/context-registry.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import { createTask, dispatchTask, getDefaultTaskSessionName } from "./service.js";
import { setTaskSessionPromptPublisherForTests } from "./session-publisher.js";
import { dbBlockTask, dbGetActiveAssignment, dbGetTask, dbSetTaskRequesterContext } from "./task-db.js";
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
  const turn = createRuntimeContext({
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
  return { task, vm, sent, observed, checkNoWorker, turn };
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
  const first = dispatchTask(task.id, vm);
  await expect(dispatchTask(task.id, { agentId: "tester", sessionName: "local-copy" })).rejects.toThrow("delegated");
  await expect(first).rejects.toThrow("lost reply");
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

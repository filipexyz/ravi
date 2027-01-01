import { describe, expect, test } from "bun:test";

import { ConsoleApiError } from "@/server/console/api-error";

import { CLOUD_RUNS_GET_OPERATION_ID, CLOUD_RUNS_OPERATIONS, CLOUD_RUNS_START_OPERATION_ID, cloudRunsOperations } from "./cloud-runs";
import { operationHandlers } from "./handlers";
import {
  describeOperationChange,
  listOperationDefinitions,
  listOperationsForActor,
  operationAllowedForBoundProject,
  runOperation,
} from "./registry";
import type { OperationActor } from "./types";
import { testRole } from "@/server/console/authorization/test-helpers";

// The cloud-agents module contributes `runs.start` and `runs.get` (plan A3b, PR 3b). What the registry tested about the cloud
// operations before it stopped knowing them is here, with the cloud root installed.

const PROJECT = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

function actor(overrides: Partial<OperationActor> = {}): OperationActor {
  return {
    kind: "member",
    organizationId: "org",
    userId: "user-1",
    email: "ana@acme.test",
    orgRole: testRole("developer"),
    surface: "mcp",
    requestId: "req",
    site: null,
    pagesSessionId: null,
    ...overrides,
  };
}

async function failureOf(promise: Promise<unknown>): Promise<ConsoleApiError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(ConsoleApiError);
    return error as ConsoleApiError;
  }
  throw new Error("expected a rejection");
}

async function rejection(promise: Promise<unknown>) {
  return (await failureOf(promise)).payload.error;
}

describe("the cloud runs operations", () => {
  test("are two project-bound handlers: start asks, get reads, both in a Page chat and on MCP", () => {
    const [start, get, ...rest] = cloudRunsOperations();
    expect(rest).toEqual([]);
    expect(start!.definition).toMatchObject({ id: CLOUD_RUNS_START_OPERATION_ID, class: "write", needsConfirmation: true, surfaces: ["page_chat", "mcp"], guests: false });
    expect(get!.definition).toMatchObject({ id: CLOUD_RUNS_GET_OPERATION_ID, class: "read", needsConfirmation: false, surfaces: ["page_chat", "mcp"], guests: false });
    expect(start!.projectBound).toBe(true);
    expect(get!.projectBound).toBe(true);
    expect(CLOUD_RUNS_OPERATIONS.map((handler) => handler.definition.id)).toEqual([CLOUD_RUNS_START_OPERATION_ID, CLOUD_RUNS_GET_OPERATION_ID]);
    // They are in the registry because the cloud-agents module contributes them, and the registry says they are bound to a project.
    const ids = operationHandlers().map((handler) => handler.definition.id);
    expect(ids).toContain(CLOUD_RUNS_START_OPERATION_ID);
    expect(ids).toContain(CLOUD_RUNS_GET_OPERATION_ID);
    expect(operationAllowedForBoundProject(CLOUD_RUNS_START_OPERATION_ID)).toBe(true);
    expect(operationAllowedForBoundProject(CLOUD_RUNS_GET_OPERATION_ID)).toBe(true);
  });

  test("the input schema of start asks for the project on MCP and not in a Page chat", () => {
    const start = listOperationDefinitions().find((definition) => definition.id === CLOUD_RUNS_START_OPERATION_ID)!;
    expect(start.inputSchema("mcp").required).toEqual(["project", "agent", "prompt"]);
    expect(start.inputSchema("page_chat").required).toEqual(["agent", "prompt"]);
    expect(Object.keys(start.inputSchema("page_chat").properties ?? {})).toEqual(["agent", "prompt", "budgetUsd"]);
  });

  test("the confirmation card of start names the agent, the prompt and the budget, from the input", () => {
    expect(describeOperationChange(CLOUD_RUNS_START_OPERATION_ID, { agent: "helper", prompt: "Do it", budgetUsd: 5, project: "mine" })).toEqual([
      { label: "agent", value: "helper" },
      { label: "prompt", value: "Do it" },
      { label: "budget", value: "US$ 5" },
    ]);
    expect(describeOperationChange(CLOUD_RUNS_START_OPERATION_ID, { agent: "x".repeat(300), prompt: "y" })[0]!.value).toHaveLength(200);
    expect(describeOperationChange(CLOUD_RUNS_GET_OPERATION_ID, { runId: "run_1" })).toEqual([]);
  });

  test("start never runs unconfirmed, and nothing loads for a person who is not a member (N2 of the #140 review)", async () => {
    expect(await rejection(runOperation({ id: CLOUD_RUNS_START_OPERATION_ID, actor: actor(), input: { project: "mine", agent: "a", prompt: "p" } }, { insertAudit: async () => {} }))).toBe(
      "operation_confirmation_required",
    );
    // `runOperation` itself refuses a member with no organization role (and a guest, `guests: false`) before it dispatches, so the
    // handler never sees one.
    expect(
      await rejection(
        runOperation({ id: CLOUD_RUNS_GET_OPERATION_ID, actor: actor({ kind: "member", orgRole: null }), input: { runId: "run_1" } }, { insertAudit: async () => {} }),
      ),
    ).toBe("operation_forbidden");
    // The handler repeats the check, which the registry had on main and which is only reachable by calling it directly: a person who
    // is not a member is refused before the cloud code is imported, so the call fails with the 403, not with a cloud error.
    for (const handler of cloudRunsOperations()) {
      for (const stranger of [actor({ kind: "member", orgRole: null }), actor({ kind: "guest", orgRole: null })]) {
        await expect(handler.run({ actor: stranger, input: { project: "mine", agent: "a", prompt: "p", runId: "run_1" } })).rejects.toMatchObject({
          status: 403,
          payload: { error: "operation_forbidden" },
        });
      }
    }
  });

  test("a handler given in the deps replaces the registered one with the same id, for tests that hand the operation its own dependencies", async () => {
    let called = 0;
    const fake = cloudRunsOperations().map((handler) => ({ ...handler, run: async () => (called++, { fake: true }) }));
    const result = await runOperation({ id: CLOUD_RUNS_GET_OPERATION_ID, actor: actor(), input: { runId: "run_1" } }, { handlers: fake, insertAudit: async () => {} });
    expect(result.output).toEqual({ fake: true });
    expect(called).toBe(1);
  });

  test("a cloud agents error keeps its status and code, the ones above 500 too (`operationErrorFrom` would turn them into operation_unavailable)", async () => {
    // No key in the environment: the cloud agents refuse before they touch the database (503 cloud_agents_unconfigured), and the
    // person is told that, not that the operation is unavailable.
    const handlers = cloudRunsOperations({
      cloudAgents: { env: {} as NodeJS.ProcessEnv },
      findProject: (async () => ({ id: PROJECT, slug: "mine", organizationId: "org", status: "active" })) as never,
    });
    const failure = await failureOf(
      runOperation({ id: CLOUD_RUNS_START_OPERATION_ID, actor: actor(), input: { project: "mine", agent: "a", prompt: "p" }, confirmed: true }, { handlers, insertAudit: async () => {} }),
    );
    expect(failure.status).toBe(503);
    expect(failure.payload).toMatchObject({ error: "cloud_agents_unconfigured" });
    expect(String(failure.payload.reason)).toContain("RAVI_CLOUD_AGENTS_KEY");
  });

  test("start finds the project to read it, by the name given or by the site of a Page chat (N3 of the #140 review)", async () => {
    const lookups: Array<{ ref: unknown; access: unknown }> = [];
    const handlers = cloudRunsOperations({
      // The cloud agents refuse for the missing key right after the lookup (503): the lookup is what this test reads.
      cloudAgents: { env: {} as NodeJS.ProcessEnv },
      findProject: (async (_workspace: unknown, ref: unknown, access: unknown) => {
        lookups.push({ ref, access });
        return { id: PROJECT, slug: "mine", organizationId: "org", status: "active" };
      }) as never,
    });
    const deps = { handlers, insertAudit: async () => {} };
    await failureOf(runOperation({ id: CLOUD_RUNS_START_OPERATION_ID, actor: actor(), input: { project: "mine", agent: "a", prompt: "p" }, confirmed: true }, deps));
    const site = { id: "site", organizationId: "org", projectId: PROJECT, defaultHostname: "h", defaultVisibility: "private" as const, activeReleaseId: null };
    await failureOf(runOperation({ id: CLOUD_RUNS_START_OPERATION_ID, actor: actor({ surface: "page_chat", site }), input: { agent: "a", prompt: "p" }, confirmed: true }, deps));
    // Reading the project is enough for the operation: the cloud agents decide, in their own service, who may start a run in it.
    expect(lookups).toEqual([
      { ref: "mine", access: "read" },
      { ref: PROJECT, access: "read" },
    ]);
  });

  // The assertions about cloud ids that registry.test.ts held while the registry knew the cloud operations: they only make
  // sense where the cloud-agents module is installed.
  test("a cloud run token never reaches the run-control operations, and reads its own runs", async () => {
    const bound = actor({ boundProjectId: PROJECT });
    for (const id of ["ravi.cloud_agents.runs.message", "ravi.cloud_agents.runs.stop", "ravi.cloud_agents.approvals.decide"]) {
      expect(operationAllowedForBoundProject(id)).toBe(false);
      const confirmed = listOperationDefinitions().find((definition) => definition.id === id)!.needsConfirmation;
      expect(await rejection(runOperation({ id, actor: bound, input: { project: "mine" }, confirmed }, { insertAudit: async () => {} }))).toBe("operation_forbidden");
    }
    expect(operationAllowedForBoundProject("ravi.cloud_agents.runs.list")).toBe(true);
  });

  test("a Page chat is offered start and get, and no other cloud agents operation", () => {
    const offered = listOperationsForActor({ kind: "member", surface: "page_chat", site: null }).map((definition) => definition.id);
    expect(offered).toContain(CLOUD_RUNS_START_OPERATION_ID);
    expect(offered).toContain(CLOUD_RUNS_GET_OPERATION_ID);
    expect(offered.filter((id) => id.startsWith("ravi.cloud_agents.") && id !== CLOUD_RUNS_START_OPERATION_ID && id !== CLOUD_RUNS_GET_OPERATION_ID)).toEqual([]);
  });
});

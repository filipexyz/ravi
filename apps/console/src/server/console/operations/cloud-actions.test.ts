import { describe, expect, test } from "bun:test";

import { ConsoleApiError } from "@/server/console/api-error";
import { CLOUD_ALWAYS_ASK_TOOLS } from "@/server/console/cloud-agents/mcp";
import { mcpToolName } from "@/server/mcp/tool-names";

import {
  ACTIONS_OPERATIONS,
  actionsOperations,
  type ActionsOperationDeps,
  CURSOR_API_KEY_SECRET,
  CURSOR_LAUNCH_OPERATION_ID,
  DEVIN_API_KEY_SECRET,
  DEVIN_START_OPERATION_ID,
} from "./cloud-actions";
import type { OperationActor, OperationHandler } from "./types";
import { testRole } from "@/server/console/authorization/test-helpers";

// Cursor and Devin as actions, with a fake fetch: nothing reaches either API.
const PROJECT = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const OTHER = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
// Placeholders shaped like nothing real.
const CURSOR_KEY = "cursor-test-placeholder";
const DEVIN_KEY = "devin-test-placeholder";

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

const findProject = (async (_workspace: unknown, ref: string) =>
  ref === "prs" || ref === PROJECT ? { id: PROJECT, slug: "prs" } : ref === "other" ? { id: OTHER, slug: "other" } : null) as unknown as ActionsOperationDeps["findProject"];

type Call = { url: string; method: string; headers: Headers; body: unknown };

function harness(answer: (call: Call) => Response, secrets: Record<string, string> = { [CURSOR_API_KEY_SECRET]: CURSOR_KEY, [DEVIN_API_KEY_SECRET]: DEVIN_KEY }) {
  const calls: Call[] = [];
  const audits: unknown[] = [];
  const secretReads: unknown[] = [];
  const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const call = { url: String(url), method: init?.method ?? "GET", headers: new Headers(init?.headers), body: init?.body ? JSON.parse(String(init.body)) : null };
    calls.push(call);
    return answer(call);
  }) as typeof globalThis.fetch;
  const list = actionsOperations({
    fetch,
    findProject,
    featureEnabled: async () => true,
    readSecret: async (organizationId, projectId, name) => {
      secretReads.push({ organizationId, projectId, name });
      return secrets[name] ?? null;
    },
    audit: async (input) => {
      audits.push(input);
    },
  });
  const get = (id: string): OperationHandler => {
    const handler = list.find((item) => item.definition.id === id);
    if (!handler) throw new Error(`missing ${id}`);
    return handler;
  };
  return { calls, audits, secretReads, get };
}

async function rejection(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected a rejection");
}

function apiError(error: unknown) {
  expect(error).toBeInstanceOf(ConsoleApiError);
  return { status: (error as ConsoleApiError).status, ...(error as ConsoleApiError).payload };
}

describe("actions operation definitions", () => {
  test("two writes, MCP only, always confirmed, project-bound, in CLOUD_ALWAYS_ASK_TOOLS", () => {
    expect(ACTIONS_OPERATIONS.map((handler) => handler.definition.id)).toEqual([CURSOR_LAUNCH_OPERATION_ID, DEVIN_START_OPERATION_ID]);
    for (const handler of ACTIONS_OPERATIONS) {
      const { definition } = handler;
      expect(definition.class).toBe("write");
      expect(definition.needsConfirmation).toBe(true);
      expect(definition.surfaces).toEqual(["mcp"]);
      expect(definition.guests).toBe(false);
      expect(handler.projectBound).toBe(true);
      expect(definition.inputSchema("mcp").additionalProperties).toBe(false);
      expect(typeof definition.validateInput).toBe("function");
      expect(typeof handler.describeChange).toBe("function");
      expect(CLOUD_ALWAYS_ASK_TOOLS).toContain(mcpToolName(definition.id));
    }
    const cursor = ACTIONS_OPERATIONS[0]!;
    expect(cursor.definition.inputSchema("mcp").required).toEqual(["project", "repository", "prompt"]);
    expect(() => cursor.definition.validateInput!({ project: "prs", repository: "not a repo", prompt: "x" })).toThrow();
    expect(() => cursor.definition.validateInput!({ project: "prs", repository: "acme/app", prompt: "x", extra: true })).toThrow();
    expect(() => cursor.definition.validateInput!({ project: "prs", repository: "https://github.com/acme/app.git", prompt: "Fix the build" })).not.toThrow();
    expect(() => ACTIONS_OPERATIONS[1]!.definition.validateInput!({ project: "prs", prompt: "" })).toThrow();
  });

  test("describeChange is pt-BR and never shows a key", () => {
    const lines = ACTIONS_OPERATIONS[0]!.describeChange!({ project: "prs", repository: "acme/app", prompt: "Fix the build", autoCreatePr: true });
    expect(lines.map((line) => line.label)).toEqual(["ação", "projeto", "repositório", "pedido", "pull request"]);
    const devin = ACTIONS_OPERATIONS[1]!.describeChange!({ project: "prs", prompt: "Triage the issue", title: "Triage" });
    expect(devin.map((line) => line.label)).toEqual(["ação", "projeto", "título", "pedido"]);
    expect(JSON.stringify([lines, devin])).not.toContain(CURSOR_KEY);
  });
});

describe("ravi.actions.cursor.launch", () => {
  test("launches with the project's key and returns the Cursor URL", async () => {
    const h = harness(() => Response.json({ id: "bc_123", status: "CREATING", target: { url: "https://cursor.com/agents?id=bc_123", branchName: "cursor/fix-build" } }));
    const output = await h.get(CURSOR_LAUNCH_OPERATION_ID).run({
      actor: actor(),
      input: { project: "prs", repository: "acme/app", prompt: "Fix the build", ref: "main", autoCreatePr: true },
    });
    expect(output).toEqual({
      provider: "cursor",
      id: "bc_123",
      status: "CREATING",
      url: "https://cursor.com/agents?id=bc_123",
      repository: "https://github.com/acme/app",
      branchName: "cursor/fix-build",
    });
    expect(h.calls).toHaveLength(1);
    const call = h.calls[0]!;
    expect(call).toMatchObject({ url: "https://api.cursor.com/v0/agents", method: "POST" });
    expect(call.headers.get("authorization")).toBe(`Bearer ${CURSOR_KEY}`);
    expect(call.body).toEqual({
      prompt: { text: "Fix the build" },
      source: { repository: "https://github.com/acme/app", ref: "main" },
      target: { autoCreatePr: true },
    });
    expect(h.secretReads).toEqual([{ organizationId: "org", projectId: PROJECT, name: CURSOR_API_KEY_SECRET }]);
    expect(h.audits).toEqual([
      expect.objectContaining({ projectId: PROJECT, action: "cloud_agents.action.cursor_launched", targetId: "bc_123" }),
    ]);
    expect(JSON.stringify([output, h.audits])).not.toContain(CURSOR_KEY);
  });

  test("a missing secret, a refused role, a bound run's other project and a Cursor failure", async () => {
    const h = harness(() => Response.json({ message: "Invalid API key" }, { status: 401 }), {});
    const missing = apiError(await rejection(h.get(CURSOR_LAUNCH_OPERATION_ID).run({ actor: actor(), input: { project: "prs", repository: "acme/app", prompt: "x" } })));
    expect(missing).toMatchObject({ status: 409, error: "cloud_secret_missing" });
    expect(missing.reason).toContain(CURSOR_API_KEY_SECRET);
    expect(h.calls).toHaveLength(0);

    const viewer = apiError(
      await rejection(h.get(CURSOR_LAUNCH_OPERATION_ID).run({ actor: actor({ orgRole: testRole("viewer") }), input: { project: "prs", repository: "acme/app", prompt: "x" } })),
    );
    expect(viewer.status).toBe(403);

    const bound = apiError(
      await rejection(
        h.get(CURSOR_LAUNCH_OPERATION_ID).run({ actor: actor({ boundProjectId: PROJECT }), input: { project: "other", repository: "acme/app", prompt: "x" } }),
      ),
    );
    expect(bound.status).toBe(403);

    const failing = harness(() => Response.json({ message: "Invalid API key" }, { status: 401 }));
    const failure = apiError(
      await rejection(failing.get(CURSOR_LAUNCH_OPERATION_ID).run({ actor: actor(), input: { project: "prs", repository: "acme/app", prompt: "x" } })),
    );
    expect(failure).toMatchObject({ status: 502, error: "action_failed" });
    expect(failure.reason).toContain("rejected the organization's key");
    expect(failing.audits).toHaveLength(0);

    const limited = harness(() => Response.json({ error: "slow down" }, { status: 429 }));
    const rateLimited = apiError(
      await rejection(limited.get(CURSOR_LAUNCH_OPERATION_ID).run({ actor: actor(), input: { project: "prs", repository: "acme/app", prompt: "x" } })),
    );
    expect(rateLimited.status).toBe(429);
  });

  test("the feature must be on", async () => {
    const list = actionsOperations({ findProject, featureEnabled: async () => false, readSecret: async () => CURSOR_KEY, fetch: (async () => Response.json({})) as unknown as typeof fetch });
    const error = apiError(await rejection(list[0]!.run({ actor: actor(), input: { project: "prs", repository: "acme/app", prompt: "x" } })));
    expect(error.status).toBe(403);
  });
});

describe("ravi.actions.devin.start", () => {
  test("starts a session and returns its URL", async () => {
    const h = harness(() => Response.json({ session_id: "devin-abc", url: "https://app.devin.ai/sessions/abc" }));
    const output = await h.get(DEVIN_START_OPERATION_ID).run({ actor: actor(), input: { project: PROJECT, prompt: "Triage issue 12", title: "Triage" } });
    expect(output).toEqual({ provider: "devin", id: "devin-abc", url: "https://app.devin.ai/sessions/abc" });
    const call = h.calls[0]!;
    expect(call).toMatchObject({ url: "https://api.devin.ai/v1/sessions", method: "POST", body: { prompt: "Triage issue 12", title: "Triage" } });
    expect(call.headers.get("authorization")).toBe(`Bearer ${DEVIN_KEY}`);
    expect(h.audits).toEqual([expect.objectContaining({ action: "cloud_agents.action.devin_started", targetId: "devin-abc" })]);
  });

  test("an answer without a session id is a failure", async () => {
    const h = harness(() => Response.json({}));
    const error = apiError(await rejection(h.get(DEVIN_START_OPERATION_ID).run({ actor: actor(), input: { project: "prs", prompt: "x" } })));
    expect(error).toMatchObject({ status: 502, error: "action_failed" });
  });
});

describe("preflight: the organization's key before the confirmation (MCP URL elicitation)", () => {
  function preflightHarness(secrets: Record<string, boolean>) {
    const checks: unknown[] = [];
    const list = actionsOperations({
      findProject,
      featureEnabled: async () => true,
      secretExists: async (organizationId, projectId, name) => {
        checks.push({ organizationId, projectId, name });
        return secrets[name] ?? false;
      },
      readSecret: async () => {
        throw new Error("the preflight never reads a secret's value");
      },
    });
    const get = (id: string) => list.find((item) => item.definition.id === id)!.definition;
    return { checks, get };
  }

  test("only Cursor and Devin have one; a set key is null, read by presence only", async () => {
    for (const handler of ACTIONS_OPERATIONS) expect(typeof handler.definition.preflight).toBe("function");
    const h = preflightHarness({ [CURSOR_API_KEY_SECRET]: true, [DEVIN_API_KEY_SECRET]: true });
    expect(await h.get(CURSOR_LAUNCH_OPERATION_ID).preflight!(actor({ orgRole: testRole("developer") }), { project: "prs", repository: "acme/app", prompt: "x" })).toBeNull();
    expect(await h.get(DEVIN_START_OPERATION_ID).preflight!(actor({ orgRole: testRole("developer") }), { project: "prs", prompt: "x" })).toBeNull();
    expect(h.checks).toEqual([
      { organizationId: "org", projectId: PROJECT, name: CURSOR_API_KEY_SECRET },
      { organizationId: "org", projectId: PROJECT, name: DEVIN_API_KEY_SECRET },
    ]);
  });

  test("a missing key sends owners and admins to the project's secrets page; the need names no value", async () => {
    const h = preflightHarness({});
    for (const orgRole of ["owner", "admin"].map((key) => testRole(key))) {
      const cursor = await h.get(CURSOR_LAUNCH_OPERATION_ID).preflight!(actor({ orgRole }), { project: "prs", repository: "acme/app", prompt: "x" });
      expect(cursor).toEqual({
        message: expect.stringContaining(CURSOR_API_KEY_SECRET),
        path: `/p/${PROJECT}/cloud/secrets`,
        refusal: { error: "cloud_secret_missing", reason: expect.stringContaining(CURSOR_API_KEY_SECRET) },
      });
      const devin = await h.get(DEVIN_START_OPERATION_ID).preflight!(actor({ orgRole }), { project: "prs", prompt: "x" });
      expect(devin).toMatchObject({ path: `/p/${PROJECT}/cloud/secrets`, refusal: { error: "cloud_secret_missing" } });
      expect(JSON.stringify([cursor, devin])).not.toContain(CURSOR_KEY);
    }
  });

  test("a developer, who launches but cannot set the key, gets cloud_secret_missing at once", async () => {
    const h = preflightHarness({});
    const error = await rejection(h.get(CURSOR_LAUNCH_OPERATION_ID).preflight!(actor({ orgRole: testRole("developer") }), { project: "prs", repository: "acme/app", prompt: "x" }));
    expect(apiError(error)).toMatchObject({ status: 409, error: "cloud_secret_missing" });
  });

  test("the run's own checks come first: a role that cannot launch, a project out of reach, bad input", async () => {
    const h = preflightHarness({});
    expect(apiError(await rejection(h.get(DEVIN_START_OPERATION_ID).preflight!(actor({ orgRole: testRole("member") }), { project: "prs", prompt: "x" })))).toMatchObject({
      status: 403,
    });
    expect(await rejection(h.get(DEVIN_START_OPERATION_ID).preflight!(actor({ orgRole: testRole("owner") }), { project: "nope", prompt: "x" }))).toBeInstanceOf(ConsoleApiError);
    expect(await rejection(h.get(DEVIN_START_OPERATION_ID).preflight!(actor({ orgRole: testRole("owner") }), { project: "prs" }))).toBeTruthy();
    expect(h.checks).toHaveLength(0);
  });
});

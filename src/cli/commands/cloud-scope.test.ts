import { errorDiagnostic } from "../../utils/error-diagnostic.js";
import { afterEach, describe, expect, it, mock } from "bun:test";
import type { ConsoleApiClient } from "../../cloud-auth/client.js";
import type { CloudCredentials } from "../../cloud-auth/types.js";
import { closeConsoleScopeStore } from "../../console-scope/store.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../../test/ravi-state.js";
import { ContractError } from "../agent-contract.js";
import { runWithContext } from "../context.js";
import { getReturnsMetadata } from "../decorators.js";
import { resolveConsoleProjectRef, resolveConsoleScope } from "../../console-scope/resolver.js";
import { openSessionForCaller } from "../../library/service.js";
import { CloudScopeCommands } from "./cloud-scope.js";

let stateDir: string | null = null;

afterEach(async () => {
  closeConsoleScopeStore();
  if (stateDir) {
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  }
});

describe("cloud scope CLI commands", () => {
  it("sets and shows a session Console project default", async () => {
    stateDir = await createIsolatedRaviState("ravi-cloud-scope-command-test-");
    const client = makeClient();
    const command = new CloudScopeCommands({
      client,
      readCredentials: makeReadCredentials(),
      getContext: () => ({ sessionName: "ravi-console" }),
    });

    const { output: setOutput } = await captureConsole(() =>
      command.set("rbbt-ravi", true, undefined, undefined, undefined, undefined, true),
    );
    const setPayload = JSON.parse(setOutput);

    expect(setPayload).toMatchObject({
      success: true,
      target: {
        scopeKind: "session",
        scopeKey: "ravi-console",
      },
      scope: {
        project: {
          ref: "rbbt-ravi",
          id: "proj_1",
        },
      },
    });

    // The gateway validates this payload against the declared return schema;
    // a saved default has no resolved `source`.
    expect(getReturnsMetadata(CloudScopeCommands).get("set")?.safeParse(setPayload).success).toBe(true);

    const { output: showOutput } = await captureConsole(() => command.show(undefined, true));
    const showPayload = JSON.parse(showOutput);

    expect(showPayload).toMatchObject({
      success: true,
      scope: {
        source: "session_default",
        project: {
          ref: "rbbt-ravi",
        },
      },
    });
  });

  it("keeps saved defaults isolated by selected Console organization", async () => {
    stateDir = await createIsolatedRaviState("ravi-cloud-scope-multi-org-test-");

    const luisCommand = new CloudScopeCommands({
      client: makeClient([{ id: "proj_luis", slug: "filipe-ai", name: "Filipe AI" }]),
      readCredentials: makeReadCredentials({ id: "org_luis", slug: "luis", name: "Luis" }),
      getContext: () => ({ sessionName: "ravi-console" }),
    });
    await captureConsole(() => luisCommand.set("filipe-ai", true, undefined, undefined, undefined, undefined, true));

    const rbbtCommand = new CloudScopeCommands({
      client: makeClient([{ id: "proj_rbbt", slug: "rbbt-ravi", name: "RBBT Ravi" }]),
      readCredentials: makeReadCredentials({ id: "org_rbbt", slug: "rbbt", name: "RBBT" }),
      getContext: () => ({ sessionName: "ravi-console" }),
    });
    await captureConsole(() => rbbtCommand.set("rbbt-ravi", true, undefined, undefined, undefined, undefined, true));

    const { output: luisOutput } = await captureConsole(() => luisCommand.show(undefined, true));
    const { output: rbbtOutput } = await captureConsole(() => rbbtCommand.show(undefined, true));

    expect(JSON.parse(luisOutput).scope).toMatchObject({
      organization: { slug: "luis" },
      project: { ref: "filipe-ai" },
    });
    expect(JSON.parse(rbbtOutput).scope).toMatchObject({
      organization: { slug: "rbbt" },
      project: { ref: "rbbt-ravi" },
    });
  });

  it("explains missing project without treating a local project name as remote scope", async () => {
    stateDir = await createIsolatedRaviState("ravi-cloud-scope-missing-test-");
    const client = makeClient([
      { id: "proj_1", slug: "rbbt-ravi", name: "RBBT Ravi" },
      { id: "proj_2", slug: "filipe-ai", name: "Filipe AI" },
    ]);
    const command = new CloudScopeCommands({
      client,
      readCredentials: makeReadCredentials(),
      getContext: () => ({
        sessionName: "ravi-console",
        context: {
          contextId: "ctx_1",
          contextKey: "rctx_1",
          kind: "runtime",
          capabilities: [],
          createdAt: Date.now(),
          metadata: {
            project: { slug: "rbbt" },
          },
        },
      }),
    });

    const { output } = await captureConsole(() => command.explain(undefined, undefined, true));
    const payload = JSON.parse(output);

    expect(payload.resolved.project).toBeNull();
    expect(JSON.stringify(payload)).not.toContain('"ref":"rbbt"');
    expect(JSON.stringify(payload)).toContain("rbbt-ravi");
    expect(JSON.stringify(payload)).toContain("filipe-ai");
    expect(payload.missingProjectCommand).toContain("ravi cloud scope set --project <project-ref>");
  });

  // Manual v2 agent-first contract: set/clear are declared UNBRAKED (reversible
  // local-default pair), and the legacy CloudAuthError funnel must never
  // swallow a ContractError raised by the contract layer.
  it("rejects an unknown project ref as PAYLOAD_INVALID instead of PROJECT_ACCESS_DENIED", async () => {
    stateDir = await createIsolatedRaviState("ravi-cloud-scope-unknown-ref-");
    const command = new CloudScopeCommands({
      client: makeClient([{ id: "proj_1", slug: "rbbt-ravi", name: "RBBT" }]),
      readCredentials: makeReadCredentials(),
      getContext: () => ({ sessionName: "ravi-console" }),
    });

    let caught: unknown;
    try {
      await captureConsole(() =>
        command.set("missing-project", true, undefined, undefined, undefined, undefined, true),
      );
    } catch (error) {
      caught = error;
    }

    expect(caught).toMatchObject({ code: "PAYLOAD_INVALID" });
    expect(String((caught as Error).message)).toContain('Console project "missing-project" was not found');
    expect(String((caught as Error).message)).toContain("ravi cloud scope set --project <project-ref>");
    expect(String((caught as Error).message)).toContain("Visible project refs: rbbt-ravi.");
    expect(String((caught as Error).message)).not.toContain("not visible in the selected organization");
  });

  it("sets --global and lets a new agent inherit the install default", async () => {
    stateDir = await createIsolatedRaviState("ravi-cloud-scope-global-command-");
    const setCommand = new CloudScopeCommands({
      client: makeClient(),
      readCredentials: makeReadCredentials(),
      getContext: () => ({ sessionName: "ravi-console" }),
    });
    const { output: setOutput } = await captureConsole(() =>
      setCommand.set("rbbt-ravi", undefined, undefined, undefined, true, undefined, true),
    );
    const setPayload = JSON.parse(setOutput);
    expect(setPayload).toMatchObject({
      success: true,
      target: { scopeKind: "global", scopeKey: "default" },
      scope: { project: { ref: "rbbt-ravi" } },
    });

    const showCommand = new CloudScopeCommands({
      client: makeClient([
        { id: "proj_1", slug: "rbbt-ravi", name: "RBBT" },
        { id: "proj_2", slug: "filipe-ai", name: "Filipe" },
      ]),
      readCredentials: makeReadCredentials(),
      getContext: () => ({ agentId: "fresh-agent" }),
    });
    const { output: showOutput } = await captureConsole(() => showCommand.show(undefined, true));
    expect(JSON.parse(showOutput)).toMatchObject({
      success: true,
      scope: {
        source: "global_default",
        project: { ref: "rbbt-ravi" },
      },
    });
  });

  describe("through the gateway (caller cwd)", () => {
    const TWO = [
      { id: "proj_1", slug: "known", name: "Known" },
      { id: "proj_2", slug: "duplicate", name: "Duplicate" },
    ];
    const build = () => new CloudScopeCommands({ client: makeClient(TWO), readCredentials: makeReadCredentials() });
    const gateway = <T>(cwd: string | undefined, fn: () => T) =>
      runWithContext({ transport: "gateway", ...(cwd ? { cwd } : {}) }, fn);

    it("set then show use the same caller cwd, over an existing global default", async () => {
      stateDir = await createIsolatedRaviState("ravi-cloud-scope-gateway-seq-");
      const command = build();
      await captureConsole(() => command.set("known", undefined, undefined, undefined, true, undefined, true));
      const { output: setOut } = await captureConsole(() =>
        gateway("/tmp/caller-ws-a", () =>
          command.set("duplicate", undefined, undefined, true, undefined, undefined, true),
        ),
      );
      expect(JSON.parse(setOut).target).toEqual({ scopeKind: "workspace", scopeKey: "/tmp/caller-ws-a" });
      const { output: showOut } = await captureConsole(() =>
        gateway("/tmp/caller-ws-a", () => command.show(undefined, true)),
      );
      expect(JSON.parse(showOut).scope).toMatchObject({ source: "workspace_default", project: { ref: "duplicate" } });
    });

    it("a gateway call with no caller cwd never writes or clears the daemon's directory", async () => {
      stateDir = await createIsolatedRaviState("ravi-cloud-scope-gateway-nocwd-");
      const command = build();
      const runs: Array<() => Promise<unknown>> = [
        () => command.set("duplicate", undefined, undefined, true, undefined, undefined, true),
        () => command.set("duplicate", undefined, undefined, undefined, undefined, undefined, true),
        () => command.clear(undefined, undefined, true, undefined, undefined, true),
      ];
      for (const run of runs) {
        await expect(captureConsole(() => gateway(undefined, run))).rejects.toThrow(/no usable working directory/);
      }
      // an absolute workspace path needs no caller cwd
      const { output } = await captureConsole(() =>
        gateway(undefined, () =>
          command.set("duplicate", undefined, undefined, "/tmp/explicit-ws", undefined, undefined, true),
        ),
      );
      expect(JSON.parse(output).target).toEqual({ scopeKind: "workspace", scopeKey: "/tmp/explicit-ws" });
    });

    it("set, show, explain and the consumers of the scope (resolveConsoleScope) agree on the caller cwd", async () => {
      stateDir = await createIsolatedRaviState("ravi-cloud-scope-gateway-consumers-");
      const command = build();
      await captureConsole(() => command.set("known", undefined, undefined, undefined, true, undefined, true));
      await captureConsole(() =>
        gateway("/tmp/caller-ws-a", () =>
          command.set("duplicate", undefined, undefined, true, undefined, undefined, true),
        ),
      );
      const deps = { client: makeClient(TWO), readCredentials: makeReadCredentials() };
      // what `pages`, `bases`, `meetings` ... call: plain deps, no cwd of their own
      const consumer = await gateway("/tmp/caller-ws-a", () => resolveConsoleScope({}, deps));
      expect(consumer).toMatchObject({ source: "workspace_default", project: { ref: "duplicate" } });
      const { output } = await captureConsole(() =>
        gateway("/tmp/caller-ws-a", () => command.explain(undefined, undefined, true)),
      );
      expect(JSON.stringify(JSON.parse(output))).toContain("/tmp/caller-ws-a");
      // the entry point `pages list` uses (resolvePagesProject -> resolveConsoleProjectRef)
      const pagesProject = await gateway("/tmp/caller-ws-a", () => resolveConsoleProjectRef({}, deps));
      expect(pagesProject.projectRef).toBe("duplicate");
      // another caller directory does not see it
      const other = await gateway("/tmp/caller-ws-b", () => resolveConsoleScope({}, deps));
      expect(other).toMatchObject({ source: "global_default", project: { ref: "known" } });
    });

    it("the tool transport and a local call do not require a caller cwd", async () => {
      stateDir = await createIsolatedRaviState("ravi-cloud-scope-tool-transport-");
      const command = build();
      const { output } = await captureConsole(() =>
        runWithContext({ transport: "tool" }, () =>
          command.set("duplicate", undefined, undefined, true, undefined, undefined, true),
        ),
      );
      expect(JSON.parse(output).target).toMatchObject({ scopeKind: "workspace", scopeKey: process.cwd() });
    });

    it("a workspace with surrounding spaces is trimmed, not read as a relative path", async () => {
      stateDir = await createIsolatedRaviState("ravi-cloud-scope-gateway-trim-");
      const command = build();
      const { output } = await captureConsole(() =>
        gateway("/tmp/caller-ws-a", () =>
          command.set("duplicate", undefined, undefined, " /tmp/abs ", undefined, undefined, true),
        ),
      );
      expect(JSON.parse(output).target).toEqual({ scopeKind: "workspace", scopeKey: "/tmp/abs" });
    });

    it("an agent turn cannot pick another workspace's project by declaring its cwd (Library view boundary)", async () => {
      stateDir = await createIsolatedRaviState("ravi-cloud-scope-gateway-spoof-");
      const command = build();
      await captureConsole(() => command.set("known", undefined, undefined, undefined, true, undefined, true));
      await captureConsole(() =>
        command.set("duplicate", undefined, undefined, "/tmp/poc-ws-b", undefined, undefined, true),
      );
      const deps = {
        client: makeClient(TWO),
        readCredentials: makeReadCredentials(),
        lookupAgentCwd: () => "/tmp/poc-ws-a",
      };
      const agentGateway = <T>(cwd: string, fn: () => T) =>
        runWithContext(
          {
            transport: "gateway",
            cwd,
            agentId: "agent-a",
            sessionKey: "agent:agent-a:main",
            sessionName: "agent-a-main",
          },
          fn,
        );
      const spoofed = await agentGateway("/tmp/poc-ws-b", () => resolveConsoleScope({}, deps));
      expect(spoofed).toMatchObject({ source: "global_default", project: { ref: "known" } });
      // the Library pins collector resolves with the agent's configured cwd: search, pins and the
      // visibility check must name the same project for the same agent (Codex B4)
      const pins = await agentGateway("/tmp/poc-ws-b", () =>
        resolveConsoleScope({}, { ...deps, cwd: "/tmp/poc-ws-a" }),
      );
      expect(pins.project?.ref).toBe(spoofed.project?.ref);
      // the operator's own CLI (no agent, no session) still resolves by the cwd it declares
      const operator = await gateway("/tmp/poc-ws-b", () => resolveConsoleScope({}, deps));
      expect(operator).toMatchObject({ source: "workspace_default", project: { ref: "duplicate" } });
      // Library: the agent's own project is its view; another project stays out of it
      await expect(
        agentGateway("/tmp/poc-ws-b", () =>
          openSessionForCaller("duplicate", { agentId: "agent-a" } as never, { session: deps } as never),
        ),
      ).rejects.toThrow(/not this agent's Console project/);
    });

    it("a relative workspace resolves against the caller cwd, not the daemon's", async () => {
      stateDir = await createIsolatedRaviState("ravi-cloud-scope-gateway-rel-");
      const command = build();
      const { output } = await captureConsole(() =>
        gateway("/tmp/caller-ws-a", () =>
          command.set("duplicate", undefined, undefined, "sub", undefined, undefined, true),
        ),
      );
      expect(JSON.parse(output).target).toEqual({ scopeKind: "workspace", scopeKey: "/tmp/caller-ws-a/sub" });
    });
  });

  it("rethrows ContractError instead of wrapping it in the CloudAuthError funnel", async () => {
    stateDir = await createIsolatedRaviState("ravi-cloud-scope-contract-test-");
    const boom = new ContractError("cloud scope set", "SOME_CONTRACT_CODE", "boom", 3, {
      ...errorDiagnostic("boom", { operation: "cloud scope set" }),
      ...{ dryRun: true },
    });
    const command = new CloudScopeCommands({
      client: makeClient(),
      readCredentials: makeReadCredentials(),
      listProjects: async () => {
        throw boom;
      },
      getContext: () => ({ sessionName: "ravi-console" }),
    });

    let caught: unknown;
    try {
      await captureConsole(() => command.set("rbbt-ravi", true, undefined, undefined, undefined, undefined, true));
    } catch (error) {
      caught = error;
    }

    expect(caught).toBe(boom);
    expect((caught as ContractError).exitCode).toBe(3);
  });
});

async function captureConsole<T>(run: () => T | Promise<T>): Promise<{ output: string; result: T }> {
  const originalLog = console.log;
  const lines: string[] = [];
  console.log = (...args: unknown[]) => {
    lines.push(args.map((arg) => String(arg)).join(" "));
  };
  try {
    const result = await run();
    return { output: lines.join("\n"), result };
  } finally {
    console.log = originalLog;
  }
}

function makeClient(projects: Array<Record<string, unknown>> = [{ id: "proj_1", slug: "rbbt-ravi", name: "RBBT" }]) {
  return {
    me: mock(async () => ({
      user: { email: "alice@example.com" },
      organization: { id: "org_1", name: "Acme" },
    })),
    requestJson: mock(async (method: string, path: string) => {
      expect(method).toBe("GET");
      expect(path).toBe("/api/cli/projects");
      return projects;
    }),
  } as unknown as ConsoleApiClient;
}

function makeReadCredentials(organization: CloudCredentials["organization"] = { id: "org_1", name: "Acme" }) {
  return () => makeCredentials(organization);
}

function makeCredentials(organization: CloudCredentials["organization"]): CloudCredentials {
  return {
    version: 1,
    consoleUrl: "https://console.example",
    installationId: "ins_123",
    accessToken: "access-secret",
    refreshToken: "refresh-secret",
    accessTokenExpiresAt: "2026-05-10T00:00:00.000Z",
    refreshTokenExpiresAt: "2026-06-10T00:00:00.000Z",
    scopes: ["console.projects.read", "console.projects.link"],
    user: { email: "alice@example.com" },
    organization,
    createdAt: "2026-05-09T00:00:00.000Z",
    updatedAt: "2026-05-09T00:00:00.000Z",
  };
}

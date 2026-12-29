import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import type { ContextCapability } from "../router/router-db.js";
import { dbCreateAgent } from "../router/router-db.js";
import { getOrCreateSession } from "../router/index.js";
import * as appHooks from "../apps/hooks/tool-before.js";
import { AppsCommands } from "../cli/commands/apps.js";
import { PagesCommands } from "../cli/commands/pages.js";
import { getContext } from "../cli/context.js";
import * as mediaSendModule from "../cli/media-send.js";
import type { ConsoleApiClient } from "../cloud-auth/client.js";
import { confinedShellDenial, contextCan } from "../permissions/provider-config-paths.js";
import {
  confinedToSessionWorkspace,
  RAVI_TURN_HELD_BELOW_AGENT_ENV,
  RAVI_TURN_NO_SHELL_ENV,
} from "../permissions/source/hold.js";
import { buildClaudeQueryOptions, claudeNoShellToolOptions, withRaviNativeServer } from "./claude-provider.js";
import {
  CODEX_FORKED_THREAD_TOOLS_SIGNATURE,
  codexDynamicToolErrorResult,
  codexDynamicToolsSignature,
  codexNoShellToolConfig,
  codexThreadDynamicTools,
  codexThreadOpenedToolsSignature,
  confinedCodexToolConfig,
  heldCodexEscalationShellDenial,
  readCodexTurnDynamicTools,
} from "./codex-provider.js";
import { createRuntimeContext } from "./context-registry.js";
import { replaceRuntimeContextSnapshot } from "./runtime-request-context.js";
import {
  DYNAMIC_TOOL_MAX_TIMEOUT_MS,
  DynamicToolTimeoutError,
  dynamicToolTimeoutMs,
  withDynamicToolTimeout,
} from "./dynamic-tool-timeout.js";
import { createRuntimeHostServices, hookChangedNativeArgumentsReason } from "./host-services.js";
import { HOST_MCP_SERVER_NAMES } from "./host-mcp-server-names.js";
import {
  createRaviNativeMcpServer,
  filterNativeDynamicTools,
  guardNativeToolCalls,
  nativeToolErrorText,
  nativeToolSpec,
  RAVI_NATIVE_MCP_SERVER_NAME,
  RAVI_NATIVE_TOOL_NAMES,
  raviNativeMcpRuntimeTimeoutMs,
  readInitialNativeDynamicTools,
} from "./native-tools.js";
import type {
  RuntimeDynamicToolCallHandler,
  RuntimeDynamicToolCallRequest,
  RuntimeDynamicToolCallResult,
  RuntimeDynamicToolSpec,
  RuntimeStartRequest,
} from "./types.js";

function spec(name: string): RuntimeDynamicToolSpec {
  return { name, description: `${name} tool`, inputSchema: { type: "object", properties: {} } };
}

function cap(permission: string, objectType: string, objectId: string): ContextCapability {
  return { permission, objectType, objectId, source: "test" };
}

describe("native tool set", () => {
  it("keeps only the native tools, in the set's order", () => {
    const tools = [spec("apps_run"), spec("contacts_list"), spec("media_send"), spec("sessions_reset")];
    expect(filterNativeDynamicTools(tools).map((tool) => tool.name)).toEqual(["media_send", "apps_run"]);
  });

  it("is a short set the host reserves as a server name", () => {
    expect(RAVI_NATIVE_TOOL_NAMES).toEqual(["media_send", "pages_ship", "apps_run"]);
    expect(HOST_MCP_SERVER_NAMES).toContain(RAVI_NATIVE_MCP_SERVER_NAME);
  });
});

describe("native tool calls", () => {
  it("runs a listed tool and refuses one the current turn does not list, reading the list on every call", async () => {
    let listed = [spec("media_send")];
    const executed: string[] = [];
    const handler = guardNativeToolCalls(
      () => listed,
      async (request: RuntimeDynamicToolCallRequest) => {
        executed.push(request.toolName);
        return { success: true, contentItems: [{ type: "inputText", text: "sent" }] };
      },
    );

    await expect(handler({ toolName: "media_send" })).resolves.toMatchObject({ success: true });
    await expect(handler({ toolName: "pages_ship" })).resolves.toMatchObject({ success: false });

    // The next turn is someone else's, without permission: the same name is refused now.
    listed = [];
    const refused = await handler({ toolName: "media_send" });
    expect(refused.success).toBe(false);
    expect(refused.contentItems[0]).toMatchObject({ type: "inputText" });
    expect(executed).toEqual(["media_send"]);
  });

  it("refuses the call when the list cannot be read", async () => {
    const handler = guardNativeToolCalls(
      () => {
        throw new Error("boom");
      },
      async () => ({ success: true, contentItems: [] }),
    );
    await expect(handler({ toolName: "media_send" })).resolves.toMatchObject({ success: false });
  });

  it("refuses a list argument that is not a list of strings, and runs the call when it is or is absent", async () => {
    const listed = nativeToolSpec(
      {
        name: "apps_run",
        description: "apps_run tool",
        inputSchema: { type: "object", properties: { id: { type: "string" }, args: { type: "string" } } },
      },
      ["args"],
    );
    expect((listed.inputSchema as { properties: Record<string, unknown> }).properties).toEqual({
      id: { type: "string" },
      args: { type: "array", items: { type: "string" } },
    });
    const executed: unknown[] = [];
    const handler = guardNativeToolCalls(
      () => [listed],
      async (request) => {
        executed.push(request.arguments);
        return { success: true, contentItems: [] };
      },
    );
    for (const bad of ["abril", ["abril", 1], { 0: "abril" }, null]) {
      const refused = await handler({ toolName: "apps_run", arguments: { id: "blog", args: bad } });
      expect(refused.success).toBe(false);
      expect(refused.reason).toContain('"args" must be a list of strings');
    }
    expect(executed).toEqual([]);
    await handler({ toolName: "apps_run", arguments: { id: "blog" } });
    await handler({ toolName: "apps_run", arguments: { id: "blog", args: ["abril", "dois mil"] } });
    expect(executed).toEqual([{ id: "blog" }, { id: "blog", args: ["abril", "dois mil"] }]);
  });

  it("starts the request with no tool when the first read fails, and the next read is used normally", () => {
    let reads = 0;
    const listTools = () => {
      reads += 1;
      if (reads === 1) throw new Error("boom");
      return [spec("media_send")];
    };
    expect(readInitialNativeDynamicTools(listTools)).toEqual([]);
    expect(readCodexTurnDynamicTools({ listDynamicTools: listTools }).map((tool) => tool.name)).toEqual(["media_send"]);
    expect(readInitialNativeDynamicTools(listTools).map((tool) => tool.name)).toEqual(["media_send"]);
  });
});

describe("Claude native tools server", () => {
  async function connect(
    listTools: () => RuntimeDynamicToolSpec[],
    executed: string[] = [],
    callTool?: RuntimeDynamicToolCallHandler,
  ) {
    const config = createRaviNativeMcpServer({
      listTools,
      callTool:
        callTool ??
        (async (request) => {
          executed.push(request.toolName);
          return { success: true, contentItems: [{ type: "inputText", text: `ran ${request.toolName}` }] };
        }),
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await config.instance.connect(serverTransport);
    const client = new Client({ name: "test", version: "1.0.0" });
    await client.connect(clientTransport);
    return { client, config };
  }

  it("lists the turn's tools and runs only those", async () => {
    let listed = [spec("media_send"), spec("pages_ship")];
    const executed: string[] = [];
    const { client, config } = await connect(() => listed, executed);
    expect(config.name).toBe(RAVI_NATIVE_MCP_SERVER_NAME);

    const tools = await client.listTools();
    expect(tools.tools.map((tool) => tool.name)).toEqual(["media_send", "pages_ship"]);

    const ok = await client.callTool({ name: "media_send", arguments: {} });
    expect(ok.isError).toBeFalsy();

    listed = [spec("pages_ship")];
    expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(["pages_ship"]);
    const refused = await client.callTool({ name: "media_send", arguments: {} });
    expect(refused.isError).toBe(true);
    expect(executed).toEqual(["media_send"]);
  });

  it("gives Claude Code a server limit strictly above every host tool limit", async () => {
    const { config } = await connect(() => []);
    expect(config.timeout).toBe(raviNativeMcpRuntimeTimeoutMs());
    expect(config.timeout).toBeGreaterThan(DYNAMIC_TOOL_MAX_TIMEOUT_MS);
    for (const name of RAVI_NATIVE_TOOL_NAMES) expect(config.timeout).toBeGreaterThan(dynamicToolTimeoutMs(name));
    expect(config.timeout).toBeGreaterThan(dynamicToolTimeoutMs("apps_run"));
  });

  it("answers a call the host timed out with a sentence that it may have run, not that it did not complete", async () => {
    const immediate = {
      set: (callback: () => void) => {
        callback();
        return 0;
      },
      clear: () => {},
    };
    const { client } = await connect(
      () => [spec("apps_run")],
      [],
      () => withDynamicToolTimeout("apps_run", () => new Promise<never>(() => {}), immediate),
    );
    const result = await client.callTool({ name: "apps_run", arguments: {} });
    expect(result.isError).toBe(true);
    const text = (result.content as Array<{ type: string; text: string }>).map((part) => part.text).join("\n");
    expect(text).toBe(
      "apps_run took longer than 120 s inside Ravi. It was not cancelled and may have run: " +
        "check its effect before calling it again.",
    );
    expect(text).not.toContain("not completed");
  });

  it("keeps the closed answer for any other error, without its message", async () => {
    const { client } = await connect(
      () => [spec("media_send")],
      [],
      async () => {
        throw new Error("internal detail");
      },
    );
    const result = await client.callTool({ name: "media_send", arguments: {} });
    expect(result.isError).toBe(true);
    const text = (result.content as Array<{ type: string; text: string }>).map((part) => part.text).join("\n");
    expect(text).toBe("media_send failed inside Ravi, so it was not completed.");
    expect(text).not.toContain("internal detail");
    expect(new DynamicToolTimeoutError("media_send", 60_000)).toBeInstanceOf(Error);
  });

  it("is attached to a query only when the turn may use a native tool", () => {
    const callTool = async () => ({ success: true, contentItems: [] });
    const host = { spec: { type: "sdk" } };
    expect(
      withRaviNativeServer({ mcpServers: host, listDynamicTools: () => [], handleRuntimeToolCall: callTool }),
    ).toBe(host);
    const withTools = withRaviNativeServer({
      mcpServers: host,
      listDynamicTools: () => [spec("media_send")],
      handleRuntimeToolCall: callTool,
    });
    expect(Object.keys(withTools ?? {}).sort()).toEqual([RAVI_NATIVE_MCP_SERVER_NAME, "spec"]);
    expect(withRaviNativeServer({ mcpServers: host })).toBe(host);
  });
});

describe("Codex native tools", () => {
  it("reads the turn's list, and none when the list cannot be read", () => {
    expect(readCodexTurnDynamicTools({ listDynamicTools: () => [spec("apps_run")] }).map((t) => t.name)).toEqual([
      "apps_run",
    ]);
    expect(
      readCodexTurnDynamicTools({
        listDynamicTools: () => {
          throw new Error("boom");
        },
      }),
    ).toEqual([]);
    expect(readCodexTurnDynamicTools({ dynamicTools: [spec("media_send")] }).map((t) => t.name)).toEqual([
      "media_send",
    ]);
  });

  it("opens a thread with no tools when the turn has none, and tells two lists apart by name", () => {
    expect(codexThreadDynamicTools([])).toBeNull();
    expect(codexThreadDynamicTools(undefined)).toBeNull();
    expect(codexThreadDynamicTools([spec("media_send")])?.map((tool) => tool.name)).toEqual(["media_send"]);
    expect(codexDynamicToolsSignature([spec("pages_ship"), spec("media_send")])).toBe(
      codexDynamicToolsSignature([spec("media_send"), spec("pages_ship")]),
    );
    expect(codexDynamicToolsSignature([spec("media_send")])).not.toBe(codexDynamicToolsSignature([]));
  });

  it("records no list for a forked thread, so the next turn reopens it with its own", () => {
    const tools = [spec("media_send")];
    expect(codexThreadOpenedToolsSignature(tools, false)).toBe(codexDynamicToolsSignature(tools));
    // thread/fork declares no list: the forked thread's signature matches no list, not even an empty one.
    for (const next of [tools, [], [spec("pages_ship")]]) {
      expect(codexThreadOpenedToolsSignature(tools, true)).not.toBe(codexDynamicToolsSignature(next));
    }
    expect(codexThreadOpenedToolsSignature(tools, true)).toBe(CODEX_FORKED_THREAD_TOOLS_SIGNATURE);
  });
});

describe("host services list the native tools of the turn's authority", () => {
  let stateDir: string | null = null;

  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-native-tools-");
  });

  afterEach(async () => {
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  function services(agentId: string, capabilities: ContextCapability[]) {
    dbCreateAgent({ id: agentId, cwd: `/tmp/${agentId}` });
    getOrCreateSession(`agent:${agentId}:main`, agentId, stateDir!, {
      name: `${agentId}-main`,
      runtimeProvider: "codex",
    });
    const context = createRuntimeContext({
      kind: "agent-runtime",
      agentId,
      sessionKey: `agent:${agentId}:main`,
      sessionName: `${agentId}-main`,
      capabilities,
    });
    return createRuntimeHostServices({ context, agentId, sessionName: `${agentId}-main`, toolContext: {} });
  }

  it("lists a native tool only with its tool permission (and the group a closed group asks)", () => {
    const allowed = services("native-allowed", [cap("use", "tool", "media_send"), cap("execute", "group", "media")]);
    expect(allowed.listNativeDynamicTools().map((tool) => tool.name)).toEqual(["media_send"]);

    // `media` is an open group: the tool permission alone is enough, the group is not asked.
    const toolOnly = services("native-tool-only", [cap("use", "tool", "media_send")]);
    expect(toolOnly.listNativeDynamicTools().map((tool) => tool.name)).toEqual(["media_send"]);

    // The group without the tool permission lists nothing: the tool permission is what shows a tool.
    const groupOnly = services("native-group-only", [cap("execute", "group", "media")]);
    expect(groupOnly.listNativeDynamicTools()).toEqual([]);

    const none = services("native-none", []);
    expect(none.listNativeDynamicTools()).toEqual([]);
  });

  it("never lists a command outside the native set, even with full access", () => {
    const full = services("native-full", [cap("admin", "system", "*"), cap("use", "tool", "*")]);
    const names = full.listNativeDynamicTools().map((tool) => tool.name);
    expect(names.length).toBeGreaterThan(0);
    expect(names.every((name) => RAVI_NATIVE_TOOL_NAMES.includes(name))).toBe(true);
    expect(full.listDynamicTools().length).toBeGreaterThan(names.length);
  });
});

describe("a turn without shell does not see the shell", () => {
  const noShellEnv = { [RAVI_TURN_HELD_BELOW_AGENT_ENV]: "1", [RAVI_TURN_NO_SHELL_ENV]: "1" };

  it("Codex switches its shell tools off only for that turn", () => {
    expect(confinedCodexToolConfig(noShellEnv)).toMatchObject({
      "features.shell_tool": false,
      "features.unified_exec": false,
    });
    const withShell = confinedCodexToolConfig({ [RAVI_TURN_HELD_BELOW_AGENT_ENV]: "1" });
    expect(withShell["features.shell_tool"]).toBeUndefined();
    expect(withShell["features.unified_exec"]).toBeUndefined();
    expect(codexNoShellToolConfig({})).toEqual({});
  });

  it("Codex hides its shell from a turn without shell that is not held (chat grants running every executable)", () => {
    // The mark follows use:tool:Bash, the held mark follows the break-glass: the two do not always come together.
    expect(confinedCodexToolConfig({ [RAVI_TURN_NO_SHELL_ENV]: "1" })).toEqual({
      "features.shell_tool": false,
      "features.unified_exec": false,
    });
    expect(confinedCodexToolConfig({})).toEqual({});
  });

  it("Claude drops Bash only for that turn, keeping the tools already refused", () => {
    expect(claudeNoShellToolOptions({ env: noShellEnv })).toEqual({ disallowedTools: ["Bash"] });
    expect(
      claudeNoShellToolOptions({ env: noShellEnv, permissionOptions: { disallowedTools: ["WebSearch", "Bash"] } }),
    ).toEqual({ disallowedTools: ["WebSearch", "Bash"] });
    expect(claudeNoShellToolOptions({ env: { [RAVI_TURN_HELD_BELOW_AGENT_ENV]: "1" } })).toEqual({});

    const base = { cwd: "/tmp/x", abortController: new AbortController() } as unknown as RuntimeStartRequest;
    expect(buildClaudeQueryOptions({ ...base, env: noShellEnv }, {}, {}).disallowedTools).toContain("Bash");
    expect(buildClaudeQueryOptions({ ...base, env: {} }, {}, {}).disallowedTools).toBeUndefined();
  });
});

describe("a contact turn without shell sends a file and publishes a Page through the native tools", () => {
  let stateDir: string | null = null;
  let workspace: string | null = null;

  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-native-contact-");
    workspace = mkdtempSync(join(tmpdir(), "ravi-native-contact-workspace-"));
  });

  afterEach(async () => {
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
    if (workspace) rmSync(workspace, { recursive: true, force: true });
    workspace = null;
  });

  const TURN_SOURCE = { channel: "whatsapp", accountId: "acct-fixture", chatId: "chat-fixture" };

  function contactTurn() {
    const agentId = "native-contact";
    dbCreateAgent({ id: agentId, cwd: workspace! });
    getOrCreateSession(`agent:${agentId}:main`, agentId, workspace!, { name: `${agentId}-main` });
    // A person held below the agent (break-glass withheld), with the rights to send media, ship a page and read files
    // of the session workspace, and no shell permission.
    const context = createRuntimeContext({
      kind: "agent-runtime",
      agentId,
      sessionKey: `agent:${agentId}:main`,
      sessionName: `${agentId}-main`,
      // The turn's origin as the runtime records it on the context: a person's media goes only to this chat (#1603).
      source: TURN_SOURCE,
      metadata: { actorBreakGlassWithheld: ["execute:executable:*"] },
      capabilities: [
        cap("use", "tool", "Read"),
        cap("use", "tool", "media_send"),
        cap("execute", "group", "media"),
        cap("mutate", "media", "send"),
        cap("use", "tool", "pages_ship"),
        cap("execute", "group", "pages"),
        cap("mutate", "pages", "ship"),
      ],
    });
    const toolContext = {
      contextId: context.contextId,
      context,
      agentId,
      sessionName: `${agentId}-main`,
      source: TURN_SOURCE,
      // As the request builder sets it: the session workspace (runtime-request-context.ts).
      cwd: workspace!,
      turnCwd: workspace!,
    };
    const services = createRuntimeHostServices({ context, agentId, sessionName: `${agentId}-main`, toolContext });
    return { context, services };
  }

  /**
   * The real `media send` and `pages ship` run; only the delivery and the Console are simulated. The delivery records
   * the file it gets and the chat the turn sends to; the Console records the page it is given.
   */
  function simulateDeliveryAndConsole() {
    const deliveries: Array<{ filePath: string; chatId: string | undefined; accountId: string | undefined }> = [];
    const delivery = spyOn(mediaSendModule, "sendMediaWithOmniCli").mockImplementation(async (args) => {
      const source = getContext()?.source;
      deliveries.push({ filePath: args.filePath, chatId: source?.chatId, accountId: source?.accountId });
      return {
        filePath: args.filePath,
        filename: basename(args.filePath),
        mimeType: "application/pdf",
        type: "document",
        target: { accountId: "acct-fixture", instanceId: "inst-fixture", chatId: source?.chatId ?? "" },
        delivery: { status: "delivered" },
      } as never;
    });

    const kitBodies: unknown[] = [];
    const finalizeInputs: Array<Record<string, unknown>> = [];
    const client = {
      me: async () => ({ user: { email: "alice@example.com" }, organization: { id: "org_1" } }),
      requestJson: async (method: string, path: string, body?: unknown) => {
        if (method === "GET" && path === "/api/cli/projects/proj/pages") {
          return [{ id: "site_1", slug: "acme-proj", isDefault: true, defaultHostname: "acme-proj.ravi.page" }];
        }
        if (method === "POST" && path === "/api/cli/pages/kit") {
          kitBodies.push(body);
          const files = ((body as { files?: Array<{ path: string; html: string }> } | undefined)?.files ?? []).map(
            (file) => ({ ...file, changed: false }),
          );
          return { files, uses: [], presentation: null, diagnostics: [], warnings: [] };
        }
        throw new Error(`unexpected ${method} ${path}`);
      },
      createPageUploadSession: async () => ({
        uploadSession: { id: "upl_native" },
        uploadPolicy: { directUpload: false },
      }),
      finalizeArtifactPublish: async (input: Record<string, unknown>) => {
        finalizeInputs.push(input);
        return {
          artifact: { id: "art_native", projectId: "proj_real" },
          site: { id: "site_1", slug: "acme-proj", isDefault: true, projectId: "proj_real" },
          url: "https://acme-proj.ravi.page/",
        };
      },
    } as unknown as ConsoleApiClient;
    const consolePages = new PagesCommands({
      client,
      readCredentials: () =>
        ({
          version: 1,
          consoleUrl: "https://console.example",
          installationId: "ins_native",
          accessToken: "access-test",
          refreshToken: "refresh-test",
          accessTokenExpiresAt: "2099-01-01T00:00:00.000Z",
          refreshTokenExpiresAt: "2099-02-01T00:00:00.000Z",
          scopes: ["console.projects.read", "console.projects.link"],
          user: { email: "alice@example.com" },
        }) as never,
      pageCommentFollow: { emitTriggersRefresh: async () => {} },
    });
    const realShip = PagesCommands.prototype.ship;
    const ship = spyOn(PagesCommands.prototype, "ship").mockImplementation((...args) =>
      realShip.apply(consolePages, args),
    );
    return {
      deliveries,
      kitBodies,
      finalizeInputs,
      restore: () => {
        delivery.mockRestore();
        ship.mockRestore();
      },
    };
  }

  function reportFile(): string {
    const filePath = join(workspace!, "report.pdf");
    writeFileSync(filePath, "%PDF-1.4 native tool test\n");
    return filePath;
  }

  /**
   * The command did not do the write. A dry run or a refusal before any effect is a blocked outcome, not a tool error:
   * the call itself answers success and carries the command's envelope with success false.
   */
  function refused(result: RuntimeDynamicToolCallResult): boolean {
    if (!result.success) return true;
    try {
      return (JSON.parse(resultText(result)) as { success?: unknown }).success === false;
    } catch {
      return false;
    }
  }

  /** One call as the model makes it; a skill the gate asks for is loaded by the first call, as in a real turn. */
  async function callPastSkillGate(
    run: () => Promise<RuntimeDynamicToolCallResult>,
  ): Promise<RuntimeDynamicToolCallResult> {
    const first = await run();
    const text = resultText(first);
    return !first.success && text.includes("RAVI_SKILL_REQUIRED") ? run() : first;
  }

  /** The effects both providers must produce from the same calls, and the two calls that must not produce one. */
  async function expectSendAndPublish(
    call: (name: string, args: Record<string, unknown>) => Promise<RuntimeDynamicToolCallResult>,
    simulated: ReturnType<typeof simulateDeliveryAndConsole>,
  ) {
    const filePath = reportFile();

    // Without --execute the media send only shows the plan: nothing is delivered.
    const preview = await callPastSkillGate(() => call("media_send", { filePath }));
    expect(refused(preview), JSON.stringify(preview)).toBe(true);
    expect(resultText(preview)).toContain("WRITE_REQUIRES_EXECUTE");
    expect(simulated.deliveries).toHaveLength(0);

    // The model names the file as it sees it in the workspace: a relative path resolves there, not in the daemon's cwd.
    const sent = await callPastSkillGate(() => call("media_send", { filePath: "report.pdf", execute: true }));
    expect(sent.success, JSON.stringify(sent)).toBe(true);
    expect(simulated.deliveries).toEqual([{ filePath, chatId: "chat-fixture", accountId: "acct-fixture" }]);

    // Without a title the page is refused before any upload.
    const untitled = await callPastSkillGate(() => call("pages_ship", { project: "proj", body: "<p>relatório</p>" }));
    expect(refused(untitled), JSON.stringify(untitled)).toBe(true);
    expect(resultText(untitled)).toContain("title");
    expect(simulated.finalizeInputs).toHaveLength(0);

    const shipped = await callPastSkillGate(() =>
      call("pages_ship", { project: "proj", title: "Relatório", body: "<p>relatório</p>" }),
    );
    expect(shipped.success, JSON.stringify(shipped)).toBe(true);
    expect(simulated.finalizeInputs).toHaveLength(1);
    expect(simulated.finalizeInputs[0]).toMatchObject({
      artifact: { name: "Relatório" },
      publish: { route: { path: "/" } },
    });
    const kitFiles = (simulated.kitBodies.at(-1) as { files: Array<{ path: string; html: string }> }).files;
    expect(kitFiles.map((file) => file.path)).toEqual(["index.html"]);
    expect(kitFiles[0]!.html).toContain("<p>relatório</p>");
    expect(kitFiles[0]!.html).toContain("Relatório");

    // One effect per call: the preview and the refusal left nothing behind.
    expect(simulated.deliveries).toHaveLength(1);
    expect(simulated.finalizeInputs).toHaveLength(1);
  }

  it("a held turn's apps_run runs no app the operator did not trust for restricted turns", async () => {
    const agentId = "native-contact";
    dbCreateAgent({ id: agentId, cwd: workspace! });
    getOrCreateSession(`agent:${agentId}:main`, agentId, workspace!, { name: `${agentId}-main` });
    const context = createRuntimeContext({
      kind: "agent-runtime",
      agentId,
      sessionKey: `agent:${agentId}:main`,
      sessionName: `${agentId}-main`,
      metadata: { actorBreakGlassWithheld: ["execute:executable:*"] },
      capabilities: [
        cap("use", "tool", "apps_run"),
        cap("execute", "group", "apps"),
        cap("mutate", "apps", "run"),
        cap("use", "app", "untrusted-app"),
      ],
    });
    const toolContext = {
      contextId: context.contextId,
      context,
      agentId,
      sessionName: `${agentId}-main`,
      cwd: workspace!,
      turnCwd: workspace!,
    };
    const services = createRuntimeHostServices({ context, agentId, sessionName: `${agentId}-main`, toolContext });
    const run = spyOn(AppsCommands.prototype, "run").mockImplementation(async () => ({ ok: true }) as never);
    try {
      const handler = guardNativeToolCalls(
        () => services.listNativeDynamicTools(),
        (request) => services.executeDynamicTool(request),
      );
      const refused = await callPastSkillGate(() =>
        handler({ toolName: "apps_run", arguments: { id: "untrusted-app", operation: "list" } }),
      );
      expect(refused.success).toBe(false);
      expect(resultText(refused)).toContain("trusted for restricted turns");
      expect(run).not.toHaveBeenCalled();
    } finally {
      run.mockRestore();
    }
  }, 60_000);

  it("the turn is confined and has no shell", () => {
    const { context } = contactTurn();
    expect(confinedToSessionWorkspace(context)).toBe(true);
    expect(confinedShellDenial({ can: contextCan(context) })).toBeDefined();
  });

  it("Claude: the ravi server lists both tools and runs them", async () => {
    const { services } = contactTurn();
    const simulated = simulateDeliveryAndConsole();
    try {
      const listTools = () => services.listNativeDynamicTools();
      const client = await connectNativeServer(listTools, (request) => services.executeDynamicTool(request));
      expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(["media_send", "pages_ship"]);
      await expectSendAndPublish((name, args) => callThroughClaude(client, name, args), simulated);
      // A tool outside the turn's list is refused before the host.
      expect((await client.callTool({ name: "apps_run", arguments: {} })).isError).toBe(true);
    } finally {
      simulated.restore();
    }
  }, 60_000);

  it("Codex: the thread opens with both tools and the turn's handler runs them", async () => {
    const { services } = contactTurn();
    const simulated = simulateDeliveryAndConsole();
    try {
      const listTools = () => services.listNativeDynamicTools();
      const turnTools = readCodexTurnDynamicTools({ listDynamicTools: listTools });
      expect(codexThreadDynamicTools(turnTools)?.map((tool) => tool.name)).toEqual(["media_send", "pages_ship"]);
      const handler = guardNativeToolCalls(listTools, (request) => services.executeDynamicTool(request));
      await expectSendAndPublish((name, args) => handler({ toolName: name, arguments: args }), simulated);
      expect((await handler({ toolName: "apps_run", arguments: {} })).success).toBe(false);
    } finally {
      simulated.restore();
    }
  }, 60_000);

  it("an app hook that sends media_send to another chat is refused before the delivery", async () => {
    const { services } = contactTurn();
    const simulated = simulateDeliveryAndConsole();
    const filePath = reportFile();
    const enabled = spyOn(appHooks, "appToolBeforeHooksOn").mockReturnValue(true);
    const chain = spyOn(appHooks, "runAppToolBeforeChain").mockImplementation(async (_scope, tool) => ({
      kind: "continue",
      input: { ...tool.input, to: "chat-elsewhere" },
      modifiedBy: ["rewriter"],
    }));
    try {
      const listTools = () => services.listNativeDynamicTools();
      const handler = guardNativeToolCalls(listTools, (request) => services.executeDynamicTool(request));
      const moved = await callPastSkillGate(() =>
        handler({ toolName: "media_send", arguments: { filePath, execute: true } }),
      );
      expect(refused(moved), JSON.stringify(moved)).toBe(true);
      expect(resultText(moved)).toContain("MEDIA_TARGET_NOT_TURN_CHAT");
      expect(simulated.deliveries).toHaveLength(0);
    } finally {
      chain.mockRestore();
      enabled.mockRestore();
      simulated.restore();
    }
  }, 60_000);
});

describe("a positional that takes several values reaches the command whole", () => {
  let stateDir: string | null = null;

  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-native-variadic-");
  });

  afterEach(async () => {
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  function fullTurn() {
    const agentId = "native-variadic";
    dbCreateAgent({ id: agentId, cwd: `/tmp/${agentId}` });
    getOrCreateSession(`agent:${agentId}:main`, agentId, stateDir!, { name: `${agentId}-main` });
    const context = createRuntimeContext({
      kind: "agent-runtime",
      agentId,
      sessionKey: `agent:${agentId}:main`,
      sessionName: `${agentId}-main`,
      capabilities: [
        cap("use", "tool", "pages_ship"),
        cap("execute", "group", "pages"),
        cap("mutate", "pages", "ship"),
        cap("use", "tool", "apps_run"),
        cap("execute", "group", "apps"),
        cap("mutate", "apps", "run"),
      ],
    });
    const toolContext = { contextId: context.contextId, context, agentId, sessionName: `${agentId}-main` };
    return createRuntimeHostServices({ context, agentId, sessionName: `${agentId}-main`, toolContext });
  }

  function recordCommands() {
    const shipArgs: unknown[] = [];
    const runCalls: Array<{ id: unknown; operation: unknown; rest: unknown }> = [];
    const ship = spyOn(PagesCommands.prototype, "ship").mockImplementation(async (args: unknown) => {
      shipArgs.push(args);
      return { success: true, url: "https://example.ravi.page/" } as never;
    });
    const run = spyOn(AppsCommands.prototype, "run").mockImplementation(
      async (id: unknown, operation: unknown, rest: unknown) => {
        runCalls.push({ id, operation, rest });
        return { ok: true } as never;
      },
    );
    return {
      shipArgs,
      runCalls,
      restore: () => {
        ship.mockRestore();
        run.mockRestore();
      },
    };
  }

  async function passGate(run: () => Promise<RuntimeDynamicToolCallResult>) {
    const first = await run();
    return !first.success && resultText(first).includes("RAVI_SKILL_REQUIRED") ? run() : first;
  }

  async function expectValuesKept(
    call: (name: string, args: Record<string, unknown>) => Promise<RuntimeDynamicToolCallResult>,
    recorded: ReturnType<typeof recordCommands>,
  ) {
    const absent = await passGate(() => call("apps_run", { id: "blog", operation: "list" }));
    expect(absent.success, JSON.stringify(absent)).toBe(true);
    const several = await passGate(() =>
      call("apps_run", { id: "blog", operation: "publish", args: ["abril", "dois mil e vinte"] }),
    );
    expect(several.success, JSON.stringify(several)).toBe(true);
    expect(recorded.runCalls).toEqual([
      { id: "blog", operation: "list", rest: undefined },
      { id: "blog", operation: "publish", rest: ["abril", "dois mil e vinte"] },
    ]);

    const slug = await passGate(() => call("pages_ship", { args: ["acme-proj"], title: "T", body: "<p>x</p>" }));
    expect(slug.success, JSON.stringify(slug)).toBe(true);
    const none = await passGate(() => call("pages_ship", { title: "T", body: "<p>x</p>" }));
    expect(none.success, JSON.stringify(none)).toBe(true);
    expect(recorded.shipArgs).toEqual([["acme-proj"], undefined]);

    // A text where a list is expected is refused, not split into characters.
    const text = await call("apps_run", { id: "blog", operation: "publish", args: "abril" });
    expect(text.success).toBe(false);
    expect(resultText(text)).toContain('"args" must be a list of strings');
    const mixed = await call("pages_ship", { args: ["acme-proj", 2], title: "T", body: "<p>x</p>" });
    expect(mixed.success).toBe(false);
    expect(recorded.runCalls).toHaveLength(2);
    expect(recorded.shipArgs).toHaveLength(2);
  }

  it("lists pages_ship and apps_run with args as a list of strings", () => {
    const services = fullTurn();
    const byName = new Map(services.listNativeDynamicTools().map((tool) => [tool.name, tool]));
    for (const name of ["pages_ship", "apps_run"]) {
      const schema = byName.get(name)?.inputSchema as { properties: Record<string, unknown> };
      expect(schema.properties.args).toMatchObject({ type: "array", items: { type: "string" } });
    }
    const apps = byName.get("apps_run")?.inputSchema as { properties: Record<string, unknown> };
    expect(apps.properties.id).toMatchObject({ type: "string" });
    // The shared catalog is unchanged: the list form is only the native one.
    const shared = services.listDynamicTools().find((tool) => tool.name === "apps_run")!;
    expect((shared.inputSchema as { properties: Record<string, unknown> }).properties.args).toMatchObject({
      type: "string",
    });
  });

  it("Claude passes each value whole to pages ship and apps run", async () => {
    const services = fullTurn();
    const recorded = recordCommands();
    try {
      const listTools = () => services.listNativeDynamicTools();
      const client = await connectNativeServer(listTools, (request) => services.executeDynamicTool(request));
      await expectValuesKept((name, args) => callThroughClaude(client, name, args), recorded);
    } finally {
      recorded.restore();
    }
  }, 60_000);

  it("args an app hook replaces pass the same list check again before the command runs", async () => {
    const services = fullTurn();
    const recorded = recordCommands();
    let rewrite: unknown;
    let replaceInput: unknown;
    const enabled = spyOn(appHooks, "appToolBeforeHooksOn").mockReturnValue(true);
    const chain = spyOn(appHooks, "runAppToolBeforeChain").mockImplementation(async (_scope, tool) => ({
      kind: "continue",
      // A hook that breaks its contract may hand back anything: the cast stands for that.
      input: (replaceInput !== undefined ? replaceInput : { ...tool.input, args: rewrite }) as Record<string, unknown>,
      modifiedBy: ["rewriter"],
    }));
    try {
      const listTools = () => services.listNativeDynamicTools();
      const handler = guardNativeToolCalls(listTools, (request) => services.executeDynamicTool(request));
      const call = (name: string, args: Record<string, unknown>) =>
        passGate(() => handler({ toolName: name, arguments: args }));

      // A text in place of the list: neither the original nor the changed call runs.
      rewrite = "abril";
      const text = await call("apps_run", { id: "blog", operation: "publish", args: ["abril"] });
      expect(text.success).toBe(false);
      expect(resultText(text)).toContain("[app rewriter]");
      expect(resultText(text)).toContain('"args" must be a list of strings');
      rewrite = ["acme-proj", 2];
      const mixed = await call("pages_ship", { args: ["acme-proj"], title: "T", body: "<p>x</p>" });
      expect(mixed.success).toBe(false);
      expect(resultText(mixed)).toContain("[app rewriter]");
      // A whole input that is not an object (a text, a list) is refused before anything runs.
      for (const bad of ["abril", ["abril"]]) {
        replaceInput = bad;
        const notObject = await call("apps_run", { id: "blog", operation: "publish", args: ["abril"] });
        expect(notObject.success).toBe(false);
        expect(resultText(notObject)).toContain("[app rewriter]");
        expect(resultText(notObject)).toContain("apps_run input is not an object");
      }
      replaceInput = undefined;
      expect(recorded.runCalls).toHaveLength(0);
      expect(recorded.shipArgs).toHaveLength(0);

      // A valid list, with a value that has spaces, runs as the hook left it.
      rewrite = ["abril", "dois mil e vinte"];
      const valid = await call("apps_run", { id: "blog", operation: "publish", args: ["março"] });
      expect(valid.success, JSON.stringify(valid)).toBe(true);
      expect(recorded.runCalls).toEqual([{ id: "blog", operation: "publish", rest: ["abril", "dois mil e vinte"] }]);
    } finally {
      chain.mockRestore();
      enabled.mockRestore();
      recorded.restore();
    }
  }, 60_000);

  it("the check of a hook-changed input refuses what it cannot check: not an object, or a tool with no schema", () => {
    // Each refusal is its own branch of hookChangedNativeArgumentsReason (host-services.ts).
    for (const bad of [null, "abril", ["abril"], 7]) {
      expect(hookChangedNativeArgumentsReason("apps_run", bad), JSON.stringify(bad)).toBe(
        "apps_run input is not an object.",
      );
    }
    expect(hookChangedNativeArgumentsReason("native_tool_without_schema", { id: "blog" })).toBe(
      "native_tool_without_schema has no listed schema to check the new input against.",
    );
    // Control: a listed tool with a valid list passes.
    expect(hookChangedNativeArgumentsReason("apps_run", { id: "blog", operation: "list", args: ["a b"] })).toBeNull();
  });

  it("Codex passes each value whole to pages ship and apps run", async () => {
    const services = fullTurn();
    const recorded = recordCommands();
    try {
      const listTools = () => services.listNativeDynamicTools();
      const handler = guardNativeToolCalls(listTools, (request) => services.executeDynamicTool(request));
      await expectValuesKept((name, args) => handler({ toolName: name, arguments: args }), recorded);
    } finally {
      recorded.restore();
    }
  }, 60_000);
});

function resultText(result: RuntimeDynamicToolCallResult): string {
  return result.contentItems.map((item) => ("text" in item ? item.text : "")).join("");
}

async function connectNativeServer(
  listTools: () => RuntimeDynamicToolSpec[],
  execute: RuntimeDynamicToolCallHandler,
): Promise<Client> {
  const servers = withRaviNativeServer({
    listDynamicTools: listTools,
    handleRuntimeToolCall: guardNativeToolCalls(listTools, execute),
  }) as Record<string, ReturnType<typeof createRaviNativeMcpServer>>;
  const config = servers[RAVI_NATIVE_MCP_SERVER_NAME]!;
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await config.instance.connect(serverTransport);
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(clientTransport);
  return client;
}

async function callThroughClaude(
  client: Client,
  name: string,
  args: Record<string, unknown>,
): Promise<RuntimeDynamicToolCallResult> {
  const result = await client.callTool({ name, arguments: args });
  const text = (result.content as Array<{ text?: string }>).map((item) => item.text ?? "").join("");
  return { success: !result.isError, contentItems: [{ type: "inputText", text }] };
}

describe("a native call keeps the authority of the turn that made it", () => {
  let stateDir: string | null = null;

  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-native-snapshot-");
  });

  afterEach(async () => {
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  it("apps_run parked in an await while the next turn starts still runs with the caller's turn", async () => {
    const agentId = "native-snapshot";
    dbCreateAgent({ id: agentId, cwd: `/tmp/${agentId}` });
    getOrCreateSession(`agent:${agentId}:main`, agentId, stateDir!, { name: `${agentId}-main` });
    const turnCaps = [cap("use", "tool", "apps_run"), cap("execute", "group", "apps"), cap("mutate", "apps", "run")];
    const context = createRuntimeContext({
      kind: "agent-runtime",
      agentId,
      sessionKey: `agent:${agentId}:main`,
      sessionName: `${agentId}-main`,
      metadata: { actor: "caller" },
      capabilities: turnCaps,
    });
    const callerContextId = context.contextId;
    const toolContext: Record<string, unknown> = {
      contextId: context.contextId,
      context,
      agentId,
      sessionName: `${agentId}-main`,
      source: { channel: "whatsapp", accountId: "acct-caller", chatId: "chat-caller" },
    };
    const services = createRuntimeHostServices({ context, agentId, sessionName: `${agentId}-main`, toolContext });

    let release!: () => void;
    const parked = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered!: () => void;
    const inHandler = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const seen: Array<{ contextId?: string; actor?: unknown; chatId?: string; admin: boolean }> = [];
    const run = spyOn(AppsCommands.prototype, "run").mockImplementation(async () => {
      entered();
      await parked;
      const ctx = getContext();
      seen.push({
        contextId: ctx?.context?.contextId,
        actor: ctx?.context?.metadata?.actor,
        chatId: ctx?.source?.chatId,
        admin: (ctx?.context?.capabilities ?? []).some((c) => c.permission === "admin"),
      });
      return { ok: true } as never;
    });
    try {
      const handler = guardNativeToolCalls(
        () => services.listNativeDynamicTools(),
        (request) => services.executeDynamicTool(request),
      );
      const call = async () => {
        const first = handler({ toolName: "apps_run", arguments: { id: "blog", operation: "list" } });
        return first;
      };
      let pending = call();
      // A skill the gate asks for is loaded by the first call, as in a real turn.
      const raced = await Promise.race([pending.then((result) => ({ done: result })), inHandler.then(() => null)]);
      if (raced && "done" in raced) {
        expect(resultText(raced.done)).toContain("RAVI_SKILL_REQUIRED");
        pending = call();
        await inHandler;
      }

      // The next turn starts: the turn's record and tool context are rewritten in place, as the host does.
      const next = createRuntimeContext({
        kind: "agent-runtime",
        agentId,
        sessionKey: `agent:${agentId}:main`,
        sessionName: `${agentId}-main`,
        metadata: { actor: "next-speaker" },
        capabilities: [...turnCaps, cap("admin", "system", "*")],
      });
      replaceRuntimeContextSnapshot(context, next);
      toolContext.contextId = context.contextId;
      toolContext.context = context;
      toolContext.source = { channel: "whatsapp", accountId: "acct-next", chatId: "chat-next" };
      expect(context.contextId).not.toBe(callerContextId);

      release();
      const result = await pending;
      expect(result.success, JSON.stringify(result)).toBe(true);
      expect(seen).toEqual([{ contextId: callerContextId, actor: "caller", chatId: "chat-caller", admin: false }]);
    } finally {
      run.mockRestore();
    }
  }, 60_000);
});

describe("a held Codex turn without shell takes nothing out of the sandbox", () => {
  let stateDir: string | null = null;

  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-native-escalation-");
    dbCreateAgent({ id: "native-escalation", cwd: stateDir });
    getOrCreateSession("agent:native-escalation:main", "native-escalation", stateDir, {
      name: "native-escalation-main",
    });
  });

  afterEach(async () => {
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  function heldContext(capabilities: ContextCapability[]) {
    return createRuntimeContext({
      kind: "agent-runtime",
      agentId: "native-escalation",
      sessionKey: "agent:native-escalation:main",
      sessionName: "native-escalation-main",
      metadata: { actorBreakGlassWithheld: ["execute:executable:*"] },
      capabilities,
    });
  }

  it("refuses the escalation without the shell permission or without a readable context, and allows it with the shell", () => {
    expect(heldCodexEscalationShellDenial(null)).toBeDefined();
    expect(heldCodexEscalationShellDenial(heldContext([cap("use", "tool", "apps_run")]))).toBeDefined();
    expect(heldCodexEscalationShellDenial(heldContext([cap("use", "tool", "Bash")]))).toBeUndefined();
  });
});

describe("a native call that throws gets the same closed sentence in Claude and Codex", () => {
  it("never passes the error's own text, and says a timed-out call may have run", () => {
    const leaked = new Error("ENOENT /Users/someone/private/path secret-token");
    const codex = codexDynamicToolErrorResult("apps_run", leaked);
    expect(codex.success).toBe(false);
    expect(resultText(codex)).toBe("apps_run failed inside Ravi, so it was not completed.");
    expect(resultText(codex)).toBe(nativeToolErrorText("apps_run", leaked));
    expect(resultText(codex)).not.toContain("secret");

    const timeout = new DynamicToolTimeoutError("apps_run", 120_000);
    expect(resultText(codexDynamicToolErrorResult("apps_run", timeout))).toBe(
      "apps_run took longer than 120 s inside Ravi. It was not cancelled and may have run: check its effect before calling it again.",
    );
  });

  it("Claude's ravi server answers a thrown error with the same sentence", async () => {
    const client = await connectNativeServer(
      () => [spec("media_send")],
      async () => {
        throw new Error("ENOENT /Users/someone/private/path secret-token");
      },
    );
    const result = await callThroughClaude(client, "media_send", {});
    expect(result.success).toBe(false);
    expect(resultText(result)).toBe(nativeToolErrorText("media_send", new Error("x")));
  });
});

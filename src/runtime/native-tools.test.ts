import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import type { ContextCapability } from "../router/router-db.js";
import { dbCreateAgent } from "../router/router-db.js";
import { getOrCreateSession } from "../router/index.js";
import { MediaCommands } from "../cli/commands/media.js";
import { PagesCommands } from "../cli/commands/pages.js";
import { confinedShellDenial, contextCan } from "../permissions/provider-config-paths.js";
import {
  confinedToSessionWorkspace,
  RAVI_TURN_HELD_BELOW_AGENT_ENV,
  RAVI_TURN_NO_SHELL_ENV,
} from "../permissions/source/hold.js";
import { buildClaudeQueryOptions, claudeNoShellToolOptions, withRaviNativeServer } from "./claude-provider.js";
import {
  codexDynamicToolsSignature,
  codexNoShellToolConfig,
  codexThreadDynamicTools,
  confinedCodexToolConfig,
  readCodexTurnDynamicTools,
} from "./codex-provider.js";
import { createRuntimeContext } from "./context-registry.js";
import {
  DYNAMIC_TOOL_MAX_TIMEOUT_MS,
  DynamicToolTimeoutError,
  dynamicToolTimeoutMs,
  withDynamicToolTimeout,
} from "./dynamic-tool-timeout.js";
import { createRuntimeHostServices } from "./host-services.js";
import { HOST_MCP_SERVER_NAMES } from "./host-mcp-server-names.js";
import {
  createRaviNativeMcpServer,
  filterNativeDynamicTools,
  guardNativeToolCalls,
  RAVI_NATIVE_MCP_SERVER_NAME,
  RAVI_NATIVE_TOOL_NAMES,
  raviNativeMcpRuntimeTimeoutMs,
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

  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-native-contact-");
  });

  afterEach(async () => {
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  function contactTurn() {
    const agentId = "native-contact";
    dbCreateAgent({ id: agentId, cwd: `/tmp/${agentId}` });
    getOrCreateSession(`agent:${agentId}:main`, agentId, stateDir!, { name: `${agentId}-main` });
    // A person held below the agent (break-glass withheld), with the rights to send media and ship a page, and no
    // shell permission.
    const context = createRuntimeContext({
      kind: "agent-runtime",
      agentId,
      sessionKey: `agent:${agentId}:main`,
      sessionName: `${agentId}-main`,
      metadata: { actorBreakGlassWithheld: ["execute:executable:*"] },
      capabilities: [
        cap("use", "tool", "media_send"),
        cap("execute", "group", "media"),
        cap("mutate", "media", "send"),
        cap("use", "tool", "pages_ship"),
        cap("execute", "group", "pages"),
        cap("mutate", "pages", "ship"),
      ],
    });
    const toolContext = { contextId: context.contextId, context, agentId, sessionName: `${agentId}-main` };
    const services = createRuntimeHostServices({ context, agentId, sessionName: `${agentId}-main`, toolContext });
    return { context, services };
  }

  function stubCommands() {
    const send = spyOn(MediaCommands.prototype, "send").mockImplementation(
      async () =>
        ({
          success: true,
          media: {
            filePath: "report.pdf",
            filename: "report.pdf",
            mimeType: "application/pdf",
            type: "document",
            voiceNote: false,
          },
          target: { accountId: "a", instanceId: "i", chatId: "c" },
          delivery: { status: "delivered" },
        }) as never,
    );
    const ship = spyOn(PagesCommands.prototype, "ship").mockImplementation(
      async () => ({ success: true, url: "https://example.ravi.page/relatorio" }) as never,
    );
    return { send, ship };
  }

  /** One call as the model makes it; a skill the gate asks for is loaded by the first call, as in a real turn. */
  async function callPastSkillGate(
    run: () => Promise<RuntimeDynamicToolCallResult>,
  ): Promise<RuntimeDynamicToolCallResult> {
    const first = await run();
    const text = first.contentItems.map((item) => ("text" in item ? item.text : "")).join("");
    return !first.success && text.includes("RAVI_SKILL_REQUIRED") ? run() : first;
  }

  it("the turn is confined and has no shell", () => {
    const { context } = contactTurn();
    expect(confinedToSessionWorkspace(context)).toBe(true);
    expect(confinedShellDenial({ can: contextCan(context) })).toBeDefined();
  });

  it("Claude: the ravi server lists both tools and runs them", async () => {
    const { services } = contactTurn();
    const { send, ship } = stubCommands();
    try {
      const listTools = () => services.listNativeDynamicTools();
      const servers = withRaviNativeServer({
        listDynamicTools: listTools,
        handleRuntimeToolCall: guardNativeToolCalls(listTools, (request) => services.executeDynamicTool(request)),
      }) as Record<string, ReturnType<typeof createRaviNativeMcpServer>>;
      const config = servers[RAVI_NATIVE_MCP_SERVER_NAME]!;
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      await config.instance.connect(serverTransport);
      const client = new Client({ name: "test", version: "1.0.0" });
      await client.connect(clientTransport);

      expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(["media_send", "pages_ship"]);
      const call = async (name: string, args: Record<string, unknown>) => {
        const result = await client.callTool({ name, arguments: args });
        const text = (result.content as Array<{ text?: string }>).map((item) => item.text ?? "").join("");
        return { success: !result.isError, contentItems: [{ type: "inputText" as const, text }] };
      };
      const sent = await callPastSkillGate(() => call("media_send", { filePath: "report.pdf" }));
      expect(sent.success, JSON.stringify(sent)).toBe(true);
      const shipped = await callPastSkillGate(() => call("pages_ship", { body: "<p>relatório</p>" }));
      expect(shipped.success, JSON.stringify(shipped)).toBe(true);
      expect(send).toHaveBeenCalledTimes(1);
      expect(ship).toHaveBeenCalledTimes(1);
      // A tool outside the turn's list is refused before the host.
      expect((await client.callTool({ name: "apps_run", arguments: {} })).isError).toBe(true);
    } finally {
      send.mockRestore();
      ship.mockRestore();
    }
  }, 60_000);

  it("Codex: the thread opens with both tools and the turn's handler runs them", async () => {
    const { services } = contactTurn();
    const { send, ship } = stubCommands();
    try {
      const listTools = () => services.listNativeDynamicTools();
      const turnTools = readCodexTurnDynamicTools({ listDynamicTools: listTools });
      expect(codexThreadDynamicTools(turnTools)?.map((tool) => tool.name)).toEqual(["media_send", "pages_ship"]);
      const handler = guardNativeToolCalls(listTools, (request) => services.executeDynamicTool(request));
      const sent = await callPastSkillGate(() =>
        handler({ toolName: "media_send", arguments: { filePath: "report.pdf" } }),
      );
      expect(sent.success, JSON.stringify(sent)).toBe(true);
      const shipped = await callPastSkillGate(() =>
        handler({ toolName: "pages_ship", arguments: { body: "<p>relatório</p>" } }),
      );
      expect(shipped.success, JSON.stringify(shipped)).toBe(true);
      expect(send).toHaveBeenCalledTimes(1);
      expect(ship).toHaveBeenCalledTimes(1);
      expect((await handler({ toolName: "apps_run", arguments: {} })).success).toBe(false);
    } finally {
      send.mockRestore();
      ship.mockRestore();
    }
  }, 60_000);
});

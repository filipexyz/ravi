import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import type { ContextCapability } from "../router/router-db.js";
import { dbCreateAgent } from "../router/router-db.js";
import { getOrCreateSession } from "../router/index.js";
import { withRaviNativeServer } from "./claude-provider.js";
import { codexDynamicToolsSignature, codexThreadDynamicTools, readCodexTurnDynamicTools } from "./codex-provider.js";
import { createRuntimeContext } from "./context-registry.js";
import { createRuntimeHostServices } from "./host-services.js";
import { HOST_MCP_SERVER_NAMES } from "./host-mcp-server-names.js";
import {
  createRaviNativeMcpServer,
  filterNativeDynamicTools,
  guardNativeToolCalls,
  RAVI_NATIVE_MCP_SERVER_NAME,
  RAVI_NATIVE_TOOL_NAMES,
} from "./native-tools.js";
import type { RuntimeDynamicToolCallRequest, RuntimeDynamicToolSpec } from "./types.js";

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
    expect(RAVI_NATIVE_TOOL_NAMES).toEqual(["media_send", "pages_ship", "stickers_send", "apps_run"]);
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
  async function connect(listTools: () => RuntimeDynamicToolSpec[], executed: string[] = []) {
    const config = createRaviNativeMcpServer({
      listTools,
      callTool: async (request) => {
        executed.push(request.toolName);
        return { success: true, contentItems: [{ type: "inputText", text: `ran ${request.toolName}` }] };
      },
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

  it("lists a native tool only with its tool and group permission", () => {
    const allowed = services("native-allowed", [cap("use", "tool", "media_send"), cap("execute", "group", "media")]);
    expect(allowed.listNativeDynamicTools().map((tool) => tool.name)).toEqual(["media_send"]);

    const toolOnly = services("native-tool-only", [cap("use", "tool", "media_send")]);
    expect(toolOnly.listNativeDynamicTools()).toEqual([]);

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

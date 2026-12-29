/**
 * Ravi native tools (spec runtime/native-tools).
 *
 * Claude and Codex get a short set of Ravi commands as their own tools, so a
 * turn without shell can still send a file, publish a Page or run an app:
 *
 * - The set is fixed here (`RAVI_NATIVE_TOOL_NAMES`). The whole CLI is about a
 *   thousand commands and is never advertised to these providers.
 * - Each turn lists only the tools of the set its own authority may use
 *   (`listNativeDynamicTools` in host services, on the context record refreshed
 *   for the turn). A tool the turn may not use is not listed.
 * - Every call is authorized again at call time by `executeDynamicTool`, with
 *   the turn's authority; a call to a tool outside the turn's list is refused
 *   here before it reaches the host.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  CallToolRequestSchema,
  type CallToolResult,
  ListToolsRequestSchema,
  type ListToolsResult,
} from "@modelcontextprotocol/sdk/types.js";

import { logger } from "../utils/logger.js";
import { RAVI_NATIVE_MCP_SERVER_NAME } from "./host-mcp-server-names.js";
import { DYNAMIC_TOOL_MAX_TIMEOUT_MS, DynamicToolTimeoutError } from "./dynamic-tool-timeout.js";
import type {
  RuntimeDynamicToolCallHandler,
  RuntimeDynamicToolCallRequest,
  RuntimeDynamicToolCallResult,
  RuntimeDynamicToolSpec,
} from "./types.js";

const log = logger.child("runtime:native-tools");

/** The Ravi commands Claude and Codex may get as native tools. */
export const RAVI_NATIVE_TOOL_NAMES: readonly string[] = Object.freeze(["media_send", "pages_ship", "apps_run"]);

export { RAVI_NATIVE_MCP_SERVER_NAME };

/** How far Claude Code's per-call limit for the server stays above the largest host tool limit. */
export const RAVI_NATIVE_MCP_TIMEOUT_MARGIN_MS = 30_000;

/**
 * Claude Code's own per-call limit for the server. It stays strictly above the
 * largest host tool limit (`DYNAMIC_TOOL_MAX_TIMEOUT_MS`), so the host's own
 * timeout answers first. The limits live in `dynamic-tool-timeout.ts`, which imports nothing of the runtime.
 */
export function raviNativeMcpRuntimeTimeoutMs(): number {
  return DYNAMIC_TOOL_MAX_TIMEOUT_MS + RAVI_NATIVE_MCP_TIMEOUT_MARGIN_MS;
}

/** The answer to a call the host timed out: it was not cancelled, so it may have run. */
export function nativeToolTimedOutText(toolName: string, timeoutMs: number): string {
  return (
    `${toolName} took longer than ${Math.round(timeoutMs / 1000)} s inside Ravi. ` +
    "It was not cancelled and may have run: check its effect before calling it again."
  );
}

const NATIVE_TOOL_NAME_SET = new Set(RAVI_NATIVE_TOOL_NAMES);

export function isRaviNativeToolName(name: string | undefined): boolean {
  return typeof name === "string" && NATIVE_TOOL_NAME_SET.has(name);
}

/** The tools of the native set, in the order of `RAVI_NATIVE_TOOL_NAMES`. */
export function filterNativeDynamicTools(tools: readonly RuntimeDynamicToolSpec[]): RuntimeDynamicToolSpec[] {
  const byName = new Map(tools.filter((tool) => isRaviNativeToolName(tool.name)).map((tool) => [tool.name, tool]));
  return RAVI_NATIVE_TOOL_NAMES.flatMap((name) => {
    const tool = byName.get(name);
    return tool ? [tool] : [];
  });
}

/** The refusal of a tool that is not in the turn's list. */
export function nativeToolNotAvailableResult(toolName: string): RuntimeDynamicToolCallResult {
  const reason = `${toolName} is not available in this turn: the person you answer is not allowed to use it.`;
  return { success: false, reason, contentItems: [{ type: "inputText", text: reason }] };
}

/**
 * A call handler that runs only the tools the current turn lists. The list is
 * read again on every call, so a tool listed in an earlier turn of someone
 * else is refused. `execute` authorizes the call again.
 */
export function guardNativeToolCalls(
  listTools: () => RuntimeDynamicToolSpec[],
  execute: RuntimeDynamicToolCallHandler,
): RuntimeDynamicToolCallHandler {
  return async (request: RuntimeDynamicToolCallRequest) => {
    let listed: boolean;
    try {
      listed = listTools().some((tool) => tool.name === request.toolName);
    } catch (error) {
      log.warn("Native tool list failed; refusing the call", {
        toolName: request.toolName,
        errorType: error instanceof Error ? error.name : typeof error,
      });
      listed = false;
    }
    if (!listed) return nativeToolNotAvailableResult(request.toolName);
    return execute(request);
  };
}

type McpTool = ListToolsResult["tools"][number];

function toMcpTool(tool: RuntimeDynamicToolSpec): McpTool | null {
  const schema = tool.inputSchema;
  if (schema !== undefined && (!schema || typeof schema !== "object" || Array.isArray(schema))) return null;
  const objectSchema = (schema ?? {}) as Record<string, unknown>;
  if (objectSchema.type !== undefined && objectSchema.type !== "object") return null;
  return {
    name: tool.name,
    ...(tool.description ? { description: tool.description } : {}),
    inputSchema: { ...objectSchema, type: "object" } as McpTool["inputSchema"],
  };
}

/** The host's result as Claude Code reads it. */
export function nativeToolCallResult(result: RuntimeDynamicToolCallResult): CallToolResult {
  const content: CallToolResult["content"] = result.contentItems.map((item) =>
    item.type === "inputImage"
      ? { type: "text" as const, text: item.imageUrl }
      : { type: "text" as const, text: item.text },
  );
  if (content.length === 0) {
    content.push({ type: "text", text: result.success ? "Done." : (result.reason ?? "The tool failed.") });
  }
  return { content, ...(result.success ? {} : { isError: true }) };
}

export interface RaviNativeMcpServerConfig {
  type: "sdk";
  name: string;
  instance: McpServer;
  timeout: number;
}

/**
 * The native tools of one Claude query as an in-process MCP server named
 * `ravi`. `tools/list` reads the turn's list; `tools/call` runs only a listed
 * tool, through the host, which authorizes it again.
 */
export function createRaviNativeMcpServer(options: {
  listTools: () => RuntimeDynamicToolSpec[];
  callTool: RuntimeDynamicToolCallHandler;
}): RaviNativeMcpServerConfig {
  const server = new McpServer(
    { name: RAVI_NATIVE_MCP_SERVER_NAME, version: "1.0.0" },
    { capabilities: { tools: {} } },
  );
  const guarded = guardNativeToolCalls(options.listTools, options.callTool);

  server.server.setRequestHandler(ListToolsRequestSchema, async () => {
    try {
      const tools = options.listTools().flatMap((tool) => {
        const entry = toMcpTool(tool);
        return entry ? [entry] : [];
      });
      return { tools };
    } catch (error) {
      // no-cause: a listing that fails shows no tool; the error text may carry context.
      log.warn("Native tool listing failed; listing no tools", {
        errorType: error instanceof Error ? error.name : typeof error,
      });
      return { tools: [] };
    }
  });

  server.server.setRequestHandler(CallToolRequestSchema, async (request) => {
    try {
      const result = await guarded({ toolName: request.params.name, arguments: request.params.arguments ?? {} });
      return nativeToolCallResult(result);
    } catch (error) {
      if (error instanceof DynamicToolTimeoutError) {
        log.warn("Native tool call timed out in the host; it may have run", {
          toolName: request.params.name,
          timeoutMs: error.timeoutMs,
        });
        return {
          content: [{ type: "text", text: nativeToolTimedOutText(request.params.name, error.timeoutMs) }],
          isError: true,
        };
      }
      log.error("Native tool call failed closed", {
        toolName: request.params.name,
        errorType: error instanceof Error ? error.name : typeof error,
        error,
      });
      return {
        content: [{ type: "text", text: `${request.params.name} failed inside Ravi, so it was not completed.` }],
        isError: true,
      };
    }
  });

  return {
    type: "sdk",
    name: RAVI_NATIVE_MCP_SERVER_NAME,
    instance: server,
    timeout: raviNativeMcpRuntimeTimeoutMs(),
  };
}

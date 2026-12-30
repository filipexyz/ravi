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
 * largest host tool limit (`DYNAMIC_TOOL_MAX_TIMEOUT_MS`) by a nominal margin
 * counted from the start of the host's handler (time spent before it is not
 * inside). The limits live in `dynamic-tool-timeout.ts`, which imports nothing
 * of the runtime.
 */
export function raviNativeMcpRuntimeTimeoutMs(): number {
  return DYNAMIC_TOOL_MAX_TIMEOUT_MS + RAVI_NATIVE_MCP_TIMEOUT_MARGIN_MS;
}

/**
 * The sentence the model gets for a native call that threw, in Claude and in
 * Codex alike: a host timeout may have run; any other error is closed and
 * never carries the error's own text.
 */
export function nativeToolErrorText(toolName: string, error: unknown): string {
  if (error instanceof DynamicToolTimeoutError) return nativeToolTimedOutText(toolName, error.timeoutMs);
  return `${toolName} failed inside Ravi, so it was not completed.`;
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

/**
 * The schema a native tool is listed with. The shared command catalog declares
 * every positional as one string; a positional that takes several values
 * (`variadic`) is a list of strings here, so each value reaches the command
 * whole (`pages ship [project] [slug]`, `apps run <id> <op> [args...]`).
 */
export function nativeToolSpec(
  spec: RuntimeDynamicToolSpec,
  variadicArgNames: readonly string[],
): RuntimeDynamicToolSpec {
  const schema = spec.inputSchema;
  if (variadicArgNames.length === 0 || !schema || typeof schema !== "object" || Array.isArray(schema)) return spec;
  const objectSchema = schema as Record<string, unknown>;
  const properties = objectSchema.properties;
  if (!properties || typeof properties !== "object" || Array.isArray(properties)) return spec;
  const nextProperties: Record<string, unknown> = { ...(properties as Record<string, unknown>) };
  for (const name of variadicArgNames) {
    const current = nextProperties[name];
    if (!current || typeof current !== "object" || Array.isArray(current)) continue;
    const description = (current as { description?: unknown }).description;
    nextProperties[name] = {
      type: "array",
      items: { type: "string" },
      ...(typeof description === "string" ? { description } : {}),
    };
  }
  return { ...spec, inputSchema: { ...objectSchema, properties: nextProperties } };
}

/** The positionals a listed native tool takes as a list of strings. */
function listArgumentNames(spec: RuntimeDynamicToolSpec): string[] {
  const schema = spec.inputSchema as { properties?: Record<string, { type?: unknown }> } | undefined;
  const properties = schema?.properties;
  if (!properties || typeof properties !== "object") return [];
  return Object.entries(properties)
    .filter(([, property]) => property && typeof property === "object" && property.type === "array")
    .map(([name]) => name);
}

/**
 * The refusal of a call whose list argument is not a list of strings, or null
 * when the shape is right. A text in place of a list is refused, not split, so
 * the command never runs with values the model did not mean.
 */
export function nativeToolArgumentsRefusal(
  spec: RuntimeDynamicToolSpec,
  args: unknown,
): RuntimeDynamicToolCallResult | null {
  if (!args || typeof args !== "object" || Array.isArray(args)) return null;
  for (const name of listArgumentNames(spec)) {
    const value = (args as Record<string, unknown>)[name];
    if (value === undefined) continue;
    if (Array.isArray(value) && value.every((item) => typeof item === "string")) continue;
    const reason =
      `${spec.name} did not run: "${name}" must be a list of strings, one value per item ` +
      `(for example ["first", "second value"]).`;
    return { success: false, reason, contentItems: [{ type: "inputText", text: reason }] };
  }
  return null;
}

/**
 * The native list a request starts with. A list that cannot be read starts the
 * turn with no tool, as the providers do on every later read: the turn goes on,
 * and the next read of the same list is used normally.
 */
export function readInitialNativeDynamicTools(listTools: () => RuntimeDynamicToolSpec[]): RuntimeDynamicToolSpec[] {
  try {
    return listTools();
  } catch (error) {
    log.warn("Native tool list failed when the request was built; the turn starts with none", {
      errorType: error instanceof Error ? error.name : typeof error,
    });
    return [];
  }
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
    let listed: RuntimeDynamicToolSpec | undefined;
    try {
      listed = listTools().find((tool) => tool.name === request.toolName);
    } catch (error) {
      log.warn("Native tool list failed; refusing the call", {
        toolName: request.toolName,
        errorType: error instanceof Error ? error.name : typeof error,
      });
      listed = undefined;
    }
    if (!listed) return nativeToolNotAvailableResult(request.toolName);
    const refusal = nativeToolArgumentsRefusal(listed, request.arguments);
    if (refusal) return refusal;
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
          content: [{ type: "text", text: nativeToolErrorText(request.params.name, error) }],
          isError: true,
        };
      }
      log.error("Native tool call failed closed", {
        toolName: request.params.name,
        errorType: error instanceof Error ? error.name : typeof error,
        error,
      });
      return {
        content: [{ type: "text", text: nativeToolErrorText(request.params.name, error) }],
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

// Console mode of mcp.ravi.so (`/{bridge_token}/console/mcp`): an MCP server
// whose tools are the Console operation registry, run as the person the
// access token belongs to. The Worker only authenticates, maps tool names and
// proxies to the Console with the Worker HMAC; the Console re-checks the
// membership, runs the operation and owns the write confirmation.
// This file serves the legacy generation (`initialize`, `Mcp-Session-Id`) and
// holds the tools/list and tools/call relay both generations share; the
// 2026-07-28 generation's own methods are in `console-modern.ts`.
// See `.ravi/specs/console/mcp-bridges/SPEC.md` (Console mode).

import type { BridgeRecord, McpBridgeEventStatusClass, McpBridgeEventType } from "./db";
import type { McpWorkerEnv } from "./env";
import { McpHttpError } from "./errors";
import { signConsoleRequest } from "./hmac";
import { CONSOLE_SCOPES, protectedResourceMetadataUrl, type McpAccessTokenContext } from "./oauth";
import { consoleEndpoint } from "./console-endpoint";

export const CONSOLE_TOOLS_LIST_PATH = "/api/internal/mcp/console/tools/list";
export const CONSOLE_TOOLS_CALL_PATH = "/api/internal/mcp/console/tools/call";
/** The Console routes behind `tasks/get`, `tasks/update` and `tasks/cancel` (modern generation only). */
export const CONSOLE_TASK_PATHS = {
  "tasks/get": "/api/internal/mcp/console/tasks/get",
  "tasks/update": "/api/internal/mcp/console/tasks/update",
  "tasks/cancel": "/api/internal/mcp/console/tasks/cancel",
} as const;
export type ConsoleTaskMethod = keyof typeof CONSOLE_TASK_PATHS;
/** The Console routes behind `skills/list`, `skills/get` and `resources/read` of a `skill://` address (modern generation only). */
export const CONSOLE_SKILL_PATHS = {
  "skills/list": "/api/internal/mcp/console/skills/list",
  "skills/get": "/api/internal/mcp/console/skills/get",
  "resources/read": "/api/internal/mcp/console/skills/read",
} as const;
export type ConsoleSkillMethod = keyof typeof CONSOLE_SKILL_PATHS;

const SUPPORTED_PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"];
const DEFAULT_PROTOCOL_VERSION = "2025-06-18";
const CONSOLE_TIMEOUT_MS = 25_000;

/** `serverInfo` of the Console endpoint, the same in both generations. */
export const CONSOLE_SERVER_INFO = { name: "ravi-console", title: "Ravi Console", version: "0.1.0" } as const;

/** The 2026-07-28 revision, the one revision of the modern generation (`console-modern.ts`). */
export const MODERN_PROTOCOL_VERSION = "2026-07-28";
export const SERVER_INFO_META_KEY = "io.modelcontextprotocol/serverInfo";
/** Cache hints of cacheable results on the modern generation: five minutes, private to the caller. */
export const CONSOLE_CACHE_HINTS = { ttlMs: 300_000, cacheScope: "private" } as const;

const CONSOLE_INSTRUCTIONS =
  "Ravi Console tools run as you, with your own access to projects, Pages and Bases in this organization. Read tools run at once. Tools that change data return a preview and a confirmationToken first: show the preview to the person and call the tool again with the same arguments and the token only after they agree. Publishing a page (ravi_pages_ship) follows the same preview rule. Changing an existing page's visibility, invites and deletions are not available here.";

// Registry ids are lowercase dotted (`ravi.bases.views.query`); a segment may
// hold single underscores (`ravi.cloud_agents.runs.get`). Dots are valid in MCP
// tool names, but several clients and model APIs only accept [A-Za-z0-9_-], so
// the tool name doubles each underscore and then swaps dots for underscores
// (`ravi_cloud__agents_runs_get`). Ids without underscores keep their names, and
// the mapping is reversible. `src/server/mcp/tool-names.ts` has the same one.
const SEGMENT = "[a-z0-9]+(?:_[a-z0-9]+)*";
const OPERATION_ID_PATTERN = new RegExp(`^${SEGMENT}(?:\\.${SEGMENT})+$`);
const TOOL_NAME_PATTERN = /^[a-z0-9_]+$/;

export function toolNameForOperationId(operationId: string): string | null {
  if (operationId.length > 128 || !OPERATION_ID_PATTERN.test(operationId)) return null;
  return operationId.replaceAll("_", "__").replaceAll(".", "_");
}

/** The registry id a tool name stands for; the dotted id itself is accepted too. */
export function operationIdForToolName(name: string): string | null {
  if (name.length > 128) return null;
  if (OPERATION_ID_PATTERN.test(name)) return name;
  if (!TOOL_NAME_PATTERN.test(name)) return null;
  const operationId = name
    .split("__")
    .map((part) => part.replaceAll("_", "."))
    .join("_");
  return OPERATION_ID_PATTERN.test(operationId) && toolNameForOperationId(operationId) === name ? operationId : null;
}

export type JsonRpcId = string | number | null;

export type JsonRpcResponse =
  | { jsonrpc: "2.0"; id: JsonRpcId; result: unknown }
  | { jsonrpc: "2.0"; id: JsonRpcId; error: { code: number; message: string; data?: unknown } };

export type ConsoleModeContext = {
  env: McpWorkerEnv;
  requestId: string;
  bridge: BridgeRecord;
  bridgeToken: string;
  auth: McpAccessTokenContext;
  fetchImpl?: typeof fetch;
};

export type ConsoleModeOutcome = {
  /** null for a notification or a client response: answer 202 with no body. */
  body: JsonRpcResponse | null;
  /** HTTP status of the answer; 200 when absent. Only the modern generation answers errors with another status. */
  httpStatus?: number;
  event: { eventType: McpBridgeEventType; statusClass: McpBridgeEventStatusClass; toolName?: string | null } | null;
};

/** What the client of a modern request declared, as the Console reads it (`protocol.client`). */
export type ConsoleClientCapabilities = {
  elicitationForm: boolean;
  elicitationUrl: boolean;
  tasks: boolean;
  filesUpload: boolean;
};

/** The `protocol` block a modern request adds to the caller payload. The legacy generation sends none. */
export type ConsoleProtocolBlock = {
  era: "modern";
  version: typeof MODERN_PROTOCOL_VERSION;
  client: ConsoleClientCapabilities;
};

/**
 * The generation a request belongs to. It decides the caller payload (a `protocol` block or none) and the shape of the
 * results: the legacy generation answers exactly as before the 2026-07-28 generation existed.
 */
export type ConsoleGeneration = { era: "legacy" } | { era: "modern"; protocol: ConsoleProtocolBlock };

const LEGACY_GENERATION: ConsoleGeneration = { era: "legacy" };

/** 403 with the RFC 6750 / MCP scope challenge, so the client can ask the person for more scope. */
export function consoleInsufficientScope(env: McpWorkerEnv, bridgeToken: string, scope: string) {
  return new McpHttpError(403, "insufficient_scope", `OAuth scope required: ${scope}`, {
    "WWW-Authenticate": `Bearer error="insufficient_scope", scope="${scope}", resource_metadata="${protectedResourceMetadataUrl(env, "console", bridgeToken)}"`,
  });
}

export function requireConsoleScope(ctx: Pick<ConsoleModeContext, "env" | "bridgeToken" | "auth">, scope: string) {
  if (!ctx.auth.scopes.includes(scope)) throw consoleInsufficientScope(ctx.env, ctx.bridgeToken, scope);
}

/** Handles one JSON-RPC message on the Console endpoint. */
export async function handleConsoleJsonRpc(
  ctx: ConsoleModeContext,
  message: Record<string, unknown>,
): Promise<ConsoleModeOutcome> {
  const method = typeof message.method === "string" ? message.method : null;
  const hasId = Object.prototype.hasOwnProperty.call(message, "id");
  const id = normalizeId(message.id);

  // Notifications (`notifications/initialized`, cancellations) and client
  // responses carry nothing for the Console to do.
  if (!method || !hasId) return { body: null, event: null };

  requireConsoleScope(ctx, CONSOLE_SCOPES.read);
  const params = record(message.params);

  if (method === "initialize") {
    const requested = typeof params.protocolVersion === "string" ? params.protocolVersion : null;
    return {
      body: {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion:
            requested && SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : DEFAULT_PROTOCOL_VERSION,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { ...CONSOLE_SERVER_INFO },
          instructions: CONSOLE_INSTRUCTIONS,
        },
      },
      event: { eventType: "initialize", statusClass: "ok" },
    };
  }

  if (method === "ping") return { body: { jsonrpc: "2.0", id, result: {} }, event: null };

  if (method === "tools/list") return listConsoleTools(ctx, id, LEGACY_GENERATION);
  if (method === "tools/call") return callConsoleTool(ctx, id, params, LEGACY_GENERATION);

  return {
    body: rpcError(id, -32601, `Method not found: ${method}`),
    event: { eventType: "error", statusClass: "client_error" },
  };
}

/**
 * `tools/list`, relayed to the Console. The Console sorts the tools by operation id; the Worker keeps that order and a fixed
 * key order, so two answers for one caller are byte-identical. The modern generation adds `resultType`, the cache hints and
 * the server info.
 */
export async function listConsoleTools(
  ctx: ConsoleModeContext,
  id: JsonRpcId,
  generation: ConsoleGeneration,
): Promise<ConsoleModeOutcome> {
  const response = await callConsole(ctx, CONSOLE_TOOLS_LIST_PATH, callerPayload(ctx, generation));
  if (response.status !== 200) {
    return protocolFailure(ctx, id, response, "tools_list");
  }
  const tools: unknown[] = [];
  for (const raw of Array.isArray(response.body.tools) ? response.body.tools : []) {
    const tool = record(raw);
    const name = typeof tool.operationId === "string" ? toolNameForOperationId(tool.operationId) : null;
    if (!name) continue;
    tools.push({
      name,
      title: tool.title,
      description: tool.description,
      inputSchema: tool.inputSchema ?? { type: "object" },
      annotations: tool.annotations,
    });
  }
  const result =
    generation.era === "modern"
      ? { tools, resultType: "complete", ...CONSOLE_CACHE_HINTS, _meta: serverInfoMeta() }
      : { tools };
  return { body: { jsonrpc: "2.0", id, result }, event: { eventType: "tools_list", statusClass: "ok" } };
}

/**
 * `tools/call`, relayed to the Console. The legacy generation renders `ok` and `confirmation_required` as it always did.
 * The modern generation renders the same two outcomes with `resultType: "complete"` and the server info, plus
 * `input_required` (only for the elicitation modes the request declared), `declined`, `task` (only when the request
 * declared the tasks extension) and `upload_required` (only when it declared file uploads), and answers a file input the
 * request cannot upload with HTTP 400 `-32021`; it forwards a retry's
 * `requestState` and `inputResponses` unchanged, and refuses any other outcome (JSON-RPC `-32603`): a status it does not
 * know how to render never reaches the client half-shaped.
 */
export async function callConsoleTool(
  ctx: ConsoleModeContext,
  id: JsonRpcId,
  params: Record<string, unknown>,
  generation: ConsoleGeneration,
): Promise<ConsoleModeOutcome> {
  const name = typeof params.name === "string" ? params.name : "";
  const operationId = operationIdForToolName(name);
  const toolName = name.slice(0, 200) || null;
  if (!operationId) {
    return {
      body: rpcError(id, -32602, `Unknown tool: ${name.slice(0, 128)}`),
      event: { eventType: "tools_call", statusClass: "client_error", toolName },
    };
  }
  const args = params.arguments;
  if (args !== undefined && (!args || typeof args !== "object" || Array.isArray(args))) {
    return {
      body: rpcError(id, -32602, "Tool arguments must be an object"),
      event: { eventType: "tools_call", statusClass: "client_error", toolName },
    };
  }

  // A retry of an input_required (modern only): the Console's requestState and the client's answers, forwarded unchanged.
  // The legacy generation never forwards them, so a legacy call is relayed exactly as before.
  const retry: Record<string, unknown> = {};
  if (generation.era === "modern") {
    const { requestState, inputResponses } = params;
    if (
      (requestState !== undefined && (typeof requestState !== "string" || requestState.length === 0 || requestState.length > MAX_REQUEST_STATE_CHARS)) ||
      (inputResponses !== undefined && !validInputResponses(inputResponses))
    ) {
      return {
        body: rpcError(id, -32602, "Invalid or expired requestState", { reason: "invalid_request_state" }),
        event: { eventType: "tools_call", statusClass: "client_error", toolName },
      };
    }
    if (requestState !== undefined) retry.requestState = requestState;
    if (inputResponses !== undefined) retry.inputResponses = inputResponses;
  }

  const response = await callConsole(ctx, CONSOLE_TOOLS_CALL_PATH, {
    ...callerPayload(ctx, generation),
    operationId,
    arguments: (args as Record<string, unknown> | undefined) ?? {},
    ...retry,
  });
  const event = (statusClass: McpBridgeEventStatusClass) => ({ eventType: "tools_call" as const, statusClass, toolName });
  const shaped = (result: Record<string, unknown>) =>
    generation.era === "modern" ? { ...result, resultType: "complete", _meta: serverInfoMeta() } : result;
  const unsupported = (): ConsoleModeOutcome => ({
    body: rpcError(id, -32603, "The Ravi Console could not answer this request.", { error: "unsupported_outcome" }),
    event: event("server_error"),
  });

  if (response.status === 200) {
    const body = response.body;
    if (body.status === "confirmation_required") {
      return { body: { jsonrpc: "2.0", id, result: shaped(previewResult(name, body)) }, event: event("ok") };
    }
    if (generation.era === "modern") {
      if (body.status === "input_required") {
        const result = inputRequiredResult(body, generation.protocol.client);
        return result ? { body: { jsonrpc: "2.0", id, result }, event: event("ok") } : unsupported();
      }
      if (body.status === "declined") {
        return { body: { jsonrpc: "2.0", id, result: shaped(declinedResult()) }, event: event("ok") };
      }
      if (body.status === "upload_required") {
        // Only to a request that declared file uploads (defence in depth: the Console only asks then). No target and no
        // state reaches content, structuredContent or telemetry.
        const result = generation.protocol.client.filesUpload ? uploadRequiredResult(body, args) : null;
        return result ? { body: { jsonrpc: "2.0", id, result }, event: event("ok") } : unsupported();
      }
      if (body.status === "task") {
        // Only to a request that declared the tasks extension (defence in depth: the Console only creates one then).
        const fields = generation.protocol.client.tasks ? taskFields(body.task) : null;
        return fields
          ? { body: { jsonrpc: "2.0", id, result: { resultType: "task", ...fields, _meta: serverInfoMeta() } }, event: event("ok") }
          : unsupported();
      }
      if (body.status !== "ok") return unsupported();
    }
    return { body: { jsonrpc: "2.0", id, result: shaped(outputResult(body.output)) }, event: event("ok") };
  }

  const code = typeof response.body.error === "string" ? response.body.error : "operation_unavailable";
  if (response.status === 404 && code === "operation_not_found") {
    return { body: rpcError(id, -32602, `Unknown tool: ${name}`), event: event("client_error") };
  }
  if (response.status === 403 && code === "scope_required") {
    const scope = typeof response.body.reason === "string" ? response.body.reason : CONSOLE_SCOPES.write;
    throw consoleInsufficientScope(ctx.env, ctx.bridgeToken, scope);
  }
  if (generation.era === "modern" && response.status === 400 && code === "capability_required") {
    const required = record(response.body.requiredCapabilities);
    return {
      body: rpcError(id, MISSING_REQUIRED_CLIENT_CAPABILITY, "Missing required client capability: this call needs file uploads", {
        requiredCapabilities: required,
      }),
      httpStatus: 400,
      event: event("client_error"),
    };
  }
  if (generation.era === "modern" && response.status === 400 && code === "request_state_invalid") {
    return {
      body: rpcError(id, -32602, "Invalid or expired requestState", { reason: "invalid_request_state" }),
      event: event("client_error"),
    };
  }
  // The confirmation texts follow the route the call took, not only what the client declared: a form client that sent a
  // `confirmationToken` argument without answering a form (the preview of an operation with steps first) is on the token
  // route and is told to drop the token; its answer to a form (`requestState`/`inputResponses`) gets the form texts.
  const formClient = generation.era === "modern" && generation.protocol.client.elicitationForm;
  const tokenRoute =
    Object.keys(retry).length === 0 && Boolean(args) && Object.hasOwn(args as Record<string, unknown>, "confirmationToken");
  const formTexts = formClient ? (tokenRoute ? FORM_TOKEN_TOOL_ERROR_TEXT : FORM_TOOL_ERROR_TEXT) : undefined;
  const toolError =
    (formTexts && Object.hasOwn(formTexts, code) ? formTexts[code] : undefined) ??
    TOOL_ERROR_TEXT[code] ??
    (generation.era === "modern" ? MODERN_TOOL_ERROR_TEXT[code] : undefined);
  if (toolError) {
    // Status 0 is an unreachable or redirecting Console (`callConsole`): the model gets the operation_unavailable text
    // (the outcome is unknown, nothing is resent), and the event is the Console's outage, not the client's error.
    return {
      body: { jsonrpc: "2.0", id, result: shaped(errorResult(code, toolError, response.body)) },
      event: event(response.status === 0 ? "upstream_unavailable" : response.status >= 500 ? "server_error" : "client_error"),
    };
  }
  return protocolFailure(ctx, id, response, "tools_call", toolName);
}

/** Registry and confirmation errors the model can act on: a tool result with `isError: true`. */
const TOOL_ERROR_TEXT: Record<string, string> = {
  payload_invalid: "The arguments are not valid for this tool. Check fieldErrors, fix the arguments and call again.",
  operation_forbidden: "The person does not have access to do this (project, view or feature). Nothing changed.",
  capability_class_not_allowed:
    "This bridge does not allow changes; a member who can change the bridge's project can turn on \"Allow changes\" in its bridge settings. Nothing changed.",
  operation_confirmation_required:
    "This tool changes data and needs the person's confirmation. Call it without confirmationToken to get a preview first.",
  confirmation_invalid:
    "The confirmation token does not match these arguments or this person. Nothing changed. Call again without confirmationToken to get a new preview, and ask the person again.",
  confirmation_expired:
    "The confirmation token expired. Nothing changed. Call again without confirmationToken to get a new preview, and ask the person again.",
  confirmation_used:
    "This confirmation was already used; the change may already have been applied. Check with the read tools before asking for a new preview.",
  operation_rate_limited: "Too many calls right now. Wait a minute before calling again.",
  cloud_run_write_not_approved:
    "A person has not approved this exact write for this cloud run, or denied it. Nothing changed. Do not retry it; say what you would have done.",
  operation_unavailable:
    "The Console could not finish this call. A confirmed change may or may not have been applied: check with the read tools before asking the person for a new preview. Try again later.",
};

/**
 * The confirmation errors of a form a 2026-07-28 client that declared `elicitation.form` answered (route 2: the call carried
 * `requestState` or `inputResponses`), or of a form client's call that sent neither those nor a token. The model holds no
 * token here, so it is never told to call without one or to show a new preview: nothing changed, call again only if the
 * person still wants the change (their client asks them again), and after `confirmation_used` check first. A form client's
 * call that sent a `confirmationToken` argument gets `FORM_TOKEN_TOOL_ERROR_TEXT`. The legacy generation and modern clients
 * without the form keep the texts of `TOOL_ERROR_TEXT`.
 */
const FORM_TOOL_ERROR_TEXT: Record<string, string> = {
  confirmation_invalid:
    "This confirmation does not match this call, its arguments or this person. Nothing changed. Call the tool again only if the person still wants this change; their client asks them to confirm again.",
  confirmation_expired:
    "The confirmation expired before the change ran. Nothing changed. Call the tool again only if the person still wants this change; their client asks them to confirm again.",
  confirmation_used:
    "This confirmation was already answered; the change may already have been applied. Check with the read tools before calling the tool again, and only if the person still wants the change.",
};

/**
 * The confirmation errors of a form client's call that sent a `confirmationToken` argument and answered no form: the token of
 * a preview that gave the model steps to do first (`ravi_pages_ship` with files), which would have opened the form. An expired
 * or foreign token must be dropped, or the model resends it and gets the same error; without it the model gets a new preview
 * and its steps (or, for a write without steps, the form at once), and the person still confirms in their client. A
 * `confirmation_used` never comes from this route (the token is not spent before the form) and keeps `TOOL_ERROR_TEXT`.
 */
const FORM_TOKEN_TOOL_ERROR_TEXT: Record<string, string> = {
  confirmation_invalid:
    "The confirmation token does not match these arguments or this person. Nothing changed. Call again without confirmationToken, and only if the person still wants this change: do the steps a new preview lists, if it lists any, and their client then asks them to confirm.",
  confirmation_expired:
    "The confirmation token expired. Nothing changed. Call again without confirmationToken, and only if the person still wants this change: do the steps a new preview lists, if it lists any, and their client then asks them to confirm.",
};

/**
 * Errors the modern generation renders as tool results and the legacy generation leaves as it always answered them (JSON-RPC
 * `-32603`), so legacy bytes do not change.
 */
const MODERN_TOOL_ERROR_TEXT: Record<string, string> = {
  cloud_secret_missing:
    "The organization secret this tool needs is not set. Nothing changed. An owner or admin sets it in the Ravi Console; call again after that.",
};

/**
 * `tasks/get`, `tasks/update` and `tasks/cancel` (modern generation), relayed to the Console, which binds the task to the
 * person, organization, bridge and OAuth client. `tasks/get` answers the `DetailedTask` with `resultType: "complete"`; a
 * completed task's `result` is the tool result, rendered as `tools/call` renders it, with its own `resultType: "complete"`.
 * `tasks/update` and `tasks/cancel` answer `{resultType: "complete"}`. An unknown, foreign or expired id is `-32602`, the same
 * for all three; a task answer this Worker cannot render is `-32603` `unsupported_outcome`. Telemetry never holds the task id.
 */
export async function relayConsoleTask(
  ctx: ConsoleModeContext,
  id: JsonRpcId,
  method: ConsoleTaskMethod,
  params: Record<string, unknown>,
  protocol: ConsoleProtocolBlock,
): Promise<ConsoleModeOutcome> {
  const eventType = TASK_EVENT_TYPES[method];
  const taskId = params.taskId;
  if (typeof taskId !== "string" || taskId.length === 0 || taskId.length > MAX_TASK_ID_CHARS) {
    return {
      body: rpcError(id, -32602, "Invalid params: taskId must be the id of a task"),
      event: { eventType, statusClass: "client_error" },
    };
  }
  const response = await callConsole(ctx, CONSOLE_TASK_PATHS[method], {
    ...callerPayload(ctx, { era: "modern", protocol }),
    taskId,
  });
  if (response.status === 404 && response.body.error === "task_not_found") {
    return { body: rpcError(id, -32602, "Task not found or expired"), event: { eventType, statusClass: "client_error" } };
  }
  if (response.status !== 200) return protocolFailure(ctx, id, response, eventType);
  if (method !== "tasks/get") {
    // Only the Console's explicit acknowledgement says the update or cancel ran; any other 200 body is not one.
    if (response.body.acknowledged !== true) {
      return {
        body: rpcError(id, -32603, "The Ravi Console could not answer this request.", { error: "unsupported_outcome" }),
        event: { eventType, statusClass: "server_error" },
      };
    }
    return { body: { jsonrpc: "2.0", id, result: { resultType: "complete", _meta: serverInfoMeta() } }, event: { eventType, statusClass: "ok" } };
  }
  const task = detailedTask(response.body.task);
  if (!task) {
    return {
      body: rpcError(id, -32603, "The Ravi Console could not answer this request.", { error: "unsupported_outcome" }),
      event: { eventType, statusClass: "server_error" },
    };
  }
  return {
    body: { jsonrpc: "2.0", id, result: { ...task, resultType: "complete", _meta: serverInfoMeta() } },
    event: { eventType, statusClass: "ok" },
  };
}

const TASK_EVENT_TYPES: Record<ConsoleTaskMethod, McpBridgeEventType> = {
  "tasks/get": "tasks_get",
  "tasks/update": "tasks_update",
  "tasks/cancel": "tasks_cancel",
};

/** The longest task id relayed; the Console's ids are 47 characters. */
const MAX_TASK_ID_CHARS = 200;
const TASK_STATUSES = new Set(["working", "input_required", "completed", "failed", "cancelled"]);

/**
 * The `Task` fields of the Console's answer, in a fixed order, or null when any does not fit the 2026-07-28 shape (a string
 * id and timestamps, a known status, an integer `ttlMs` or null, an integer `pollIntervalMs`). `input_required` is refused:
 * no Console task asks for input, and this Worker would have no `inputRequests` to show.
 */
function taskFields(raw: unknown): Record<string, unknown> | null {
  const task = record(raw);
  const { taskId, status, statusMessage, createdAt, lastUpdatedAt, ttlMs, pollIntervalMs } = task;
  if (typeof taskId !== "string" || taskId.length === 0 || taskId.length > MAX_TASK_ID_CHARS) return null;
  if (typeof status !== "string" || !TASK_STATUSES.has(status) || status === "input_required") return null;
  if (statusMessage !== undefined && typeof statusMessage !== "string") return null;
  if (typeof createdAt !== "string" || typeof lastUpdatedAt !== "string") return null;
  if (!(ttlMs === null || (Number.isInteger(ttlMs) && (ttlMs as number) > 0))) return null;
  if (!(Number.isInteger(pollIntervalMs) && (pollIntervalMs as number) > 0)) return null;
  return {
    taskId,
    status,
    ...(statusMessage !== undefined ? { statusMessage } : {}),
    createdAt,
    lastUpdatedAt,
    ttlMs,
    pollIntervalMs,
  };
}

/** The `DetailedTask` of a `tasks/get`: the task fields, plus `result` when completed and `error` when failed. */
function detailedTask(raw: unknown): Record<string, unknown> | null {
  const fields = taskFields(raw);
  if (!fields) return null;
  const task = record(raw);
  if (fields.status === "completed") {
    const result = taskResult(task.outcome);
    return result ? { ...fields, result } : null;
  }
  if (fields.status === "failed") {
    const error = record(task.error);
    if (!Number.isInteger(error.code) || typeof error.message !== "string") return null;
    return { ...fields, error: { code: error.code, message: error.message } };
  }
  return fields;
}

const TASK_TOOL_ERROR_TEXT = "The call ended with an error. Check with the read tools what changed before trying again.";

/**
 * A completed task's `result`: the `CallToolResult` `tools/call` would have answered, with `resultType: "complete"`. An output
 * is rendered as a successful call's (`isError` true for a cloud run that failed); a registry error as the same `isError`
 * tool result the call would have given.
 */
function taskResult(raw: unknown): Record<string, unknown> | null {
  const outcome = record(raw);
  if (outcome.type === "output" && typeof outcome.isError === "boolean") {
    return { ...outputResult(outcome.output), isError: outcome.isError, resultType: "complete" };
  }
  if (outcome.type === "tool_error" && typeof outcome.error === "string") {
    const code = outcome.error;
    const text =
      (Object.hasOwn(TOOL_ERROR_TEXT, code) ? TOOL_ERROR_TEXT[code] : undefined) ??
      (Object.hasOwn(MODERN_TOOL_ERROR_TEXT, code) ? MODERN_TOOL_ERROR_TEXT[code] : undefined) ??
      TASK_TOOL_ERROR_TEXT;
    return { ...errorResult(code, text, outcome), resultType: "complete" };
  }
  return null;
}

/** The longest skill address and list cursor relayed, as the Console accepts them. */
const MAX_SKILL_URI_CHARS = 2048;
const MAX_SKILL_CURSOR_CHARS = 512;
const SKILL_URI_PREFIX = "skill://";

const SKILL_EVENT_TYPES: Record<ConsoleSkillMethod, McpBridgeEventType> = {
  "skills/list": "skills_list",
  "skills/get": "skills_get",
  "resources/read": "resources_read",
};

/**
 * `skills/list`, `skills/get` and `resources/read` (modern generation), relayed to the Console, which decides what this person's
 * client receives (person's bridges only, the skills scope, the organization's switch, the Library's visibility). Each answer
 * carries `resultType: "complete"`, the cache hints and the server info. `skills/list` passes on the entries and `nextCursor`
 * only (the Console's count of skills left out stays in the Console). An unknown skill or file, a malformed address or
 * cursor, and any `resources/read` address that is not `skill://` are `-32602`, the last without a Console call; a Console
 * `403 scope_required` is the HTTP 403 `insufficient_scope` challenge. Telemetry holds the address of `skills/get` and
 * `resources/read` as `tool_name`, never a cursor.
 */
export async function relayConsoleSkills(
  ctx: ConsoleModeContext,
  id: JsonRpcId,
  method: ConsoleSkillMethod,
  params: Record<string, unknown>,
  protocol: ConsoleProtocolBlock,
): Promise<ConsoleModeOutcome> {
  const eventType = SKILL_EVENT_TYPES[method];
  const invalid = (message: string, toolName: string | null = null): ConsoleModeOutcome => ({
    body: rpcError(id, -32602, message),
    event: { eventType, statusClass: "client_error", toolName },
  });

  let payload: Record<string, unknown>;
  let toolName: string | null = null;
  if (method === "skills/list") {
    const cursor = params.cursor;
    if (cursor !== undefined && (typeof cursor !== "string" || cursor.length === 0 || cursor.length > MAX_SKILL_CURSOR_CHARS)) {
      return invalid("Invalid params: cursor must be the nextCursor of a previous page");
    }
    payload = cursor === undefined ? {} : { cursor };
  } else {
    const uri = params.uri;
    if (typeof uri !== "string" || uri.length === 0 || uri.length > MAX_SKILL_URI_CHARS) {
      return invalid("Invalid params: uri must be a skill address");
    }
    toolName = uri.slice(0, 200);
    if (!uri.startsWith(SKILL_URI_PREFIX)) return invalid(`Resource not found: ${uri.slice(0, 128)}`, toolName);
    payload = { uri };
  }

  const response = await callConsole(ctx, CONSOLE_SKILL_PATHS[method], {
    ...callerPayload(ctx, { era: "modern", protocol }),
    ...payload,
  });
  if (response.status === 404 && response.body.error === "skill_not_found") {
    return invalid(method === "resources/read" ? "Resource not found" : "Skill not found", toolName);
  }
  if (response.status === 400 && response.body.error === "payload_invalid") {
    return invalid(method === "skills/list" ? "Invalid params: cursor must be the nextCursor of a previous page" : "Invalid params", toolName);
  }
  if (response.status !== 200) return protocolFailure(ctx, id, response, eventType, toolName);

  const shaped = skillsResult(method, response.body);
  if (!shaped) {
    return {
      body: rpcError(id, -32603, "The Ravi Console could not answer this request.", { error: "unsupported_outcome" }),
      event: { eventType, statusClass: "server_error", toolName },
    };
  }
  return {
    body: { jsonrpc: "2.0", id, result: { ...shaped, resultType: "complete", ...CONSOLE_CACHE_HINTS, _meta: serverInfoMeta() } },
    event: { eventType, statusClass: "ok", toolName },
  };
}

/** The result fields of a skills answer, in a fixed order, or null when the Console's answer does not have the method's shape. */
function skillsResult(method: ConsoleSkillMethod, body: Record<string, unknown>): Record<string, unknown> | null {
  if (method === "skills/list") {
    if (!Array.isArray(body.skills) || !body.skills.every(isPlainObject)) return null;
    const nextCursor = body.nextCursor;
    if (nextCursor !== undefined && (typeof nextCursor !== "string" || nextCursor.length === 0)) return null;
    return { skills: body.skills, ...(nextCursor !== undefined ? { nextCursor } : {}) };
  }
  if (method === "skills/get") return isPlainObject(body.skill) ? { skill: body.skill } : null;
  if (!Array.isArray(body.contents) || body.contents.length === 0) return null;
  const contents = body.contents.map(record);
  if (!contents.every((content) => typeof content.uri === "string" && typeof content.mimeType === "string" && typeof content.text === "string")) {
    return null;
  }
  return { contents: contents.map(({ uri, mimeType, text }) => ({ uri, mimeType, text })) };
}

/** JSON-RPC code of a request that needs a client capability it did not declare (2026-07-28). */
const MISSING_REQUIRED_CLIENT_CAPABILITY = -32021;

/** The most upload targets one answer carries: the files variant of a tool lists at most 10 files. */
const MAX_UPLOAD_TARGETS = 10;
const MAX_UPLOAD_HEADERS = 16;
const MAX_FILE_ID_CHARS = 128;
const MAX_TARGET_URL_BYTES = 8192;
/**
 * Headers the files draft forbids on a target: credentials, the Fetch standard's forbidden request headers, and the proxy
 * and method-override headers. The Console checks the same list (`src/server/console/operations/pages-ship.ts`).
 */
const FORBIDDEN_TARGET_HEADER =
  /^(?:authorization|cookie|cookie2|set-cookie|accept-charset|accept-encoding|access-control-request-headers|access-control-request-method|connection|content-length|date|dnt|expect|host|keep-alive|origin|referer|te|trailer|transfer-encoding|upgrade|via|forwarded|x-original-url|x-rewrite-url|x-http-method|x-http-method-override|x-method-override|proxy-.*|sec-.*|x-forwarded-.*)$/i;
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,128}$/;

/**
 * The modern `upload_required` result, rebuilt from the Console's answer: `{resultType, uploads, requestState}` and nothing in
 * `content` or `structuredContent`. Each target keeps only `fileId`, `url`, `method`, `headers`, `credentials` and
 * `expiresAt`, and must fit the files draft: a PUT to an absolute https URL without userinfo, `credentials: "omit"`, no
 * forbidden header, a `fileId` that names one of the call's file inputs (a real array: the Console refuses `files` sent as JSON
 * text before the person is asked), each file once. Null when anything does not fit (the caller answers `-32603`, and
 * nothing of it reaches the client).
 */
function uploadRequiredResult(body: Record<string, unknown>, args: unknown): Record<string, unknown> | null {
  const requestState = body.requestState;
  if (typeof requestState !== "string" || requestState.length === 0 || requestState.length > MAX_REQUEST_STATE_CHARS) return null;
  if (!Array.isArray(body.uploads) || body.uploads.length === 0 || body.uploads.length > MAX_UPLOAD_TARGETS) return null;
  const files = record(args).files;
  const fileIds = new Set(
    (Array.isArray(files) ? files : []).flatMap((file) => (typeof record(file).id === "string" ? [record(file).id as string] : [])),
  );
  const seen = new Set<string>();
  const uploads: Record<string, unknown>[] = [];
  for (const raw of body.uploads) {
    const target = record(raw);
    const { fileId, url, method, headers, credentials, expiresAt } = target;
    if (typeof fileId !== "string" || fileId.length === 0 || fileId.length > MAX_FILE_ID_CHARS) return null;
    if (!fileIds.has(fileId) || seen.has(fileId)) return null;
    seen.add(fileId);
    if (!httpsTargetUrl(url) || method !== "PUT" || credentials !== "omit") return null;
    if (expiresAt !== undefined && (typeof expiresAt !== "string" || Number.isNaN(Date.parse(expiresAt)))) return null;
    if (!isPlainObject(headers)) return null;
    const entries = Object.entries(headers);
    if (
      entries.length > MAX_UPLOAD_HEADERS ||
      !entries.every(
        ([name, value]) =>
          HEADER_NAME.test(name) && !FORBIDDEN_TARGET_HEADER.test(name) && typeof value === "string" && value.length <= 4096 && !/[\r\n\0]/.test(value),
      )
    ) {
      return null;
    }
    uploads.push({ fileId, url, method, headers: Object.fromEntries(entries), credentials, ...(expiresAt !== undefined ? { expiresAt } : {}) });
  }
  return { resultType: "upload_required", uploads, requestState, _meta: serverInfoMeta() };
}

/** An absolute https URL without userinfo and at most 8192 bytes: the only target a client follows with `credentials: "omit"`. */
function httpsTargetUrl(value: unknown): value is string {
  if (typeof value !== "string" || new TextEncoder().encode(value).byteLength > MAX_TARGET_URL_BYTES) return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.username === "" && url.password === "";
  } catch {
    return false;
  }
}

/** The longest `requestState` forwarded to the Console, as the Console accepts it. */
const MAX_REQUEST_STATE_CHARS = 4096;
const MAX_INPUT_REQUESTS = 8;
/** The longest `inputResponses` key, as the Console accepts it. */
const MAX_INPUT_RESPONSE_KEY_CHARS = 64;
const INPUT_RESPONSE_ACTIONS = new Set(["accept", "decline", "cancel"]);

/**
 * `inputResponses` as the Console accepts them (`callBodySchema` in `src/server/mcp/console-tools.ts`): an object of at most 8
 * answers, each keyed by 1 to 64 characters, with an `action` of `accept`, `decline` or `cancel` and, when present, an object
 * `content`. Anything else (an answer wrapped as `{method, result}`, an unknown action) is a malformed retry, answered `-32602`
 * here, never sent on for the Console to refuse as invalid tool arguments.
 */
function validInputResponses(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  const entries = Object.entries(value);
  if (entries.length > MAX_INPUT_REQUESTS) return false;
  return entries.every(([key, answer]) => {
    if (key.length === 0 || key.length > MAX_INPUT_RESPONSE_KEY_CHARS || !isPlainObject(answer)) return false;
    if (typeof answer.action !== "string" || !INPUT_RESPONSE_ACTIONS.has(answer.action)) return false;
    return answer.content === undefined || isPlainObject(answer.content);
  });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const DECLINED_TEXT = "Nothing changed: the person did not confirm.";

function declinedResult() {
  return { content: [{ type: "text", text: DECLINED_TEXT }], isError: false };
}

/**
 * The modern `input_required` result, rebuilt from the Console's answer: each request is an `elicitation/create` in a mode the
 * request declared (`form` needs `elicitation.form`, `url` needs `elicitation.url`), with only the fields that mode has. Null
 * when anything does not fit (no request, too many, a mode the client did not declare, a field of the wrong type, a
 * `requestState` that is not a string of at most 4096 characters): the caller then answers `-32603`, and nothing of it
 * reaches the client. Defence in depth, since the Console only asks in a declared mode.
 */
function inputRequiredResult(body: Record<string, unknown>, client: ConsoleClientCapabilities): Record<string, unknown> | null {
  const requestState = body.requestState;
  if (typeof requestState !== "string" || requestState.length === 0 || requestState.length > MAX_REQUEST_STATE_CHARS) return null;
  const raw = body.inputRequests;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length === 0 || entries.length > MAX_INPUT_REQUESTS) return null;
  const inputRequests: Record<string, unknown> = {};
  for (const [key, value] of entries) {
    const request = record(value);
    const params = record(request.params);
    if (request.method !== "elicitation/create" || typeof params.message !== "string") return null;
    if (params.mode === "form") {
      const schema = params.requestedSchema;
      if (!client.elicitationForm || !schema || typeof schema !== "object" || Array.isArray(schema)) return null;
      inputRequests[key] = { method: "elicitation/create", params: { mode: "form", message: params.message, requestedSchema: schema } };
    } else if (params.mode === "url") {
      if (!client.elicitationUrl || !webUrl(params.url)) return null;
      inputRequests[key] = { method: "elicitation/create", params: { mode: "url", message: params.message, url: params.url } };
    } else {
      return null;
    }
  }
  return { resultType: "input_required", inputRequests, requestState, _meta: serverInfoMeta() };
}

/** An absolute http(s) URL: the only kind of link the Console hands a person. */
function webUrl(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:";
  } catch {
    return false;
  }
}

function protocolFailure(
  ctx: ConsoleModeContext,
  id: JsonRpcId,
  response: ConsoleResponse,
  eventType: McpBridgeEventType,
  toolName: string | null = null,
): ConsoleModeOutcome {
  const code = typeof response.body.error === "string" ? response.body.error : null;
  if (response.status === 403 && code === "scope_required") {
    const scope = typeof response.body.reason === "string" ? response.body.reason : CONSOLE_SCOPES.read;
    throw consoleInsufficientScope(ctx.env, ctx.bridgeToken, scope);
  }
  if (response.status === 403 && code === "mcp_access_revoked") {
    return {
      body: rpcError(id, -32003, "Your access to this organization or bridge has ended.", { error: code }),
      event: { eventType, statusClass: "client_error", toolName },
    };
  }
  if (response.status === 0) {
    return {
      body: rpcError(id, -32603, "The Ravi Console is unreachable. Try again shortly.", { error: "console_unreachable" }),
      event: { eventType, statusClass: "upstream_unavailable", toolName },
    };
  }
  return {
    body: rpcError(id, -32603, "The Ravi Console could not answer this request.", { error: code ?? "internal_error" }),
    event: { eventType, statusClass: response.status >= 500 || response.status === 401 ? "server_error" : "client_error", toolName },
  };
}

function previewResult(toolName: string, body: Record<string, unknown>) {
  const changes = (Array.isArray(body.changes) ? body.changes : []).map(record).map((line) => ({
    label: String(line.label ?? ""),
    value: String(line.value ?? ""),
  }));
  const token = String(body.confirmationToken ?? "");
  const expiresAt = typeof body.expiresAt === "string" ? body.expiresAt : null;
  const lines = [
    `Confirmation needed. ${typeof body.summary === "string" ? body.summary : "Nothing has changed yet."}`,
    ...(changes.length ? ["", "What will change:", ...changes.map((line) => `- ${line.label}: ${line.value}`)] : []),
    "",
    `Show this to the person. Only if they agree, call ${toolName} again with the same arguments plus "confirmationToken": "${token}"${expiresAt ? ` (valid until ${expiresAt})` : ""}.`,
  ];
  return {
    content: [{ type: "text", text: lines.join("\n") }],
    structuredContent: {
      status: "confirmation_required",
      operationId: body.operationId,
      changes,
      confirmationToken: token,
      expiresAt,
    },
    isError: false,
  };
}

function outputResult(output: unknown) {
  const structured = output && typeof output === "object" && !Array.isArray(output) ? output : { result: output ?? null };
  return {
    content: [{ type: "text", text: JSON.stringify(output ?? null) }],
    structuredContent: structured,
    isError: false,
  };
}

function errorResult(code: string, text: string, body: Record<string, unknown>) {
  const details: Record<string, unknown> = { error: code };
  if (body.fieldErrors && typeof body.fieldErrors === "object") details.fieldErrors = body.fieldErrors;
  if (typeof body.reason === "string") details.reason = body.reason;
  const fieldLines =
    details.fieldErrors && typeof details.fieldErrors === "object"
      ? Object.entries(details.fieldErrors as Record<string, unknown>).map(([key, value]) => `- ${key}: ${String(value)}`)
      : [];
  const reasonLines = typeof details.reason === "string" ? [details.reason] : [];
  return {
    content: [{ type: "text", text: [`${text} (${code})`, ...reasonLines, ...fieldLines].join("\n") }],
    structuredContent: details,
    isError: true,
  };
}

function callerPayload(ctx: ConsoleModeContext, generation: ConsoleGeneration) {
  return {
    organizationId: ctx.bridge.organizationId,
    userId: ctx.auth.subjectUserId,
    bridgeId: ctx.bridge.id,
    scopes: ctx.auth.scopes,
    // Lets the Console tell which cloud run a run token belongs to.
    tokenId: ctx.auth.tokenId,
    // The legacy generation sends no protocol block, so the Console behaves as it did before the modern generation.
    ...(generation.era === "modern" ? { protocol: generation.protocol } : {}),
  };
}

/** `_meta` of every modern result: the server's identity. */
export function serverInfoMeta() {
  return { [SERVER_INFO_META_KEY]: { ...CONSOLE_SERVER_INFO } };
}

type ConsoleResponse = { status: number; body: Record<string, unknown> };

/**
 * POSTs to a Console internal route with the Worker HMAC. Status 0 means the Console was unreachable. Redirects are never
 * followed: every route the Worker calls is a public auth path of the Console, so a 3xx means the request never reached the
 * route (a sign-in redirect), and following it would send the signed headers elsewhere. It counts as unreachable.
 */
async function callConsole(ctx: ConsoleModeContext, path: string, payload: unknown): Promise<ConsoleResponse> {
  const bodyText = JSON.stringify(payload);
  const headers = {
    "Content-Type": "application/json",
    "X-Request-Id": ctx.requestId,
    ...(await signConsoleRequest({ env: ctx.env, method: "POST", path, bodyText })),
  };
  const fetchImpl = ctx.fetchImpl ?? fetch;
  let response: Response;
  try {
    // The base may carry a path prefix (the previous concatenation kept it); the signed path stays the bare route path.
    const prefix = new URL(ctx.env.RAVI_CONSOLE_BASE_URL).pathname.replace(/\/+$/, "");
    response = await fetchImpl(consoleEndpoint(`${prefix}${path}`, ctx.env.RAVI_CONSOLE_BASE_URL).toString(), {
      method: "POST",
      headers,
      body: bodyText,
      redirect: "manual",
      signal: typeof AbortSignal.timeout === "function" ? AbortSignal.timeout(CONSOLE_TIMEOUT_MS) : undefined,
    });
  } catch {
    return { status: 0, body: {} };
  }
  if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) {
    await response.body?.cancel().catch(() => {});
    return { status: 0, body: {} };
  }
  let body: Record<string, unknown> = {};
  try {
    body = record(await response.json());
  } catch {
    body = {};
  }
  return { status: response.status, body };
}

export function rpcError(id: JsonRpcId, code: number, message: string, data?: unknown): JsonRpcResponse {
  return { jsonrpc: "2.0", id, error: data === undefined ? { code, message } : { code, message, data } };
}

export function normalizeId(value: unknown): JsonRpcId {
  return typeof value === "string" || typeof value === "number" ? value : null;
}

export function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

// Skills over MCP on the Console endpoint (MCP 2026-07-28, extension `io.modelcontextprotocol/skills`): the Worker relays
// `skills/list`, `skills/get` and `resources/read` of a `skill://` address to `/api/internal/mcp/console/skills/{list,get,read}`,
// and this module answers them with the Library operations `ravi.library.skills.list|get|read`, run through `runOperation` as
// the person on surface `mcp_skills` (gated, rate limited and audited like a tool call).
//
// Before an operation runs, the membership and the bridge are read again (`403 mcp_access_revoked` otherwise), and:
// - an agent run's bridge gets no skills: an empty list, and `skill_not_found` on get and read;
// - a token without `mcp.console.skills.read` gets an empty list (nobody is pushed into a new consent), and the scope
//   challenge on get and read (`403 scope_required`, the Worker's HTTP 403 `insufficient_scope`).
// What the operations serve, the organization's switch included, is theirs (`operations/library-skills.ts`). See
// `.ravi/specs/console/mcp-bridges/SPEC.md` (Skills).

import { z } from "zod";

import { ConsoleApiError } from "@/server/console/api-error";
import { runOperation, type OperationActor, type OperationRunResult } from "@/server/console/operations";
import {
  LIBRARY_SKILLS_GET_OPERATION_ID,
  LIBRARY_SKILLS_LIST_OPERATION_ID,
  LIBRARY_SKILLS_READ_OPERATION_ID,
  type McpSkillGetOutput,
  type McpSkillReadOutput,
  type McpSkillsListOutput,
} from "@/server/console/operations/library-skills";
import {
  actorFor,
  callerBodySchema,
  CONSOLE_MCP_SCOPES,
  handleInternalRequest,
  requireScope,
  type ConsoleMcpCaller,
  type ConsoleMcpToolsDeps,
} from "@/server/mcp/console-tools";
import type { McpHmacConfig } from "@/server/mcp/internal-hmac";

export type ConsoleMcpSkillsDeps = Pick<ConsoleMcpToolsDeps, "loadMember" | "bridges"> & {
  runOperation?: (input: Parameters<typeof runOperation>[0]) => Promise<OperationRunResult>;
};

type RouteDeps = ConsoleMcpSkillsDeps & { hmacConfig?: McpHmacConfig | null };

/** What the Worker receives for `skills/list`: the page, without the count of skills left out. */
export type ConsoleMcpSkillsList = { skills: McpSkillsListOutput["skills"]; nextCursor?: string };

/** `skills/list`: the person's skills, or an empty list (an agent run's bridge, no skills scope, the switch off). */
export async function listConsoleMcpSkills(
  caller: ConsoleMcpCaller,
  input: { cursor?: string },
  deps: ConsoleMcpSkillsDeps = {},
): Promise<ConsoleMcpSkillsList> {
  const actor = await skillsActor(caller, deps);
  if (!actor || !caller.scopes.includes(CONSOLE_MCP_SCOPES.skills)) return { skills: [] };
  const output = (await run(deps, LIBRARY_SKILLS_LIST_OPERATION_ID, actor, input.cursor === undefined ? {} : { cursor: input.cursor })) as McpSkillsListOutput;
  return { skills: output.skills, ...(output.nextCursor ? { nextCursor: output.nextCursor } : {}) };
}

/** `skills/get`: one entry by its `SKILL.md` address. */
export async function getConsoleMcpSkill(caller: ConsoleMcpCaller, input: { uri: string }, deps: ConsoleMcpSkillsDeps = {}): Promise<McpSkillGetOutput> {
  const actor = await skillsActor(caller, deps);
  if (!actor) throw skillNotFound();
  requireScope(caller, CONSOLE_MCP_SCOPES.skills);
  return (await run(deps, LIBRARY_SKILLS_GET_OPERATION_ID, actor, { uri: input.uri })) as McpSkillGetOutput;
}

/** `resources/read` of a `skill://` address: one file of a served skill's current manifest, as stored. */
export async function readConsoleMcpSkillFile(
  caller: ConsoleMcpCaller,
  input: { uri: string },
  deps: ConsoleMcpSkillsDeps = {},
): Promise<McpSkillReadOutput> {
  const actor = await skillsActor(caller, deps);
  if (!actor) throw skillNotFound();
  requireScope(caller, CONSOLE_MCP_SCOPES.skills);
  return (await run(deps, LIBRARY_SKILLS_READ_OPERATION_ID, actor, { uri: input.uri })) as McpSkillReadOutput;
}

/**
 * The person on surface `mcp_skills`, or null for an agent run's bridge. The base read scope is required as on every Console
 * call, and the membership and bridge are read again (`403 mcp_access_revoked`).
 */
async function skillsActor(caller: ConsoleMcpCaller, deps: ConsoleMcpSkillsDeps): Promise<OperationActor | null> {
  requireScope(caller, CONSOLE_MCP_SCOPES.read);
  const { actor, bridge } = await actorFor(caller, deps);
  if (bridge) return null;
  return { ...actor, surface: "mcp_skills" };
}

async function run(deps: ConsoleMcpSkillsDeps, id: string, actor: OperationActor, input: Record<string, unknown>) {
  const result = await (deps.runOperation ?? ((args) => runOperation(args)))({ id, actor, input });
  return result.output;
}

function skillNotFound() {
  return new ConsoleApiError(404, { error: "skill_not_found" });
}

const listBodySchema = callerBodySchema.extend({ cursor: z.string().min(1).max(512).optional() });
const uriBodySchema = callerBodySchema.extend({ uri: z.string().min(1).max(2048) });

/** Route handler for `POST /api/internal/mcp/console/skills/list`. */
export async function handleConsoleSkillsListRequest(request: Request, deps: RouteDeps = {}): Promise<Response> {
  return handleInternalRequest(request, listBodySchema, deps, (caller, body) => listConsoleMcpSkills(caller, { cursor: body.cursor }, deps));
}

/** Route handler for `POST /api/internal/mcp/console/skills/get`. */
export async function handleConsoleSkillsGetRequest(request: Request, deps: RouteDeps = {}): Promise<Response> {
  return handleInternalRequest(request, uriBodySchema, deps, (caller, body) => getConsoleMcpSkill(caller, { uri: body.uri }, deps));
}

/** Route handler for `POST /api/internal/mcp/console/skills/read`. */
export async function handleConsoleSkillsReadRequest(request: Request, deps: RouteDeps = {}): Promise<Response> {
  return handleInternalRequest(request, uriBodySchema, deps, (caller, body) => readConsoleMcpSkillFile(caller, { uri: body.uri }, deps));
}

// Fixtures of the Console MCP tools tests, shared by `console-tools.test.ts` and the tests of operations that a module
// contributes (`src/server/console/operations/cloud-actions-mcp.test.ts`): a person, an organization, a bridge, OAuth clients and
// dependencies that keep tokens, runs and consumed confirmations in memory. No database, no network.

import { testRole } from "@/server/console/authorization/test-helpers";
import type { OperationDefinition, OperationRunResult } from "@/server/console/operations";

import type { ConsumeConfirmationInput } from "./confirmations";
import { CONSOLE_MCP_SCOPES, type ConsoleMcpCaller, type ConsoleMcpToolsDeps } from "./console-tools";

export const ORG = "11111111-1111-4111-8111-111111111111";
export const USER = "22222222-2222-4222-8222-222222222222";
export const BRIDGE = "33333333-3333-4333-8333-333333333333";
export const NOW = Date.parse("2026-10-18T12:00:00Z");
/** What the bridges panel and the cloud agents module give a bridge; agent bridges always hold it. */
export const READ_WRITE = ["read", "write"];
export const KEYS = { current: { id: "k2", key: "current-secret-key" }, previous: { id: "k1", key: "previous-secret-key" } };
/** The `jti` of the token a preview mints in these tests. */
export const JTI = "99999999-9999-4999-8999-999999999999";
/** Access token rows and the OAuth client row each belongs to (`mcp_oauth_tokens.oauth_client_id`). */
export const TOKEN_X1 = "aaaaaaaa-0000-4000-8000-000000000001";
export const TOKEN_X2 = "aaaaaaaa-0000-4000-8000-000000000002";
export const TOKEN_Y = "aaaaaaaa-0000-4000-8000-000000000003";
export const CLIENT_X = "cccccccc-0000-4000-8000-00000000000a";
export const CLIENT_Y = "cccccccc-0000-4000-8000-00000000000b";
export const CLIENT_OF_TOKEN: Record<string, string> = { [TOKEN_X1]: CLIENT_X, [TOKEN_X2]: CLIENT_X, [TOKEN_Y]: CLIENT_Y };

export const READ_OP = definition({ id: "ravi.bases.views.query", class: "read" });
export const WRITE_OP = definition({ id: "ravi.bases.views.rows.create", class: "write" });
export const DESTRUCTIVE_OP = definition({ id: "ravi.bases.views.rows.archive", class: "destructive" });
export const PAGE_CHAT_ONLY = definition({ id: "ravi.knowledge.search", class: "read", surfaces: ["page_chat"] });

export function definition(input: {
  id: string;
  class: OperationDefinition["class"];
  surfaces?: OperationDefinition["surfaces"];
}): OperationDefinition {
  return {
    id: input.id,
    title: `Title ${input.id}`,
    description: `Does ${input.id}`,
    class: input.class,
    needsConfirmation: input.class !== "read",
    surfaces: input.surfaces ?? ["page_chat", "mcp"],
    guests: false,
    inputSchema: () => ({
      type: "object",
      additionalProperties: false,
      required: ["project", "viewId"],
      properties: { project: { type: "string" }, viewId: { type: "string" }, values: { type: "object" } },
    }),
  };
}

export function caller(scopes: string[] = [CONSOLE_MCP_SCOPES.read, CONSOLE_MCP_SCOPES.write]): ConsoleMcpCaller {
  return { organizationId: ORG, userId: USER, bridgeId: BRIDGE, scopes, requestId: "req_1" };
}

export function makeDeps(overrides: Partial<ConsoleMcpToolsDeps> = {}) {
  const runs: Array<Parameters<NonNullable<ConsoleMcpToolsDeps["runOperation"]>>[0]> = [];
  const memberLookups: unknown[] = [];
  // `mcp_confirmations` in memory: a jti is consumed once.
  const consumed: ConsumeConfirmationInput[] = [];
  const deps: ConsoleMcpToolsDeps = {
    loadMember: async (input) => {
      memberLookups.push(input);
      return { orgRole: testRole("developer"), email: "ana@example.com", capabilityClasses: READ_WRITE };
    },
    listOperations: () => [READ_OP, WRITE_OP, DESTRUCTIVE_OP, PAGE_CHAT_ONLY],
    // Like the registry: `beforeDispatch` (where a confirmation is spent) runs right before the operation.
    runOperation: async (input): Promise<OperationRunResult> => {
      await input.beforeDispatch?.();
      runs.push(input);
      return { id: input.id, class: input.id === WRITE_OP.id ? "write" : "read", output: { ok: true, id: input.id } };
    },
    describeChange: (_id, input) => [{ label: "viewId", value: String((input as { viewId?: string }).viewId) }],
    validateWriteInput: () => {},
    confirmationKeys: () => KEYS,
    oauthClientId: async (who) => (who.tokenId ? (CLIENT_OF_TOKEN[who.tokenId] ?? null) : null),
    consumeConfirmation: async (record) => {
      if (consumed.some((row) => row.jti === record.jti)) return false;
      consumed.push(record);
      return true;
    },
    now: () => NOW,
    randomId: () => JTI,
    ...overrides,
  };
  return { deps, runs, memberLookups, consumed };
}

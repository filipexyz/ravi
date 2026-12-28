import { testRole, withRoleIds } from "@/server/console/authorization/test-helpers";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";

import { eq, inArray, sql } from "drizzle-orm";

import { ConsoleApiError } from "@/server/console/api-error";
import type { OperationDefinition, OperationRunResult } from "@/server/console/operations";
import { db, schema } from "@/server/db";

import { consumeConfirmation, oauthClientIdForCaller, type ConsumeConfirmationInput } from "./confirmations";
import { callConsoleMcpTool, CONSOLE_MCP_SCOPES, type ConsoleMcpCaller, type ConsoleMcpToolsDeps } from "./console-tools";
import { createBridge } from "./write";

// Single use of rmc2 confirmations against a migrated Console database: `mcp_confirmations` takes each jti once, two
// concurrent confirms of one token run the write once, and the OAuth client a token is bound to is read from the caller's
// live `mcp_oauth_tokens` row. Runs only with CORE_TEST_DATABASE_URL (and DATABASE_URL) pointing at that database. Creates its
// own organization, users, project, bridges, OAuth clients and tokens, and deletes them afterwards.
// See `.ravi/specs/console/mcp-bridges/CHECKS.md` (Confirmations).
const url = process.env.CORE_TEST_DATABASE_URL;
const describeDb = url ? describe : describe.skip;

const suffix = randomUUID().slice(0, 8);
const orgId = randomUUID();
const project = { id: randomUUID(), slug: `confirm-p-${suffix}` };
const users = { dev: randomUUID(), other: randomUUID() };
const KEYS = { current: { id: "k1", key: "confirmations-test-key" } };

const WRITE_OP: OperationDefinition = {
  id: "ravi.bases.views.rows.create",
  title: "Create a row",
  description: "Creates a row",
  class: "write",
  needsConfirmation: true,
  surfaces: ["mcp"],
  guests: false,
  inputSchema: () => ({ type: "object", properties: { project: { type: "string" }, viewId: { type: "string" } } }),
};

let bridgeId = "";
let otherBridgeId = "";
let clientId = "";
const tokens = { live: randomUUID(), refreshed: randomUUID(), revoked: randomUUID(), otherBridge: randomUUID(), otherUser: randomUUID() };

async function insertClient(bridge: string) {
  const [row] = await db
    .insert(schema.mcpOAuthClients)
    .values({
      organizationId: orgId,
      projectId: project.id,
      bridgeId: bridge,
      clientId: `client-${randomUUID()}`,
      clientName: "Confirmations test client",
      redirectUrisJson: ["http://127.0.0.1/callback"],
    })
    .returning({ id: schema.mcpOAuthClients.id });
  return row!.id;
}

async function insertToken(id: string, input: { bridge: string; client: string; user: string; revoked?: boolean }) {
  const later = new Date(Date.now() + 3_600_000);
  await db.insert(schema.mcpOAuthTokens).values({
    id,
    organizationId: orgId,
    projectId: project.id,
    bridgeId: input.bridge,
    oauthClientId: input.client,
    subjectUserId: input.user,
    accessTokenHash: `access-${randomUUID()}`,
    refreshTokenHash: `refresh-${randomUUID()}`,
    accessTokenExpiresAt: later,
    refreshTokenExpiresAt: later,
    scopesJson: [CONSOLE_MCP_SCOPES.read, CONSOLE_MCP_SCOPES.write],
    revokedAt: input.revoked ? new Date() : null,
  });
}

function record(overrides: Partial<ConsumeConfirmationInput> = {}): ConsumeConfirmationInput {
  return {
    jti: randomUUID(),
    organizationId: orgId,
    bridgeId,
    userId: users.dev,
    oauthClientId: clientId,
    operationId: WRITE_OP.id,
    stage: "confirm",
    outcome: "used",
    expiresAtMs: Date.now() + 300_000,
    ...overrides,
  };
}

describeDb("MCP rmc2 confirmations (database)", () => {
  beforeAll(async () => {
    await db.insert(schema.users).values([
      { id: users.dev, primaryEmail: `confirm-${suffix}-dev@example.test`, displayName: "dev" },
      { id: users.other, primaryEmail: `confirm-${suffix}-other@example.test`, displayName: "other" },
    ]);
    await db.insert(schema.organizations).values({ id: orgId, slug: `confirm-${suffix}`, name: "Confirmations test" });
    await db.insert(schema.organizationMemberships).values(await withRoleIds([
      { organizationId: orgId, userId: users.dev, role: "developer" },
      { organizationId: orgId, userId: users.other, role: "developer" },
    ]));
    await db.insert(schema.projects).values({ id: project.id, organizationId: orgId, slug: project.slug, name: "Confirmations project" });
    for (const target of ["bridge", "other"] as const) {
      const created = await createBridge({
        organizationId: orgId,
        projectId: project.id,
        createdByUserId: users.dev,
        name: `Confirm ${target} ${suffix}`,
        allowedCapabilityClasses: ["read", "write"],
        baseUrl: "https://mcp.test.invalid",
      });
      if (target === "bridge") bridgeId = created.bridge.id;
      else otherBridgeId = created.bridge.id;
    }
    clientId = await insertClient(bridgeId);
    const otherClient = await insertClient(otherBridgeId);
    await insertToken(tokens.live, { bridge: bridgeId, client: clientId, user: users.dev });
    await insertToken(tokens.refreshed, { bridge: bridgeId, client: clientId, user: users.dev });
    await insertToken(tokens.revoked, { bridge: bridgeId, client: clientId, user: users.dev, revoked: true });
    await insertToken(tokens.otherBridge, { bridge: otherBridgeId, client: otherClient, user: users.dev });
    await insertToken(tokens.otherUser, { bridge: bridgeId, client: clientId, user: users.other });
  });

  afterAll(async () => {
    await db.execute(sql`DELETE FROM audit_events WHERE organization_id = ${orgId}::uuid`);
    await db.execute(sql`DELETE FROM organizations WHERE id = ${orgId}::uuid`);
    await db.delete(schema.users).where(inArray(schema.users.id, Object.values(users)));
  });

  test("a jti is taken once; the row records who, what, the stage and the outcome, never the token", async () => {
    const first = record();
    expect(await consumeConfirmation(first)).toBe(true);
    expect(await consumeConfirmation(first)).toBe(false);
    // The second attempt changes nothing, whatever it says.
    expect(await consumeConfirmation({ ...first, outcome: "declined", operationId: "ravi.pages.ship" })).toBe(false);

    const rows = await db.select().from(schema.mcpConfirmations).where(eq(schema.mcpConfirmations.jti, first.jti));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      jti: first.jti,
      organizationId: orgId,
      bridgeId,
      subjectUserId: users.dev,
      oauthClientId: clientId,
      operationId: WRITE_OP.id,
      stage: "confirm",
      outcome: "used",
    });
    expect(rows[0]!.expiresAt.getTime()).toBe(first.expiresAtMs);
    expect(JSON.stringify(rows[0])).not.toContain("rmc2");

    // A token minted without a token id has no client.
    const noClient = record({ oauthClientId: null });
    expect(await consumeConfirmation(noClient)).toBe(true);
  });

  test("many concurrent consumes of one jti: exactly one wins", async () => {
    const shared = record();
    const results = await Promise.all(Array.from({ length: 12 }, () => consumeConfirmation(shared)));
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await db.select().from(schema.mcpConfirmations).where(eq(schema.mcpConfirmations.jti, shared.jti))).toHaveLength(1);
  });

  test("the OAuth client comes from the caller's live token row on this bridge, for this person", async () => {
    const who = { userId: users.dev, bridgeId };
    expect(await oauthClientIdForCaller({ ...who, tokenId: tokens.live })).toBe(clientId);
    // A refreshed token is another row of the same client.
    expect(await oauthClientIdForCaller({ ...who, tokenId: tokens.refreshed })).toBe(clientId);
    expect(await oauthClientIdForCaller({ ...who, tokenId: null })).toBeNull();
    expect(await oauthClientIdForCaller(who)).toBeNull();

    for (const tokenId of [tokens.revoked, tokens.otherBridge, tokens.otherUser, randomUUID(), "not-a-uuid", ""]) {
      const refused = await oauthClientIdForCaller({ ...who, tokenId }).catch((error: unknown) => error);
      expect(refused).toBeInstanceOf(ConsoleApiError);
      expect((refused as ConsoleApiError).status).toBe(403);
      expect((refused as ConsoleApiError).payload.error).toBe("mcp_access_revoked");
    }
  });

  test("two concurrent confirms of one token run the write once; the other is confirmation_used", async () => {
    const runs: unknown[] = [];
    const deps: ConsoleMcpToolsDeps = {
      listOperations: () => [WRITE_OP],
      validateWriteInput: () => {},
      describeChange: () => [],
      confirmationKeys: () => KEYS,
      runOperation: async (input): Promise<OperationRunResult> => {
        // The registry spends the token right before the operation (`beforeDispatch`).
        await input.beforeDispatch?.();
        runs.push(input);
        // Hold the run so both confirms are in flight together.
        await new Promise((resolve) => setTimeout(resolve, 50));
        return { id: input.id, class: "write", output: { ok: true } };
      },
    };
    const caller = (tokenId: string): ConsoleMcpCaller => ({
      organizationId: orgId,
      userId: users.dev,
      bridgeId,
      scopes: [CONSOLE_MCP_SCOPES.read, CONSOLE_MCP_SCOPES.write],
      requestId: `req-${randomUUID()}`,
      tokenId,
    });
    const args = { project: project.slug, viewId: "v1" };
    const preview = await callConsoleMcpTool(caller(tokens.live), { operationId: WRITE_OP.id, arguments: args }, deps);
    if (preview.status !== "confirmation_required") throw new Error("expected a preview");

    const settled = await Promise.allSettled([
      callConsoleMcpTool(caller(tokens.live), { operationId: WRITE_OP.id, arguments: { ...args, confirmationToken: preview.confirmationToken } }, deps),
      callConsoleMcpTool(caller(tokens.refreshed), { operationId: WRITE_OP.id, arguments: { confirmationToken: preview.confirmationToken } }, deps),
    ]);
    expect(runs).toHaveLength(1);
    expect(settled.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1);
    const rejected = settled.find((outcome) => outcome.status === "rejected") as PromiseRejectedResult;
    expect(rejected.reason).toBeInstanceOf(ConsoleApiError);
    expect((rejected.reason as ConsoleApiError).status).toBe(409);
    expect((rejected.reason as ConsoleApiError).payload.error).toBe("confirmation_used");
    expect(runs[0]).toMatchObject({ confirmed: true, confirmation: { via: "token", oauthClientId: clientId } });

    // Later, a third use is refused too, and the token's one row holds the client it was bound to.
    await expect(
      callConsoleMcpTool(caller(tokens.live), { operationId: WRITE_OP.id, arguments: { ...args, confirmationToken: preview.confirmationToken } }, deps),
    ).rejects.toMatchObject({ status: 409, payload: { error: "confirmation_used" } });
    expect(runs).toHaveLength(1);
    const jti = (runs[0] as { idempotencySeed: string }).idempotencySeed;
    const rows = await db.select().from(schema.mcpConfirmations).where(eq(schema.mcpConfirmations.jti, jti));
    expect(rows).toMatchObject([{ bridgeId, oauthClientId: clientId, subjectUserId: users.dev, stage: "confirm", outcome: "used" }]);

    // The token of another bridge never confirms it.
    const foreign = await callConsoleMcpTool(
      { ...caller(tokens.otherBridge), bridgeId: otherBridgeId },
      { operationId: WRITE_OP.id, arguments: { ...args, confirmationToken: preview.confirmationToken } },
      deps,
    ).catch((error: unknown) => error);
    expect((foreign as ConsoleApiError).payload.error).toBe("confirmation_invalid");
  });

  test("deleting the bridge deletes its consumed confirmations", async () => {
    const created = await createBridge({
      organizationId: orgId,
      projectId: project.id,
      createdByUserId: users.dev,
      name: `Confirm gone ${suffix}`,
      baseUrl: "https://mcp.test.invalid",
    });
    const row = record({ bridgeId: created.bridge.id, oauthClientId: null });
    expect(await consumeConfirmation(row)).toBe(true);
    await db.delete(schema.mcpBridges).where(eq(schema.mcpBridges.id, created.bridge.id));
    expect(await db.select().from(schema.mcpConfirmations).where(eq(schema.mcpConfirmations.jti, row.jti))).toHaveLength(0);
  });
});

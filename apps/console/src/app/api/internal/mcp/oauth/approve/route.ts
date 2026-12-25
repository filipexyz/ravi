import { randomUUID } from "node:crypto";
import { NextResponse } from "next/server";
import { z } from "zod";

import { getConsoleAuthState } from "@/lib/auth/session";
import { mcpRedirectSchemeSafe } from "@/lib/mcp-redirect-uri";
import { assertInternalConsoleFeature } from "@/server/console/internal-feature-api";
import { findAccessibleProjectRecord } from "@/server/console/project-access";
import { getInternalSelectedConsoleWorkspace } from "@/server/console/request-workspace";
import { db, schema } from "@/server/db";
import {
  MCP_CLIENT_ID_MAX_LENGTH,
  mcpAuthorizationResponseUrl,
  mcpRedirectUriAllowed,
  verifiedBridgeIssuer,
} from "@/server/mcp/oauth-clients";
import { parseRequestedMcpScopes, scopesGrantableOnBridge } from "@/server/mcp/scopes";
import { createOAuthAuthorization } from "@/server/mcp/write";
import { and, eq } from "drizzle-orm";

export const runtime = "nodejs";

const bodySchema = z.object({
  bridgeId: z.string().uuid(),
  // A client metadata document client's id is its document URL.
  clientId: z.string().min(1).max(MCP_CLIENT_ID_MAX_LENGTH),
  // The consent form sends the browser here: a scheme that runs script or reads local content never passes.
  redirectUri: z.string().url().refine(mcpRedirectSchemeSafe),
  state: z.string().max(500).nullable().optional(),
  scope: z.string().max(1000).optional(),
  codeChallenge: z.string().min(20).max(200),
  codeChallengeMethod: z.literal("S256"),
  // The issuer the Worker passed (RFC 9207), when the authorize request named the bridge; checked against the bridge below.
  iss: z.string().min(1).max(MCP_CLIENT_ID_MAX_LENGTH).nullable().optional(),
});

export async function POST(request: Request) {
  const requestId = request.headers.get("x-request-id") ?? randomUUID();
  const authState = await getConsoleAuthState();
  if (!authState) return jsonError(401, "unauthorized", requestId);

  const parsed = await parseBody(request);
  if (!parsed) return jsonError(400, "payload_invalid", requestId);

  const workspace = await getInternalSelectedConsoleWorkspace(authState, requestId);
  if (workspace instanceof NextResponse) return workspace;
  const featureError = await assertInternalConsoleFeature(workspace, "console.connectors", requestId);
  if (featureError) return featureError;

  const [bridge] = await db
    .select()
    .from(schema.mcpBridges)
    .where(
      and(
        eq(schema.mcpBridges.id, parsed.bridgeId),
        eq(schema.mcpBridges.organizationId, workspace.organization.id),
      ),
    )
    .limit(1);
  if (!bridge) return jsonError(404, "bridge_not_found", requestId);

  const project = await findAccessibleProjectRecord(workspace, bridge.projectId, "read");
  if (!project) return jsonError(403, "project_forbidden", requestId);

  const [client] = await db
    .select()
    .from(schema.mcpOAuthClients)
    .where(
      and(
        eq(schema.mcpOAuthClients.clientId, parsed.clientId),
        eq(schema.mcpOAuthClients.bridgeId, bridge.id),
      ),
    )
    .limit(1);
  if (!client || !mcpRedirectUriAllowed(client, parsed.redirectUri)) {
    return jsonError(400, "payload_invalid", requestId);
  }
  // An `iss` that is not this bridge's issuer (token hash neither the current nor the previous one) is refused: the client
  // would compare it with the issuer it discovered, and the Console never vouches for another one.
  const iss = parsed.iss ? verifiedBridgeIssuer({ iss: parsed.iss, bridge }) : null;
  if (parsed.iss && !iss) return jsonError(400, "payload_invalid", requestId);

  // The supported set is the one catalog (`src/server/mcp/scopes.ts`), which the Worker's lists match.
  const requested = parseRequestedMcpScopes(parsed.scope);
  if (!requested) return jsonError(400, "payload_invalid", requestId);
  // A bridge whose capability classes lack `write` never lists or runs a write, so its tokens never hold the write scope.
  const { scopes } = scopesGrantableOnBridge(requested, bridge.allowedCapabilityClassesJson);

  const { code } = await createOAuthAuthorization({
    organizationId: workspace.organization.id,
    projectId: bridge.projectId,
    bridgeId: bridge.id,
    oauthClientId: client.id,
    subjectUserId: workspace.user.id,
    codeChallenge: parsed.codeChallenge,
    codeChallengeMethod: parsed.codeChallengeMethod,
    scopes,
    redirectUri: parsed.redirectUri,
    state: parsed.state,
  });

  const redirectTo = mcpAuthorizationResponseUrl({ redirectUri: parsed.redirectUri, code, state: parsed.state, iss });
  return NextResponse.json(
    { status: "ok", redirectTo },
    { status: 201, headers: { "x-request-id": requestId } },
  );
}

async function parseBody(request: Request) {
  try {
    return bodySchema.parse(await request.json());
  } catch {
    return null;
  }
}

function jsonError(status: number, code: string, requestId: string): NextResponse {
  return NextResponse.json(
    { status: "error", code },
    { status, headers: { "x-request-id": requestId } },
  );
}

/**
 * PATCH /api/internal/mcp/bridges/:bridgeId   { allowedCapabilityClasses: ["read"] | ["read","write"] }
 *
 * The "Allow changes" switch of a person's MCP bridge. Turning changes on takes
 * write access to the bridge's project (as creating a bridge with changes
 * does); turning them off takes read access. The change and its audit event
 * (`mcp.bridge.classes_updated`) are one transaction
 * (`src/server/mcp/bridge-classes.ts`). Only from the Console's own pages
 * (same origin), and turning changes on is refused for an impersonated
 * session (`src/server/mcp/settings-request.ts`).
 */

import { randomUUID } from "node:crypto";
import { NextResponse } from "next/server";

import { getConsoleApiAuthState } from "@/lib/auth/session";
import { assertInternalConsoleFeature } from "@/server/console/internal-feature-api";
import { getInternalSelectedConsoleWorkspace } from "@/server/console/request-workspace";
import { patchBridgeCapabilityClasses } from "@/server/mcp/bridge-classes";
import { bridgeClassesBodyExpands, mcpSettingsRequestRefusal } from "@/server/mcp/settings-request";

export const runtime = "nodejs";

interface RouteContext {
  params: Promise<{ bridgeId: string }>;
}

export async function PATCH(request: Request, context: RouteContext) {
  const requestId = request.headers.get("x-request-id") ?? randomUUID();
  // The API variant answers null without a session; the page variant redirects.
  const authState = await getConsoleApiAuthState();
  if (!authState) return jsonError(401, "unauthorized", requestId);

  const body = await readBody(request);
  if (body === undefined) return jsonError(400, "payload_invalid", requestId);
  const refusal = mcpSettingsRequestRefusal({ request, auth: authState, expandsAuthority: bridgeClassesBodyExpands(body) });
  if (refusal) return jsonError(refusal.status, refusal.code, requestId);

  const workspace = await getInternalSelectedConsoleWorkspace(authState, requestId);
  if (workspace instanceof NextResponse) return workspace;
  const featureError = await assertInternalConsoleFeature(workspace, "console.connectors", requestId);
  if (featureError) return featureError;

  const { bridgeId } = await context.params;
  const result = await patchBridgeCapabilityClasses({ workspace, bridgeId, body, requestId });
  return NextResponse.json(result.body, { status: result.status, headers: { "x-request-id": requestId } });
}

async function readBody(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    return undefined;
  }
}

function jsonError(status: number, code: string, requestId: string): NextResponse {
  return NextResponse.json({ status: "error", code }, { status, headers: { "x-request-id": requestId } });
}

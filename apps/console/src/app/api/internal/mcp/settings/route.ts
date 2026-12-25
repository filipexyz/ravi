/**
 * GET   /api/internal/mcp/settings                        -> { status, skillsEnabled, canManage }
 * PATCH /api/internal/mcp/settings   { skillsEnabled }    -> { status, skillsEnabled, canManage, changed }
 *
 * The organization's MCP settings, for the panel in Organization settings (`features/mcp/skills-setting-panel.tsx`): today the
 * switch that serves the organization's published Library skills to people's MCP clients. Every member of an organization with
 * MCP (`console.connectors`) reads it; owners and admins change it, and the change and its audit event
 * (`mcp.skills_setting.changed`) are one transaction (`src/server/mcp/org-settings.ts`). A change comes from the Console's own
 * pages (same origin), and turning skills on is refused for an impersonated session (`src/server/mcp/settings-request.ts`).
 */

import { randomUUID } from "node:crypto";
import { NextResponse } from "next/server";

import { getConsoleApiAuthState } from "@/lib/auth/session";
import { assertInternalConsoleFeature } from "@/server/console/internal-feature-api";
import { getInternalSelectedConsoleWorkspace } from "@/server/console/request-workspace";
import { getMcpOrgSettings, patchMcpOrgSettings } from "@/server/mcp/org-settings";
import { mcpSettingsRequestRefusal, orgSettingsBodyExpands } from "@/server/mcp/settings-request";

export const runtime = "nodejs";

export async function GET(request: Request) {
  const requestId = request.headers.get("x-request-id") ?? randomUUID();
  // The API variant answers null without a session; the page variant redirects.
  const authState = await getConsoleApiAuthState();
  if (!authState) return jsonError(401, "unauthorized", requestId);

  const workspace = await getInternalSelectedConsoleWorkspace(authState, requestId);
  if (workspace instanceof NextResponse) return workspace;
  const featureError = await assertInternalConsoleFeature(workspace, "console.connectors", requestId);
  if (featureError) return featureError;

  const result = await getMcpOrgSettings(workspace);
  return NextResponse.json(result.body, { status: result.status, headers: { "x-request-id": requestId } });
}

export async function PATCH(request: Request) {
  const requestId = request.headers.get("x-request-id") ?? randomUUID();
  const authState = await getConsoleApiAuthState();
  if (!authState) return jsonError(401, "unauthorized", requestId);

  const body = await readBody(request);
  if (body === undefined) return jsonError(400, "payload_invalid", requestId);
  const refusal = mcpSettingsRequestRefusal({ request, auth: authState, expandsAuthority: orgSettingsBodyExpands(body) });
  if (refusal) return jsonError(refusal.status, refusal.code, requestId);

  const workspace = await getInternalSelectedConsoleWorkspace(authState, requestId);
  if (workspace instanceof NextResponse) return workspace;
  const featureError = await assertInternalConsoleFeature(workspace, "console.connectors", requestId);
  if (featureError) return featureError;

  const result = await patchMcpOrgSettings({ workspace, body, requestId });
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

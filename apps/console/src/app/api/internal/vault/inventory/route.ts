/**
 * POST /api/internal/vault/inventory   {}
 *
 * The credential inventories of the organization's local installations
 * ("Cofre"): names, owners, dates and backend versions, never a secret value.
 * Owners and admins only; a read.
 */

import { randomUUID } from "node:crypto";
import { NextResponse } from "next/server";

import { getConsoleApiAuthState } from "@/lib/auth/session";
import { assertInternalConsoleFeature } from "@/server/console/internal-feature-api";
import { getInternalSelectedConsoleWorkspace } from "@/server/console/request-workspace";
import { canReadVaultInventory, listVaultInventories } from "@/server/console/vault-inventory";

export const runtime = "nodejs";

export async function POST(request: Request) {
  const requestId = request.headers.get("x-request-id") ?? randomUUID();
  // The API variant answers null without a session; the page variant redirects.
  const authState = await getConsoleApiAuthState();
  if (!authState) return jsonError(401, "unauthorized", requestId);

  const workspace = await getInternalSelectedConsoleWorkspace(authState, requestId);
  if (workspace instanceof NextResponse) return workspace;
  const featureError = await assertInternalConsoleFeature(workspace, "console.vault", requestId);
  if (featureError) return featureError;
  if (!canReadVaultInventory(workspace.membership)) return jsonError(403, "vault_forbidden", requestId);

  const inventories = await listVaultInventories(workspace.organization.id);
  return NextResponse.json({ status: "ok", inventories }, { status: 200, headers: { "x-request-id": requestId } });
}

function jsonError(status: number, code: string, requestId: string): NextResponse {
  return NextResponse.json({ status: "error", code }, { status, headers: { "x-request-id": requestId } });
}

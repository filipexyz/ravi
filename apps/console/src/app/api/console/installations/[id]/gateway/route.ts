import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";

import { isConsoleMutationOrigin } from "@/lib/auth/console-origin";
import { getConsoleApiAuthState } from "@/lib/auth/session";
import {
  CALL_MAX_BODY,
  InstallationGatewayError,
  queueGatewayCall,
  readGatewayCall,
} from "@/server/console/installation-gateway";
import { MEMBER_CALL_MAX_BYTES, readBoundedJson } from "@/server/console/installation-gateway-http";
import { memberMayDriveInstallations } from "@/server/console/installation-gateway-member";
import { getConsoleWorkspace } from "@/server/console/workspace";

export const runtime = "nodejs";

type RouteContext = { params: Promise<{ id: string }> };

const callSchema = z
  .object({
    method: z.literal("POST"),
    path: z.string().min(1).max(4096),
    body: z.string().max(CALL_MAX_BODY).optional(),
  })
  .strict();

const WAIT_MS = 25_000;
const POLL_MS = 500;

function failure(status: number, code: string, message: string) {
  return NextResponse.json({ success: false, error: { code, message } }, { status });
}

async function memberWorkspace() {
  const auth = await getConsoleApiAuthState();
  if (!auth) return null;
  const workspace = await getConsoleWorkspace(auth);
  return memberMayDriveInstallations(workspace.membership) ? workspace : null;
}

/**
 * POST /api/console/installations/<id>/gateway
 *
 * A member allowed to drive installations (`organization.installations.control`) sends one gateway call to an
 * installation whose owner turned Console control on. The answer comes back within the wait, or the call id to read later
 * (GET ?call=<id>). The installation decides what runs: it refuses what its owner did not delegate.
 */
export async function POST(request: NextRequest, context: RouteContext) {
  if (!isConsoleMutationOrigin(request)) return failure(403, "FORBIDDEN", "Cross-origin request refused.");
  try {
    const workspace = await memberWorkspace();
    if (!workspace) return failure(403, "ORG_ACCESS_DENIED", "Not allowed to drive installations in this organization.");
    const { id } = await context.params;
    if (!z.string().uuid().safeParse(id).success) return failure(404, "NOT_FOUND", "No such installation.");
    const read = await readBoundedJson(request, MEMBER_CALL_MAX_BYTES);
    if (!read.ok)
      return read.status === 413
        ? failure(413, "PAYLOAD_INVALID", "Request body too large.")
        : failure(400, "PAYLOAD_INVALID", "Expected { method, path, body? }.");
    const parsed = callSchema.safeParse(read.value);
    if (!parsed.success) return failure(400, "PAYLOAD_INVALID", "Expected { method, path, body? }.");
    const { id: callId } = await queueGatewayCall({
      organizationId: workspace.organization.id,
      localInstallationId: id,
      memberUserId: workspace.user.id,
      call: parsed.data,
    });
    const deadline = Date.now() + WAIT_MS;
    while (Date.now() < deadline && !request.signal.aborted) {
      const state = await readGatewayCall({
        organizationId: workspace.organization.id,
        localInstallationId: id,
        memberUserId: workspace.user.id,
        callId,
      });
      if (state.state !== "pending") return NextResponse.json({ callId, ...state });
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    }
    return NextResponse.json({ callId, state: "pending" }, { status: 202 });
  } catch (error) {
    if (error instanceof InstallationGatewayError) return failure(error.status, error.code, error.message);
    throw error;
  }
}

/**
 * GET /api/console/installations/<id>/gateway?call=<id>: the state of a call this member queued for this installation:
 * pending, answered, expired (never picked up), or unknown (picked up, no answer in time: it may have run).
 */
export async function GET(request: NextRequest, context: RouteContext) {
  try {
    const workspace = await memberWorkspace();
    if (!workspace) return failure(403, "ORG_ACCESS_DENIED", "Not allowed to drive installations in this organization.");
    const { id } = await context.params;
    if (!z.string().uuid().safeParse(id).success) return failure(404, "NOT_FOUND", "No such installation.");
    const callId = new URL(request.url).searchParams.get("call") ?? "";
    if (!z.string().uuid().safeParse(callId).success) return failure(400, "PAYLOAD_INVALID", "call is required.");
    const state = await readGatewayCall({
      organizationId: workspace.organization.id,
      localInstallationId: id,
      memberUserId: workspace.user.id,
      callId,
    });
    return NextResponse.json({ callId, ...state });
  } catch (error) {
    if (error instanceof InstallationGatewayError) return failure(error.status, error.code, error.message);
    throw error;
  }
}

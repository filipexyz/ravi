import { NextResponse } from "next/server";

import { checkRoomFromRef } from "@/server/console/pages/connectors/host";
import { ORDER_HEADER, consoleRoomHostConfig, openRef, verifyOrder } from "@/server/console/salas/remote/protocol";
import { CHECK_PATH } from "@/server/console/salas/remote/server";

const noStore = { "cache-control": "private, no-store" };
const SCOPE_FIELDS = ["organizationId", "projectId", "pageSiteId", "pagesSessionId", "userId", "requestId"] as const;

// The Salas room host (its own Ed25519 identity) asks the Console to re-run a #202 room check. The reference is
// sealed by the Console; the decision is computed here from the database, never taken from the host.
export async function POST(request: Request) {
  const config = consoleRoomHostConfig();
  if (!config) return NextResponse.json({ decision: null }, { status: 503, headers: noStore });
  const body = await request.text();
  if (body.length > 8192 ||
      !verifyOrder(config.hostKey, "room-host", "console", CHECK_PATH, body, request.headers.get(ORDER_HEADER))) {
    return NextResponse.json({ decision: null }, { status: 401, headers: noStore });
  }
  try {
    const payload = JSON.parse(body) as { ref?: unknown; scope?: Record<string, unknown> };
    const ref = openRef(config.refKey, payload.ref);
    const scope = payload.scope;
    if (!ref || !config.sites.has(ref.host.toLowerCase()) || !scope || typeof scope !== "object" ||
        !SCOPE_FIELDS.every((field) => typeof scope[field] === "string" && (scope[field] as string).length <= 128) ||
        !(scope.runId === null || (typeof scope.runId === "string" && scope.runId.length <= 128))) {
      return NextResponse.json({ decision: null }, { status: 400, headers: noStore });
    }
    const decision = await checkRoomFromRef(ref, {
      organizationId: scope.organizationId as string, projectId: scope.projectId as string,
      pageSiteId: scope.pageSiteId as string, pagesSessionId: scope.pagesSessionId as string,
      userId: scope.userId as string, requestId: scope.requestId as string, runId: scope.runId as string | null,
    });
    return NextResponse.json({ decision }, { headers: noStore });
  } catch (error) {
    console.error("Salas room check failed", { error: error instanceof Error ? error.name : "unknown" });
    return NextResponse.json({ decision: null }, { status: 503, headers: noStore });
  }
}

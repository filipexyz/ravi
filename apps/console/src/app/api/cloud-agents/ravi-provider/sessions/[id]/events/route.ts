import { type NextRequest } from "next/server";

import { cliFailure, cliSuccess, readJsonBody, requestIdFrom } from "@/server/cli/http";
import {
  ingestRaviSessionEvents,
  RAVI_EVENTS_MAX_BODY_BYTES,
  raviCallbackDepsFromEnv,
} from "@/server/console/cloud-agents/providers/ravi-callbacks";

export const runtime = "nodejs";

type RouteContext = { params: Promise<{ id: string }> };

/** A Ravi provider sandbox reports its events and usage. Bearer: the session token. */
export async function POST(request: NextRequest, context: RouteContext) {
  const requestId = requestIdFrom(request);
  try {
    const { id } = await context.params;
    const body = await readJsonBody(request, requestId, { maxBytes: RAVI_EVENTS_MAX_BODY_BYTES });
    const result = await ingestRaviSessionEvents(id, request.headers.get("authorization"), body, raviCallbackDepsFromEnv());
    return cliSuccess(result, { headers: { "cache-control": "no-store" } });
  } catch (error) {
    return cliFailure(error, requestId);
  }
}

import { type NextRequest } from "next/server";

import { cliFailure, cliSuccess, requestIdFrom } from "@/server/cli/http";
import { pullRaviSessionInbox, raviCallbackDepsFromEnv } from "@/server/console/cloud-agents/providers/ravi-callbacks";

export const runtime = "nodejs";

type RouteContext = { params: Promise<{ id: string }> };

/**
 * A Ravi provider sandbox pulls its pending messages and decisions:
 * `?ack=<id>,<id>` drops the items it handled, `?spec=1` adds what it runs.
 * Bearer: the session token.
 */
export async function GET(request: NextRequest, context: RouteContext) {
  const requestId = requestIdFrom(request);
  try {
    const { id } = await context.params;
    const params = request.nextUrl.searchParams;
    const ack = params
      .getAll("ack")
      .flatMap((value) => value.split(","))
      .map((value) => value.trim())
      .filter(Boolean);
    const result = await pullRaviSessionInbox(
      id,
      request.headers.get("authorization"),
      { ack, spec: params.get("spec") === "1" },
      raviCallbackDepsFromEnv(),
    );
    return cliSuccess(result, { headers: { "cache-control": "no-store" } });
  } catch (error) {
    return cliFailure(error, requestId);
  }
}

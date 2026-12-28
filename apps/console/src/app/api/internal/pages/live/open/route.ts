import { NextResponse } from "next/server";
import { randomUUID } from "node:crypto";

import { ConsoleApiError } from "@/server/console/api-error";
import { openPagesLiveView, pagesConnectorExecErrorBody } from "@/server/console/pages/connectors/host";
import { authorizePagesResolveRequest, getPagesResolveControlToken } from "@/server/console/pages/resolve";
import { isRateLimited, rateLimitKey } from "@/server/security/rate-limit";

export const runtime = "nodejs";

type OpenBody = {
  host?: unknown;
  origin?: unknown;
  pagesSession?: unknown;
  viewId?: unknown;
};

/**
 * The Pages Worker asks, before it opens a live socket, whether this Pages session may listen for changes on this
 * view. The answer is `ravi.bases.views.version`'s admission plus the view load for the same caller, and it carries the
 * base to subscribe to and the session's expiry. Same envelope as `connectors/exec`: Pages control token, JSON body.
 */
export async function POST(request: Request) {
  const requestId = request.headers.get("x-request-id") ?? randomUUID();
  const token = getPagesResolveControlToken();
  if (!token) {
    console.error("Ravi Pages live open endpoint is missing RAVI_PAGES_CONTROL_TOKEN", { requestId });
    return NextResponse.json({ error: "connector_unavailable" }, { status: 503, headers: noStoreHeaders(requestId) });
  }
  if (!authorizePagesResolveRequest(request, token)) {
    if (isRateLimited({ key: rateLimitKey(request, "pages-live-unauthorized"), limit: 30, windowMs: 60_000 })) {
      return NextResponse.json({ error: "connector_rate_limited" }, { status: 429, headers: noStoreHeaders(requestId) });
    }
    return NextResponse.json({ error: "connector_unauthorized" }, { status: 401, headers: noStoreHeaders(requestId) });
  }

  let body: OpenBody;
  try {
    const parsed: unknown = await request.json();
    // `null`, a number, a string or an array is valid JSON but not a body: the same 400 as an unreadable one.
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("payload_invalid");
    body = parsed as OpenBody;
  } catch {
    return NextResponse.json({ error: "payload_invalid" }, { status: 400, headers: noStoreHeaders(requestId) });
  }
  const host = typeof body.host === "string" ? body.host.trim() : "";
  if (!host) return NextResponse.json({ error: "payload_invalid" }, { status: 400, headers: noStoreHeaders(requestId) });

  try {
    const result = await openPagesLiveView({
      host,
      origin: typeof body.origin === "string" ? body.origin : null,
      pagesSession: typeof body.pagesSession === "string" ? body.pagesSession : null,
      requestId,
      viewId: body.viewId,
    });
    return NextResponse.json({ ok: true, ...result }, { headers: noStoreHeaders(requestId) });
  } catch (error) {
    if (error instanceof ConsoleApiError) {
      return NextResponse.json(pagesConnectorExecErrorBody(error), { status: error.status, headers: noStoreHeaders(requestId) });
    }
    console.error("Ravi Pages live open request failed", { error, requestId });
    return NextResponse.json({ error: "connector_unavailable" }, { status: 503, headers: noStoreHeaders(requestId) });
  }
}

function noStoreHeaders(requestId: string) {
  return { "cache-control": "private, no-store", "x-request-id": requestId };
}

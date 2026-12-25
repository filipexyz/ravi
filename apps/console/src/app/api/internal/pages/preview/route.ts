import { NextResponse } from "next/server";
import { randomUUID } from "node:crypto";

import { findPublicPagePreview } from "@/server/console/pages/preview";
import { authorizePagesResolveRequest, getPagesResolveControlToken } from "@/server/console/pages/resolve";
import { isRateLimited, rateLimitKey } from "@/server/security/rate-limit";

/**
 * The Pages Worker asks which screenshot is a public page's link preview
 * (`/_ravi/preview/<routeId>/<artifactVersionId>.jpg` on the page's host).
 * `404` when the page isn't public there now or has no screenshot taken
 * without a sign-in.
 */
export async function POST(request: Request) {
  const requestId = request.headers.get("x-request-id") ?? randomUUID();
  const token = getPagesResolveControlToken();
  if (!token) {
    console.error("Ravi Pages preview endpoint is missing RAVI_PAGES_CONTROL_TOKEN", { requestId });
    return NextResponse.json(
      { status: "error", error: "control_token_not_configured" },
      { status: 503, headers: noStoreHeaders(requestId) },
    );
  }

  if (!authorizePagesResolveRequest(request, token)) {
    if (isRateLimited({ key: rateLimitKey(request, "pages-preview-unauthorized"), limit: 30, windowMs: 60_000 })) {
      return NextResponse.json(
        { status: "error", error: "rate_limited" },
        { status: 429, headers: noStoreHeaders(requestId) },
      );
    }
    return NextResponse.json(
      { status: "error", error: "unauthorized" },
      { status: 401, headers: noStoreHeaders(requestId) },
    );
  }

  let body: Record<string, unknown>;
  try {
    const parsed: unknown = await request.json();
    body = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return NextResponse.json(
      { status: "error", error: "invalid_json" },
      { status: 400, headers: noStoreHeaders(requestId) },
    );
  }

  try {
    const capture = await findPublicPagePreview({ input: body });
    if (!capture) {
      return NextResponse.json({ status: "not_found" }, { status: 404, headers: noStoreHeaders(requestId) });
    }
    return NextResponse.json({ status: "ok", capture }, { headers: noStoreHeaders(requestId) });
  } catch (error) {
    console.error("Ravi Pages preview lookup failed", { error, requestId });
    return NextResponse.json(
      { status: "error", error: "preview_lookup_failed" },
      { status: 503, headers: noStoreHeaders(requestId) },
    );
  }
}

function noStoreHeaders(requestId: string) {
  return {
    "cache-control": "no-store",
    "x-request-id": requestId,
  };
}

import { createHash, randomUUID } from "node:crypto";

import { authorizePagesResolveRequest, getPagesResolveControlToken } from "@/server/console/pages/resolve";
import { remoteSalasRoomsFor } from "@/server/console/salas/remote/client";
import { connectSalasMedia, SALAS_CONNECT_LIMITS } from "@/server/console/salas/remote/connect";
import { isRateLimited, rateLimitKey } from "@/server/security/rate-limit";

// The Pages worker forwards the Page's media connect here (`/_ravi/salas/connect`), with the control token.
export async function POST(request: Request) {
  const requestId = request.headers.get("x-request-id")?.slice(0, 128) || randomUUID();
  const headers = { "cache-control": "private, no-store", "x-request-id": requestId };
  const token = getPagesResolveControlToken();
  if (!token) return new Response(null, { status: 503, headers });
  if (!authorizePagesResolveRequest(request, token)) {
    const limited = isRateLimited({ key: rateLimitKey(request, "salas-connect-unauthorized"), limit: 30, windowMs: 60_000 });
    return new Response(null, { status: limited ? 429 : 401, headers });
  }
  let payload: { host?: unknown; origin?: unknown; pagesSession?: unknown; body?: unknown };
  try {
    payload = await request.json();
  } catch {
    return new Response(null, { status: 400, headers });
  }
  const text = (v: unknown) => (typeof v === "string" ? v : "");
  const host = text(payload.host).trim().toLowerCase();
  const pagesSession = text(payload.pagesSession);
  // Off unless this Pages host is listed in RAVI_SALAS_ROOM_HOST_SITES.
  const rooms = remoteSalasRoomsFor(host);
  if (!rooms) return new Response(null, { status: 503, headers });
  const viewer = createHash("sha256").update(pagesSession).digest("base64url");
  const { session, site, windowMs } = SALAS_CONNECT_LIMITS;
  if (isRateLimited({ key: `salas-connect:${host}:${viewer}`, limit: session, windowMs }) ||
      isRateLimited({ key: `salas-connect:${host}`, limit: site, windowMs })) {
    return new Response(null, { status: 429, headers });
  }
  const result = await connectSalasMedia(rooms, {
    host, origin: text(payload.origin), pagesSession, requestId,
  }, payload.body);
  if (result.status !== 200) return new Response(null, { status: result.status, headers });
  return Response.json(result.ticket, { headers });
}

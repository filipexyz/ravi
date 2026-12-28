import type { NextRequest } from "next/server";

// The two request helpers the root router and the routes modules contribute to it share. A route file of Next can only export HTTP
// methods, so they live here and not in `route.ts`.

export function withIdempotencyHeader(body: unknown, request: NextRequest) {
  const idempotencyKey = request.headers.get("idempotency-key");
  if (!idempotencyKey || !body || typeof body !== "object" || Array.isArray(body)) return body;
  const record = body as Record<string, unknown>;
  if (record.idempotencyKey !== undefined) return body;
  return { ...record, idempotencyKey };
}

export function queryInteger(request: NextRequest, name: string, fallback: number) {
  const raw = request.nextUrl.searchParams.get(name);
  if (raw === null) return fallback;
  const parsed = Number(raw);
  return Number.isInteger(parsed) ? parsed : fallback;
}

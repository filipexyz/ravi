import { type NextRequest, NextResponse } from "next/server";

import { cliFailure, requestIdFrom } from "@/server/cli/http";
import { readAuthorityDocument } from "@/server/console/authority/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/cli/authority/document
 *
 * The signed authority document of the caller's installation (spec console/authority): who may act there and with
 * which Ravi actions. Daemons poll it every 30 seconds with `If-None-Match`; `304` when nothing changed. The body is the
 * compact JWS; the daemon verifies it against `/api/cli/authority/jwks` and decides from it.
 */
export async function GET(request: NextRequest) {
  const requestId = requestIdFrom(request);
  try {
    const document = await readAuthorityDocument(request, requestId);
    const headers = {
      ETag: document.etag,
      "Cache-Control": "no-store",
      "X-Ravi-Authority-Version": String(document.version),
      "X-Ravi-Authority-Epoch": String(document.epoch),
      "X-Ravi-Authority-Expires-At": document.expiresAt.toISOString(),
      ...(document.fromMemory ? { "X-Ravi-Authority-Source": "memory" } : {}),
    };
    if (request.headers.get("if-none-match") === document.etag) {
      return new NextResponse(null, { status: 304, headers });
    }
    return NextResponse.json(
      {
        document: document.jws,
        version: document.version,
        epoch: document.epoch,
        kid: document.kid,
        expiresAt: document.expiresAt.toISOString(),
      },
      { headers },
    );
  } catch (error) {
    return cliFailure(error, requestId);
  }
}

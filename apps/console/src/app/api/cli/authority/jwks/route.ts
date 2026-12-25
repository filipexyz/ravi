import { NextResponse } from "next/server";

import { authorityJwks, loadAuthorityKeys } from "@/server/console/authority/keys";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/cli/authority/jwks
 *
 * The public keys daemons verify authority documents with: the signing key and, during a rotation, the next one.
 * Public: it holds no secret. With no key configured it answers 503 and is never cached, so a key configured later is
 * seen at once.
 */
export async function GET() {
  try {
    const jwks = await authorityJwks(loadAuthorityKeys());
    if (jwks.keys.length === 0) {
      return NextResponse.json({ error: "authority_not_configured" }, { status: 503, headers: { "Cache-Control": "no-store" } });
    }
    return NextResponse.json(jwks, { headers: { "Cache-Control": "public, max-age=300" } });
  } catch {
    return NextResponse.json({ error: "authority_keys_invalid" }, { status: 503, headers: { "Cache-Control": "no-store" } });
  }
}

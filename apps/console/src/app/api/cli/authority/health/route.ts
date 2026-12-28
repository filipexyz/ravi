import { sql } from "drizzle-orm";
import { NextResponse } from "next/server";

import { loadAuthorityKeys } from "@/server/console/authority/keys";
import { db } from "@/server/db";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/cli/authority/health
 *
 * Whether this Console can issue authority documents: a valid signing key and a readable database. `503` when it
 * cannot. Public and secret-free: the key ids only. Daemons read it when the document stops arriving; operators and
 * the standalone host can probe it.
 */
export async function GET() {
  let signing: { configured: boolean; kid: string | null; published: string[]; error?: string };
  try {
    const keys = loadAuthorityKeys();
    signing = { configured: keys.active !== null, kid: keys.active?.kid ?? null, published: keys.published.map((key) => key.kid) };
  } catch {
    signing = { configured: false, kid: null, published: [], error: "invalid_key" };
  }
  let database: "ok" | "unavailable" = "ok";
  try {
    await db.execute(sql`select 1`);
  } catch {
    database = "unavailable";
  }
  const ok = signing.configured && database === "ok";
  return NextResponse.json({ ok, signing, database }, { status: ok ? 200 : 503, headers: { "Cache-Control": "no-store" } });
}

import { NextResponse } from "next/server";

import { ConsoleApiError } from "@/server/console/api-error";
import { relayUpload, UPLOAD_RELAY_MAX_BYTES } from "@/server/console/pages/mcp-upload-link";

export const runtime = "nodejs";
export const maxDuration = 60;

const NO_STORE = { "cache-control": "no-store", "referrer-policy": "no-referrer" };

/** Stores one file of an MCP `ravi.pages.ship` preview through the Console; the signed link is the credential. */
export async function PUT(request: Request, { params }: { params: Promise<{ token: string; path: string[] }> }) {
  const { token, path } = await params;
  try {
    const declared = Number(request.headers.get("content-length") ?? "0");
    if (declared > UPLOAD_RELAY_MAX_BYTES) throw new ConsoleApiError(413, { error: "upload_too_large_for_relay" });
    const body = new Uint8Array(await request.arrayBuffer());
    const stored = await relayUpload(token, path.map(decodeURIComponent).join("/"), body);
    return NextResponse.json(stored, { headers: NO_STORE });
  } catch (error) {
    if (error instanceof ConsoleApiError) {
      return NextResponse.json(error.payload, { status: error.status, headers: NO_STORE });
    }
    console.error("Pages upload relay failed");
    return NextResponse.json({ error: "upload_link_unavailable" }, { status: 503, headers: NO_STORE });
  }
}

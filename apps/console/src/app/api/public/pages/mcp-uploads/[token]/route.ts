import { NextResponse } from "next/server";

import { ConsoleApiError } from "@/server/console/api-error";
import { resolveUploadLink, uploadLinkUrl } from "@/server/console/pages/mcp-upload-link";

export const runtime = "nodejs";

const NO_STORE = { "cache-control": "no-store", "referrer-policy": "no-referrer" };

/** The PUT URLs of an MCP `ravi.pages.ship` preview's upload session; the signed link is the credential. */
export async function GET(_request: Request, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  try {
    return NextResponse.json(await resolveUploadLink(token, { relayBase: uploadLinkUrl(token) }), { headers: NO_STORE });
  } catch (error) {
    if (error instanceof ConsoleApiError) {
      return NextResponse.json(error.payload, { status: error.status, headers: NO_STORE });
    }
    console.error("Pages upload link failed");
    return NextResponse.json({ error: "upload_link_unavailable" }, { status: 503, headers: NO_STORE });
  }
}

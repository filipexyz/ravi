import { handleConsoleTasksCancelRequest } from "@/server/mcp/console-tools";

export const runtime = "nodejs";

/** Worker -> Console (HMAC): cancels a working task; a cloud run behind it keeps going. */
export async function POST(request: Request) {
  return handleConsoleTasksCancelRequest(request);
}

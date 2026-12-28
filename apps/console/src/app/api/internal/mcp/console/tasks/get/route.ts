import { handleConsoleTasksGetRequest } from "@/server/mcp/console-tools";

export const runtime = "nodejs";

/** Worker -> Console (HMAC): a 2026-07-28 task of this person, bridge and OAuth client, as it is now. */
export async function POST(request: Request) {
  return handleConsoleTasksGetRequest(request);
}

import { handleConsoleToolsCallRequest } from "@/server/mcp/console-tools";

export const runtime = "nodejs";
// A confirmed call that becomes a background task runs after the answer (`after()`), under a 300-second lease.
export const maxDuration = 300;

/** Worker -> Console (HMAC): run one Console operation as the person; writes return a preview first. */
export async function POST(request: Request) {
  return handleConsoleToolsCallRequest(request);
}

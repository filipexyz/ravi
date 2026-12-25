import { handleConsoleTasksUpdateRequest } from "@/server/mcp/console-tools";

export const runtime = "nodejs";

/** Worker -> Console (HMAC): acknowledges a task update; no task asks for input. */
export async function POST(request: Request) {
  return handleConsoleTasksUpdateRequest(request);
}

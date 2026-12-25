import { handleConsoleSkillsReadRequest } from "@/server/mcp/console-skills";

export const runtime = "nodejs";

/** Worker -> Console (HMAC): one file of a Library skill this person's MCP client receives, as stored. */
export async function POST(request: Request) {
  return handleConsoleSkillsReadRequest(request);
}

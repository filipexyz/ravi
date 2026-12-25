import { handleConsoleSkillsListRequest } from "@/server/mcp/console-skills";

export const runtime = "nodejs";

/** Worker -> Console (HMAC): a page of the Library skills this person's MCP client receives (2026-07-28 skills extension). */
export async function POST(request: Request) {
  return handleConsoleSkillsListRequest(request);
}

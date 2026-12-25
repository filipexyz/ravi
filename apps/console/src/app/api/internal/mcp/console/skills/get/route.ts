import { handleConsoleSkillsGetRequest } from "@/server/mcp/console-skills";

export const runtime = "nodejs";

/** Worker -> Console (HMAC): one Library skill entry by its SKILL.md address, for this person. */
export async function POST(request: Request) {
  return handleConsoleSkillsGetRequest(request);
}

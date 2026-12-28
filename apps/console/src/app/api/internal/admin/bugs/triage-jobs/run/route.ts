import { handleBugTriageTickHttp } from "@/server/console/bug-triage-tick";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export function GET(request: Request) {
  return handleBugTriageTickHttp(request);
}

export function POST(request: Request) {
  return handleBugTriageTickHttp(request);
}

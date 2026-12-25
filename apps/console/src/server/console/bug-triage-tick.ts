import { timingSafeEqual } from "node:crypto";
import { z } from "zod";

import { adminErrorResponse, adminJson, adminRequestId, gateAdminRequest } from "@/server/admin/http";
import { runBugTriageJobs } from "@/server/console/bug-triage-jobs";
import { isRateLimited, rateLimitKey } from "@/server/security/rate-limit";

// One model call fits the function budget. Larger batches use the CLI worker.
const bodySchema = z.object({ limit: z.literal(1).optional() });

export async function handleBugTriageTickHttp(request: Request, deps: {
  cronSecret?: () => string | undefined;
  run?: typeof runBugTriageJobs;
} = {}): Promise<Response> {
  let requestId: string;
  if (request.method === "GET") {
    requestId = adminRequestId(request);
    const secret = (deps.cronSecret ?? (() => process.env.CRON_SECRET))()?.trim();
    if (!secret) {
      console.error("bug_triage_cron_secret_missing", { requestId });
      return adminJson({ status: "error", code: "cron_secret_not_configured", requestId }, 503, requestId);
    }
    if (!bearerMatches(request, secret)) {
      if (isRateLimited({ key: rateLimitKey(request, "bug-triage-tick"), limit: 10, windowMs: 60_000 })) {
        return adminJson({ status: "error", code: "rate_limited", requestId }, 429, requestId);
      }
      return adminJson({ status: "error", code: "unauthorized", requestId }, 401, requestId);
    }
  } else if (request.method === "POST") {
    const gate = gateAdminRequest(request, {
      rateLimitName: "admin-bugs-triage-jobs-run-unauthorized",
      missingTokenLog: "Admin bug triage worker endpoint missing RAVI_ADMIN_TOKEN",
    });
    if (!gate.ok) return gate.response;
    requestId = gate.requestId;

    let body: unknown = {};
    const text = await request.text();
    if (text.trim()) {
      try {
        body = JSON.parse(text);
      } catch {
        return adminJson({ status: "error", code: "invalid_json", requestId }, 400, requestId);
      }
    }
    if (!bodySchema.safeParse(body).success) {
      return adminJson({ status: "error", code: "validation_failed", requestId }, 400, requestId);
    }
  } else {
    requestId = adminRequestId(request);
    return adminJson({ status: "error", code: "method_not_allowed", requestId }, 405, requestId);
  }

  try {
    const result = await (deps.run ?? runBugTriageJobs)({ limit: 1 });
    console.info("bug_triage_tick_completed", { requestId, ...result });
    return adminJson({ status: "ok", requestId, result }, 200, requestId);
  } catch (error) {
    return adminErrorResponse(error, requestId, "triage_jobs_run_failed");
  }
}

function bearerMatches(request: Request, secret: string): boolean {
  const bearer = request.headers.get("authorization")?.match(/^Bearer\s+(.+)$/i)?.[1]?.trim();
  if (!bearer) return false;
  const given = Buffer.from(bearer);
  const expected = Buffer.from(secret);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

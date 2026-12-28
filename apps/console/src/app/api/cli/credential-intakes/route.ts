/**
 * POST /api/cli/credential-intakes
 *
 * An installation opens a one-time credential request for one person of its
 * organization. Answers the page `/credential/<token>` that person opens.
 */

import { type NextRequest } from "next/server";

import { authenticateCliRequest } from "@/server/cli/auth";
import { cliFailure, cliSuccess, readJsonBody, requestIdFrom } from "@/server/cli/http";
import { createCredentialIntake } from "@/server/credentials/intakes";

export const runtime = "nodejs";

export async function POST(request: NextRequest) {
  const requestId = requestIdFrom(request);
  try {
    const auth = await authenticateCliRequest(request, requestId, { actor: "executor" });
    const result = await createCredentialIntake({ auth, body: await readJsonBody(request, requestId, { maxBytes: 8 * 1024 }) });
    return cliSuccess(result, { status: 201, headers: { "cache-control": "no-store", "x-request-id": requestId } });
  } catch (error) {
    return cliFailure(error, requestId);
  }
}

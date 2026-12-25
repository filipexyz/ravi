/**
 * GET /api/cli/credential-intakes/<requestId>
 *
 * The installation that opened the request reads its state and, once, the
 * envelope the browser encrypted. The envelope is erased in the same step.
 */

import { type NextRequest } from "next/server";

import { authenticateCliRequest } from "@/server/cli/auth";
import { cliFailure, cliSuccess, requestIdFrom } from "@/server/cli/http";
import { takeCredentialIntake } from "@/server/credentials/intakes";

export const runtime = "nodejs";

export async function GET(request: NextRequest, context: { params: Promise<{ requestId: string }> }) {
  const requestId = requestIdFrom(request);
  try {
    const auth = await authenticateCliRequest(request, requestId, { actor: "executor" });
    const { requestId: intakeId } = await context.params;
    const result = await takeCredentialIntake({ auth, requestId: intakeId });
    return cliSuccess(result, { headers: { "cache-control": "no-store", "x-request-id": requestId } });
  } catch (error) {
    return cliFailure(error, requestId);
  }
}

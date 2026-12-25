/**
 * POST /api/cli/credential-intakes/<requestId>/complete
 *
 * The installation reports whether it stored the value. No value or receipt
 * is sent; the page shows only the outcome.
 */

import { type NextRequest } from "next/server";

import { authenticateCliRequest } from "@/server/cli/auth";
import { cliFailure, cliSuccess, readJsonBody, requestIdFrom } from "@/server/cli/http";
import { completeCredentialIntake } from "@/server/credentials/intakes";

export const runtime = "nodejs";

export async function POST(request: NextRequest, context: { params: Promise<{ requestId: string }> }) {
  const requestId = requestIdFrom(request);
  try {
    const auth = await authenticateCliRequest(request, requestId, { actor: "executor" });
    const { requestId: intakeId } = await context.params;
    const result = await completeCredentialIntake({
      auth,
      requestId: intakeId,
      body: await readJsonBody(request, requestId, { maxBytes: 1024 }),
    });
    return cliSuccess(result, { headers: { "cache-control": "no-store", "x-request-id": requestId } });
  } catch (error) {
    return cliFailure(error, requestId);
  }
}

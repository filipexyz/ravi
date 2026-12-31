import { type NextRequest } from "next/server";
import { z } from "zod";

import { authenticateCliRequest } from "@/server/cli/auth";
import { cliApiError } from "@/server/cli/errors";
import { cliFailure, cliNoContent, readJsonBody, requestIdFrom } from "@/server/cli/http";
import { ANSWER_MAX_ENVELOPE, recordGatewayAnswer } from "@/server/console/installation-gateway";
import { asCliGatewayError } from "@/server/console/installation-gateway-http";

export const runtime = "nodejs";

const answerSchema = z
  .object({
    id: z.string().uuid(),
    status: z.number().int().min(100).max(599),
    body: z.string(),
  })
  .strict();

/** POST /api/cli/installations/gateway/answer: the installation returns the answer to a call it was delivered. */
export async function POST(request: NextRequest) {
  const requestId = requestIdFrom(request);
  try {
    const auth = await authenticateCliRequest(request, requestId, { actor: "executor" });
    const parsed = answerSchema.safeParse(
      await readJsonBody(request, requestId, { maxBytes: ANSWER_MAX_ENVELOPE }),
    );
    if (!parsed.success) throw cliApiError(400, "PAYLOAD_INVALID");
    await recordGatewayAnswer({
      organizationId: auth.organization.id,
      localInstallationId: auth.localInstallation.id,
      callId: parsed.data.id,
      status: parsed.data.status,
      body: parsed.data.body,
    });
    return cliNoContent();
  } catch (error) {
    return cliFailure(asCliGatewayError(error), requestId);
  }
}

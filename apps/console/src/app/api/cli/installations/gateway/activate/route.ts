import { type NextRequest } from "next/server";
import { z } from "zod";

import { authenticateCliRequest } from "@/server/cli/auth";
import { cliApiError } from "@/server/cli/errors";
import { cliFailure, cliSuccess, readJsonBody, requestIdFrom } from "@/server/cli/http";
import { activateGatewayControl, GENERATION_MAX } from "@/server/console/installation-gateway";
import { asCliGatewayError } from "@/server/console/installation-gateway-http";

export const runtime = "nodejs";

const activateSchema = z
  .object({ control: z.string().min(1).max(200), expected: z.number().int().min(0).max(GENERATION_MAX - 1) })
  .strict();

/**
 * POST /api/cli/installations/gateway/activate: `ravi console control on` activates the next generation, from the one it
 * read (`expected`). 200 with the new generation; the same request repeated after it succeeded returns the same one.
 * 409 `CONTROL_SUPERSEDED` when another activation won meanwhile: nothing is written, and the caller does not retry with
 * a new expectation on its own.
 */
export async function POST(request: NextRequest) {
  const requestId = requestIdFrom(request);
  try {
    const auth = await authenticateCliRequest(request, requestId, { actor: "executor" });
    const parsed = activateSchema.safeParse(await readJsonBody(request, requestId, { maxBytes: 1024 }));
    if (!parsed.success) throw cliApiError(400, "PAYLOAD_INVALID");
    return cliSuccess(
      await activateGatewayControl({
        organizationId: auth.organization.id,
        localInstallationId: auth.localInstallation.id,
        controlId: parsed.data.control,
        expected: parsed.data.expected,
      }),
    );
  } catch (error) {
    return cliFailure(asCliGatewayError(error), requestId);
  }
}

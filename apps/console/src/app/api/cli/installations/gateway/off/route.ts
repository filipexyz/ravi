import { type NextRequest } from "next/server";
import { z } from "zod";

import { authenticateCliRequest } from "@/server/cli/auth";
import { cliApiError } from "@/server/cli/errors";
import { cliFailure, cliNoContent, readJsonBody, requestIdFrom } from "@/server/cli/http";
import { endGatewayControl, GENERATION_MAX } from "@/server/console/installation-gateway";
import { asCliGatewayError } from "@/server/console/installation-gateway-http";

export const runtime = "nodejs";

const offSchema = z
  .object({ control: z.string().min(1).max(200), generation: z.number().int().min(1).max(GENERATION_MAX) })
  .strict();

/**
 * POST /api/cli/installations/gateway/off: the installation's own login tells the Console its owner turned control off,
 * naming the exact generation it held. That generation ends now (no more calls, queued ones expire, delivered ones end as
 * unknown). An older or already ended generation is a no-op (204); a newer one, or another control id, is refused (409).
 */
export async function POST(request: NextRequest) {
  const requestId = requestIdFrom(request);
  try {
    const auth = await authenticateCliRequest(request, requestId, { actor: "executor" });
    const parsed = offSchema.safeParse(await readJsonBody(request, requestId, { maxBytes: 1024 }));
    if (!parsed.success) throw cliApiError(400, "PAYLOAD_INVALID");
    await endGatewayControl({
      organizationId: auth.organization.id,
      localInstallationId: auth.localInstallation.id,
      controlId: parsed.data.control,
      generation: parsed.data.generation,
    });
    return cliNoContent();
  } catch (error) {
    return cliFailure(asCliGatewayError(error), requestId);
  }
}

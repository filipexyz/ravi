import { type NextRequest } from "next/server";
import { z } from "zod";

import { authenticateCliRequest } from "@/server/cli/auth";
import { cliApiError } from "@/server/cli/errors";
import { cliFailure, cliNoContent, readJsonBody, requestIdFrom } from "@/server/cli/http";
import { endGatewayControl } from "@/server/console/installation-gateway";
import { asCliGatewayError } from "@/server/console/installation-gateway-http";

export const runtime = "nodejs";

const offSchema = z.object({ control: z.string().min(1).max(200) }).strict();

/**
 * POST /api/cli/installations/gateway/off: the installation's own login tells the Console its owner turned control off.
 * Calls for that control stop now: the link goes, queued calls expire, delivered ones end as unknown.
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
    });
    return cliNoContent();
  } catch (error) {
    return cliFailure(asCliGatewayError(error), requestId);
  }
}

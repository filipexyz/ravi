import { type NextRequest } from "next/server";

import { authenticateCliRequest } from "@/server/cli/auth";
import { cliFailure, cliSuccess, requestIdFrom } from "@/server/cli/http";
import { readGatewayGeneration } from "@/server/console/installation-gateway";
import { asCliGatewayError } from "@/server/console/installation-gateway-http";

export const runtime = "nodejs";

/**
 * GET /api/cli/installations/gateway/state: the installation's current control generation (0 when never activated),
 * what `ravi console control on` expects to move past.
 */
export async function GET(request: NextRequest) {
  const requestId = requestIdFrom(request);
  try {
    const auth = await authenticateCliRequest(request, requestId, { actor: "executor" });
    return cliSuccess(
      await readGatewayGeneration({
        organizationId: auth.organization.id,
        localInstallationId: auth.localInstallation.id,
      }),
    );
  } catch (error) {
    return cliFailure(asCliGatewayError(error), requestId);
  }
}

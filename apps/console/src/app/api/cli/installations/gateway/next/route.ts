import { type NextRequest } from "next/server";

import { authenticateCliRequest } from "@/server/cli/auth";
import { cliApiError } from "@/server/cli/errors";
import { cliFailure, cliNoContent, cliSuccess, requestIdFrom } from "@/server/cli/http";
import { NEXT_WAIT_MAX_SECONDS, takeNextGatewayCall } from "@/server/console/installation-gateway";
import { asCliGatewayError } from "@/server/console/installation-gateway-http";

export const runtime = "nodejs";

const POLL_INTERVAL_MS = 1_000;

/**
 * GET /api/cli/installations/gateway/next?control=<id>&wait=<s>
 *
 * The installation's own login (`ravi login`) waits for the next Console control call queued for it and for the control
 * id it names. 204 when none arrived within the wait. Only an installation with control on ever calls this.
 */
export async function GET(request: NextRequest) {
  const requestId = requestIdFrom(request);
  try {
    const auth = await authenticateCliRequest(request, requestId, { actor: "executor" });
    const url = new URL(request.url);
    const controlId = url.searchParams.get("control") ?? "";
    if (controlId.length < 1 || controlId.length > 200) throw cliApiError(400, "PAYLOAD_INVALID", "control is required.");
    const wait = Math.min(Math.max(Number(url.searchParams.get("wait") ?? 0) || 0, 0), NEXT_WAIT_MAX_SECONDS);
    const deadline = Date.now() + wait * 1000;
    while (true) {
      if (request.signal.aborted) return cliNoContent();
      const call = await takeNextGatewayCall({
        organizationId: auth.organization.id,
        localInstallationId: auth.localInstallation.id,
        controlId,
      });
      // This control was ended or replaced: the wait stops, and the link stays as the newer state left it.
      if (call === "ended") return cliNoContent();
      if (call) return cliSuccess(call);
      if (Date.now() + POLL_INTERVAL_MS > deadline) return cliNoContent();
      await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
    }
  } catch (error) {
    return cliFailure(asCliGatewayError(error), requestId);
  }
}

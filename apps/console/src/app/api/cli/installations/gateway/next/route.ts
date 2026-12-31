import { type NextRequest } from "next/server";

import { authenticateCliRequest } from "@/server/cli/auth";
import { cliApiError } from "@/server/cli/errors";
import { cliFailure, cliNoContent, cliSuccess, requestIdFrom } from "@/server/cli/http";
import { NEXT_WAIT_MAX_SECONDS, takeNextGatewayCall } from "@/server/console/installation-gateway";
import { asCliGatewayError, parseGenerationParam, singleParam } from "@/server/console/installation-gateway-http";

export const runtime = "nodejs";

const POLL_INTERVAL_MS = 1_000;

/**
 * GET /api/cli/installations/gateway/next?control=<id>&generation=<g>&wait=<s>
 *
 * The installation's own login (`ravi login`) waits for the next Console control call of the generation it holds. 204
 * when none arrived within the wait; 410 `CONTROL_ENDED` when that generation was replaced or ended (the relay stops it,
 * and never asks again for it); 409 when the pair was never activated. A poll never creates a generation.
 */
export async function GET(request: NextRequest) {
  const requestId = requestIdFrom(request);
  try {
    const auth = await authenticateCliRequest(request, requestId, { actor: "executor" });
    const url = new URL(request.url);
    const controlId = singleParam(url, "control");
    if (controlId === null || controlId.length < 1 || controlId.length > 200)
      throw cliApiError(400, "PAYLOAD_INVALID", "control is required, once.");
    const generation = parseGenerationParam(url);
    const wait = Math.min(Math.max(Number(url.searchParams.get("wait") ?? 0) || 0, 0), NEXT_WAIT_MAX_SECONDS);
    const deadline = Date.now() + wait * 1000;
    while (true) {
      if (request.signal.aborted) return cliNoContent();
      const call = await takeNextGatewayCall({
        organizationId: auth.organization.id,
        localInstallationId: auth.localInstallation.id,
        controlId,
        generation,
      });
      // The generation was replaced or ended: the relay stops this one; nothing was written.
      if (call === "ended") throw cliApiError(410, "CONTROL_ENDED");
      if (call) return cliSuccess(call);
      if (Date.now() + POLL_INTERVAL_MS > deadline) return cliNoContent();
      await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
    }
  } catch (error) {
    return cliFailure(asCliGatewayError(error), requestId);
  }
}

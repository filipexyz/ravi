import { type NextRequest } from "next/server";

import { cliApiError } from "@/server/cli/errors";
import { cliFailure, cliNoContent, requestIdFrom } from "@/server/cli/http";
import { CLOUD_WEBHOOK_MAX_BODY_BYTES, handleCloudWebhookDelivery } from "@/server/console/cloud-agents/webhooks";
import { isRateLimited } from "@/server/security/rate-limit";

// Provider -> Console webhook of an organization's cloud runs. Public (no
// session): the path token finds the organization and the provider's signature
// is verified with the secret its admin stored. A verified delivery always gets
// 204 at once; the run syncs after the response.

type RouteContext = {
  params: Promise<{ token: string }>;
};

export const runtime = "nodejs";
// The run's sync runs after the response, within this budget.
export const maxDuration = 120;

/** Deliveries per minute one organization's webhook takes. */
const PER_TOKEN_LIMIT = 600;

export async function POST(request: NextRequest, context: RouteContext) {
  const requestId = requestIdFrom(request);
  const { token } = await context.params;

  try {
    if (isRateLimited({ key: `cloud-agents-webhook:${token.slice(0, 64)}`, limit: PER_TOKEN_LIMIT, windowMs: 60_000 })) {
      throw cliApiError(429, "RATE_LIMITED", "Too many webhook deliveries; retry later.");
    }
    const declared = Number(request.headers.get("content-length") ?? "0");
    if (declared > CLOUD_WEBHOOK_MAX_BODY_BYTES) throw cliApiError(413, "PAYLOAD_INVALID", "Webhook body is too large.");
    const rawBody = await request.text();
    if (Buffer.byteLength(rawBody, "utf8") > CLOUD_WEBHOOK_MAX_BODY_BYTES) throw cliApiError(413, "PAYLOAD_INVALID", "Webhook body is too large.");
    const headers: Record<string, string> = {};
    request.headers.forEach((value, name) => {
      headers[name.toLowerCase()] = value;
    });
    await handleCloudWebhookDelivery({ token, rawBody, headers, requestId });
    return withNoStore(cliNoContent());
  } catch (error) {
    return withNoStore(cliFailure(error, requestId));
  }
}

function withNoStore(response: Response) {
  response.headers.set("cache-control", "no-store");
  return response;
}

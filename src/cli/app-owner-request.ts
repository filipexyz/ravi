/**
 * A command that changes app authority, called from a turn: it neither runs nor
 * is refused. It records the exact plan and asks the installation owner on the
 * channel where they are; the owner's approval applies it (spec
 * permissions/break-glass, "The owner approves app install and trust").
 */
import { z } from "zod";
import { AppRequestPlanError } from "../apps/owner-request.js";
import { GrantRequestError, previewGrantRequest, requestGrant } from "../permissions/grant-requests/service.js";
import type { AppAllowGrantPlan, AppInstallGrantPlan, AppTrustGrantPlan } from "../permissions/grant-requests/types.js";
import {
  CONTRACT_EXIT_POLICY,
  CONTRACT_EXIT_USAGE,
  contractDryRun,
  contractFail,
  errorDiagnostic,
} from "./agent-contract.js";
import { grantRequester } from "./grant-requester.js";

function printJson(payload: unknown): void {
  console.log(JSON.stringify(payload, null, 2));
}

export const appsOwnerRequestReturnSchema = z.object({
  status: z.literal("pending"),
  requestId: z.string(),
  reused: z.boolean(),
  expiresAt: z.number(),
  profile: z.enum(["app-trust", "app-install", "app-allow"]),
  app: z.string(),
  deliveries: z.array(z.object({ contactId: z.string(), channel: z.string() })),
  hints: z.array(z.string()),
});

export function failAppRequestPlan(op: string, error: AppRequestPlanError, asJson?: boolean): never {
  return contractFail(op, error.code, error.message, {
    asJson,
    exitCode: error.code === "APP_TRUST_NOT_REQUESTED" ? CONTRACT_EXIT_POLICY : CONTRACT_EXIT_USAGE,
    diagnostic: errorDiagnostic(error, { operation: op }),
    details: { suggestedAction: error.suggestedAction },
  });
}

const APP_REQUEST_ERROR_CODES: Record<GrantRequestError["code"], string> = {
  already_held: "APP_REQUEST_ALREADY_HELD",
  recently_rejected: "APP_REQUEST_RECENTLY_REJECTED",
  no_adapter: "APP_APPROVAL_UNAVAILABLE",
  no_eligible_grantor: "APP_APPROVER_UNAVAILABLE",
  undeliverable: "APP_APPROVER_UNREACHABLE",
};

const APP_REQUEST_NEXT_STEP: Record<GrantRequestError["code"], string> = {
  already_held: "Nothing was requested: it is already in place. Use the app.",
  recently_rejected:
    "Nothing was requested. The owner said no; do not ask again until the window ends or something changed, and tell the person who asked.",
  no_adapter:
    "Nothing was requested. No channel that reaches the owner is connected to this runtime; the operator can still run `ravi apps trust|install|allow` from a terminal.",
  no_eligible_grantor:
    "Nothing was requested. The installation needs an owner (a contact tagged permission-owner that holds admin) reachable on a connected channel; the operator can still run `ravi apps trust|install|allow` from a terminal.",
  undeliverable: "Nothing was requested. The owner exists but the message did not go out; retry in a minute.",
};

/** Offer an app plan to the owner (or show the plan without --execute). */
export async function sendAppOwnerRequest(
  op: string,
  plan: AppTrustGrantPlan | AppInstallGrantPlan | AppAllowGrantPlan,
  options: { asJson?: boolean; execute: boolean },
) {
  const mapError = (error: unknown): never => {
    if (!(error instanceof GrantRequestError)) throw error;
    return contractFail(op, APP_REQUEST_ERROR_CODES[error.code], error.message, {
      asJson: options.asJson,
      exitCode: error.code === "undeliverable" ? 1 : CONTRACT_EXIT_POLICY,
      diagnostic: errorDiagnostic(error, { operation: op }),
      details: {
        suggestedAction: APP_REQUEST_NEXT_STEP[error.code],
        retryable: error.code === "undeliverable",
      },
    });
  };
  if (!options.execute) {
    let preview: ReturnType<typeof previewGrantRequest>;
    try {
      preview = previewGrantRequest(plan);
    } catch (error) {
      return mapError(error);
    }
    contractDryRun(
      op,
      {
        ...plan,
        approverMode: "owner",
        approvers: preview.grantors.length,
        channels: [...new Set(preview.grantors.map((grantor) => grantor.channel))],
        effect:
          "The owner is asked on the channel where they can be reached (a card on Slack, a reply 'aprovo' on WhatsApp). Nothing changes unless they approve this exact plan, once, within 10 minutes.",
      },
      { asJson: options.asJson },
    );
  }
  let result: Awaited<ReturnType<typeof requestGrant>>;
  try {
    result = await requestGrant({ plan, requester: grantRequester() });
  } catch (error) {
    return mapError(error);
  }
  const payload = {
    status: "pending" as const,
    requestId: result.request.id,
    reused: result.reused,
    expiresAt: result.request.expiresAt,
    profile: plan.profile,
    app: plan.appId,
    deliveries: result.deliveries.map((delivery) => ({ contactId: delivery.contactId, channel: delivery.channel })),
    hints: [
      `Asked the owner on ${[...new Set(result.deliveries.map((delivery) => delivery.channel))].join(", ")}. Nothing changes until they approve. Check with: ravi permissions request-status ${result.request.id}`,
    ],
  };
  if (options.asJson) printJson(payload);
  else {
    console.log(
      `${payload.reused ? "already pending" : "requested"}: ${plan.profile} for app:${plan.appId}, request ${payload.requestId}`,
    );
    for (const hint of payload.hints) console.log(hint);
  }
  return payload;
}

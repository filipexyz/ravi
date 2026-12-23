import { logRef } from "../channels/log-ref.js";
import { recordRuntimeTraceEvent } from "../session-trace/runtime-trace.js";
import { errorDiagnostic } from "../utils/error-diagnostic.js";
import { logger } from "../utils/logger.js";
import { abandonClaimedRuntimeModelBrokerPlan, type ClaimedRuntimeModelBrokerPlan } from "./model-broker-planning.js";

const log = logger.child("runtime:model-broker");

// Feedback is cleanup. Its failure cannot change which launch failed or
// turn a proven pre-registration refusal into a generic launch exception.
export async function reportAbandonedPlan(claim: ClaimedRuntimeModelBrokerPlan, failureKind: string): Promise<void> {
  try {
    await abandonClaimedRuntimeModelBrokerPlan(claim, failureKind);
  } catch (feedbackError) {
    const diagnostic = errorDiagnostic(feedbackError, { operation: "report abandoned plan" });
    recordRuntimeTraceEvent({
      sessionKey: claim.plan.sessionKey,
      eventGroup: "dispatch",
      eventType: "dispatch.broker_abandonment_failed",
      status: "failed",
      payloadJson: { reason: failureKind, ...diagnostic },
    });
    log.warn("Failed to report abandoned model-broker plan", {
      attemptRef: logRef(claim.plan.lease.attemptId),
      ...diagnostic,
    });
  }
}

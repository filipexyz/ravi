import { notifyCronFailure, resolveCronFailureAlerts } from "./failure-notification.js";
import {
  cronRunNotification,
  markCronRunReported,
  mergeDelivery,
  recordCronDelivery,
  type CronDeliveryOutcome,
  type CronDeliveryRef,
  type CronRunRow,
} from "./run-db.js";

/** Only allow stable reasons into the job snapshot. Provider errors and policy text stay out. */
const failureReasons = new Set([
  "missing_instance",
  "missing_target",
  "missing_emit_id",
  "send_error",
  "local_outbox_error",
  "queue_error",
  "outbound_policy",
  "knowledge_egress",
]);
const skipped = new Set([
  "silent",
  "silent_response",
  "empty_response",
  "duplicate_media",
  "library_request",
  "knowledge_curator",
]);

function classifyPart(data: Record<string, unknown>): CronDeliveryOutcome {
  const reason = typeof data.reason === "string" ? data.reason : "";
  if (data.status === "dropped" && skipped.has(reason)) return { status: "skipped" };
  if (data.status === "delivered") return { status: "delivered" };
  // The gateway owns the handoff. A durable publication awaiting its own retry is still queued.
  if (data.status === "queued" || (data.status === "failed" && data.retryable === true && reason === "queue_error"))
    return { status: "queued" };
  return {
    status: data.status === "dropped" || data.status === "failed" ? data.status : "unknown",
    reason: failureReasons.has(reason) ? reason : "unconfirmed",
  };
}

/** The transaction returning a terminal row owns reporting. It never dispatches work or closes a child. */
export async function reportCronOutcome(run: CronRunRow | null): Promise<void> {
  if (run?.status === "error") {
    if (await notifyCronFailure(cronRunNotification(run), run.error ?? "Agent turn failed"))
      markCronRunReported(run.id);
  } else if (run?.status === "ok") {
    resolveCronFailureAlerts(run.job_id, run.admitted_at);
  }
}

/** Fold every part of one response under the original emit id, including split text and media. */
export function trackCronDelivery(ref: CronDeliveryRef, sessionName: string, emitId: string) {
  let result: CronDeliveryOutcome | undefined;
  const queuedJobs = new Set<string>();
  return {
    observe(data: Record<string, unknown>) {
      const part = classifyPart(data);
      if (part.status === "queued") {
        if (typeof data.jobId === "string" && data.jobId) queuedJobs.add(data.jobId);
        else {
          result = mergeDelivery(result, { status: "unknown", reason: "unconfirmed" });
          return;
        }
      }
      result = mergeDelivery(result, part);
    },
    finish() {
      return reportCronOutcome(
        recordCronDelivery(ref, sessionName, emitId, result ?? { status: "unknown", reason: "unconfirmed" }, [
          ...queuedJobs,
        ]),
      );
    },
  };
}

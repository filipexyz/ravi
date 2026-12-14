import { cronOwnerOperatorVerdict } from "../link/connector-turn.js";
import type { CronJob } from "./types.js";

export const CRON_SHELL_OWNER_UNPROVEN = "CRON_SHELL_OWNER_UNPROVEN";

export type CronOwnershipCheck =
  | { state: "ok" }
  | { state: "not-operator"; code: "CRON_SHELL_NOT_OPERATOR" }
  | { state: "unproven"; code: typeof CRON_SHELL_OWNER_UNPROVEN; reason: string; cause?: string };

/**
 * Three-way ownership check for a shell job. A shell command runs with this
 * machine's access, so it runs only when the owner is shown to be the operator.
 * Turning the job off needs the opposite proof: that the owner is not the
 * operator. When neither can be shown (the login or binding could not be
 * read), the job is neither run nor disabled: the caller waits and asks again.
 */
export function cronOwnershipCheck(job: Pick<CronJob, "executionType" | "ownerPrincipal">): CronOwnershipCheck {
  if (job.executionType !== "shell") return { state: "ok" };
  const verdict = cronOwnerOperatorVerdict(job.ownerPrincipal ?? null);
  if (verdict.kind === "operator") return { state: "ok" };
  if (verdict.kind === "not-operator") return { state: "not-operator", code: "CRON_SHELL_NOT_OPERATOR" };
  return {
    state: "unproven",
    code: CRON_SHELL_OWNER_UNPROVEN,
    reason: verdict.reason,
    ...(verdict.cause ? { cause: verdict.cause } : {}),
  };
}

/** Current eligibility, also used for read-only inspection before reconciliation. */
export function cronOwnershipError(job: Pick<CronJob, "executionType" | "ownerPrincipal">): string | null {
  const check = cronOwnershipCheck(job);
  return check.state === "ok" ? null : check.code;
}

export function cronOwnershipStatus(job: Pick<CronJob, "executionType" | "ownerPrincipal" | "enabled">): string {
  const check = cronOwnershipCheck(job);
  if (check.state === "unproven") return job.enabled ? "owner-unproven" : "disabled";
  if (check.state === "not-operator") return job.enabled ? "invalid-owner" : "disabled-owner";
  return job.enabled ? "enabled" : "disabled";
}

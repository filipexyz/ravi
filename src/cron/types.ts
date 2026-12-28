/**
 * Cron System Types
 *
 * Scheduled job execution for agents with support for:
 * - One-shot (at): Run once at a specific time
 * - Interval (every): Run at fixed intervals
 * - Cron expressions (cron): Standard cron syntax
 */

export type ScheduleType = "at" | "every" | "cron";
/** `isolated` is deprecated (one session reused by every run); `thread` opens a child session per run. */
export type SessionTarget = "main" | "isolated" | "thread";
export type CronDeliveryStatus = "pending" | "delivered" | "queued" | "skipped" | "dropped" | "failed" | "unknown";
export type JobStatus = "ok" | "error";
export type CronExecutionType = "agent" | "shell";

/**
 * Schedule configuration for a cron job
 */
export interface CronSchedule {
  type: ScheduleType;
  /** Epoch ms for one-shot (at) */
  at?: number;
  /** Interval ms for repeating (every) */
  every?: number;
  /** Cron expression "0 9 * * *" (cron) */
  cron?: string;
  /** Timezone for cron expressions "America/Sao_Paulo" */
  timezone?: string;
}

/**
 * Full cron job record as stored in database
 */
export interface CronJob {
  id: string;
  agentId?: string;
  /** Explicit account ID for outbound routing (overrides session.lastAccountId) */
  accountId?: string;
  name: string;
  description?: string;
  enabled: boolean;
  deleteAfterRun: boolean;

  schedule: CronSchedule;
  sessionTarget: SessionTarget;
  /** Session key to emit prompt to (e.g., agent:comm:whatsapp:main:group:123) */
  replySession?: string;
  /**
   * `thread` jobs only: each run shows where the session it reports to answers (a thread in its
   * Slack chat). Off by default: a visible run's replies are seen by that chat.
   */
  threadVisible?: boolean;
  /** Execution mode. Existing rows default to agent. */
  executionType: CronExecutionType;
  /** The prompt text to send to the agent */
  message: string;
  /** Shell command for executionType=shell */
  shellCommand?: string;
  /** Shell command timeout in milliseconds */
  shellTimeoutMs?: number;
  /** Optional env file path to merge into the shell process environment */
  shellEnvFile?: string;
  /** Optional error action, currently notify-session:<session> */
  onError?: string;
  /**
   * Who the job runs as for personal connectors: `operator`, or the actor
   * principal of the turn that created it. Unset on legacy rows (= operator).
   */
  ownerPrincipal?: string;
  /**
   * The chat whose contact grants narrowed the owner's turn when it wrote the
   * job. Every turn the job drives runs under that contact's current grants there.
   */
  creatorChat?: string;

  // State
  nextRunAt?: number;
  lastRunAt?: number;
  lastStatus?: JobStatus;
  lastTurnStatus?: JobStatus;
  lastDeliveryStatus?: CronDeliveryStatus;
  lastDeliveryReason?: string;
  lastError?: string;
  lastDurationMs?: number;
  lastExitCode?: number;

  createdAt: number;
  updatedAt: number;
}

/**
 * Input for creating a new cron job
 */
export interface CronJobInput {
  agentId?: string;
  /** Explicit account ID for outbound routing */
  accountId?: string;
  name: string;
  description?: string;
  enabled?: boolean;
  deleteAfterRun?: boolean;
  schedule: CronSchedule;
  sessionTarget?: SessionTarget;
  /** Session key to emit prompt to (captured from caller context) */
  replySession?: string;
  threadVisible?: boolean;
  /** Execution mode. Defaults to agent. */
  executionType?: CronExecutionType;
  /** The prompt text to send to the agent */
  message: string;
  /** Shell command for executionType=shell */
  shellCommand?: string;
  /** Shell command timeout in milliseconds */
  shellTimeoutMs?: number;
  /** Optional env file path to merge into the shell process environment */
  shellEnvFile?: string;
  /** Optional error action, currently notify-session:<session> */
  onError?: string;
  /** `operator`, or the actor principal of the creating turn. */
  ownerPrincipal?: string;
  /** Canonical chat id of the contact overlay the creating turn ran under. */
  creatorChat?: string;
}

/**
 * State update for a job after execution
 */
export interface JobStateUpdate {
  lastRunAt: number;
  lastStatus: JobStatus;
  lastError?: string;
  lastDurationMs?: number;
  nextRunAt?: number;
  lastExitCode?: number;
}

/**
 * State recorded when an agent job prompt has been dispatched but the agent
 * turn has not reached a terminal state yet. Outcome fields are cleared so a
 * run in flight is never reported with the previous run's result.
 */
export interface JobDispatchUpdate {
  runId?: string;
  lastRunAt: number;
  nextRunAt?: number;
}

/**
 * Outcome recorded once the dispatched agent turn completes, fails, or is
 * interrupted. Scheduling fields are left untouched.
 */
export interface JobOutcomeUpdate {
  lastStatus: JobStatus;
  lastError?: string;
  lastDurationMs?: number;
}

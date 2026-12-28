import { errorDiagnostic } from "../../utils/error-diagnostic.js";
/**
 * Cron Commands - Manage scheduled jobs
 */

import { isActorBreakGlassLimitedContext, isRelayHeldBelowAgent } from "../../permissions/source/hold.js";
import { bindableOverlayChat } from "../../permissions/source/issued-marks.js";
import "reflect-metadata";
import { Group, Command, CommandAccess, Arg, Option, Returns } from "../decorators.js";
import {
  CONTRACT_EXIT_POLICY,
  CONTRACT_EXIT_USAGE,
  contractDryRun,
  contractFail,
  pickFields,
  suggestSimilar,
} from "../agent-contract.js";
import { fail, getContext } from "../context.js";
import { isTriggerOwnSessionKey } from "../../triggers/authority.js";
import { buildCliOffsetPagination, paginateCliItems } from "../pagination.js";
import {
  cronFailureAckReturnSchema,
  cronListReturnSchema,
  cronMutationReturnSchema,
  cronShowReturnSchema,
} from "./operational-return-schemas.js";
import { applyCronFailureAck, planCronFailureAck } from "../../cron/failure-ack.js";
import { nats } from "../../nats.js";
import {
  getScopeContext,
  isScopeEnforced,
  canAccessResource,
  canModifySession,
  recordResourceAccessDenial,
  type ScopeContext,
} from "../../permissions/scope.js";
import { getAgent } from "../../router/config.js";
import { deriveSourceFromSessionKey } from "../../router/session-key.js";
import { resolveSession } from "../../router/sessions.js";
import { childRunParentRefusal, findChildRunByChildSession } from "../../automation/child-runs.js";
import { hasExplicitOffset } from "../../cron/schedule.js";
import { getDefaultTimezone, getAccountForAgent, getDefaultAgentId, dbGetAgent } from "../../router/router-db.js";
import {
  createCronJobIdempotently,
  dbGetCronJob,
  dbListCronJobs,
  dbUpdateCronJob,
  dbDeleteCronJob,
  parseScheduleInput,
  describeSchedule,
  formatDurationMs,
  parseDurationMs,
  isValidCronExpression,
  type CronJobInput,
  type CronJob,
  type CronSchedule,
} from "../../cron/index.js";
import { DEFAULT_CRON_SHELL_TIMEOUT_MS } from "../../cron/shell-executor.js";
import { cronOwnershipError, cronOwnershipStatus } from "../../cron/ownership.js";
import { filterItemsByCanonicalTag } from "../../tags/helpers.js";
import {
  buildCronShowOutput,
  formatCronDelivery,
  type CronRoutingResolution,
  type CronRoutingSource,
} from "../cron-show-output.js";
import { resolveCronTarget, type CronTargetResolution } from "../../cron/target-resolver.js";
import {
  CRON_OPERATOR_OWNER,
  cronOwnerActsAsOperator,
  resolveCronOwnerPrincipalForCurrentTurn,
} from "../../link/connector-turn.js";
import { assertShellAutomationAuthorized } from "../../permissions/shell-automation.js";
import { assertNoUserOverlayAutomationWrite, automationHoldCause } from "../../permissions/user-overlay-automation.js";

/** Why a shell timeout value is invalid, or null when it parses (same rules as parseCronShellTimeout). */
function cronShellTimeoutError(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return `Invalid timeout: ${value}`;
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number.parseInt(trimmed, 10);
    return Number.isFinite(seconds) && seconds > 0 ? null : `Invalid timeout: ${value}`;
  }
  try {
    parseDurationMs(trimmed);
    return null;
  } catch (err) {
    return `Invalid timeout: ${err instanceof Error ? err.message : err}`;
  }
}

function assertValidCronShellTimeout(op: string, value: string, asJson?: boolean): void {
  const invalid = cronShellTimeoutError(value);
  if (!invalid) return;
  const suggestedAction = "use whole seconds (e.g. 600) or a duration (e.g. 10m, 2h), or null to reset";
  contractFail(op, "USAGE_ERROR", invalid, {
    asJson,
    exitCode: CONTRACT_EXIT_USAGE,
    details: { suggestedAction },
    diagnostic: errorDiagnostic(invalid, { operation: op }),
  });
}

function failCronUsage(op: string, message: string, suggestedAction: string, asJson?: boolean): never {
  contractFail(op, "USAGE_ERROR", message, {
    asJson,
    exitCode: CONTRACT_EXIT_USAGE,
    details: { suggestedAction },
    diagnostic: errorDiagnostic(message, { operation: op }),
  });
  throw new Error(message);
}

function parseCronShellTimeout(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number.parseInt(trimmed, 10);
    if (!Number.isFinite(seconds) || seconds <= 0) {
      fail(`Invalid timeout: ${value}`);
    }
    return seconds * 1000;
  }
  try {
    return parseDurationMs(trimmed);
  } catch (err) {
    fail(`Invalid timeout: ${err instanceof Error ? err.message : err}`);
  }
}

function normalizeCronOnError(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed || trimmed === "-" || trimmed === "null") return undefined;

  const prefix = "notify-session:";
  if (!trimmed.startsWith(prefix) || !trimmed.slice(prefix.length).trim()) {
    fail(`Invalid --on-error value: ${value}. Use notify-session:<session>`);
  }
  return `${prefix}${trimmed.slice(prefix.length).trim()}`;
}

function resolveObserverCronIdempotencyContext(): { ruleId: string; sourceTurnIds: string[] } | undefined {
  const metadata = getContext()?.context?.metadata;
  const observation = metadata?.observation;
  if (!observation || typeof observation !== "object" || Array.isArray(observation)) return undefined;
  const record = observation as Record<string, unknown>;
  const ruleId = typeof record.ruleId === "string" ? record.ruleId.trim() : "";
  const sourceTurnIds = Array.isArray(record.sourceTurnIds)
    ? [
        ...new Set(
          record.sourceTurnIds
            .filter((value): value is string => typeof value === "string")
            .map((value) => value.trim())
            .filter(Boolean),
        ),
      ].sort()
    : [];
  return ruleId && sourceTurnIds.length > 0 ? { ruleId, sourceTurnIds } : undefined;
}

function resolveCronRouting(job: CronJob): CronRoutingResolution {
  if (!job.replySession) {
    return { kind: "none" };
  }

  const resolved = resolveSession(job.replySession);
  if (resolved?.name) {
    let source: CronRoutingSource | undefined;
    if (resolved.lastChannel && resolved.lastTo) {
      source = {
        channel: resolved.lastChannel,
        accountId: job.accountId ?? resolved.lastAccountId ?? "",
        chatId: resolved.lastTo,
      };
    }

    return {
      kind: "resolved-session",
      replySession: job.replySession,
      sessionName: resolved.name,
      source,
    };
  }

  const derived = deriveSourceFromSessionKey(job.replySession);
  const source = derived
    ? {
        channel: derived.channel,
        accountId: job.accountId ?? derived.accountId ?? "",
        chatId: derived.chatId,
        ...(derived.threadId ? { threadId: derived.threadId } : {}),
      }
    : undefined;

  return {
    kind: "derived-key",
    replySession: job.replySession,
    source,
  };
}

function printJson(payload: unknown): void {
  console.log(JSON.stringify(payload, null, 2));
}

const TARGET_STATE_LABELS: Record<string, string> = {
  ok: "ok",
  agent_missing: "agent-miss",
  reply_session_missing: "sess-miss",
  derived_key: "derived",
  unresolved: "unresolved",
};

function formatTargetStateCompact(resolution: CronTargetResolution): string {
  return (TARGET_STATE_LABELS[resolution.state] ?? resolution.state).padEnd(11);
}

function getTargetResolverDeps() {
  return {
    getAgent: dbGetAgent,
    getDefaultAgentId,
    resolveSession,
    deriveSourceFromSessionKey,
  };
}

// ============================================================
// Manual v2 contract helpers (error envelope + suggestions).
// Text mode keeps the legacy `fail()` behavior; `--json` emits the
// {success:false, error:{code, ...suggestions}} envelope. Exit taxonomy:
// 1 not-found · 2 usage · 3 policy (write brake / dry-run).
// ============================================================

/**
 * A job without an explicit agent runs as the default agent, so that agent is
 * its effective owner for visibility and mutation checks.
 */
function cronJobOwnerId(job: Pick<CronJob, "agentId">): string {
  return job.agentId ?? getDefaultAgentId();
}

function canReadCronJob(scopeCtx: ScopeContext, job: Pick<CronJob, "agentId">): boolean {
  return canAccessResource(scopeCtx, cronJobOwnerId(job), "read");
}

/**
 * Job ids are public through `cron list`, so CRON_JOB_NOT_FOUND enriches the
 * envelope with real similar ids/names. Candidates keep the same REBAC
 * visibility filter as `cron list`, so scope isolation stays intact.
 */
function failCronJobNotFound(op: string, id: string, asJson?: boolean): never {
  const scopeCtx = getScopeContext();
  const candidates = dbListCronJobs()
    .filter((job) => canReadCronJob(scopeCtx, job))
    .flatMap((job) => [job.id, job.name]);
  contractFail(op, "CRON_JOB_NOT_FOUND", `Job not found: ${id}`, {
    ...{
      asJson,
      details: {
        suggestedAction: "Check the job id (see suggestions; list with: ravi cron list --json)",
        suggestions: suggestSimilar(id, candidates),
      },
    },
    diagnostic: errorDiagnostic(`Job not found: ${id}`, { operation: op }),
  });
}

/**
 * Mutating an existing job the caller may not modify fails with an explicit
 * PERMISSION_DENIED (exit 1) instead of masquerading as CRON_JOB_NOT_FOUND.
 * The envelope only echoes the id the caller supplied plus the missing grant;
 * name, message, schedule and shell command of the job never leave here.
 */
function assertCronJobMutable(op: string, id: string, job: CronJob, asJson?: boolean): void {
  const scopeCtx = getScopeContext();
  const ownerAgentId = cronJobOwnerId(job);
  if (canAccessResource(scopeCtx, ownerAgentId, "mutate")) return;

  const denial = recordResourceAccessDenial({
    ctx: scopeCtx,
    resourceAgentId: ownerAgentId,
    mode: "mutate",
    resourceLabel: `cron job ${id}`,
    command: op,
  });
  contractFail(op, "PERMISSION_DENIED", denial.message, {
    ...{
      asJson,
      details: {
        suggestedAction: denial.requiredCapability
          ? `Request ${denial.requiredCapability} from an operator and retry '${op}'`
          : `Request modify authority on the owning agent from an operator and retry '${op}'`,
        ...(denial.requiredCapability ? { requiredCapability: denial.requiredCapability } : {}),
        ...(denial.denialId ? { denialId: denial.denialId } : {}),
      },
    },
    diagnostic: errorDiagnostic(denial.message, { operation: op }),
  });
}

/**
 * A job runs as its agent and replies into its reply session, so choosing them
 * needs the same authority as acting there: mutate on the agent and modify on
 * the session. Without it an agent with cron grants could aim automation at
 * another agent and run under that agent's ceiling.
 */
/**
 * The session a `--thread` job's runs report to: `--report-to`, else the
 * creating session. It must exist and belong to the job's agent, since the
 * run's return is an internal turn of that agent. Returns its key, or
 * undefined when there is no creating session (the agent's main session then).
 */
function resolveThreadReportTo(
  reportTo: string | undefined,
  creatingSession: string | undefined,
  agentId: string,
  asJson?: boolean,
): string | undefined {
  const ref = reportTo?.trim() || creatingSession;
  if (!ref) return undefined;
  // Checked before anything about the session is said: one the caller may not touch reads as missing.
  const scopeCtx = getScopeContext();
  if (reportTo?.trim() && isScopeEnforced(scopeCtx) && !canModifySession(scopeCtx, ref)) {
    fail(`Report-to session not found: ${ref}`);
  }
  let session = resolveSession(ref);
  if (!session || isTriggerOwnSessionKey(session.sessionKey)) {
    fail(`Report-to session not found: ${ref}`);
  }
  // A job created inside an automation run reports where that run reports: the run's own session is pruned.
  const creatingRun = reportTo?.trim() ? null : findChildRunByChildSession(session!.sessionKey);
  if (creatingRun) {
    session = resolveSession(creatingRun.parentSessionKey);
    if (!session) fail(`Report-to session not found: ${creatingRun.parentSessionName}`);
  }
  const refusal = childRunParentRefusal(session!);
  if (refusal) {
    fail(`${refusal}; runs could not report there. Pass --report-to <a lasting session of ${agentId}>`);
  }
  if (session!.agentId !== agentId) {
    fail(
      `The runs of a --thread job report to a session of its own agent (${agentId}); ${session!.name ?? session!.sessionKey} belongs to ${session!.agentId}. Pass --report-to <a session of ${agentId}>`,
    );
  }
  if (reportTo?.trim()) assertCronTargetAuthorized("cron add", { agentId, replySession: session!.sessionKey }, asJson);
  return session!.sessionKey;
}

function assertCronTargetAuthorized(
  op: string,
  target: { agentId?: string; replySession?: string },
  asJson?: boolean,
): void {
  const scopeCtx = getScopeContext();
  const owner = target.agentId ?? scopeCtx?.agentId ?? getDefaultAgentId();
  if (!canAccessResource(scopeCtx, owner, "mutate")) {
    const denial = recordResourceAccessDenial({
      ctx: scopeCtx,
      resourceAgentId: owner,
      mode: "mutate",
      resourceLabel: "cron target agent",
      command: op,
    });
    contractFail(op, "PERMISSION_DENIED", denial.message, {
      ...{
        asJson,
        details: { ...(denial.requiredCapability ? { requiredCapability: denial.requiredCapability } : {}) },
      },
      diagnostic: errorDiagnostic(denial.message, { operation: op }),
    });
  }
  if (target.replySession && isScopeEnforced(scopeCtx) && !canModifySession(scopeCtx, target.replySession)) {
    contractFail(op, "PERMISSION_DENIED", `Permission denied for session target: ${target.replySession}`, {
      ...{ asJson },
      diagnostic: errorDiagnostic(`Permission denied for session target: ${target.replySession}`, { operation: op }),
    });
  }
}

/** "Runs as" for personal connectors. A legacy row without an owner runs as nobody. */
function cronJobRunsAs(job: Pick<CronJob, "ownerPrincipal">): string {
  return job.ownerPrincipal ?? "unknown";
}

/**
 * The `cron add`/`set` warning for a job that does not act as the operator,
 * or null. What refuses its runs depends on what runs: an agent turn hits
 * Bases, connectors, Pages access and Knowledge; a shell process hits
 * Bases, connectors and Pages access.
 */
function cronRunsAsWarning(job: Pick<CronJob, "id" | "ownerPrincipal" | "executionType">): string | null {
  if (cronOwnerActsAsOperator(job.ownerPrincipal ?? null)) return null;
  const owner = cronJobRunsAs(job);
  const lead = `Warning: cron job ${job.id} runs as ${owner}, not the operator`;
  if (job.executionType !== "agent") {
    return `${lead}: a shell job does not run unless it acts as the operator, since its command runs with this machine's access and the operator's credentials. The operator recreates it from the terminal or their own chat, or turns it into an agent job (cron set ${job.id} message ...).`;
  }
  const consequence = owner.startsWith("contact:")
    ? "Bases and Pages access act as that person through their own ravi link, never as the operator, and refuse while they have not linked (ACTOR_NOT_LINKED); personal connectors and Knowledge refuse its runs (CONNECTOR_SPEAKER_NOT_OWNER / KNOWLEDGE_TURN_NOT_OPERATOR)"
    : "Bases, personal connectors, Pages share/invites and Knowledge refuse its runs (ACTOR_UNKNOWN / CONNECTOR_SPEAKER_NOT_OWNER / KNOWLEDGE_TURN_NOT_OPERATOR)";
  return `${lead}: ${consequence}. The operator's ravi login never lends its authority to a job someone else created.`;
}

/**
 * A shell job runs as this machine's user, with the installation's
 * credentials, and its command controls its own environment, so no owner can
 * be enforced on it: only an owner that acts as the operator may have one.
 */
function assertShellOwnerActsAsOperator(op: string, ownerPrincipal: string | null, asJson?: boolean): void {
  if (cronOwnerActsAsOperator(ownerPrincipal)) return;
  const suggestedAction =
    "do not retry from this turn; use an agent job (--message) instead, which runs as its creator, or ask the operator to create the shell job from the terminal or their own chat";
  // Text output prints only the message, so it carries the next step.
  contractFail(
    op,
    "CRON_SHELL_NOT_OPERATOR",
    `A shell cron job would run as ${ownerPrincipal ?? "unknown"}, not the operator. A shell command runs with this machine's access and the operator's credentials, so only the operator can own one. Next: ${suggestedAction}.`,
    {
      ...{
        asJson,
        exitCode: CONTRACT_EXIT_POLICY,
        details: { ownerPrincipal: ownerPrincipal ?? "unknown", suggestedAction },
      },
      diagnostic: errorDiagnostic(
        `A shell cron job would run as ${ownerPrincipal ?? "unknown"}, not the operator. A shell command runs with this machine's access and the operator's credentials, so only the operator can own one. Next: ${suggestedAction}.`,
        { operation: op },
      ),
    },
  );
}

function printCronRunsAs(job: CronJob, warning: string): void {
  console.log(`  Runs as:    ${cronJobRunsAs(job)}`);
  console.log(warning);
}

/**
 * `cron set` keys that change neither what a job runs nor where its output
 * goes. Any other key (name, which goes into the prompt and the isolated
 * session's name, instructions, agent, env file, error target, reply
 * session, account, and any key added later) set by a different non-operator
 * makes the setter its owner. The operator takes over only when rewriting
 * what runs, as selected by CRON_RUN_KEYS below.
 */
const CRON_OWNER_KEEP_KEYS = new Set(["description", "cron", "every", "tz", "timezone", "timeout", "delete-after"]);

const CRON_SET_KEYS = new Set([
  "name",
  "message",
  "shell",
  "exec",
  "timeout",
  "env-file",
  "on-error",
  "cron",
  "every",
  "tz",
  "agent",
  "account",
  "description",
  "session",
  "reply-session",
  "visible",
  "delete-after",
]);

const CRON_RUN_KEYS = new Set(["message", "shell", "exec"]);

// `timezone` is accepted as an alias of `tz`.
const CRON_SET_KEY_ALIASES = new Set(["timezone"]);

function failUnknownCronSetKey(key: string): never {
  fail(`Unknown property: ${key}. Valid: ${[...CRON_SET_KEYS].join(", ")}`);
}

/** Owner change that goes in the same write as a `cron set` edit, or nothing. */
function cronOwnerUpdateForSet(
  key: string,
  job: CronJob,
): Pick<CronJob, "ownerPrincipal" | "creatorChat"> | Record<string, never> {
  if (CRON_OWNER_KEEP_KEYS.has(key)) return {};
  const setterOwner = resolveCronOwnerPrincipalForCurrentTurn();
  const overlayChat = currentUserOverlayChat({ includeLifted: true });
  if (setterOwner === cronJobRunsAs(job)) {
    return overlayChat && overlayChat !== job.creatorChat ? { creatorChat: overlayChat } : {};
  }
  // The operator takes over someone else's job only by writing what it runs
  // (its message or command). Any other edit leaves it with its owner, so a
  // prompt or command the operator did not write never gains their authority.
  if (setterOwner === CRON_OPERATOR_OWNER && !CRON_RUN_KEYS.has(key)) return {};
  return { ownerPrincipal: setterOwner, creatorChat: overlayChat };
}

/**
 * The chat whose contact grants narrow the current turn, when they do. A job
 * written from such a turn keeps running under those grants, never under the
 * executor agent's full ceiling.
 *
 * With `includeLifted`, also the chat of a lifted overlay (the contact's own
 * full access lifted it, `permissions/user-overlay`). A job bound there
 * re-evaluates its owner on every run: it runs as the agent while that full
 * access holds, and under the owner's chat grants once it is withdrawn (review
 * of #990, N3). Only where a job is bound: the held-relay guard reads the
 * overlay mode alone.
 */
function currentUserOverlayChat(options: { includeLifted?: boolean } = {}): string | undefined {
  return bindableOverlayChat(getContext()?.context?.metadata, options);
}

/**
 * A turn relayed from a contact-narrowed turn has no chat of its own to bind a
 * job to, so it cannot write one that would later run with the agent's authority.
 */
function assertCronCreatorBindable(op: string): void {
  const metadata = getContext()?.context?.metadata;
  // A person held below the agent's break-glass in an ungoverned chat has no
  // chat grant to bind the job to either: it would run as the whole agent.
  const withheldBreakGlass = isActorBreakGlassLimitedContext(getContext()?.context);
  if ((isRelayHeldBelowAgent(metadata) && !currentUserOverlayChat()) || withheldBreakGlass) {
    assertNoUserOverlayAutomationWrite(op);
  }
}

/**
 * A turn held below the agent (a contact's chat grants, a held relay) may enable, reschedule, run now or delete
 * only a job it owns: a bound job of another owner can run as the agent (a lifted owner), so the chat binding
 * does not bound it. `cron run` fires the job now even when it is disabled; deleting it cannot be undone by its
 * owner. Disabling stays open to any turn: it only reduces, and the owner can enable it again.
 *
 * Ownership is proven only by a principal that says who is asking (review of #992, N1). A held relay acts as the
 * agent (`agent:<id>`), which owns every job an unrestricted turn of the agent wrote. A turn whose actor cannot be
 * resolved is `unknown`, which is also the owner a legacy row without one reports.
 */
function assertHeldTurnOwnsJob(op: string, job: CronJob): void {
  if (automationHoldCause() === null) return;
  const principal = resolveCronOwnerPrincipalForCurrentTurn();
  const namesWhoAsks = !principal.startsWith("agent:") && principal !== "unknown";
  if (namesWhoAsks && principal === cronJobRunsAs(job)) return;
  assertNoUserOverlayAutomationWrite(op);
}

function serializeCronJob(job: CronJob) {
  return {
    ...job,
    ownerPrincipal: cronJobRunsAs(job),
    runsAsOperator: cronOwnerActsAsOperator(job.ownerPrincipal ?? null),
    ownershipError: cronOwnershipError(job),
    effectiveAgentId: job.executionType === "agent" ? (job.agentId ?? getDefaultAgentId()) : undefined,
    ownerAgentId: job.executionType === "shell" ? job.agentId : undefined,
    scheduleDescription: describeSchedule(job.schedule),
    shellTimeoutDescription:
      job.executionType === "shell" ? formatDurationMs(job.shellTimeoutMs ?? DEFAULT_CRON_SHELL_TIMEOUT_MS) : undefined,
    routing: resolveCronRouting(job),
    targetResolution: resolveCronTarget(job, getTargetResolverDeps()),
  };
}

@Group({
  name: "cron",
  description: "Scheduled job management",
  scope: "resource",
})
export class CronCommands {
  @Command({ name: "list", description: "List scheduled jobs (agent-scoped by default)" })
  @CommandAccess({ kind: "read", resource: "cron", action: "list", risk: "low" })
  @Returns(cronListReturnSchema)
  list(
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
    @Option({ flags: "--tag <slug>", description: "Filter by canonical cron job tag" }) tagSlug?: string,
    @Option({ flags: "--limit <n>", description: "Page size (default: 50, max: 500)" }) limit?: string,
    @Option({ flags: "--offset <n>", description: "Number of matching cron jobs to skip (default: 0)" })
    offset?: string,
    @Option({ flags: "--all-agents", description: "List jobs from all agents (requires authorization)" })
    allAgents?: boolean,
    @Option({ flags: "--agent <id>", description: "Filter jobs by a specific agent ID" })
    filterAgentId?: string,
    @Option({ flags: "--fields <a,b,c>", description: "Compact mode: keep only these fields of each item" })
    fields?: string,
  ) {
    let jobs = dbListCronJobs();

    // Resolve scope: agent-scoped by default when agentId is present
    const scopeCtx = getScopeContext() ?? {};
    const callerAgentId = scopeCtx.agentId;
    // Cross-agent visibility follows `view agent:<owner>`; superadmin and the
    // local operator see everything. Own jobs are always visible.
    const scopeEnforced = isScopeEnforced(scopeCtx);
    let scopeLabel: string;
    let scopeAgentId: string | undefined;

    if (filterAgentId) {
      // Explicit --agent <id>: filter to that specific agent
      scopeAgentId = filterAgentId;
      scopeLabel = "agent";
      // REBAC visibility still applies for non-own agents
      if (scopeEnforced) {
        jobs = jobs.filter((j) => canReadCronJob(scopeCtx, j));
      }
      jobs = jobs.filter((j) => cronJobOwnerId(j) === filterAgentId);
    } else if (allAgents) {
      // Explicit --all-agents: global scope, still apply REBAC visibility
      scopeLabel = "all-agents";
      if (scopeEnforced) {
        jobs = jobs.filter((j) => canReadCronJob(scopeCtx, j));
      }
    } else if (callerAgentId) {
      // Default: agent-scoped when running inside an agent context
      scopeAgentId = callerAgentId;
      scopeLabel = "agent";
      jobs = jobs.filter((j) => cronJobOwnerId(j) === callerAgentId);
    } else {
      // No agent context (direct CLI): show all accessible jobs
      scopeLabel = "all";
      if (scopeEnforced) {
        jobs = jobs.filter((j) => canReadCronJob(scopeCtx, j));
      }
    }

    const tagFilter = tagSlug?.trim() || null;
    jobs = filterItemsByCanonicalTag(jobs, "cron_job", tagFilter ?? undefined, (job) => job.id);
    const page = paginateCliItems(jobs, { limit, offset });
    const pageJobs = page.items;
    const pagination = buildCliOffsetPagination({
      fields,
      baseCommand: ["ravi", "cron", "list"],
      limit: page.limit,
      offset: page.offset,
      returned: pageJobs.length,
      total: page.total,
      options: [
        "--tag",
        tagFilter,
        filterAgentId ? "--agent" : false,
        filterAgentId || false,
        allAgents ? "--all-agents" : false,
      ],
    });

    // `scoped` tells the caller the listing may omit jobs it lacks visibility
    // for, without revealing whether any were actually hidden.
    const filters: Record<string, unknown> = { scope: scopeLabel, visibility: scopeEnforced ? "scoped" : "full" };
    if (scopeAgentId) filters.agentId = scopeAgentId;
    if (tagFilter) filters.tag = tagFilter;

    // Compact mode (Manual v2 7.9): --fields narrows each serialized item.
    const serializedJobs = pickFields(pageJobs.map(serializeCronJob), fields);
    const payload = {
      total: page.total,
      pagination,
      filters,
      items: serializedJobs,
      jobs: serializedJobs,
    };

    if (asJson) {
      printJson(payload);
    } else if (pageJobs.length === 0) {
      const scopeHint = scopeLabel === "agent" ? ` (scope: agent ${scopeAgentId})` : "";
      console.log(`\nNo cron jobs configured${scopeHint}.\n`);
      console.log("Usage:");
      console.log('  ravi cron add "Daily Report" --cron "0 9 * * *" --message "Generate report"');
      console.log('  ravi cron add "Check emails" --every 30m --message "Check for new emails"');
      if (scopeLabel === "agent") {
        console.log("  ravi cron list --all-agents   # Show jobs from all agents");
      }
    } else {
      const scopeHint =
        scopeLabel === "agent"
          ? ` (scope: agent ${scopeAgentId})`
          : scopeLabel === "all-agents"
            ? " (scope: all agents)"
            : "";
      console.log(`\nScheduled Jobs${scopeHint}:\n`);
      console.log(
        "  ID        NAME                      STATUS          SCHEDULE                 TARGET       NEXT RUN",
      );
      console.log(
        "  --------  ------------------------  --------------  -----------------------  -----------  --------------------",
      );

      const resolverDeps = getTargetResolverDeps();
      for (const job of pageJobs) {
        const id = job.id.padEnd(8);
        const name = job.name.slice(0, 24).padEnd(24);
        const enabled = cronOwnershipStatus(job).padEnd(14);
        const schedule = describeSchedule(job.schedule).slice(0, 23).padEnd(23);
        const target = formatTargetStateCompact(resolveCronTarget(job, resolverDeps));
        const nextRun = job.nextRunAt
          ? new Date(job.nextRunAt).toLocaleString()
          : job.schedule.type === "at"
            ? "(expired)"
            : "-";

        console.log(`  ${id}  ${name}  ${enabled}  ${schedule}  ${target}  ${nextRun}`);
        const delivery = formatCronDelivery(job);
        if (job.lastTurnStatus || delivery) {
          console.log(
            `            Turn ${job.lastTurnStatus ?? "pending"}${delivery ? ` · Delivery ${delivery}` : ""}`,
          );
        }
      }

      console.log(
        `\n  Total: ${page.total} jobs (${pageJobs.length} returned, limit ${page.limit}, offset ${page.offset})`,
      );
      if (scopeEnforced && (allAgents || filterAgentId)) {
        console.log("  Visibility: scoped to your grants (jobs of agents you cannot view are omitted)");
      }
      if (pagination.nextCommand) {
        console.log("\n  Next page:");
        console.log(`    ${pagination.nextCommand}`);
      }
      console.log("\nUsage:");
      console.log("  ravi cron show <id>               # Show job details");
      console.log("  ravi cron run <id> --execute      # Manually run job (dry-run without --execute)");
      console.log("  ravi cron rm <id> --execute       # Delete job (dry-run without --execute)");
    }
    return payload;
  }

  @Command({ name: "show", description: "Show job details" })
  @CommandAccess({ kind: "read", resource: "cron", action: "show", risk: "low" })
  @Returns(cronShowReturnSchema)
  show(
    @Arg("id", { description: "Job ID" }) id: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
  ) {
    // Lookups stay enumeration-resistant: an unauthorized existing job looks
    // exactly like a missing one (permissions/resource-visibility).
    const job = dbGetCronJob(id);
    if (!job || !canReadCronJob(getScopeContext(), job)) {
      failCronJobNotFound("cron show", id, asJson);
    }

    const payload = { job: serializeCronJob(job) };
    if (asJson) {
      printJson(payload);
    } else {
      const agentId = job.agentId ?? getDefaultAgentId();
      const routing = resolveCronRouting(job);

      for (const line of buildCronShowOutput(job, describeSchedule(job.schedule), agentId, routing)) {
        console.log(line);
      }
      const boundToOperator = job.ownerPrincipal?.startsWith("contact:") && cronOwnerActsAsOperator(job.ownerPrincipal);
      console.log(`  ${"Runs as:".padEnd(16)}${cronJobRunsAs(job)}${boundToOperator ? " (acts as the operator)" : ""}`);
      if (cronOwnershipError(job)) {
        console.log(`  Ownership:      ${cronOwnershipStatus(job)} (${cronOwnershipError(job)})`);
      }
    }
    return payload;
  }

  @Command({ name: "add", description: "Add a new scheduled job" })
  @CommandAccess({ kind: "mutate", resource: "cron", action: "add", risk: "medium" })
  @Returns(cronMutationReturnSchema)
  async add(
    @Arg("name", { description: "Job name" }) name: string,
    @Option({ flags: "--cron <expr>", description: "Cron expression (e.g., '0 9 * * *')" }) cronExpr?: string,
    @Option({ flags: "--every <interval>", description: "Interval (e.g., 30m, 1h)" }) every?: string,
    @Option({
      flags: "--at <datetime>",
      description:
        "One-shot time (e.g., 2025-02-01T15:00). Without an offset it is read in --tz, or, when --tz is absent, in the timezone of the process running the command (the gateway host for a gateway call); an explicit offset (Z, -03:00) always wins",
    })
    at?: string,
    @Option({
      flags: "--tz <timezone>",
      description: "Timezone for --cron and for an --at time without an offset (e.g., America/Sao_Paulo)",
    })
    tz?: string,
    @Option({ flags: "--message <text>", description: "Prompt message" }) message?: string,
    @Option({ flags: "--shell <cmd>", description: "Run a shell command directly without invoking an agent" })
    shell?: string,
    @Option({ flags: "--exec <cmd>", description: "Alias for --shell" }) exec?: string,
    @Option({ flags: "--on-error <action>", description: "Error action, e.g. notify-session:<session>" })
    onError?: string,
    @Option({ flags: "--timeout <seconds|duration>", description: "Shell timeout, e.g. 60 or 5m" })
    timeout?: string,
    @Option({ flags: "--env-file <path>", description: "Env file loaded for shell jobs" }) envFile?: string,
    @Option({
      flags: "--isolated",
      description: "Deprecated: use --thread. Runs every execution in one shared session that keeps growing",
    })
    isolated?: boolean,
    @Option({ flags: "--delete-after", description: "Delete job after first run" }) deleteAfter?: boolean,
    @Option({ flags: "--agent <id>", description: "Agent ID (default: default agent)" }) agent?: string,
    @Option({ flags: "--account <name>", description: "Account for channel delivery (auto-detected from agent)" })
    account?: string,
    @Option({ flags: "--description <text>", description: "Job description" }) description?: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
    @Option({ flags: "--idempotency-key <key>", description: "Durable create idempotency key" })
    idempotencyKey?: string,
    @Option({
      flags: "--thread",
      description:
        "Run each execution in a fresh session of its own that returns its result once to the report-to session (agent jobs)",
    })
    thread?: boolean,
    @Option({
      flags: "--report-to <session>",
      description:
        "With --thread: the session each run reports to, of the job's agent (default: the creating session, else the agent's main session)",
    })
    reportTo?: string,
    @Option({
      flags: "--visible",
      description:
        "With --thread: show each run where the report-to session answers (a thread in its Slack chat), seen by everyone in that chat; elsewhere runs stay unseen. Off by default",
    })
    visible?: boolean,
  ) {
    const warnings: string[] = [];
    const shellCommand = shell?.trim() || exec?.trim();
    const shellFlagCount = [shell, exec].filter((value) => value?.trim()).length;
    const isShellJob = Boolean(shellCommand);

    if (shellFlagCount > 1) {
      fail("Only one of --shell or --exec can be specified");
    }
    if (isShellJob && message) {
      fail("--message cannot be combined with --shell/--exec");
    }
    if (isShellJob && account) {
      fail("--account is only valid for agent cron jobs");
    }
    if (isShellJob && isolated) {
      fail("--isolated is only valid for agent cron jobs");
    }
    if (isShellJob && (thread || reportTo)) {
      failCronUsage(
        "cron add",
        "--thread and --report-to are only valid for agent cron jobs",
        "drop --thread/--report-to, or use --message instead of --shell",
        asJson,
      );
    }
    if (thread && isolated) {
      failCronUsage(
        "cron add",
        "--thread and --isolated cannot be combined; --isolated is deprecated, use --thread",
        "drop --isolated",
        asJson,
      );
    }
    if (reportTo !== undefined && !thread) {
      failCronUsage("cron add", "--report-to only applies with --thread", "add --thread, or drop --report-to", asJson);
    }
    if (visible && !thread) {
      failCronUsage("cron add", "--visible only applies with --thread", "add --thread, or drop --visible", asJson);
    }
    if (isolated) {
      const warning = `Warning: --isolated is deprecated: every run shares one session that keeps growing. Use --thread: each run gets a session of its own and returns its result to the session that creates the job.`;
      if (asJson) warnings.push(warning);
      else console.log(warning);
    }
    if (!isShellJob && (onError || timeout || envFile)) {
      fail("--on-error, --timeout and --env-file are only valid with --shell/--exec");
    }

    if (isShellJob) assertShellAutomationAuthorized("cron add");
    assertCronCreatorBindable("cron add");

    // Validate message is provided for agent jobs.
    if (!isShellJob && !message) {
      fail("--message is required");
    }

    // Validate exactly one schedule type is provided
    const scheduleCount = [cronExpr, every, at].filter(Boolean).length;
    if (scheduleCount === 0) {
      fail("One of --cron, --every, or --at is required");
    }
    if (scheduleCount > 1) {
      fail("Only one of --cron, --every, or --at can be specified");
    }

    // --tz applies to --cron and to an --at time written without an offset.
    // Anything else is ignored, and says so.
    const ignoredTzReason =
      tz && every
        ? "--tz is only used with --cron and --at, ignoring"
        : tz && at && hasExplicitOffset(at)
          ? "--tz is ignored because the --at time has an explicit offset, which wins"
          : undefined;
    if (ignoredTzReason) {
      const warning = `Warning: ${ignoredTzReason}`;
      // Always part of the returned warnings: a gateway caller never sets the
      // presentation flag, so only the local printing depends on it.
      warnings.push(warning);
      if (!asJson) console.log(warning);
    }

    // Use default timezone for cron if not specified
    const timezone = cronExpr ? (tz ?? getDefaultTimezone()) : undefined;

    // Validate agent if provided
    if (agent) {
      const ag = getAgent(agent);
      if (!ag) {
        fail(`Agent not found: ${agent}`);
      }
    }

    // Parse schedule
    let schedule: CronSchedule;
    try {
      if (cronExpr) {
        if (!isValidCronExpression(cronExpr)) {
          fail(`Invalid cron expression: ${cronExpr}`);
        }
        schedule = { type: "cron", cron: cronExpr, timezone };
      } else if (every) {
        schedule = { type: "every", every: parseDurationMs(every) };
      } else if (at) {
        schedule = parseScheduleInput(at, tz);
      } else {
        fail("No schedule provided");
      }
    } catch (err) {
      fail(`Invalid schedule: ${err instanceof Error ? err.message : err}`);
    }

    // Resolve agent: explicit flag > caller agent (from session context) > system default
    const ctx = getContext();
    const resolvedAgent = agent ?? ctx?.agentId;
    if (agent) assertCronTargetAuthorized("cron add", { agentId: agent }, asJson);

    // Resolve account in this order:
    //   1. explicit --account flag
    //   2. account the caller was actually talking through (ctx.source.accountId)
    //   3. instance explicitly mapped to the agent
    // The third step no longer falls back to "first enabled instance" — that
    // silently picked the wrong account in multi-account setups and broke
    // outbound delivery from scheduled jobs.
    // Inside an automation run, the session that lasts is the run's parent: the run's own is pruned.
    // Its account goes with it, so replies reach the parent's chat through the parent's account.
    const creatingRun =
      !isShellJob && ctx?.sessionKey && !isTriggerOwnSessionKey(ctx.sessionKey)
        ? findChildRunByChildSession(ctx.sessionKey)
        : null;
    const creatingParent = creatingRun ? resolveSession(creatingRun.parentSessionKey) : null;
    const resolvedAccount = isShellJob
      ? undefined
      : (account ??
        ctx?.source?.accountId ??
        creatingParent?.lastAccountId ??
        (resolvedAgent ? getAccountForAgent(resolvedAgent) : undefined));

    // Capture reply session from caller context (e.g., agent:comm:whatsapp:main:group:123).
    // A trigger's own session runs that trigger's fires only, so a job created
    // during one of its turns has no reply session and runs in the main one.
    let replySession = isShellJob || isTriggerOwnSessionKey(ctx?.sessionKey) ? undefined : ctx?.sessionKey;
    if (creatingRun) {
      // The parent replaces the caller's own session: the caller must be allowed to target it.
      replySession = creatingRun.parentSessionKey;
      assertCronTargetAuthorized("cron add", { agentId: resolvedAgent ?? getDefaultAgentId(), replySession }, asJson);
    }
    if (thread)
      replySession = resolveThreadReportTo(reportTo, replySession, resolvedAgent ?? getDefaultAgentId(), asJson);

    // Invalid input fails before the owner refusal (exit 3).
    const shellTimeoutMs = isShellJob ? parseCronShellTimeout(timeout) : undefined;
    const normalizedOnError = isShellJob ? normalizeCronOnError(onError) : undefined;
    const ownerPrincipal = resolveCronOwnerPrincipalForCurrentTurn();
    if (isShellJob) assertShellOwnerActsAsOperator("cron add", ownerPrincipal, asJson);

    // Create job
    const input: CronJobInput = {
      name,
      schedule,
      message: isShellJob ? "" : message!,
      agentId: resolvedAgent,
      accountId: resolvedAccount,
      replySession,
      description,
      sessionTarget: isShellJob ? "main" : thread ? "thread" : isolated ? "isolated" : "main",
      // Absent unless asked: the idempotency fingerprint of every other job stays as it was.
      ...(thread && visible ? { threadVisible: true } : {}),
      deleteAfterRun: deleteAfter,
      executionType: isShellJob ? "shell" : "agent",
      shellCommand: isShellJob ? shellCommand : undefined,
      shellTimeoutMs,
      shellEnvFile: isShellJob ? envFile : undefined,
      onError: normalizedOnError,
      ownerPrincipal,
      creatorChat: currentUserOverlayChat({ includeLifted: true }),
    };

    try {
      const observerIdempotency = resolveObserverCronIdempotencyContext();
      const creation = createCronJobIdempotently(
        input,
        idempotencyKey !== undefined
          ? { explicitKey: idempotencyKey }
          : observerIdempotency
            ? { observer: observerIdempotency }
            : undefined,
      );
      const job = creation.job;
      const runsAsWarning = job ? cronRunsAsWarning(job) : null;
      if (runsAsWarning) warnings.push(runsAsWarning);

      // Signal daemon to refresh timers
      if (creation.created) await nats.emit("ravi.cron.refresh", {});

      const payload = {
        status: creation.created ? ("created" as const) : ("deduplicated" as const),
        target: { type: "cron" as const, id: creation.targetId },
        changedCount: creation.created ? 1 : 0,
        warnings,
        job: job ? serializeCronJob(job) : null,
        ...(creation.reaction
          ? {
              idempotency: {
                keyHash: creation.reaction.keyHash,
                source: creation.reaction.keySource,
                deduplicated: !creation.created,
              },
            }
          : {}),
      };

      if (asJson) {
        printJson(payload);
      } else if (!creation.created) {
        console.log(`\n= Cron action already handled: ${creation.targetId}`);
        if (!job) console.log("  The original one-shot job has already been removed.");
        if (job && runsAsWarning) printCronRunsAs(job, runsAsWarning);
      } else {
        if (!job) fail("Created cron job could not be reloaded.");
        console.log(`\n✓ Created job: ${job.id}`);
        console.log(`  Name:       ${job.name}`);
        console.log(`  Mode:       ${job.executionType}`);
        console.log(`  Schedule:   ${describeSchedule(job.schedule)}`);
        if (job.executionType === "shell") {
          console.log(`  Timeout:    ${formatDurationMs(job.shellTimeoutMs ?? DEFAULT_CRON_SHELL_TIMEOUT_MS)}`);
        }
        if (job.nextRunAt) {
          console.log(`  Next run:   ${new Date(job.nextRunAt).toLocaleString()}`);
        }
        if (runsAsWarning) printCronRunsAs(job, runsAsWarning);
      }
      return payload;
    } catch (err) {
      fail(`Error creating job: ${err instanceof Error ? err.message : err}`);
    }
  }

  @Command({ name: "enable", description: "Enable a job" })
  @CommandAccess({ kind: "mutate", resource: "cron", action: "enable", risk: "medium" })
  @Returns(cronMutationReturnSchema)
  async enable(
    @Arg("id", { description: "Job ID" }) id: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
  ) {
    const job = dbGetCronJob(id);
    if (!job) failCronJobNotFound("cron enable", id, asJson);
    assertCronJobMutable("cron enable", id, job, asJson);
    assertHeldTurnOwnsJob("cron enable", job);

    try {
      // Recalculate nextRunAt in case job was disabled for a while
      // Passing schedule triggers recalculation in dbUpdateCronJob
      dbUpdateCronJob(id, { enabled: true, schedule: { ...job.schedule } });

      await nats.emit("ravi.cron.refresh", {});

      const updatedJob = dbGetCronJob(id)!;
      // Enabling a job that does not act as the operator says so, like add and set.
      const runsAsWarning = cronRunsAsWarning(updatedJob);
      const payload = {
        status: "enabled" as const,
        target: { type: "cron" as const, id },
        changedCount: 1,
        warnings: runsAsWarning ? [runsAsWarning] : [],
        job: serializeCronJob(updatedJob),
      };
      if (asJson) {
        printJson(payload);
      } else {
        console.log(`✓ Enabled job: ${id} (${job.name})`);
        if (updatedJob.nextRunAt) {
          console.log(`  Next run: ${new Date(updatedJob.nextRunAt).toLocaleString()}`);
        }
        if (runsAsWarning) printCronRunsAs(updatedJob, runsAsWarning);
      }
      return payload;
    } catch (err) {
      fail(`Error: ${err instanceof Error ? err.message : err}`);
    }
  }

  @Command({ name: "disable", description: "Disable a job" })
  @CommandAccess({ kind: "mutate", resource: "cron", action: "disable", risk: "medium" })
  @Returns(cronMutationReturnSchema)
  async disable(
    @Arg("id", { description: "Job ID" }) id: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
  ) {
    const job = dbGetCronJob(id);
    if (!job) failCronJobNotFound("cron disable", id, asJson);
    assertCronJobMutable("cron disable", id, job, asJson);

    try {
      dbUpdateCronJob(id, { enabled: false });
      await nats.emit("ravi.cron.refresh", {});
      const updatedJob = dbGetCronJob(id) ?? { ...job, enabled: false };
      const payload = {
        status: "disabled" as const,
        target: { type: "cron" as const, id },
        changedCount: 1,
        job: serializeCronJob(updatedJob),
      };
      if (asJson) {
        printJson(payload);
      } else {
        console.log(`✓ Disabled job: ${id} (${job.name})`);
      }
      return payload;
    } catch (err) {
      fail(`Error: ${err instanceof Error ? err.message : err}`);
    }
  }

  @Command({ name: "set", description: "Set job property" })
  @CommandAccess({ kind: "mutate", resource: "cron", action: "set", risk: "medium" })
  @Returns(cronMutationReturnSchema)
  async set(
    @Arg("id", { description: "Job ID" }) id: string,
    @Arg("key", {
      description:
        "Property: name, message, shell, exec, timeout, env-file, on-error, cron, every, tz, agent, account, description, session, reply-session, visible, delete-after",
    })
    key: string,
    @Arg("value", { description: "Property value" }) value: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
  ) {
    const job = dbGetCronJob(id);
    if (!job) failCronJobNotFound("cron set", id, asJson);
    assertCronJobMutable("cron set", id, job, asJson);
    if (key === "agent") {
      const nextAgent = value === "null" || value === "-" ? getDefaultAgentId() : value;
      assertCronTargetAuthorized("cron set", { agentId: nextAgent }, asJson);
    }
    if (key === "shell" || key === "exec" || key === "env-file") assertShellAutomationAuthorized("cron set");
    if (!CRON_OWNER_KEEP_KEYS.has(key)) assertCronCreatorBindable("cron set");
    else assertHeldTurnOwnsJob("cron set", job);
    if (key === "reply-session" && value !== "null" && value !== "-") {
      assertCronTargetAuthorized("cron set", { agentId: cronJobOwnerId(job), replySession: value }, asJson);
    }
    const ownerUpdate = cronOwnerUpdateForSet(key, job);
    // A shell run's context lives as long as its timeout: only someone who
    // acts as the operator may change how long a shell job's key stays valid.
    if (job.executionType === "shell" && key === "timeout") {
      // Invalid input fails first, as a usage error (exit 2), before the owner refusal (exit 3).
      if (value !== "null" && value !== "-") assertValidCronShellTimeout("cron set", value, asJson);
      assertShellOwnerActsAsOperator("cron set", resolveCronOwnerPrincipalForCurrentTurn(), asJson);
    }
    // Setting a command, or a change that moves a shell job to another owner,
    // must leave it with an owner that acts as the operator. Other edits of an
    // existing shell job stay possible: the runner refuses to run it anyway.
    const setsCommand = key === "shell" || key === "exec";
    const reownsShell = job.executionType === "shell" && key !== "message" && "ownerPrincipal" in ownerUpdate;
    if (setsCommand || reownsShell) {
      // Invalid input fails before the owner refusal (exit 3).
      if (!CRON_SET_KEYS.has(key) && !CRON_SET_KEY_ALIASES.has(key)) failUnknownCronSetKey(key);
      if (key === "timeout" && value !== "null" && value !== "-") parseCronShellTimeout(value);
      if (key === "on-error") normalizeCronOnError(value);
      const nextOwner = "ownerPrincipal" in ownerUpdate ? ownerUpdate.ownerPrincipal : job.ownerPrincipal;
      assertShellOwnerActsAsOperator("cron set", nextOwner ?? null, asJson);
    }

    try {
      let normalizedValue: unknown = value;
      const logHuman = (message: string) => {
        if (!asJson) console.log(message);
      };
      const update = (updates: Partial<CronJob>) => dbUpdateCronJob(id, { ...updates, ...ownerUpdate });

      switch (key) {
        case "name":
          update({ name: value });
          logHuman(`✓ Name set: ${id} -> ${value}`);
          break;

        case "message":
          update({
            executionType: "agent",
            message: value,
            shellCommand: undefined,
            shellTimeoutMs: undefined,
            shellEnvFile: undefined,
            onError: undefined,
          });
          logHuman(`✓ Message set: ${id}`);
          break;

        case "shell":
        case "exec": {
          // A new owner does not inherit the env file someone else chose (it
          // is loaded over the command's environment, PATH included) nor the
          // session that receives the command's output when it fails.
          const changesOwner = "ownerPrincipal" in ownerUpdate;
          const dropsEnvFile = changesOwner && Boolean(job.shellEnvFile);
          const dropsOnError = changesOwner && Boolean(job.onError);
          update({
            executionType: "shell",
            message: "",
            shellCommand: value,
            ...(dropsEnvFile ? { shellEnvFile: undefined } : {}),
            ...(dropsOnError ? { onError: undefined } : {}),
          });
          logHuman(`✓ Shell command set: ${id}`);
          if (dropsEnvFile) logHuman("  Env file cleared: set it again with `ravi cron set <id> env-file <path>`.");
          if (dropsOnError)
            logHuman("  Error target cleared: set it again with `ravi cron set <id> on-error <target>`.");
          break;
        }

        case "timeout": {
          if (job.executionType !== "shell") {
            fail("timeout only applies to shell cron jobs");
          }
          const shellTimeoutMs = value === "null" || value === "-" ? undefined : parseCronShellTimeout(value);
          update({ shellTimeoutMs });
          normalizedValue = shellTimeoutMs ?? null;
          logHuman(`✓ Shell timeout set: ${id} -> ${shellTimeoutMs ? formatDurationMs(shellTimeoutMs) : "(default)"}`);
          break;
        }

        case "env-file": {
          if (job.executionType !== "shell") {
            fail("env-file only applies to shell cron jobs");
          }
          const shellEnvFile = value === "null" || value === "-" ? undefined : value;
          update({ shellEnvFile });
          normalizedValue = shellEnvFile ?? null;
          logHuman(`✓ Shell env file set: ${id} -> ${shellEnvFile ?? "(none)"}`);
          break;
        }

        case "on-error": {
          if (job.executionType !== "shell") {
            fail("on-error only applies to shell cron jobs");
          }
          const normalizedOnError = normalizeCronOnError(value);
          update({ onError: normalizedOnError });
          normalizedValue = normalizedOnError ?? null;
          logHuman(`✓ On-error action set: ${id} -> ${normalizedOnError ?? "(none)"}`);
          break;
        }

        case "cron": {
          if (!isValidCronExpression(value)) {
            fail(`Invalid cron expression: ${value}`);
          }
          const schedule: CronSchedule = { type: "cron", cron: value, timezone: job.schedule.timezone };
          update({ schedule });
          normalizedValue = schedule;
          logHuman(`✓ Cron set: ${id} -> ${value}`);
          break;
        }

        case "every": {
          const ms = parseDurationMs(value);
          const schedule: CronSchedule = { type: "every", every: ms };
          update({ schedule });
          normalizedValue = schedule;
          logHuman(`✓ Interval set: ${id} -> ${formatDurationMs(ms)}`);
          break;
        }

        case "tz":
        case "timezone": {
          if (job.schedule.type !== "cron") {
            fail(`Timezone only applies to cron schedules, not ${job.schedule.type}`);
          }
          const timezone = value === "null" || value === "-" ? undefined : value;
          if (timezone) {
            // Validate timezone
            try {
              Intl.DateTimeFormat(undefined, { timeZone: timezone });
            } catch {
              fail(`Invalid timezone: ${timezone}`);
            }
          }
          const schedule: CronSchedule = { ...job.schedule, timezone };
          update({ schedule });
          normalizedValue = timezone ?? null;
          logHuman(`✓ Timezone set: ${id} -> ${timezone ?? "(system default)"}`);
          break;
        }

        case "agent": {
          const agentId = value === "null" || value === "-" ? undefined : value;
          if (agentId) {
            const ag = getAgent(agentId);
            if (!ag) {
              fail(`Agent not found: ${agentId}`);
            }
          }
          if (job.sessionTarget === "thread" && job.replySession) {
            // A thread job's runs report to a session of its own agent: the pair stays valid.
            resolveThreadReportTo(undefined, job.replySession, agentId ?? getDefaultAgentId(), asJson);
          }
          update({ agentId });
          normalizedValue = agentId ?? null;
          logHuman(`✓ Agent set: ${id} -> ${agentId ?? "(default)"}`);
          break;
        }

        case "account": {
          const accountId = value === "null" || value === "-" ? undefined : value;
          update({ accountId });
          normalizedValue = accountId ?? null;
          logHuman(`✓ Account set: ${id} -> ${accountId ?? "(auto)"}`);
          break;
        }

        case "description":
          normalizedValue = value === "null" || value === "-" ? null : value;
          update({ description: normalizedValue === null ? undefined : value });
          logHuman(`✓ Description set: ${id}`);
          break;

        case "session": {
          const validValues = ["main", "thread", "isolated"];
          if (!validValues.includes(value)) {
            fail(`Invalid session value: ${value}. Valid: main, thread (isolated is deprecated)`);
          }
          if (value !== "main" && job.executionType === "shell") {
            fail(`session ${value} is only valid for agent cron jobs`);
          }
          if (value === "thread" && job.replySession) {
            // The runs report to the job's reply session, which must be one of the job agent's own.
            resolveThreadReportTo(undefined, job.replySession, job.agentId ?? getDefaultAgentId(), asJson);
          }
          if (value === "isolated") {
            logHuman("Warning: session isolated is deprecated: every run shares one session. Use: session thread");
          }
          // Visible runs are a thread job's: leaving thread mode turns them off.
          update({
            sessionTarget: value as "main" | "isolated" | "thread",
            ...(value !== "thread" && job.threadVisible ? { threadVisible: false } : {}),
          });
          logHuman(`✓ Session set: ${id} -> ${value}`);
          break;
        }

        case "visible": {
          const normalizedBooleanInput = value.toLowerCase();
          if (!["true", "false", "yes", "no", "on", "off", "1", "0"].includes(normalizedBooleanInput)) {
            fail(`Invalid boolean value: ${value}. Use: true, false, yes, no, on, off, 1, 0`);
          }
          const visible = ["true", "yes", "on", "1"].includes(normalizedBooleanInput);
          if (visible && job.sessionTarget !== "thread") {
            fail(`visible applies to thread jobs only. Set it with: ravi cron set ${id} session thread`);
          }
          update({ threadVisible: visible });
          normalizedValue = visible;
          logHuman(
            visible
              ? `✓ Visible set: ${id} -> yes (each run shows where its report-to session answers, seen by that chat)`
              : `✓ Visible set: ${id} -> no (runs stay unseen; only their return reaches the report-to session)`,
          );
          break;
        }

        case "reply-session": {
          let replySession = value === "null" || value === "-" ? undefined : value;
          if (job.sessionTarget === "thread" && replySession) {
            // Stored by key, and only a session of the job's own agent: its runs report there.
            replySession = resolveThreadReportTo(undefined, replySession, job.agentId ?? getDefaultAgentId(), asJson);
          }
          update({ replySession });
          normalizedValue = replySession ?? null;
          logHuman(`✓ Reply session set: ${id} -> ${replySession ?? "(auto)"}`);
          break;
        }

        case "delete-after": {
          const normalizedBooleanInput = value.toLowerCase();
          const boolValue = normalizedBooleanInput === "true" || normalizedBooleanInput === "yes" || value === "1";
          if (!["true", "false", "yes", "no", "1", "0"].includes(normalizedBooleanInput)) {
            fail(`Invalid boolean value: ${value}. Use: true, false, yes, no, 1, 0`);
          }
          update({ deleteAfterRun: boolValue });
          normalizedValue = boolValue;
          logHuman(`✓ Delete-after set: ${id} -> ${boolValue ? "yes" : "no"}`);
          break;
        }

        default:
          failUnknownCronSetKey(key);
      }

      // Signal daemon to refresh timers
      await nats.emit("ravi.cron.refresh", {});

      const updatedJob = dbGetCronJob(id);
      const runsAsWarning = updatedJob ? cronRunsAsWarning(updatedJob) : null;
      const payload = {
        status: "updated" as const,
        target: { type: "cron" as const, id },
        changedCount: 1,
        property: key,
        value: normalizedValue,
        warnings: runsAsWarning ? [runsAsWarning] : [],
        job: updatedJob ? serializeCronJob(updatedJob) : null,
      };
      if (asJson) {
        printJson(payload);
      } else if (updatedJob && runsAsWarning) {
        printCronRunsAs(updatedJob, runsAsWarning);
      }
      return payload;
    } catch (err) {
      fail(`Error: ${err instanceof Error ? err.message : err}`);
    }
  }

  @Command({ name: "run", description: "Manually run a job (ignores schedule)" })
  @CommandAccess({
    kind: "mutate",
    resource: "cron",
    action: "run",
    risk: "high",
    requiresConfirmation: true,
  })
  @Returns(cronMutationReturnSchema)
  async run(
    @Arg("id", { description: "Job ID" }) id: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
    @Option({
      flags: "--execute",
      description: "Actually trigger the job now; default is a dry-run that only shows the plan (exit 3)",
    })
    execute?: boolean,
  ) {
    const job = dbGetCronJob(id);
    if (!job) failCronJobNotFound("cron run", id, asJson);
    assertCronJobMutable("cron run", id, job, asJson);
    assertHeldTurnOwnsJob("cron run", job);

    if (execute !== true) {
      // Write brake (Manual v2 7.8): `cron run` fires the REAL job right now,
      // outside its schedule — agent execution (or a shell command) with real
      // side effects. Dry-run by default: show only safe job metadata, never
      // the message or shell command that would fire, before emitting the
      // trigger.
      contractDryRun(
        "cron run",
        {
          jobId: id,
          executionType: job.executionType ?? "agent",
          scheduleType: job.schedule.type,
          ...(job.executionType === "shell"
            ? {
                shellCommandPresent: Boolean(job.shellCommand?.trim()),
                shellCommandChars: job.shellCommand?.length ?? 0,
              }
            : {
                messageChars: job.message?.length ?? 0,
                agentId: job.agentId ?? getDefaultAgentId(),
                sessionTarget: job.sessionTarget,
              }),
        },
        { asJson },
      );
    }

    if (!asJson) {
      console.log(`\nTriggering job: ${job.name}`);
    }

    try {
      // Send trigger signal to daemon
      await nats.emit("ravi.cron.trigger", { jobId: id });
      const payload = {
        status: "triggered" as const,
        target: { type: "cron" as const, id },
        changedCount: 0,
        job: serializeCronJob(job),
      };
      if (asJson) {
        printJson(payload);
      } else {
        console.log("✓ Job triggered");
        console.log("  Check daemon logs: ravi daemon logs -f");
      }
      return payload;
    } catch (err) {
      fail(`Error: ${err instanceof Error ? err.message : err}`);
    }
  }

  @Command({ name: "rm", description: "Delete a job", aliases: ["delete", "remove"] })
  @CommandAccess({ kind: "mutate", resource: "cron", action: "rm", risk: "destructive", requiresConfirmation: true })
  @Returns(cronMutationReturnSchema)
  async rm(
    @Arg("id", { description: "Job ID" }) id: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
    @Option({
      flags: "--execute",
      description: "Actually delete the job; default is a dry-run that only shows the plan (exit 3)",
    })
    execute?: boolean,
  ) {
    const job = dbGetCronJob(id);
    if (!job) failCronJobNotFound("cron rm", id, asJson);
    assertCronJobMutable("cron rm", id, job, asJson);
    // Deleting another owner's job cannot be undone by that owner, unlike disabling it.
    assertHeldTurnOwnsJob("cron rm", job);

    if (execute !== true) {
      // Write brake (Manual v2 7.8): deleting a job is destructive (schedule
      // and config are gone), so dry-run by default and exit 3 before any
      // state change.
      contractDryRun(
        "cron rm",
        {
          jobId: id,
          executionType: job.executionType ?? "agent",
          scheduleType: job.schedule.type,
          enabled: job.enabled,
        },
        { asJson },
      );
    }

    try {
      dbDeleteCronJob(id);
      await nats.emit("ravi.cron.refresh", {});
      const payload = {
        status: "deleted" as const,
        target: { type: "cron" as const, id },
        changedCount: 1,
        job: serializeCronJob(job),
      };
      if (asJson) {
        printJson(payload);
      } else {
        console.log(`✓ Deleted job: ${id} (${job.name})`);
      }
      return payload;
    } catch (err) {
      fail(`Error: ${err instanceof Error ? err.message : err}`);
    }
  }

  @Command({
    name: "ack-failures",
    description: "Mark failed runs as reported without notifying the owner (dry-run by default)",
  })
  @CommandAccess({
    kind: "mutate",
    resource: "cron",
    action: "ack-failures",
    risk: "medium",
    requiresConfirmation: true,
  })
  @Returns(cronFailureAckReturnSchema)
  async ackFailures(
    @Option({ flags: "--job <id>", description: "Only this job's failed runs" }) jobId?: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
    @Option({
      flags: "--execute",
      description: "Actually mark the runs reported; default is a dry-run that lists them (exit 3)",
    })
    execute?: boolean,
  ) {
    if (jobId !== undefined && !jobId.trim()) {
      // A blank filter must never widen into "every job".
      contractFail("cron ack-failures", "USAGE_ERROR", "--job needs a job id", {
        asJson,
        exitCode: CONTRACT_EXIT_USAGE,
        details: { suggestedAction: "omit --job to settle every job you can modify, or pass one job id" },
        diagnostic: errorDiagnostic("--job needs a job id", { operation: "cron ack-failures" }),
      });
    }
    const scopeCtx = getScopeContext();
    const plan = planCronFailureAck({
      jobId: jobId?.trim() || undefined,
      // Settling needs modify authority, and the caller must also be able to see the job:
      // the plan lists job names and failure history.
      canAck: (owner) => {
        const ownerId = cronJobOwnerId({ agentId: owner ?? undefined });
        return canAccessResource(scopeCtx, ownerId, "read") && canAccessResource(scopeCtx, ownerId, "mutate");
      },
    });
    const jobs = plan.jobs.map((job) => ({
      jobId: job.jobId,
      name: job.name,
      ownerAgentId: job.ownerAgentId,
      runs: job.runIds.length,
      oldestAt: new Date(job.oldestAt).toISOString(),
      newestAt: new Date(job.newestAt).toISOString(),
    }));

    if (execute !== true) {
      // Write brake: settling a report means the owner never hears about that failure.
      contractDryRun(
        "cron ack-failures",
        { pending: plan.pending, selected: plan.selected, denied: plan.denied, jobs },
        { asJson },
      );
    }

    const settled = applyCronFailureAck(plan);
    const payload = {
      status: "acknowledged" as const,
      target: { type: "cron" as const, id: jobId?.trim() || "*" },
      changedCount: settled,
      pending: plan.pending,
      denied: plan.denied,
      jobs,
    };
    if (asJson) {
      printJson(payload);
    } else {
      console.log(`✓ Marked ${settled} failed run(s) as reported; nothing was sent.`);
      if (plan.denied > 0) console.log(`  ${plan.denied} run(s) of jobs you cannot modify were left pending.`);
    }
    return payload;
  }
}

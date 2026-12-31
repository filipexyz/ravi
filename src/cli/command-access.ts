import { getContext } from "./context.js";
import { CONSOLE_CONTROL_KIND } from "../console-control/kind.js";
import { consoleControlRefusal } from "../console-control/eligibility.js";
import { currentConsoleInvocation, authorizeConsoleCommand } from "../sdk/gateway/console-context.js";
import type { CommandAccessOptions, ScopeType } from "./decorators.js";
import {
  authorizePermission,
  findApprovalRequirement,
  materializeSubjectCapabilities,
  type PermissionProviderDecision,
} from "../permissions/provider-runtime.js";
import { buildAuditContextProvenance } from "../permissions/audit-provenance.js";
import { recordAndEmitPermissionDenial } from "../permissions/denials.js";
import { enforceScopeCheck } from "../permissions/scope.js";
import {
  buildAuthorizationGuidance,
  formatAuthorizationGuidanceLines,
  type AuthorizationCapability,
} from "../permissions/authorization-guidance.js";
import { RAVI_CONTEXT_KEY_ENV } from "../runtime/context-registry.js";
import { RAVI_AUTOMATION_PRINCIPAL_ENV, readSpawnedAutomationPrincipal } from "../runtime/turn-origin.js";
import { isRuntimeContextLive } from "../runtime/context-liveness.js";
import {
  isJobContinuationContext,
  JOB_CONTINUATION_DENIED,
  jobContinuationAllowsCommand,
  jobContinuationDenialMessage,
  readJobContinuation,
} from "../runtime/job-continuation-meta.js";
import { recordJobAuthDenial } from "../jobs/continuation.js";
import type {
  CapabilityContextLike,
  PermissionProviderCliCommandOperation,
  PermissionProviderCommandAccess,
  PermissionProviderRequest,
} from "../permissions/provider-types.js";

/**
 * Where a command runs from. `channel-command` is a person typing a command in
 * a chat channel, whichever channel: the channel adapter resolves the sender to
 * a verified contact, and the authority is that contact, never an agent's
 * runtime context and never the local operator. The core does not know which
 * channel it was; adapters feed it.
 */
export type CliCommandAccessSource = "cli" | "tool" | "gateway" | "channel-command";

export interface CliCommandAccessInput {
  canonicalName?: string;
  group: string;
  command: string;
  access?: CommandAccessOptions;
  input?: Record<string, unknown>;
  source: CliCommandAccessSource;
  /** Accounting only, after authorization has already denied the command. */
  callerJobId?: string;
  /** The contact a `channel-command` acts for. Required for that source, ignored by the others. */
  subject?: { type: "contact"; id: string };
}

/**
 * Why the authority itself, not a missing grant, refused the command. A runtime
 * context revoked or expired mid-call (a turn that closed under a long-running
 * command) is not a grant problem: a new grant cannot fix it, rerunning from a
 * live turn does.
 */
export const RUNTIME_CONTEXT_INACTIVE = "runtime_context_inactive";

export interface CliCommandAccessDenialDetails {
  stage: "command_access";
  capability?: string;
  /** Present when the authority was refused for a reason other than a missing grant. */
  reason?: typeof RUNTIME_CONTEXT_INACTIVE | typeof JOB_CONTINUATION_DENIED;
  contextId?: string;
  [key: string]: unknown;
}

export interface CliCommandAccessResult {
  allowed: boolean;
  errorMessage: string;
  decision?: PermissionProviderDecision;
  attempted: PermissionProviderDecision[];
  /** Structured denial details shared by CLI, tool and gateway surfaces. */
  denialDetails?: CliCommandAccessDenialDetails;
}

export interface CliCommandAuthorizationInput extends CliCommandAccessInput {
  scope: ScopeType;
}

/**
 * The Console control credential is bound to its allowlist wherever it authenticates, not only in the relay: a call made
 * with the key directly on the gateway, or a command re-dispatched under its context, gets the same refusal. A command
 * this layer cannot name is refused (fail closed).
 */
function consoleControlCommandDenial(input: CliCommandAccessInput): CliCommandAccessResult | null {
  if (getContext()?.context?.kind !== CONSOLE_CONTROL_KIND) return null;
  const name = input.canonicalName ?? `${input.group.replaceAll("_", ".")}.${input.command}`;
  const refused = consoleControlRefusal({ fullName: name, scope: "open", cliOnly: false, access: input.access });
  if (!refused) return null;
  return {
    allowed: false,
    errorMessage: `Permission denied: ${input.group} ${input.command} is not available through Console control (${refused})`,
    attempted: [],
    denialDetails: commandAccessDenialDetails(input),
  };
}

/** Apply command-declared audit redactions without mutating the invocation. */
export function redactCommandAccessInput(
  access: Pick<CommandAccessOptions, "redactions"> | undefined,
  input: Record<string, unknown>,
): Record<string, unknown> {
  const redactions = new Set(access?.redactions ?? []);
  if (redactions.size === 0) return input;
  const redacted = { ...input };
  for (const field of redactions) {
    if (field in redacted) redacted[field] = "[REDACTED]";
  }
  return redacted;
}

export function enforceCliCommandAuthorization(input: CliCommandAuthorizationInput): CliCommandAccessResult {
  const accessResult = enforceCliCommandAccess(input);
  if (!accessResult.allowed || input.scope !== "superadmin") return accessResult;

  const boundary = enforceScopeCheck("superadmin", input.group, input.command);
  if (boundary.allowed) return accessResult;

  return {
    allowed: false,
    errorMessage: boundary.errorMessage,
    decision: accessResult.decision,
    attempted: accessResult.attempted,
    denialDetails: commandAccessDenialDetails(input),
  };
}

export function enforceCliCommandAccess(input: CliCommandAccessInput): CliCommandAccessResult {
  // Every access check, the nested ones a handler makes for another command included, holds the control key to its list.
  const consoleControlDenial = consoleControlCommandDenial(input);
  if (consoleControlDenial) return consoleControlDenial;
  // A channel command's authority is its contact, even if the daemon loop that
  // runs it happened to sit inside a Console invocation.
  const invocation = input.source === "channel-command" ? undefined : currentConsoleInvocation();
  if (invocation) return authorizeConsoleCommand(invocation, input);
  if (!input.access) {
    return {
      allowed: false,
      errorMessage: `Permission denied: command ${formatCommand(input)} is missing @CommandAccess metadata`,
      attempted: [],
      denialDetails: commandAccessDenialDetails(input),
    };
  }
  const inputWithAccess: CliCommandAccessInput & { access: CommandAccessOptions } = { ...input, access: input.access };

  const authority = resolveCommandAccessAuthority(input.source, inputWithAccess.access, input.subject, input);
  if (!authority.allowed) {
    const command = `${input.group} ${input.command}`;
    if (authority.inactiveContext) {
      recordInactiveContextDenial(inputWithAccess, authority.inactiveContext);
      // A job still running under a context that died (its cap, an
      // eligibility revoke) closes `failed` with this reason, never silently.
      recordJobAuthDenial(authority.inactiveContext.contextId, input.callerJobId, command, RUNTIME_CONTEXT_INACTIVE);
    }
    if (authority.jobContinuationContext) {
      recordInactiveContextDenial(inputWithAccess, authority.jobContinuationContext, JOB_CONTINUATION_DENIED);
      recordJobAuthDenial(
        authority.jobContinuationContext.contextId,
        input.callerJobId,
        command,
        JOB_CONTINUATION_DENIED,
      );
    }
    return {
      allowed: false,
      errorMessage: authority.errorMessage,
      attempted: [],
      denialDetails: {
        ...commandAccessDenialDetails(input),
        ...(authority.inactiveContext
          ? { reason: RUNTIME_CONTEXT_INACTIVE, contextId: authority.inactiveContext.contextId }
          : {}),
        ...(authority.jobContinuationContext
          ? { reason: JOB_CONTINUATION_DENIED, contextId: authority.jobContinuationContext.contextId }
          : {}),
      },
    };
  }

  const operation = buildCliCommandOperation(inputWithAccess);
  const attempted: PermissionProviderDecision[] = [];

  const candidates = commandAccessCandidates(inputWithAccess);
  const requestFor = (candidate: AuthorizationCapability): PermissionProviderRequest => ({
    ...authority.request,
    permission: candidate.permission,
    objectType: candidate.objectType,
    objectId: candidate.objectId,
    operation,
  });

  for (const candidate of candidates) {
    const decision = authorizePermission(requestFor(candidate));
    attempted.push(decision);
    if (decision.allowed) {
      // Aprovação exigida para QUALQUER candidato vale para o comando: um
      // candidato liberado (ex.: o legado execute:group:<grupo>) não pode passar
      // por fora dela, nem o deny de outro provider esconder a exigência.
      const approval = findApprovalRequirement(candidates.map(requestFor));
      if (!approval) return { allowed: true, errorMessage: "", decision, attempted };
      attempted.push(approval);
      break;
    }
    if (decision.decision === "needs_approval") break;
  }

  const last = attempted[attempted.length - 1];
  const needsApproval = last?.decision === "needs_approval";
  const errorMessage = needsApproval
    ? buildCommandAccessApprovalMessage(inputWithAccess, authority.label, last)
    : buildCommandAccessDenialMessage(inputWithAccess, authority.label);
  recordCliCommandAccessDenial(inputWithAccess, authority, attempted, operation, errorMessage, needsApproval);

  return {
    allowed: false,
    errorMessage,
    decision: last,
    attempted,
    denialDetails: commandAccessDenialDetails(input),
  };
}

/** Structured denial shared by every surface so `details` stays identical. */
function commandAccessDenialDetails(input: CliCommandAccessInput): CliCommandAccessDenialDetails {
  if (!input.access) return { stage: "command_access" };
  return {
    stage: "command_access",
    capability: canonicalCommandAccessCapability({
      group: input.group,
      command: input.command,
      access: input.access,
      input: input.input,
    }),
  };
}

/**
 * `needs_approval` não tem canal humano no caminho do CLI (processo curto e
 * síncrono), então nega — mas diz o motivo real. A orientação de grant do
 * Ravi fica de fora: um grant local não supera a exigência de aprovação.
 */
function buildCommandAccessApprovalMessage(
  input: CliCommandAccessInput & { access: CommandAccessOptions },
  authorityLabel: string,
  decision: PermissionProviderDecision,
): string {
  return [
    `Approval required: ${authorityLabel} cannot execute ${formatCommand(input)} (${input.access.kind} ${input.access.resource}.${input.access.action}, risk ${input.access.risk})`,
    `${decision.providerId}@${decision.providerVersion} (${decision.reasonCode}) requires human approval for ${decision.permission}:${decision.objectType}:${decision.objectId}.`,
    approvalRequiredHint(input.access),
  ].join("\n");
}

const APPROVAL_REQUIRED_HINT =
  "The CLI cannot request approval inline; ask the authority to reissue the scope without requiresApproval";

function approvalRequiredHint(access: CommandAccessOptions): string {
  if (access.localOperator !== false) return `${APPROVAL_REQUIRED_HINT}, or have the operator run it.`;
  return [
    `${APPROVAL_REQUIRED_HINT}, then retry with an authorized runtime context through the gateway/agent.`,
    access.notes,
  ]
    .filter(Boolean)
    .join("\n");
}

function buildCommandAccessDenialMessage(
  input: CliCommandAccessInput & { access: CommandAccessOptions },
  authorityLabel: string,
): string {
  const guidance = buildCommandAccessGuidance(input, subjectFromAuthorityLabel(authorityLabel));
  return [
    `Permission denied: ${authorityLabel} cannot execute ${formatCommand(input)} (${input.access.kind} ${input.access.resource}.${input.access.action}, risk ${input.access.risk})`,
    ...formatAuthorizationGuidanceLines(guidance),
  ].join("\n");
}

export function listCliCommandAccessCandidates(
  input: CliCommandAccessInput & { access: CommandAccessOptions },
): AuthorizationCapability[] {
  return commandAccessCandidates(input);
}

/** Canonical capability the command access check asks for (the same one the denial message names). */
export function canonicalCommandAccessCapability(input: {
  group: string;
  command: string;
  access: CommandAccessOptions;
  input?: Record<string, unknown>;
}): string {
  const capability = commandAccessCapability(input);
  return `${capability.permission}:${capability.objectType}:${capability.objectId}`;
}

export function buildCliCommandOperation(input: CliCommandAccessInput): PermissionProviderCliCommandOperation {
  if (!input.access) {
    throw new Error(`Command ${formatCommand(input)} is missing @CommandAccess metadata`);
  }
  return {
    kind: "cli-command",
    source: input.source,
    group: input.group,
    command: input.command,
    fullName: `${input.group}.${input.command}`,
    access: normalizeAccess(input.access),
    input: selectCommandAccessInput(input.access, input.input ?? {}),
  };
}

function resolveCommandAccessAuthority(
  source: CliCommandAccessSource,
  access: CommandAccessOptions,
  subject: CliCommandAccessInput["subject"] | undefined,
  input: { group: string; command: string; input?: Record<string, unknown> },
):
  | {
      allowed: true;
      label: string;
      request: Pick<PermissionProviderRequest, "context" | "subject" | "localOperator" | "capabilities">;
    }
  | {
      allowed: false;
      errorMessage: string;
      inactiveContext?: NonNullable<ReturnType<typeof getContext>>["context"];
      jobContinuationContext?: NonNullable<ReturnType<typeof getContext>>["context"];
    } {
  if (source === "channel-command") {
    // The person and nothing else: no ambient context, no agent ceiling, no
    // local operator. Without a resolved contact there is no authority.
    const contactId = subject?.type === "contact" ? subject.id.trim() : "";
    if (!contactId) {
      return {
        allowed: false,
        errorMessage: "Permission denied: a channel command requires a resolved contact",
      };
    }
    // A contact holds what its tags and grants materialize to, the same
    // capabilities an approval click is checked against (approval/grantor.ts).
    // `subject` rides along so a configured external authority sees who acts.
    return {
      allowed: true,
      label: `contact:${contactId}`,
      request: {
        subject: { type: "contact", id: contactId },
        capabilities: materializeSubjectCapabilities("contact", contactId),
      },
    };
  }
  const ctx = getContext();
  const hasContextKey = Boolean(process.env[RAVI_CONTEXT_KEY_ENV]?.trim());
  const useRuntimeContext = source !== "cli" || hasContextKey;
  // A turn that ended while a detached job it registered still runs leaves
  // its context held for that job (`jobs/continuation.ts`): a short allowlist
  // of reads, by name (never the `read` label), and the job itself, by id.
  // The capabilities stay the turn's; this only filters.
  if (
    useRuntimeContext &&
    ctx?.context &&
    isJobContinuationContext(ctx.context) &&
    isRuntimeContextLive(ctx.context, Date.now(), { allowJobContinuation: true }) &&
    !jobContinuationAllowsCommand({
      group: input.group,
      command: input.command,
      input: input.input,
      continuation: readJobContinuation(ctx.context.metadata),
    })
  ) {
    return {
      allowed: false,
      errorMessage: jobContinuationDenialMessage(ctx.context.contextId, `${input.group} ${input.command}`),
      jobContinuationContext: ctx.context,
    };
  }
  if (
    useRuntimeContext &&
    ctx?.context &&
    !isRuntimeContextLive(ctx.context, Date.now(), { allowJobContinuation: true })
  ) {
    return {
      allowed: false,
      errorMessage: `Permission denied: runtime context ${ctx.context.contextId} is revoked or expired`,
      inactiveContext: ctx.context,
    };
  }
  if (useRuntimeContext && ctx?.context) {
    const agentId = ctx.agentId ?? ctx.context.agentId;
    const context: CapabilityContextLike = {
      ...ctx.context,
      agentId: ctx.context.agentId ?? agentId,
    };
    return {
      allowed: true,
      label: `agent:${context.agentId ?? agentId ?? "unknown"}`,
      request: { context },
    };
  }

  // A context key that does not resolve (unknown, revoked, expired, or from
  // another install) must not degrade into the local operator.
  if (source !== "cli" || hasContextKey) {
    return {
      allowed: false,
      errorMessage: "Permission denied: command execution requires a resolved runtime principal",
    };
  }

  if (access.localOperator === false) {
    return {
      allowed: false,
      errorMessage: ["Permission denied: local operator is not allowed for this command", access.notes]
        .filter(Boolean)
        .join(". "),
    };
  }

  // `ravi jobs run` is open to agents, and a job carries the automation marker
  // and no context key. Without this check `ravi` inside a job resolved to the
  // local operator and an agent could grant itself full access. Shell cron and
  // shell triggers are different: they run only when their owner acts as the
  // operator (CRON_SHELL_NOT_OPERATOR, TRIGGER_SHELL_NOT_OPERATOR), so they
  // keep the operator. A marker that is not a well-formed cron or trigger
  // principal fails closed. Removing the marker defeats this: it closes the
  // easy path, it is not an OS boundary.
  // Present at all counts, even blank: a terminal never sets it.
  if (process.env[RAVI_AUTOMATION_PRINCIPAL_ENV] !== undefined) {
    const automationPrincipal = readSpawnedAutomationPrincipal(process.env);
    const operatorOwnedAutomation =
      automationPrincipal?.startsWith("automation:cron:") || automationPrincipal?.startsWith("automation:trigger:");
    if (!operatorOwnedAutomation) {
      return {
        allowed: false,
        errorMessage: `Permission denied: ${automationPrincipal ?? "an automation process"} is not the local operator; run it with a runtime context key`,
      };
    }
  }

  return {
    allowed: true,
    label: "local operator",
    request: { localOperator: true },
  };
}

function commandObjectCandidates(group: string, command: string): string[] {
  return [`${group}_${command}`, group];
}

function commandAccessCandidates(input: CliCommandAccessInput & { access: CommandAccessOptions }): Array<{
  permission: string;
  objectType: string;
  objectId: string;
}> {
  const semanticCandidates = [
    {
      permission: input.access.kind,
      objectType: input.access.resource,
      objectId: input.access.action,
    },
    {
      permission: input.access.kind,
      objectType: input.access.resource,
      objectId: "*",
    },
    {
      permission: input.access.kind,
      objectType: `${input.access.resource}.${input.access.action}`,
      objectId: "*",
    },
  ];

  const concreteResourceCandidates = commandAccessConcreteResourceCandidates(input);
  if (input.access.requireConcreteResource) {
    return concreteResourceCandidates;
  }
  const retiredGroup = input.access.retiredLegacyGroups?.includes(input.group) ?? false;
  const legacyObjectIds = retiredGroup ? [] : commandObjectCandidates(input.group, input.command);
  const legacyCandidates = legacyObjectIds.map((objectId) => ({
    permission: "execute",
    objectType: "group",
    objectId,
  }));

  return dedupeCandidates([...semanticCandidates, ...concreteResourceCandidates, ...legacyCandidates]);
}

function commandAccessConcreteResourceCandidates(input: {
  access: CommandAccessOptions;
  input?: Record<string, unknown>;
}): Array<{
  permission: string;
  objectType: string;
  objectId: string;
}> {
  const resourceInputKey = input.access.resourceId;
  if (!resourceInputKey) return [];
  const resourceIdValue = input.input?.[resourceInputKey];
  if (typeof resourceIdValue !== "string") return [];
  const objectId = resourceIdValue.trim();
  if (!objectId) return [];
  if (input.access.resourceIdPattern) {
    try {
      if (!new RegExp(input.access.resourceIdPattern).test(objectId)) return [];
    } catch {
      return [];
    }
  }
  return [
    {
      permission: input.access.kind,
      objectType: commandAccessConcreteResourceType(input.access.resource),
      objectId,
    },
  ];
}

function commandAccessConcreteResourceType(resource: string): string {
  if (resource === "tasks") return "task";
  return resource;
}

function dedupeCandidates(
  candidates: Array<{ permission: string; objectType: string; objectId: string }>,
): Array<{ permission: string; objectType: string; objectId: string }> {
  const seen = new Set<string>();
  const result: Array<{ permission: string; objectType: string; objectId: string }> = [];
  for (const candidate of candidates) {
    const key = `${candidate.permission}:${candidate.objectType}:${candidate.objectId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(candidate);
  }
  return result;
}

/**
 * A revoked or expired context used to leave no audit row, so a long command
 * killed by its own turn ending looked as if nothing had been denied.
 */
function recordInactiveContextDenial(
  input: CliCommandAccessInput & { access: CommandAccessOptions },
  context: NonNullable<ReturnType<typeof getContext>>["context"],
  denialReason: typeof RUNTIME_CONTEXT_INACTIVE | typeof JOB_CONTINUATION_DENIED = RUNTIME_CONTEXT_INACTIVE,
): void {
  if (!context) return;
  // Take the parts, never split the joined string: a concrete resource id may itself contain ":".
  const { permission, objectType, objectId } = commandAccessCapability(input);
  const capability = `${permission}:${objectType}:${objectId}`;
  const command = `${input.group} ${input.command}`;
  const reason =
    denialReason === JOB_CONTINUATION_DENIED
      ? `runtime context ${context.contextId} is held for a detached job: an allowlist of reads and the job itself only`
      : `runtime context ${context.contextId} is revoked or expired`;
  const provenance = buildAuditContextProvenance({
    contextId: context.contextId,
    kind: context.kind,
    agentId: context.agentId,
    sessionKey: context.sessionKey,
    sessionName: context.sessionName,
    capabilities: context.capabilities,
    metadata: context.metadata,
  });
  recordAndEmitPermissionDenial({
    subjectType: "agent",
    subjectId: context.agentId ?? undefined,
    agentId: context.agentId,
    sessionKey: context.sessionKey,
    sessionName: context.sessionName,
    contextId: context.contextId,
    relation: permission,
    objectType,
    objectId,
    reason,
    command,
    // `reason` would be redacted as content in the ledger; the code is Ravi's own.
    detail: { reasonCode: denialReason, ...(provenance ? { context: provenance } : {}) },
    audit: {
      type: "scope",
      agentId: context.agentId ?? "unknown",
      denied: capability,
      reason,
      command,
      blockType:
        denialReason === JOB_CONTINUATION_DENIED
          ? "cli_command_access_job_continuation"
          : "cli_command_access_context_inactive",
      ...(provenance ? { context: provenance } : {}),
    },
  });
}

function recordCliCommandAccessDenial(
  input: CliCommandAccessInput & { access: CommandAccessOptions },
  authority: Extract<ReturnType<typeof resolveCommandAccessAuthority>, { allowed: true }>,
  attempted: PermissionProviderDecision[],
  operation: PermissionProviderCliCommandOperation,
  reason: string,
  needsApproval = false,
): void {
  const context = authority.request.context as
    | (CapabilityContextLike & {
        contextId?: string;
        sessionKey?: string;
        sessionName?: string;
      })
    | null
    | undefined;
  if (!context) return;

  // Com aprovação pendente, o que importa é o pedido que a exigiu; grant local
  // não resolve, então a orientação de grant/tags fica de fora do audit.
  const requested = needsApproval ? attempted[attempted.length - 1] : attempted[0];
  if (!requested) return;
  const command = `${input.group} ${input.command}`;
  const grantGuidance = buildCommandAccessGuidance(
    input,
    context.agentId ? { type: "agent", id: context.agentId } : undefined,
  );
  const guidance = needsApproval
    ? {
        kind: "approval-required",
        providerId: requested.providerId,
        reasonCode: requested.reasonCode,
        canonicalCapability: grantGuidance.canonicalCapability,
        candidateCapabilities: grantGuidance.candidateCapabilities,
        message: approvalRequiredHint(input.access),
      }
    : grantGuidance;

  const provenance = buildAuditContextProvenance({
    contextId: context.contextId,
    kind: context.kind,
    agentId: context.agentId,
    sessionKey: context.sessionKey,
    sessionName: context.sessionName,
    capabilities: context.capabilities,
    metadata: context.metadata,
  });
  recordAndEmitPermissionDenial({
    subjectType: "agent",
    subjectId: context.agentId ?? undefined,
    agentId: context.agentId,
    sessionKey: context.sessionKey,
    sessionName: context.sessionName,
    contextId: context.contextId,
    relation: requested.permission,
    objectType: requested.objectType,
    objectId: requested.objectId,
    reason,
    command,
    detail: {
      operation,
      guidance,
      attempted: attempted.map((decision) => ({
        providerId: decision.providerId,
        permission: decision.permission,
        objectType: decision.objectType,
        objectId: decision.objectId,
        reasonCode: decision.reasonCode,
      })),
      ...(provenance ? { context: provenance } : {}),
    },
    audit: {
      type: "scope",
      agentId: context.agentId ?? "unknown",
      denied: `${requested.permission}:${requested.objectType}:${requested.objectId}`,
      reason,
      command,
      blockType: needsApproval ? "cli_command_access_needs_approval" : "cli_command_access_missing_grant",
      guidance: needsApproval
        ? {
            canonicalCapability: grantGuidance.canonicalCapability,
            candidateCapabilities: grantGuidance.candidateCapabilities,
            recommendedPath: approvalRequiredHint(input.access),
          }
        : {
            canonicalCapability: grantGuidance.canonicalCapability,
            candidateCapabilities: grantGuidance.candidateCapabilities,
            recommendedPath: grantGuidance.preferredPath.message,
            allowCommand: grantGuidance.preferredPath.allowCommand,
            suggestedTags: grantGuidance.preferredPath.suggestedTags,
          },
      ...(provenance ? { context: provenance } : {}),
    },
  });
}

function buildCommandAccessGuidance(
  input: CliCommandAccessInput & { access: CommandAccessOptions },
  subject?: { type: string; id: string },
) {
  return buildAuthorizationGuidance({
    capability: commandAccessCapability(input),
    candidates: commandAccessCandidates(input),
    subject,
    scope: "recurring",
    reason: `Needs ${formatCommand(input)} command access.`,
    includeProviderOwnedTags: true,
  });
}

function commandAccessCapability(input: {
  group: string;
  command: string;
  access: CommandAccessOptions;
  input?: Record<string, unknown>;
}): AuthorizationCapability {
  if (input.access.requireConcreteResource) {
    const [concrete] = commandAccessConcreteResourceCandidates(input);
    if (concrete) return concrete;
  }
  return {
    permission: input.access.kind,
    objectType: input.access.resource,
    objectId: input.access.action,
  };
}

function subjectFromAuthorityLabel(authorityLabel: string): { type: string; id: string } | undefined {
  const [type, ...idParts] = authorityLabel.split(":");
  const id = idParts.join(":");
  if (!type || !id || authorityLabel === "local operator") return undefined;
  return { type, id };
}

function normalizeAccess(access: CommandAccessOptions): PermissionProviderCommandAccess {
  return {
    kind: access.kind,
    resource: access.resource,
    action: access.action,
    risk: access.risk,
    ...(access.requiresContext ? { requiresContext: access.requiresContext } : {}),
    ...(access.resourceId ? { resourceId: access.resourceId } : {}),
    ...(access.requireConcreteResource ? { requireConcreteResource: true } : {}),
    ...(access.retiredLegacyGroups ? { retiredLegacyGroups: access.retiredLegacyGroups } : {}),
    ...(access.resourceIdPattern ? { resourceIdPattern: access.resourceIdPattern } : {}),
    ...(access.input ? { input: access.input } : {}),
    ...(access.redactions ? { redactions: access.redactions } : {}),
    ...(access.localOperator != null ? { localOperator: access.localOperator } : {}),
    ...(access.requiresConfirmation != null ? { requiresConfirmation: access.requiresConfirmation } : {}),
    ...(access.notes ? { notes: access.notes } : {}),
  };
}

function selectCommandAccessInput(
  access: CommandAccessOptions,
  input: Record<string, unknown>,
): Record<string, unknown> {
  const names = access.input ?? [];
  if (names.length === 0) return {};

  const redactions = new Set(access.redactions ?? []);
  const selected: Record<string, unknown> = {};
  for (const name of names) {
    if (!(name in input)) continue;
    selected[name] = redactions.has(name) ? "[REDACTED]" : input[name];
  }
  return selected;
}

function formatCommand(input: Pick<CliCommandAccessInput, "group" | "command">): string {
  return `${input.group} ${input.command}`;
}

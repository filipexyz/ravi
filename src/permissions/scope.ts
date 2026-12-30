import { isBridgeSession, isBridgeSessionRef } from "../bridge/isolation.js";
import {
  consoleOperatorControl,
  consoleSessionTarget,
  currentConsoleInvocation,
} from "../sdk/gateway/console-context.js";
/**
 * Scope Isolation Module
 *
 * Central module for verifying agent access to resources.
 * Delegates all permission checks to the Permission Provider Runtime.
 */

import { getContext } from "../cli/context.js";
import { agentCan, localOperatorCan } from "./provider-runtime.js";
import { isCompleteCandidate } from "./source/candidate.js";
import { askResourceSource } from "./source/resource-ask.js";
import { emitPermissionDeniedAudit, flushPermissionAuditEvents, recordPermissionDenial } from "./denials.js";
import { buildAuditContextProvenance } from "./audit-provenance.js";
import {
  buildAuthorizationGuidance,
  formatAuthorizationGuidanceLines,
  formatCanonicalCapability,
} from "./authorization-guidance.js";
import { closeNats } from "../nats.js";
import type { ContextRecord, ContextSource } from "../router/router-db.js";
import type { SessionEntry } from "../router/types.js";
import type { ScopeType } from "../cli/decorators.js";
import { isOverlayTurn, overlayChatRef } from "./source/issued-marks.js";

/**
 * Flush pending audit events and exit the process.
 * Must be called instead of process.exit() when audit events may be in flight.
 */
export async function flushAuditAndExit(code: number): Promise<never> {
  await flushPermissionAuditEvents();
  await closeNats();
  process.exit(code);
}

interface ScopeDenialDiagnosis {
  blockType: string;
  detail: string;
  missingPrincipals: string[];
  missingPrincipalDetails: MissingPrincipalDetail[];
  recommendedGrantSubjects: string[];
}

interface MissingPrincipalDetail {
  branch: "actor" | "surface" | "agent";
  principal: string;
  displayName?: string;
  resolution?: string;
}

function recordScopeDenial(input: {
  ctx: ScopeContext;
  relation: string;
  objectType: string;
  objectId: string;
  reason: string;
  command?: string;
}) {
  const provenance = buildAuditContextProvenance(input.ctx);
  const diagnosis = buildScopeDenialDiagnosis(input, provenance);
  return recordPermissionDenial({
    subjectType: "agent",
    subjectId: input.ctx.agentId,
    agentId: input.ctx.agentId,
    sessionKey: input.ctx.sessionKey,
    sessionName: input.ctx.sessionName,
    contextId: input.ctx.contextId,
    relation: input.relation,
    objectType: input.objectType,
    objectId: input.objectId,
    reason: input.reason,
    command: input.command,
    blockType: diagnosis.blockType,
    detail: {
      ...(provenance ? { context: provenance } : {}),
      diagnosis,
    },
  });
}

function scopeAuditMetadata(
  ctx: ScopeContext,
  denial: { id: number } | null | undefined,
  requested: { relation: string; objectType: string; objectId: string },
) {
  const provenance = buildAuditContextProvenance(ctx);
  const diagnosis = buildScopeDenialDiagnosis({ ctx, ...requested }, provenance);
  return {
    ...(denial?.id ? { denialId: denial.id } : {}),
    ...(provenance ? { context: provenance } : {}),
    detail: diagnosis.detail,
    blockType: diagnosis.blockType,
    missingPrincipals: diagnosis.missingPrincipals,
    missingPrincipalDetails: diagnosis.missingPrincipalDetails,
    recommendedGrantSubjects: diagnosis.recommendedGrantSubjects,
  };
}

function buildScopeDenialDiagnosis(
  input: {
    ctx: ScopeContext;
    relation: string;
    objectType: string;
    objectId: string;
  },
  provenance = buildAuditContextProvenance(input.ctx),
): ScopeDenialDiagnosis {
  const target = `${input.objectType}:${input.objectId}`;
  const grant = `${input.relation} ${target}`;
  const missingPrincipals: string[] = [];
  const missingPrincipalDetails: MissingPrincipalDetail[] = [];
  const missingBranches: string[] = [];
  const missingBranchTypes: string[] = [];
  const resolutionHints: string[] = [];

  if (provenance?.authorityMode === "agent-identity") {
    const actorPrincipal = provenance.actorPrincipal ?? "actor:<unknown>";
    const actorUnresolved =
      provenance.actorResolution === "missing_contact" ||
      actorPrincipal === "unknown" ||
      actorPrincipal === "actor:<unknown>";
    if (actorUnresolved) {
      return {
        blockType: "agent_identity_actor_unresolved",
        detail: `Agent identity scope denied for ${grant}: actor ${formatPrincipalLabel(actorPrincipal, provenance.actorDisplayName)} is not resolved. Resolve the actor identity before granting ${grant}.`,
        missingPrincipals: [actorPrincipal],
        missingPrincipalDetails: [
          {
            branch: "actor",
            principal: actorPrincipal,
            ...(provenance.actorDisplayName ? { displayName: provenance.actorDisplayName } : {}),
            ...(provenance.actorResolution ? { resolution: provenance.actorResolution } : {}),
          },
        ],
        recommendedGrantSubjects: [],
      };
    }

    const executorAgentPrincipal = provenance.executorAgentId
      ? `agent:${provenance.executorAgentId}`
      : input.ctx.agentId
        ? `agent:${input.ctx.agentId}`
        : "agent:<unknown>";
    const identityPrincipal = provenance.agentIdentityPrincipal ?? executorAgentPrincipal;
    const grantSubjects = isActionableGrantSubject(executorAgentPrincipal) ? [executorAgentPrincipal] : [];
    const detailPrefix = `Agent identity scope denied for ${grant}: ${identityPrincipal}`;

    const overlayChat = overlayChatRef(provenance);
    if (isOverlayTurn(provenance) && overlayChat) {
      const chat = overlayChat;
      const chatId = chat.replace(/^chat:/, "");
      const actorLabel = formatPrincipalLabel(actorPrincipal, provenance.actorDisplayName);
      const actorGrantable = isActionableGrantSubject(actorPrincipal, provenance.actorResolution);
      const allowCommand = `ravi permissions allow <profile> --to ${actorPrincipal} --chat ${chatId}${
        grantSubjects.length > 0 ? ` --agent ${executorAgentPrincipal.slice("agent:".length)}` : ""
      } --capabilities ${input.relation}:${target}`;
      return {
        blockType: "user_overlay_missing_grant",
        detail:
          `User overlay scope denied for ${grant}: ${chat} is governed by contact grants, so effective caps are ` +
          `${identityPrincipal} ∩ contact caps of ${actorLabel} in ${chat}. Grant ${grant} to ${actorPrincipal} in ${chat} ` +
          `(and make sure ${executorAgentPrincipal} holds it): ${allowCommand}. The owner writes it, from their own turn or the operator terminal.`,
        missingPrincipals: [actorPrincipal],
        missingPrincipalDetails: [
          {
            branch: "actor",
            principal: actorPrincipal,
            ...(provenance.actorDisplayName ? { displayName: provenance.actorDisplayName } : {}),
            ...(provenance.actorResolution ? { resolution: provenance.actorResolution } : {}),
          },
        ],
        recommendedGrantSubjects: [...(actorGrantable ? [actorPrincipal] : []), ...grantSubjects],
      };
    }

    if (provenance.effectiveCapabilityCount === 0) {
      return {
        blockType: "agent_identity_effective_capabilities_empty",
        detail: `${detailPrefix} has zero effective capabilities for this turn. Grant ${grant} to ${executorAgentPrincipal}.`,
        missingPrincipals: [identityPrincipal],
        missingPrincipalDetails: [{ branch: "agent", principal: identityPrincipal }],
        recommendedGrantSubjects: grantSubjects,
      };
    }

    return {
      blockType: "agent_identity_missing_grant",
      detail: `${detailPrefix} lacks the required capability. Grant ${grant} to ${executorAgentPrincipal}.`,
      missingPrincipals: [identityPrincipal],
      missingPrincipalDetails: [{ branch: "agent", principal: identityPrincipal }],
      recommendedGrantSubjects: grantSubjects,
    };
  }

  if (provenance?.authorityMode === "delegated") {
    if (provenance.actorCapabilityCount === 0) {
      const principal = provenance.actorPrincipal ?? "actor:<unknown>";
      const displayName = provenance.actorDisplayName;
      const grantSubject = isActionableGrantSubject(principal, provenance.actorResolution) ? principal : null;
      missingPrincipals.push(principal);
      missingPrincipalDetails.push({
        branch: "actor",
        principal,
        ...(displayName ? { displayName } : {}),
        ...(provenance.actorResolution ? { resolution: provenance.actorResolution } : {}),
      });
      missingBranchTypes.push("actor");
      const resolution = provenance.actorResolution === "missing_contact" ? " without a resolved contact" : "";
      missingBranches.push(`actor ${formatPrincipalLabel(principal, displayName)}${resolution} has 0 capabilities`);
      if (!grantSubject && provenance.actorResolution === "missing_contact") {
        resolutionHints.push(`Resolve the actor contact before granting ${grant}`);
      } else if (!grantSubject) {
        resolutionHints.push(`Resolve the actor principal before granting ${grant}`);
      }
    }

    if (missingBranches.length > 0) {
      const uniquePrincipals = uniqueNonEmpty(missingPrincipals);
      const branchLabel = uniqueNonEmpty(missingBranchTypes).sort().join("_");
      const uniqueResolutionHints = uniqueNonEmpty(resolutionHints);
      const grantSubjects = uniquePrincipals.filter((principal) => isActionableGrantSubject(principal));
      const detailParts = [`Delegated scope denied for ${grant}: ${missingBranches.join("; ")}`];
      if (uniqueResolutionHints.length > 0) {
        detailParts.push(uniqueResolutionHints.join(". "));
      }
      if (grantSubjects.length > 0) {
        detailParts.push(`Grant ${grant} to ${grantSubjects.join(", ")}`);
      }
      return {
        blockType: branchLabel ? `delegated_${branchLabel}_capabilities_empty` : "delegated_capabilities_empty",
        detail: `${detailParts.join(". ")}.`,
        missingPrincipals: uniquePrincipals,
        missingPrincipalDetails: dedupeMissingPrincipalDetails(missingPrincipalDetails),
        recommendedGrantSubjects: grantSubjects,
      };
    }

    if (provenance.effectiveCapabilityCount === 0) {
      return {
        blockType: "delegated_effective_capabilities_empty",
        detail: `Delegated scope denied for ${grant}: effective capability snapshot is empty, but actor/surface counts did not identify a zero branch.`,
        missingPrincipals: [],
        missingPrincipalDetails: [],
        recommendedGrantSubjects: [],
      };
    }
  }

  const agentPrincipal = input.ctx.agentId ? `agent:${input.ctx.agentId}` : "agent:<unknown>";
  return {
    blockType: "agent_scope_missing_grant",
    detail: `Scope denied for ${grant}: ${agentPrincipal} lacks the required grant.`,
    missingPrincipals: [agentPrincipal],
    missingPrincipalDetails: [{ branch: "agent", principal: agentPrincipal }],
    recommendedGrantSubjects: [agentPrincipal],
  };
}

function uniqueNonEmpty(values: string[]): string[] {
  return [...new Set(values.filter((value) => value.length > 0))];
}

function formatPrincipalLabel(principal: string, displayName?: string): string {
  const cleanName = displayName?.trim();
  return cleanName ? `${cleanName} (${principal})` : principal;
}

function isActionableGrantSubject(principal: string | undefined, resolution?: string): principal is string {
  if (!principal) return false;
  if (resolution === "missing_contact") return false;
  const normalized = principal.trim().toLowerCase();
  return (
    normalized !== "unknown" &&
    normalized !== "actor:<unknown>" &&
    normalized !== "surface:<unknown>" &&
    normalized !== "agent:<unknown>"
  );
}

function dedupeMissingPrincipalDetails(details: MissingPrincipalDetail[]): MissingPrincipalDetail[] {
  const seen = new Set<string>();
  return details.filter((detail) => {
    const key = `${detail.branch}:${detail.principal}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// ============================================================================
// Scope Context
// ============================================================================

export interface ScopeContext {
  contextId?: string;
  context?: ContextRecord;
  agentId?: string;
  sessionKey?: string;
  sessionName?: string;
  source?: ContextSource;
}

/**
 * Get the current scope context from the CLI context.
 */
export function getScopeContext(): ScopeContext {
  const ctx = getContext();
  const hasToolContext = ctx !== undefined;
  return {
    contextId: ctx?.contextId,
    context: ctx?.context,
    agentId: hasToolContext ? (ctx.agentId ?? ctx.context?.agentId) : process.env.RAVI_AGENT_ID,
    sessionKey: hasToolContext ? (ctx.sessionKey ?? ctx.context?.sessionKey) : process.env.RAVI_SESSION_KEY,
    sessionName: hasToolContext ? (ctx.sessionName ?? ctx.context?.sessionName) : process.env.RAVI_SESSION_NAME,
    source: ctx?.source,
  };
}

// ============================================================================
// Core Checks
// ============================================================================

/**
 * The local operator is a scope with no issued context and no agent (the terminal of the person who runs Ravi). A
 * context issued without an agent (a voice device or worker key, for one) is NOT the operator: it carries what it was
 * issued, and the capability checks below read it. Before, `!ctx.agentId` alone made it the operator, and the operator
 * provider always allows.
 */
/** What an audit line says for a denial of a context issued without an agent. */
const NO_AGENT_AUDIT_ID = "<no-agent>";

function scopePrincipalLabel(ctx: Pick<ScopeContext, "agentId" | "context">): string {
  if (ctx.agentId) return `agent:${ctx.agentId}`;
  return ctx.context ? `context:${ctx.context.contextId}` : "local operator";
}

export function isLocalOperatorScope(ctx: Pick<ScopeContext, "agentId" | "context">): boolean {
  return !ctx.agentId && !ctx.context;
}

/**
 * Check if scope enforcement is active.
 * Returns false (no enforcement) when:
 * - Explicit operator-control authorization is available
 * - Agent is superadmin (has admin relation)
 */
export function isScopeEnforced(ctx: ScopeContext): boolean {
  // Under the operator's local switch the Console is checked as the local operator; otherwise it is always scoped.
  if (currentConsoleInvocation() && !consoleOperatorControl()) return true;
  if (isLocalOperatorScope(ctx)) return !localOperatorCan("admin", "system", "*");
  return !scopeCan(ctx, "admin", "system", "*");
}

function scopeCan(ctx: ScopeContext, permission: string, objectType: string, objectId: string): boolean {
  if (ctx.context) {
    // Nobody holds a capability with no object: a question about an empty name is a NO, before the source is asked, so a
    // malformed question of the caller is not counted as a failure of the source. (The old matcher told a holder of a wildcard
    // yes; declared in the golden `scope-decisions.golden.json`.)
    if (!isCompleteCandidate({ permission, objectType, objectId })) return false;
    // The source answers with the context's own agent first, then the scope's: the very merge made here before. A source that
    // cannot answer RAISES its own error (authority unavailable, nothing decided), it is not turned into "permission denied":
    // the command says why it stopped, and the gate stays shut either way.
    return askResourceSource(
      { kind: "context", context: ctx.context, ...(ctx.agentId ? { agentId: ctx.agentId } : {}) },
      permission,
      objectType,
      [objectId],
    );
  }
  if (!ctx.agentId) return localOperatorCan(permission, objectType, objectId);
  return agentCan(ctx.agentId, permission, objectType, objectId);
}

/**
 * Whether the current scope holds one concrete capability, such as
 * `mutate:task:<id>`. Use it for per-resource grants that have no helper below.
 */
export function scopeHasCapability(
  ctx: ScopeContext,
  permission: string,
  objectType: string,
  objectId: string,
): boolean {
  return scopeCan(ctx, permission, objectType, objectId);
}

// ============================================================================
// Session Access
// ============================================================================

/**
 * Check if the current context can access a target session.
 *
 * Access is allowed when:
 * 1. No agent context (CLI direct) → explicit operator-control access
 * 2. Target is the agent's own session
 * 3. Agent has 'access' relation on session:<target> (including wildcards)
 */
export function canAccessSession(ctx: ScopeContext, targetNameOrKey: string): boolean {
  if (currentConsoleInvocation() && !consoleOperatorControl()) return Boolean(consoleSessionTarget(targetNameOrKey));
  if (isBridgeSessionRef(targetNameOrKey)) return false;
  if (isLocalOperatorScope(ctx)) return localOperatorCan("access", "session", targetNameOrKey);

  // Own session
  if (ctx.sessionName && ctx.sessionName === targetNameOrKey) return true;
  if (ctx.sessionKey && ctx.sessionKey === targetNameOrKey) return true;

  return scopeCan(ctx, "access", "session", targetNameOrKey);
}

/**
 * Filter a list of sessions to only those accessible by the current context.
 */
export function filterAccessibleSessions(ctx: ScopeContext, sessions: SessionEntry[]): SessionEntry[] {
  sessions = sessions.filter((session) => !isBridgeSession(session));
  if (isLocalOperatorScope(ctx)) return sessions;

  return sessions.filter((s) => {
    const name = s.name ?? s.sessionKey;
    return canAccessSession(ctx, name);
  });
}

/**
 * Check if the current context can modify a session (reset/delete/rename).
 *
 * Allowed when:
 * 1. No agent context → explicit operator-control modify
 * 2. Target is own session
 * 3. Agent has 'modify' relation on session:<target>
 */
export function canModifySession(ctx: ScopeContext, targetNameOrKey: string): boolean {
  if (currentConsoleInvocation() && !consoleOperatorControl()) return Boolean(consoleSessionTarget(targetNameOrKey));
  if (isBridgeSessionRef(targetNameOrKey)) return false;
  if (isLocalOperatorScope(ctx)) return localOperatorCan("modify", "session", targetNameOrKey);

  // Own session
  if (ctx.sessionName && ctx.sessionName === targetNameOrKey) return true;
  if (ctx.sessionKey && ctx.sessionKey === targetNameOrKey) return true;

  return scopeCan(ctx, "modify", "session", targetNameOrKey);
}

// ============================================================================
// Contact Access
// ============================================================================

/**
 * Check if the current context can access a contact.
 * Delegates to engine: checks read_contact, write_contacts, read_own_contacts, etc.
 */
export function canAccessContact(
  ctx: ScopeContext,
  contact: { tags: string[]; id: string },
  _agentConfig?: unknown,
  contactSessions?: { agentId: string }[],
): boolean {
  if (isLocalOperatorScope(ctx)) return localOperatorCan("access", "contact", contact.id);

  // write_contacts implies read
  if (scopeCan(ctx, "write_contacts", "system", "*")) return true;

  // read_own_contacts: contact has sessions routed to this agent
  if (scopeCan(ctx, "read_own_contacts", "system", "*")) {
    if (contactSessions?.some((s) => s.agentId === ctx.agentId)) return true;
  }

  // read_tagged_contacts: check each tag
  for (const tag of contact.tags) {
    if (scopeCan(ctx, "read_tagged_contacts", "system", tag)) return true;
  }

  // Specific contact relation
  if (scopeCan(ctx, "read_contact", "contact", contact.id)) return true;

  return false;
}

// ============================================================================
// Agent Visibility
// ============================================================================

/**
 * Check if the current context can view a specific agent.
 *
 * Allowed when:
 * 1. No agent context (CLI direct) → explicit operator-control access
 * 2. Agent is viewing itself
 * 3. Agent has 'view' relation on agent:<targetId>
 */
export function canViewAgent(ctx: ScopeContext, targetAgentId: string): boolean {
  if (isLocalOperatorScope(ctx)) return localOperatorCan("access", "agent", targetAgentId);

  // Own agent
  if (ctx.agentId === targetAgentId) return true;

  return scopeCan(ctx, "view", "agent", targetAgentId);
}

/**
 * Filter a list of agents to only those visible by the current context.
 */
export function filterVisibleAgents<T extends { id: string }>(ctx: ScopeContext, agents: T[]): T[] {
  if (isLocalOperatorScope(ctx)) return agents;

  return agents.filter((a) => canViewAgent(ctx, a.id));
}

/**
 * Check if the current context can write contacts (add/approve/block/delete).
 */
export function canWriteContacts(ctx: ScopeContext): boolean {
  return scopeCan(ctx, "write_contacts", "system", "*");
}

// ============================================================================
// Resource Access (owned runtime resources)
// ============================================================================

export type ResourceAccessMode = "read" | "mutate";

/**
 * Relation a principal needs on the owning agent to reach that agent's owned
 * runtime resources (cron jobs, triggers). Read visibility rides on agent
 * visibility (`view agent:<owner>`); mutation is the narrower write boundary
 * (`modify agent:<owner>`), so a read grant never confers write authority.
 */
export function resourceAccessRelation(mode: ResourceAccessMode): "view" | "modify" {
  return mode === "mutate" ? "modify" : "view";
}

/**
 * Check if the current context can access a resource owned by an agent.
 *
 * Allowed when:
 * 1. No agent context (CLI direct) → explicit operator-control access
 * 2. Agent is superadmin
 * 3. Agent owns the resource
 * 4. Agent holds the cross-agent relation on the owner
 *    (`view agent:<owner>` for read, `modify agent:<owner>` for mutate)
 *
 * A resource with no owner is only reachable by superadmin/operator. Callers
 * whose resources fall back to the default agent at execution time must
 * resolve that effective owner before calling.
 */
export function canAccessResource(
  ctx: ScopeContext,
  resourceAgentId: string | undefined,
  mode: ResourceAccessMode,
): boolean {
  if (isLocalOperatorScope(ctx)) {
    return localOperatorCan(mode === "mutate" ? "modify" : "access", "agent", resourceAgentId ?? "*");
  }

  // Superadmin
  if (scopeCan(ctx, "admin", "system", "*")) return true;

  // Resource has no owner → only superadmin
  if (!resourceAgentId) return false;

  // Own resource
  if (ctx.agentId === resourceAgentId) return true;

  return scopeCan(ctx, resourceAccessRelation(mode), "agent", resourceAgentId);
}

export interface ResourceAccessDenial {
  /** Human-readable denial. Never carries metadata from the resource itself. */
  message: string;
  /** Canonical missing grant; present only when the owner may be disclosed. */
  requiredCapability?: string;
  denialId?: number;
}

/**
 * Record and audit a denied access to an owned runtime resource, and build the
 * user-facing denial for it.
 *
 * The ledger and audit event always carry the real missing grant. The message
 * names the owning agent only when the caller can already see that agent;
 * otherwise a hidden agent would be disclosed through the denial itself.
 */
export function recordResourceAccessDenial(input: {
  ctx: ScopeContext;
  resourceAgentId: string;
  mode: ResourceAccessMode;
  /** Resource label built from caller-supplied input only, e.g. `cron job abc123`. */
  resourceLabel: string;
  command: string;
}): ResourceAccessDenial {
  const { ctx, resourceAgentId, mode, resourceLabel, command } = input;
  const relation = resourceAccessRelation(mode);
  const verb = mode === "mutate" ? "modify" : "read";
  const principal = ctx.agentId
    ? `agent:${ctx.agentId}`
    : ctx.context
      ? `context:${ctx.context.contextId}`
      : "local operator";
  const ownerDisclosable = canAccessResource(ctx, resourceAgentId, "read");
  const capability = { permission: relation, objectType: "agent", objectId: resourceAgentId };
  const canonicalCapability = formatCanonicalCapability(capability);

  const reason = ownerDisclosable
    ? `Permission denied: ${principal} cannot ${verb} ${resourceLabel} owned by agent:${resourceAgentId}; requires ${relation} on agent:${resourceAgentId}`
    : `Permission denied: ${principal} cannot ${verb} ${resourceLabel}; requires ${relation} authority on the owning agent`;
  const message = ownerDisclosable
    ? [
        reason,
        ...formatAuthorizationGuidanceLines(
          buildAuthorizationGuidance({
            capability,
            subject: ctx.agentId ? { type: "agent", id: ctx.agentId } : undefined,
            scope: "recurring",
            reason: `Needs ${canonicalCapability} to run '${command}' on resources owned by agent:${resourceAgentId}.`,
            includeProviderOwnedTags: true,
          }),
        ),
      ].join("\n")
    : reason;

  const denial = recordScopeDenial({
    ctx,
    relation,
    objectType: "agent",
    objectId: resourceAgentId,
    reason,
    command,
  });
  emitPermissionDeniedAudit({
    type: "scope",
    agentId: ctx.agentId,
    denied: `${relation} agent:${resourceAgentId}`,
    reason,
    ...scopeAuditMetadata(ctx, denial, { relation, objectType: "agent", objectId: resourceAgentId }),
    command,
  });

  return {
    message,
    ...(ownerDisclosable ? { requiredCapability: canonicalCapability } : {}),
    ...(denial?.id ? { denialId: denial.id } : {}),
  };
}

// ============================================================================
// Decorator Enforcement
// ============================================================================

/**
 * Check if the current context passes the given scope check.
 * Used by registry.ts and tools-export.ts for automatic enforcement.
 *
 * @param scope - The scope type from the decorator
 * @param groupName - The command group name (for "admin" scope → group:<name>)
 * @param commandName - The subcommand name (for granular "admin" scope → group:<name>_<cmd>)
 */
export function enforceScopeCheck(
  scope: ScopeType,
  groupName?: string,
  commandName?: string,
): {
  allowed: boolean;
  errorMessage: string;
} {
  if (scope === "resource") {
    return { allowed: true, errorMessage: "" };
  }

  const ctx = getScopeContext();

  if (scope === "open") {
    if (isLocalOperatorScope(ctx)) {
      const allowed = localOperatorCan("execute", "group", groupName ?? "*");
      return {
        allowed,
        errorMessage: allowed ? "" : `Permission denied: local operator cannot execute group:${groupName ?? "*"}`,
      };
    }
    const groupAllowed = scopeCan(ctx, "execute", "group", groupName ?? "*");
    const commandAllowed =
      commandName && groupName ? scopeCan(ctx, "execute", "group", `${groupName}_${commandName}`) : false;
    if (groupAllowed || commandAllowed) return { allowed: true, errorMessage: "" };

    const target = commandName && groupName ? `group:${groupName}_${commandName}` : `group:${groupName ?? "*"}`;
    const objectId = commandName && groupName ? `${groupName}_${commandName}` : (groupName ?? "*");
    const reason = `Permission denied: ${scopePrincipalLabel(ctx)} requires execute on ${target}`;
    const denial = recordScopeDenial({
      ctx,
      relation: "execute",
      objectType: "group",
      objectId,
      reason,
      command: groupName ? `${groupName}${commandName ? ` ${commandName}` : ""}` : undefined,
    });
    emitPermissionDeniedAudit({
      type: "scope",
      agentId: ctx.agentId,
      denied: target,
      reason,
      ...scopeAuditMetadata(ctx, denial, { relation: "execute", objectType: "group", objectId }),
      command: groupName ? `${groupName}${commandName ? ` ${commandName}` : ""}` : undefined,
    });
    return { allowed: false, errorMessage: reason };
  }

  switch (scope) {
    case "superadmin": {
      const allowed = scopeCan(ctx, "admin", "system", "*");
      if (!allowed) {
        const reason = `Permission denied: ${scopePrincipalLabel(ctx)} requires admin on system:*`;
        const denial = recordScopeDenial({
          ctx,
          relation: "admin",
          objectType: "system",
          objectId: "*",
          reason,
          command: groupName ? `${groupName}${commandName ? ` ${commandName}` : ""}` : undefined,
        });
        emitPermissionDeniedAudit({
          type: "scope",
          agentId: ctx.agentId ?? NO_AGENT_AUDIT_ID,
          denied: "system:*",
          reason,
          ...scopeAuditMetadata(ctx, denial, { relation: "admin", objectType: "system", objectId: "*" }),
          command: groupName ? `${groupName}${commandName ? ` ${commandName}` : ""}` : undefined,
        });
      }
      return {
        allowed,
        errorMessage: allowed ? "" : `Permission denied: ${scopePrincipalLabel(ctx)} requires admin on system:*`,
      };
    }
    case "admin": {
      // Check group-level access first (e.g., execute group:agents)
      const groupAllowed = scopeCan(ctx, "execute", "group", groupName ?? "*");
      if (groupAllowed) return { allowed: true, errorMessage: "" };

      // Check subcommand-level access (e.g., execute group:agents_list)
      if (commandName && groupName) {
        const cmdAllowed = scopeCan(ctx, "execute", "group", `${groupName}_${commandName}`);
        if (cmdAllowed) return { allowed: true, errorMessage: "" };
      }

      const target = commandName && groupName ? `group:${groupName}_${commandName}` : `group:${groupName ?? "*"}`;
      const objectId = commandName && groupName ? `${groupName}_${commandName}` : (groupName ?? "*");
      const reason = `Permission denied: ${scopePrincipalLabel(ctx)} requires execute on ${target}`;
      const denial = recordScopeDenial({
        ctx,
        relation: "execute",
        objectType: "group",
        objectId,
        reason,
        command: groupName ? `${groupName}${commandName ? ` ${commandName}` : ""}` : undefined,
      });
      emitPermissionDeniedAudit({
        type: "scope",
        agentId: ctx.agentId ?? NO_AGENT_AUDIT_ID,
        denied: target,
        reason,
        ...scopeAuditMetadata(ctx, denial, { relation: "execute", objectType: "group", objectId }),
        command: groupName ? `${groupName}${commandName ? ` ${commandName}` : ""}` : undefined,
      });
      return {
        allowed: false,
        errorMessage: `Permission denied: ${scopePrincipalLabel(ctx)} requires execute on ${target}`,
      };
    }
    case "writeContacts": {
      const wcAllowed = canWriteContacts(ctx);
      if (!wcAllowed) {
        const reason = `Permission denied: ${scopePrincipalLabel(ctx)} requires write_contacts`;
        const denial = recordScopeDenial({
          ctx,
          relation: "write_contacts",
          objectType: "system",
          objectId: "*",
          reason,
          command: groupName ? `${groupName}${commandName ? ` ${commandName}` : ""}` : undefined,
        });
        emitPermissionDeniedAudit({
          type: "scope",
          agentId: ctx.agentId ?? NO_AGENT_AUDIT_ID,
          denied: "write_contacts",
          reason,
          ...scopeAuditMetadata(ctx, denial, { relation: "write_contacts", objectType: "system", objectId: "*" }),
          command: groupName ? `${groupName}${commandName ? ` ${commandName}` : ""}` : undefined,
        });
      }
      return {
        allowed: wcAllowed,
        errorMessage: wcAllowed ? "" : `Permission denied: ${scopePrincipalLabel(ctx)} requires write_contacts`,
      };
    }
    default:
      // Fail-secure: unknown scope = deny
      return {
        allowed: false,
        errorMessage: `Permission denied: ${scopePrincipalLabel(ctx)} — unknown scope "${scope}"`,
      };
  }
}

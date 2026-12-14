import { readTurnOriginMessage } from "../turn-origin-message.js";
import { runtimeCommandSource } from "../../runtime/context-source.js";
import { errorDiagnostic } from "../../utils/error-diagnostic.js";
import "reflect-metadata";
import { pagesLinkGuardReason } from "../../hooks/pages-link-guard.js";
import { readFileSync } from "node:fs";
import { Arg, Group, Command, CommandAccess, Option } from "../decorators.js";
import {
  ContractError,
  CONTRACT_EXIT_USAGE,
  contractDryRun,
  contractFail,
  pickFields,
  renderContractError,
  suggestSimilar,
} from "../agent-contract.js";
import { fail, getContext } from "../context.js";
import { isLocalCredentialOperatorContext } from "../operator-runtime.js";
import { dispatchRemote, remoteGatewayErrorToContractError, resolveRemoteGatewayConfig } from "../remote-gateway.js";
import { buildCliOffsetPagination, paginateCliItems } from "../pagination.js";
import {
  contextAuthorizeReturnSchema,
  contextCapabilitiesReturnSchema,
  contextCheckReturnSchema,
  contextCleanupAgentRuntimeReturnSchema,
  contextCodexBashHookReturnSchema,
  contextCredentialsAddReturnSchema,
  contextCredentialsListReturnSchema,
  contextCredentialsRemoveReturnSchema,
  contextCredentialsSetDefaultReturnSchema,
  contextInfoReturnSchema,
  contextIssueReturnSchema,
  contextLineageReturnSchema,
  contextListReturnSchema,
  contextPruneReturnSchema,
  contextRevokeReturnSchema,
  contextVisibilityReturnSchema,
  contextWhoamiReturnSchema,
  declareCommandReturns,
} from "./operational-return-schemas.js";
import { isRuntimeContextError } from "../../runtime/context-errors.js";
import {
  issueRuntimeContext,
  resolveRuntimeContextOrThrow,
  revokeRuntimeContext,
  getContextLineage,
  RAVI_CONTEXT_KEY_ENV,
} from "../../runtime/context-registry.js";
import {
  dbGetAgent,
  dbGetContext,
  dbListAgents,
  dbListContexts,
  dbPruneContexts,
  type ContextRecord,
} from "../../router/router-db.js";
import { getSession, getSessionByName, listSessions, resolveSession } from "../../router/sessions.js";
import { buildRuntimeSessionVisibilityPayload } from "../../runtime/session-visibility.js";
import {
  CredentialsFileError,
  emptyCredentialsFile,
  getCredentialsPath,
  readCredentialsFile,
  setDefaultCredentialsEntry,
  upsertCredentialsEntry,
  writeCredentialsFile,
  type CredentialsFile,
} from "../../runtime/credentials-store.js";
import { askResourceSource } from "../../permissions/source/resource-ask.js";
import { authorizeRuntimeContext } from "../../approval/service.js";
import type { ContextCapability } from "../../router/router-db.js";
import { buildPreToolUseDenyResult, emitBashDeniedAudit, evaluateBashPermission } from "../../bash/hook.js";
import { evaluateRuntimeCommandSkillGate } from "../../runtime/skill-gate.js";
import {
  formatInspectionSection,
  printInspectionBlock,
  printInspectionField,
  type InspectionMeta,
} from "../inspection-output.js";

const CONTEXT_DB_META = { source: "context-db", freshness: "persisted" } as const;
const RESOLVER_META = { source: "resolver", freshness: "live" } as const;
const DERIVED_META = { source: "derived", freshness: "derived-now" } as const;

function hasRuntimeSessionBinding(context: ContextRecord): boolean {
  return Boolean(context.sessionKey || context.sessionName);
}

interface ContextLineageSummary {
  parentContextId: string | null;
  parentContextKind: string | null;
  issuedFor: string | null;
  issuedAt: number | null;
  issuanceMode: string | null;
  approvalSource: unknown;
}

interface SerializedContextSummary {
  contextId: string;
  kind: string;
  status: "active" | "expired" | "revoked";
  agentId: string | null;
  sessionKey: string | null;
  sessionName: string | null;
  createdAt: number;
  expiresAt: number | null;
  lastUsedAt: number | null;
  revokedAt: number | null;
  capabilitiesCount: number;
  parentContextId: string | null;
  issuedFor: string | null;
  issuanceMode: string | null;
}

interface SerializedContextDetail extends SerializedContextSummary {
  source: ContextRecord["source"] | null;
  metadata: Record<string, unknown> | null;
  capabilities: ContextCapability[];
  lineage: ContextLineageSummary;
}

interface ContextCapabilitiesPayload {
  contextId: string;
  kind: string;
  agentId: string | null;
  sessionKey: string | null;
  sessionName: string | null;
  capabilities: ContextCapability[];
}

interface ContextCheckPayload {
  contextId: string;
  agentId: string | null;
  permission: string;
  objectType: string;
  objectId: string;
  allowed: boolean;
  capabilitiesCount: number;
}

interface ContextAuthorizePayload extends ContextCheckPayload {
  approved: boolean;
  inherited: boolean;
  reason: string | null;
}

interface ContextIssuePayload {
  contextId: string;
  contextKey: string;
  kind: string;
  cliName: string;
  agentId: string | null;
  sessionKey: string | null;
  sessionName: string | null;
  parentContextId: string;
  createdAt: number;
  expiresAt: number | null;
  capabilities: ContextCapability[];
  capabilitiesCount: number;
  source: ContextRecord["source"] | null;
  metadata: Record<string, unknown> | null;
  env: Record<string, string>;
  warnings?: string[];
}

const DELEGATED_SESSION_WITHOUT_ACTOR_WARNING =
  "Delegated session context carries no human actor; apps that require a verified actor will deny it. Re-issue with --with-session-actor while the target session runs a turn from a resolved human contact.";

interface AgentRuntimeCleanupCandidate {
  context: SerializedContextSummary;
  lastSeenAt: number;
  sessionExists: boolean;
}

// ============================================================
// Manual v2 contract helpers (error envelope + suggestions).
// Text mode keeps the legacy `fail()` behavior; `--json` emits the
// {success:false, error:{code, ...suggestions}} envelope. Exit taxonomy:
// 1 not-found/provider · 2 usage · 3 policy (write brake / dry-run).
//
// SECURITY NOTE: context keys (rctx_*) ARE credentials. Envelopes, plans and
// suggestions carry only context IDs, agent ids and labels — a full context
// key must NEVER appear in an error envelope or dry-run plan. When the user
// input itself is a key, it is masked to its first 8 characters.
// ============================================================

function failContextNotFound(op: string, contextId: string, asJson?: boolean): never {
  // Candidates are context IDs only (never rctx_* keys).
  const candidates = dbListContexts({ includeInactive: true })
    .slice(0, 40)
    .map((context) => context.contextId);
  contractFail(op, "CONTEXT_NOT_FOUND", `Context not found: ${contextId}`, {
    ...{
      asJson,
      details: {
        suggestedAction: "Check the context id (see suggestions; list with: ravi context list --all --json)",
        suggestions: suggestSimilar(contextId, candidates),
      },
    },
    diagnostic: errorDiagnostic(`Context not found: ${contextId}`, { operation: op }),
  });
}

/** Mask an rctx_* key for display: enough to recognize, never enough to use. */
function maskContextKey(contextKey: string): string {
  return `${contextKey.slice(0, 8)}...`;
}

function failCredentialEntryNotFound(
  op: string,
  contextKey: string,
  path: string,
  file: CredentialsFile | null,
  asJson?: boolean,
): never {
  // Suggestions carry context IDs and labels only — stored context keys are
  // credentials and never enter the envelope. The masked input is shown so the
  // caller can recognize a typo without the envelope becoming a secret.
  const entries = file ? serializeCredentialsFile(file) : [];
  const candidates = entries.flatMap((entry) => [entry.contextId, entry.label]);
  contractFail(op, "CREDENTIAL_NOT_FOUND", `No credential entry for ${maskContextKey(contextKey)} in ${path}`, {
    ...{
      asJson,
      details: {
        suggestedAction: "Inspect stored entries with: ravi context credentials list --json",
        suggestions: suggestSimilar(contextKey, candidates),
      },
    },
    diagnostic: errorDiagnostic(`No credential entry for ${maskContextKey(contextKey)} in ${path}`, { operation: op }),
  });
}

@Group({
  name: "context",
  description: "Runtime context registry and introspection",
  scope: "open",
})
export class ContextCommands {
  @Command({ name: "list", description: "List issued runtime contexts without exposing context keys" })
  @CommandAccess({ kind: "read", resource: "context", action: "list", risk: "low" })
  list(
    @Option({ flags: "--agent <agentId>", description: "Filter by agent ID" }) agentId?: string,
    @Option({ flags: "--session <sessionKey>", description: "Filter by session key" }) sessionKey?: string,
    @Option({ flags: "--kind <kind>", description: "Filter by context kind" }) kind?: string,
    @Option({ flags: "--all", description: "Include revoked and expired contexts" }) includeInactive = false,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson = false,
    @Option({ flags: "--limit <n>", description: "Page size (default: 50, max: 500)" }) limit?: string,
    @Option({ flags: "--offset <n>", description: "Number of matching contexts to skip (default: 0)" }) offset?: string,
    @Option({ flags: "--fields <a,b,c>", description: "Compact mode: keep only these fields of each item" })
    fields?: string,
  ) {
    const contexts = dbListContexts({ agentId, sessionKey, kind, includeInactive });
    const page = paginateCliItems(contexts, { limit, offset });
    const pageContexts = page.items;
    const pagination = buildCliOffsetPagination({
      fields,
      baseCommand: ["ravi", "context", "list"],
      limit: page.limit,
      offset: page.offset,
      returned: pageContexts.length,
      total: page.total,
      options: ["--agent", agentId, "--session", sessionKey, "--kind", kind, includeInactive ? "--all" : null],
    });
    const summaries = pageContexts.map((context) => this.serializeContextSummary(context));
    const projected = pickFields(summaries, fields);
    const payload = {
      count: page.total,
      total: page.total,
      pagination,
      items: projected,
      contexts: projected,
    };

    // Human output always prints the full summaries; --fields narrows JSON only.
    this.printPayload(payload, asJson, () => this.printContextList(summaries));
    if (!asJson && pagination.nextCommand) {
      console.log("\nNext page:");
      console.log(`  ${pagination.nextCommand}`);
    }
    return payload;
  }

  @Command({ name: "info", description: "Show full runtime context details without exposing the context key" })
  @CommandAccess({ kind: "read", resource: "context", action: "info", risk: "low" })
  info(
    @Arg("contextId", { description: "Context ID to inspect" }) contextId: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson = false,
    @Option({
      flags: "--origin-message",
      localOnly: true,
      description: "Local host only. Return only the active human turn's unique journal message (requires --json)",
    })
    originMessage = false,
  ) {
    if (originMessage) {
      const message = asJson === true && originMessage === true && readTurnOriginMessage(contextId);
      if (!message) {
        const reason = "A unique active human origin is unavailable to this caller.";
        contractFail("context info", "ORIGIN_UNPROVEN", reason, {
          asJson,
          diagnostic: errorDiagnostic(reason, { operation: "context info" }),
          details: { suggestedAction: "Use --json on the authorized local host during the original turn." },
        });
      }
      const payload = { originMessage: message };
      this.printJson(payload);
      return payload;
    }
    const context = dbGetContext(contextId);
    if (!context) {
      failContextNotFound("context info", contextId, asJson);
    }

    const payload = this.serializeContextDetail(context);
    this.printPayload(payload, asJson, () => this.printContextRecord(payload, CONTEXT_DB_META, "Context"));
    return payload;
  }

  @Command({ name: "whoami", description: "Resolve the current runtime context" })
  @CommandAccess({ kind: "read", resource: "context", action: "whoami", risk: "low" })
  whoami(@Option({ flags: "--json", description: "Print raw JSON result" }) asJson = false) {
    const context = this.requireResolvedContext();
    const payload = this.serializeContextDetail(context);
    this.printPayload(payload, asJson, () => this.printContextRecord(payload, RESOLVER_META, "Current Context"));
    return payload;
  }

  @Command({ name: "capabilities", description: "List inherited capabilities for the current runtime context" })
  @CommandAccess({ kind: "read", resource: "context", action: "capabilities", risk: "low" })
  capabilities(@Option({ flags: "--json", description: "Print raw JSON result" }) asJson = false) {
    const context = this.requireResolvedContext();
    const payload: ContextCapabilitiesPayload = {
      contextId: context.contextId,
      kind: context.kind,
      agentId: context.agentId ?? null,
      sessionKey: context.sessionKey ?? null,
      sessionName: context.sessionName ?? null,
      capabilities: context.capabilities,
    };

    this.printPayload(payload, asJson, () => this.printCapabilitiesPayload(payload));
    return payload;
  }

  @Command({ name: "visibility", description: "Show the current context session visibility" })
  @CommandAccess({ kind: "read", resource: "context", action: "visibility", risk: "low" })
  visibility(@Option({ flags: "--json", description: "Print raw JSON result" }) asJson = false) {
    const context = this.requireResolvedContext();
    const session =
      (context.sessionKey ? resolveSession(context.sessionKey) : null) ??
      (context.sessionName ? resolveSession(context.sessionName) : null);
    if (!session) {
      fail("Current context is not linked to a live session.");
    }

    const payload = buildRuntimeSessionVisibilityPayload(session);
    this.printPayload(payload, asJson, () => {
      printInspectionField("Session Key", payload.sessionKey, RESOLVER_META);
      printInspectionField("Agent", payload.agentId, RESOLVER_META);
      printInspectionField("Provider", payload.provider ?? "-", RESOLVER_META);
      printInspectionField("Loaded Skills", payload.loadedSkills.length, RESOLVER_META);
      if (payload.skills.length > 0) {
        console.log(`\n${formatInspectionSection(`  Skills (${payload.skills.length})`, RESOLVER_META)}`);
        for (const skill of payload.skills) {
          console.log(`  - ${skill.id} :: ${skill.state} :: ${skill.confidence}`);
        }
      }
    });
    return payload;
  }

  @Command({ name: "check", description: "Check whether the current runtime context allows an action" })
  @CommandAccess({ kind: "read", resource: "context", action: "check", risk: "low" })
  check(
    @Arg("permission", { description: "Permission name (e.g. execute, access, use)" }) permission: string,
    @Arg("objectType", { description: "Object type (e.g. group, session, tool)" }) objectType: string,
    @Arg("objectId", { description: "Object identifier or pattern target" }) objectId: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson = false,
  ) {
    const context = this.requireResolvedContext();
    const payload: ContextCheckPayload = {
      contextId: context.contextId,
      agentId: context.agentId ?? null,
      permission,
      objectType,
      objectId,
      allowed: askResourceSource({ kind: "context", context }, permission, objectType, [objectId]),
      capabilitiesCount: context.capabilities.length,
    };

    this.printPayload(payload, asJson, () => this.printCheckResult(payload));
    return payload;
  }

  @Command({
    name: "authorize",
    description:
      "Check a capability on the current runtime context: refused when missing, nobody is asked in a chat (a Console bridge turn may open a Console approval)",
  })
  // A mutation because a refusal writes a denial row; medium because it grants
  // nothing: an ordinary check asks nobody, and a Console bridge turn may only
  // open a Console approval for that one invocation (src/bridge/native.ts).
  @CommandAccess({ kind: "mutate", resource: "context", action: "authorize", risk: "medium" })
  async authorize(
    @Arg("permission", { description: "Permission name (e.g. execute, access, use)" }) permission: string,
    @Arg("objectType", { description: "Object type (e.g. group, session, tool)" }) objectType: string,
    @Arg("objectId", { description: "Object identifier or pattern target" }) objectId: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson = false,
  ) {
    const context = this.requireResolvedContext();
    const result = await authorizeRuntimeContext({
      context,
      permission,
      objectType,
      objectId,
    });

    const payload: ContextAuthorizePayload = {
      contextId: result.context.contextId,
      agentId: result.context.agentId ?? null,
      permission,
      objectType,
      objectId,
      allowed: result.allowed,
      approved: result.approved,
      inherited: result.inherited,
      reason: result.reason ?? null,
      capabilitiesCount: result.context.capabilities.length,
    };

    this.printPayload(payload, asJson, () => this.printAuthorizeResult(payload));
    return payload;
  }

  @Command({ name: "issue", description: "Issue a least-privilege child context for an external CLI" })
  @CommandAccess({ kind: "mutate", resource: "context", action: "issue", risk: "high" })
  issue(
    @Arg("cliName", { description: "Logical CLI name for audit and lineage" }) cliName: string,
    @Option({
      flags: "--allow <capabilities>",
      description: "Comma-separated permission:objectType:objectId entries to lease to the child context",
    })
    allow?: string,
    @Option({
      flags: "--ttl <duration>",
      description: "TTL like 30m, 2h or 1d (default: 1h, capped by the parent context)",
    })
    ttl?: string,
    @Option({ flags: "--inherit", description: "Inherit all capabilities from the current context" }) inherit = false,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson = false,
    @Option({
      flags: "--as-agent <id>",
      description: "Admin-only: delegate the child context to an explicit agent identity",
    })
    asAgent?: string,
    @Option({
      flags: "--as-session-key <key>",
      description: "Admin-only: bind the delegated identity to an explicit session key",
    })
    asSessionKey?: string,
    @Option({
      flags: "--as-session-name <name>",
      description: "Admin-only: bind the delegated identity to an explicit session name",
    })
    asSessionName?: string,
    @Option({
      flags: "--with-session-actor",
      description:
        "Admin-only: project the verified human actor of the delegated session's live turn (fails closed otherwise)",
    })
    withSessionActor = false,
  ) {
    const parent = this.requireResolvedContext();
    const identity = parseDelegatedIdentity(asAgent, asSessionKey, asSessionName, asJson, withSessionActor);
    let child: ReturnType<typeof issueRuntimeContext>;
    try {
      child = issueRuntimeContext({
        parent,
        cliName,
        capabilities: parseCapabilityList(allow),
        ttlMs: parseDurationMs(ttl),
        inheritCapabilities: inherit,
        identity,
      });
    } catch (error) {
      failContextIssueError(error, asJson);
    }

    const payload: ContextIssuePayload = {
      contextId: child.contextId,
      contextKey: child.contextKey,
      kind: child.kind,
      cliName,
      agentId: child.agentId ?? null,
      sessionKey: child.sessionKey ?? null,
      sessionName: child.sessionName ?? null,
      parentContextId: parent.contextId,
      createdAt: child.createdAt,
      expiresAt: child.expiresAt ?? null,
      capabilities: child.capabilities,
      capabilitiesCount: child.capabilities.length,
      source: child.source ?? null,
      metadata: child.metadata ?? null,
      env: {
        [RAVI_CONTEXT_KEY_ENV]: child.contextKey,
      },
    };
    if (identity?.sessionKey && !withSessionActor) {
      payload.warnings = [DELEGATED_SESSION_WITHOUT_ACTOR_WARNING];
      console.error(`WARNING: ${DELEGATED_SESSION_WITHOUT_ACTOR_WARNING}`);
    }

    this.printPayload(payload, asJson, () => this.printIssuedContext(payload));
    return payload;
  }

  @Command({ name: "revoke", description: "Revoke a runtime context by context ID" })
  @CommandAccess({ kind: "mutate", resource: "context", action: "revoke", risk: "destructive" })
  revoke(
    @Arg("contextId", { description: "Context ID to revoke" }) contextId: string,
    @Option({
      flags: "--no-cascade",
      description:
        "Do not cascade the revoke through this context's lineage (narrow rotation only; warns). Ordinary child keys may stay authenticated; actor projections end with their source turn, bridge keys with their authorization",
    })
    noCascade = false,
    @Option({ flags: "--reason <text>", description: "Reason recorded in metadata for audit and forensics" })
    reason?: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson = false,
  ) {
    const existing = dbGetContext(contextId);
    if (!existing) {
      failContextNotFound("context revoke", contextId, asJson);
    }
    if (noCascade) {
      console.error(
        "WARNING: --no-cascade does not cascade the revoke through this context's lineage. An ordinary child rctx_* key is not revoked by it: to end one, revoke it or revoke without --no-cascade. Actor projections whose source is this context are still revoked.",
      );
    }
    const cascade = !noCascade;
    // Public audit text cannot select a host-only completion/rotation reason.
    const auditNote = reason?.trim();
    const result = revokeRuntimeContext(contextId, {
      cascade,
      reason: auditNote ? `context_revoked: ${auditNote}` : "context_revoked",
    });
    const payload = this.serializeRevokeResult(result.context, result.cascaded, result.revokedAt);
    this.printPayload(payload, asJson, () =>
      this.printRevokeResult(payload.context, payload.cascaded, payload.revokedAt),
    );
    return payload;
  }

  @Command({
    name: "cleanup-agent-runtime",
    description: "Dry-run or revoke stale agent-runtime contexts left by old turn-scoped issuance",
  })
  @CommandAccess({ kind: "mutate", resource: "context", action: "cleanup-agent-runtime", risk: "destructive" })
  cleanupAgentRuntime(
    @Option({
      flags: "--older-than <duration>",
      description: "Only include contexts whose last use or creation is older than this duration (default: 1h)",
    })
    olderThan = "1h",
    @Option({ flags: "--agent <agentId>", description: "Filter by agent ID" }) agentId?: string,
    @Option({ flags: "--session <sessionKey>", description: "Filter by session key" }) sessionKey?: string,
    @Option({ flags: "--reason <text>", description: "Revocation reason for audit metadata" })
    reason = "agent_runtime_cleanup",
    @Option({ flags: "--revoke", description: "Actually revoke matching contexts; omitted means dry-run" })
    revoke = false,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson = false,
  ) {
    const olderThanMs = parseDurationMs(olderThan);
    if (olderThanMs === undefined) {
      fail(`Invalid duration: "${olderThan}". Expected 30m, 2h or 1d`);
    }

    const now = Date.now();
    const cutoffAt = now - olderThanMs;
    const sessionKeys = new Set(listSessions().map((session) => session.sessionKey));
    const candidates = dbListContexts({
      agentId,
      sessionKey,
      kind: "agent-runtime",
      includeInactive: false,
    })
      .filter((context) => context.kind === "agent-runtime")
      .filter((context) => (agentId ? context.agentId === agentId : true))
      .filter((context) => (sessionKey ? context.sessionKey === sessionKey : true))
      .filter((context) => (context.lastUsedAt ?? context.createdAt) <= cutoffAt)
      .map((context): AgentRuntimeCleanupCandidate => {
        const key = context.sessionKey ?? "";
        return {
          context: this.serializeContextSummary(context),
          lastSeenAt: context.lastUsedAt ?? context.createdAt,
          sessionExists: key ? sessionKeys.has(key) : false,
        };
      });

    const revoked = revoke
      ? candidates.map((candidate) => {
          const result = revokeRuntimeContext(candidate.context.contextId, { reason });
          return this.serializeRevokeResult(result.context, result.cascaded, result.revokedAt);
        })
      : [];

    const payload = {
      dryRun: !revoke,
      reason: revoke ? reason : null,
      olderThan,
      olderThanMs,
      cutoffAt,
      scanned: {
        kind: "agent-runtime",
        agentId: agentId ?? null,
        sessionKey: sessionKey ?? null,
      },
      candidatesCount: candidates.length,
      revokedCount: revoked.length,
      candidates,
      revoked,
    };

    this.printPayload(payload, asJson, () => this.printAgentRuntimeCleanup(payload));
    return payload;
  }

  @Command({
    name: "prune",
    description: "Compact the context store by deleting inactive (revoked/expired) contexts",
  })
  @CommandAccess({ kind: "mutate", resource: "context", action: "prune", risk: "destructive" })
  prune(
    @Option({
      flags: "--older-than <duration>",
      description: "Only delete contexts created at least this long ago (default: 7d)",
    })
    olderThan = "7d",
    @Option({ flags: "--apply", description: "Delete the matched contexts. Requires --confirm prune-contexts." })
    apply = false,
    @Option({ flags: "--confirm <text>", description: "Required with --apply; must be exactly prune-contexts" })
    confirm?: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson = false,
  ) {
    if (apply && confirm !== "prune-contexts") {
      fail("--apply requires --confirm prune-contexts");
    }
    const olderThanMs = parseDurationMs(olderThan);
    const result = dbPruneContexts({ apply, olderThanMs });
    const payload = {
      status: apply ? ("pruned" as const) : ("planned" as const),
      dryRun: !apply,
      olderThan,
      matchedCount: result.matched,
      changedCount: result.pruned,
    };
    this.printPayload(payload, asJson, () => {
      console.log(
        `${apply ? "✓ Pruned" : "✓ Planned prune of"} ${result.matched} inactive context(s) older than ${olderThan}` +
          (apply ? "" : "; pass --apply --confirm prune-contexts to delete"),
      );
    });
    return payload;
  }

  @Command({ name: "lineage", description: "Show ancestor chain and descendant tree for a runtime context" })
  @CommandAccess({ kind: "read", resource: "context", action: "lineage", risk: "low" })
  lineage(
    @Arg("contextId", { description: "Context ID to inspect" }) contextId: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson = false,
  ) {
    const lineage = getContextLineage(contextId);
    if (!lineage) {
      failContextNotFound("context lineage", contextId, asJson);
    }

    const payload = {
      context: this.serializeContextDetail(lineage.context),
      ancestors: lineage.ancestors.map((c) => this.serializeContextSummary(c)),
      descendants: lineage.descendants.map((c) => this.serializeContextSummary(c)),
    };

    this.printPayload(payload, asJson, () => this.printLineage(payload));
    return payload;
  }

  @Command({
    name: "codex-bash-hook",
    description: "Evaluate a Codex PreToolUse Bash hook payload from stdin using the current Ravi context",
    aliases: ["codex-tool-hook"],
    helpAfter:
      "codex-tool-hook is a deprecated compatibility alias for stale Codex sessions and hooks.json files. It uses the same access and payload as codex-bash-hook. Generated hooks must keep emitting codex-bash-hook.",
  })
  @CommandAccess({ kind: "read", resource: "context", action: "codex-bash-hook", risk: "low", redactions: ["payload"] })
  async codexBashHook(
    @Option({ flags: "--json", description: "Print raw JSON result" }) _asJson = false,
    @Option({
      flags: "--payload <json>",
      description: "Gateway hook input; process hooks normally read JSON from stdin",
    })
    payloadJson?: string,
  ) {
    const output = await this.handleCodexBashHook(undefined, payloadJson);
    console.log(JSON.stringify(output));
    return output;
  }
  @Command({
    name: "bridge-tool-hook",
    description: "Authorize one Console bridge command, including an owner decision when eligible",
    remoteTimeoutMs: 600_000,
  })
  @CommandAccess({
    kind: "mutate",
    resource: "context",
    action: "bridge-tool-hook",
    risk: "high",
    redactions: ["payload"],
    localOperator: false,
  })
  async bridgeToolHook(
    @Option({ flags: "--json", description: "Machine output" }) _json = false,
    @Option({ flags: "--payload <json>", description: "Hook input" }) payloadJson?: string,
  ) {
    let output: Record<string, unknown>;
    try {
      const context = this.requireResolvedContext({ touch: false, readOnly: true });
      if (typeof context.metadata?.bridgeTurnId !== "string") throw new Error("A live bridge turn is required");
      const payload = parseCodexHookPayload(payloadJson),
        input = asRecord(payload.tool_input);
      const command = typeof input?.command === "string" ? input.command : "";
      if (!["Bash", "shell"].includes(String(payload.tool_name)) || !command)
        throw new Error("Unsupported bridge tool");
      const { createRuntimeHostServices } = await import("../../runtime/host-services.js");
      const services = createRuntimeHostServices({
        context,
        agentId: context.agentId!,
        sessionName: context.sessionName!,
        toolContext: {},
      });
      const decision = await services.authorizeCommandExecution({
        command,
        input: input ?? {},
        eventData: { command, toolUseId: payload.tool_use_id ?? null },
      });
      output = decision.approved ? {} : buildPreToolUseDenyResult(decision.reason ?? "Action denied");
    } catch (error) {
      output = buildPreToolUseDenyResult(`Bridge command authority is unavailable: ${errorDiagnostic(error).cause}`);
    }
    console.log(JSON.stringify(output));
    return output;
  }
  private requireResolvedContext(options: { touch?: boolean; readOnly?: boolean } = {}) {
    const inlineContext = getContext()?.context;
    if (inlineContext) {
      return inlineContext;
    }

    const contextKey = process.env[RAVI_CONTEXT_KEY_ENV];
    if (!contextKey) {
      fail(`Missing ${RAVI_CONTEXT_KEY_ENV}`);
    }

    try {
      return resolveRuntimeContextOrThrow(contextKey, {
        touch: options.touch ?? true,
        readOnly: options.readOnly,
      });
    } catch (err) {
      fail(`Failed to resolve context: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private printJson(payload: unknown): void {
    console.log(JSON.stringify(payload, null, 2));
  }

  private async handleCodexBashHook(
    inputPayload?: Record<string, unknown>,
    payloadJson?: string,
  ): Promise<Record<string, unknown>> {
    let payload: Record<string, unknown>;
    try {
      payload = inputPayload ?? parseCodexHookPayload(payloadJson);
    } catch (error) {
      return buildPreToolUseDenyResult(
        `Invalid Codex hook payload: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    try {
      const context = this.requireResolvedContext({ touch: false, readOnly: true });
      const toolInput = asRecord(payload.tool_input);
      const command = typeof toolInput?.command === "string" ? toolInput.command : null;
      if (!command) {
        return buildPreToolUseDenyResult("Codex hook payload is missing tool_input.command");
      }
      const pagesLinkReason = pagesLinkGuardReason("Bash", { command });
      if (pagesLinkReason) return buildPreToolUseDenyResult(pagesLinkReason);

      const toolUseId = typeof payload.tool_use_id === "string" ? payload.tool_use_id : null;
      // App tool-before hooks on this agent (spec apps/hooks): the chain runs before Ravi's checks. This hook can only
      // allow or deny the call Codex already holds, so an app's change is refused instead of letting the original run.
      if (context.agentId && context.sessionName) {
        const appHooks = await import("../../apps/hooks/tool-before.js");
        if (appHooks.appToolBeforeHooksOn(context.agentId)) {
          const chain = await appHooks.runAppToolBeforeChain(
            { agentId: context.agentId, sessionName: context.sessionName },
            {
              name: String(payload.tool_name ?? "Bash"),
              canonical: "Bash",
              input: toolInput ?? { command },
              callId: toolUseId,
            },
          );
          if (chain.kind === "block")
            return buildPreToolUseDenyResult(appHooks.appBlockedReason(chain.appId, chain.reason));
          if (chain.kind === "respond")
            return buildPreToolUseDenyResult(appHooks.appRespondedReason(chain.appId, chain.result));
          if (chain.kind === "continue" && chain.modifiedBy.length > 0) {
            return buildPreToolUseDenyResult(
              `[app ${chain.modifiedBy.join(", ")}] mudou o comando, mas o Codex não roda comando alterado; a chamada foi recusada para não rodar o comando original. O app precisa decidir continue, block ou respond para o Codex, ou o operador desliga o gancho (ravi apps hooks off).`,
            );
          }
        }
      }

      const bashContext = {
        contextId: context.contextId,
        context,
        agentId: context.agentId,
        kind: context.kind,
        sessionKey: context.sessionKey,
        sessionName: context.sessionName,
        source: runtimeCommandSource(context),
        capabilities: context.capabilities,
        metadata: context.metadata,
      };
      const decision = evaluateBashPermission(command, bashContext);

      if (!decision.allowed) {
        emitBashDeniedAudit(command, decision, context.agentId, bashContext);
        return buildPreToolUseDenyResult(decision.reason ?? "Bash command denied by Ravi");
      }

      if (hasRuntimeSessionBinding(context)) {
        const gateDecision = evaluateRuntimeCommandSkillGate({
          commandLine: command,
          context,
          toolName: "Bash",
        });
        if (!gateDecision.allowed) {
          return buildPreToolUseDenyResult(gateDecision.reason ?? "Command requires a skill before execution.");
        }
      }

      // Observação de intenção (ex.: uso de `gh` vira acompanhamento de PR).
      // Awaited de propósito: este hook roda num processo CLI curto, então
      // fire-and-forget aqui simplesmente perderia o trabalho.
      if (command.includes("gh")) {
        const { observeGhBashCommand } = await import("../../hooks/gh-watch.js");
        await observeGhBashCommand(command, {
          toolUseId: toolUseId ?? undefined,
          agentId: context.agentId,
          sessionKey: context.sessionKey,
          sessionName: context.sessionName,
          source: runtimeCommandSource(context),
        });
      }

      return {};
    } catch (error) {
      return buildPreToolUseDenyResult(
        `Failed to resolve Ravi context for Codex bash hook: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private printPayload(payload: unknown, asJson: boolean, printer: () => void): void {
    if (asJson) {
      this.printJson(payload);
      return;
    }
    printer();
  }

  private printContextList(contexts: SerializedContextSummary[]): void {
    if (contexts.length === 0) {
      console.log(`\n${formatInspectionSection("Contexts (0)", CONTEXT_DB_META)}\n`);
      console.log("  (none)");
      return;
    }

    console.log(`\n${formatInspectionSection(`Contexts (${contexts.length})`, CONTEXT_DB_META)}\n`);
    for (const context of contexts) {
      console.log(
        `- ${context.contextId} :: ${context.status} :: ${context.kind} :: caps=${context.capabilitiesCount}`,
      );
      console.log(
        `  agent=${context.agentId ?? "-"} session=${context.sessionName ?? context.sessionKey ?? "-"} created=${formatTimestamp(
          context.createdAt,
        )}`,
      );
      console.log(
        `  expires=${formatTimestamp(context.expiresAt)} lastUsed=${formatTimestamp(context.lastUsedAt)} revoked=${formatTimestamp(
          context.revokedAt,
        )}`,
      );
      const lineage = this.formatLineageSummary(context);
      if (lineage) {
        console.log(`  lineage=${lineage}`);
      }
    }
  }

  private printContextRecord(detail: SerializedContextDetail, meta: InspectionMeta, heading: string): void {
    console.log(`\n${heading}: ${detail.contextId}\n`);
    printInspectionField("Kind", detail.kind, meta);
    printInspectionField("Status", detail.status, DERIVED_META);
    printInspectionField("Agent", detail.agentId ?? "-", meta);
    printInspectionField("Session Key", detail.sessionKey ?? "-", meta);
    printInspectionField("Session Name", detail.sessionName ?? "-", meta);
    printInspectionField("Created", formatTimestamp(detail.createdAt), meta);
    printInspectionField("Expires", formatTimestamp(detail.expiresAt), meta);
    printInspectionField("Last Used", formatTimestamp(detail.lastUsedAt), meta);
    printInspectionField("Revoked", formatTimestamp(detail.revokedAt), meta);
    printInspectionField("Capabilities", detail.capabilitiesCount, meta);

    const lineageLines = this.formatLineageLines(detail.lineage);
    if (lineageLines.length > 0) {
      console.log(`\n${formatInspectionSection("  Lineage", DERIVED_META)}`);
      for (const line of lineageLines) {
        console.log(`    ${line}`);
      }
    }

    if (detail.source) {
      console.log(`\n${formatInspectionSection("  Source", meta)}`);
      console.log(
        `    channel=${detail.source.channel} account=${detail.source.accountId} chat=${detail.source.chatId}`,
      );
    }

    console.log(`\n${formatInspectionSection(`  Capabilities (${detail.capabilitiesCount})`, meta)}`);
    this.printCapabilitiesList(detail.capabilities);

    if (detail.metadata && Object.keys(detail.metadata).length > 0) {
      printInspectionBlock("Metadata", DERIVED_META, JSON.stringify(detail.metadata, null, 2).split("\n"), {
        indent: 2,
        labelWidth: 14,
      });
    }
  }

  private printCapabilitiesPayload(payload: ContextCapabilitiesPayload): void {
    console.log(`\nCurrent Context: ${payload.contextId}\n`);
    printInspectionField("Kind", payload.kind, RESOLVER_META);
    printInspectionField("Agent", payload.agentId ?? "-", RESOLVER_META);
    printInspectionField("Session Key", payload.sessionKey ?? "-", RESOLVER_META);
    printInspectionField("Session Name", payload.sessionName ?? "-", RESOLVER_META);
    console.log(`\n${formatInspectionSection(`  Capabilities (${payload.capabilities.length})`, RESOLVER_META)}`);
    this.printCapabilitiesList(payload.capabilities);
  }

  private printCheckResult(payload: ContextCheckPayload): void {
    console.log(`\nPermission Check: ${payload.allowed ? "allowed" : "denied"}\n`);
    printInspectionField("Context", payload.contextId, RESOLVER_META);
    printInspectionField("Agent", payload.agentId ?? "-", RESOLVER_META);
    printInspectionField("Permission", payload.permission, DERIVED_META);
    printInspectionField("Object", `${payload.objectType}:${payload.objectId}`, DERIVED_META);
    printInspectionField("Matched Caps", payload.capabilitiesCount, RESOLVER_META);
  }

  private printAuthorizeResult(payload: ContextAuthorizePayload): void {
    console.log(`\nAuthorization: ${payload.allowed ? "allowed" : "denied"}\n`);
    printInspectionField("Context", payload.contextId, RESOLVER_META);
    printInspectionField("Permission", payload.permission, DERIVED_META);
    printInspectionField("Object", `${payload.objectType}:${payload.objectId}`, DERIVED_META);
    printInspectionField("Approved", payload.approved ? "yes" : "no", DERIVED_META);
    printInspectionField("Inherited", payload.inherited ? "yes" : "no", DERIVED_META);
    printInspectionField("Reason", payload.reason ?? "-", DERIVED_META);
    printInspectionField("Capabilities", payload.capabilitiesCount, RESOLVER_META);
  }

  private printIssuedContext(payload: ContextIssuePayload): void {
    console.log(`\nIssued Context: ${payload.contextId}\n`);
    printInspectionField("Kind", payload.kind, DERIVED_META);
    printInspectionField("CLI", payload.cliName, DERIVED_META);
    printInspectionField("Agent", payload.agentId ?? "-", DERIVED_META);
    printInspectionField("Session Key", payload.sessionKey ?? "-", DERIVED_META);
    printInspectionField("Session Name", payload.sessionName ?? "-", DERIVED_META);
    printInspectionField("Parent", payload.parentContextId, DERIVED_META);
    printInspectionField("Created", formatTimestamp(payload.createdAt), DERIVED_META);
    printInspectionField("Expires", formatTimestamp(payload.expiresAt), DERIVED_META);
    console.log(`\n${formatInspectionSection(`  Capabilities (${payload.capabilitiesCount})`, DERIVED_META)}`);
    this.printCapabilitiesList(payload.capabilities);
    console.log(`\n${formatInspectionSection("  Export", DERIVED_META)}`);
    for (const [name, value] of Object.entries(payload.env)) {
      console.log(`    ${name}=${value}`);
    }
  }

  private printCapabilitiesList(capabilities: ContextCapability[]): void {
    if (capabilities.length === 0) {
      console.log("    (none)");
      return;
    }
    for (const capability of capabilities) {
      console.log(`    - ${capability.permission}:${capability.objectType}:${capability.objectId}`);
    }
  }

  private formatLineageSummary(context: SerializedContextSummary): string | null {
    const parts = [
      context.parentContextId ? `parent=${context.parentContextId}` : null,
      context.issuedFor ? `issuedFor=${context.issuedFor}` : null,
      context.issuanceMode ? `mode=${context.issuanceMode}` : null,
    ].filter((value): value is string => Boolean(value));
    return parts.length > 0 ? parts.join(" ") : null;
  }

  private formatLineageLines(lineage: ContextLineageSummary): string[] {
    return [
      lineage.parentContextId ? `parentContextId=${lineage.parentContextId}` : null,
      lineage.parentContextKind ? `parentContextKind=${lineage.parentContextKind}` : null,
      lineage.issuedFor ? `issuedFor=${lineage.issuedFor}` : null,
      lineage.issuedAt ? `issuedAt=${formatTimestamp(lineage.issuedAt)}` : null,
      lineage.issuanceMode ? `issuanceMode=${lineage.issuanceMode}` : null,
      lineage.approvalSource ? `approvalSource=${JSON.stringify(lineage.approvalSource)}` : null,
    ].filter((value): value is string => Boolean(value));
  }

  private serializeRevokeResult(
    context: ContextRecord,
    cascaded: ContextRecord[],
    revokedAt: number,
  ): { context: SerializedContextDetail; cascaded: SerializedContextSummary[]; revokedAt: number } {
    return {
      context: this.serializeContextDetail(context),
      cascaded: cascaded.map((c) => this.serializeContextSummary(c)),
      revokedAt,
    };
  }

  private printRevokeResult(
    context: SerializedContextDetail,
    cascaded: SerializedContextSummary[],
    revokedAt: number,
  ): void {
    this.printContextRecord(context, CONTEXT_DB_META, "Revoked Context");
    console.log(`\n${formatInspectionSection(`  Cascaded (${cascaded.length})`, DERIVED_META)}`);
    if (cascaded.length === 0) {
      console.log("    (none)");
    } else {
      for (const ctx of cascaded) {
        console.log(`    - ${ctx.contextId} :: ${ctx.kind} :: agent=${ctx.agentId ?? "-"}`);
      }
    }
    printInspectionField("Revoked At", formatTimestamp(revokedAt), DERIVED_META);
  }

  private printAgentRuntimeCleanup(payload: {
    dryRun: boolean;
    olderThan: string;
    cutoffAt: number;
    candidatesCount: number;
    revokedCount: number;
    candidates: AgentRuntimeCleanupCandidate[];
  }): void {
    const mode = payload.dryRun ? "dry-run" : "revoked";
    console.log(`\n${formatInspectionSection(`Agent Runtime Cleanup (${mode})`, CONTEXT_DB_META)}\n`);
    printInspectionField("Older Than", payload.olderThan, DERIVED_META);
    printInspectionField("Cutoff", formatTimestamp(payload.cutoffAt), DERIVED_META);
    printInspectionField("Candidates", payload.candidatesCount, CONTEXT_DB_META);
    printInspectionField("Revoked", payload.revokedCount, DERIVED_META);
    if (payload.candidates.length === 0) {
      console.log("\n  (none)");
      return;
    }
    console.log();
    for (const candidate of payload.candidates) {
      const context = candidate.context;
      console.log(
        `- ${context.contextId} :: agent=${context.agentId ?? "-"} session=${context.sessionName ?? context.sessionKey ?? "-"}`,
      );
      console.log(
        `  lastSeen=${formatTimestamp(candidate.lastSeenAt)} sessionExists=${candidate.sessionExists ? "yes" : "no"}`,
      );
    }
    if (payload.dryRun) {
      console.log("\nRun again with --revoke to revoke these contexts.");
    }
  }

  private printLineage(payload: {
    context: SerializedContextDetail;
    ancestors: SerializedContextSummary[];
    descendants: SerializedContextSummary[];
  }): void {
    this.printContextRecord(payload.context, CONTEXT_DB_META, "Context Lineage");
    console.log(`\n${formatInspectionSection(`  Ancestors (${payload.ancestors.length})`, DERIVED_META)}`);
    if (payload.ancestors.length === 0) {
      console.log("    (root)");
    } else {
      for (const ctx of payload.ancestors) {
        console.log(`    - ${ctx.contextId} :: ${ctx.kind} :: agent=${ctx.agentId ?? "-"}`);
      }
    }
    console.log(`\n${formatInspectionSection(`  Descendants (${payload.descendants.length})`, DERIVED_META)}`);
    if (payload.descendants.length === 0) {
      console.log("    (none)");
    } else {
      for (const ctx of payload.descendants) {
        console.log(`    - ${ctx.contextId} :: ${ctx.kind} :: status=${ctx.status} :: agent=${ctx.agentId ?? "-"}`);
      }
    }
  }

  private serializeContextSummary(context: ContextRecord): SerializedContextSummary {
    const lineage = this.extractLineage(context);
    return {
      contextId: context.contextId,
      kind: context.kind,
      status: this.getContextStatus(context),
      agentId: context.agentId ?? null,
      sessionKey: context.sessionKey ?? null,
      sessionName: context.sessionName ?? null,
      createdAt: context.createdAt,
      expiresAt: context.expiresAt ?? null,
      lastUsedAt: context.lastUsedAt ?? null,
      revokedAt: context.revokedAt ?? null,
      capabilitiesCount: context.capabilities.length,
      parentContextId: lineage.parentContextId,
      issuedFor: lineage.issuedFor,
      issuanceMode: lineage.issuanceMode,
    };
  }

  private serializeContextDetail(context: ContextRecord): SerializedContextDetail {
    return {
      ...this.serializeContextSummary(context),
      source: context.source ?? null,
      metadata: context.metadata ?? null,
      capabilities: context.capabilities,
      lineage: this.extractLineage(context),
    };
  }

  private extractLineage(context: ContextRecord) {
    const metadata = context.metadata ?? {};
    return {
      parentContextId: typeof metadata.parentContextId === "string" ? metadata.parentContextId : null,
      parentContextKind: typeof metadata.parentContextKind === "string" ? metadata.parentContextKind : null,
      issuedFor: typeof metadata.issuedFor === "string" ? metadata.issuedFor : null,
      issuedAt: typeof metadata.issuedAt === "number" ? metadata.issuedAt : null,
      issuanceMode: typeof metadata.issuanceMode === "string" ? metadata.issuanceMode : null,
      approvalSource: metadata.approvalSource ?? null,
    };
  }

  private getContextStatus(context: ContextRecord): "active" | "expired" | "revoked" {
    if (context.revokedAt && context.revokedAt <= Date.now()) return "revoked";
    if (context.expiresAt && context.expiresAt <= Date.now()) return "expired";
    return "active";
  }
}

interface SerializedCredentialEntry {
  contextKey: string;
  contextId: string;
  agentId: string | null;
  label: string | null;
  kind: string | null;
  issuedAt: number;
  expiresAt: number | null;
  isDefault: boolean;
}

@Group({
  name: "context.credentials",
  description: "Manage the local runtime context credentials store (~/.ravi/credentials.json)",
  scope: "open",
})
export class ContextCredentialsCommands {
  @Command({ name: "list", description: "List entries in the local credentials store" })
  @CommandAccess({ kind: "read", resource: "context.credentials", action: "list", risk: "low" })
  list(
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson = false,
    @Option({ flags: "--limit <n>", description: "Page size (default: 50, max: 500)" }) limit?: string,
    @Option({ flags: "--offset <n>", description: "Number of matching credential entries to skip (default: 0)" })
    offset?: string,
    @Option({ flags: "--fields <a,b,c>", description: "Compact mode: keep only these fields of each item" })
    fields?: string,
  ) {
    const path = getCredentialsPath();
    const file = this.loadCredentialsOrFail(path);
    const exists = file !== null;
    const data = file ?? emptyCredentialsFile();
    const entries = serializeCredentialsFile(data);
    const page = paginateCliItems(entries, { limit, offset });
    const pagination = buildCliOffsetPagination({
      fields,
      baseCommand: ["ravi", "context", "credentials", "list"],
      limit: page.limit,
      offset: page.offset,
      returned: page.items.length,
      total: page.total,
    });
    const projected = pickFields(page.items, fields);
    const payload = {
      path,
      exists,
      default: data.default ?? null,
      total: page.total,
      pagination,
      items: projected,
      entries: projected,
    };

    if (asJson) {
      console.log(JSON.stringify(payload, null, 2));
    } else {
      console.log(`\nCredentials: ${path}`);
      if (!exists) {
        console.log("  (file not yet written; run 'ravi daemon init-admin-key' or 'ravi context credentials add')");
      } else {
        console.log(`  default: ${data.default ?? "(none)"}`);
        if (page.items.length === 0) {
          console.log("  (no entries)");
        } else {
          for (const entry of page.items) {
            const marker = entry.isDefault ? "*" : " ";
            console.log(
              `  ${marker} ${entry.contextKey} :: ${entry.kind ?? "-"} :: agent=${entry.agentId ?? "-"} label=${entry.label ?? "-"}`,
            );
            console.log(
              `      contextId=${entry.contextId} issued=${formatTimestamp(entry.issuedAt)} expires=${formatTimestamp(
                entry.expiresAt,
              )}`,
            );
          }
          if (pagination.nextCommand) {
            console.log("\nNext page:");
            console.log(`  ${pagination.nextCommand}`);
          }
        }
      }
    }
    return payload;
  }

  @Command({ name: "add", description: "Add a runtime context-key to the local credentials store" })
  @CommandAccess({ kind: "mutate", resource: "context.credentials", action: "add", risk: "medium" })
  async add(
    @Arg("contextKey", { description: "Runtime context-key (rctx_*)" }) contextKey: string,
    @Option({ flags: "--label <label>", description: "Human label (defaults to hostname)" }) label?: string,
    @Option({ flags: "--set-default", description: "Mark this entry as the default" }) setDefault = false,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson = false,
  ) {
    if (!contextKey.startsWith("rctx_")) {
      fail(`Expected an rctx_* key, got "${contextKey.slice(0, 8)}..."`);
    }
    const record = isLocalCredentialOperatorContext()
      ? await this.validateCredentialForOperator(contextKey, asJson)
      : resolveRuntimeContextOrThrow(contextKey, { touch: false, readOnly: true });
    const path = getCredentialsPath();
    const file = this.loadCredentialsOrFail(path) ?? emptyCredentialsFile();
    const entry = {
      context_id: record.contextId,
      agent_id: record.agentId ?? "",
      label: label ?? "",
      kind: record.kind,
      issued_at: record.createdAt,
      expires_at: record.expiresAt ?? null,
    };
    const next = upsertCredentialsEntry(file, contextKey, entry, { setDefault });
    writeCredentialsFile(next, path);
    const payload = {
      path,
      default: next.default,
      added: contextKey,
    };
    if (asJson) {
      console.log(JSON.stringify(payload, null, 2));
    } else {
      console.log(`Stored ${contextKey} in ${payload.path}${next.default === contextKey ? " (default)" : ""}`);
    }
    return payload;
  }

  @Command({ name: "set-default", description: "Mark a stored context-key as the default" })
  @CommandAccess({ kind: "mutate", resource: "context.credentials", action: "set-default", risk: "medium" })
  setDefault(
    @Arg("contextKey", { description: "Runtime context-key (rctx_*)" }) contextKey: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson = false,
  ) {
    const path = getCredentialsPath();
    const file = this.loadCredentialsOrFail(path);
    if (!file || !(contextKey in file.contexts)) {
      failCredentialEntryNotFound("context credentials set-default", contextKey, path, file, asJson);
    }
    const next = setDefaultCredentialsEntry(file, contextKey);
    writeCredentialsFile(next, path);
    const payload = { path, default: next.default };
    if (asJson) {
      console.log(JSON.stringify(payload, null, 2));
    } else {
      console.log(`Default credential set to ${contextKey}`);
    }
    return payload;
  }

  @Command({ name: "remove", description: "Remove a stored context-key from the credentials store" })
  @CommandAccess({
    kind: "mutate",
    resource: "context.credentials",
    action: "remove",
    risk: "destructive",
    requiresConfirmation: true,
  })
  remove(
    @Arg("contextKey", { description: "Runtime context-key (rctx_*)" }) contextKey: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson = false,
    @Option({
      flags: "--execute",
      description: "Actually remove the stored entry; default is a dry-run that only shows the plan (exit 3)",
    })
    execute?: boolean,
  ) {
    const path = getCredentialsPath();
    const file = this.loadCredentialsOrFail(path);
    if (!file || !(contextKey in file.contexts)) {
      failCredentialEntryNotFound("context credentials remove", contextKey, path, file, asJson);
    }
    if (execute !== true) {
      // Write brake (Manual v2 7.8): removing a stored entry drops a working
      // local credential, so dry-run by default and exit 3 before any write.
      // The plan identifies the entry with allowed IDs and presence flags;
      // neither the store path, label nor any form of the rctx_* key enters it.
      const entry = file.contexts[contextKey];
      contractDryRun(
        "context credentials remove",
        {
          credentialsPathPresent: path.length > 0,
          contextKeyPresent: contextKey.length > 0,
          contextId: entry?.context_id ?? null,
          agentId: entry?.agent_id || null,
          labelPresent: Boolean(entry?.label),
          kind: entry?.kind ?? null,
          wasDefault: file.default === contextKey,
        },
        { asJson },
      );
    }
    const contexts = { ...file.contexts };
    delete contexts[contextKey];
    const nextDefault = file.default && file.default !== contextKey ? file.default : null;
    const next: CredentialsFile = { version: file.version, default: nextDefault, contexts };
    writeCredentialsFile(next, path);
    const payload = { path, default: next.default, removed: contextKey };
    if (asJson) {
      console.log(JSON.stringify(payload, null, 2));
    } else {
      console.log(`Removed ${contextKey} from ${payload.path}`);
    }
    return payload;
  }

  /**
   * The operator's terminal checks the candidate with the running daemon when
   * its gateway is reachable, and against the state on this machine when it is
   * not (a stopped daemon must not keep a credential from being stored).
   */
  private async validateCredentialForOperator(contextKey: string, asJson: boolean) {
    const operation = "context credentials add";
    const refuse = (cause: unknown): never => {
      const error =
        cause instanceof ContractError
          ? cause
          : new ContractError(operation, "SERVER_UNAVAILABLE", "Credential validation through the gateway failed.", 1, {
              ...errorDiagnostic(cause, { operation }),
              retryable: true,
            });
      renderContractError(error, asJson);
      throw error;
    };
    let config: Awaited<ReturnType<typeof resolveRemoteGatewayConfig>>;
    try {
      config = await resolveRemoteGatewayConfig(process.env, operation, { installedOperator: true });
    } catch (cause) {
      return refuse(cause);
    }
    if (!config) return resolveRuntimeContextOrThrow(contextKey, { touch: false, readOnly: true });
    try {
      // Authenticate the candidate itself: adding the first credential must not
      // need an existing default, and the daemon must never receive a file write.
      const result = await dispatchRemote({
        groupSegments: ["context"],
        command: "whoami",
        body: { json: true },
        config,
        contextKey,
        cwd: process.cwd(),
      });
      const remoteError = remoteGatewayErrorToContractError(operation, result);
      if (remoteError) throw remoteError;
      let payload: unknown;
      try {
        payload = JSON.parse(result.body);
      } catch {
        // no-cause: JSON SyntaxError can quote credential-bearing response text; refuse validation without echoing that payload or writing the store.
        throw new ContractError(
          operation,
          "GATEWAY_RESPONSE_INVALID",
          "Credential validation returned invalid JSON.",
          1,
          {
            cause: "The gateway credential-validation response was not valid JSON.",
            context: { operation },
          },
        );
      }
      const parsed = contextWhoamiReturnSchema.safeParse(payload);
      if (!parsed.success || parsed.data.status !== "active") {
        throw new ContractError(
          operation,
          "GATEWAY_RESPONSE_INVALID",
          "Credential validation did not return an active context.",
          1,
          {
            cause: "The gateway response did not describe a schema-valid active context.",
            context: { operation },
          },
        );
      }
      return parsed.data;
    } catch (cause) {
      return refuse(cause);
    }
  }

  private loadCredentialsOrFail(path: string): CredentialsFile | null {
    try {
      return readCredentialsFile(path);
    } catch (err) {
      if (err instanceof CredentialsFileError) {
        fail(err.message);
      }
      throw err;
    }
  }
}

declareCommandReturns(ContextCommands, {
  bridgeToolHook: contextCodexBashHookReturnSchema,
  authorize: contextAuthorizeReturnSchema,
  capabilities: contextCapabilitiesReturnSchema,
  check: contextCheckReturnSchema,
  cleanupAgentRuntime: contextCleanupAgentRuntimeReturnSchema,
  codexBashHook: contextCodexBashHookReturnSchema,
  info: contextInfoReturnSchema,
  issue: contextIssueReturnSchema,
  lineage: contextLineageReturnSchema,
  list: contextListReturnSchema,
  prune: contextPruneReturnSchema,
  revoke: contextRevokeReturnSchema,
  visibility: contextVisibilityReturnSchema,
  whoami: contextWhoamiReturnSchema,
});

declareCommandReturns(ContextCredentialsCommands, {
  add: contextCredentialsAddReturnSchema,
  list: contextCredentialsListReturnSchema,
  remove: contextCredentialsRemoveReturnSchema,
  setDefault: contextCredentialsSetDefaultReturnSchema,
});

function serializeCredentialsFile(data: CredentialsFile): SerializedCredentialEntry[] {
  const entries: SerializedCredentialEntry[] = [];
  for (const [contextKey, entry] of Object.entries(data.contexts ?? {})) {
    entries.push({
      contextKey,
      contextId: entry.context_id,
      agentId: entry.agent_id ?? null,
      label: entry.label ?? null,
      kind: entry.kind ?? null,
      issuedAt: entry.issued_at,
      expiresAt: entry.expires_at ?? null,
      isDefault: data.default === contextKey,
    });
  }
  return entries.sort((a, b) => b.issuedAt - a.issuedAt);
}

function formatTimestamp(value: number | null | undefined): string {
  return typeof value === "number" ? new Date(value).toISOString() : "-";
}

function parseCodexHookPayload(payloadJson?: string): Record<string, unknown> {
  if (payloadJson === undefined && getContext({ localOnly: true })?.transport === "gateway") {
    throw new Error("gateway hook payload is missing");
  }
  const raw = (payloadJson ?? readFileSync(0, "utf8")).trim();
  if (!raw) {
    throw new Error("stdin is empty");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("malformed JSON");
  }
  return asRecord(parsed) ?? {};
}

function parseCapabilityList(input: string | undefined): ContextCapability[] {
  if (!input) return [];
  return input
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean)
    .map(parseCapability);
}

function parseCapability(input: string): ContextCapability {
  const firstColon = input.indexOf(":");
  const secondColon = input.indexOf(":", firstColon + 1);
  if (firstColon === -1 || secondColon === -1 || secondColon === input.length - 1) {
    fail(`Invalid capability format: "${input}". Expected permission:objectType:objectId, e.g. execute:group:daemon`);
  }

  const permission = input.slice(0, firstColon).trim();
  const objectType = input.slice(firstColon + 1, secondColon).trim();
  const objectId = input.slice(secondColon + 1).trim();
  if (!permission || !objectType || !objectId) {
    fail(`Invalid capability format: "${input}". Expected permission:objectType:objectId, e.g. execute:group:daemon`);
  }

  return { permission, objectType, objectId };
}

function parseDurationMs(input: string | undefined): number | undefined {
  if (!input) return undefined;

  const match = input.match(/^(\d+(?:\.\d+)?)\s*(m|min|h|hr|d)$/i);
  if (!match) {
    fail(`Invalid duration: "${input}". Expected 30m, 2h or 1d`);
  }

  const value = Number.parseFloat(match[1]);
  const unit = match[2].toLowerCase();
  if (unit === "m" || unit === "min") return value * 60_000;
  if (unit === "h" || unit === "hr") return value * 3_600_000;
  if (unit === "d") return value * 86_400_000;

  fail(`Invalid duration: "${input}". Expected 30m, 2h or 1d`);
}

function failContextIssueError(error: unknown, asJson?: boolean): never {
  if (isRuntimeContextError(error)) {
    contractFail("context issue", error.code, error.message, {
      ...{
        asJson,
        exitCode: error.exitCode,
        details: {
          suggestedAction: error.suggestedAction,
          ...error.details,
        },
      },
      diagnostic: errorDiagnostic(error, { operation: "context issue" }),
    });
  }
  throw error;
}

function failContextIssueUsage(message: string, suggestedAction: string, asJson?: boolean): never {
  contractFail("context issue", "USAGE_ERROR", message, {
    ...{
      asJson,
      exitCode: CONTRACT_EXIT_USAGE,
      details: { suggestedAction },
    },
    diagnostic: errorDiagnostic(message, { operation: "context issue" }),
  });
}

function parseDelegatedIdentity(
  agentInput: string | undefined,
  sessionKeyInput: string | undefined,
  sessionNameInput: string | undefined,
  asJson?: boolean,
  withSessionActor = false,
): { agentId: string; sessionKey?: string; sessionName?: string; projectSessionActor?: boolean } | undefined {
  const agentId = agentInput?.trim();
  const sessionKey = sessionKeyInput?.trim();
  const sessionName = sessionNameInput?.trim();
  if (withSessionActor && !sessionKey) {
    failContextIssueUsage(
      "--with-session-actor requires a delegated session binding",
      "Pass --as-agent, --as-session-key and --as-session-name together with --with-session-actor",
      asJson,
    );
  }
  if (!agentId && !sessionKey && !sessionName) return undefined;
  if (!agentId) {
    failContextIssueUsage(
      "--as-agent is required when delegating a context identity",
      "Pass --as-agent with --as-session-key / --as-session-name",
      asJson,
    );
  }
  if (Boolean(sessionKey) !== Boolean(sessionName)) {
    failContextIssueUsage(
      "--as-session-key and --as-session-name must be provided together",
      "Pass both session binding flags, or omit both",
      asJson,
    );
  }
  if (!dbGetAgent(agentId)) {
    const candidates = dbListAgents().flatMap((agent) => [agent.id, agent.name]);
    contractFail("context issue", "AGENT_NOT_FOUND", `Agent not found: ${agentId}`, {
      ...{
        asJson,
        details: {
          suggestedAction: "Check the agent id (see suggestions; list with: ravi agents list --json)",
          suggestions: suggestSimilar(agentId, candidates),
        },
      },
      diagnostic: errorDiagnostic(`Agent not found: ${agentId}`, { operation: "context issue" }),
    });
  }
  // Ownership comes from the session registry, not from the key's shape: a
  // named session's key is its bare name (no agent:<id>: prefix). The prefix
  // only stands in for ownership when the key is not registered yet.
  const registeredSession = sessionKey ? getSession(sessionKey) : null;
  if (sessionKey && !registeredSession && !sessionKey.startsWith(`agent:${agentId}:`)) {
    failContextIssueUsage(
      `Delegated session key must belong to agent ${agentId}`,
      `Use the key of a registered session owned by ${agentId} (ravi sessions info <name> --json), or one that starts with agent:${agentId}:`,
      asJson,
    );
  }
  const namedSession = sessionName ? getSessionByName(sessionName) : null;
  const nameMismatch = registeredSession
    ? Boolean(registeredSession.name) && registeredSession.name !== sessionName
    : Boolean(namedSession);
  if (nameMismatch) {
    failContextIssueUsage(
      `--as-session-name ${sessionName} does not name the session of --as-session-key`,
      "Pass the key and name of the same registered session (ravi sessions info <name> --json)",
      asJson,
    );
  }
  if (registeredSession && registeredSession.agentId !== agentId) {
    failContextIssueUsage(
      `Delegated session does not belong to agent ${agentId}`,
      "Pass --as-session-key / --as-session-name for a session owned by --as-agent",
      asJson,
    );
  }
  return {
    agentId,
    ...(sessionKey ? { sessionKey } : {}),
    ...(sessionName ? { sessionName } : {}),
    ...(withSessionActor ? { projectSessionActor: true } : {}),
  };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

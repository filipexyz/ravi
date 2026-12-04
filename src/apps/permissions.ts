import { getContext } from "../cli/context.js";
import { buildAuditContextProvenance } from "../permissions/audit-provenance.js";
import { recordAndEmitPermissionDenial } from "../permissions/denials.js";
import { dbGetContext, type ContextRecord } from "../router/router-db.js";
import { isRuntimeContextLive } from "../runtime/context-liveness.js";
import { askResourceSource, resourceSubjectOf } from "../permissions/source/resource-ask.js";
import { normalizeAppId } from "./service.js";
import { storeExposureFor } from "./store/gate.js";
import { RaviAppError, type RaviAppCheckResult, type RaviAppManifestRecord } from "./types.js";

export class RaviAppPermissionDeniedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RaviAppPermissionDeniedError";
  }
}

export function canUseApp(appId: string): boolean {
  return canAccessApp(appId, "use");
}

export function canExecuteApp(appId: string): boolean {
  return canAccessApp(appId, "execute");
}

export function canAccessApp(appId: string, relation: "use" | "execute"): boolean {
  const normalizedAppId = normalizeAppId(appId);
  const ctx = getContext();
  // A store app needs the operator's `ravi apps allow` on top of the agent's own grants (spec apps/store).
  if (ctx?.agentId && storeExposureFor(normalizedAppId, ctx.context?.agentId ?? ctx.agentId) === "hidden") return false;

  // One question to the permission source, which is the only place that decides: the local operator, an agent and an
  // issued context are all answered there. An issued context comes first, so a context issued without an agent (the
  // voice device key) is what it carries, never the operator.
  const context = relation === "use" ? visibilityContext(ctx?.context) : ctx?.context;
  return askResourceSource(resourceSubjectOf({ agentId: ctx?.agentId, context }), relation, "app", [normalizedAppId]);
}

/**
 * The `apps` app answers "which apps exist" by running `ravi apps list` under a child credential that holds only its
 * own `context.allow` (`execute:group:apps`). Judged by that credential, no app passes `use:app:<id>` and the listing
 * is empty. Every `use` decision of that child (the listing, and whether a non-mutating operation may run) is therefore
 * judged by the caller that asked: the live parent context. `execute` is never lent. The child never holds more than
 * its parent (issue refuses that), so this widens nothing; a gone or revoked parent falls back to the child.
 */
function visibilityContext(context: ContextRecord | undefined): ContextRecord | undefined {
  if (!context || context.kind !== "app-runtime" || context.metadata?.appId !== "apps") return context;
  // A revoked or expired child keeps no borrowed authority: it falls back to its own (narrow) grants.
  if (!isRuntimeContextLive(context)) return context;
  const parentId = context.metadata?.parentContextId;
  const parent = typeof parentId === "string" ? dbGetContext(parentId) : null;
  return parent && isRuntimeContextLive(parent) ? parent : context;
}

export function filterVisibleAppManifests<T extends RaviAppManifestRecord>(records: T[]): T[] {
  return records.filter((record) => canUseApp(record.manifest?.id ?? record.id));
}

export function filterVisibleAppChecks<T extends RaviAppCheckResult>(records: T[]): T[] {
  return records.filter((record) => canUseApp(record.id));
}

export function assertCanUseApp(appId: string): void {
  const normalizedAppId = normalizeAppId(appId);
  if (canUseApp(normalizedAppId)) return;
  recordAppPermissionDenial(normalizedAppId, "use", `Permission denied: requires use on app:${normalizedAppId}`);
  throw new RaviAppError("not_found", `App not found: ${normalizedAppId}`);
}

export function assertCanRunAppOperation(appId: string, operationId: string, mutating: boolean): void {
  const normalizedAppId = normalizeAppId(appId);
  const relation = mutating ? "execute" : "use";
  if (canAccessApp(normalizedAppId, relation)) return;

  const ctx = getContext();
  const reason = `Permission denied: agent:${ctx?.agentId ?? "unknown"} requires ${relation} on app:${normalizedAppId} for ${operationId}`;
  recordAppPermissionDenial(normalizedAppId, relation, reason, operationId);
  throw new RaviAppPermissionDeniedError(reason);
}

function recordAppPermissionDenial(
  appId: string,
  relation: "use" | "execute",
  reason: string,
  operationId?: string,
): void {
  const ctx = getContext();
  if (!ctx?.agentId) return;
  const context = ctx.context
    ? {
        ...ctx.context,
        agentId: ctx.context.agentId ?? ctx.agentId,
      }
    : undefined;
  const provenance = buildAuditContextProvenance(context ? { context } : { agentId: ctx.agentId });

  recordAndEmitPermissionDenial({
    subjectType: "agent",
    subjectId: ctx.agentId,
    agentId: ctx.agentId,
    sessionKey: ctx.sessionKey ?? context?.sessionKey,
    sessionName: ctx.sessionName ?? context?.sessionName,
    contextId: ctx.contextId ?? context?.contextId,
    relation,
    objectType: "app",
    objectId: appId,
    reason,
    detail: {
      ...(operationId ? { operationId } : {}),
      ...(provenance ? { context: provenance } : {}),
    },
    audit: {
      type: "scope",
      agentId: ctx.agentId,
      denied: `app:${appId}`,
      reason,
      blockType: "app_permission_missing_grant",
      ...(operationId ? { command: `apps.run ${operationId}` } : {}),
      ...(provenance ? { context: provenance } : {}),
    },
  });
}

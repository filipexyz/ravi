import { logger } from "../../utils/logger.js";
import type { ScopeContext } from "../scope.js";
import { getResourcePermissionSource } from "./local-resource.js";
import { PermissionSourceError, type PermissionSource, type ResourceSubject } from "./types.js";

const log = logger.child("permissions:source");

/**
 * Who is asking, from the scope of the running command. An issued context comes first, exactly as
 * `permissions/scope.ts` does: a context carries what it was issued, with or without an agent. Only a scope with no
 * context and no agent is the local operator (the terminal of the person who runs Ravi). Before, mail and calendar
 * looked at the agent first, so a context issued without an agent was treated as the operator and allowed everything.
 */
export function resourceSubjectOf(ctx: Pick<ScopeContext, "agentId" | "context">): ResourceSubject {
  if (ctx.context) return { kind: "context", context: ctx.context, ...(ctx.agentId ? { agentId: ctx.agentId } : {}) };
  if (!ctx.agentId) return { kind: "local-operator" };
  return { kind: "agent", agentId: ctx.agentId };
}

/**
 * "May this subject do `permission` on any of the names of this object?", asked of the permission source: the one place
 * that decides the mailbox and calendar grants. There is no second path.
 *
 * A source that cannot answer is NOT turned into "permission denied": the `PermissionSourceError` (with its code and the
 * real cause) is logged and raised, so the command says "authority unavailable" and not "no permission" (invariant I6:
 * a failure is neither a yes nor a no). The check that asks is a command or a gate, never the turn's prompt, so raising is
 * the honest answer there (the prompt-side seam, `askSnapshotSource`, refuses instead).
 */
export function askResourceSource(
  subject: ResourceSubject,
  permission: string,
  objectType: string,
  objectIds: readonly string[],
  source?: PermissionSource,
): boolean {
  try {
    return (source ?? getResourcePermissionSource()).decide({
      kind: "resource-access",
      subject,
      permission,
      objectType,
      objectIds,
    }).allowed;
  } catch (error) {
    if (error instanceof PermissionSourceError) {
      log.warn("The permission source could not answer a resource check", {
        code: error.code,
        error: error.message,
        permission,
        objectType,
      });
    }
    throw error;
  }
}

/**
 * The same question for a check that builds what a turn or an app is issued, or that filters what it may use: a gate
 * that can only OPEN something ("may this app hold this capability?"). A source that cannot answer is a NO there,
 * logged with its cause, never a yes (invariant I6), and never an exception that breaks the turn or the listing; an
 * error that is not a permission failure is raised, never hidden. The commands that answer a person ask
 * `askResourceSource` instead and say "authority unavailable".
 */
export function askResourceSourceOrRefuse(
  subject: ResourceSubject,
  permission: string,
  objectType: string,
  objectIds: readonly string[],
  source?: PermissionSource,
): boolean {
  try {
    return askResourceSource(subject, permission, objectType, objectIds, source);
  } catch (error) {
    if (error instanceof PermissionSourceError) return false;
    throw error;
  }
}

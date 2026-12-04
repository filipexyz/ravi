import { agentCan, canWithCapabilityContext, localOperatorCan } from "../permissions/provider-runtime.js";
import { getScopeContext, type ScopeContext } from "../permissions/scope.js";
import { askResourceSource } from "../permissions/source/resource-ask.js";
import type { MailMailbox } from "./types.js";

export type MailboxPermission = "read" | "search" | "send" | "manage";
export type MailProviderPermission = "sync" | "manage";
export type MailScopeContext = ScopeContext;

export function getMailScopeContext(): MailScopeContext {
  return getScopeContext();
}

export function canUseMailMailbox(
  ctx: MailScopeContext,
  permission: MailboxPermission,
  mailbox: Pick<MailMailbox, "id" | "address" | "normalizedAddress">,
): boolean {
  if (isLocalOperator(ctx)) return scopeCan(ctx, permission, "mailbox", mailbox.id);
  return (
    scopeCan(ctx, permission, "mailbox", mailbox.id) ||
    scopeCan(ctx, permission, "mailbox", mailbox.normalizedAddress) ||
    scopeCan(ctx, permission, "mailbox", mailbox.address)
  );
}

export function canUseAnyMailbox(ctx: MailScopeContext, permission: MailboxPermission): boolean {
  if (isLocalOperator(ctx)) return scopeCan(ctx, permission, "mailbox", "*");
  return scopeCan(ctx, permission, "mailbox", "*");
}

export function canUseMailProvider(
  ctx: MailScopeContext,
  permission: MailProviderPermission,
  provider: string,
): boolean {
  if (isLocalOperator(ctx)) return scopeCan(ctx, permission, "mail-provider", provider);
  return scopeCan(ctx, permission, "mail-provider", provider) || scopeCan(ctx, permission, "mail-provider", "*");
}

/**
 * The local operator is a scope with no issued context and no agent (the terminal of the person who runs Ravi). A
 * context issued without an agent (a voice device key, for one) is NOT the operator: it carries what it was issued, as
 * in `permissions/scope.ts`. Before, `!ctx.agentId` alone made it the operator, and the operator provider always allows.
 */
function isLocalOperator(ctx: { agentId?: string; context?: unknown }): boolean {
  return !ctx.agentId && !ctx.context;
}

function scopeCan(ctx: MailScopeContext, permission: string, objectType: string, objectId: string): boolean {
  // With `permissions.source.gateway` at `legacy` (the default) this returns null and the code below decides, untouched.
  const viaSource = askResourceSource(
    "gateway",
    ctx.context
      ? { kind: "context", context: { ...ctx.context, agentId: ctx.context.agentId ?? ctx.agentId } }
      : !ctx.agentId
        ? { kind: "local-operator" }
        : { kind: "agent", agentId: ctx.agentId },
    permission,
    objectType,
    objectId,
  );
  if (viaSource !== null) return viaSource;
  if (isLocalOperator(ctx)) return localOperatorCan(permission, objectType, objectId);
  if (ctx.context) {
    return canWithCapabilityContext(
      { ...ctx.context, agentId: ctx.context.agentId ?? ctx.agentId },
      permission,
      objectType,
      objectId,
    );
  }
  return agentCan(ctx.agentId, permission, objectType, objectId);
}

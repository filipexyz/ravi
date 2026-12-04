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
  if (!ctx.agentId) return scopeCan(ctx, permission, "mailbox", mailbox.id);
  return scopeCan(ctx, permission, "mailbox", [mailbox.id, mailbox.normalizedAddress, mailbox.address]);
}

export function canUseAnyMailbox(ctx: MailScopeContext, permission: MailboxPermission): boolean {
  if (!ctx.agentId) return scopeCan(ctx, permission, "mailbox", "*");
  return scopeCan(ctx, permission, "mailbox", "*");
}

export function canUseMailProvider(
  ctx: MailScopeContext,
  permission: MailProviderPermission,
  provider: string,
): boolean {
  if (!ctx.agentId) return scopeCan(ctx, permission, "mail-provider", provider);
  return scopeCan(ctx, permission, "mail-provider", [provider, "*"]);
}

/** Any of the names an object answers to, in order: the first grant that allows one decides (one question to the source). */
function scopeCan(
  ctx: MailScopeContext,
  permission: string,
  objectType: string,
  objectIds: string | readonly string[],
): boolean {
  const ids = typeof objectIds === "string" ? [objectIds] : objectIds;
  // A name that is empty (a calendar with no name) is no name a grant can use: it is not asked of the source.
  const named = ids.filter((id) => id.length > 0);
  // With `permissions.source.gateway` at `legacy` (the default) this returns null and the code below decides, untouched.
  const viaSource =
    named.length === 0
      ? null
      : askResourceSource(
          "gateway",
          !ctx.agentId
            ? { kind: "local-operator" }
            : ctx.context
              ? { kind: "context", context: { ...ctx.context, agentId: ctx.context.agentId ?? ctx.agentId } }
              : { kind: "agent", agentId: ctx.agentId },
          permission,
          objectType,
          named,
        );
  if (viaSource !== null) return viaSource;
  return ids.some((objectId) => scopeCanOne(ctx, permission, objectType, objectId));
}

function scopeCanOne(ctx: MailScopeContext, permission: string, objectType: string, objectId: string): boolean {
  if (!ctx.agentId) return localOperatorCan(permission, objectType, objectId);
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

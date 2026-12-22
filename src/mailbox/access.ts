import { getScopeContext, type ScopeContext } from "../permissions/scope.js";
import { askResourceSource, resourceSubjectOf } from "../permissions/source/resource-ask.js";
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
  return scopeCan(ctx, permission, "mailbox", [mailbox.id, mailbox.normalizedAddress, mailbox.address]);
}

export function canUseAnyMailbox(ctx: MailScopeContext, permission: MailboxPermission): boolean {
  return scopeCan(ctx, permission, "mailbox", ["*"]);
}

export function canUseMailProvider(
  ctx: MailScopeContext,
  permission: MailProviderPermission,
  provider: string,
): boolean {
  return scopeCan(ctx, permission, "mail-provider", [provider, "*"]);
}

/**
 * Any of the names an object answers to, in order: the first grant that allows one decides. One question to the
 * permission source, which is the only place that decides; the local operator, an agent and an issued context are all
 * answered there. A name that is empty (a calendar with no name) is no name a grant can use and is not asked.
 */
function scopeCan(
  ctx: MailScopeContext,
  permission: string,
  objectType: string,
  objectIds: readonly string[],
): boolean {
  const named = objectIds.filter((id) => id.length > 0);
  if (named.length === 0) return false;
  return askResourceSource(resourceSubjectOf(ctx), permission, objectType, named);
}

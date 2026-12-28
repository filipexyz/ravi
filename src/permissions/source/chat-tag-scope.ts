import type { TagDefinition } from "../../tags/types.js";
import { chatTagScopeAuthorityReasons, grantProfileBreakGlassReasons } from "../break-glass.js";
import { dbListContactChatGrants } from "../contact-chat-grants.js";

/**
 * Break-glass that the contact chat grants scoped on a chat tag confer, and whether the tag scopes any grant, read the way the provider reads the
 * grants. Binding that tag to a chat carries those grants to the chat (review of #1565, round 4, N2), so the binding
 * sink and the tag rules ask it. Lives in the permission source (ratchet I5): it reads chat grants.
 */
export function chatTagScopeReasons(slug: string, lookup: (slug: string) => TagDefinition | null): string[] {
  const grants = dbListContactChatGrants({ scopeType: "chat_tag", scopeId: slug });
  return [
    ...new Set([
      ...grants.flatMap((grant) => grantProfileBreakGlassReasons(grant.profileSlug, lookup)),
      // Round 7: a tag that scopes any contact's chat grant is that contact's authority (any spelling).
      ...chatTagScopeAuthorityReasons(slug),
    ]),
  ];
}

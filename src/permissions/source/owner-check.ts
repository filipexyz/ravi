import { getContactDetails } from "../../contacts.js";
import { contactPermissionPolicyTags } from "../contact-policy-permissions-provider.js";
import { getScopeContext, isScopeEnforced } from "../scope.js";
import { registerOwnerSideCheck } from "./block-policy.js";

/**
 * The installation owner: the local operator (no turn, no agent), or the turn whose verified actor is the contact tagged
 * `permission-owner` and allowed. Holding `admin:system:*` is not enough: a chat-scoped full-access grant, a global
 * `permission-admin` tag or an autonomous agent all hold it without being the owner.
 */
export function callerIsInstallationOwner(): boolean {
  const scope = getScopeContext();
  if (isScopeEnforced(scope)) return false;
  if (!scope.context) return !scope.agentId;
  // The owner is the person at a ROOT turn. A context another process issued (`context issue`, with or without
  // `--with-session-actor`) carries `parentContextId`, set by the host and never by the caller: it is not the owner, whatever
  // identity it was given.
  if (scope.context.metadata?.parentContextId || scope.context.metadata?.identityDelegation) return false;
  // A turn that only carries the owner's identity (a thread, a cron, a trigger the owner started) is a projection: the
  // owner is the person at the turn, not what the person delegated.
  if (scope.context.metadata?.actorProjection) return false;
  const principal = scope.context.metadata?.actorPrincipal;
  if (typeof principal !== "string" || !principal.startsWith("contact:")) return false;
  const details = getContactDetails(principal.slice("contact:".length));
  if (!details || details.policy?.status !== "allowed") return false;
  return contactPermissionPolicyTags(details.contact.id).includes("permission-owner");
}

// Spec permissions/block: the contacts store judges "who may block or lift a block" with this check. Loaded by
// `privileged-contact-writes.ts`, which every contact command imports.
registerOwnerSideCheck(callerIsInstallationOwner);

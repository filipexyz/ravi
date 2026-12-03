import { getContactDetails } from "../../contacts.js";
import { contactPermissionPolicyTags } from "../contact-policy-permissions-provider.js";
import { getScopeContext, isScopeEnforced } from "../scope.js";
import { registerOwnerSideCheck } from "./block-policy.js";

/**
 * The installation owner: the local operator (no turn, no agent), or the DIRECT human turn (stamped by the host at the
 * channel entry) of the contact tagged `permission-owner` and allowed. Positive allowlist: anything without the stamp is
 * not the owner. Holding `admin:system:*` is not enough.
 */
export function callerIsInstallationOwner(): boolean {
  const scope = getScopeContext();
  if (isScopeEnforced(scope)) return false;
  // The local operator: a terminal with no turn and no agent.
  if (!scope.context) return !scope.agentId;
  // Everything else is judged by what it IS, not by what it is not: only the turn the host stamped as a person typing on
  // a verified platform surface can be the owner. A relay, a thread, a cron, a trigger, a child context, a delegation and
  // a projection never carry the stamp, and no list of those needs to be kept.
  const metadata = scope.context.metadata;
  if (metadata?.directHumanTurn !== true || metadata.parentContextId) return false;
  const principal = metadata.actorPrincipal;
  if (typeof principal !== "string" || !principal.startsWith("contact:")) return false;
  const details = getContactDetails(principal.slice("contact:".length));
  if (!details || details.policy?.status !== "allowed") return false;
  return contactPermissionPolicyTags(details.contact.id).includes("permission-owner");
}

// Spec permissions/block: the contacts store judges "who may block or lift a block" with this check. Loaded by
// `privileged-contact-writes.ts`, which every contact command imports.
registerOwnerSideCheck(callerIsInstallationOwner);

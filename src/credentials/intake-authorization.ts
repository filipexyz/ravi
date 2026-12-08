import {
  authorizePermission,
  findApprovalRequirement,
  materializeSubjectCapabilities,
} from "../permissions/provider-runtime.js";

/** Recheck live authority, including external providers, at every intake boundary. */
export function authorizeIntakeSubject(
  type: "agent" | "contact",
  id: string,
  resource: "credentials.requests" | "credentials.secrets",
  target: string,
): boolean {
  try {
    const request = {
      subject: { type, id },
      capabilities: materializeSubjectCapabilities(type, id),
      permission: "mutate",
      objectType: resource,
      objectId: target,
    };
    if (findApprovalRequirement([request])) return false;
    const decision = authorizePermission(request);
    return decision.allowed && decision.decision === "allow";
  } catch {
    // no-cause: Authorization failures deny intake without exposing internal permission or identity diagnostics.
    return false;
  }
}

/**
 * The one live check every intake path runs when a value is about to be
 * stored (Slack modal, remote destination, link): the issuing agent still
 * holds `credentials.requests` on the target and the person who typed the
 * value still holds `credentials.secrets` on it. A request outlives its turn;
 * a revocation inside its ten minutes must still win.
 */
export function authorizeIntakeHandoff(
  request: { issuerAgentId?: string | null; target: string },
  contactId: string | null | undefined,
  options: { issuerRequired?: boolean; check?: typeof authorizeIntakeSubject } = {},
): boolean {
  const check = options.check ?? authorizeIntakeSubject;
  if (!contactId) return false;
  if (!request.issuerAgentId) {
    if (options.issuerRequired) return false;
  } else if (!check("agent", request.issuerAgentId, "credentials.requests", request.target)) {
    return false;
  }
  return check("contact", contactId, "credentials.secrets", request.target);
}

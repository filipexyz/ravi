import { getContext } from "./context.js";

/** Who asked, from the turn's context: agent, session and the verified human, when there is one. */
export function grantRequester() {
  const ctx = getContext();
  const actorPrincipal = ctx?.context?.metadata?.actorPrincipal;
  const requesterContactId =
    typeof actorPrincipal === "string" && actorPrincipal.startsWith("contact:")
      ? actorPrincipal.slice("contact:".length)
      : undefined;
  return {
    ...(ctx?.agentId ? { agentId: ctx.agentId } : {}),
    ...(ctx?.sessionName ? { sessionName: ctx.sessionName } : {}),
    ...(requesterContactId ? { contactId: requesterContactId } : {}),
    // Provenance only: the turn's channel decides nothing.
    ...(ctx?.source?.channel ? { channel: ctx.source.channel } : {}),
  };
}

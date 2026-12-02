/**
 * Who is behind a contact policy change (`contacts block`, `contacts set`,
 * `contacts approve`, ...), for the contact timeline.
 *
 * The answer comes from the runtime's own record of the turn, read through
 * `RAVI_CONTEXT_KEY` (or the context the daemon gateway runs the command
 * under), never from text, `RAVI_CONTACT_ID` or other values the agent's shell
 * could change:
 *
 * - A turn written by a verified person (`actorPrincipal = contact:<id>`): the
 *   event names that contact as the actor, and keeps the agent that executed
 *   the command as provenance.
 * - A relay a person's turn produced (`relayCallerContactId`): the same
 *   person, with the relay marked in the evidence.
 * - An agent turn no person wrote (a routine, a trigger): the agent.
 * - The operator at an interactive terminal (no runtime turn): a `user`.
 * - A non-interactive caller with no runtime turn (a script, the daemon's own
 *   default credential): `system`. It is not a person, and the same rule
 *   decides who counts as the operator for break-glass (`permissions/break-glass.ts`).
 */

import type { ContactPolicyActor } from "../contacts.js";
import { operatorTerminalIsInteractive } from "../permissions/break-glass.js";
import { getContext } from "./context.js";

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

export function resolveContactPolicyActor(): ContactPolicyActor {
  const ctx = getContext();
  const record = ctx?.context;

  // No runtime turn behind this call. Only an operator at an interactive
  // terminal is a person; a script or the daemon's own default credential is not.
  if (!ctx || !record || ctx.contextOrigin === "default-credential") {
    if (operatorTerminalIsInteractive()) return { actorType: "user", actorId: null, evidence: { via: "terminal" } };
    return { actorType: "system", actorId: null, evidence: { via: "non-interactive" } };
  }

  const metadata = (record.metadata ?? {}) as Record<string, unknown>;
  const principal = text(metadata.actorPrincipal);
  const relayCaller = text(metadata.relayCallerContactId);
  const personContactId = principal?.startsWith("contact:")
    ? principal.slice("contact:".length).trim() || null
    : relayCaller;
  const agentId = text(ctx.agentId);
  const sessionKey = text(ctx.sessionKey);
  const chatId = text(ctx.source?.canonicalChatId) ?? text(ctx.source?.chatId);

  const evidence: Record<string, unknown> = {
    via: "runtime-turn",
    ...(agentId ? { executorAgentId: agentId } : {}),
    ...(text(ctx.sessionName) ? { sessionName: text(ctx.sessionName) } : {}),
    ...(text(ctx.contextId) ? { contextId: text(ctx.contextId) } : {}),
    ...(principal ? { actorPrincipal: principal } : {}),
    ...(!principal?.startsWith("contact:") && relayCaller ? { relayCallerContactId: relayCaller } : {}),
  };

  if (personContactId) {
    return { actorType: "contact", actorId: personContactId, sessionKey, chatId, evidence };
  }
  if (agentId) {
    return { actorType: "agent", actorId: agentId, sessionKey, chatId, evidence };
  }
  return { actorType: "unknown", actorId: null, sessionKey, chatId, evidence };
}

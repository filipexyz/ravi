import {
  dbGetContext,
  dbGetOpenThreadHumanRequestTurns,
  dbIsSlackThreadChildOf,
  type ContextRecord,
} from "../router/router-db.js";
import type { RelayHandoffMiss } from "../cloud-auth/turn-refusal.js";
import { isWorkHandoff, resolveHumanRequestCaller } from "./human-request.js";
import { DELEGATED_REQUESTER_MAX_AGE_MS } from "./thread-requester.js";
import { resolveRuntimeTurnOrigin } from "./turn-origin.js";

export interface RelayHandoffDiagnosisDeps {
  getThread?: typeof dbGetOpenThreadHumanRequestTurns;
  getContextById?: (contextId: string) => ContextRecord | null;
  resolveRequester?: typeof resolveHumanRequestCaller;
  isThreadChildOf?: (childSessionKey: string, parentSessionKey: string) => boolean;
  now?: number;
}

/**
 * Which piece of evidence an agent's relay was missing, for the refusal copy
 * only. Called after the relay was already refused by the delegated-requester
 * rule (`resolveThreadInheritedRequester`); it never decides who acts and
 * never runs on the decision path.
 *
 * It names only what it verified: that the origin could not be confirmed in
 * this channel, that the parent session's turn was set off by another thread
 * of the same parent, that no proof was found that the handoff carries a
 * person's request, that the thread holds no inheritable verified request,
 * or that the request it would inherit no longer resolves or has a known age
 * over 72 hours. Anything it cannot tell is `null` (the generic relay copy).
 */
export function explainRelayHandoff(
  input: { sessionKey: string | null; turnOrigin: unknown; relayAgentId: string },
  deps: RelayHandoffDiagnosisDeps = {},
): RelayHandoffMiss | null {
  if (!input.sessionKey) return "origin_unconfirmed";
  const getById = deps.getContextById ?? dbGetContext;
  const thread = (deps.getThread ?? dbGetOpenThreadHumanRequestTurns)(input.sessionKey);
  // Only an open Slack thread records its parent today: elsewhere the origin
  // of a handoff cannot be confirmed, which says nothing about the session.
  if (!thread) return "origin_unconfirmed";

  const origin = resolveRuntimeTurnOrigin(input.turnOrigin);
  const caller = origin?.callerContextId ? getById(origin.callerContextId) : null;
  const fromParent =
    !!origin &&
    isWorkHandoff(origin) &&
    origin.principal.type === "agent" &&
    origin.principal.id === input.relayAgentId &&
    !!caller &&
    caller.agentId === input.relayAgentId &&
    caller.sessionKey === thread.parentSessionKey;
  if (!fromParent || !caller) return "handoff_unproven";

  const cause = resolveRuntimeTurnOrigin(caller.metadata?.turnOrigin);
  const reportCause =
    !!cause &&
    ((cause.producer === "session-relay" && (cause.action === "inform" || cause.action === "answer")) ||
      (cause.producer === "channel" && cause.action === "session.return"));
  const causeSession = reportCause && cause?.callerContextId ? getById(cause.callerContextId)?.sessionKey : null;
  if (!causeSession) return "handoff_unproven";
  if (causeSession !== input.sessionKey) {
    const isChild = deps.isThreadChildOf ?? dbIsSlackThreadChildOf;
    return isChild(causeSession, thread.parentSessionKey) ? "sibling_thread" : "handoff_unproven";
  }

  const threadTurn = thread.humanRequestTurns.find((turn) => turn.sessionKey === input.sessionKey);
  if (!threadTurn) return "no_inheritable_request";
  const resolve = deps.resolveRequester ?? resolveHumanRequestCaller;
  const requester = resolve({ _turnOrigin: resolveRuntimeTurnOrigin(threadTurn.metadata?.turnOrigin) ?? undefined });
  if (!requester) return "requester_invalid";
  // The same age read as isDelegatedRequesterFresh. Only a finite number is an
  // age: an unreadable one (text, blank, infinite, missing) names nothing. The
  // caller in memory stands in only when it is the origin itself: in a chain
  // it is the first hop, whose age is not the request's.
  const requestOrigin =
    getById(requester.originContextId) ??
    (requester.caller.contextId === requester.originContextId ? requester.caller : null);
  if (!requestOrigin) return null;
  const createdAt = typeof requestOrigin.createdAt === "number" ? requestOrigin.createdAt : Number.NaN;
  if (!Number.isFinite(createdAt)) return null;
  return (deps.now ?? Date.now()) - createdAt > DELEGATED_REQUESTER_MAX_AGE_MS ? "requester_expired" : null;
}

import * as sessions from "../router/sessions.js";
import type { SessionEntry } from "../router/types.js";
import { isBridgeSession, isBridgeSessionRef } from "../bridge/isolation.js";
import {
  consoleOperatorControl,
  consoleSessionTarget,
  currentConsoleInvocation,
} from "../sdk/gateway/console-context.js";

/** A Console invocation limited to its own delegated session (every one except the operator's local switch). */
const delegatedConsole = () => Boolean(currentConsoleInvocation()) && !consoleOperatorControl();

// Generic CLI/SDK session tools are not an alternate authority for private
// humans. Even local administrator capabilities cannot substitute a delegation.
function visible(session: SessionEntry | null): SessionEntry | null {
  if (delegatedConsole()) return session && consoleSessionTarget(session.sessionKey) ? session : null;
  return session && !isBridgeSession(session) ? session : null;
}

export function isBridgeSessionTarget(ref: string): boolean {
  if (consoleSessionTarget(ref)) return false;
  if (isBridgeSessionRef(ref)) return true;
  const session = sessions.resolveSession(ref) ?? sessions.findSessionByChatId(ref);
  return Boolean(session && isBridgeSession(session));
}

/**
 * True when a session named or keyed `ref` may appear on a generic listing surface (`sessions list`,
 * `sessions queue`, the thread queue column): the same rule as `visible`, for a bare reference. The
 * reserved bridge namespace is excluded even for local/admin callers; a Console invocation sees only
 * its own delegated session.
 */
export function isListableSessionRef(ref: string): boolean {
  if (delegatedConsole()) return Boolean(consoleSessionTarget(ref));
  return !isBridgeSessionTarget(ref);
}

export function resolveSession(ref: string): SessionEntry | null {
  if (delegatedConsole()) {
    const key = consoleSessionTarget(ref);
    return key ? sessions.getSession(key) : null;
  }
  return isBridgeSessionRef(ref) ? null : visible(sessions.resolveSession(ref));
}

export function getSession(key: string): SessionEntry | null {
  return visible(sessions.getSession(key));
}

export function findSessionByChatId(chatId: string): SessionEntry | null {
  return visible(sessions.findSessionByChatId(chatId));
}

export function listSessions(): SessionEntry[] {
  return sessions.listSessions().filter((session) => !isBridgeSession(session));
}

export function getSessionsByAgent(agentId: string): SessionEntry[] {
  return sessions.getSessionsByAgent(agentId).filter((session) => !isBridgeSession(session));
}

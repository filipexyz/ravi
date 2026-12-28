/**
 * Route Resolver
 *
 * Resolves phone numbers to agents and session keys.
 */

import type { RouterConfig, AgentConfig, RouteConfig, MatchedRoute, ResolvedRoute, DmScope } from "./types.js";
import { buildSessionKey } from "./session-key.js";
import { generateSessionName, ensureUniqueName, slugify } from "./session-name.js";
import {
  getOrCreateSession,
  getSession,
  updateSessionName,
  getSessionByName,
  isSessionNameReserved,
} from "./sessions.js";
import { logger } from "../utils/logger.js";
import { chosenThreadChildAgentId } from "../threads/child-agent.js";
import { dbGetAgent } from "./router-db.js";

const log = logger.child("router");

/**
 * Match a phone number against a pattern
 *
 * Patterns:
 * - Exact: "5511999999999"
 * - Prefix: "5511*" (matches 5511...)
 * - Suffix: "*999999999" (matches ...999999999)
 * - Contains: "*999*" (matches ...999...)
 * - All: "*"
 */
export function matchPattern(phone: string, pattern: string): boolean {
  const p = phone.toLowerCase();
  const pat = pattern.toLowerCase();

  // Exact match
  if (!pat.includes("*")) {
    return p === pat;
  }

  // All match
  if (pat === "*") {
    return true;
  }

  // Convert glob to regex (case-insensitive)
  const regexStr = pat
    .replace(/[.+?^${}()|[\]\\]/g, "\\$&") // Escape special chars
    .replace(/\*/g, ".*"); // * -> .*

  const regex = new RegExp(`^${regexStr}$`, "i");
  return regex.test(p);
}

/**
 * Find the best matching route for a phone number.
 * When accountId is provided, only routes for that exact account are considered.
 * When channel is provided, channel-specific routes are preferred over channel-agnostic ones.
 */
export function findRoute(
  phone: string | readonly string[],
  routes: RouteConfig[],
  accountId?: string,
  channel?: string,
): RouteConfig | null {
  // Strict account scoping — no cross-account fallback (security: prevents
  // messages on one account from silently routing to another account's agent)
  const candidates = accountId ? routes.filter((r) => r.accountId === accountId) : routes;

  // Filter to routes that apply to this channel:
  // - routes with matching channel (exact)
  // - routes with no channel (applies to all)
  // Channel-specific routes take priority over channel-agnostic ones
  const channelCandidates = channel ? candidates.filter((r) => !r.channel || r.channel === channel) : candidates;

  // Sort: channel-specific first, then by priority (higher first)
  const sorted = [...channelCandidates].sort((a, b) => {
    // Channel-specific routes beat channel-agnostic ones
    const aSpecific = channel && a.channel === channel ? 1 : 0;
    const bSpecific = channel && b.channel === channel ? 1 : 0;
    if (bSpecific !== aSpecific) return bSpecific - aSpecific;
    return (b.priority ?? 0) - (a.priority ?? 0);
  });

  // `phone` may carry several identities of the same sender (e.g. a WhatsApp
  // LID DM resolved to a phone is also reachable as `lid:<id>`). A route wins
  // when it matches ANY of them; ordering stays channel-then-priority, so an
  // alias never jumps the queue ahead of a higher-priority route.
  const identities = typeof phone === "string" ? [phone] : phone;
  for (const route of sorted) {
    if (identities.some((identity) => matchPattern(identity, route.pattern))) {
      return route;
    }
  }

  return null;
}

/**
 * Pure routing: match a phone/group to an agent, DM scope, and session key.
 * No database access or session creation — safe for testing and dry-run contexts.
 */
export function matchRoute(
  config: RouterConfig,
  params: {
    phone: string;
    /**
     * Other identities of the same DM sender that routes may be written against
     * (e.g. `lid:<id>` when `phone` is the phone the LID resolved to). Used for
     * matching only; the session key still uses `phone`.
     */
    phoneAliases?: readonly string[];
    channel?: string;
    accountId?: string;
    isGroup?: boolean;
    groupId?: string;
    threadId?: string;
    peerKind?: string;
  },
): MatchedRoute | null {
  const { phone, channel, accountId, isGroup, groupId } = params;

  // Find matching route — scoped to the account that received the message
  // Priority order: thread:* > group:* > phone/*
  const normalizedGroupId = groupId ? `group:${groupId.replace(/@.*$/, "")}` : undefined;
  const normalizedThreadId = params.threadId ? `thread:${params.threadId}` : undefined;
  const effectiveAccount = accountId;

  // Try thread-specific route first (most specific)
  let route = normalizedThreadId ? findRoute(normalizedThreadId, config.routes, effectiveAccount, channel) : null;
  // Fall back to group route
  if (!route) {
    const routeTarget = isGroup ? (normalizedGroupId ?? phone) : phone;
    const routeIdentities =
      isGroup || !params.phoneAliases?.length ? routeTarget : [routeTarget, ...params.phoneAliases];
    route = findRoute(routeIdentities, config.routes, effectiveAccount, channel);
  }

  // Resolve agent: route > account-agent mapping > defaultAgent
  let agentId: string;
  if (route?.agent) {
    agentId = route.agent;
  } else if (effectiveAccount && config.accountAgents?.[effectiveAccount]) {
    agentId = config.accountAgents[effectiveAccount];
  } else if (!effectiveAccount || config.accountAgents?.[effectiveAccount] !== undefined) {
    agentId = config.defaultAgent;
  } else {
    // Account with no route match → skip (saved as account pending by consumer)
    log.debug("No route for account, skipping", { phone, accountId });
    return null;
  }

  const agent = config.agents[agentId];

  if (!agent) {
    log.error(`Agent not found: ${agentId}`);
    throw new Error(`Agent not found: ${agentId}`);
  }

  // Determine DM scope
  const dmScope: DmScope = route?.dmScope ?? agent.dmScope ?? config.defaultDmScope;

  // Build session key (kept for backwards compat in DB PK)
  const resolvedPeerKind = (params.peerKind ?? (isGroup ? "group" : "dm")) as "dm" | "group" | "channel";
  const sessionKey = buildSessionKey({
    agentId,
    channel,
    accountId,
    peerKind: resolvedPeerKind,
    peerId: isGroup ? groupId : phone,
    dmScope,
    threadId: params.threadId,
  });

  return {
    agentId,
    agent,
    dmScope,
    sessionKey,
    route: route ?? undefined,
  };
}

/**
 * Resolve a phone number to an agent, session key, and session name.
 *
 * Convenience wrapper that pairs `matchRoute` (pure) with
 * `commitMatchedRoute` (DB writes). Callers that need to gate session
 * creation — e.g. inbound policy enforcement — should call the two
 * primitives directly so policy checks run before the session row exists.
 * See `src/omni/consumer.ts` for that pattern.
 */
export function resolveRoute(
  config: RouterConfig,
  params: {
    phone: string;
    channel?: string;
    accountId?: string;
    isGroup?: boolean;
    groupId?: string;
    threadId?: string;
    peerKind?: string;
  },
): ResolvedRoute | null {
  const match = matchRoute(config, params);
  if (!match) return null;
  return commitMatchedRoute(match, params);
}

/**
 * A route forces a session that belongs to a different agent than the one
 * the match resolved to (for example a chat subscription that overrode the
 * agent but kept the route's fixed session). Terminal: retrying the same
 * inbound produces the same conflict until the route or binding changes.
 */
export class RouteSessionAgentConflictError extends Error {
  readonly code = "ROUTE_SESSION_AGENT_CONFLICT";
  readonly terminal = true;

  constructor(
    readonly details: {
      routeSession: string;
      sessionKey: string;
      sessionAgentId: string;
      matchedAgentId: string;
      matchedSessionKey: string;
      routePattern?: string;
    },
  ) {
    super(
      `Route session "${details.routeSession}" belongs to agent ${details.sessionAgentId}, but the route resolved to agent ${details.matchedAgentId}`,
    );
    this.name = "RouteSessionAgentConflictError";
  }
}

/**
 * A caller that prepared something from the agent a route would choose (a command's prompt) asked the commit to
 * make sure it still chooses that agent. It does not: nothing was written.
 */
export class RouteAgentExpectationError extends Error {
  readonly code = "ROUTE_AGENT_EXPECTATION_FAILED";

  constructor(readonly details: { expectedAgentId: string; agentId: string; sessionKey: string }) {
    super(`The route resolved to agent ${details.agentId}, not the expected ${details.expectedAgentId}`);
    this.name = "RouteAgentExpectationError";
  }
}

/**
 * Commit a previously matched route to the DB: ensures the session row
 * exists (idempotent) and assigns or reuses a canonical sessionName.
 *
 * Separated from `matchRoute` so callers can run policy / contact-scope
 * checks against the routing decision before any DB write happens. This
 * is what prevents orphan session rows when policy rejects an inbound
 * message — the unified-model spec requires policy enforcement to run
 * before route/session resolution.
 *
 * The `params` shape is a subset of `resolveRoute`'s; only the fields
 * needed for naming (peerKind, peerId, threadId) are read.
 */
export function commitMatchedRoute(
  matched: MatchedRoute,
  params: {
    phone: string;
    isGroup?: boolean;
    groupId?: string;
    threadId?: string;
    peerKind?: string;
  },
  options: {
    /**
     * Refuse, before any session is created or touched, when the agent this commit would choose is not this one.
     * For a caller that prepared something from an agent read earlier (without committing) and must not send it to
     * another.
     */
    expectedAgentId?: string;
  } = {},
): ResolvedRoute {
  const { dmScope, sessionKey, route } = matched;
  let { agentId, agent } = matched;
  const { isGroup, groupId, phone } = params;
  const threadId = cleanThreadId(params.threadId);
  const forcedRouteSessionName = route?.session?.trim();

  // If route forces a session name that already exists, route directly to it
  // without creating a new session. This enables sharing sessions across sources.
  const agentCwd = expandHome(agent.cwd);
  const forcedRouteSession = forcedRouteSessionName ? getSessionByName(forcedRouteSessionName) : null;
  if (forcedRouteSessionName && !threadId) {
    const target = forcedRouteSession;
    if (target && target.sessionKey !== sessionKey) {
      // Never hand back one agent with another agent's session: ingress
      // rejects the pair later, and the message is lost (bug a2d9fc1c).
      if (target.agentId !== agentId) {
        throw new RouteSessionAgentConflictError({
          routeSession: forcedRouteSessionName,
          sessionKey: target.sessionKey,
          sessionAgentId: target.agentId,
          matchedAgentId: agentId,
          matchedSessionKey: sessionKey,
          ...(route?.pattern ? { routePattern: route.pattern } : {}),
        });
      }
      if (options.expectedAgentId && agentId !== options.expectedAgentId) {
        throw new RouteAgentExpectationError({
          expectedAgentId: options.expectedAgentId,
          agentId,
          sessionKey: target.sessionKey,
        });
      }
      log.info("Route redirecting to existing session", {
        routeSession: forcedRouteSessionName,
        targetKey: target.sessionKey,
        sourceKey: sessionKey,
      });
      return {
        agent,
        dmScope,
        sessionKey: target.sessionKey,
        sessionName: forcedRouteSessionName,
        route,
      };
    }
  }

  const effectiveSessionKey = resolveCommittedSessionKey({
    matchedSessionKey: sessionKey,
    threadId,
    forcedRouteSessionName,
    forcedRouteParentSessionKey: forcedRouteSession?.sessionKey ?? null,
  });
  // A thread opened with `create-thread --agent` runs as that agent: a message in it goes to the child's agent, not
  // to the route's, or committing the route would hand the child back to the parent's agent and drop its session.
  const chosenChildAgentId = threadId ? chosenThreadChildAgentId(effectiveSessionKey) : null;
  let sessionAgentCwd = agentCwd;
  if (chosenChildAgentId) {
    // Checked even when the route names the same agent: a removed agent fails here, not on the next start.
    const chosen = dbGetAgent(chosenChildAgentId);
    if (!chosen?.cwd) {
      throw new Error(
        `The agent this thread runs as no longer exists: ${chosenChildAgentId} (session ${effectiveSessionKey})`,
      );
    }
    if (chosenChildAgentId !== agentId) {
      agentId = chosen.id;
      agent = chosen;
      sessionAgentCwd = expandHome(chosen.cwd);
    }
  }
  if (options.expectedAgentId && agentId !== options.expectedAgentId) {
    throw new RouteAgentExpectationError({
      expectedAgentId: options.expectedAgentId,
      agentId,
      sessionKey: effectiveSessionKey,
    });
  }
  const createdSession = !getSession(effectiveSessionKey);
  const existing = getOrCreateSession(effectiveSessionKey, agentId, sessionAgentCwd, {
    ...(threadId ? { lastThreadId: threadId } : {}),
  });
  let sessionName = existing.name;

  // A name reserved for a trigger's session is not this session's to take:
  // the message still gets a session, under the name it would have without it.
  const forcedNameReserved =
    !!forcedRouteSessionName && isSessionNameReserved(effectiveSessionKey, forcedRouteSessionName);
  if (forcedNameReserved && !threadId) {
    log.warn("Route forces a session name reserved for a trigger's session; keeping the session's own name", {
      routeSession: forcedRouteSessionName,
      sessionKey: effectiveSessionKey,
      ...(route?.pattern ? { routePattern: route.pattern } : {}),
    });
  }

  // Route-forced session name takes precedence
  if (forcedRouteSessionName && !forcedNameReserved && !threadId && existing.name !== forcedRouteSessionName) {
    sessionName = forcedRouteSessionName;
    updateSessionName(effectiveSessionKey, sessionName);
  } else if (!sessionName) {
    const resolvedPeerKind = (params.peerKind ?? (isGroup ? "group" : "dm")) as "dm" | "group" | "channel";
    const isMain = dmScope === "main";
    const baseName =
      threadId && forcedRouteSessionName
        ? generateThreadForkSessionName(forcedRouteSessionName, threadId)
        : generateSessionName(agentId, {
            isMain,
            chatType: isGroup ? ("group" as const) : ("dm" as const),
            peerKind: resolvedPeerKind,
            peerId: isGroup ? groupId : phone,
            groupName: existing.displayName ?? existing.subject ?? undefined,
            threadId,
          });
    sessionName = ensureUniqueName(baseName);
    updateSessionName(effectiveSessionKey, sessionName);
  }

  log.debug("Committed matched route", {
    phone,
    agentId,
    dmScope,
    sessionKey: effectiveSessionKey,
    sessionName,
    matchedPattern: route?.pattern,
  });

  return {
    agent,
    dmScope,
    sessionKey: effectiveSessionKey,
    sessionName,
    createdSession,
    route,
  };
}

function cleanThreadId(threadId: string | undefined): string | undefined {
  const cleaned = threadId?.trim();
  return cleaned ? cleaned : undefined;
}

/**
 * The session key `commitMatchedRoute` will land this message in, computed
 * without writing anything. It follows the commit's decision tree: a route
 * that forces an existing session redirects there when there is no thread,
 * and a thread under a forced session forks from it. A check that has to run
 * before the commit (the owner DM guard) must look at this key, not at
 * `matched.sessionKey`, or a forced session walks around it.
 *
 * When the forced session belongs to another agent the commit throws
 * `RouteSessionAgentConflictError`; the preview still returns that session's
 * key, so a guard reading it can only hold more, never admit more.
 */
export function previewCommittedSessionKey(matched: MatchedRoute, params: { threadId?: string }): string {
  const threadId = cleanThreadId(params.threadId);
  const forcedRouteSessionName = matched.route?.session?.trim();
  if (!forcedRouteSessionName) return matched.sessionKey;
  const forcedRouteSession = getSessionByName(forcedRouteSessionName);
  if (!threadId && forcedRouteSession && forcedRouteSession.sessionKey !== matched.sessionKey) {
    return forcedRouteSession.sessionKey;
  }
  return resolveCommittedSessionKey({
    matchedSessionKey: matched.sessionKey,
    threadId,
    forcedRouteSessionName,
    forcedRouteParentSessionKey: forcedRouteSession?.sessionKey ?? null,
  });
}

export function resolveCommittedSessionKey(params: {
  matchedSessionKey: string;
  threadId?: string;
  forcedRouteSessionName?: string;
  forcedRouteParentSessionKey?: string | null;
}): string {
  const threadId = cleanThreadId(params.threadId);
  if (!threadId) return params.matchedSessionKey;

  const forcedRouteBaseSessionKey =
    params.forcedRouteParentSessionKey ?? params.forcedRouteSessionName?.trim() ?? undefined;
  if (!forcedRouteBaseSessionKey) return params.matchedSessionKey;

  return buildForcedRouteThreadSessionKey(forcedRouteBaseSessionKey, threadId);
}

function buildForcedRouteThreadSessionKey(parentSessionKey: string, threadId: string): string {
  if (parentSessionKey.includes(":thread:")) return parentSessionKey;
  return `${parentSessionKey}:thread:${threadId}`;
}

export function generateThreadForkSessionName(parentSessionName: string, threadId: string): string {
  const parent = slugify(parentSessionName) || "session";
  const suffix =
    threadId
      .replace(/\./g, "")
      .replace(/[^a-zA-Z0-9]+/g, "")
      .slice(-16) || "thread";
  return `${parent}-t-${suffix}`.slice(0, 64);
}

/**
 * Expand home directory in path
 */
export function expandHome(path: string): string {
  if (path.startsWith("~/")) {
    return path.replace("~", process.env.HOME ?? "");
  }
  return path;
}

/**
 * Get the CWD for an agent
 */
export function getAgentCwd(agent: AgentConfig): string {
  return expandHome(agent.cwd);
}

import { errorDiagnostic } from "../../utils/error-diagnostic.js";
import { assertNoBreakGlassContactChange, isPermissionPolicyTag } from "../../permissions/privileged-contact-writes.js";
import { CliExpectedError } from "../expected-error.js";
/**
 * Instances Commands - Central config entity for all channels/accounts
 *
 * ravi instances list
 * ravi instances show <name>
 * ravi instances create <name> [--channel whatsapp] [--agent main]
 * ravi instances set <name> <key> <value>
 * ravi instances get <name> <key>
 * ravi instances enable <name-or-instanceId>
 * ravi instances disable <name-or-instanceId>
 * ravi instances connect <name> [--channel whatsapp]
 * ravi instances disconnect <name>
 * ravi instances status <name>
 * ravi routes list [name]
 * ravi routes show <name> <pattern>
 * ravi routes explain <name> <pattern> [--channel whatsapp]
 * ravi instances routes list <name>
 * ravi instances routes add <name> <pattern> <agent> [--policy open|closed|...] [--priority N] [--session s] [--dm-scope s]
 * ravi instances routes remove <name> <pattern>
 * ravi instances routes set <name> <pattern> <key> <value>
 * ravi instances routes show <name> <pattern>
 * ravi instances pending list <name>
 * ravi instances pending approve <name> <contact-or-chat> [--agent <id>]
 * ravi instances pending reject <name> <contact-or-chat>
 */

import "reflect-metadata";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import qrcode from "qrcode-terminal";
import { Arg, Command, CommandAccess, Entrypoint, Group, Option } from "../decorators.js";
import { contractDryRun, contractFail, pickFields, suggestSimilar } from "../agent-contract.js";
import { fail } from "../context.js";
import { resolveContactPolicyActor } from "../contact-policy-actor.js";
import { buildCliOffsetPagination, paginateCliItems } from "../pagination.js";
import {
  commandEnvelopeReturnSchema,
  declareCommandReturns,
  routeExplainReturnSchema,
  routeShowReturnSchema,
  routesListReturnSchema,
} from "./operational-return-schemas.js";
import { nats } from "../../nats.js";
import { createOmniClient } from "../../omni/client.js";
import {
  dbGetInstance,
  dbGetInstanceByInstanceId,
  dbListInstances,
  dbUpsertInstance,
  dbUpdateInstance,
  dbDeleteInstance,
  dbRestoreInstance,
  dbListDeletedInstances,
  dbGetAgent,
  dbCreateAgent,
  dbListAgents,
  dbGetRoute,
  dbListRoutes,
  dbCreateRoute,
  dbUpdateRoute,
  dbDeleteRoute,
  dbRestoreRoute,
  dbListDeletedRoutes,
  dbGetChannel,
  DmScopeSchema,
  DmPolicySchema,
  GroupPolicySchema,
  ContactIntakeModeSchema,
  dbGetSetting,
  dbSetSetting,
} from "../../router/router-db.js";
import { loadRouterConfig, matchRoute } from "../../router/index.js";
import {
  IGNORED_OMNI_INSTANCE_IDS_SETTING,
  parseIgnoredOmniInstanceIds,
  serializeIgnoredOmniInstanceIds,
} from "../../router/omni-ignore.js";
import { resolveOmniConnection } from "../../omni-config.js";
import {
  getContact,
  listAccountPending,
  removeAccountPending,
  allowContact,
  isSlackHumanUserId,
  upsertContactFromPlatformIdentity,
  type AccountPendingEntry,
} from "../../contacts.js";
import { resolvePendingContact } from "../pending-contact.js";
import {
  detachRouteBookkeepingSubscriptions,
  listRouteStickyOverrides,
  sessionHasExplicitAttach,
  type RouteStickyOverride,
} from "../../router/route-sticky-attach.js";
import { listSessions, deleteSession } from "../../router/sessions.js";
import type { SessionEntry } from "../../router/types.js";
import type { InstanceConfig } from "../../router/router-db.js";
import { filterItemsByCanonicalTag } from "../../tags/helpers.js";
import { searchTagBindingsForSelector } from "../../tags/service.js";
import type { TagBinding } from "../../tags/types.js";
import { normalizeRoutePattern } from "../../utils/phone.js";
import { formatCliRuntimeTarget, getCliRuntimeMismatchMessage, inspectCliRuntimeTarget } from "../runtime-target.js";
import { formatInspectionSection, printInspectionField } from "../inspection-output.js";

const CONFIG_DB_META = { source: "config-db", freshness: "persisted" } as const;
const LIVE_OMNI_META = { source: "live-omni", freshness: "live" } as const;
type ListedRoute = ReturnType<typeof dbListRoutes>[number];
type OmniInstanceStatus = { isConnected?: boolean; profileName?: string; state?: string };

function printJson(payload: unknown): void {
  console.log(JSON.stringify(payload, null, 2));
}

function emitConfigChanged() {
  nats.emit("ravi.config.changed", {}).catch(() => {});
}

function normalizePendingChatPattern(entry: Pick<AccountPendingEntry, "phone" | "chatId" | "isGroup">): string {
  const raw = (entry.chatId || entry.phone || "").trim();
  const normalized = normalizeRoutePattern(raw);
  if (normalized.startsWith("group:")) return normalized;
  return entry.isGroup ? `group:${normalized}` : normalized;
}

function findPendingReviewEntry(instanceName: string, ref: string): AccountPendingEntry | null {
  const normalizedRef = normalizeRoutePattern(ref);
  return (
    listAccountPending(instanceName).find((entry) => {
      if (entry.phone === ref || entry.chatId === ref) return true;
      const entryPhone = normalizeRoutePattern(entry.phone);
      const entryChat = entry.chatId ? normalizeRoutePattern(entry.chatId) : "";
      return Boolean(
        normalizedRef &&
          (entryPhone === normalizedRef ||
            entryChat === normalizedRef ||
            (entry.isGroup && normalizePendingChatPattern(entry) === normalizedRef)),
      );
    }) ?? null
  );
}

function parseEnabledValue(value: string): boolean {
  const normalized = value.trim().toLowerCase();
  if (["true", "1", "on", "open", "enabled"].includes(normalized)) return true;
  if (["false", "0", "off", "closed", "disabled"].includes(normalized)) return false;
  fail(`Invalid enabled value: ${value}. Valid: true, false`);
}

function getIgnoredOmniInstanceIds(): string[] {
  return parseIgnoredOmniInstanceIds(dbGetSetting(IGNORED_OMNI_INSTANCE_IDS_SETTING));
}

function saveIgnoredOmniInstanceIds(instanceIds: Iterable<string>): void {
  dbSetSetting(IGNORED_OMNI_INSTANCE_IDS_SETTING, serializeIgnoredOmniInstanceIds(instanceIds));
  emitConfigChanged();
}

function resolveInstanceByNameOrId(value: string) {
  return dbGetInstance(value) ?? dbGetInstanceByInstanceId(value);
}

// ============================================================
// Agent-first contract helpers (Manual v2): typed not-found errors with the
// {success:false, error:{code, ...suggestions}} envelope. Exit taxonomy:
// 1 not-found/provider · 2 usage · 3 policy (write brake / dry-run).
// ============================================================

/**
 * Instance names are public through `instances list` (no per-agent visibility
 * cloak — only the optional tag filter), so INSTANCE_NOT_FOUND enriches the
 * envelope with real similar names and omni instanceIds.
 */
function failInstanceNotFound(op: string, ref: string, asJson?: boolean): never {
  const candidates = dbListInstances().flatMap((inst) => [inst.name, inst.instanceId ?? null]);
  contractFail(op, "INSTANCE_NOT_FOUND", `Instance not found: ${ref}`, {
    ...{
      asJson,
      details: {
        suggestedAction: "Check the instance name (see suggestions; list with: ravi instances list --json)",
        suggestions: suggestSimilar(ref, candidates),
      },
    },
    diagnostic: errorDiagnostic(`Instance not found: ${ref}`, { operation: op }),
  });
}

/** Route patterns are scoped per instance; suggestions come from that instance's real routes. */
function failRouteNotFound(op: string, name: string, pattern: string, asJson?: boolean): never {
  const candidates = dbListRoutes(name).map((route) => route.pattern);
  contractFail(op, "ROUTE_NOT_FOUND", `Route not found: ${pattern} (instance: ${name})`, {
    ...{
      asJson,
      details: {
        suggestedAction: `Check the route pattern (see suggestions; list with: ravi routes list ${name} --json)`,
        suggestions: suggestSimilar(pattern, candidates),
      },
    },
    diagnostic: errorDiagnostic(`Route not found: ${pattern} (instance: ${name})`, { operation: op }),
  });
}

function requireInstance(op: string, name: string, asJson?: boolean) {
  const instance = dbGetInstance(name);
  if (!instance) failInstanceNotFound(op, name, asJson);
  return instance;
}

/**
 * Routes are keyed by account, not by instance row. An account is anything with an instance row OR a live channel line
 * (a native account has no instance). Used by the route commands only; every other instance command still needs the
 * instance itself.
 */
function accountExists(name: string): boolean {
  if (dbGetInstance(name)) return true;
  const channel = dbGetChannel(name);
  return Boolean(channel && !channel.deletedAt);
}

function requireRouteAccount(op: string, name: string, asJson?: boolean): void {
  if (!accountExists(name)) failInstanceNotFound(op, name, asJson);
}

function printInstanceMutationTarget(name: string): void {
  const summary = inspectCliRuntimeTarget(name);
  for (const line of formatCliRuntimeTarget(summary)) {
    console.log(line);
  }
}

function assertInstanceMutationRuntime(name: string, allowRuntimeMismatch?: boolean): void {
  const summary = inspectCliRuntimeTarget(name);
  const mismatch = getCliRuntimeMismatchMessage(summary);
  if (mismatch && !allowRuntimeMismatch) {
    const suggestedAction = "Re-run with the repo CLI/runtime or pass --allow-runtime-mismatch if you really mean it.";
    fail(`${mismatch}\nTarget instance: ${name}\n${suggestedAction}`, suggestedAction);
  }
}

function canonicalizeRoutePatternArg(pattern: string): string {
  return normalizeRoutePattern(pattern);
}

function isExactSimulatedRoutePattern(pattern: string): boolean {
  const canonical = canonicalizeRoutePatternArg(pattern);
  if (canonical.includes("*")) return false;
  return canonical.startsWith("group:") || canonical.startsWith("lid:") || /^\d+$/.test(canonical);
}

/**
 * A route-forced session name RENAMES the session its dmScope resolves to. For a
 * DM pattern on an agent whose scope is `main`, that is the agent's shared main
 * session, so `--session luis-dm` silently renamed `agent:main:main` and every
 * DM on the route landed in (and re-attached its chat to) it. Refuse unless the
 * operator picks a scope explicitly.
 */
function assertForcedSessionDoesNotRenameMain(input: {
  op: string;
  pattern: string;
  agent: string;
  session?: string | null;
  dmScope?: string | null;
  asJson?: boolean;
}): void {
  if (!input.session?.trim() || input.dmScope) return;
  const canonical = canonicalizeRoutePatternArg(input.pattern);
  if (canonical.startsWith("group:") || canonical.startsWith("thread:")) return;
  const config = loadRouterConfig();
  const effectiveScope = config.agents?.[input.agent]?.dmScope ?? config.defaultDmScope;
  if (effectiveScope !== "main") return;
  const message = `Route session "${input.session}" would rename ${input.agent}'s shared main session (dmScope resolves to "main"), not create a new one.`;
  contractFail(input.op, "USAGE_ERROR", message, {
    asJson: input.asJson,
    exitCode: 2,
    details: {
      suggestedAction:
        "Pass --dm-scope per-peer to give this DM its own session, or --dm-scope main to rename the shared session on purpose.",
    },
    diagnostic: errorDiagnostic(message, { operation: input.op }),
  });
}

function inspectRouteLiveWinner(
  name: string,
  pattern: string,
  channel?: string,
): { winningPattern: string; winningAgent: string } | null {
  const config = loadRouterConfig();
  const canonical = canonicalizeRoutePatternArg(pattern);

  if (canonical.startsWith("group:")) {
    const groupId = canonical.slice("group:".length);
    const resolved = matchRoute(config, {
      phone: groupId,
      groupId,
      isGroup: true,
      accountId: name,
      ...(channel ? { channel } : {}),
    });

    if (!resolved) {
      return null;
    }

    return {
      winningPattern: resolved.route?.pattern ?? "(instance default)",
      winningAgent: resolved.agentId,
    };
  }

  if (canonical.startsWith("lid:") || (!canonical.includes("*") && /^\d+$/.test(canonical))) {
    const resolved = matchRoute(config, {
      phone: canonical,
      accountId: name,
      ...(channel ? { channel } : {}),
    });

    if (!resolved) {
      return null;
    }

    return {
      winningPattern: resolved.route?.pattern ?? "(instance default)",
      winningAgent: resolved.agentId,
    };
  }

  return null;
}

function getRouteLiveEffect(name: string, pattern: string, expectedAgent?: string, channel?: string) {
  const winner = inspectRouteLiveWinner(name, pattern, channel);
  if (!winner) {
    return {
      status: isExactSimulatedRoutePattern(pattern) ? "unresolved" : "skipped_broad_pattern",
      verified: false,
      winningPattern: null,
      winningAgent: null,
    };
  }

  const verified = expectedAgent ? winner.winningPattern === pattern && winner.winningAgent === expectedAgent : false;
  return {
    status: expectedAgent ? (verified ? "verified" : "different_winner") : "matched",
    verified,
    winningPattern: winner.winningPattern,
    winningAgent: winner.winningAgent,
    // A WhatsApp LID DM that resolved to a phone is matched live as the phone AND
    // as `lid:<id>`; this check only knows the pattern it was given, so a route on
    // the resolved phone with higher priority can still win the real inbound.
    ...(canonicalizeRoutePatternArg(pattern).startsWith("lid:")
      ? { caveat: "live LID DMs also match their resolved phone; a higher-priority phone route can still win" }
      : {}),
  };
}

function printRouteLiveEffect(name: string, pattern: string, expectedAgent: string, channel?: string): void {
  const effect = getRouteLiveEffect(name, pattern, expectedAgent, channel);
  if (effect.status === "unresolved") {
    console.log(`  Live effect:   unresolved for ${pattern} on instance ${name}`);
    return;
  }
  if (effect.status === "skipped_broad_pattern") {
    console.log(`  Live effect:   broad pattern — exact winner check skipped for ${pattern}`);
    return;
  }

  console.log(`  Live effect:   ${effect.verified ? "verified" : "different winner"}`);
  console.log(`  Winning route: ${effect.winningPattern}`);
  console.log(`  Winning agent: ${effect.winningAgent}`);
}

function stickyAttachForPattern(name: string, pattern: string, channel?: string) {
  const overrides = listRouteStickyOverrides({ accountId: name, pattern, channel });
  return { overrides };
}

function printStickyAttachWarning(overrides: RouteStickyOverride[]): void {
  if (overrides.length === 0) return;
  console.log("  Sticky attach: an active subscription still overrides the live route agent");
  for (const override of overrides) {
    const kind = override.explicit ? "explicit attach" : (override.attachedReason ?? override.attachedByType);
    console.log(`    ${override.chatId} → ${override.sessionKey} (agent ${override.agentId}, ${kind})`);
    console.log(`    Detach: ${override.detachCommand}`);
  }
}

function releaseRouteAgentStickiness(
  name: string,
  pattern: string,
  targetAgent: string,
  channel: string | undefined,
  asJson?: boolean,
): {
  detachedSubscriptions: number;
  cleanedSessions: number;
  stickyAttach: { overrides: RouteStickyOverride[] };
} {
  const released = detachRouteBookkeepingSubscriptions({
    accountId: name,
    pattern,
    targetAgent,
    channel,
  });
  const cleanedSessions = deleteConflictingSessions(pattern, targetAgent, {
    accountId: name,
    silent: Boolean(asJson),
  });
  return {
    detachedSubscriptions: released.detached,
    cleanedSessions,
    stickyAttach: stickyAttachForPattern(name, pattern, channel),
  };
}

function getRouteStatusIcon(pattern: string): string {
  const contact = getContact(pattern);
  if (!contact) return "\x1b[33m?\x1b[0m";
  if (contact.status === "allowed") return "\x1b[32m✓\x1b[0m";
  if (contact.status === "blocked") return "\x1b[31m✗\x1b[0m";
  return "\x1b[36m○\x1b[0m";
}

function printRouteTable(routes: ListedRoute[], includeInstanceColumn: boolean): void {
  if (includeInstanceColumn) {
    console.log(
      "  INSTANCE         ST  PATTERN                              AGENT           POLICY       PRI  SESSION",
    );
    console.log(
      "  ---------------- --  -----------------------------------  --------------  -----------  ---  -------",
    );
  } else {
    console.log("  ST  PATTERN                              AGENT           POLICY       PRI  SESSION");
    console.log("  --  -----------------------------------  --------------  -----------  ---  -------");
  }

  for (const route of routes) {
    const statusIcon = getRouteStatusIcon(route.pattern);
    const policy = route.policy ?? "-";
    const session = route.session ?? "-";
    const channelLabel = route.channel ? ` [${route.channel}]` : "";
    if (includeInstanceColumn) {
      console.log(
        `  ${route.accountId.padEnd(16)} ${statusIcon}   ${route.pattern.padEnd(35)} ${route.agent.padEnd(14)}  ${policy.padEnd(11)}  ${String(route.priority ?? 0).padEnd(3)}  ${session}${channelLabel}`,
      );
      continue;
    }

    console.log(
      `  ${statusIcon}   ${route.pattern.padEnd(35)} ${route.agent.padEnd(14)}  ${policy.padEnd(11)}  ${String(route.priority ?? 0).padEnd(3)}  ${session}${channelLabel}`,
    );
  }
}

function filterRoutesByTag(routes: ListedRoute[], tagSlug?: string): ListedRoute[] {
  return filterItemsByCanonicalTag(routes, "route", tagSlug, (route) => String(route.id));
}

function listRouteTags(routeId: string | number): TagBinding[] {
  return searchTagBindingsForSelector({ selector: { target: `route:${String(routeId)}` } }).bindings;
}

function listInstanceTags(name: string): TagBinding[] {
  return searchTagBindingsForSelector({ selector: { instance: name } }).bindings;
}

function printRouteList(
  op: string,
  name?: string,
  tagSlug?: string,
  limit?: string,
  offset?: string,
  baseCommand: Array<string | null | undefined> = ["ravi", "routes", "list", name],
): void {
  if (name) {
    requireRouteAccount(op, name);
    const routes = filterRoutesByTag(dbListRoutes(name), tagSlug);
    const page = paginateCliItems(routes, { limit, offset });
    const pagination = buildCliOffsetPagination({
      baseCommand,
      limit: page.limit,
      offset: page.offset,
      returned: page.items.length,
      total: page.total,
      options: ["--tag", tagSlug?.trim() || null],
    });

    if (page.items.length === 0) {
      console.log(
        tagSlug ? `No routes tagged "${tagSlug}" for instance "${name}".` : `No routes for instance "${name}".`,
      );
      console.log(`\nAdd a route: ravi instances routes add ${name} <pattern> <agent>`);
      return;
    }

    console.log(tagSlug ? `\nRoutes for: ${name} tagged ${tagSlug}\n` : `\nRoutes for: ${name}\n`);
    printRouteTable(page.items, false);
    console.log(`\n  Total: ${page.total} (${page.items.length} returned, limit ${page.limit}, offset ${page.offset})`);
    if (pagination.nextCommand) {
      console.log("\n  Next page:");
      console.log(`    ${pagination.nextCommand}`);
    }
    console.log(`  Show one: ravi routes show ${name} "<pattern>"`);
    console.log(`  Explain:  ravi routes explain ${name} "<pattern>"`);
    console.log(`  Mutate:   ravi instances routes set ${name} "<pattern>" <key> <value>`);
    return;
  }

  const routes = filterRoutesByTag(dbListRoutes(), tagSlug);
  const page = paginateCliItems(routes, { limit, offset });
  const pagination = buildCliOffsetPagination({
    baseCommand,
    limit: page.limit,
    offset: page.offset,
    returned: page.items.length,
    total: page.total,
    options: ["--tag", tagSlug?.trim() || null],
  });
  if (page.items.length === 0) {
    console.log(tagSlug ? `No routes tagged "${tagSlug}".` : "No routes configured.");
    console.log(`\nAdd one: ravi instances routes add <instance> <pattern> <agent>`);
    return;
  }

  console.log(tagSlug ? `\nRoutes across all instances tagged ${tagSlug}:\n` : "\nRoutes across all instances:\n");
  printRouteTable(page.items, true);
  console.log(`\n  Total: ${page.total} (${page.items.length} returned, limit ${page.limit}, offset ${page.offset})`);
  if (pagination.nextCommand) {
    console.log("\n  Next page:");
    console.log(`    ${pagination.nextCommand}`);
  }
  console.log(`  Show one: ravi routes show <instance> "<pattern>"`);
  console.log(`  Explain:  ravi routes explain <instance> "<pattern>"`);
  console.log(`  Mutate:   ravi instances routes add <instance> <pattern> <agent>`);
}

function buildRouteListPayload(
  op: string,
  name?: string,
  tagSlug?: string,
  limit?: string,
  offset?: string,
  baseCommand: Array<string | null | undefined> = ["ravi", "routes", "list", name],
  fields?: string,
  asJson?: boolean,
) {
  if (name) {
    requireRouteAccount(op, name, asJson);
  }
  const routes = filterRoutesByTag(dbListRoutes(name), tagSlug);
  const page = paginateCliItems(routes, { limit, offset });
  const pagination = buildCliOffsetPagination({
    fields,
    baseCommand,
    limit: page.limit,
    offset: page.offset,
    returned: page.items.length,
    total: page.total,
    options: ["--tag", tagSlug?.trim() || null],
  });
  const routeRows = pickFields(
    page.items.map((route) => ({
      ...route,
      tags: listRouteTags(route.id),
    })),
    fields,
  );
  return {
    instance: name ?? null,
    filter: { tagSlug: tagSlug?.trim() || null },
    total: page.total,
    pagination,
    items: routeRows,
    routes: routeRows,
  };
}

function printRouteDetails(op: string, name: string, pattern: string): void {
  requireRouteAccount(op, name);
  const routePattern = canonicalizeRoutePatternArg(pattern);
  const route = dbGetRoute(routePattern, name);
  if (!route) failRouteNotFound(op, name, routePattern);

  console.log(`\nRoute: ${route.pattern} (instance: ${name})\n`);
  console.log(`  Agent:     ${route.agent}`);
  console.log(`  Priority:  ${route.priority ?? 0}`);
  console.log(`  Policy:    ${route.policy ?? "(inherits from instance)"}`);
  console.log(`  DM Scope:  ${route.dmScope ?? "(inherits)"}`);
  console.log(`  Session:   ${route.session ?? "(auto)"}`);
  console.log(`  Channel:   ${route.channel ?? "(all channels)"}`);
  const routeTags = listRouteTags(route.id);
  console.log(`  Tags:      ${routeTags.length > 0 ? routeTags.map((tag) => tag.tagSlug).join(", ") : "-"}`);
  console.log(`\n  Explain live routing: ravi routes explain ${name} "${routePattern}"`);
  console.log(`  Mutate config:        ravi instances routes set ${name} "${routePattern}" <key> <value>`);
}

function buildRouteDetailsPayload(op: string, name: string, pattern: string, asJson?: boolean) {
  requireRouteAccount(op, name, asJson);
  const routePattern = canonicalizeRoutePatternArg(pattern);
  const route = dbGetRoute(routePattern, name);
  if (!route) failRouteNotFound(op, name, routePattern, asJson);
  return {
    instance: name,
    pattern: routePattern,
    route: {
      ...route,
      tags: listRouteTags(route.id),
    },
  };
}

function buildRouteExplanationPayload(op: string, name: string, pattern?: string, channel?: string, asJson?: boolean) {
  const target = inspectCliRuntimeTarget(name);

  if (!target.instance?.exists && !accountExists(name)) {
    failInstanceNotFound(op, name, asJson);
  }

  if (!pattern) {
    return {
      target,
      instance: name,
      pattern: null,
      channel: channel ?? null,
      configuredRoute: null,
      liveEffect: null,
      stickyAttach: null,
    };
  }

  const routePattern = canonicalizeRoutePatternArg(pattern);
  const configuredRoute = dbGetRoute(routePattern, name);
  if (configuredRoute) {
    const effectChannel = channel ?? configuredRoute.channel ?? undefined;
    return {
      target,
      instance: name,
      pattern: routePattern,
      channel: channel ?? configuredRoute.channel ?? null,
      configuredRoute,
      liveEffect: getRouteLiveEffect(name, routePattern, configuredRoute.agent, effectChannel),
      stickyAttach: stickyAttachForPattern(name, routePattern, effectChannel),
    };
  }

  const winner = inspectRouteLiveWinner(name, routePattern, channel);
  return {
    target,
    instance: name,
    pattern: routePattern,
    channel: channel ?? null,
    configuredRoute: null,
    liveEffect: winner
      ? {
          status: "different_winner",
          verified: false,
          winningPattern: winner.winningPattern,
          winningAgent: winner.winningAgent,
        }
      : getRouteLiveEffect(name, pattern, undefined, channel),
    stickyAttach: stickyAttachForPattern(name, routePattern, channel),
  };
}

function printRouteExplanation(op: string, name: string, pattern?: string, channel?: string): void {
  const summary = inspectCliRuntimeTarget(name);
  for (const line of formatCliRuntimeTarget(summary)) {
    console.log(line);
  }

  if (!summary.instance?.exists) {
    failInstanceNotFound(op, name);
  }

  if (!pattern) {
    console.log(`\n  Discover routes: ravi routes list ${name}`);
    console.log(`  Explain one:     ravi routes explain ${name} "<pattern>"`);
    return;
  }

  const routePattern = canonicalizeRoutePatternArg(pattern);
  const configuredRoute = dbGetRoute(routePattern, name);
  if (configuredRoute) {
    const effectChannel = channel ?? configuredRoute.channel ?? undefined;
    console.log(`  Config route:  ${configuredRoute.pattern} → ${configuredRoute.agent}`);
    printRouteLiveEffect(name, routePattern, configuredRoute.agent, effectChannel);
    printStickyAttachWarning(stickyAttachForPattern(name, routePattern, effectChannel).overrides);
    console.log(`\n  Route details: ravi routes show ${name} "${routePattern}"`);
    console.log(`  Mutate config: ravi instances routes set ${name} "${routePattern}" <key> <value>`);
    return;
  }

  const winner = inspectRouteLiveWinner(name, routePattern, channel);
  if (!winner) {
    if (isExactSimulatedRoutePattern(routePattern)) {
      console.log(`  Live effect:   unresolved for ${routePattern} on instance ${name}`);
    } else {
      console.log(`  Live effect:   broad pattern — exact winner check skipped for ${routePattern}`);
    }
    printStickyAttachWarning(stickyAttachForPattern(name, routePattern, channel).overrides);
    console.log(`\n  Route details: ravi routes show ${name} "${routePattern}"`);
    console.log(`  Mutate config: ravi instances routes add ${name} "${routePattern}" <agent>`);
    return;
  }

  console.log("  Config route:  (none)");
  console.log("  Live effect:   different winner");
  console.log(`  Winning route: ${winner.winningPattern}`);
  console.log(`  Winning agent: ${winner.winningAgent}`);
  printStickyAttachWarning(stickyAttachForPattern(name, routePattern, channel).overrides);
  console.log(`\n  Route details: ravi routes show ${name} "${routePattern}"`);
  console.log(`  Mutate config: ravi instances routes add ${name} "${routePattern}" <agent>`);
}

function sessionKeyHasDmPeer(sessionKey: string, peerId: string): boolean {
  const escaped = peerId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:^|:)dm:${escaped}(?:$|:)`, "i").test(sessionKey);
}

function sessionKeyAccountId(sessionKey: string): string | null {
  const parts = sessionKey.split(":");
  return parts[0] === "agent" && parts.length >= 5 ? parts[3] : null;
}

function sessionBelongsToRouteAccount(session: SessionEntry, accountId: string): boolean {
  return (
    session.accountId === accountId ||
    session.lastAccountId === accountId ||
    sessionKeyAccountId(session.sessionKey) === accountId
  );
}

function isSharedMainSessionKey(sessionKey: string): boolean {
  const parts = sessionKey.split(":");
  return parts.length === 3 && parts[0] === "agent" && parts[2] === "main";
}

function sessionKeyHasGroup(normalizedSessionKey: string, groupId: string): boolean {
  const token = `group:${groupId}`;
  let index = normalizedSessionKey.indexOf(token);
  while (index !== -1) {
    const next = normalizedSessionKey[index + token.length];
    if (next === undefined || next === ":") return true;
    index = normalizedSessionKey.indexOf(token, index + 1);
  }
  return false;
}

function deleteConflictingSessions(
  pattern: string,
  targetAgent: string,
  opts: { accountId: string; silent?: boolean },
): number {
  const sessions = listSessions();
  let deleted = 0;
  const canonical = canonicalizeRoutePatternArg(pattern);
  const normalizedPattern = canonical.toLowerCase();
  for (const session of sessions) {
    if (!sessionBelongsToRouteAccount(session, opts.accountId)) continue;
    if (session.agentId === targetAgent) continue;
    if (isSharedMainSessionKey(session.sessionKey)) continue;

    const normalizedSessionKey = session.sessionKey.toLowerCase();
    const sessionName = (session.name ?? "").toLowerCase();
    let shouldDelete = false;

    if (normalizedPattern.startsWith("group:")) {
      const groupId = normalizedPattern.slice("group:".length);
      // Whole id only: `group:123` must not match a `group:1234` session.
      shouldDelete = sessionKeyHasGroup(normalizedSessionKey, groupId);
    } else if (normalizedPattern.startsWith("lid:")) {
      const digits = normalizedPattern.slice("lid:".length);
      const last6 = digits.slice(-6);
      const hasLidToken = normalizedSessionKey.includes(`lid:${digits}`);
      const hasLegacyDmPeer =
        normalizedSessionKey.includes(`:dm:${digits}`) || normalizedSessionKey.endsWith(`dm:${digits}`);
      const hasLegacyName = last6.length > 0 && sessionName.includes(`-dm-${last6}`);
      shouldDelete = hasLidToken || hasLegacyDmPeer || hasLegacyName;
    } else if (canonical.includes("*")) {
      const regex = new RegExp(canonical.replace(/\*/g, ".*"), "i");
      const match = session.sessionKey.match(/dm:(\d+)/);
      shouldDelete = Boolean(match && regex.test(match[1]));
    } else if (/^\d+$/.test(canonical)) {
      // Exact phone DMs (`5511…`) never matched the group/LID/wildcard branches,
      // so the previous agent's session — and its chat subscription — survived
      // a route-agent migration.
      shouldDelete = sessionKeyHasDmPeer(session.sessionKey, canonical);
    }

    if (shouldDelete) {
      // An explicit `sessions attach` on this session must keep winning.
      // Deleting the row would cascade the subscription away.
      if (sessionHasExplicitAttach(session.sessionKey)) continue;
      deleteSession(session.sessionKey);
      if (!opts.silent) console.log(`  Deleted conflicting session: ${session.sessionKey}`);
      deleted++;
    }
  }
  return deleted;
}

/**
 * Records the Omni link that `instances connect` resolved. An existing instance
 * keeps its dmPolicy, groupPolicy, intake mode, dmScope, defaults, tags and
 * enabled flag: connect only changes the Omni id, channel and agent. Only a new
 * instance is created with the schema defaults.
 */
export function saveConnectedInstance(input: {
  name: string;
  instanceId: string;
  channel: string;
  agent?: string;
  existing: InstanceConfig | null;
}): InstanceConfig {
  const { name, instanceId, channel, agent, existing } = input;
  if (existing) {
    return dbUpdateInstance(name, { instanceId, channel, ...(agent !== undefined ? { agent } : {}) });
  }
  return dbUpsertInstance({ name, instanceId, channel, agent, enabled: true });
}

function getOmniClient() {
  const conn = resolveOmniConnection();
  if (!conn) fail("Omni not configured. Is omni running?");
  return createOmniClient({ baseUrl: conn.apiUrl, apiKey: conn.apiKey });
}

const SETTABLE_KEYS = [
  "agent",
  "dmPolicy",
  "groupPolicy",
  "contactIntakeMode",
  "defaultContactTags",
  "dmScope",
  "instanceId",
  "channel",
  "enabled",
  "defaults",
] as const;
type SettableKey = (typeof SETTABLE_KEYS)[number];

function parseDefaultContactTagsInput(value: string): string[] {
  const trimmed = value.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (!Array.isArray(parsed)) {
        fail("defaultContactTags JSON must be an array of strings");
      }
      return (parsed as unknown[])
        .filter((entry): entry is string => typeof entry === "string")
        .map((tag) => tag.trim())
        .filter((tag) => tag.length > 0);
    } catch {
      fail("defaultContactTags must be valid JSON when starting with '['");
    }
  }
  return trimmed
    .split(",")
    .map((tag) => tag.trim())
    .filter((tag) => tag.length > 0);
}

const ROUTE_SETTABLE_KEYS = ["agent", "priority", "dmScope", "session", "policy", "channel"] as const;

// ============================================================================
// Main group
// ============================================================================

@Group({
  name: "instances",
  description: "Instance management (channels, policies, routes)",
  scope: "admin",
})
export class InstancesCommands {
  // --------------------------------------------------------------------------
  // list
  // --------------------------------------------------------------------------
  @Command({ name: "list", description: "List all instances" })
  @CommandAccess({ kind: "read", resource: "instances", action: "list", risk: "low" })
  async list(
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
    @Option({ flags: "--tag <slug>", description: "Filter by canonical instance tag" }) tagSlug?: string,
    @Option({ flags: "--limit <n>", description: "Page size (default: 50, max: 500)" }) limit?: string,
    @Option({ flags: "--offset <n>", description: "Number of matching instances to skip (default: 0)" })
    offset?: string,
    @Option({ flags: "--fields <a,b,c>", description: "Compact mode: keep only these fields of each instance" })
    fields?: string,
  ) {
    const instances = filterItemsByCanonicalTag(dbListInstances(), "instance", tagSlug, (inst) => inst.name);
    const page = paginateCliItems(instances, { limit, offset });
    const pageInstances = page.items;
    const pagination = buildCliOffsetPagination({
      fields,
      baseCommand: ["ravi", "instances", "list"],
      limit: page.limit,
      offset: page.offset,
      returned: pageInstances.length,
      total: page.total,
      options: ["--tag", tagSlug?.trim() || null],
    });
    const ignoredOmniInstanceIds = getIgnoredOmniInstanceIds();

    // Try to enrich with omni status
    const omniStatus: Record<string, OmniInstanceStatus> = {};
    try {
      const omni = getOmniClient();
      const result = await omni.instances.list({});
      for (const item of result.items as Array<{ id?: string; isActive?: boolean; profileName?: string }>) {
        if (item.id) omniStatus[item.id] = { isConnected: item.isActive, profileName: item.profileName };
      }
    } catch {
      /* omni offline */
    }

    const instanceRows = pickFields(
      pageInstances.map((inst) => ({
        ...inst,
        tags: listInstanceTags(inst.name),
        raviStatus: inst.enabled === false ? "disabled" : "enabled",
        live: inst.instanceId ? (omniStatus[inst.instanceId] ?? null) : null,
      })),
      fields,
    );
    const payload = {
      filter: { tagSlug: tagSlug?.trim() || null },
      total: page.total,
      pagination,
      items: instanceRows,
      instances: instanceRows,
      ignoredOmniInstanceIds,
    };

    if (asJson) {
      printJson(payload);
    } else if (pageInstances.length === 0) {
      console.log(tagSlug ? `No registered instances tagged "${tagSlug}".` : "No registered instances configured.");
      if (ignoredOmniInstanceIds.length > 0) {
        console.log("\nIgnored unknown omni instanceIds:\n");
        for (const instanceId of ignoredOmniInstanceIds) {
          console.log(`  ${instanceId}`);
        }
      } else {
        console.log("\nCreate one: ravi instances create <name> --channel whatsapp");
      }
    } else {
      console.log("\nInstances:\n");
      console.log(
        "  NAME                 CHANNEL       AGENT           RAVI      DM           GROUP        INTAKE       STATUS",
      );
      console.log(
        "  -------------------- ------------- --------------- --------- ------------ ------------ ------------ ----------",
      );

      for (const inst of pageInstances) {
        const status = inst.instanceId
          ? omniStatus[inst.instanceId]?.isConnected
            ? "connected"
            : "disconnected"
          : "no-omni-id";
        const profile = inst.instanceId ? (omniStatus[inst.instanceId]?.profileName ?? "") : "";
        const label = profile ? `${status} (${profile})` : status;
        console.log(
          `  ${inst.name.padEnd(20)} ${inst.channel.padEnd(13)} ${(inst.agent ?? "-").padEnd(15)} ${(inst.enabled === false ? "disabled" : "enabled").padEnd(9)} ${inst.dmPolicy.padEnd(12)} ${inst.groupPolicy.padEnd(12)} ${inst.contactIntakeMode.padEnd(12)} ${label}`,
        );
      }
      console.log(
        `\n  Total: ${page.total} (${pageInstances.length} returned, limit ${page.limit}, offset ${page.offset})`,
      );
      if (pagination.nextCommand) {
        console.log("\n  Next page:");
        console.log(`    ${pagination.nextCommand}`);
      }

      if (ignoredOmniInstanceIds.length > 0) {
        console.log("\nIgnored unknown omni instanceIds:\n");
        for (const instanceId of ignoredOmniInstanceIds) {
          console.log(`  ${instanceId}`);
        }
      }
    }
    return payload;
  }

  // --------------------------------------------------------------------------
  // show
  // --------------------------------------------------------------------------
  @Command({ name: "show", description: "Show instance details" })
  @CommandAccess({ kind: "read", resource: "instances", action: "show", risk: "low" })
  async show(
    @Arg("name", { description: "Instance name" }) name: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
  ) {
    const inst = requireInstance("instances show", name, asJson);

    const routes = dbListRoutes(name);

    let omniInfo: OmniInstanceStatus = {};
    if (inst.instanceId) {
      try {
        const omni = getOmniClient();
        omniInfo = (await omni.instances.status(inst.instanceId)) as typeof omniInfo;
      } catch {
        /* omni offline */
      }
    }

    const payload = {
      instance: {
        ...inst,
        tags: listInstanceTags(inst.name),
        raviStatus: inst.enabled === false ? "disabled" : "enabled",
      },
      routes,
      live: inst.instanceId ? omniInfo : null,
    };

    if (asJson) {
      printJson(payload);
    } else {
      console.log(`\nInstance: ${inst.name}\n`);
      printInspectionField("Channel", inst.channel, CONFIG_DB_META);
      printInspectionField("Instance ID", inst.instanceId ?? "(not set)", CONFIG_DB_META);
      printInspectionField("Ravi", inst.enabled === false ? "disabled" : "enabled", CONFIG_DB_META);
      printInspectionField("Agent", inst.agent ?? "(default)", CONFIG_DB_META);
      printInspectionField("DM Policy", inst.dmPolicy, CONFIG_DB_META);
      printInspectionField("Group Policy", inst.groupPolicy, CONFIG_DB_META);
      printInspectionField("Contact Intake", inst.contactIntakeMode, CONFIG_DB_META);
      const defaultContactTagList =
        inst.defaultContactTags && inst.defaultContactTags.length > 0 ? inst.defaultContactTags.join(", ") : "-";
      printInspectionField("Default Contact Tags", defaultContactTagList, CONFIG_DB_META);
      const instanceTags = listInstanceTags(inst.name);
      printInspectionField(
        "Tags",
        instanceTags.length > 0 ? instanceTags.map((tag) => tag.tagSlug).join(", ") : "-",
        CONFIG_DB_META,
      );
      if (inst.dmScope) printInspectionField("DM Scope", inst.dmScope, CONFIG_DB_META);
      if (inst.defaults && Object.keys(inst.defaults).length > 0) {
        printInspectionField("Defaults", JSON.stringify(inst.defaults), CONFIG_DB_META);
      }
      if (inst.instanceId) {
        printInspectionField("Connected", omniInfo.isConnected ?? "unknown", LIVE_OMNI_META);
        if (omniInfo.profileName) printInspectionField("Profile", omniInfo.profileName, LIVE_OMNI_META);
      }
      console.log(`\n${formatInspectionSection(`  Routes (${routes.length}):`, CONFIG_DB_META)}`);
      if (routes.length === 0) {
        console.log(`    (none — all messages go to agent "${inst.agent ?? "default"}")`);
      } else {
        for (const r of routes) {
          const policy = r.policy ? ` [policy:${r.policy}]` : "";
          console.log(`    ${r.pattern.padEnd(35)} → ${r.agent}${policy}  pri=${r.priority ?? 0}`);
        }
      }
    }
    return payload;
  }

  // --------------------------------------------------------------------------
  // create
  // --------------------------------------------------------------------------
  @Command({ name: "create", description: "Create a new instance" })
  @CommandAccess({ kind: "mutate", resource: "instances", action: "create", risk: "medium" })
  create(
    @Arg("name", { description: "Instance name (e.g., main, vendas)" }) name: string,
    @Option({ flags: "--channel <channel>", description: "Channel type (default: whatsapp)" }) channel?: string,
    @Option({ flags: "--agent <id>", description: "Default agent for this instance" }) agent?: string,
    @Option({ flags: "--dm-policy <policy>", description: "DM policy: open|pairing|closed (default: open)" })
    dmPolicy?: string,
    @Option({ flags: "--group-policy <policy>", description: "Group policy: open|allowlist|closed (default: open)" })
    groupPolicy?: string,
    @Option({
      flags: "--contact-intake-mode <mode>",
      description: "Inbound DM contact intake: off|discovered|pending (default: off)",
    })
    contactIntakeMode?: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
  ) {
    const resolvedChannel = channel ?? "whatsapp";
    if (agent && !dbGetAgent(agent)) {
      fail(
        `Agent not found: ${agent}. Available: ${dbListAgents()
          .map((a) => a.id)
          .join(", ")}`,
      );
    }
    if (dmPolicy) {
      const r = DmPolicySchema.safeParse(dmPolicy);
      if (!r.success) fail(`Invalid dmPolicy: ${dmPolicy}. Valid: open, pairing, closed`);
    }
    if (groupPolicy) {
      const r = GroupPolicySchema.safeParse(groupPolicy);
      if (!r.success) fail(`Invalid groupPolicy: ${groupPolicy}. Valid: open, allowlist, closed`);
    }
    if (contactIntakeMode) {
      const r = ContactIntakeModeSchema.safeParse(contactIntakeMode);
      if (!r.success) fail(`Invalid contactIntakeMode: ${contactIntakeMode}. Valid: off, discovered, pending`);
    }
    try {
      const instance = dbUpsertInstance({
        name,
        channel: resolvedChannel,
        agent: agent ?? undefined,
        dmPolicy: (dmPolicy ?? "open") as "open" | "pairing" | "closed",
        groupPolicy: (groupPolicy ?? "open") as "open" | "allowlist" | "closed",
        contactIntakeMode: (contactIntakeMode ?? "off") as "off" | "discovered" | "pending",
      });
      const payload = {
        status: "created" as const,
        instance,
        changedCount: 1,
      };
      if (asJson) {
        printJson(payload);
      } else {
        console.log(`✓ Instance created: ${name} (channel: ${resolvedChannel})`);
        if (agent) console.log(`  Agent: ${agent}`);
      }
      emitConfigChanged();
      return payload;
    } catch (err) {
      fail(`Error: ${err instanceof Error ? err.message : err}`);
    }
  }

  // --------------------------------------------------------------------------
  // get
  // --------------------------------------------------------------------------
  @Command({ name: "get", description: "Get an instance property" })
  @CommandAccess({ kind: "read", resource: "instances", action: "get", risk: "low" })
  get(
    @Arg("name", { description: "Instance name" }) name: string,
    @Arg("key", { description: `Property key (${SETTABLE_KEYS.join(", ")})` }) key: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
  ) {
    const inst = dbGetInstance(name);
    if (!inst) failInstanceNotFound("instances get", name, asJson);
    const val = (inst as unknown as Record<string, unknown>)[key];
    if (val === undefined) fail(`Unknown key: ${key}. Valid keys: ${SETTABLE_KEYS.join(", ")}`);
    const payload = {
      instance: name,
      key,
      value: val ?? null,
    };
    if (asJson) {
      printJson(payload);
    } else {
      console.log(`${name}.${key}: ${val ?? "(not set)"}`);
    }
    return payload;
  }

  // --------------------------------------------------------------------------
  // set
  // --------------------------------------------------------------------------
  @Command({ name: "set", description: "Set an instance property" })
  @CommandAccess({ kind: "mutate", resource: "instances", action: "set", risk: "medium" })
  set(
    @Arg("name", { description: "Instance name" }) name: string,
    @Arg("key", { description: `Property key (${SETTABLE_KEYS.join(", ")})` }) key: string,
    @Arg("value", { description: "Property value (use '-' to clear)" }) value: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
  ) {
    if (!SETTABLE_KEYS.includes(key as SettableKey)) {
      fail(`Invalid key: ${key}. Valid keys: ${SETTABLE_KEYS.join(", ")}`);
    }
    const inst = dbGetInstance(name);
    if (!inst) failInstanceNotFound("instances set", name, asJson);

    const clear = value === "-" || value === "null";

    let jsonValue: unknown = clear ? null : value;

    if (key === "agent") {
      if (!clear && !dbGetAgent(value)) fail(`Agent not found: ${value}`);
      dbUpdateInstance(name, { agent: clear ? undefined : value });
    } else if (key === "dmPolicy") {
      const r = DmPolicySchema.safeParse(value);
      if (!r.success) fail(`Invalid dmPolicy: ${value}. Valid: open, pairing, closed`);
      dbUpdateInstance(name, { dmPolicy: r.data });
    } else if (key === "groupPolicy") {
      const r = GroupPolicySchema.safeParse(value);
      if (!r.success) fail(`Invalid groupPolicy: ${value}. Valid: open, allowlist, closed`);
      dbUpdateInstance(name, { groupPolicy: r.data });
    } else if (key === "contactIntakeMode") {
      const r = ContactIntakeModeSchema.safeParse(value);
      if (!r.success) fail(`Invalid contactIntakeMode: ${value}. Valid: off, discovered, pending`);
      dbUpdateInstance(name, { contactIntakeMode: r.data });
    } else if (key === "dmScope") {
      if (!clear) {
        const r = DmScopeSchema.safeParse(value);
        if (!r.success) fail(`Invalid dmScope: ${value}. Valid: ${DmScopeSchema.options.join(", ")}`);
      }
      dbUpdateInstance(name, { dmScope: clear ? undefined : (value as typeof inst.dmScope) });
    } else if (key === "instanceId") {
      dbUpdateInstance(name, { instanceId: clear ? undefined : value });
    } else if (key === "channel") {
      jsonValue = value;
      dbUpdateInstance(name, { channel: value });
    } else if (key === "enabled") {
      if (clear) fail("enabled cannot be cleared");
      jsonValue = parseEnabledValue(value);
      dbUpdateInstance(name, { enabled: jsonValue as boolean });
    } else if (key === "defaults") {
      if (clear) {
        dbUpdateInstance(name, { defaults: null });
      } else {
        try {
          jsonValue = JSON.parse(value);
          if (typeof jsonValue !== "object" || jsonValue === null || Array.isArray(jsonValue)) {
            fail(`defaults must be a JSON object, e.g. '{"image_provider":"openai","image_model":"gpt-image-2"}'`);
          }
        } catch {
          fail(`defaults must be valid JSON object, e.g. '{"image_provider":"openai","image_model":"gpt-image-2"}'`);
        }
        dbUpdateInstance(name, { defaults: jsonValue as Record<string, unknown> });
      }
    } else if (key === "defaultContactTags") {
      if (clear) {
        jsonValue = [];
        dbUpdateInstance(name, { defaultContactTags: null });
      } else {
        const tags = parseDefaultContactTagsInput(value);
        // Spec permissions/break-glass: a default tag reaches every new sender;
        // permission tags are dropped on read, so they are refused here too.
        const permissionTags = tags.filter((tag) => isPermissionPolicyTag(tag));
        if (permissionTags.length > 0) {
          throw new CliExpectedError(
            `instances set defaultContactTags: ${permissionTags.join(", ")} is a permission tag; default tags never carry permissions.`,
            "FULL_ACCESS_APPROVAL_REQUIRED",
            3,
            "Grant permissions per contact: ravi permissions allow (narrow) or ravi permissions request full-access.",
          );
        }
        jsonValue = tags;
        dbUpdateInstance(name, { defaultContactTags: tags });
      }
    }

    const updated = dbGetInstance(name);
    const payload = {
      status: "updated" as const,
      key,
      value: jsonValue,
      instance: updated,
      changedCount: 1,
    };
    if (asJson) {
      printJson(payload);
    } else {
      console.log(`✓ ${name}.${key} = ${clear ? "(cleared)" : value}`);
    }
    emitConfigChanged();
    return payload;
  }

  // --------------------------------------------------------------------------
  // enable
  // --------------------------------------------------------------------------
  @Command({ name: "enable", description: "Enable an instance in Ravi without changing omni" })
  @CommandAccess({ kind: "mutate", resource: "instances", action: "enable", risk: "medium" })
  enable(
    @Arg("target", { description: "Instance name or omni instanceId" }) target: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
  ) {
    const inst = resolveInstanceByNameOrId(target);
    if (!inst) {
      const ignored = getIgnoredOmniInstanceIds();
      if (!ignored.includes(target)) failInstanceNotFound("instances enable", target, asJson);
      saveIgnoredOmniInstanceIds(ignored.filter((instanceId) => instanceId !== target));
      const payload = {
        status: "ignored_removed" as const,
        target,
        changedCount: 1,
        ignoredOmniInstanceIds: getIgnoredOmniInstanceIds(),
      };
      if (asJson) {
        printJson(payload);
      } else {
        console.log(`✓ Removed ignored unknown omni instanceId from ravi: ${target}`);
      }
      return payload;
    }
    if (inst.enabled !== false) {
      const payload = {
        status: "unchanged" as const,
        target,
        instance: inst,
        changedCount: 0,
      };
      if (asJson) {
        printJson(payload);
      } else {
        console.log(`Instance already enabled in ravi: ${inst.name}`);
      }
      return payload;
    }
    const updated = dbUpdateInstance(inst.name, { enabled: true });
    const payload = {
      status: "enabled" as const,
      target,
      instance: updated,
      changedCount: 1,
    };
    if (asJson) {
      printJson(payload);
    } else {
      console.log(`✓ Instance enabled in ravi: ${inst.name}`);
    }
    emitConfigChanged();
    return payload;
  }

  // --------------------------------------------------------------------------
  // disable
  // --------------------------------------------------------------------------
  @Command({ name: "disable", description: "Disable an instance in Ravi without changing omni" })
  @CommandAccess({ kind: "mutate", resource: "instances", action: "disable", risk: "medium" })
  disable(
    @Arg("target", { description: "Instance name or omni instanceId" }) target: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
  ) {
    const inst = resolveInstanceByNameOrId(target);
    if (!inst) {
      const ignored = getIgnoredOmniInstanceIds();
      if (ignored.includes(target)) {
        const payload = {
          status: "unchanged" as const,
          target,
          changedCount: 0,
          ignoredOmniInstanceIds: ignored,
        };
        if (asJson) {
          printJson(payload);
        } else {
          console.log(`Unknown omni instanceId already ignored in ravi: ${target}`);
        }
        return payload;
      }
      saveIgnoredOmniInstanceIds([...ignored, target]);
      const payload = {
        status: "ignored" as const,
        target,
        changedCount: 1,
        ignoredOmniInstanceIds: getIgnoredOmniInstanceIds(),
      };
      if (asJson) {
        printJson(payload);
      } else {
        console.log(`✓ Ignoring unknown omni instanceId in ravi: ${target}`);
      }
      return payload;
    }
    if (inst.enabled === false) {
      const payload = {
        status: "unchanged" as const,
        target,
        instance: inst,
        changedCount: 0,
      };
      if (asJson) {
        printJson(payload);
      } else {
        console.log(`Instance already disabled in ravi: ${inst.name}`);
      }
      return payload;
    }
    const updated = dbUpdateInstance(inst.name, { enabled: false });
    const payload = {
      status: "disabled" as const,
      target,
      instance: updated,
      changedCount: 1,
    };
    if (asJson) {
      printJson(payload);
    } else {
      console.log(`✓ Instance disabled in ravi: ${inst.name}`);
    }
    emitConfigChanged();
    return payload;
  }

  // --------------------------------------------------------------------------
  // delete
  // --------------------------------------------------------------------------
  @Command({ name: "delete", description: "Delete an instance (soft-delete, recoverable)" })
  @CommandAccess({ kind: "mutate", resource: "instances", action: "delete", risk: "medium" })
  delete(
    @Arg("name", { description: "Instance name" }) name: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
  ) {
    const inst = dbGetInstance(name);
    if (!inst) failInstanceNotFound("instances delete", name, asJson);
    const deleted = dbDeleteInstance(name);
    if (deleted) {
      const payload = {
        status: "deleted" as const,
        instance: inst,
        changedCount: 1,
      };
      if (asJson) {
        printJson(payload);
      } else {
        console.log(`✓ Instance deleted: ${name} (recoverable with: ravi instances restore ${name})`);
      }
      emitConfigChanged();
      return payload;
    } else {
      fail(`Failed to delete instance: ${name}`);
    }
  }

  // --------------------------------------------------------------------------
  // restore
  // --------------------------------------------------------------------------
  @Command({ name: "restore", description: "Restore a soft-deleted instance" })
  @CommandAccess({ kind: "mutate", resource: "instances", action: "restore", risk: "medium" })
  restore(
    @Arg("name", { description: "Instance name" }) name: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
  ) {
    const ok = dbRestoreInstance(name);
    if (ok) {
      const payload = {
        status: "restored" as const,
        instance: dbGetInstance(name),
        changedCount: 1,
      };
      if (asJson) {
        printJson(payload);
      } else {
        console.log(`✓ Instance restored: ${name}`);
      }
      emitConfigChanged();
      return payload;
    } else {
      contractFail("instances restore", "INSTANCE_NOT_FOUND", `Instance not found in deleted records: ${name}`, {
        ...{
          asJson,
          details: {
            suggestedAction: "Check deleted instances (see suggestions; list with: ravi instances deleted --json)",
            suggestions: suggestSimilar(
              name,
              dbListDeletedInstances().map((inst) => inst.name),
            ),
          },
        },
        diagnostic: errorDiagnostic(`Instance not found in deleted records: ${name}`, {
          operation: "instances restore",
        }),
      });
    }
  }

  // --------------------------------------------------------------------------
  // deleted
  // --------------------------------------------------------------------------
  @Command({ name: "deleted", description: "List soft-deleted instances" })
  @CommandAccess({ kind: "read", resource: "instances", action: "deleted", risk: "low" })
  deleted(@Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean) {
    const instances = dbListDeletedInstances();
    const payload = {
      total: instances.length,
      instances,
    };
    if (asJson) {
      printJson(payload);
    } else if (instances.length === 0) {
      console.log("No deleted instances.");
    } else {
      console.log("\nDeleted Instances:\n");
      for (const inst of instances) {
        const deletedAt = new Date(inst.deletedAt!).toLocaleString();
        console.log(`  ${inst.name.padEnd(20)} channel: ${inst.channel.padEnd(12)} deleted: ${deletedAt}`);
      }
      console.log(`\nRestore with: ravi instances restore <name>`);
    }
    return payload;
  }

  // --------------------------------------------------------------------------
  // connect
  // --------------------------------------------------------------------------
  @Command({ name: "connect", description: "Connect an instance to omni (QR code for WhatsApp)" })
  @CommandAccess({ kind: "mutate", resource: "instances", action: "connect", risk: "high", input: ["name"] })
  @Entrypoint({ control: "ravi instances status <name>; ravi whatsapp link <account> --phone <digits>" })
  async connect(
    @Arg("name", { description: "Instance name" }) name: string,
    @Option({ flags: "--channel <channel>", description: "Channel type (default: whatsapp)" }) channelOpt?: string,
    @Option({ flags: "--agent <id>", description: "Agent to route messages to" }) agent?: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
  ) {
    const TIMEOUT_MS = 120_000;
    const omni = getOmniClient();
    let createdOmniInstance = false;
    let createdAgent: { id: string; cwd: string } | null = null;

    let inst = dbGetInstance(name);
    const channel = channelOpt ?? inst?.channel ?? "whatsapp";
    const omniChannel = channel === "whatsapp" ? "whatsapp-baileys" : channel;

    // Resolve or create omni instance
    let instanceId = inst?.instanceId ?? "";
    if (!instanceId) {
      // Try to find existing in omni by name
      try {
        const result = await omni.instances.list({ channel: omniChannel });
        const existing = (result.items as Array<{ id?: string; name?: string }>).find((i) => i.name === name);
        if (existing?.id) instanceId = existing.id;
      } catch {
        /* omni offline */
      }
    }

    if (!instanceId) {
      if (!asJson) console.log(`Creating ${channel} instance "${name}" in omni...`);
      try {
        const created = (await omni.instances.create({ name, channel: omniChannel })) as { id?: string };
        instanceId = created.id ?? "";
        createdOmniInstance = true;
        if (!asJson) console.log(`✓ Instance created in omni: ${instanceId}`);
      } catch (err) {
        fail(`Failed to create instance in omni: ${err instanceof Error ? err.message : String(err)}`);
        return;
      }
    }

    // Upsert local instance record
    const agentId = agent ?? inst?.agent ?? (dbGetAgent(name) ? name : undefined);
    saveConnectedInstance({ name, instanceId, channel, agent: agentId ?? undefined, existing: inst });
    if (agentId && !dbGetAgent(agentId)) {
      const cwd = `${homedir()}/ravi/${agentId}`;
      mkdirSync(cwd, { recursive: true });
      dbCreateAgent({ id: agentId, cwd });
      createdAgent = { id: agentId, cwd };
      if (!asJson) console.log(`✓ Created agent "${agentId}" at ${cwd}`);
    }

    emitConfigChanged();
    inst = dbGetInstance(name)!;
    if (!asJson) console.log(`Connecting: ${name} → agent ${inst.agent ?? "(default)"}  [${channel}]`);

    // Check if already connected
    try {
      const status = (await omni.instances.status(instanceId)) as { isConnected?: boolean; profileName?: string };
      if (status.isConnected) {
        if (asJson) {
          printJson({
            status: "connected",
            instance: inst,
            live: status,
            createdOmniInstance,
            createdAgent,
            changedCount: 1,
          });
          return;
        }
        const profile = status.profileName ? ` as ${status.profileName}` : "";
        console.log(`\n✓ Already connected${profile}`);
        return;
      }
    } catch {
      /* ignore */
    }

    // Initiate connection
    if (!asJson) console.log("Waiting for QR code...\n");
    try {
      await omni.instances.connect(instanceId, { whatsapp: { syncFullHistory: false } });
    } catch (err) {
      fail(`Failed to initiate connection: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }

    const qrTopic = `ravi.whatsapp.qr.${instanceId}`;
    const connectedTopic = `ravi.whatsapp.connected.${instanceId}`;

    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          contractFail("instances connect", "INSTANCE_CONNECT_TIMEOUT", "Timed out waiting for instance connection.", {
            ...{
              asJson,
              details: {
                retryable: true,
                timeoutSeconds: TIMEOUT_MS / 1_000,
                suggestedAction: `Check the provider connection, then retry: ravi instances connect ${name}`,
              },
            },
            diagnostic: errorDiagnostic("Timed out waiting for instance connection.", {
              operation: "instances connect",
            }),
          });
        } catch (error) {
          reject(error);
        }
      }, TIMEOUT_MS);

      (async () => {
        try {
          for await (const event of nats.subscribe(qrTopic, connectedTopic)) {
            if (settled) break;
            const data = event.data as Record<string, unknown>;
            if (event.topic === qrTopic && data.type === "qr") {
              if (asJson) {
                clearTimeout(timer);
                settled = true;
                printJson({
                  status: "qr_required",
                  instance: inst,
                  instanceId,
                  channel,
                  qr: data.qr ?? null,
                  createdOmniInstance,
                  createdAgent,
                  changedCount: 1,
                });
                resolve();
                return;
              }
              console.log("Scan this QR code:\n");
              qrcode.generate(data.qr as string, { small: true });
            } else if (event.topic === connectedTopic && data.type === "connected") {
              clearTimeout(timer);
              settled = true;
              if (asJson) {
                printJson({
                  status: "connected",
                  instance: inst,
                  live: data,
                  createdOmniInstance,
                  createdAgent,
                  changedCount: 1,
                });
                resolve();
                return;
              }
              const profile = data.profileName ? ` as ${data.profileName}` : "";
              console.log(`\n✓ Connected${profile}`);
              resolve();
              process.exit(0);
            }
          }
        } catch (err) {
          if (!settled) {
            clearTimeout(timer);
            settled = true;
            reject(err);
          }
        }
      })();
    });
  }

  // --------------------------------------------------------------------------
  // disconnect
  // --------------------------------------------------------------------------
  @Command({ name: "disconnect", description: "Disconnect an instance from omni" })
  @CommandAccess({ kind: "mutate", resource: "instances", action: "disconnect", risk: "medium" })
  async disconnect(
    @Arg("name", { description: "Instance name" }) name: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
  ) {
    const inst = dbGetInstance(name);
    if (!inst) failInstanceNotFound("instances disconnect", name, asJson);
    if (!inst.instanceId) fail(`Instance "${name}" has no omni instanceId set`);
    try {
      const omni = getOmniClient();
      await omni.instances.disconnect(inst.instanceId!);
      const payload = {
        status: "disconnected" as const,
        instance: inst,
        changedCount: 1,
      };
      if (asJson) {
        printJson(payload);
      } else {
        console.log(`✓ Disconnected: ${name}`);
      }
      return payload;
    } catch (err) {
      fail(`Failed to disconnect: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // --------------------------------------------------------------------------
  // status
  // --------------------------------------------------------------------------
  @Command({ name: "status", description: "Show connection status for an instance" })
  @CommandAccess({ kind: "read", resource: "instances", action: "status", risk: "low" })
  async status(
    @Arg("name", { description: "Instance name" }) name: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
  ) {
    const inst = dbGetInstance(name);
    if (!inst) failInstanceNotFound("instances status", name, asJson);
    if (!inst.instanceId) {
      const payload = {
        instance: inst,
        live: null,
        status: "no_omni_id" as const,
      };
      if (asJson) {
        printJson(payload);
      } else {
        console.log(`\nInstance: ${name}\n  instanceId: (not set — run "ravi instances connect ${name}")`);
      }
      return payload;
    }
    try {
      const omni = getOmniClient();
      const s = (await omni.instances.status(inst.instanceId!)) as {
        isConnected?: boolean;
        profileName?: string;
        state?: string;
      };
      const payload = {
        instance: {
          ...inst,
          raviStatus: inst.enabled === false ? "disabled" : "enabled",
        },
        live: s,
        status: (s.isConnected ? "connected" : "disconnected") as "connected" | "disconnected",
      };
      if (asJson) {
        printJson(payload);
      } else {
        console.log(`\nInstance: ${name}\n`);
        printInspectionField("Instance ID", inst.instanceId, CONFIG_DB_META, { labelWidth: 15 });
        printInspectionField("Channel", inst.channel, CONFIG_DB_META, { labelWidth: 15 });
        printInspectionField("Ravi", inst.enabled === false ? "disabled" : "enabled", CONFIG_DB_META, {
          labelWidth: 15,
        });
        printInspectionField("State", s.state ?? "unknown", LIVE_OMNI_META, { labelWidth: 15 });
        printInspectionField("Connected", s.isConnected ?? false, LIVE_OMNI_META, { labelWidth: 15 });
        if (s.profileName) printInspectionField("Profile", s.profileName, LIVE_OMNI_META, { labelWidth: 15 });
        printInspectionField("Agent", inst.agent ?? "(default)", CONFIG_DB_META, { labelWidth: 15 });
        printInspectionField("DM Policy", inst.dmPolicy, CONFIG_DB_META, { labelWidth: 15 });
        printInspectionField("Group Policy", inst.groupPolicy, CONFIG_DB_META, { labelWidth: 15 });
        printInspectionField("Contact Intake", inst.contactIntakeMode, CONFIG_DB_META, { labelWidth: 15 });
      }
      return payload;
    } catch (err) {
      fail(`Error fetching status: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  @Command({ name: "target", description: "Explain which runtime, DB, and live instance this CLI would affect" })
  @CommandAccess({ kind: "read", resource: "instances", action: "target", risk: "low" })
  target(
    @Arg("name", { description: "Instance name" }) name: string,
    @Option({
      flags: "--pattern <pattern>",
      description: "Optional exact pattern to inspect against the live resolver (e.g. group:123456)",
    })
    pattern?: string,
    @Option({
      flags: "--channel <channel>",
      description: "Optional channel hint for live route inspection",
    })
    channel?: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
  ) {
    const payload = buildRouteExplanationPayload("instances target", name, pattern, channel, asJson);
    if (asJson) {
      printJson(payload);
    } else {
      printRouteExplanation("instances target", name, pattern, channel);
    }
    return payload;
  }
}

// ============================================================================
// routes top-level read-only group
// ============================================================================

@Group({
  name: "routes",
  description: "Inspect route config and live routing without drilling into instances",
  scope: "admin",
})
export class RoutesCommands {
  @Command({ name: "list", description: "List routes across all instances or for one instance" })
  @CommandAccess({ kind: "read", resource: "routes", action: "list", risk: "low" })
  list(
    @Arg("name", { description: "Instance name (omit for all)", required: false }) name?: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
    @Option({ flags: "--tag <slug>", description: "Filter by canonical route tag" }) tagSlug?: string,
    @Option({ flags: "--limit <n>", description: "Page size (default: 50, max: 500)" }) limit?: string,
    @Option({ flags: "--offset <n>", description: "Number of matching routes to skip (default: 0)" }) offset?: string,
    @Option({ flags: "--fields <a,b,c>", description: "Compact mode: keep only these fields of each route" })
    fields?: string,
  ) {
    const payload = buildRouteListPayload("routes list", name, tagSlug, limit, offset, undefined, fields, asJson);
    if (asJson) {
      printJson(payload);
    } else {
      printRouteList("routes list", name, tagSlug, limit, offset);
    }
    return payload;
  }

  @Command({ name: "show", description: "Show route details" })
  @CommandAccess({ kind: "read", resource: "routes", action: "show", risk: "low" })
  show(
    @Arg("name", { description: "Instance name" }) name: string,
    @Arg("pattern", { description: "Route pattern" }) pattern: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
  ) {
    const payload = buildRouteDetailsPayload("routes show", name, pattern, asJson);
    if (asJson) {
      printJson(payload);
    } else {
      printRouteDetails("routes show", name, pattern);
    }
    return payload;
  }

  @Command({ name: "explain", description: "Explain how a pattern resolves in config and the live router" })
  @CommandAccess({ kind: "read", resource: "routes", action: "explain", risk: "low" })
  explain(
    @Arg("name", { description: "Instance name" }) name: string,
    @Arg("pattern", { description: "Route pattern" }) pattern: string,
    @Option({
      flags: "--channel <channel>",
      description: "Optional channel hint for live route inspection",
    })
    channel?: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
  ) {
    const payload = buildRouteExplanationPayload("routes explain", name, pattern, channel, asJson);
    if (asJson) {
      printJson(payload);
    } else {
      printRouteExplanation("routes explain", name, pattern, channel);
    }
    return payload;
  }
}

// ============================================================================
// instances.routes subgroup
// ============================================================================

@Group({
  name: "instances.routes",
  description: "Manage routes for an instance",
  scope: "admin",
})
export class InstancesRoutesCommands {
  @Command({ name: "list", description: "List routes for an instance" })
  @CommandAccess({ kind: "read", resource: "instances.routes", action: "list", risk: "low" })
  list(
    @Arg("name", { description: "Instance name" }) name: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
    @Option({ flags: "--tag <slug>", description: "Filter by canonical route tag" }) tagSlug?: string,
    @Option({ flags: "--limit <n>", description: "Page size (default: 50, max: 500)" }) limit?: string,
    @Option({ flags: "--offset <n>", description: "Number of matching routes to skip (default: 0)" }) offset?: string,
  ) {
    const baseCommand = ["ravi", "instances", "routes", "list", name];
    const payload = buildRouteListPayload(
      "instances routes list",
      name,
      tagSlug,
      limit,
      offset,
      baseCommand,
      undefined,
      asJson,
    );
    if (asJson) {
      printJson(payload);
    } else {
      printRouteList("instances routes list", name, tagSlug, limit, offset, baseCommand);
    }
    return payload;
  }

  @Command({ name: "show", description: "Show route details" })
  @CommandAccess({ kind: "read", resource: "instances.routes", action: "show", risk: "low" })
  show(
    @Arg("name", { description: "Instance name" }) name: string,
    @Arg("pattern", { description: "Route pattern" }) pattern: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
  ) {
    const payload = buildRouteDetailsPayload("instances routes show", name, pattern, asJson);
    if (asJson) {
      printJson(payload);
    } else {
      printRouteDetails("instances routes show", name, pattern);
    }
    return payload;
  }

  @Command({ name: "add", description: "Add a route to an instance" })
  @CommandAccess({ kind: "mutate", resource: "instances.routes", action: "add", risk: "medium" })
  add(
    @Arg("name", { description: "Instance name" }) name: string,
    @Arg("pattern", { description: "Route pattern (e.g., group:123456, 5511*, thread:*, *)" }) pattern: string,
    @Arg("agent", { description: "Agent ID" }) agent: string,
    @Option({ flags: "--priority <n>", description: "Route priority (default: 0)" }) priority?: string,
    @Option({ flags: "--policy <policy>", description: "Policy override: open|pairing|closed|allowlist" })
    policy?: string,
    @Option({ flags: "--session <name>", description: "Force session name" }) session?: string,
    @Option({ flags: "--dm-scope <scope>", description: "DM scope override" }) dmScope?: string,
    @Option({
      flags: "--channel <channel>",
      description: "Limit route to a specific channel (e.g. whatsapp, telegram). Omit for all channels.",
    })
    channel?: string,
    @Option({
      flags: "--allow-runtime-mismatch",
      description: "Allow mutation even when the CLI bundle differs from the live daemon runtime",
    })
    allowRuntimeMismatch?: boolean,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
  ) {
    requireRouteAccount("instances routes add", name, asJson);
    if (!dbGetAgent(agent))
      fail(
        `Agent not found: ${agent}. Available: ${dbListAgents()
          .map((a) => a.id)
          .join(", ")}`,
      );
    if (dmScope) {
      const r = DmScopeSchema.safeParse(dmScope);
      if (!r.success) fail(`Invalid dmScope: ${dmScope}. Valid: ${DmScopeSchema.options.join(", ")}`);
    }
    const pri = priority !== undefined ? parseInt(priority, 10) : 0;
    if (Number.isNaN(pri)) fail(`Invalid priority: ${priority}`);
    assertForcedSessionDoesNotRenameMain({ op: "instances routes add", pattern, agent, session, dmScope, asJson });
    assertInstanceMutationRuntime(name, allowRuntimeMismatch);
    const storedPattern = canonicalizeRoutePatternArg(pattern);

    try {
      const route = dbCreateRoute({
        pattern: storedPattern,
        accountId: name,
        agent,
        priority: pri,
        policy: policy ?? undefined,
        session: session ?? undefined,
        dmScope: dmScope ? DmScopeSchema.parse(dmScope) : undefined,
        channel: channel ?? undefined,
      });
      emitConfigChanged();

      // Remove from pending if applicable
      let removedPending = removeAccountPending(name, storedPattern);
      if (!removedPending) {
        const contact = getContact(storedPattern) ?? getContact(pattern);
        if (contact) {
          for (const id of contact.identities) {
            if (removeAccountPending(name, id.value)) {
              removedPending = true;
              break;
            }
          }
        }
      }

      // Drop inbound subscriptions that would keep this chat on the previous
      // agent, then delete sessions the pattern heuristic still owns.
      const released = releaseRouteAgentStickiness(name, storedPattern, agent, channel, asJson);

      const payload = {
        status: "added" as const,
        instance: name,
        route,
        target: inspectCliRuntimeTarget(name),
        liveEffect: getRouteLiveEffect(name, storedPattern, agent, channel),
        removedPending,
        cleanedSessions: released.cleanedSessions,
        detachedSubscriptions: released.detachedSubscriptions,
        stickyAttach: released.stickyAttach,
        changedCount: 1,
      };
      if (asJson) {
        printJson(payload);
      } else {
        printInstanceMutationTarget(name);
        const policyLabel = policy ? ` [policy:${policy}]` : "";
        const channelLabel = channel ? ` [channel:${channel}]` : "";
        console.log(`✓ Route added: ${storedPattern} → ${agent} (instance: ${name})${policyLabel}${channelLabel}`);
        printRouteLiveEffect(name, storedPattern, agent, channel);
        if (removedPending) console.log(`✓ Removed from pending`);
        if (released.detachedSubscriptions > 0) {
          console.log(`✓ Detached ${released.detachedSubscriptions} route subscription(s)`);
        }
        printStickyAttachWarning(released.stickyAttach.overrides);
        if (released.cleanedSessions > 0) {
          console.log(`✓ Cleaned ${released.cleanedSessions} conflicting session(s)`);
        }
      }
      return payload;
    } catch (err) {
      fail(`Error: ${err instanceof Error ? err.message : err}`);
    }
  }

  @Command({ name: "remove", description: "Remove a route (soft-delete, recoverable)" })
  @CommandAccess({ kind: "mutate", resource: "instances.routes", action: "remove", risk: "high" })
  remove(
    @Arg("name", { description: "Instance name" }) name: string,
    @Arg("pattern", { description: "Route pattern" }) pattern: string,
    @Option({
      flags: "--allow-runtime-mismatch",
      description: "Allow mutation even when the CLI bundle differs from the live daemon runtime",
    })
    allowRuntimeMismatch?: boolean,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
  ) {
    requireRouteAccount("instances routes remove", name, asJson);
    const routePattern = canonicalizeRoutePatternArg(pattern);
    const route = dbGetRoute(routePattern, name);
    if (!route) failRouteNotFound("instances routes remove", name, routePattern, asJson);
    assertInstanceMutationRuntime(name, allowRuntimeMismatch);
    const deleted = dbDeleteRoute(routePattern, name);
    if (deleted) {
      const payload = {
        status: "removed" as const,
        instance: name,
        pattern: routePattern,
        route,
        target: inspectCliRuntimeTarget(name),
        changedCount: 1,
      };
      if (asJson) {
        printJson(payload);
      } else {
        printInstanceMutationTarget(name);
        console.log(
          `✓ Route removed: ${routePattern} (instance: ${name}) — restore with: ravi instances routes restore ${name} "${routePattern}"`,
        );
      }
      emitConfigChanged();
      return payload;
    } else {
      failRouteNotFound("instances routes remove", name, routePattern, asJson);
    }
  }

  @Command({ name: "restore", description: "Restore a soft-deleted route" })
  @CommandAccess({ kind: "mutate", resource: "instances.routes", action: "restore", risk: "medium" })
  restore(
    @Arg("name", { description: "Instance name" }) name: string,
    @Arg("pattern", { description: "Route pattern" }) pattern: string,
    @Option({
      flags: "--allow-runtime-mismatch",
      description: "Allow mutation even when the CLI bundle differs from the live daemon runtime",
    })
    allowRuntimeMismatch?: boolean,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
  ) {
    assertInstanceMutationRuntime(name, allowRuntimeMismatch);
    const routePattern = canonicalizeRoutePatternArg(pattern);
    const ok = dbRestoreRoute(routePattern, name);
    if (ok) {
      const payload = {
        status: "restored" as const,
        instance: name,
        pattern: routePattern,
        route: dbGetRoute(routePattern, name),
        target: inspectCliRuntimeTarget(name),
        changedCount: 1,
      };
      if (asJson) {
        printJson(payload);
      } else {
        printInstanceMutationTarget(name);
        console.log(`✓ Route restored: ${routePattern} (instance: ${name})`);
      }
      emitConfigChanged();
      return payload;
    } else {
      contractFail(
        "instances routes restore",
        "ROUTE_NOT_FOUND",
        `Route not found in deleted records: ${routePattern} (instance: ${name})`,
        {
          ...{
            asJson,
            details: {
              suggestedAction:
                "Check deleted routes (see suggestions; list with: ravi instances routes deleted --json)",
              suggestions: suggestSimilar(
                routePattern,
                dbListDeletedRoutes(name).map((route) => route.pattern),
              ),
            },
          },
          diagnostic: errorDiagnostic(`Route not found in deleted records: ${routePattern} (instance: ${name})`, {
            operation: "instances routes restore",
          }),
        },
      );
    }
  }

  @Command({ name: "deleted", description: "List soft-deleted routes" })
  @CommandAccess({ kind: "read", resource: "instances.routes", action: "deleted", risk: "low" })
  deleted(
    @Arg("name", { description: "Instance name (omit for all)", required: false }) name?: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
  ) {
    const routes = dbListDeletedRoutes(name);
    const payload = {
      instance: name ?? null,
      total: routes.length,
      routes,
    };
    if (asJson) {
      printJson(payload);
    } else if (routes.length === 0) {
      console.log("No deleted routes.");
    } else {
      console.log("\nDeleted Routes:\n");
      for (const r of routes) {
        console.log(`  ${r.accountId.padEnd(16)} ${r.pattern.padEnd(24)} → ${r.agent}`);
      }
      console.log(`\nRestore with: ravi instances routes restore <instance> "<pattern>"`);
    }
    return payload;
  }

  @Command({ name: "set", description: "Set a route property" })
  @CommandAccess({ kind: "mutate", resource: "instances.routes", action: "set", risk: "medium" })
  set(
    @Arg("name", { description: "Instance name" }) name: string,
    @Arg("pattern", { description: "Route pattern" }) pattern: string,
    @Arg("key", { description: `Property key (${ROUTE_SETTABLE_KEYS.join(", ")})` }) key: string,
    @Arg("value", { description: "Property value (use '-' to clear)" }) value: string,
    @Option({
      flags: "--allow-runtime-mismatch",
      description: "Allow mutation even when the CLI bundle differs from the live daemon runtime",
    })
    allowRuntimeMismatch?: boolean,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
  ) {
    requireRouteAccount("instances routes set", name, asJson);
    const routePattern = canonicalizeRoutePatternArg(pattern);
    if (!dbGetRoute(routePattern, name)) failRouteNotFound("instances routes set", name, routePattern, asJson);
    if (!ROUTE_SETTABLE_KEYS.includes(key as (typeof ROUTE_SETTABLE_KEYS)[number])) {
      fail(`Invalid key: ${key}. Valid keys: ${ROUTE_SETTABLE_KEYS.join(", ")}`);
    }

    const clear = value === "-" || value === "null";
    const updates: Record<string, unknown> = {};
    let jsonValue: unknown = clear ? null : value;

    if (key === "agent") {
      if (!dbGetAgent(value)) fail(`Agent not found: ${value}`);
      if (!clear) {
        const existingRoute = dbGetRoute(routePattern, name);
        // A forced session name renames whatever the NEW agent's scope resolves to.
        assertForcedSessionDoesNotRenameMain({
          op: "instances routes set",
          asJson,
          pattern: routePattern,
          agent: value,
          session: existingRoute?.session ?? null,
          dmScope: existingRoute?.dmScope ?? null,
        });
      }
      updates.agent = value;
    } else if (key === "priority") {
      const n = parseInt(value, 10);
      if (Number.isNaN(n)) fail(`Invalid priority: ${value}`);
      updates.priority = n;
      jsonValue = n;
    } else if (key === "dmScope") {
      if (!clear) {
        const r = DmScopeSchema.safeParse(value);
        if (!r.success) fail(`Invalid dmScope: ${value}. Valid: ${DmScopeSchema.options.join(", ")}`);
      }
      if (clear) {
        // Clearing the explicit scope falls back to the agent's, which may be `main`.
        const existingRoute = dbGetRoute(routePattern, name);
        assertForcedSessionDoesNotRenameMain({
          op: "instances routes set",
          asJson,
          pattern: routePattern,
          agent: existingRoute?.agent ?? "",
          session: existingRoute?.session ?? null,
          dmScope: null,
        });
      }
      updates.dmScope = clear ? null : value;
    } else if (key === "session") {
      if (!clear) {
        const existingRoute = dbGetRoute(routePattern, name);
        assertForcedSessionDoesNotRenameMain({
          op: "instances routes set",
          asJson,
          pattern: routePattern,
          agent: existingRoute?.agent ?? "",
          session: value,
          dmScope: existingRoute?.dmScope ?? null,
        });
      }
      updates.session = clear ? null : value;
    } else if (key === "policy") {
      updates.policy = clear ? null : value;
    } else if (key === "channel") {
      updates.channel = clear ? null : value;
    }
    assertInstanceMutationRuntime(name, allowRuntimeMismatch);

    try {
      const route = dbUpdateRoute(routePattern, updates, name);
      emitConfigChanged();

      const routeChannel = typeof route?.channel === "string" ? route.channel : undefined;
      // Pinning a session must release automatic pins too: a chat left
      // subscribed to another agent's session would otherwise keep winning.
      const releaseAgent =
        key === "agent" && !clear
          ? value
          : key === "session" && !clear && typeof route?.agent === "string"
            ? route.agent
            : undefined;
      const released = releaseAgent
        ? releaseRouteAgentStickiness(name, routePattern, releaseAgent, routeChannel, asJson)
        : { detachedSubscriptions: 0, cleanedSessions: 0, stickyAttach: { overrides: [] as RouteStickyOverride[] } };

      const payload = {
        status: "updated" as const,
        instance: name,
        pattern: routePattern,
        key,
        value: jsonValue,
        route,
        target: inspectCliRuntimeTarget(name),
        liveEffect: key === "agent" && !clear ? getRouteLiveEffect(name, routePattern, value, routeChannel) : null,
        cleanedSessions: released.cleanedSessions,
        detachedSubscriptions: released.detachedSubscriptions,
        stickyAttach: releaseAgent ? released.stickyAttach : null,
        changedCount: 1,
      };
      if (asJson) {
        printJson(payload);
      } else {
        printInstanceMutationTarget(name);
        console.log(`✓ ${key} set on route ${routePattern} (instance: ${name}): ${clear ? "(cleared)" : value}`);
        if (key === "dmScope" && !clear && value === "main" && typeof route?.session === "string" && route.session) {
          console.log(
            `  Warning: this route forces session "${route.session}" and its scope is now "main": the next DM renames the shared main session. Use per-peer for its own session.`,
          );
        }
        if (key === "agent" && !clear) {
          printRouteLiveEffect(name, routePattern, value, routeChannel);
        }
        if (releaseAgent) {
          if (released.detachedSubscriptions > 0) {
            console.log(`✓ Detached ${released.detachedSubscriptions} route subscription(s)`);
          }
          printStickyAttachWarning(released.stickyAttach.overrides);
        }
        if (released.cleanedSessions > 0) {
          console.log(`✓ Cleaned ${released.cleanedSessions} conflicting session(s)`);
        }
      }
      return payload;
    } catch (err) {
      fail(`Error: ${err instanceof Error ? err.message : err}`);
    }
  }
}

// ============================================================================
// instances.pending subgroup
// ============================================================================

@Group({
  name: "instances.pending",
  description: "Manage pending contact and chat review for an instance",
  scope: "admin",
})
export class InstancesPendingCommands {
  @Command({ name: "list", description: "List pending contacts and chats for an instance" })
  @CommandAccess({ kind: "read", resource: "instances.pending", action: "list", risk: "low" })
  list(
    @Arg("name", { description: "Instance name" }) name: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
    @Option({ flags: "--limit <n>", description: "Page size (default: 50, max: 500)" }) limit?: string,
    @Option({ flags: "--offset <n>", description: "Number of matching pending entries to skip (default: 0)" })
    offset?: string,
  ) {
    if (!dbGetInstance(name)) failInstanceNotFound("instances pending list", name, asJson);
    const pending = listAccountPending(name);
    const page = paginateCliItems(pending, { limit, offset });
    const pagination = buildCliOffsetPagination({
      baseCommand: ["ravi", "instances", "pending", "list", name],
      limit: page.limit,
      offset: page.offset,
      returned: page.items.length,
      total: page.total,
    });
    const pendingContacts = page.items.filter((entry) => entry.pendingKind === "contact");
    const pendingChats = page.items.filter((entry) => entry.pendingKind === "chat");
    const allPendingContacts = pending.filter((entry) => entry.pendingKind === "contact");
    const allPendingChats = pending.filter((entry) => entry.pendingKind === "chat");

    const payload = {
      instance: name,
      total: page.total,
      pagination,
      counts: {
        contacts: allPendingContacts.length,
        chats: allPendingChats.length,
      },
      contacts: pendingContacts.map((p) => ({
        ...p,
        type: p.chatType,
      })),
      chats: pendingChats.map((p) => ({
        ...p,
        type: p.chatType,
        routePattern: normalizePendingChatPattern(p),
      })),
      items: page.items.map((p) => ({
        ...p,
        type: p.chatType,
        ...(p.pendingKind === "chat" ? { routePattern: normalizePendingChatPattern(p) } : {}),
      })),
      pending: page.items.map((p) => ({
        ...p,
        type: p.chatType,
        ...(p.pendingKind === "chat" ? { routePattern: normalizePendingChatPattern(p) } : {}),
      })),
    };

    if (asJson) {
      printJson(payload);
    } else if (page.items.length === 0) {
      console.log(`No pending contacts or chats for instance "${name}".`);
    } else {
      if (pendingContacts.length > 0) {
        console.log(`\nPending contacts for: ${name}\n`);
        console.log("  ID                                       TYPE    NAME");
        console.log("  ---------------------------------------  ------  --------------------");
        for (const p of pendingContacts as AccountPendingEntry[]) {
          console.log(`  ${p.phone.padEnd(39)}  ${p.chatType.padEnd(6)}  ${p.name ?? "-"}`);
        }
      }

      if (pendingChats.length > 0) {
        console.log(`\nPending chats for: ${name}\n`);
        console.log("  ROUTE PATTERN                            TYPE    NAME");
        console.log("  ---------------------------------------  ------  --------------------");
        for (const p of pendingChats as AccountPendingEntry[]) {
          const pattern = normalizePendingChatPattern(p);
          console.log(`  ${pattern.padEnd(39)}  ${p.chatType.padEnd(6)}  ${p.name ?? "-"}`);
        }
      }
      console.log(
        `\n  Total: ${page.total} (${page.items.length} returned, limit ${page.limit}, offset ${page.offset})`,
      );
      if (pagination.nextCommand) {
        console.log("\n  Next page:");
        console.log(`    ${pagination.nextCommand}`);
      }
      console.log(`\n  Approve contact: ravi instances pending approve ${name} <identity>`);
      console.log(`  Approve chat:    ravi instances pending approve ${name} <chat> --agent <agent>`);
    }
    return payload;
  }

  @Command({ name: "approve", description: "Approve a pending contact or chat" })
  @CommandAccess({ kind: "mutate", resource: "instances.pending", action: "approve", risk: "medium" })
  approve(
    @Arg("name", { description: "Instance name" }) name: string,
    @Arg("contact", { description: "Contact identity or chat route pattern" }) contact: string,
    @Option({ flags: "--agent <id>", description: "Agent to route an approved chat to" }) agent?: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
  ) {
    const instance = dbGetInstance(name);
    if (!instance) failInstanceNotFound("instances pending approve", name, asJson);
    const pending = findPendingReviewEntry(name, contact);
    const normalizedContact = normalizeRoutePattern(contact);
    const isChatApproval = pending?.pendingKind === "chat" || normalizedContact.startsWith("group:");

    if (isChatApproval) {
      const routeAgent = agent ?? instance.agent;
      if (!routeAgent) {
        fail("Approving a pending chat requires --agent because the instance has no default agent.");
      }
      if (!dbGetAgent(routeAgent)) {
        fail(
          `Agent not found: ${routeAgent}. Available: ${dbListAgents()
            .map((a) => a.id)
            .join(", ")}`,
        );
      }
      const routePattern = pending ? normalizePendingChatPattern(pending) : normalizedContact;
      let route = dbGetRoute(routePattern, name);
      let routeCreated = false;
      if (!route) {
        dbCreateRoute({
          pattern: routePattern,
          accountId: name,
          agent: routeAgent,
          priority: 0,
          channel: instance.channel,
        });
        route = dbGetRoute(routePattern, name);
        if (!route) fail(`Created route could not be loaded: ${routePattern} (instance: ${name})`);
        routeCreated = true;
      }
      const removedPending = pending ? removeAccountPending(name, pending.phone) : removeAccountPending(name, contact);
      emitConfigChanged();
      const released = releaseRouteAgentStickiness(
        name,
        routePattern,
        route.agent ?? routeAgent,
        route.channel ?? undefined,
        asJson,
      );
      const payload = {
        status: "approved" as const,
        reviewKind: "chat" as const,
        instance: name,
        chat: contact,
        routePattern,
        route,
        routeCreated,
        removedPending,
        cleanedSessions: released.cleanedSessions,
        detachedSubscriptions: released.detachedSubscriptions,
        stickyAttach: released.stickyAttach,
        changedCount: routeCreated || removedPending || released.detachedSubscriptions > 0 ? 1 : 0,
      };
      if (asJson) {
        printJson(payload);
      } else {
        console.log(`✓ Chat approved: ${routePattern} → ${routeAgent} (instance: ${name})`);
        if (removedPending) console.log(`✓ Removed from pending`);
        if (released.detachedSubscriptions > 0) {
          console.log(`✓ Detached ${released.detachedSubscriptions} route subscription(s)`);
        }
        printStickyAttachWarning(released.stickyAttach.overrides);
        if (released.cleanedSessions > 0) {
          console.log(`✓ Cleaned ${released.cleanedSessions} conflicting session(s)`);
        }
      }
      return payload;
    }

    if (instance.channel === "slack") {
      // The supplied ref can be a DM chat id or a case-insensitive lookup. The
      // pending row retains the original Slack sender, including for old rows.
      const senderId = pending?.phone ?? contact.trim().toUpperCase();
      const resolved = resolvePendingContact({ accountId: name, phone: senderId });
      if (!isSlackHumanUserId(senderId) || resolved.ambiguous || resolved.identity?.ownerType === "agent") {
        const message = "Approval requires an unambiguous Slack human identity in this instance.";
        contractFail("instances pending approve", "CONTACT_IDENTITY_UNRESOLVED", message, {
          asJson,
          diagnostic: errorDiagnostic(message, { operation: "instances pending approve" }),
        });
      }
      if (resolved.contact) {
        assertNoBreakGlassContactChange("instances pending approve", [resolved.contact.id]);
        allowContact(resolved.contact.id, resolveContactPolicyActor());
      } else {
        upsertContactFromPlatformIdentity({
          channel: "slack",
          instanceId: resolved.instanceId,
          platformUserId: senderId,
          name: pending?.name,
          status: "allowed",
          actor: resolveContactPolicyActor(),
        });
      }
    } else {
      const existing = getContact(contact);
      if (existing) assertNoBreakGlassContactChange("instances pending approve", [existing.id]);
      allowContact(contact, resolveContactPolicyActor());
    }
    const removedPending = pending ? removeAccountPending(name, pending.phone) : removeAccountPending(name, contact);
    const payload = {
      status: "approved" as const,
      reviewKind: "contact" as const,
      instance: name,
      contact,
      removedPending,
      changedCount: 1,
    };
    if (asJson) {
      printJson(payload);
    } else {
      console.log(`✓ Approved: ${contact} (instance: ${name})`);
    }
    emitConfigChanged();
    return payload;
  }

  @Command({ name: "reject", description: "Reject and remove a pending contact or chat" })
  @CommandAccess({
    kind: "mutate",
    resource: "instances.pending",
    action: "reject",
    risk: "destructive",
    requiresConfirmation: true,
  })
  reject(
    @Arg("name", { description: "Instance name" }) name: string,
    @Arg("contact", { description: "Contact identity or chat route pattern" }) contact: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
    @Option({
      flags: "--execute",
      description:
        "Actually reject and remove the pending entry; default is a dry-run that only shows the plan (exit 3)",
    })
    execute?: boolean,
  ) {
    if (!dbGetInstance(name)) failInstanceNotFound("instances pending reject", name, asJson);
    const pending = findPendingReviewEntry(name, contact);
    if (execute !== true) {
      // Write brake (Manual v2 7.8): rejecting discards the pending entry with
      // no restore path, so dry-run by default and exit 3 before any removal.
      contractDryRun(
        "instances pending reject",
        {
          instance: name,
          contactPresent: contact.length > 0,
          pendingFound: Boolean(pending),
          kind: pending?.pendingKind ?? null,
          phonePresent: Boolean(pending?.phone),
          chatIdPresent: Boolean(pending?.chatId),
          namePresent: Boolean(pending?.name),
        },
        { asJson },
      );
    }
    const removed = pending ? removeAccountPending(name, pending.phone) : removeAccountPending(name, contact);
    if (removed) {
      const payload = {
        status: "rejected" as const,
        reviewKind: pending?.pendingKind ?? "unknown",
        instance: name,
        contact,
        removedPending: true,
        changedCount: 1,
      };
      if (asJson) {
        printJson(payload);
      } else {
        console.log(`✓ Rejected and removed: ${contact} (instance: ${name})`);
      }
      return payload;
    } else {
      fail(`Pending entry not found: ${contact} (instance: ${name})`);
    }
  }
}

declareCommandReturns(InstancesCommands, {
  create: commandEnvelopeReturnSchema,
  delete: commandEnvelopeReturnSchema,
  deleted: commandEnvelopeReturnSchema,
  disable: commandEnvelopeReturnSchema,
  disconnect: commandEnvelopeReturnSchema,
  enable: commandEnvelopeReturnSchema,
  get: commandEnvelopeReturnSchema,
  list: commandEnvelopeReturnSchema,
  restore: commandEnvelopeReturnSchema,
  set: commandEnvelopeReturnSchema,
  show: commandEnvelopeReturnSchema,
  status: commandEnvelopeReturnSchema,
  target: commandEnvelopeReturnSchema,
});

declareCommandReturns(RoutesCommands, {
  explain: routeExplainReturnSchema,
  list: routesListReturnSchema,
  show: routeShowReturnSchema,
});

declareCommandReturns(InstancesRoutesCommands, {
  add: commandEnvelopeReturnSchema,
  deleted: commandEnvelopeReturnSchema,
  list: commandEnvelopeReturnSchema,
  remove: commandEnvelopeReturnSchema,
  restore: commandEnvelopeReturnSchema,
  set: commandEnvelopeReturnSchema,
  show: commandEnvelopeReturnSchema,
});

declareCommandReturns(InstancesPendingCommands, {
  approve: commandEnvelopeReturnSchema,
  list: commandEnvelopeReturnSchema,
  reject: commandEnvelopeReturnSchema,
});

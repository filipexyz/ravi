/**
 * Router Configuration
 *
 * Provides high-level config operations on top of router-db.
 * Most operations are re-exported directly from router-db.ts.
 */

import { homedir } from "node:os";
import { existsSync, mkdirSync } from "node:fs";
import type { RouterConfig, AgentConfig, AgentUpdateInput } from "./types.js";
import { logger } from "../utils/logger.js";
import { ensureAgentInstructionFiles } from "../runtime/agent-instructions.js";
import { IGNORED_OMNI_INSTANCE_IDS_SETTING, parseIgnoredOmniInstanceIds } from "./omni-ignore.js";
import { readChannelAccountConfig } from "../channels/account-config.js";
import {
  dbListAgents,
  dbListRoutes,
  dbGetAgent,
  dbUpdateAgent,
  dbDeleteAgent,
  dbCreateAgent,
  dbSetAgentDebounce,
  dbSetAgentSpecMode,
  getDefaultAgentId,
  getDefaultDmScope,
  getRaviDir,
  dbListChannels,
  dbListInstances,
  dbGetSetting,
  type ChannelConfig,
  type InstanceConfig,
} from "./router-db.js";
// Namespace import: tests that mock router-db partially must still load this module.
import * as routerDb from "./router-db.js";

const log = logger.child("router:config");

// ============================================================================
// Re-exports from router-db.ts (no wrapper needed)
// ============================================================================

export {
  getRaviDir,
  dbGetAgent as getAgent,
  dbListAgents as getAllAgents,
  dbCreateAgent as createAgent,
  dbDeleteAgent as deleteAgent,
  // Spec mode
  dbSetAgentSpecMode as setAgentSpecMode,
};

// ============================================================================
// Functions with additional logic
// ============================================================================

/**
 * Fold the account config stored on channel lines (`defaults.account`) into the instance view the router reads.
 *
 * One account, one source: an account with no instance row (a native account) gets a view built from its line; an
 * account that also has an instance keeps the instance as the base, and the line overrides it key by key only while the
 * line is `active` (a `shadow` line observes and never decides). A line with no account config changes nothing, so
 * every existing account reads exactly as before.
 */
export function applyChannelAccountConfigs(
  instances: Record<string, InstanceConfig>,
  accountAgents: Record<string, string>,
  channels: ChannelConfig[],
): void {
  for (const channel of channels) {
    if (channel.deletedAt) continue;
    const account = readChannelAccountConfig(channel.defaults);
    if (!account) continue;
    const existing = instances[channel.name];
    if (existing) {
      if ((channel.mode ?? "active") !== "active") continue;
      instances[channel.name] = {
        ...existing,
        ...(account.agent ? { agent: account.agent } : {}),
        ...(account.dmPolicy ? { dmPolicy: account.dmPolicy } : {}),
        ...(account.groupPolicy ? { groupPolicy: account.groupPolicy } : {}),
        ...(account.dmScope ? { dmScope: account.dmScope } : {}),
        ...(account.contactIntakeMode ? { contactIntakeMode: account.contactIntakeMode } : {}),
      };
      if (account.agent) accountAgents[channel.name] = account.agent;
      continue;
    }
    instances[channel.name] = {
      name: channel.name,
      channel: channel.provider,
      ...(account.agent ? { agent: account.agent } : {}),
      dmPolicy: account.dmPolicy ?? "open",
      groupPolicy: account.groupPolicy ?? "open",
      contactIntakeMode: account.contactIntakeMode ?? "off",
      ...(account.dmScope ? { dmScope: account.dmScope } : {}),
      ...(channel.enabled === false ? { enabled: false } : {}),
      createdAt: channel.createdAt,
      updatedAt: channel.updatedAt,
    };
    if (account.agent) accountAgents[channel.name] = account.agent;
  }
}

/**
 * Load router configuration from SQLite
 */
export function loadRouterConfig(): RouterConfig {
  const agents = dbListAgents();
  const routes = dbListRoutes();
  const instanceList = dbListInstances();
  const channelList = dbListChannels();
  const ignoredOmniInstanceIds = parseIgnoredOmniInstanceIds(dbGetSetting(IGNORED_OMNI_INSTANCE_IDS_SETTING));

  // Build agents record
  const agentsRecord: Record<string, AgentConfig> = {};
  for (const agent of agents) {
    agentsRecord[agent.id] = agent;
  }

  // Build instances record
  const instancesRecord: Record<string, InstanceConfig> = {};
  for (const inst of instanceList) {
    instancesRecord[inst.name] = inst;
  }

  const channelsRecord: Record<string, ChannelConfig> = {};
  for (const channel of channelList) {
    channelsRecord[channel.name] = channel;
  }

  // Build account→agent and instanceId→account from instances table (primary)
  const accountAgents: Record<string, string> = {};
  const instanceToAccount: Record<string, string> = {};
  for (const inst of instanceList) {
    if (inst.agent) accountAgents[inst.name] = inst.agent;
    if (inst.instanceId) instanceToAccount[inst.instanceId] = inst.name;
  }
  applyChannelAccountConfigs(instancesRecord, accountAgents, channelList);

  const config: RouterConfig = {
    agents: agentsRecord,
    routes: routes.map((r) => ({
      pattern: r.pattern,
      accountId: r.accountId,
      agent: r.agent,
      dmScope: r.dmScope,
      session: r.session,
      priority: r.priority,
      policy: r.policy,
      ...(r.channel ? { channel: r.channel } : {}),
    })),
    defaultAgent: getDefaultAgentId(),
    defaultDmScope: getDefaultDmScope(),
    accountAgents,
    instanceToAccount,
    instances: instancesRecord,
    channels: channelsRecord,
    ignoredOmniInstanceIds,
  };

  log.debug("Loaded router config", {
    agents: Object.keys(config.agents),
    routes: config.routes.length,
    ignoredOmniInstanceIds: ignoredOmniInstanceIds.length,
  });

  return config;
}

/**
 * Update an existing agent (strips id from partial to prevent accidental change)
 */
export function updateAgent(id: string, partial: AgentUpdateInput): void {
  const { id: _ignoreId, ...updates } = partial;
  dbUpdateAgent(id, updates);
}

/**
 * Merge a defaults patch into an agent (per key, `null` removes a key) in one
 * write transaction. runtimePermissions is read-only here.
 */
export function patchAgentDefaults(id: string, patch: Record<string, unknown>): void {
  routerDb.dbPatchAgentDefaults(id, patch);
}

/**
 * Land a defaults object derived from an earlier read: only the keys that
 * differ from `base` are applied over the stored row, in one transaction.
 */
export function rebaseAgentDefaults(
  id: string,
  base: Record<string, unknown> | null | undefined,
  next: Record<string, unknown> | null | undefined,
): void {
  routerDb.dbRebaseAgentDefaults(id, base, next);
}

/**
 * Set debounce time for an agent (0 is converted to null = disable)
 */
export function setAgentDebounce(id: string, debounceMs: number | null): void {
  dbSetAgentDebounce(id, debounceMs === 0 ? null : debounceMs);
}

/**
 * Check if all agent directories exist
 */
export function checkAgentDirs(config: RouterConfig): string[] {
  const missing: string[] = [];

  for (const agent of Object.values(config.agents)) {
    const cwd = agent.cwd.replace("~", homedir());
    if (!existsSync(cwd)) {
      missing.push(cwd);
    }
  }

  return missing;
}

/**
 * Create missing agent directories
 */
export function ensureAgentDirs(config: RouterConfig): void {
  for (const agent of Object.values(config.agents)) {
    const cwd = agent.cwd.replace("~", homedir());
    mkdirSync(cwd, { recursive: true });
    ensureAgentInstructionFiles(cwd);
  }
}

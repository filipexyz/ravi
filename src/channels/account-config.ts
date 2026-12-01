/**
 * Account configuration that lives on a channel line.
 *
 * A native account has no instance row, so the default agent and the DM/group policies that an instance carries
 * live under `channels.defaults.account` instead. The router reads the two sources as one view
 * (`loadRouterConfig`), and the routes table was already keyed by account. This module knows no channel: it only
 * validates and patches a small object inside the line's `defaults`.
 */

import { ContactIntakeModeSchema, DmPolicySchema, DmScopeSchema, GroupPolicySchema } from "../router/router-db.js";

/** The property keys the CLI exposes (`ravi channels set <name> <key> <value>`). */
export const ACCOUNT_CONFIG_KEYS = ["agent", "dmPolicy", "groupPolicy", "dmScope", "contactIntakeMode"] as const;
export type AccountConfigKey = (typeof ACCOUNT_CONFIG_KEYS)[number];

/** Where the object sits inside the line's `defaults`. A sibling of the dispatcher flags, never merged with them. */
export const ACCOUNT_CONFIG_DEFAULTS_KEY = "account";

export interface ChannelAccountConfig {
  agent?: string;
  dmPolicy?: "open" | "pairing" | "closed";
  groupPolicy?: "open" | "allowlist" | "closed";
  dmScope?: "main" | "per-peer" | "per-channel-peer" | "per-account-channel-peer";
  contactIntakeMode?: "off" | "discovered" | "pending";
}

export function isAccountConfigKey(value: string): value is AccountConfigKey {
  return (ACCOUNT_CONFIG_KEYS as readonly string[]).includes(value);
}

/** Parse one value for one key; throws a plain Error with the valid values so the CLI can print it. */
export function parseAccountConfigValue(key: AccountConfigKey, value: string): string {
  const trimmed = value.trim();
  if (!trimmed) throw new Error(`${key} cannot be empty`);
  const schemas = {
    dmPolicy: DmPolicySchema,
    groupPolicy: GroupPolicySchema,
    dmScope: DmScopeSchema,
    contactIntakeMode: ContactIntakeModeSchema,
  } as const;
  if (key === "agent") return trimmed;
  const parsed = schemas[key].safeParse(trimmed);
  if (!parsed.success) throw new Error(`Invalid ${key}: ${trimmed}. Valid: ${schemas[key].options.join(", ")}`);
  return parsed.data;
}

/**
 * The account config stored in a line's `defaults`, or null when there is none. Unknown or invalid keys are dropped
 * rather than failing the whole router load: a bad value must never take the router config down.
 */
export function readChannelAccountConfig(
  defaults: Record<string, unknown> | null | undefined,
): ChannelAccountConfig | null {
  const raw = defaults?.[ACCOUNT_CONFIG_DEFAULTS_KEY];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const source = raw as Record<string, unknown>;
  const config: ChannelAccountConfig = {};
  if (typeof source.agent === "string" && source.agent.trim()) config.agent = source.agent.trim();
  const dmPolicy = DmPolicySchema.safeParse(source.dmPolicy);
  if (dmPolicy.success) config.dmPolicy = dmPolicy.data;
  const groupPolicy = GroupPolicySchema.safeParse(source.groupPolicy);
  if (groupPolicy.success) config.groupPolicy = groupPolicy.data;
  const dmScope = DmScopeSchema.safeParse(source.dmScope);
  if (dmScope.success) config.dmScope = dmScope.data;
  const intake = ContactIntakeModeSchema.safeParse(source.contactIntakeMode);
  if (intake.success) config.contactIntakeMode = intake.data;
  return Object.keys(config).length > 0 ? config : null;
}

/**
 * The `defaults` object after setting (or clearing, with `null`) one account key. Every other key of `defaults`
 * (the dispatcher flags) and every other account key stay as they are; an emptied account object is removed.
 */
export function patchChannelAccountDefaults(
  defaults: Record<string, unknown> | null | undefined,
  key: AccountConfigKey,
  value: string | null,
): Record<string, unknown> | null {
  const next: Record<string, unknown> = { ...(defaults ?? {}) };
  const current = next[ACCOUNT_CONFIG_DEFAULTS_KEY];
  const account: Record<string, unknown> =
    current && typeof current === "object" && !Array.isArray(current)
      ? { ...(current as Record<string, unknown>) }
      : {};
  if (value === null) delete account[key];
  else account[key] = parseAccountConfigValue(key, value);
  if (Object.keys(account).length > 0) next[ACCOUNT_CONFIG_DEFAULTS_KEY] = account;
  else delete next[ACCOUNT_CONFIG_DEFAULTS_KEY];
  return Object.keys(next).length > 0 ? next : null;
}

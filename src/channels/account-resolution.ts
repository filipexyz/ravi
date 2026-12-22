/**
 * Outbound account resolution for Omni instances and native channel accounts.
 *
 * Native Slack accounts created with `ravi channels create <name> --provider slack`
 * have no Omni instance UUID. Callers MUST distinguish `kind` and must not pass a
 * native account slug to Omni APIs.
 */

import { configStore } from "../config-store.js";
import type { ChannelConfig } from "../router/router-db.js";
import type { RouterConfig } from "../router/types.js";
import { canonicalChannelId } from "./capabilities.js";
import { isNativeOnlyProvider } from "./native-only.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const NO_INSTANCE_FOR_ACCOUNT = "No instance for account";

export type OutboundAccountConfig = Pick<RouterConfig, "channels" | "instances" | "instanceToAccount">;

export type OutboundAccountResolution =
  | {
      readonly kind: "omni";
      readonly accountId: string;
      readonly instanceId: string;
    }
  | {
      readonly kind: "native";
      readonly accountId: string;
      readonly instanceId: string;
      readonly provider: string;
      readonly channelName: string;
      readonly credentialConfigured: boolean;
      readonly channel: ChannelConfig;
    }
  | {
      readonly kind: "unresolved";
      readonly accountId: string;
      readonly reason: "empty" | "disabled" | "not_found";
    };

export function nativeAccountAliases(config: OutboundAccountConfig, accountId: string): string[] {
  const received = accountId.trim();
  if (!received) return [];

  const aliases = new Set<string>([received.toLowerCase()]);
  const mappedAccount = config.instanceToAccount?.[received]?.trim();
  if (mappedAccount) {
    aliases.add(mappedAccount.toLowerCase());
    const mappedInstanceId = config.instances?.[mappedAccount]?.instanceId?.trim();
    if (mappedInstanceId) aliases.add(mappedInstanceId.toLowerCase());
  }

  const namedInstance = config.instances?.[received];
  if (namedInstance?.instanceId?.trim()) aliases.add(namedInstance.instanceId.trim().toLowerCase());
  if (namedInstance?.name?.trim()) aliases.add(namedInstance.name.trim().toLowerCase());

  return [...aliases];
}

export function findNativeChannelAccount(
  channels: Record<string, ChannelConfig> | undefined,
  accountId: string,
  options: { provider?: string; aliases?: readonly string[]; activeOnly?: boolean } = {},
): ChannelConfig | undefined {
  const aliases = (options.aliases ?? [accountId.trim().toLowerCase()]).filter(Boolean);
  if (aliases.length === 0) return undefined;
  const provider = options.provider ? canonicalChannelId(options.provider) : undefined;

  return Object.values(channels ?? {}).find((channel) => {
    if (channel.enabled === false) return false;
    if (options.activeOnly && !isActiveChannelMode(channel)) return false;
    if (provider && canonicalChannelId(channel.provider) !== provider) return false;
    return [channel.name, channel.credentialConnection]
      .filter((value): value is string => Boolean(value?.trim()))
      .some((value) => aliases.includes(value.trim().toLowerCase()));
  });
}

export { isNativeOnlyProvider };

/** A row without `mode` predates the column and behaves as `active`; a native-only provider has no other mode. */
function isActiveChannelMode(channel: ChannelConfig): boolean {
  return isNativeOnlyProvider(channel.provider) || (channel.mode ?? "active") === "active";
}

/**
 * Who delivers an account: the one rule for "native or reference path".
 *
 * True when an enabled `channels` row of this provider names the account (or its alias) and is in `active` mode.
 * `shadow` and disabled rows do not own it, so the reference path (Omni) keeps delivering. Without an account id
 * (some automatic targets carry only the channel) it is true when any enabled `active` row of the provider exists.
 * This is the row rule only: a native-only provider (`isNativeOnlyProvider`) is delivered natively with or without a row.
 */
export function nativeOwnsAccount(
  config: OutboundAccountConfig,
  provider: string,
  accountId: string | undefined,
): boolean {
  const account = accountId?.trim() ?? "";
  if (!account) {
    const wanted = canonicalChannelId(provider);
    return Object.values(config.channels ?? {}).some(
      (channel) =>
        channel.enabled !== false && isActiveChannelMode(channel) && canonicalChannelId(channel.provider) === wanted,
    );
  }
  return (
    findNativeChannelAccount(config.channels, account, {
      provider,
      aliases: nativeAccountAliases(config, account),
      activeOnly: true,
    }) !== undefined
  );
}

/**
 * Who owns ONE inbound message: the same pure rule for the reference path (Omni) and the native driver, so across a
 * switch to `active` every message has exactly one owner (no loss, no double answer) and nothing is shared between the
 * two processes.
 *
 * The native channel owns a message when its row is `active` and the message was sent at or after the instant the mode
 * last changed (`modeSince`). A row without the stamp predates it ("since always"); a message without a trustworthy
 * instant counts as "now". Before the switch the message is the reference path's, after it the native channel's; the
 * native side only records an observation for the earlier ones (shadow).
 */
export function channelOwnsMessageAt(
  channel: ChannelConfig,
  messageAtMs: number | undefined,
  nowMs = Date.now(),
): boolean {
  if (!isActiveChannelMode(channel)) return false;
  if (isNativeOnlyProvider(channel.provider)) return true;
  const since = channel.modeSince;
  if (typeof since !== "number") return true;
  const at = typeof messageAtMs === "number" && Number.isFinite(messageAtMs) && messageAtMs > 0 ? messageAtMs : nowMs;
  return at >= since;
}

/**
 * `nativeOwnsAccount` for one inbound message (see `channelOwnsMessageAt`). Entry only: delivery still decides by
 * account (`nativeOwnsAccount`), because after the switch everything leaves through the native channel, which is paired
 * on the same number.
 */
export function nativeOwnsMessage(
  config: OutboundAccountConfig,
  provider: string,
  accountId: string | undefined,
  messageAtMs: number | undefined,
  nowMs = Date.now(),
): boolean {
  const account = accountId?.trim() ?? "";
  if (!account) return nativeOwnsAccount(config, provider, accountId);
  const channel = findNativeChannelAccount(config.channels, account, {
    provider,
    aliases: nativeAccountAliases(config, account),
    activeOnly: true,
  });
  return channel !== undefined && channelOwnsMessageAt(channel, messageAtMs, nowMs);
}

/**
 * The enabled native row of this provider that names the account (or its alias) and is in `shadow`, or undefined.
 * The reference path keeps delivering such an account; it only records what it saw for the shadow comparison.
 * `active` rows (and every row of a native-only provider, which is always active) are `nativeOwnsAccount`'s.
 */
export function nativeShadowChannel(
  config: OutboundAccountConfig,
  provider: string,
  accountId: string | undefined,
): ChannelConfig | undefined {
  const account = accountId?.trim() ?? "";
  if (!account) return undefined;
  const row = findNativeChannelAccount(config.channels, account, {
    provider,
    aliases: nativeAccountAliases(config, account),
  });
  return row && !isActiveChannelMode(row) ? row : undefined;
}

export function nativeChannelCredentialConfigured(
  config: OutboundAccountConfig,
  accountId: string,
  provider?: string,
): boolean {
  const channel = findNativeChannelAccount(config.channels, accountId, {
    provider,
    aliases: nativeAccountAliases(config, accountId),
  });
  return Boolean(channel?.credentialConnection?.trim());
}

export function resolveOutboundAccount(
  accountId: string | undefined,
  options: { channel?: string; config?: OutboundAccountConfig } = {},
): OutboundAccountResolution {
  const account = accountId?.trim() ?? "";
  if (!account) {
    return { kind: "unresolved", accountId: "", reason: "empty" };
  }

  const config = options.config ?? configStore.getConfig();
  const channelHint = options.channel ? canonicalChannelId(options.channel) : undefined;
  const omni = resolveOmniInstance(config, account);
  const aliases = nativeAccountAliases(config, account);

  // A native row in `active` mode owns the account, whatever the Omni side says (`nativeOwnsAccount`). A `shadow`
  // row, a disabled row or no row leaves the account to the reference path. Without a channel hint the provider that
  // may own it is the one of the Omni instance mapped to the account, so a same-named row of another provider (a
  // Slack channel called like a WhatsApp account) never takes it; an unmapped account may be owned by any provider.
  let owned: ChannelConfig | undefined;
  if (channelHint) {
    owned = findNativeChannelAccount(config.channels, account, { provider: channelHint, aliases, activeOnly: true });
  } else if (omni.instanceId || omni.disabled) {
    if (omni.channel) {
      owned = findNativeChannelAccount(config.channels, account, { provider: omni.channel, aliases, activeOnly: true });
    }
  } else {
    owned = findNativeChannelAccount(config.channels, account, { aliases, activeOnly: true });
  }
  if (owned) return nativeResolution(account, owned);

  if (omni.disabled) return { kind: "unresolved", accountId: account, reason: "disabled" };
  if (omni.instanceId) return { kind: "omni", accountId: account, instanceId: omni.instanceId };
  return { kind: "unresolved", accountId: account, reason: "not_found" };
}

function nativeResolution(
  accountId: string,
  channel: ChannelConfig,
): Extract<OutboundAccountResolution, { kind: "native" }> {
  return {
    kind: "native",
    accountId,
    instanceId: channel.name,
    provider: canonicalChannelId(channel.provider),
    channelName: channel.name,
    credentialConfigured: Boolean(channel.credentialConnection?.trim()),
    channel,
  };
}

function resolveOmniInstance(
  config: OutboundAccountConfig,
  accountName: string,
): { instanceId?: string; disabled?: boolean; channel?: string } {
  const channelOf = (name: string | undefined): string | undefined => {
    const channel = name ? config.instances?.[name]?.channel : undefined;
    return channel ? canonicalChannelId(channel) : undefined;
  };

  if (UUID_RE.test(accountName)) {
    const mappedAccount = config.instanceToAccount?.[accountName];
    if (mappedAccount && config.instances?.[mappedAccount]?.enabled === false) {
      return { disabled: true, ...optionalChannel(channelOf(mappedAccount)) };
    }
    return { instanceId: accountName, ...optionalChannel(channelOf(mappedAccount)) };
  }

  if (config.instances?.[accountName]?.enabled === false) {
    return { disabled: true, ...optionalChannel(channelOf(accountName)) };
  }

  for (const [uuid, name] of Object.entries(config.instanceToAccount ?? {})) {
    if (name === accountName) return { instanceId: uuid, ...optionalChannel(channelOf(name)) };
  }
  return {};
}

function optionalChannel(channel: string | undefined): { channel?: string } {
  return channel ? { channel } : {};
}

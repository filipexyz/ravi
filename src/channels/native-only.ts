/**
 * Which providers have no reference path, and the mode a new channel row of a provider starts in.
 *
 * A leaf module (it imports only `capabilities`) so the router database can use it without an import cycle.
 */

import { canonicalChannelId } from "./capabilities.js";

/**
 * Providers the reference path (Omni) does not deliver: the native channel is their only path, so there is no mode to
 * choose and they never leave it, with or without a `channels` row. Every other provider is delivered by Omni until a
 * native row for the account is `active` (`nativeOwnsAccount`).
 */
const NATIVE_ONLY_PROVIDERS = new Set(["slack"]);

export function isNativeOnlyProvider(provider: string | undefined): boolean {
  return NATIVE_ONLY_PROVIDERS.has(canonicalChannelId(provider));
}

/**
 * The mode a channel row starts in when the operator names none. A native-only provider is `active` (nothing else
 * delivers it). Any other provider starts in `shadow`: a row created by mistake must not take the account away from the
 * reference path, and the account becomes `active` only when the operator says so.
 */
export function defaultChannelModeFor(provider: string | undefined): "active" | "shadow" {
  return isNativeOnlyProvider(provider) ? "active" : "shadow";
}

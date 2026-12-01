import { CHANNEL_MODES, type ChannelConfig, type ChannelMode } from "../router/router-db.js";
import { isNativeOnlyProvider } from "./account-resolution.js";

export interface ChannelModeTransitionOptions {
  /** Operator override for a transition the rules would refuse (the shadow verdict rule). */
  readonly force?: boolean;
}

export function isChannelMode(value: string): value is ChannelMode {
  return (CHANNEL_MODES as readonly string[]).includes(value);
}

/** Parses an operator-provided mode, with the valid values in the error. */
export function parseChannelMode(value: string): ChannelMode {
  const normalized = value.trim().toLowerCase();
  if (!isChannelMode(normalized)) {
    throw new Error(`Invalid mode "${value}". Valid: ${CHANNEL_MODES.join(", ")}`);
  }
  return normalized;
}

export interface ChannelModeTransition {
  readonly name: string;
  /** The stored row, or `null` while the channel is being created. */
  readonly current: ChannelConfig | null;
  readonly to: ChannelMode;
}

/** The last shadow report of an account: it passed, it did not, or there is none yet. */
export type ShadowVerdict = "pass" | "fail" | "none";
export type ShadowVerdictLookup = (account: string) => ShadowVerdict;

let shadowVerdictLookup: ShadowVerdictLookup | undefined;

/**
 * The shadow report (`ravi channels shadow-report`) registers how to read an account's last verdict here. Until it does
 * there is no verdict to require, so a switch to `active` is not refused: the rule is a change of this module only.
 * Returns the previous lookup so a test can restore it.
 */
export function registerShadowVerdictLookup(lookup: ShadowVerdictLookup | undefined): ShadowVerdictLookup | undefined {
  const previous = shadowVerdictLookup;
  shadowVerdictLookup = lookup;
  return previous;
}

/**
 * The single place a mode change is checked before it is stored.
 *
 * Moving an account INTO `active` (from `shadow`, or creating it `active`) requires an approved shadow verdict, unless
 * the operator forces it. A native-only provider has no shadow, and an account already `active` is not moving.
 */
export function assertModeTransitionAllowed(
  transition: ChannelModeTransition,
  options: ChannelModeTransitionOptions = {},
): void {
  const to = parseChannelMode(transition.to);
  if (to !== "active" || options.force || !shadowVerdictLookup) return;
  const provider = transition.current?.provider;
  if (provider && isNativeOnlyProvider(provider)) return;
  const entering = !transition.current || (transition.current.mode ?? "active") !== "active";
  if (!entering) return;
  const verdict = shadowVerdictLookup(transition.name);
  if (verdict !== "pass") {
    throw new Error(
      `Cannot move "${transition.name}" to active: ${
        verdict === "fail" ? "the last shadow report did not pass" : "there is no shadow report yet"
      }. Run \`ravi channels shadow-report ${transition.name}\` until it passes, or force the switch.`,
    );
  }
}

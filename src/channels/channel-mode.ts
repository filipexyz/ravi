import { CHANNEL_MODES, type ChannelConfig, type ChannelMode } from "../router/router-db.js";
import { isNativeOnlyProvider } from "./account-resolution.js";
import { lastShadowVerdict } from "./shadow.js";

export interface ChannelModeTransitionOptions {
  /** Operator override for a transition the rules would refuse. No caller sets it today. */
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

/**
 * The single place a mode change is checked before it is stored.
 *
 * An account that is in `shadow` only becomes `active` after the last `ravi channels shadow-report` passed for it.
 * Not gated: going back to `shadow`; creating a row (the operator picks its mode); a row already `active`; and a
 * provider with no reference path (`isNativeOnlyProvider`), which has nothing to compare against.
 */
export function assertModeTransitionAllowed(
  transition: ChannelModeTransition,
  options: ChannelModeTransitionOptions = {},
): void {
  parseChannelMode(transition.to);
  if (options.force) return;
  const { current, to } = transition;
  if (to !== "active" || !current || (current.mode ?? "active") === "active") return;
  if (isNativeOnlyProvider(current.provider)) return;
  const verdict = lastShadowVerdict(transition.name);
  if (!verdict) {
    throw new Error(
      `Channel ${transition.name} has no shadow verdict yet. Run: ravi channels shadow-report ${transition.name}`,
    );
  }
  if (!verdict.passed) {
    throw new Error(
      `The last shadow verdict of ${transition.name} (${new Date(verdict.generatedAt).toISOString()}) did not pass. ` +
        `Run ravi channels shadow-report ${transition.name} until it passes.`,
    );
  }
}

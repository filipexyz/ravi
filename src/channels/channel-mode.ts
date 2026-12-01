import { CHANNEL_MODES, type ChannelConfig, type ChannelMode } from "../router/router-db.js";

export interface ChannelModeTransitionOptions {
  /** Operator override for a transition the rules would refuse. No rule uses it yet. */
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
 * Today every transition between the two modes is allowed. The rule "an account only becomes `active` after an
 * approved shadow verdict, unless the operator forces it" belongs here, and it comes with the shadow report, not with
 * the mode column; adding it is a change to this function only.
 */
export function assertModeTransitionAllowed(
  transition: ChannelModeTransition,
  _options: ChannelModeTransitionOptions = {},
): void {
  parseChannelMode(transition.to);
}

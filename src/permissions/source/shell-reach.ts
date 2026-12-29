import type { ContextCapability } from "../../router/router-db.js";
import { canWithCapabilities } from "../capability-snapshot.js";

/**
 * Whether a set of granted capabilities reaches the shell tool (`use:tool:Bash`): the exact tool, a wildcard or a tool
 * group holding it, read by the same matcher a turn is checked with. The grant guards (`shellGrantReasons` in
 * permissions/break-glass) ask this; it decides nothing else.
 */
export function capabilitiesReachShell(capabilities: readonly ContextCapability[]): boolean {
  return canWithCapabilities([...capabilities], "use", "tool", "Bash");
}

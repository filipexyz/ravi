/**
 * Which gateway commands the Console may run under the owner's control credential: a closed allowlist, one entry per
 * command of the registry (`classification.json`). A command missing from it is refused at runtime and fails the test
 * that enumerates the registry, so a new command is never eligible until someone classifies it.
 *
 * This first slice is read-only: every command that writes is refused (`write`); writing comes back in its own slice, where
 * every effect the Console starts runs as the Console member, with that member's power, never the owner's.
 *
 * Refused by design (the reason is recorded per command):
 * - `write`: changes state (every `mutate` command);
 * - `authority`: grants or changes who may do what (permissions, tags, owner, invites, agent and contact authority, page
 *   and data sharing, the bridge and this switch);
 * - `credential`: lists, returns or derives a key or secret (contexts, credentials, runtime, cloud, connectors, channel
 *   instances, device pairing);
 * - `host-execution`: runs arbitrary commands or code on the host, or drives the daemon's lifecycle;
 * - `generic-dispatch`: runs another command named in its input (`tools invoke`), which would bypass this list;
 * - `agent-turn`: makes an agent act now or later (send, ask, dispatch, schedule): the agent's own powers would act for the
 *   Console, and a scheduled turn would outlive `off`;
 * - `not-available`: Console-only conversation routes and commands without access metadata.
 * Shell cron jobs and shell triggers stay refused for the Console by their own rule (owner must act as the operator).
 */
import type { CommandRegistryEntry } from "../cli/registry-snapshot.js";
import classification from "./classification.json" with { type: "json" };

export type ConsoleControlRefusal =
  | "authority"
  | "credential"
  | "host-execution"
  | "generic-dispatch"
  | "agent-turn"
  | "write"
  | "not-available"
  | "unclassified";

const TABLE = classification as Readonly<Record<string, string>>;

/** The classification of every gateway command, by full name: `allow` or `refuse:<reason>`. */
export function consoleControlClassification(): Readonly<Record<string, string>> {
  return TABLE;
}

/** Why the Console may not run this command under control, or null when the allowlist admits it. */
export function consoleControlRefusal(
  cmd: Pick<CommandRegistryEntry, "fullName" | "scope" | "cliOnly" | "access">,
): ConsoleControlRefusal | null {
  if (cmd.cliOnly || cmd.scope === "superadmin" || !cmd.access) return "not-available";
  const entry = TABLE[cmd.fullName];
  if (entry === undefined) return "unclassified";
  if (entry === "allow") return null;
  const reason = entry.slice("refuse:".length) as ConsoleControlRefusal;
  return reason || "not-available";
}

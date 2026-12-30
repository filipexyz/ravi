/**
 * Which gateway commands the Console may run under the owner's control credential. One rule for every consumer: the
 * relay admits a call by it, and the Console's catalog (slice 2) lists commands by it.
 *
 * "Total" in this first slice is every Ravi command except two classes, which stay with the owner at the host terminal
 * until the owner decides otherwise:
 * - granting authority that outlives `off`: permissions, permission tags, contact authority, owner codes, runtime
 *   contexts and stored keys, model and connector credentials, the bridge and this switch;
 * - arbitrary execution on the host: `jobs run` (any command as the daemon's user) and the daemon's own lifecycle
 *   (only `daemon status` and `daemon logs` pass).
 * Shell cron jobs and shell triggers already refuse any owner that is not the operator, the Console included.
 */
import type { CommandRegistryEntry } from "../cli/registry-snapshot.js";

/** Resources whose writes grant or keep authority. Reads of them stay available. */
const AUTHORITY_RESOURCES = new Set([
  "permissions",
  "tags",
  "tag-rules",
  "owner",
  "context",
  "context.credentials",
  "runtime.credentials",
  "credentials.connections",
  "bridge",
  "console",
]);
/** Contact writes that change who may talk to which agent, or who a contact is. */
const CONTACT_AUTHORITY_ACTIONS = new Set([
  "allow",
  "approve",
  "block",
  "link",
  "link-agent",
  "merge",
  "set",
  "tag",
  "untag",
  "unlink",
  "unlink-agent",
]);
const HOST_EXECUTION = new Set(["jobs.run"]);
const DAEMON_READS = new Set(["daemon.status", "daemon.logs"]);

export type ConsoleControlRefusal = "authority" | "host-execution" | "not-available";

/** Why the Console may not run this command under control, or null when it may. */
export function consoleControlRefusal(
  cmd: Pick<CommandRegistryEntry, "fullName" | "groupPath" | "scope" | "cliOnly" | "access">,
): ConsoleControlRefusal | null {
  if (cmd.cliOnly || cmd.scope === "superadmin" || !cmd.access) return "not-available";
  const root = cmd.groupPath.split(".")[0];
  if (root === "bridge" || root === "console") return "authority";
  if (root === "daemon") return DAEMON_READS.has(cmd.fullName) ? null : "host-execution";
  if (HOST_EXECUTION.has(cmd.fullName)) return "host-execution";
  if (cmd.access.kind !== "mutate") return null;
  if (AUTHORITY_RESOURCES.has(cmd.access.resource)) return "authority";
  if (cmd.access.resource === "contacts" && CONTACT_AUTHORITY_ACTIONS.has(cmd.access.action)) return "authority";
  return null;
}

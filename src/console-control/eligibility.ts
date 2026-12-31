/**
 * Which gateway commands the Console may run under the owner's control credential: a short list written by hand.
 *
 * Everything not on it is refused, including every command added later: nothing becomes eligible by default. Each entry
 * is a read whose answer comes from the router database only, and is covered by an effect test through the real gateway
 * under the control key (`effects.test.ts`): no row of the database changes, no file of the state directory changes,
 * no secret seeded in the state appears in the answer, and the only event is the command's own audit, which no trigger
 * turns into agent work.
 *
 * Left off on purpose, and why (the full reasoning is in the spec):
 * - `daemon status`, `channels status`: they run `pm2` on the host and read its process list and environment;
 * - `agents show`: a library reference makes it read a remote catalog;
 * - `sessions info`: it returns adapter definitions, including configured environment values;
 * - `cron list|show`, `triggers list|show`: they return stored messages and shell commands verbatim;
 * - `instances list|show`: channel instance configuration;
 * - `tasks list`, `decisions list`: the first task read of a process can run the task schema migrations, which write
 *   (backfilled columns, inserted links); a read with an effect is off. They come back in a slice of their own, with
 *   the task schema prepared at boot and a read that refuses, without writing, when it is not;
 * - everything that writes, reads host files, reads a provider transcript, fetches, or returns a link or code that
 *   grants access.
 * Writing comes back in its own slice, where every effect the Console starts runs as the Console member, with that
 * member's power, never the owner's.
 */
import type { CommandRegistryEntry } from "../cli/registry-snapshot.js";

/**
 * The gateway commands the Console may run under control, with what it may send and get back (`reads.ts` applies it).
 * Nothing else: the list is the keys of this record.
 */
export type ConsoleRead = {
  /** The gateway path the Console calls. */
  path: string;
  /** Body keys the Console may send (option and argument names of the command). */
  input: readonly string[];
  /** Where the list sits in the command's answer, and where its total sits. */
  list: string;
  total: string;
  /** Item fields that come back, as dotted paths to scalar values. */
  fields: readonly string[];
};

export const CONSOLE_CONTROL_READS: Readonly<Record<string, ConsoleRead>> = Object.freeze({
  "agents.list": {
    path: "/api/v1/agents/list",
    input: ["limit", "offset", "tag"],
    list: "items",
    total: "total",
    fields: ["id", "isDefault", "effectiveProvider", "providerSource", "effectiveModel", "modelSource"],
  },
  "chats.list": {
    path: "/api/v1/chats/list",
    input: ["limit", "offset", "agent", "type", "channel", "instance"],
    list: "items",
    total: "total",
    fields: [
      "chat.id",
      "chat.chatType",
      "chat.channel",
      "chat.instanceId",
      "chat.firstSeenAt",
      "chat.lastSeenAt",
      "chat.createdAt",
      "chat.updatedAt",
      "messageCount",
      "participantCount",
      "lastMessage.id",
      "lastMessage.messageType",
      "lastMessage.actorType",
      "lastMessage.providerTimestamp",
      "lastMessage.ingestedAt",
    ],
  },
  "routes.list": {
    path: "/api/v1/routes/list",
    input: ["name", "limit", "offset", "tag"],
    list: "items",
    total: "total",
    fields: ["id", "pattern", "accountId", "agent", "channel", "priority", "dmScope"],
  },
  "sessions.list": {
    path: "/api/v1/sessions/list",
    input: ["limit", "offset", "tag", "ephemeral", "agent"],
    list: "items",
    total: "total",
    fields: [
      "sessionKey",
      "name",
      "agentId",
      "chatType",
      "channel",
      "accountId",
      "ephemeral",
      "expiresAt",
      "createdAt",
      "updatedAt",
      "effectiveProvider",
      "effectiveModel",
      "tokenTotal",
    ],
  },
});

/** The gateway commands, by full name, the Console may run under control. Nothing else. */
export const CONSOLE_CONTROL_ALLOWLIST: readonly string[] = Object.freeze(Object.keys(CONSOLE_CONTROL_READS));

const ALLOWED: ReadonlySet<string> = new Set(CONSOLE_CONTROL_ALLOWLIST);

export type ConsoleControlRefusal = "not-allowed" | "not-available";

/** Why the Console may not run this command under control, or null when the list admits it. */
export function consoleControlRefusal(
  cmd: Pick<CommandRegistryEntry, "fullName" | "scope" | "cliOnly" | "access">,
): ConsoleControlRefusal | null {
  if (cmd.cliOnly || cmd.scope === "superadmin" || !cmd.access) return "not-available";
  // On the list and still a read: a listed command that becomes a write is refused until someone looks at it again.
  return ALLOWED.has(cmd.fullName) && cmd.access.kind === "read" ? null : "not-allowed";
}

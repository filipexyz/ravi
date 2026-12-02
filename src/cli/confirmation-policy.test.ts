import "reflect-metadata";
import { describe, expect, it } from "bun:test";

import { getRegistry } from "./registry-snapshot.js";

// Commands that keep --execute only as an ignored compatibility flag. They
// execute immediately on purpose and must not declare a confirmation brake.
const COMPAT_NOOP_EXECUTE = new Set(["pages.ship"]);

function executeOption(command: ReturnType<typeof getRegistry>["commands"][number]) {
  return command.options.find((option) => option.name === "execute" || option.flags.includes("--execute"));
}

// A command whose name is a write verb changes state: it must be declared a mutation, so a result that
// misses its declared shape after the effect is drift telemetry, never RETURN_SHAPE_ERROR that a caller
// retries into a second effect (error inventory E3, 02/12/2026). These are reads despite the verb.
// Verbs that change state. The second group comes from the first word of every mutation in the registry
// on 02/12, minus nouns and words that also start reads ("list", "show", "status", "export", "resolve",
// "preview", "test"); a closed list still misses a verb nobody uses yet.
const WRITE_VERB = new RegExp(
  `^(?:${[
    "create|add|set|update|delete|remove|rm|send|publish|start|stop|restart|close|open|approve|deny|grant|revoke|reset",
    "enable|disable|link|unlink|merge|move|rename|archive|ship|share|edit|post|reply|attach|detach|tag|untag|block",
    "unblock|claim|request|answer|execute|run|kill|fire|import|install|uninstall|upgrade",
    "ack|activate|allow|ask|assign|authorize|backfill|bind|cancel|cleanup|clear|clone|complete|configure|confirm",
    "connect|decide|demote|deploy|disconnect|dispatch|emit|ensure|exec|extend|fail|finalize|finish|follow|forget",
    "fork|generate|inform|init|interrupt|invoke|join|leave|login|logout|mark|mute|observe|pair|pause|pin|promote",
    "propose|prune|pull|purge|push|raise|recompute|refresh|register|reject|remember|renew|replay|rerun|respond",
    "restore|resume|retry|rollback|scaffold|silence|skip|snooze|steer|subscribe|supersede|sync|terminate|topup",
    "trust|unarchive|unbind|undo|unmute|unobserve|unpin|unset|unshare|unsubscribe|untrust",
  ].join("|")})\\b`,
);
// Keyed by `fullName`, not by the command's own name: the same name in another group is not exempt.
const READS_NAMED_LIKE_WRITES = new Map<string, string>([
  ["crm.pipeline.policy.send-window-check", "checks whether a send window is open; sends nothing"],
  ["permissions.request-status", "reads the state of a pending request"],
  ["commands.run", "renders a #command prompt as a preview; runs nothing"],
  ["sessions.conversations.open", "reads one conversation of a session"],
]);

describe("global confirmation policy metadata", () => {
  const commands = getRegistry().commands;

  it("declares every command named with a write verb as a mutation", () => {
    const invalid = commands
      .filter((command) => command.returns !== undefined && WRITE_VERB.test(command.command))
      .filter((command) => command.access?.kind !== "mutate" && !READS_NAMED_LIKE_WRITES.has(command.fullName))
      .map((command) => ({ command: command.fullName, kind: command.access?.kind ?? null }));
    expect(invalid).toEqual([]);
    // The reviewed reads still exist and are still reads; a stale entry would hide a new mutation.
    for (const fullName of READS_NAMED_LIKE_WRITES.keys()) {
      const command = commands.find((candidate) => candidate.fullName === fullName);
      expect(command?.access?.kind).toBe("read");
    }
  });

  it("authorizes every command exposing --execute as a mutation", () => {
    const invalid = commands
      .filter((command) => executeOption(command))
      .filter((command) => {
        const access = command.access;
        return access === undefined || access.kind !== "mutate";
      })
      .map((command) => ({
        command: command.fullName,
        kind: command.access?.kind ?? null,
        risk: command.access?.risk ?? null,
      }));

    expect(invalid).toEqual([]);
  });

  it("keeps --execute as the final declared command option", () => {
    const invalid = commands
      .map((command) => ({ command, execute: executeOption(command) }))
      .filter(({ execute }) => execute !== undefined)
      .filter(({ command, execute }) => execute?.index !== Math.max(...command.options.map((option) => option.index)))
      .map(({ command }) => command.fullName);

    expect(invalid).toEqual([]);
  });

  it("backs every confirmation declaration with an executable mutation brake", () => {
    const invalid = commands
      .filter((command) => command.access?.requiresConfirmation === true)
      .filter((command) => command.access?.kind !== "mutate" || executeOption(command) === undefined)
      .map((command) => command.fullName);

    expect(invalid).toEqual([]);
  });

  it("declares every executable mutation brake in confirmation metadata", () => {
    const invalid = commands
      .filter((command) => executeOption(command) !== undefined)
      .filter((command) => !COMPAT_NOOP_EXECUTE.has(command.fullName))
      .filter((command) => command.access?.kind !== "mutate" || command.access.requiresConfirmation !== true)
      .map((command) => ({
        command: command.fullName,
        kind: command.access?.kind ?? null,
        risk: command.access?.risk ?? null,
        requiresConfirmation: command.access?.requiresConfirmation ?? null,
      }));

    expect(invalid).toEqual([]);
  });

  it("requires every braked command to reference its --execute flag", () => {
    // A command can declare the brake, expose --execute, and still ignore it --
    // `void execute;`. That is how `pages ship` created 29 real releases without
    // ever being asked to confirm. Metadata alone cannot catch it, so read the
    // implementation: the body must mention `execute` somewhere other than a
    // no-op reference.
    const offenders: string[] = [];

    for (const command of commands.filter((candidate) => candidate.access?.requiresConfirmation === true)) {
      if (executeOption(command) === undefined) continue;

      const prototype = (command.cls as unknown as { prototype?: Record<string, unknown> }).prototype;
      const method = prototype?.[command.method];
      if (typeof method !== "function") {
        offenders.push(`${command.fullName} (unreadable body)`);
        continue;
      }

      const source = method.toString();
      const body = source.slice(Math.max(source.indexOf("{"), 0)).replace(/void\s+execute\s*;/g, "");
      if (!/\bexecute\b/.test(body)) {
        offenders.push(`${command.fullName} (method ${command.method})`);
      }
    }

    expect(offenders).toEqual([]);
  });

  it("keeps compatibility --execute flags unbraked", () => {
    for (const fullName of COMPAT_NOOP_EXECUTE) {
      const command = commands.find((candidate) => candidate.fullName === fullName);

      expect(command, fullName).toBeDefined();
      expect(command?.access?.kind, fullName).toBe("mutate");
      expect(command?.access?.requiresConfirmation, fullName).not.toBe(true);
    }
  });

  it("keeps authority-reduction and containment operations immediate", () => {
    for (const fullName of ["context.revoke", "whatsapp.group.demote"]) {
      const command = commands.find((candidate) => candidate.fullName === fullName);

      expect(command, fullName).toBeDefined();
      expect(command?.access?.kind, fullName).toBe("mutate");
      expect(command?.access?.requiresConfirmation, fullName).not.toBe(true);
      expect(command && executeOption(command), fullName).toBeUndefined();
    }
  });
});

describe("sessions report options", () => {
  it("has no variadic option, which would swallow the positional message written after it", () => {
    const report = getRegistry().commands.find((command) => command.fullName === "sessions.report");
    expect(report?.options.map((option) => option.flags)).toContain("--options <choices>");
    expect(report?.options.filter((option) => option.flags.includes("...>"))).toEqual([]);
  });
});

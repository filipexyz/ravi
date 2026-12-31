import "reflect-metadata";
import { expect, test } from "bun:test";
import * as allCommands from "../cli/commands/index.js";
import { buildRegistry } from "../cli/registry-snapshot.js";
import { buildRouteTable } from "../sdk/gateway/route-table.js";
import { CONSOLE_CONTROL_ALLOWLIST, consoleControlRefusal } from "./eligibility.js";

const table = buildRouteTable(buildRegistry(Object.values(allCommands) as Array<new () => object>));
const commands = [...table.byPath.values()];

test("the Console runs exactly the short list, and every entry is a read on the gateway", () => {
  const allowed = commands.filter((cmd) => consoleControlRefusal(cmd) === null).map((cmd) => cmd.fullName);
  expect(allowed.sort()).toEqual([...CONSOLE_CONTROL_ALLOWLIST].sort());
  expect(CONSOLE_CONTROL_ALLOWLIST).toEqual(["agents.list", "chats.list", "routes.list", "sessions.list"]);
  for (const name of CONSOLE_CONTROL_ALLOWLIST) {
    const cmd = commands.find((entry) => entry.fullName === name);
    expect([name, cmd?.access?.kind, cmd?.cliOnly ?? false, cmd?.scope]).toEqual([name, "read", false, cmd?.scope]);
    expect([name, cmd?.scope === "superadmin"]).toEqual([name, false]);
  }
});

test("everything off the list is refused, a new command included, and the reviewed reads stay off", () => {
  // A command nobody has looked at is refused by default.
  expect(
    consoleControlRefusal({ fullName: "brand.new", scope: "open", cliOnly: false, access: { kind: "read" } as never }),
  ).toBe("not-allowed");
  // A listed name that stops being a read is refused too.
  expect(
    consoleControlRefusal({
      fullName: "sessions.list",
      scope: "open",
      cliOnly: false,
      access: { kind: "mutate" } as never,
    }),
  ).toBe("not-allowed");
  // Reads the reviews or the main kept off, each for its reason in eligibility.ts.
  for (const name of [
    "daemon.status",
    "channels.status",
    "agents.show",
    "agents.debug",
    "sessions.info",
    "sessions.read",
    "sessions.recap",
    "cron.list",
    "cron.show",
    "triggers.list",
    "instances.list",
    "inbox.read",
    "whatsapp.group.invite",
    "apps.search",
    "skills.list",
    "skills.show",
    "specs.get",
    "commands.show",
    "prox.calls.profiles.list",
    "context.credentials.list",
    "tools.invoke",
    // The first task read of a process can run the task schema migrations: a read with an effect.
    "tasks.list",
    "tasks.show",
    "decisions.list",
    "decisions.show",
  ]) {
    const cmd = commands.find((entry) => entry.fullName === name);
    expect([name, cmd ? consoleControlRefusal(cmd) : "absent"]).toEqual([name, cmd ? "not-allowed" : "absent"]);
  }
  // Nothing outside the list is admitted.
  expect(commands.filter((cmd) => consoleControlRefusal(cmd) === null).length).toBe(CONSOLE_CONTROL_ALLOWLIST.length);
});

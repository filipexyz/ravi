import "reflect-metadata";
import { expect, test } from "bun:test";
import * as allCommands from "../cli/commands/index.js";
import { buildRegistry } from "../cli/registry-snapshot.js";
import { buildRouteTable } from "../sdk/gateway/route-table.js";
import { consoleControlClassification, consoleControlRefusal } from "./eligibility.js";

const table = buildRouteTable(buildRegistry(Object.values(allCommands) as Array<new () => object>));
const commands = [...table.byPath.values()];
const classification = consoleControlClassification();

test("every gateway command is classified for Console control, and only gateway commands are", () => {
  const names = commands.map((cmd) => cmd.fullName).sort();
  // A new command lands here first: add it to classification.json as "allow" or "refuse:<reason>".
  expect(names.filter((name) => classification[name] === undefined)).toEqual([]);
  expect(Object.keys(classification).filter((name) => !names.includes(name))).toEqual([]);
  expect(
    Object.entries(classification).filter(
      ([, value]) =>
        value !== "allow" &&
        ![
          "authority",
          "credential",
          "host-execution",
          "generic-dispatch",
          "agent-turn",
          "write",
          "not-demonstrated",
          "not-available",
        ].includes(value.slice("refuse:".length)),
    ),
  ).toEqual([]);
});

test("nothing that grants authority, returns keys, runs another command or runs on the host is allowed", () => {
  const allowed = commands.filter((cmd) => consoleControlRefusal(cmd) === null).map((cmd) => cmd.fullName);
  const forbiddenRoots = [
    "access",
    "bridge",
    "bridges",
    "cloud",
    "connectors",
    "context",
    "credentials",
    "db",
    "hooks",
    "identity",
    "instances",
    "invites",
    "jobs",
    "mcp",
    "owner",
    "permissions",
    "runtime",
    "sdk",
    "self",
    "settings",
    "tag-rules",
    "tags",
    "tools",
  ];
  expect(allowed.filter((name) => forbiddenRoots.includes(name.split(".")[0]!))).toEqual([]);
  for (const name of [
    "agents.permissions",
    "agents.create",
    "apps.run",
    "contacts.allow",
    "contacts.link",
    "cron.run",
    "cron.add",
    "sessions.send",
    "sessions.ask",
    "sessions.execute",
    "tasks.dispatch",
    "tasks.create",
    "daemon.logs",
    "contacts.add",
    "settings.set",
    "skills.grant",
    "instances.pending.approve",
    "runtime.env.set",
    "apps.import-cli",
    "workflows.runs.task-create",
    "tasks.comment",
    "tasks.deps.rm",
    "work-objects.action",
    "agents.set",
    // Reads that return a bearer secret or a link that admits its holder (security review of 412fa23).
    "whatsapp.group.invite",
    "whatsapp.group.info",
    "agents.debug",
    "agenda.show",
    "meetings.read",
    "calendars.events.read",
    "pages.published",
    // A read that marks items seen writes.
    "inbox.read",
    "triggers.test",
    "daemon.restart",
    "pages.share",
    "bases.views.share",
    "voice.devices.pair",
  ])
    expect([name, allowed.includes(name)]).toEqual([name, false]);
  // Every allowed command is a decorated, non-superadmin gateway command.
  expect(
    commands.filter((cmd) => allowed.includes(cmd.fullName) && (!cmd.access || cmd.scope === "superadmin")),
  ).toEqual([]);
});

test("this slice is read-only: no allowed command writes", () => {
  const writes = commands
    .filter((cmd) => consoleControlRefusal(cmd) === null && cmd.access?.kind !== "read")
    .map((cmd) => cmd.fullName);
  expect(writes).toEqual([]);
  // The allowed set is exactly the reads proved by the effect test (relay.test.ts).
  expect(
    commands
      .filter((cmd) => consoleControlRefusal(cmd) === null)
      .map((cmd) => cmd.fullName)
      .sort(),
  ).toEqual([
    "agents.list",
    "chats.list",
    "cron.list",
    "decisions.list",
    "sessions.list",
    "tasks.list",
    "triggers.list",
  ]);
});

test("the Console's read list is exactly the installation's allowed commands", async () => {
  const { readFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const consoleList = JSON.parse(
    readFileSync(
      join(import.meta.dir, "../../apps/console/src/server/console/installation-gateway-reads.json"),
      "utf8",
    ),
  ) as string[];
  const allowedPaths = [...table.byPath.entries()]
    .filter(([, cmd]) => consoleControlRefusal(cmd) === null)
    .map(([path]) => path)
    .sort();
  // Regenerate apps/console/src/server/console/installation-gateway-reads.json when classification.json changes.
  expect(consoleList).toEqual(allowedPaths);
});

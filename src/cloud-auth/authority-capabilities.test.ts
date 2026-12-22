import { describe, expect, test } from "bun:test";

import { listCliCommandAccessCandidates } from "../cli/command-access.js";
import { getRegistry } from "../cli/registry-snapshot.js";
import { canWithCapabilities } from "../permissions/capability-snapshot.js";
import {
  ADMIN_ONLY_GROUPS,
  CONCRETE_ONLY_COMMANDS,
  RAVI_ACTION_CAPABILITIES,
  RAVI_ACTION_GROUPS,
  RAVI_ACTIONS,
  ROOT_COMMAND_GROUPS,
  capabilitiesForActions,
} from "./authority-capabilities.js";

/** The names the command gate checks: the group's segments joined by `_` (see `cli/registry.ts`). */
function registryGroups(): string[] {
  return getRegistry().groups.map((group) => group.segments.join("_"));
}

describe("the map from Ravi actions to capabilities", () => {
  test("covers every action the Console knows", () => {
    expect(Object.keys(RAVI_ACTION_CAPABILITIES).sort()).toEqual([...RAVI_ACTIONS].sort());
  });

  test("every group it names exists in the command registry, under the name the gate checks", () => {
    const known = new Set([...registryGroups(), ...ROOT_COMMAND_GROUPS]);
    const named = [...Object.values(RAVI_ACTION_GROUPS).flat(), ...ADMIN_ONLY_GROUPS];
    expect(named.filter((group) => !known.has(group))).toEqual([]);
  });

  test("every group of the registry is in exactly one action, or declared admin-only", () => {
    const placements = new Map<string, string[]>();
    for (const [action, groups] of Object.entries(RAVI_ACTION_GROUPS)) {
      for (const group of groups) placements.set(group, [...(placements.get(group) ?? []), action]);
    }
    for (const group of ADMIN_ONLY_GROUPS) placements.set(group, [...(placements.get(group) ?? []), "admin-only"]);
    expect(registryGroups().filter((group) => !placements.has(group))).toEqual([]);
    expect([...placements].filter(([, where]) => where.length > 1)).toEqual([]);
  });

  test("every command an action opens passes both gates with that action, or is declared concrete-only", () => {
    const actionOf = new Map<string, string>();
    for (const [action, groups] of Object.entries(RAVI_ACTION_GROUPS)) {
      for (const group of groups) actionOf.set(group, action);
    }
    const refused: string[] = [];
    const concrete: string[] = [];
    for (const command of getRegistry().commands) {
      const group = command.groupSegments.join("_");
      const action = actionOf.get(group);
      if (!action) continue;
      const capabilities = capabilitiesForActions([action]);
      const can = (permission: string, objectType: string, objectId: string) =>
        canWithCapabilities(capabilities, permission, objectType, objectId);
      // The scope gate (`permissions/scope.ts`), by the command's scope.
      const scopePasses =
        command.scope === "resource"
          ? true
          : command.scope === "writeContacts"
            ? can("write_contacts", "system", "*")
            : command.scope === "superadmin"
              ? can("admin", "system", "*")
              : can("execute", "group", group) || can("execute", "group", `${group}_${command.command}`);
      // The command access gate (`cli/command-access.ts`), through its own candidates.
      const accessPasses =
        !command.access ||
        listCliCommandAccessCandidates({ group, command: command.command, access: command.access, source: "cli" }).some(
          (candidate) => can(candidate.permission, candidate.objectType, candidate.objectId),
        );
      const name = `${group}_${command.command}`;
      if (command.access?.requireConcreteResource) concrete.push(name);
      else if (!scopePasses || !accessPasses) refused.push(`${action} ${name}`);
    }
    expect(refused).toEqual([]);
    expect(concrete.sort()).toEqual([...CONCRETE_ONLY_COMMANDS].sort());
  });

  test("ravi.exec makes the agent act, with no system admin, no arbitrary command and no management", () => {
    const exec = capabilitiesForActions(["ravi.exec"]);
    expect(canWithCapabilities(exec, "use", "tool", "Bash")).toBe(true);
    expect(canWithCapabilities(exec, "execute", "group", "sessions")).toBe(true);
    expect(canWithCapabilities(exec, "execute", "group", "bases_rows")).toBe(true);
    expect(canWithCapabilities(exec, "admin", "system", "*")).toBe(false);
    expect(canWithCapabilities(exec, "execute", "executable", "git")).toBe(false);
    expect(canWithCapabilities(exec, "execute", "group", "agents")).toBe(false);
    expect(canWithCapabilities(exec, "mutate", "cron", "add")).toBe(false);
    expect(canWithCapabilities(exec, "write_contacts", "system", "*")).toBe(false);
  });

  test("ravi.exec stays small: reaching people outside a turn and paid agent runs belong to management actions", () => {
    const exec = capabilitiesForActions(["ravi.exec"]);
    const channels = capabilitiesForActions(["ravi.channels.manage"]);
    const agents = capabilitiesForActions(["ravi.agents.manage"]);
    for (const group of ["mail_outbox", "media", "pages_password"]) {
      expect(canWithCapabilities(exec, "execute", "group", group)).toBe(false);
      expect(canWithCapabilities(channels, "execute", "group", group)).toBe(true);
    }
    for (const group of ["cloud_agents", "cloud_runs", "devin_sessions"]) {
      expect(canWithCapabilities(exec, "execute", "group", group)).toBe(false);
      expect(canWithCapabilities(agents, "execute", "group", group)).toBe(true);
    }
  });

  test("only ravi.admin holds system admin and arbitrary commands", () => {
    for (const action of RAVI_ACTIONS.filter((name) => name !== "ravi.admin")) {
      const capabilities = capabilitiesForActions([action]);
      expect(canWithCapabilities(capabilities, "admin", "system", "*")).toBe(false);
      expect(canWithCapabilities(capabilities, "execute", "executable", "*")).toBe(false);
    }
    const admin = capabilitiesForActions(["ravi.admin"]);
    expect(canWithCapabilities(admin, "admin", "system", "*")).toBe(true);
    expect(canWithCapabilities(admin, "execute", "group", "daemon")).toBe(true);
  });

  test("each manage action opens its own groups and the resources their commands ask for", () => {
    const automation = capabilitiesForActions(["ravi.automation.manage"]);
    expect(canWithCapabilities(automation, "mutate", "cron", "add")).toBe(true);
    expect(canWithCapabilities(automation, "read", "triggers", "list")).toBe(true);
    expect(canWithCapabilities(automation, "execute", "group", "workflows_runs")).toBe(true);
    expect(canWithCapabilities(automation, "execute", "group", "agents")).toBe(false);
    const sessions = capabilitiesForActions(["ravi.sessions.manage"]);
    expect(canWithCapabilities(sessions, "mutate", "sessions.conversations", "send")).toBe(true);
    const channels = capabilitiesForActions(["ravi.channels.manage"]);
    expect(canWithCapabilities(channels, "execute", "group", "whatsapp_dm")).toBe(true);
    expect(canWithCapabilities(channels, "execute", "group", "channels_backend")).toBe(true);
    expect(canWithCapabilities(channels, "write_contacts", "system", "*")).toBe(true);
    expect(canWithCapabilities(capabilitiesForActions(["ravi.apps.use"]), "mutate", "apps", "run")).toBe(true);
  });

  test("unknown actions give nothing and the result has no repeats", () => {
    expect(capabilitiesForActions(["ravi.unknown", "admin"])).toEqual([]);
    expect(capabilitiesForActions(["ravi.exec", "ravi.exec"])).toEqual(capabilitiesForActions(["ravi.exec"]));
  });
});

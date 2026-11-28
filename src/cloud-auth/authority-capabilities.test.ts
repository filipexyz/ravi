import { describe, expect, test } from "bun:test";

import { canWithCapabilities } from "../permissions/capability-snapshot.js";
import { RAVI_ACTION_CAPABILITIES, RAVI_ACTIONS, capabilitiesForActions } from "./authority-capabilities.js";

describe("the map from Ravi actions to capabilities", () => {
  test("covers every action the Console knows", () => {
    expect(Object.keys(RAVI_ACTION_CAPABILITIES).sort()).toEqual([...RAVI_ACTIONS].sort());
  });

  test("ravi.exec makes the agent act, with no system admin and no arbitrary command", () => {
    const exec = capabilitiesForActions(["ravi.exec"]);
    expect(canWithCapabilities(exec, "use", "tool", "Bash")).toBe(true);
    expect(canWithCapabilities(exec, "execute", "group", "sessions")).toBe(true);
    expect(canWithCapabilities(exec, "admin", "system", "*")).toBe(false);
    expect(canWithCapabilities(exec, "execute", "executable", "git")).toBe(false);
    expect(canWithCapabilities(exec, "execute", "group", "cron")).toBe(false);
  });

  test("only ravi.admin holds system admin and arbitrary commands", () => {
    for (const action of RAVI_ACTIONS.filter((name) => name !== "ravi.admin")) {
      const capabilities = capabilitiesForActions([action]);
      expect(canWithCapabilities(capabilities, "admin", "system", "*")).toBe(false);
      expect(canWithCapabilities(capabilities, "execute", "executable", "*")).toBe(false);
    }
    const admin = capabilitiesForActions(["ravi.admin"]);
    expect(canWithCapabilities(admin, "admin", "system", "*")).toBe(true);
    expect(canWithCapabilities(admin, "execute", "executable", "git")).toBe(true);
  });

  test("each manage action opens its own groups", () => {
    expect(canWithCapabilities(capabilitiesForActions(["ravi.automation.manage"]), "execute", "group", "cron")).toBe(
      true,
    );
    expect(canWithCapabilities(capabilitiesForActions(["ravi.agents.manage"]), "execute", "group", "agents")).toBe(
      true,
    );
    expect(canWithCapabilities(capabilitiesForActions(["ravi.channels.manage"]), "execute", "group", "routes")).toBe(
      true,
    );
    expect(canWithCapabilities(capabilitiesForActions(["ravi.automation.manage"]), "execute", "group", "agents")).toBe(
      false,
    );
  });

  test("unknown actions give nothing and the result has no repeats", () => {
    expect(capabilitiesForActions(["ravi.unknown", "admin"])).toEqual([]);
    const twice = capabilitiesForActions(["ravi.exec", "ravi.exec"]);
    expect(twice).toEqual(capabilitiesForActions(["ravi.exec"]));
  });
});

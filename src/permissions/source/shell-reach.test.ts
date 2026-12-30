import { describe, expect, it } from "bun:test";
import { capabilitiesReachShell } from "./shell-reach.js";

const cap = (value: string) => {
  const [permission = "", objectType = "", objectId = ""] = value.split(":");
  return { permission, objectType, objectId, source: "test" };
};

describe("capabilitiesReachShell", () => {
  it("reaches the shell through the exact tool or a wildcard, and not through another tool or an executable", () => {
    expect(capabilitiesReachShell([cap("use:tool:Bash")])).toBe(true);
    expect(capabilitiesReachShell([cap("use:tool:*")])).toBe(true);
    expect(capabilitiesReachShell([cap("use:tool:Read")])).toBe(false);
    expect(capabilitiesReachShell([cap("execute:executable:bun")])).toBe(false);
    expect(capabilitiesReachShell([])).toBe(false);
  });
});

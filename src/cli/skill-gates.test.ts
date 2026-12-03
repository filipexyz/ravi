import { describe, expect, it } from "bun:test";
import { listCatalogSkills } from "../skills/manager.js";
import {
  inferRaviCommandSkillGate,
  inferRaviToolSkillGate,
  listDefaultSkillGateRules,
  resolveCommandSkillGate,
} from "./skill-gates.js";

describe("default skill gate rules for slack, observers, meetings, knowledge, themes and widgets", () => {
  it("discovers Ravi in shell substitutions when executable discovery is unknown", () => {
    for (const command of [
      "printf '%s' $(ravi bases list)",
      "printf '%s' `ravi bases list`",
      "cat <(ravi bases list)",
    ]) {
      expect(inferRaviCommandSkillGate(command)).toMatchObject({ skill: "ravi-system-bases" });
    }
    expect(inferRaviCommandSkillGate("printf '%s' '$(ravi bases list)'", { executables: ["printf"] })).toBeUndefined();
  });
  const cases = [
    { group: "slack", skill: "ravi-system-slack", command: "ravi slack canvas-access-delete F123 --users U123 --json" },
    { group: "observers", skill: "ravi-system-observers", command: "ravi observers rules list --json" },
    { group: "meetings", skill: "ravi-system-meetings", command: "ravi meetings profiles list --json" },
    { group: "knowledge", skill: "ravi-system-knowledge", command: 'ravi knowledge search "prazo" --json' },
    { group: "themes", skill: "ravi-system-pages", command: "ravi themes check ./acme --json" },
    { group: "widgets", skill: "ravi-system-pages", command: "ravi widgets catalog --json" },
    {
      group: "pr",
      skill: "ravi-system-pr-workflow",
      command: "ravi pr publish --dry-run --json --repo a/b --base dev",
    },
    { group: "jobs", skill: "ravi-system-pr-workflow", command: "ravi jobs tail job_1" },
    { group: "mcp", skill: "ravi-system-mcp", command: "ravi mcp list --json" },
    { group: "channels", skill: "ravi-system-channels-manager", command: "ravi channels list --json" },
    { group: "crm", skill: "ravi-system-crm-manager", command: "ravi crm next --json" },
    { group: "connectors", skill: "ravi-system-connectors", command: "ravi connectors list --json" },
    { group: "agenda", skill: "ravi-system-agenda", command: "ravi agenda list --json" },
  ] as const;

  it("names a system skill that ships in the catalog", () => {
    const catalog = listCatalogSkills();
    for (const { group, skill } of cases) {
      expect(listDefaultSkillGateRules()).toContainEqual({ id: group, pattern: `^${group}(?:[._]|$)`, skill });
      expect(catalog.some((entry) => entry.pluginName === "ravi-system" && `ravi-system-${entry.name}` === skill)).toBe(
        true,
      );
    }
  });

  it("gates the group, its subgroups and their tools on the first call", () => {
    for (const { group, skill, command } of cases) {
      expect(inferRaviCommandSkillGate(command)).toEqual({ skill, source: "inferred", ruleId: group });
      expect(resolveCommandSkillGate({ groupPath: `${group}.rules`, command: "list" })).toMatchObject({ skill });
      expect(inferRaviToolSkillGate(`${group}_list`)).toMatchObject({ skill });
    }
    expect(inferRaviToolSkillGate("slackish_list")).toBeUndefined();
  });
});

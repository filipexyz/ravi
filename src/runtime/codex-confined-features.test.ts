import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  CODEX_FEATURES_KEPT_FOR_CONFINED,
  CODEX_FEATURES_REVIEWED_VERSION,
  CONFINED_CODEX_FEATURES_OFF,
  unreviewedCodexFeatures,
  unreviewedCodexRefusal,
} from "./codex-confined-features.js";

const reviewed = new Set([...CONFINED_CODEX_FEATURES_OFF, ...CODEX_FEATURES_KEPT_FOR_CONFINED]);

describe("Codex features for a confined person", () => {
  test("each reviewed feature is in exactly one list, and the ones that outlive the turn are off", () => {
    expect(reviewed.size).toBe(CONFINED_CODEX_FEATURES_OFF.length + CODEX_FEATURES_KEPT_FOR_CONFINED.length);
    for (const feature of ["goals", "memories", "multi_agent", "multi_agent_v2", "plugins", "apps"]) {
      expect(CONFINED_CODEX_FEATURES_OFF, feature).toContain(feature);
    }
    for (const feature of ["in_app_local_automation", "computer_use", "browser_use", "guardian_approval"]) {
      expect(CONFINED_CODEX_FEATURES_OFF, feature).toContain(feature);
    }
    // Ravi's own hooks are what refuses the confined shell: never switched off.
    expect(CODEX_FEATURES_KEPT_FOR_CONFINED).toContain("hooks");
  });

  test("a confined turn on a Codex with a feature nobody reviewed is refused in Portuguese, with the names", () => {
    expect(unreviewedCodexFeatures(["goals", "hooks"])).toEqual([]);
    expect(unreviewedCodexFeatures(["goals", "brand_new_agent_tool"])).toEqual(["brand_new_agent_tool"]);
    expect(unreviewedCodexRefusal(["brand_new_agent_tool"])).toContain("brand_new_agent_tool");
    expect(unreviewedCodexRefusal(["brand_new_agent_tool"])).toStartWith("Permissão negada");
    expect(unreviewedCodexRefusal(null)).toContain("não foi possível ler");
  });

  // Where a Codex binary is installed, every feature it knows must be reviewed: a new one fails here until classified.
  const codex = spawnSync("codex", ["features", "list"], { encoding: "utf8", timeout: 20_000 });
  test.skipIf(codex.status !== 0)(
    `the installed Codex has no feature beyond the ${CODEX_FEATURES_REVIEWED_VERSION} review`,
    () => {
      const installed = (codex.stdout ?? "")
        .split("\n")
        .map((line) => line.trim().split(/\s+/)[0])
        .filter((name): name is string => Boolean(name));
      expect(installed.filter((name) => !reviewed.has(name))).toEqual([]);
    },
  );
});

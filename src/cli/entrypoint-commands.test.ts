import "reflect-metadata";
import { afterAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildRouteTable } from "../sdk/gateway/route-table.js";
import { getRegistry } from "./registry-snapshot.js";

setDefaultTimeout(60_000);

/**
 * Nothing in the CLI is "CLI-only" (decision of 02/12/2026). A process entry
 * point (`@Entrypoint`) is the only command outside the gateway, and it counts
 * as being in the SDK because the control operations it names are.
 */
const ENTRYPOINTS = [
  "daemon.run",
  "daemon.dev",
  "service.start",
  "service.tui",
  "service.wa",
  "channels.run",
  "instances.connect",
];

describe("entry points", () => {
  const registry = getRegistry();
  const table = buildRouteTable(registry);

  it("are exactly the process entry points, and each names its control operation", () => {
    const entrypoints = registry.commands.filter((command) => command.entrypointControl);
    expect(entrypoints.map((command) => command.fullName).sort()).toEqual([...ENTRYPOINTS].sort());
    for (const command of entrypoints) {
      expect(command.entrypointControl).toMatch(/^ravi /);
      expect(command.cliOnly).toBe(true);
    }
  });

  it("name control operations that are themselves gateway and SDK commands", () => {
    for (const command of registry.commands.filter((entry) => entry.entrypointControl)) {
      const controls = command.entrypointControl!.split(/[,;]/).map((part) => part.trim());
      for (const control of controls) {
        const words = control
          .split(/\s+/)
          .slice(1)
          .filter((word) => !word.startsWith("<") && !word.startsWith("-"));
        const path = `/api/v1/${words.join("/")}`;
        expect({ entrypoint: command.fullName, control, routed: table.byPath.has(path) }).toEqual({
          entrypoint: command.fullName,
          control,
          routed: true,
        });
      }
    }
  });
});

describe("an entry point called from a runtime session", () => {
  const stateDir = mkdtempSync(join(tmpdir(), "ravi-entrypoint-gate-"));
  afterAll(() => rmSync(stateDir, { recursive: true, force: true }));

  function runCli(args: string[]) {
    const env: NodeJS.ProcessEnv = { ...process.env, RAVI_STATE_DIR: stateDir, HOME: stateDir };
    for (const key of Object.keys(env)) if (key.startsWith("RAVI_") && key !== "RAVI_STATE_DIR") delete env[key];
    env.RAVI_CONTEXT_KEY = "rctx_dummy_entrypoint_gate";
    return spawnSync("bun", ["src/cli/index.ts", ...args], { cwd: process.cwd(), encoding: "utf8", env });
  }

  it("is not refused as CLI-only: it names the control operation to use, never a terminal", () => {
    const result = runCli(["daemon", "run"]);
    expect(result.status).toBe(2);
    const output = `${result.stdout}\n${result.stderr}`;
    expect(output).toContain("entry point");
    expect(output).toContain("ravi daemon restart");
    expect(output).not.toContain("terminal");
    expect(output).not.toContain("CLI_ONLY_COMMAND");
  });
});

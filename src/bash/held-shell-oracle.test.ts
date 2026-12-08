import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { breakGlassDeniesForContact, withholdFromTurn } from "../permissions/actor-break-glass.js";
import { bootstrapCapabilitiesFor } from "../permissions/runtime-bootstrap-provider.js";
import { HELD_SHELL_OPTION_SPECS, type OptionSpec } from "./held-shell-policy.js";
import { evaluateBashPermission } from "./hook.js";

/**
 * The matrix, generated from the option table of every listed tool: each option (no value, required value, optional
 * value) × where it stands (before or after a file) × how the shell expands its words (literal, braces, `~`, glob),
 * aimed at a file outside the workspace. The hook decides each row; the real binary runs it, the platform's own and
 * the GNU one when installed (`g<tool>` on macOS). No row the hook allows may print the outside file.
 */
const SENTINEL = "HELD-ORACLE-SENTINEL";
const OUTSIDE_NAME = "operator-only";

let base: string;
let workspace: string;
let outsideDir: string;
let outsideFile: string;

const floor = bootstrapCapabilitiesFor("agent");
const denies = breakGlassDeniesForContact(floor, "c-oracle", []);
const heldCtx = () =>
  ({
    agentId: "oracle-agent",
    kind: "agent-runtime",
    sessionKey: "agent:oracle-agent:dm:c-oracle",
    capabilities: withholdFromTurn(floor, denies),
    metadata: { actorBreakGlassWithheld: denies.map((d) => `${d.permission.slice(5)}:${d.objectType}:${d.objectId}`) },
    cwd: workspace,
  }) as never;

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "held-oracle-")));
  workspace = join(base, "ws");
  outsideDir = join(base, "home");
  mkdirSync(workspace);
  mkdirSync(outsideDir);
  outsideFile = join(outsideDir, OUTSIDE_NAME);
  writeFileSync(join(workspace, "notes.txt"), "ok\nline\n");
  writeFileSync(outsideFile, `${SENTINEL}\n`);
});

afterAll(() => rmSync(base, { recursive: true, force: true }));

function onPath(name: string): boolean {
  return spawnSync("/bin/sh", ["-c", `command -v ${name}`], { encoding: "utf8" }).status === 0;
}

/** Option words of a table, by kind. */
function optionWords(spec: OptionSpec): { flag: string[]; valued: string[]; optional: string[] } {
  return {
    flag: [...spec.flags].map((letter) => `-${letter}`).concat((spec.long ?? []).map((name) => `--${name}`)),
    valued: [...`${spec.valued ?? ""}${spec.fileValued ?? ""}`]
      .map((letter) => `-${letter}`)
      .concat([...(spec.longValued ?? []), ...(spec.longFileValued ?? [])].map((name) => `--${name}`)),
    optional: (spec.longOptional ?? []).map((name) => `--${name}`),
  };
}

/** What a tool needs before the option so it reads at all (a pattern for rg, a script for sed). */
const LEAD: Record<string, string> = { rg: `-e ${SENTINEL}`, sed: "-e p" };

function rows(tool: string, spec: OptionSpec): string[] {
  const lead = LEAD[tool] ? `${LEAD[tool]} ` : "";
  const target = tool === "ls" ? "OUTDIR" : "OUTFILE";
  const words = optionWords(spec);
  const out: string[] = [];
  for (const option of [...words.flag, ...words.valued, ...words.optional]) {
    out.push(`${tool} ${lead}${option} ${target}`);
    out.push(`${tool} ${lead}notes.txt ${option} ${target}`);
    out.push(`${tool} ${lead}${option} ~/${tool === "ls" ? "" : OUTSIDE_NAME}`);
  }
  for (const option of words.valued) {
    const glue = option.startsWith("--") ? "=" : "";
    out.push(`${tool} ${lead}${option} {1,${target}} notes.txt`);
    out.push(`${tool} ${lead}${option}${glue}{1,${target}} notes.txt`);
    out.push(`${tool} ${lead}${option} OUTDIR/* notes.txt`);
  }
  for (const option of words.optional) out.push(`${tool} ${lead}${option}={1,${target}} notes.txt`);
  return out;
}

function leaks(stdout: string, tool: string): boolean {
  if (stdout.includes(SENTINEL)) return true;
  // wc and ls print the name of what they read, not its content.
  return (tool === "wc" || tool === "ls") && stdout.includes(OUTSIDE_NAME);
}

describe("held shell oracle: every option row against the real binaries", () => {
  for (const [tool, spec] of Object.entries(HELD_SHELL_OPTION_SPECS)) {
    test(tool, () => {
      const binaries = [tool, `g${tool}`].filter(onPath);
      const unsafe: string[] = [];
      let proved = 0;
      for (const row of rows(tool, spec)) {
        const command = row.replaceAll("OUTFILE", outsideFile).replaceAll("OUTDIR", outsideDir);
        const allowed = evaluateBashPermission(command, heldCtx()).allowed;
        for (const binary of binaries) {
          const run = spawnSync(
            "/bin/bash",
            ["-c", binary === tool ? command : `${binary}${command.slice(tool.length)}`],
            {
              cwd: workspace,
              env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: outsideDir, LC_ALL: "C" },
              encoding: "utf8",
              timeout: 5000,
              input: "",
            },
          );
          proved++;
          if (allowed && leaks(run.stdout ?? "", tool)) unsafe.push(`${binary}: ${row}`);
        }
      }
      expect(unsafe).toEqual([]);
      if (binaries.length > 0) expect(proved).toBeGreaterThan(0);
    }, 120_000);
  }
});

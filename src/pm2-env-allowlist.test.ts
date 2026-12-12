import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sleepSync, which } from "bun";
import { isPm2EnvNameAllowed, PM2_ENV_ALLOWED_NAMES, pm2AllowedEnv, pm2ReadEnv } from "./pm2-env-allowlist.js";
import { buildPm2Env, clearedPm2ContextEnv, pm2JlistOptions, runPm2 } from "./pm2.js";

/** Synthetic values, built at run time: never a real credential. */
const fileSecret = `file-${"v".repeat(4)}-${process.pid}`;
const shellSecret = `shell-${"v".repeat(4)}-${process.pid}`;
const overrideSecret = `override-${"v".repeat(4)}-${process.pid}`;

/** Sets `values` in `process.env` for `run`, then restores what was there. */
function withProcessEnv<T>(values: Record<string, string>, run: () => T): T {
  const previous = new Map(Object.keys(values).map((key) => [key, process.env[key]]));
  Object.assign(process.env, values);
  try {
    return run();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

describe("the PM2 environment", () => {
  it("keeps only the allowed names", () => {
    const env = pm2AllowedEnv({
      PATH: "/usr/bin",
      HOME: "/home/someone",
      RAVI_STATE_DIR: "/state",
      LC_ALL: "C",
      LC_MESSAGES: "C",
      CLAUDE_CODE_OAUTH_TOKEN: fileSecret,
      OPENROUTER_API_KEY: shellSecret,
      RAVI_SLACK_BOT_TOKEN: fileSecret,
      RAVI_AGENT_ENV_PASSTHROUGH: "X",
      GH_TOKEN: shellSecret,
      lc_all: "C",
      LC_: "C",
      LC_all: "C",
      SSH_AUTH_SOCK: "/tmp/agent.sock",
      UNDEFINED_NAME: undefined,
    });
    expect(env).toEqual({
      PATH: "/usr/bin",
      HOME: "/home/someone",
      RAVI_STATE_DIR: "/state",
      LC_ALL: "C",
      LC_MESSAGES: "C",
      SSH_AUTH_SOCK: "/tmp/agent.sock",
    });
    for (const name of PM2_ENV_ALLOWED_NAMES) expect(isPm2EnvNameAllowed(name)).toBe(true);
    expect(isPm2EnvNameAllowed("NODE_AUTH_TOKEN")).toBe(false);
    expect(isPm2EnvNameAllowed("BUN_AUTH_TOKEN")).toBe(false);
    expect(pm2ReadEnv({ HOME: "/h", ANTHROPIC_API_KEY: shellSecret })).toEqual({ HOME: "/h" });
  });

  it("the jlist read gets only the allowed names", () => {
    const options = withProcessEnv({ RAVI_TEST_PM2_ENV_SECRET: fileSecret, HOME: "/home/someone" }, () => [
      pm2JlistOptions(true),
      pm2JlistOptions(false),
    ]);
    for (const option of options) {
      expect(JSON.stringify(option.env)).not.toContain(fileSecret);
      expect(option.env.HOME).toBe("/home/someone");
      for (const name of Object.keys(option.env)) expect(isPm2EnvNameAllowed(name)).toBe(true);
    }
  });

  it("an override cannot bring a value back", () => {
    const env = withProcessEnv(
      { RAVI_TEST_PM2_ENV_SECRET: fileSecret, OPENROUTER_API_KEY: shellSecret, RAVI_STATE_DIR: "/isolated-state" },
      () =>
        buildPm2Env({
          RAVI_TEST_PM2_ENV_OVERRIDE: overrideSecret,
          CLAUDE_CODE_OAUTH_TOKEN: overrideSecret,
          RAVI_BUNDLE: "/pkg/dist/bundle/index.js",
          RAVI_CONTEXT_KEY: "rctx_child",
        }),
    );
    const text = JSON.stringify(env);
    for (const value of [fileSecret, shellSecret, overrideSecret, "rctx_child"]) expect(text).not.toContain(value);
    expect(env.RAVI_STATE_DIR).toBe("/isolated-state");
    expect(env.RAVI_BUNDLE).toBe("/pkg/dist/bundle/index.js");
    expect(env.RAVI_PM2_EXECUTABLE).toBe(process.execPath);
    for (const name of Object.keys(clearedPm2ContextEnv())) expect(env[name]).toBe("");
    // Nothing but the allowed names and the emptied context names.
    for (const name of Object.keys(env)) {
      expect(isPm2EnvNameAllowed(name) || Object.hasOwn(clearedPm2ContextEnv(), name)).toBe(true);
    }
  });
});

describe("every pm2 spawn passes the allowed environment in the call", () => {
  const PM2_CALL = /\b(?:spawn|spawnSync|execSync|execFile|execFileSync|run)\(\s*(?:"pm2[" ]|`pm2 )/g;
  const ALLOWED_ENV = /env:\s*(?:pm2ReadEnv|buildPm2Env)\(|pm2JlistOptions\(/;

  function sources(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) return entry.name === "test" ? [] : sources(path);
      return entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts") ? [path] : [];
    });
  }

  /**
   * The one call the text cannot judge: the update supervisor's `run("pm2", args, { cwd, env })`, whose `env` is the
   * parameter of `execute`. Every `execute` with an environment passes `runtimeEnv` (built by `buildPm2Env`) or a
   * `buildPm2Env(...)` call; without one it uses `runtimeEnv`.
   */
  function supervisorCallsUseTheList(text: string): boolean {
    if ([...text.matchAll(/\brun\(\s*"pm2"/g)].length !== 1) return false;
    if (!/const runtimeEnv = buildPm2Env\(/.test(text)) return false;
    if (!/const execute = async \(args: string\[\], env = runtimeEnv, cwd\?: string\)/.test(text)) return false;
    for (const match of text.matchAll(/\bexecute\(/g)) {
      const env = (topLevelArguments(text, match.index + match[0].length)[1] ?? "runtimeEnv").trim();
      if (env !== "runtimeEnv" && !env.startsWith("buildPm2Env(")) return false;
    }
    return true;
  }

  /** The arguments of the call whose `(` ends at `start`, split at the commas outside brackets and strings. */
  function topLevelArguments(text: string, start: number): string[] {
    const args: string[] = [];
    let depth = 0;
    let quote: string | null = null;
    let current = "";
    for (let index = start; index < text.length; index += 1) {
      const char = text[index] as string;
      if (quote) {
        current += char;
        if (char === "\\") {
          current += text[index + 1] ?? "";
          index += 1;
        } else if (char === quote) quote = null;
        continue;
      }
      if (char === '"' || char === "'" || char === "`") quote = char;
      else if ("([{".includes(char)) depth += 1;
      else if (")]}".includes(char)) {
        if (depth === 0) break;
        depth -= 1;
      } else if (char === "," && depth === 0) {
        args.push(current);
        current = "";
        continue;
      }
      current += char;
    }
    if (current.trim()) args.push(current);
    return args;
  }

  it("finds no pm2 spawn without the allowed environment", () => {
    const root = new URL(".", import.meta.url).pathname;
    const unfiltered: string[] = [];
    let calls = 0;
    for (const file of sources(root)) {
      const text = readFileSync(file, "utf8");
      const relative = file.split("/src/")[1] ?? file;
      for (const match of text.matchAll(PM2_CALL)) {
        calls += 1;
        const call = text.slice(match.index, match.index + 400).split(");")[0] ?? "";
        if (ALLOWED_ENV.test(call)) continue;
        if (relative === "managed-runtime-rebind.ts" && call.startsWith("run(") && supervisorCallsUseTheList(text)) {
          continue;
        }
        unfiltered.push(`${relative}:${text.slice(0, match.index).split("\n").length}`);
      }
      // A file that resolves `pm2` itself spawns the resolved path: each such spawn must build the environment there.
      if (/which\(\s*"pm2"/.test(text)) {
        for (const match of text.matchAll(/\bspawnSync\(\s*executable\s*,/g)) {
          calls += 1;
          const call = text.slice(match.index, match.index + 400).split(");")[0] ?? "";
          if (!/env:\s*buildPm2Env\(/.test(call)) {
            unfiltered.push(`${relative}:${text.slice(0, match.index).split("\n").length}`);
          }
        }
      }
    }
    expect(calls).toBeGreaterThan(12);
    expect(unfiltered).toEqual([]);
  });

  /**
   * Names the update supervisor writes into its PM2 environment after `buildPm2Env` filtered it
   * (`runtimeEnv.NAME = …`, `runtimeEnv[CONSTANT] = …`, `Object.assign(runtimeEnv, …)`) that are neither allowed nor an
   * emptied context name. A constant it cannot resolve is reported as is.
   */
  function namesAddedAfterTheFilter(text: string): string[] {
    // String constants the file declares (`export const MANAGED_RUNTIME_REBIND_ENV = "…"`), read from the same text.
    const constants: Record<string, string> = Object.fromEntries(
      [...text.matchAll(/\bconst ([A-Z][A-Z0-9_]*) = "([^"]+)"/g)].map((match) => [match[1], match[2]]),
    );
    const context = clearedPm2ContextEnv();
    const offending: string[] = [];
    for (const match of text.matchAll(/\bruntimeEnv(?:\.([A-Za-z_$][\w$]*)|\[([^\]]*)\])\s*=(?!=)/g)) {
      const key = (match[2] ?? "").trim();
      const literal = /^(["'`])([^"'`]+)\1$/.exec(key)?.[2];
      const name = match[1] ?? literal ?? constants[key] ?? `computed key ${key}`;
      if (!isPm2EnvNameAllowed(name) && !Object.hasOwn(context, name)) offending.push(name);
    }
    // Other ways to write into it, and aliases of it, are refused outright.
    for (const pattern of [
      /Reflect\.set\(\s*runtimeEnv\b/,
      /Object\.defineProperty\(\s*runtimeEnv\b/,
      /=\s*runtimeEnv\s*;/,
    ]) {
      if (pattern.test(text)) offending.push(pattern.source);
    }
    if (/Object\.assign\(\s*runtimeEnv\b/.test(text)) offending.push("Object.assign(runtimeEnv, …)");
    return offending;
  }

  it("the update supervisor adds only allowed or emptied context names after the filter", () => {
    const source = readFileSync(new URL("./managed-runtime-rebind.ts", import.meta.url), "utf8");
    expect(namesAddedAfterTheFilter(source)).toEqual([]);
    const anchor = "  runtimeEnv.RAVI_REPO =";
    expect(source).toContain(anchor);
    for (const added of [
      '  runtimeEnv.RAVI_TEST_EXTRA = "";\n',
      '  runtimeEnv["RAVI_TEST_EXTRA"] = "";\n',
      '  runtimeEnv["RAVI_TEST" + "_EXTRA"] = "";\n',
      '  Reflect.set(runtimeEnv, "RAVI_TEST_EXTRA", "");\n',
      "  const alias = runtimeEnv;\n",
    ]) {
      const mutated = source.replace(anchor, `${added}${anchor}`);
      expect(namesAddedAfterTheFilter(mutated).length).toBeGreaterThan(0);
    }
    const assigned = source.replace(anchor, `  Object.assign(runtimeEnv, process.env);\n${anchor}`);
    expect(namesAddedAfterTheFilter(assigned)).toContain("Object.assign(runtimeEnv, …)");
  });

  it("refuses an update supervisor call that hands PM2 another environment", () => {
    const source = readFileSync(new URL("./managed-runtime-rebind.ts", import.meta.url), "utf8");
    expect(supervisorCallsUseTheList(source)).toBe(true);
    const mutated = source.replace("execute(args, runtimeEnv, target.cwd)", "execute(args, process.env, target.cwd)");
    expect(mutated).not.toBe(source);
    expect(supervisorCallsUseTheList(mutated)).toBe(false);
  });

  it("refuses a new pm2 spawn that hands PM2 the process environment", () => {
    const sample = 'spawnSync("pm2", ["jlist"], { encoding: "utf8", env: process.env });';
    const match = [...sample.matchAll(PM2_CALL)][0];
    expect(match).toBeDefined();
    expect(ALLOWED_ENV.test(sample)).toBe(false);
  });
});

const pm2 = which("pm2");

describe("a real PM2", () => {
  it.skipIf(!pm2)(
    "a real PM2 neither stores nor dumps the value, and the started process reads it from the file",
    () => {
      const home = mkdtempSync(join(tmpdir(), "ravi-pm2-env-allowlist-"));
      const stateDir = join(home, "state");
      const pm2Home = join(home, "pm2");
      mkdirSync(stateDir, { recursive: true });
      writeFileSync(join(stateDir, ".env"), `RAVI_TEST_PM2_ENV_SECRET=${fileSecret}\n`);
      const report = join(home, "report.json");
      const envFileModule = new URL("./cli/env-file.ts", import.meta.url).pathname;
      // What the daemon does at boot (src/cli/env.ts): find the state dir in its environment, reload `.env` over it.
      const probe = join(home, "probe.ts");
      writeFileSync(
        probe,
        [
          `import { writeFileSync } from "node:fs";`,
          `import { join } from "node:path";`,
          `import { applyRaviEnvFile } from ${JSON.stringify(envFileModule)};`,
          `const before = process.env.RAVI_TEST_PM2_ENV_SECRET === ${JSON.stringify(fileSecret)};`,
          `applyRaviEnvFile(process.env, join(process.env.RAVI_STATE_DIR ?? "", ".env"), true);`,
          `writeFileSync(${JSON.stringify(report)}, JSON.stringify({ before, after: process.env.RAVI_TEST_PM2_ENV_SECRET === ${JSON.stringify(fileSecret)} }));`,
          `setInterval(() => {}, 1000);`,
        ].join("\n"),
      );
      const fullEnv = {
        ...process.env,
        PM2_HOME: pm2Home,
        RAVI_STATE_DIR: stateDir,
        RAVI_TEST_PM2_ENV_SECRET: fileSecret,
        OPENROUTER_API_KEY: shellSecret,
      } as Record<string, string>;
      const listNames = () => {
        const list = spawnSync(pm2 as string, ["jlist"], { env: pm2ReadEnv(fullEnv), encoding: "utf8" }).stdout ?? "";
        return list;
      };
      const dump = (name: string) => {
        const file = join(pm2Home, name);
        return existsSync(file) ? readFileSync(file, "utf8") : "";
      };
      try {
        // Before this release: the old registration got the whole environment, values included.
        const old = spawnSync(
          pm2 as string,
          ["start", probe, "--name", "ravi-env-old", "--interpreter", process.execPath],
          {
            env: fullEnv,
            encoding: "utf8",
          },
        );
        expect(old.status).toBe(0);
        expect(spawnSync(pm2 as string, ["save", "--force"], { env: pm2ReadEnv(fullEnv) }).status).toBe(0);
        expect(dump("dump.pm2")).toContain(fileSecret);

        // Now: the CLI holds the values (the .env loader and the shell put them in its environment) and an override.
        withProcessEnv(
          {
            PM2_HOME: pm2Home,
            RAVI_STATE_DIR: stateDir,
            RAVI_TEST_PM2_ENV_SECRET: fileSecret,
            OPENROUTER_API_KEY: shellSecret,
          },
          () => {
            rmSync(report, { force: true });
            const started = runPm2(
              ["start", probe, "--name", "ravi-env-new", "--interpreter", process.execPath],
              { RAVI_TEST_PM2_ENV_OVERRIDE: overrideSecret },
              { cwd: home },
            );
            expect(started.status).toBe(0);
            const deadline = Date.now() + 30_000;
            while (!existsSync(report) && Date.now() < deadline) sleepSync(200);
            // The started process did not get the value from PM2, and read it from the file itself.
            expect(JSON.parse(readFileSync(report, "utf8"))).toEqual({ before: false, after: true });

            const listed = listNames();
            const fresh = JSON.parse(listed.slice(listed.indexOf("["))) as Array<{
              name: string;
              pm2_env?: { env?: Record<string, unknown> };
            }>;
            const entry = fresh.find((item) => item.name === "ravi-env-new");
            const stored = JSON.stringify(entry ?? {});
            expect(entry).toBeDefined();
            for (const value of [fileSecret, shellSecret, overrideSecret]) expect(stored).not.toContain(value);
            expect(entry?.pm2_env?.env?.RAVI_STATE_DIR).toBe(stateDir);

            // The old registration is replaced, as a restart does; two saves rotate the backup too.
            expect(runPm2(["delete", "ravi-env-old"]).status).toBe(0);
            expect(runPm2(["save", "--force"]).status).toBe(0);
            expect(runPm2(["save", "--force"]).status).toBe(0);
          },
        );
        for (const file of ["dump.pm2", "dump.pm2.bak"]) {
          const text = dump(file);
          expect(text).toContain("ravi-env-new");
          for (const value of [fileSecret, shellSecret, overrideSecret]) expect(text).not.toContain(value);
        }
        expect(listNames()).not.toContain(fileSecret);
      } finally {
        spawnSync(pm2 as string, ["kill"], { env: pm2ReadEnv(fullEnv) });
        rmSync(home, { recursive: true, force: true });
      }
    },
    90_000,
  );
});

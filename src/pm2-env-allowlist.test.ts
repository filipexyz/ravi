import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve, sleep, sleepSync, which } from "bun";
import { applyRaviEnvFile } from "./cli/env-file.js";
import { buildDaemonPm2StartArgs } from "./daemon-stdin.js";
import { processExitState } from "./runtime-maintenance.js";
import { createIsolatedPm2 } from "./test/isolated-pm2.js";
import { parsePm2Jlist } from "./pm2-output.js";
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

  it("takes only the current absolute CA path from the installation for daemon starts", () => {
    const state = mkdtempSync(join(tmpdir(), "ravi-ca-source-"));
    const file = join(state, ".env");
    const overrides = {
      NODE_EXTRA_CA_CERTS: "/override.pem",
      SSL_CERT_FILE: "/other.pem",
      NODE_OPTIONS: "--trace-warnings",
      NODE_TLS_REJECT_UNAUTHORIZED: "0",
    };
    const launch = () => buildPm2Env(overrides, { daemonStateDir: state });
    try {
      withProcessEnv({ NODE_EXTRA_CA_CERTS: "/shell.pem" }, () => {
        expect(launch().NODE_EXTRA_CA_CERTS).toBeUndefined();
        for (const invalid of ["", "relative.pem", "https://ca.invalid", "/bad\0path", "/bad\rpath"]) {
          writeFileSync(file, `NODE_EXTRA_CA_CERTS=${invalid}\n`);
          expect(launch().NODE_EXTRA_CA_CERTS).toBeUndefined();
        }
        writeFileSync(
          file,
          "NODE_EXTRA_CA_CERTS='/first.pem'\nNODE_EXTRA_CA_CERTS=/last.pem\nSSL_CERT_FILE=/other.pem\nNODE_OPTIONS=--trace-warnings\n",
        );
        expect(launch().NODE_EXTRA_CA_CERTS).toBe("/last.pem");
        expect(launch().SSL_CERT_FILE).toBeUndefined();
        expect(launch().NODE_OPTIONS).toBeUndefined();
        expect(launch().NODE_TLS_REJECT_UNAUTHORIZED).toBeUndefined();
        expect(buildPm2Env(overrides).NODE_EXTRA_CA_CERTS).toBeUndefined();
        expect(pm2ReadEnv(overrides)).toEqual({});
        writeFileSync(file, "NODE_EXTRA_CA_CERTS=/rotated.pem\n");
        expect(launch().NODE_EXTRA_CA_CERTS).toBe("/rotated.pem");
        rmSync(file);
        expect(launch().NODE_EXTRA_CA_CERTS).toBeUndefined();
      });
    } finally {
      rmSync(state, { recursive: true, force: true });
    }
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
    const mutated = source.replace(
      "execute(args, buildPm2Env(runtimeEnv, { daemonStateDir }), target.cwd)",
      "execute(args, process.env, target.cwd)",
    );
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

// Keep the complete fixture under the private manager's pinned home, outside
// the Bun supervisor's disposable tree. A killed owner leaves it intact.
function environmentFixture(kind: "env" | "ca", executable: string) {
  const fixture = createIsolatedPm2(executable, { trackRegistrations: true });
  const { pm2Home, pm2Command } = fixture;
  const home = join(pm2Home, kind);
  mkdirSync(home);
  const env = { PATH: process.env.PATH ?? "", HOME: home, TMPDIR: home, PM2_HOME: pm2Home };
  console.error(`PM2 fixture ${kind}: ${pm2Home} is retained unless its owner confirms shutdown`);
  try {
    expect(pm2Command(["ping"], env).status).toBe(0);
  } catch (error) {
    fixture.cleanup();
    throw error;
  }
  function list() {
    const result = pm2Command(["jlist"], env);
    expect(result.status).toBe(0);
    return result.stdout;
  }
  function cleanup() {
    fixture.cleanup();
    expect(existsSync(pm2Home)).toBe(false);
  }
  return { home, env, pm2Home, pm2Command, list, cleanup };
}

describe("a real PM2", () => {
  it.skipIf(!pm2)(
    "a real PM2 neither stores nor dumps the value, and the started process reads it from the file",
    () => {
      const { home, env, pm2Home, list, cleanup } = environmentFixture("env", pm2 as string);
      try {
        const stateDir = join(home, "state");
        mkdirSync(stateDir, { recursive: true });
        writeFileSync(join(stateDir, ".env"), `RAVI_TEST_PM2_ENV_SECRET=${fileSecret}\n`);
        // Both probes can be live. A late report from the old registration must never satisfy the new one.
        const report = join(home, "ravi-env-new.json");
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
            `writeFileSync(join(${JSON.stringify(home)}, process.env.name + ".json"), JSON.stringify({ before, after: process.env.RAVI_TEST_PM2_ENV_SECRET === ${JSON.stringify(fileSecret)} }));`,
            `setInterval(() => {}, 1000);`,
          ].join("\n"),
        );
        const fullEnv = {
          ...env,
          RAVI_STATE_DIR: stateDir,
          RAVI_TEST_PM2_ENV_SECRET: fileSecret,
          OPENROUTER_API_KEY: shellSecret,
        } as Record<string, string>;
        const dump = (name: string) => {
          const file = join(pm2Home, name);
          return existsSync(file) ? readFileSync(file, "utf8") : "";
        };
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
        expect(parsePm2Jlist(list())).toHaveLength(1);
        expect(spawnSync(pm2 as string, ["save", "--force"], { env: pm2ReadEnv(fullEnv) }).status).toBe(0);
        expect(dump("dump.pm2")).toContain(fileSecret);

        // Now: the CLI holds the values (the .env loader and the shell put them in its environment) and an override.
        withProcessEnv(
          {
            ...env,
            RAVI_STATE_DIR: stateDir,
            RAVI_TEST_PM2_ENV_SECRET: fileSecret,
            OPENROUTER_API_KEY: shellSecret,
          },
          () => {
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

            const listed = list();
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
        expect(list()).not.toContain(fileSecret);
      } finally {
        cleanup();
      }
    },
    90_000,
  );
});

it.skipIf(!pm2 || !which("openssl"))(
  "the daemon trusts the installation CA at exec, after recreation and from a saved PM2 registration",
  async () => {
    const { home, env: baseEnv, pm2Home, pm2Command, list, cleanup } = environmentFixture("ca", pm2 as string);
    try {
      const state = join(home, ".ravi");
      const ca = join(home, "test ca.pem");
      const key = join(home, "key.pem");
      const bundlePath = join(home, "dist", "bundle", "index.js");
      const report = join(home, "report.json");
      const envFile = join(state, ".env");
      mkdirSync(state);
      mkdirSync(join(home, "dist", "bundle"), { recursive: true });
      const env = { ...baseEnv, RAVI_STATE_DIR: state };
      const command = (...args: string[]) => pm2Command(args, env);
      const generate = spawnSync("openssl", [
        "req",
        "-x509",
        "-newkey",
        "ec",
        "-pkeyopt",
        "ec_paramgen_curve:prime256v1",
        "-nodes",
        "-days",
        "1",
        "-subj",
        "/CN=localhost",
        "-addext",
        "subjectAltName=IP:127.0.0.1",
        "-keyout",
        key,
        "-out",
        ca,
      ]);
      expect(generate.status).toBe(0);
      const server = serve({
        hostname: "127.0.0.1",
        port: 0,
        tls: { cert: readFileSync(ca), key: readFileSync(key) },
        fetch: () => new Response("trusted"),
      });
      try {
        writeFileSync(envFile, `NODE_EXTRA_CA_CERTS="${ca}"\nRAVI_TEST_PM2_ENV_SECRET=${fileSecret}\n`);
        writeFileSync(
          bundlePath,
          `
        import { writeFileSync } from "node:fs";
        import { applyRaviEnvFile } from ${JSON.stringify(new URL("./cli/env-file.ts", import.meta.url).href)};
        const before = process.env.NODE_EXTRA_CA_CERTS ?? null;
        applyRaviEnvFile(process.env, process.env.RAVI_STATE_DIR + "/.env", true);
        const after = process.env.NODE_EXTRA_CA_CERTS;
        const tls = await fetch("https://127.0.0.1:${server.port}/").then(r => r.text(), e => e.code);
        writeFileSync(${JSON.stringify(report)}, JSON.stringify({before, after, tls}));
        setInterval(() => {}, 1000);
      `,
        );
        const caller = { ...env };
        applyRaviEnvFile(caller, envFile, false);
        const start = () => {
          const args = buildDaemonPm2StartArgs({ bundlePath });
          const launch = buildPm2Env(caller, { daemonStateDir: state });
          expect(launch.PM2_HOME).toBe(pm2Home);
          expect(spawnSync(pm2 as string, args, { cwd: home, env: launch, timeout: 15_000 }).status).toBe(0);
        };
        expect(caller).toMatchObject({ NODE_EXTRA_CA_CERTS: ca, RAVI_TEST_PM2_ENV_SECRET: fileSecret });
        for (const phase of ["create", "recreate", "resurrect", "remove"]) {
          rmSync(report, { force: true });
          if (phase === "resurrect") {
            expect(command("kill").status).toBe(0);
            expect(command("resurrect").status).toBe(0);
          } else {
            if (phase !== "create") expect(command("delete", "ravi").status).toBe(0);
            // A supervisor still holding the old path must not restore a removed CA.
            if (phase === "remove") writeFileSync(envFile, "");
            start();
            expect(command("save", "--force").status).toBe(0);
          }
          const deadline = Date.now() + 10_000;
          while (!existsSync(report) && Date.now() < deadline) await sleep(50);
          const live = list();
          const dump = readFileSync(join(pm2Home, "dump.pm2"), "utf8");
          for (const text of [live, dump]) expect(text).not.toContain(fileSecret);
          const child = JSON.parse(readFileSync(report, "utf8"));
          const expected = phase === "remove" ? undefined : ca;
          expect(parsePm2Jlist(live)[0]?.pm2_env.env.NODE_EXTRA_CA_CERTS).toBe(expected);
          expect(JSON.parse(dump)[0].env.NODE_EXTRA_CA_CERTS).toBe(expected);
          expect(child.before).toBe(expected ?? null);
          expect(child.after).toBe(expected);
          if (expected) expect(child.tls).toBe("trusted");
          else expect(child.tls).toMatch(/CERT|ISSUER/);
        }
      } finally {
        server.stop(true);
      }
    } finally {
      cleanup();
    }
  },
  90_000,
);

// The test retains ownership of a pinned private manager while a separate
// Bun client starts a persistent app and dies without running its finally.
for (const kind of ["env", "ca"] as const) {
  it.skipIf(!pm2)(
    `keeps the ${kind} PM2 home after SIGKILL and failed shutdown until manager and app exit`,
    () => {
      const commands = mkdtempSync(join(tmpdir(), "pm2-client-"));
      const shim = join(commands, "client");
      // Fail both stop attempts without touching the real daemon. All other
      // commands use the actual CI binary and the fixture's forced PM2_HOME.
      writeFileSync(
        shim,
        `#!/bin/sh
if [ "$1" = kill ]; then
  if [ -e "$0.fail" ]; then exit 17; fi
  if [ -e "$0.false-success" ]; then exit 0; fi
fi
exec pm2 "$@"
`,
        { mode: 0o700 },
      );
      const { home, env, pm2Home, list, cleanup } = environmentFixture(kind, shim);
      const failure = `${shim}.fail`;
      const falseSuccess = `${shim}.false-success`;
      const pidFile = join(pm2Home, "pm2.pid");
      const manager = Number(readFileSync(pidFile, "utf8"));
      const socket = join(pm2Home, "rpc.sock");
      const inode = lstatSync(socket).ino;
      const pidGroup = (pid: number) => {
        const result = spawnSync("ps", ["-o", "pgid=", "-p", String(pid)], { encoding: "utf8" });
        expect(result.status).toBe(0);
        const group = Number(result.stdout.trim());
        expect(group).toBeGreaterThan(1);
        return group;
      };
      let app = 0;
      try {
        const probe = join(home, "live.ts");
        writeFileSync(
          probe,
          `
          import { existsSync, writeFileSync } from "node:fs";
          writeFileSync("ready", String(process.pid));
          setInterval(() => {
            if (existsSync("check") && !existsSync("still-alive")) writeFileSync("still-alive", String(process.pid));
          }, 50);
        `,
        );
        const worker = spawnSync(
          process.execPath,
          [
            "--no-env-file",
            "-e",
            `
          import { spawnSync } from "node:child_process";
          import { existsSync, writeFileSync } from "node:fs";
          const result = spawnSync(${JSON.stringify(shim)}, ["start", "live.ts", "--cwd", process.cwd(),
            "--name", "fixture-${kind}", "--interpreter", process.execPath, "--no-autorestart"]);
          if (result.status !== 0) process.exit(2);
          const deadline = Date.now() + 10000;
          while (!existsSync("ready") && Date.now() < deadline) Bun.sleepSync(25);
          if (!existsSync("ready")) process.exit(3);
          writeFileSync("client-group", spawnSync("ps", ["-o", "pgid=", "-p", String(process.pid)]).stdout);
          process.kill(process.pid, "SIGKILL");
        `,
          ],
          { env, cwd: home, encoding: "utf8", timeout: 25000 },
        );
        expect(worker.signal, worker.stderr).toBe("SIGKILL");
        app = Number(readFileSync(join(home, "ready"), "utf8"));
        expect(parsePm2Jlist(list()).map((entry) => entry.pid)).toEqual([app]);
        const clientGroup = Number(readFileSync(join(home, "client-group"), "utf8"));
        expect(clientGroup).toBeGreaterThan(1);
        const groups = [pidGroup(manager), pidGroup(app)];
        expect(groups).not.toContain(clientGroup);
        writeFileSync(failure, "");
        expect(cleanup).toThrow("status 17");
        rmSync(failure);
        writeFileSync(falseSuccess, "");
        expect(cleanup).toThrow("did not exit");
        expect(Number(readFileSync(pidFile, "utf8"))).toBe(manager);
        expect(lstatSync(socket).ino).toBe(inode);
        expect(processExitState(manager)).toBe("present");
        expect(processExitState(app)).toBe("present");
        writeFileSync(join(home, "check"), "");
        const late = join(home, "still-alive");
        const deadline = Date.now() + 5000;
        while (!existsSync(late) && Date.now() < deadline) sleepSync(25);
        expect(Number(readFileSync(late, "utf8"))).toBe(app);
        console.log(
          `PM2 ${kind} after client SIGKILL and stop failure: manager ${manager}, app ${app}, groups ${clientGroup}/${groups.join("/")}, socket ${inode} retained`,
        );
      } finally {
        rmSync(failure, { force: true });
        rmSync(falseSuccess, { force: true });
        cleanup();
        rmSync(commands, { recursive: true, force: true });
      }
      expect(processExitState(manager)).toBe("exited");
      expect(processExitState(app)).toBe("exited");
      expect(existsSync(pm2Home)).toBe(false);
    },
    90000,
  );
}

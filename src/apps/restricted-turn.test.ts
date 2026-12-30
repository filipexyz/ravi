import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { which } from "bun";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeFifo, probeInChild } from "../fs/fifo-probe.js";
import { createIsolatedRaviState, cleanupIsolatedRaviState } from "../test/ravi-state.js";
import {
  dbCreateAgent,
  dbCreateContext,
  dbUpdateContextCapabilities,
  dbUpdateAgent,
  type ContextRecord,
} from "../router/router-db.js";
import {
  heldTurnAppRunDenial,
  appLivesInHeldWorkspace,
  authorizeRestrictedAppCommand,
  authorizeRestrictedRaviCommand,
  canEscalateRestrictedRaviCli,
  resolveShellRaviPath,
  hasCallableRestrictedApp,
  restrictedAppArgv,
} from "./restricted-turn.js";
import { runAppOperation } from "./router.js";
import { getAppManifest } from "./service.js";
import { isAppTrusted, trustApp, untrustApp } from "./trust.js";
import { AppsCommands } from "../cli/commands/apps.js";
import { runWithContext } from "../cli/context.js";
import { createBashPermissionHook, createToolPermissionHook, evaluateBashPermission } from "../bash/hook.js";
import { logger } from "../utils/logger.js";
import { createCodexRuntimeProvider } from "../runtime/codex-provider.js";
import { ContractError } from "../cli/agent-contract.js";
import { restrictedCodexApprovalCommand, restrictedCodexApprovalPolicy } from "../runtime/codex-provider.js";
import { CODEX_FEATURES_KEPT_FOR_CONFINED, CONFINED_CODEX_FEATURES_OFF } from "../runtime/codex-confined-features.js";

const REVIEWED_CODEX_FEATURES_JSON = JSON.stringify(
  [...CONFINED_CODEX_FEATURES_OFF, ...CODEX_FEATURES_KEPT_FOR_CONFINED].map((name) => ({ name })),
);
let dir: string;
let context: ContextRecord;
let manifestPath: string;
let raviBin: string;
let env: NodeJS.ProcessEnv;
const oldEnv = { ...process.env };
const oldCwd = process.cwd();
const oldArgv = process.argv[1];
const caps = [
  { permission: "use", objectType: "app", objectId: "sample" },
  { permission: "deny_execute", objectType: "executable", objectId: "*" },
];
const key = "rctx_restricted_app_fixture";
function record() {
  return getAppManifest("sample", { cwd: dir, env });
}
function call(command = "ravi apps run sample read --json") {
  return authorizeRestrictedAppCommand(command, context, { cwd: join(dir, "workspace"), env, raviBin });
}

beforeEach(async () => {
  logger.setLevel("error");
  dir = await createIsolatedRaviState("ravi-restricted-app-");
  process.chdir(dir);
  dir = process.cwd();
  for (const name of ["RAVI_CONTEXT_KEY", "RAVI_AGENT_ID", "RAVI_SESSION_NAME", "RAVI_SESSION_KEY", "RAVI_BIN"])
    delete process.env[name];
  mkdirSync(join(dir, "src/apps/sample"), { recursive: true });
  mkdirSync(join(dir, "bin"));
  mkdirSync(join(dir, "dist/bundle"), { recursive: true });
  writeFileSync(join(dir, "package.json"), '{"name":"fixture"}');
  raviBin = join(dir, "bin/ravi");
  writeFileSync(raviBin, "#!/bin/sh\nexit 0\n");
  chmodSync(raviBin, 0o700);
  process.argv[1] = join(dir, "src/cli/index.ts");
  env = { ...process.env, HOME: dir, PATH: join(dir, "bin"), RAVI_STATE_DIR: dir, RAVI_CONTEXT_KEY: key };
  manifestPath = join(dir, "src/apps/sample/ravi.app.json");
  writeFileSync(
    manifestPath,
    JSON.stringify({
      schema: "ravi.app/v1",
      id: "sample",
      name: "Sample",
      version: "1.0.0",
      description: "Fixture",
      interfaces: { cli: { command: "sample" } },
      context: { allow: [] },
      permissions: { required: [], optional: [], mutating: [] },
      sandbox: { callableFromRestrictedTurns: true },
    }),
  );
  // The agent's workspace (the held turn's writable cwd) is a sibling of the app's folder.
  mkdirSync(join(dir, "workspace"));
  dbCreateAgent({ id: "held-app", cwd: join(dir, "workspace") });
  dbUpdateAgent("held-app", { defaults: { runtimePermissions: { capabilities: ["use:app:sample"] } } });
  context = dbCreateContext({
    contextId: "ctx_held_app",
    contextKey: key,
    kind: "turn-runtime",
    agentId: "held-app",
    capabilities: caps,
    metadata: {
      authorityMode: "delegated",
      actorResolution: "resolved",
      actorAuthorizationMode: "user-overlay",
      userOverlay: "active",
    },
    createdAt: Date.now(),
  });
});
afterEach(async () => {
  process.chdir(oldCwd);
  process.argv[1] = oldArgv!;
  await cleanupIsolatedRaviState(dir);
  for (const key of Object.keys(process.env)) if (!(key in oldEnv)) delete process.env[key];
  Object.assign(process.env, oldEnv);
  process.exitCode = undefined;
  logger.setLevel("info");
});

describe("restricted app sandbox exception", () => {
  it("requires operator trust and app authority; policy stays never for ordinary turns", () => {
    expect(call().approved).toBe(false);
    // A held turn with its own key can always ask for the literal Ravi CLI exception.
    expect(restrictedCodexApprovalPolicy(true, env, dir)).toBe("on-request");
    trustApp(record(), env);
    expect(call("ravi apps show sample --json").approved).toBe(true);
    expect(call("ravi apps run sample read -- 'a; b | c'").approved).toBe(true);
    expect(hasCallableRestrictedApp(context, { cwd: join(dir, "workspace"), env })).toBe(true);
    expect(restrictedCodexApprovalPolicy(true, env, dir)).toBe("on-request");
    expect(restrictedCodexApprovalPolicy(false, env, dir)).toBe("never");
    expect(restrictedCodexApprovalPolicy(true, { ...env, RAVI_CONTEXT_KEY: "invalid" }, dir)).toBe("never");
    expect(
      authorizeRestrictedAppCommand(
        "ravi apps show sample",
        { ...context, capabilities: [caps[1]!] },
        { cwd: join(dir, "workspace"), env, raviBin },
      ).approved,
    ).toBe(false);
    expect(
      authorizeRestrictedAppCommand(
        "ravi apps show sample",
        { ...context, capabilities: [caps[0]!] },
        { cwd: join(dir, "workspace"), env, raviBin },
      ).approved,
    ).toBe(false);
  });

  it("revokes on manifest edits, explicit untrust, invalidation and path change", () => {
    const app = record();
    trustApp(app, env);
    writeFileSync(manifestPath, readFileSync(manifestPath, "utf8") + "\n");
    expect(isAppTrusted(app, env)).toBe(false);
    expect(call().approved).toBe(false);
    trustApp(record(), env);
    expect(call().approved).toBe(true);
    expect(isAppTrusted({ ...record(), path: join(dir, "other.json") }, env)).toBe(false);
    untrustApp("sample", env);
    expect(call().approved).toBe(false);
    const data = JSON.parse(readFileSync(manifestPath, "utf8"));
    data.sandbox.callableFromRestrictedTurns = false;
    writeFileSync(manifestPath, JSON.stringify(data));
    expect(() => trustApp(record(), env)).toThrow();
  });

  for (const command of [
    "ravi apps run sample read | cat",
    "ravi apps show sample > /tmp/out",
    "ravi apps show sample < /tmp/in",
    "ravi apps show sample; id",
    "ravi apps show sample && id",
    "ravi apps show sample || id",
    "ravi apps show sample &",
    "X=1 ravi apps show sample",
    "RAVI_CONTEXT_KEY=x ravi apps show sample",
    "env ravi apps show sample",
    "ravi sessions list",
    "ravi apps trust sample --execute",
    "ravi sample read",
    "ravi apps show other",
    "ravi apps run sample read $(id)",
    "(ravi apps show sample)",
    "ravi apps show sample\nid",
    "ravi apps show $APP",
    "ravi apps run sample read `id`",
    "ravi apps show sample # comment",
    "ravi apps show sample --help",
    "ravi apps run sample read *",
  ])
    it(`refuses ${JSON.stringify(command)}`, () => {
      trustApp(record(), env);
      expect(call(command).approved).toBe(false);
    });

  it("rejects a different executable with the same basename", () => {
    trustApp(record(), env);
    mkdirSync(join(dir, "fake"));
    const fake = join(dir, "fake/ravi");
    writeFileSync(fake, "#!/bin/sh\nexit 0\n");
    chmodSync(fake, 0o700);
    expect(call(`${fake} apps show sample`).approved).toBe(false);
    expect(
      restrictedAppArgv("ravi apps show sample", { env: { ...env, PATH: join(dir, "fake") }, cwd: dir, raviBin }),
    ).toBeNull();
  });

  it("uses the operator launcher, never a launcher supplied by the turn", () => {
    trustApp(record(), env);
    mkdirSync(join(dir, "launcher"));
    const launcher = join(dir, "launcher/ravi");
    writeFileSync(launcher, "#!/bin/sh\nexit 0\n");
    chmodSync(launcher, 0o700);
    const invocation = {
      cwd: join(dir, "workspace"),
      env: { ...env, PATH: join(dir, "launcher"), RAVI_BIN: launcher },
    };
    expect(authorizeRestrictedAppCommand("ravi apps show sample", context, invocation).approved).toBe(false);
    process.env.RAVI_BIN = launcher;
    expect(authorizeRestrictedAppCommand("ravi apps show sample", context, invocation).approved).toBe(true);
    expect(authorizeRestrictedAppCommand(`${raviBin} apps show sample`, context, invocation).approved).toBe(false);
  });

  it("revokes mixed-case ids immediately and handles missing trust targets as not found", () => {
    process.env.RAVI_STATE_DIR = dir;
    const cli = new AppsCommands();
    cli.trust("SaMpLe", true, true);
    expect(call().approved).toBe(true);
    expect(untrustApp("SaMpLe", env).changed).toBe(true);
    expect(call().approved).toBe(false);
    cli.trust("SaMpLe", true, true);
    expect(cli.untrust(" SaMpLe ", true).changed).toBe(true);
    expect(call().approved).toBe(false);
    try {
      cli.trust("missing", true, true);
      throw new Error("expected refusal");
    } catch (error) {
      expect(error).toBeInstanceOf(ContractError);
      expect((error as ContractError).message).toContain("not found");
    }
  });

  it("trusting another app cannot restore a concurrently revoked record", () => {
    const first = record();
    trustApp(first, env);
    const secondPath = join(dir, "second.json");
    const manifest = { ...first.manifest!, id: "second" };
    writeFileSync(secondPath, JSON.stringify(manifest));
    const second = { ...first, id: "second", path: secondPath, manifest };
    trustApp(second, env, () => {
      untrustApp("sample", env);
      return new Date();
    });
    expect(isAppTrusted(second, env)).toBe(true);
    expect(isAppTrusted(first, env)).toBe(false);
    expect(call().approved).toBe(false);
  });

  it("rejects unknown sandbox keys and non-boolean declarations", () => {
    for (const sandbox of [{ callableFromRestrictedTurns: "true" }, { unexpected: true }, true]) {
      const data = JSON.parse(readFileSync(manifestPath, "utf8"));
      data.sandbox = sandbox;
      writeFileSync(manifestPath, JSON.stringify(data));
      expect(record().valid).toBe(false);
    }
  });

  it("a turn never trusts directly: it asks the owner (here none can be reached), and only the local operator applies", async () => {
    process.env.RAVI_STATE_DIR = dir;
    const cli = new AppsCommands();
    for (const transport of ["tool", "gateway"] as const) {
      const asked = runWithContext({ transport, agentId: "held-app", context }, async () =>
        cli.trust("sample", true, true),
      );
      await expect(asked).rejects.toBeInstanceOf(ContractError);
      // No approval adapter in this fixture: the owner cannot be reached, so nothing was requested or applied.
      await expect(asked).rejects.toMatchObject({ code: "APP_APPROVAL_UNAVAILABLE" });
    }
    expect(isAppTrusted(record(), env)).toBe(false);
    process.env.RAVI_CONTEXT_KEY = key;
    await expect(cli.trust("sample", true, true)).rejects.toBeInstanceOf(ContractError);
    expect(isAppTrusted(record(), env)).toBe(false);
    delete process.env.RAVI_CONTEXT_KEY;
    expect(() => cli.trust("sample", true, false)).toThrow(ContractError);
    expect(cli.trust("sample", true, true)).toMatchObject({ trusted: true });
    expect(cli.untrust("sample", true).trusted).toBe(false);
  });

  it("untrust only takes power away, so a turn runs it directly", async () => {
    process.env.RAVI_STATE_DIR = dir;
    const cli = new AppsCommands();
    expect(cli.trust("sample", true, true)).toMatchObject({ trusted: true });
    expect(isAppTrusted(record(), env)).toBe(true);
    const result = await runWithContext({ transport: "gateway", agentId: "held-app", context }, async () =>
      cli.untrust("sample", true),
    );
    expect(result).toEqual({ id: "sample", trusted: false, changed: true });
    expect(isAppTrusted(record(), env)).toBe(false);
  });

  it("accepts quoted literal data while refusing active expansions and malformed quoting", () => {
    trustApp(record(), env);
    for (const arg of ['\'{"name":"Ana"}\'', "'$(id) `id` $HOME * # {}'", '"{literal} [data] # ~"']) {
      expect(call(`ravi apps run sample read -- ${arg}`).approved).toBe(true);
    }
    for (const arg of ['"$(id)"', '"`id`"', '"$HOME"', "'unterminated", "$" + "{APP}", "{a,b}", "<(id)"]) {
      expect(call(`ravi apps run sample read -- ${arg}`).approved).toBe(false);
    }
  });

  it("does not flatten shell argv or accept extra shell arguments", () => {
    expect(restrictedCodexApprovalCommand(["/bin/bash", "-lc", "ravi apps show sample"])).toBe("ravi apps show sample");
    expect(restrictedCodexApprovalCommand("/bin/bash -lc 'ravi apps show sample'")).toBe("ravi apps show sample");
    expect(restrictedCodexApprovalCommand("/bin/bash -lc 'ravi apps show sample' extra")).toBeNull();
    expect(restrictedCodexApprovalCommand("/bin/bash -lc 'ravi apps show sample'; id")).toBeNull();
    expect(restrictedCodexApprovalCommand("/tmp/bash -lc 'ravi apps show sample'")).toBeNull();
    expect(restrictedCodexApprovalCommand(["/tmp/bash", "-lc", "ravi apps show sample"])).toBeNull();
    expect(restrictedCodexApprovalCommand(["/bin/bash", "-lc", "ravi apps show sample", "id"])).toBeNull();
  });
});

describe("restricted Ravi CLI sandbox exception", () => {
  function cli(command: string, ctx: ContextRecord | null = context, extra: NodeJS.ProcessEnv = {}) {
    return authorizeRestrictedRaviCommand(command, ctx, { cwd: dir, env: { ...env, ...extra }, raviBin });
  }

  it("lets one literal call to the host's Ravi CLI reach the gateway from a held turn", () => {
    expect(cli(`${raviBin} pages published --json`).approved).toBe(true);
    expect(cli(`${raviBin} sessions list`).approved).toBe(true);
    expect(cli(`${raviBin} bases list --json`).approved).toBe(true);
    expect(cli(`${raviBin} pages read 'https://x.ravi.page/a b'`).approved).toBe(true);
  });

  /** A shell that answers `command -v ravi` with `answer`, only when invoked with `flag`. */
  function fakeShell(name: string, answer: string, flag = "-lc"): string {
    mkdirSync(join(dir, "shells"), { recursive: true });
    const path = join(dir, "shells", name);
    writeFileSync(
      path,
      `#!/bin/sh\n[ "$1" = "${flag}" ] && [ "$2" = "command -v ravi" ] && echo '${answer}' && exit 0\nexit 1\n`,
    );
    chmodSync(path, 0o700);
    return path;
  }

  it("approves the exact bare command a held agent runs when its login shell resolves ravi to the host's CLI", () => {
    // Cassia (Convit) runs `ravi pages published --json`, never an absolute path.
    const SHELL = fakeShell("login-ok", raviBin);
    expect(cli("ravi pages published --json", context, { SHELL }).approved).toBe(true);
    expect(cli("ravi sessions list", context, { SHELL }).approved).toBe(true);
  });

  it("refuses a bare ravi when the shell Codex will use resolves it elsewhere or not at all", () => {
    // PATH alone points at the host's CLI here; the login profile decides what actually runs.
    mkdirSync(join(dir, "other"));
    const other = join(dir, "other/ravi");
    writeFileSync(other, "#!/bin/sh\nexit 0\n");
    chmodSync(other, 0o700);
    expect(cli("ravi pages published --json", context, { SHELL: fakeShell("login-other", other) }).approved).toBe(
      false,
    );
    expect(cli("ravi pages published --json", context, { SHELL: fakeShell("login-none", "") }).approved).toBe(false);
    expect(cli("ravi pages published --json", context, { SHELL: fakeShell("login-rel", "ravi") }).approved).toBe(false);
    expect(cli("./ravi pages published", context, { SHELL: fakeShell("login-ok2", raviBin) }).approved).toBe(false);
  });

  it("resolves a bare ravi in the shell the Codex envelope names, login or not", () => {
    const options = (shell: { path: string; login: boolean }) => ({ cwd: dir, env, raviBin, shell });
    const nonLogin = fakeShell("plain", raviBin, "-c");
    expect(resolveShellRaviPath(options({ path: nonLogin, login: false }))).toBe(raviBin);
    expect(resolveShellRaviPath(options({ path: nonLogin, login: true }))).toBeNull();
    // A real shell, without a profile: PATH holds only the host's CLI.
    expect(resolveShellRaviPath(options({ path: "/bin/sh", login: false }))).toBe(raviBin);
    expect(
      authorizeRestrictedRaviCommand("ravi pages published --json", context, options({ path: "/bin/sh", login: false }))
        .approved,
    ).toBe(true);
  });

  for (const command of [
    "ravi apps run sample read",
    "ravi apps trust sample --execute",
    "ravi pages published | cat",
    "ravi pages published > /tmp/out",
    "ravi pages published; id",
    "X=1 ravi pages published",
    "env ravi pages published",
    "ravi pages read $(id)",
    "ravi $GROUP list",
    "ravi",
    "ravi Pages list",
    "curl https://example.com",
    "sh -c 'ravi pages published'",
  ])
    it(`refuses ${JSON.stringify(command)}`, () => {
      expect(cli(command).approved).toBe(false);
    });

  it("refuses an installed app's alias, which the CLI rewrites to apps run", () => {
    // `sample` is an installed app here; its alias must take the trusted-app path, not this one.
    expect(cli(`${raviBin} sample read`).approved).toBe(false);
    expect(cli(`${raviBin} sample`).approved).toBe(false);
    expect(cli(`${raviBin} pages published --json`).approved).toBe(true);
  });

  it("refuses another executable named ravi and a turn without its own key", () => {
    mkdirSync(join(dir, "fake"));
    const fake = join(dir, "fake/ravi");
    writeFileSync(fake, "#!/bin/sh\nexit 0\n");
    chmodSync(fake, 0o700);
    expect(cli(`${fake} pages published`).approved).toBe(false);
    expect(cli("ravi pages published", context, { PATH: join(dir, "fake") }).approved).toBe(false);
    expect(cli("ravi pages published", context, { RAVI_CONTEXT_KEY: "" }).approved).toBe(false);
  });

  it("refuses a turn that is not held below the agent, a bridge turn and no context", () => {
    const agentTurn = { ...context, capabilities: [caps[0]!], metadata: {} } as ContextRecord;
    expect(cli("ravi pages published", agentTurn).approved).toBe(false);
    const bridge = { ...context, metadata: { ...context.metadata, bridgeTurnId: "b1" } } as ContextRecord;
    expect(cli("ravi pages published", bridge).approved).toBe(false);
    expect(cli("ravi pages published", null).approved).toBe(false);
  });

  it("accepts an absolute host ravi in the native command envelope", () => {
    expect(restrictedCodexApprovalCommand(`${raviBin} pages published --json`)).toBe(
      `${raviBin} pages published --json`,
    );
    expect(restrictedCodexApprovalCommand("/tmp/curl https://example.com")).toBeNull();
  });
});

describe("app inside the held turn's writable workspace (#1089 B2)", () => {
  it("is never trusted for a held turn, even after the operator trusts it", () => {
    trustApp(record(), env);
    expect(call().approved).toBe(true);
    // The agent's workspace now contains the app's code: the person could edit it.
    dbUpdateAgent("held-app", { cwd: dir });
    expect(appLivesInHeldWorkspace(record(), context)).toBe(true);
    expect(call().approved).toBe(false);
  });

  it("does not run from a held turn through the app router", async () => {
    dbUpdateAgent("held-app", { cwd: dir });
    const result = await runWithContext({ agentId: "held-app", context }, () =>
      runAppOperation({ appId: "sample", operation: "read", args: [], json: true, cwd: dir, env }),
    );
    expect(result.ok).toBe(false);
    expect(result.errorCode).toBe("APP_IN_HELD_WORKSPACE");
  });

  it("the native apps_run handler looks the app up in the turn's workspace, the one its trust gate read", async () => {
    // The daemon's own directory has no such app: a lookup there would answer not_found, a different manifest at
    // worst. The turn's workspace (turnCwd, set by the host) holds the app inside the held workspace, so the router
    // refuses it by that lookup. `cwd` points elsewhere: it is not what the lookup reads.
    dbUpdateAgent("held-app", { cwd: dir });
    const elsewhere = mkdtempSync(join(tmpdir(), "ravi-daemon-cwd-"));
    process.chdir(elsewhere);
    try {
      const run = runWithContext(
        { agentId: "held-app", context, cwd: elsewhere, turnCwd: dir, suppressCliOutput: true, transport: "tool" },
        () => new AppsCommands().run("sample", "read", [], true),
      );
      await expect(run).rejects.toMatchObject({ code: "APP_IN_HELD_WORKSPACE" });
    } finally {
      process.chdir(dir);
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  it("fails closed when the workspace cannot be resolved, and expands ~", () => {
    dbUpdateAgent("held-app", { cwd: join(dir, "does-not-exist") });
    expect(appLivesInHeldWorkspace(record(), context)).toBe(true);
    const home = process.env.HOME;
    process.env.HOME = dir;
    try {
      dbUpdateAgent("held-app", { cwd: "~" });
      expect(appLivesInHeldWorkspace(record(), context)).toBe(true);
      dbUpdateAgent("held-app", { cwd: "~/workspace" });
      expect(appLivesInHeldWorkspace(record(), context)).toBe(false);
      // A bare ~ is expanded too, not treated as an unresolved path.
      process.env.HOME = join(dir, "workspace");
      dbUpdateAgent("held-app", { cwd: "~" });
      expect(appLivesInHeldWorkspace(record(), context)).toBe(false);
    } finally {
      process.env.HOME = home;
    }
  });

  it("does not approve an app that lives inside the turn's own cwd, even when the agent's workspace is elsewhere", () => {
    trustApp(record(), env);
    const inWorkspace = authorizeRestrictedAppCommand("ravi apps run sample read --json", context, {
      cwd: join(dir, "workspace"),
      env,
      raviBin,
    });
    expect(inWorkspace.approved).toBe(true);
    const inTurnCwd = authorizeRestrictedAppCommand("ravi apps run sample read --json", context, {
      cwd: dir,
      env,
      raviBin,
    });
    expect(inTurnCwd.approved).toBe(false);
  });

  it("also looks at the turn's own cwd", () => {
    expect(appLivesInHeldWorkspace(record(), context)).toBe(false);
    expect(appLivesInHeldWorkspace(record(), context, { cwd: dir })).toBe(true);
  });

  it("refuses an app that imports code from inside the workspace", () => {
    writeFileSync(join(dir, "workspace", "tool.ts"), "export const x = 1;\n");
    const appDir = join(dir, "src/apps/sample");
    writeFileSync(join(appDir, "cli.ts"), 'import { x } from "../../../workspace/tool.ts";\nconsole.log(x);\n');
    expect(appLivesInHeldWorkspace(record(), context)).toBe(true);
    writeFileSync(join(appDir, "cli.ts"), 'import { y } from "./local.ts";\nconsole.log(y);\n');
    writeFileSync(join(appDir, "local.ts"), "export const y = 1;\n");
    expect(appLivesInHeldWorkspace(record(), context)).toBe(false);
  });

  it("names only the agent's own workspace", () => {
    expect(appLivesInHeldWorkspace(record(), context)).toBe(false);
    // Fails closed: no workspace to compare against counts as inside.
    expect(appLivesInHeldWorkspace(record(), null)).toBe(true);
    dbUpdateAgent("held-app", { cwd: join(dir, "src/apps") });
    expect(appLivesInHeldWorkspace(record(), context)).toBe(true);
    // A folder whose path is only a string prefix of the app's folder is not its parent:
    // the app lives in src/apps/sample, the workspace is src/apps/sampl.
    mkdirSync(join(dir, "src/apps/sampl"));
    dbUpdateAgent("held-app", { cwd: join(dir, "src/apps/sampl") });
    expect(appLivesInHeldWorkspace(record(), context)).toBe(false);
  });
});

function hookDecision(result: Record<string, unknown> | undefined): string | undefined {
  return (result?.hookSpecificOutput as { permissionDecision?: string } | undefined)?.permissionDecision;
}

it("a held turn's native apps_run runs only an app trusted for restricted turns", () => {
  const options = { cwd: join(dir, "workspace"), env };
  expect(heldTurnAppRunDenial("sample", context, options)).toContain("trusted for restricted turns");
  trustApp(record(), env);
  expect(heldTurnAppRunDenial("sample", context, options)).toBeUndefined();
  expect(heldTurnAppRunDenial("missing-app", context, options)).toContain("trusted for restricted turns");
  expect(heldTurnAppRunDenial(undefined, context, options)).toContain("trusted for restricted turns");
  untrustApp("sample", env);
  expect(heldTurnAppRunDenial("sample", context, options)).toContain("trusted for restricted turns");
});

it("a held human-bridge turn's native apps_run gets no trusted-app exception, as through Bash", () => {
  const options = { cwd: join(dir, "workspace"), env };
  trustApp(record(), env);
  const bridge = { ...context, metadata: { ...context.metadata, bridgeTurnId: "bridge_turn_fixture" } };
  expect(heldTurnAppRunDenial("sample", context, options)).toBeUndefined();
  expect(heldTurnAppRunDenial("sample", bridge, options)).toContain("human-bridge turn");
  expect(call().approved).toBe(true);
  expect(
    authorizeRestrictedAppCommand("ravi apps run sample read --json", bridge, { ...options, raviBin }).approved,
  ).toBe(false);
});

it("Bash hook gives a person without shell no exception, a trusted app call included", async () => {
  trustApp(record(), env);
  process.env.PATH = env.PATH;
  const hook = createToolPermissionHook({ getAgentId: () => "held-app" }).hooks[0]!;
  const bash = createBashPermissionHook({ getAgentId: () => "held-app" }).hooks[0]!;
  const check = (command: string, tool_name = "Bash") =>
    runWithContext({ agentId: "held-app", context }, async () => {
      const input = { hook_event_name: "PreToolUse", tool_name, tool_input: { command }, cwd: join(dir, "workspace") };
      const tool = await hook(input, null, { signal: new AbortController().signal });
      const shell = await bash(input, null, { signal: new AbortController().signal });
      return [tool, shell];
    });
  // The trusted app runs through the native apps_run tool (spec runtime/native-tools), never through Bash.
  for (const command of ["ravi apps show sample", "ravi apps show sample; id", "ravi sessions list"]) {
    expect(hookDecision((await check(command))[0]), command).toBe("deny");
  }
  untrustApp("sample", env);
});

it("a person with no shell has no shell exception: no trusted app call and no literal host Ravi CLI call", () => {
  trustApp(record(), env);
  process.env.PATH = env.PATH;
  // The held person's shell decision (Claude's Bash hook and Codex's command hook share it). The provider does not
  // show the shell to this turn (RAVI_TURN_NO_SHELL); the native tools carry Ravi (spec runtime/native-tools).
  const ctx = {
    agentId: "held-app",
    context,
    capabilities: context.capabilities,
    metadata: context.metadata,
    cwd: join(dir, "workspace"),
  };
  for (const command of [
    "ravi apps show sample",
    "ravi apps run sample read --json",
    `${raviBin} pages published --json`,
    `${raviBin} sessions list`,
    "cat notes.txt",
    "ravi apps show sample; id",
    `${raviBin} sessions list | cat`,
    "ls",
  ]) {
    const decision = evaluateBashPermission(command, ctx);
    expect(decision.allowed, command).toBe(false);
    expect(decision.reason, command).toContain("não roda comandos de shell");
  }
  untrustApp("sample", env);
});

it("Codex transport approves once, keeps read-only, and refuses unrelated requests even with a permissive fallback", async () => {
  // Only a held turn that has the shell may take an exception out of the sandbox (spec apps/manifest); a turn
  // without shell is refused before the matcher (native-tools.test.ts, "refuses the escalation…").
  dbUpdateContextCapabilities(context.contextId, [
    ...caps,
    { permission: "use", objectType: "tool", objectId: "Bash" },
  ]);
  trustApp(record(), env);
  // The held turn's login shell resolves a bare `ravi` to the host's CLI.
  const loginShell = join(dir, "login-sh");
  writeFileSync(loginShell, `#!/bin/sh\n[ "$2" = "command -v ravi" ] && echo '${raviBin}' && exit 0\nexit 1\n`);
  chmodSync(loginShell, 0o700);
  const command = join(dir, "fake-app-server.mjs");
  const transcript = join(dir, "rpc.json");
  const node = which("node")!;
  writeFileSync(
    command,
    `#!${node}
import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const send = x => process.stdout.write(JSON.stringify(x)+'\\n');
const results = {}; let opened, started;
createInterface({input:process.stdin}).on('line', line => {
 const m = JSON.parse(line);
 if (m.method === 'initialize') return send({id:m.id,result:{}});
 if (m.method === 'mcpServerStatus/list') return send({id:m.id,result:{data:[],nextCursor:null}});
 if (m.method === 'experimentalFeature/list') return send({id:m.id,result:{data:${REVIEWED_CODEX_FEATURES_JSON},nextCursor:null}});
 if (m.method === 'thread/start') { opened=m.params; return send({id:m.id,result:{thread:{id:'t',turns:[]}}}); }
 if (m.method === 'turn/start') {
  started=m.params; send({id:m.id,result:{turn:{id:'u',status:'inProgress'}}});
  for (const [id,method,params] of [
   ['app','item/commandExecution/requestApproval',{command: "/bin/bash -lc 'ravi apps show sample'",cwd:JSON.parse(process.env.TEST_CWD_JSON)}],
   ['array','item/commandExecution/requestApproval',{command:['/bin/bash','-lc','ravi apps show sample']}],
   ['cwd','item/commandExecution/requestApproval',{command:'ravi apps show sample',cwd:'/different'}],
   ['turn','item/commandExecution/requestApproval',{command:'ravi apps show sample',turnId:'wrong'}],
   ['compound','item/commandExecution/requestApproval',{command:'ravi apps show sample; id'}],
   ['other','item/commandExecution/requestApproval',{command:'curl https://example.com'}],
   ['cli','item/commandExecution/requestApproval',{command:${JSON.stringify(`${raviBin} pages published --json`)}}],
   ['bare','item/commandExecution/requestApproval',{command:'ravi pages published --json'}],
   ['trust','item/commandExecution/requestApproval',{command:'ravi apps trust sample --execute'}],
   ['file','item/fileChange/requestApproval',{changes:[]}],
   ['permissions','item/permissions/requestApproval',{permissions:{network:true}}],
  ]) send({id,method,params:{threadId:'t',turnId:'u',...params}});
 }
 if (['app','array','cwd','turn','compound','other','cli','bare','trust','file','permissions'].includes(m.id)) {
  results[m.id]=m.result;
  if (Object.keys(results).length===11) {
   writeFileSync(${JSON.stringify(transcript)},JSON.stringify({opened,started,results}));
   send({method:'turn/completed',params:{threadId:'t',turn:{id:'u',status:'completed'}}});
  }
 }
});
`,
  );
  chmodSync(command, 0o700);
  const session = createCodexRuntimeProvider({ command }).startSession({
    model: "gpt-5",
    cwd: join(dir, "workspace"),
    env: {
      ...env,
      SHELL: loginShell,
      RAVI_CODEX_TRANSPORT: "stdio",
      RAVI_TURN_HELD_BELOW_AGENT: "1",
      TEST_CWD_JSON: JSON.stringify(join(dir, "workspace")),
    },
    prompt: (async function* () {
      yield {
        type: "user" as const,
        message: { role: "user" as const, content: "test" },
        session_id: "",
        parent_tool_use_id: null,
      };
    })(),
    systemPromptAppend: "",
    abortController: new AbortController(),
    approveRuntimeRequest: async () => ({ approved: true }),
  });
  for await (const _event of session.events) {
    /* drain the real transport */
  }
  const rpc = JSON.parse(readFileSync(transcript, "utf8"));
  expect(rpc.opened.approvalPolicy).toBe("on-request");
  expect(rpc.opened.sandbox).toBe("read-only");
  expect(rpc.started.sandboxPolicy).toEqual({ type: "readOnly" });
  expect(rpc.results.app.decision).toBe("accept");
  expect(rpc.results.array.decision).toBe("accept");
  expect(rpc.results.cli.decision).toBe("accept");
  expect(rpc.results.bare.decision).toBe("accept");
  for (const id of ["compound", "other", "trust", "file", "cwd", "turn"]) expect(rpc.results[id].decision).toBe("deny");
  expect(rpc.results.permissions.permissions).toEqual({});
}, 20_000);

describe("a named pipe never parks the app script input", () => {
  it("refuses a FIFO named as the input folder without blocking (real mkfifo, child process with a hard timeout)", () => {
    const dir = mkdtempSync(join(tmpdir(), "ravi-input-fifo-"));
    try {
      makeFifo(join(dir, "pipe"));
      const result = probeInChild(
        `import { collectScriptInput } from "./src/apps/script-operation.ts";
try { collectScriptInput(["--input", "pipe"], "--input", process.env.DIR!); console.log("accepted"); }
catch (e) { console.log((e as { code?: string }).code ?? "error"); }`,
        { DIR: dir },
      );
      expect(result.blocked).toBe(false);
      expect(result.stdout).toBe("APP_SCRIPT_INPUT_INVALID");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);
});

describe("which held turns may ask to take a Ravi CLI call out of the sandbox", () => {
  const withKey = { RAVI_CONTEXT_KEY: "rctx_held_turn_fixture" } as NodeJS.ProcessEnv;
  const turn = (metadata: Record<string, unknown>, capabilities: ContextRecord["capabilities"] = []) =>
    ({ metadata, capabilities }) as ContextRecord;

  it("lets a turn held below the agent ask, whichever way it is held, and only with its own context key", () => {
    // A relay without the stamp, a person whose break-glass was withheld (by metadata or by the deny capability).
    expect(canEscalateRestrictedRaviCli(turn({ relayNarrowing: true }), withKey)).toBe(true);
    expect(canEscalateRestrictedRaviCli(turn({ actorBreakGlassWithheld: ["admin:system:*"] }), withKey)).toBe(true);
    expect(
      canEscalateRestrictedRaviCli(
        turn({}, [{ permission: "deny_admin", objectType: "system", objectId: "*" }]),
        withKey,
      ),
    ).toBe(true);
    // No key of its own: nothing to escalate with.
    expect(canEscalateRestrictedRaviCli(turn({ relayNarrowing: true }), {} as NodeJS.ProcessEnv)).toBe(false);
  });

  it("does not let a turn that holds the agent's whole authority, a bridge turn or an empty context ask", () => {
    expect(canEscalateRestrictedRaviCli(turn({ relayNarrowing: true, relayCallerUnrestricted: true }), withKey)).toBe(
      false,
    );
    expect(canEscalateRestrictedRaviCli(turn({ relayNarrowing: true, bridgeTurnId: "bridge_1" }), withKey)).toBe(false);
    expect(canEscalateRestrictedRaviCli(turn({}), withKey)).toBe(false);
    expect(canEscalateRestrictedRaviCli(null, withKey)).toBe(false);
  });
});
